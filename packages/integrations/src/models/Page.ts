import { workspaceUrl } from "@patchy/core";
import { Analytics } from "@patchy/analytics";
import { ArrivedAt, ModelRoleKind } from "@patchy/api";
import type { RequireSession } from "@patchy/auth";
import { Companies, Teams, type Users } from "@patchy/companies";
import { Cryptography, idFor, indexPage, refusal as focused } from "@patchy/core";
import { ContractLimits, Limits } from "@patchy/limits";
import { Runtime, RuntimeLog } from "@patchy/runtime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ConnectFrame from "../ConnectFrame.js";
import * as ConnectionPage from "../ConnectionPage.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as View from "../ConnectionsView.js";
import type * as Fields from "../Fields.js";
import * as Check from "./Check.js";
import * as Models from "./Models.js";
import * as ProviderPage from "./ProviderPage.js";
import * as ModelsSource from "./Source.js";
import * as TestCall from "./TestCall.js";
import * as ModelsView from "./View.js";

/**
 * The Models page's reads and changes, for admins while the switch is on: the store does every
 * change and is what refuses, and a refusal draws the dialog it came from again. Anyone else gets
 * no such page, as on a host without Models.
 */

/**
 * A page to read: the Models page, where `?<action>=<id>` opens a dialog over it and `?connect`
 * shows the providers to connect instead, so a host without Models answers those as it answers
 * the page; or a provider's connect page.
 */
export type Target =
  { readonly kind: "index" } | { readonly kind: "connect"; readonly provider: Models.Provider };

const dialogs = [
  "add-role",
  "rotate",
  "readdress",
  "disconnect",
  "delete",
  "edit",
  "test"
] as const;

/** A change an admin submits. */
export type Change =
  | { readonly kind: "connect"; readonly provider: Models.Provider }
  | { readonly kind: ModelsView.Action; readonly id: string };

const results = {
  connect: "Provider connected.",
  "add-role": "Role added.",
  edit: "Role saved.",
  rotate: "Key replaced.",
  readdress: "Address changed.",
  disconnect: "Paused.",
  reconnect: "Resumed.",
  // What a Resume left stopped, as its own transaction found it.
  "reconnect-kept": "Resumed. Its roles paused on their own stay paused.",
  "reconnect-stopped": "Resumed. It stays stopped until its provider resumes.",
  "reconnect-unplaced":
    "Resumed. It stays stopped until Edit moves it to a provider this server knows.",
  delete: "Deleted.",
  check: "Key accepted."
} as const;
type Result = keyof typeof results;
const isResult = Schema.is(Schema.Literals(Object.keys(results) as Array<Result>));
const isKind = Schema.is(ModelRoleKind);
const decodeRole = Schema.decodeUnknownEffect(
  Schema.Struct({
    handle: Schema.String,
    kind: Schema.optional(Schema.String),
    description: Schema.String,
    model: Schema.String
  })
);
const decodeEdit = Schema.decodeUnknownEffect(
  Schema.Struct({
    revision: Schema.String,
    providerId: Schema.String,
    description: Schema.String,
    model: Schema.String
  })
);
/** What a cut-off warning showed, as Save anyway sends it back: the audience and the patches. */
const Acknowledged = Schema.fromJsonString(
  Schema.Struct({ audience: ConnectionStore.Audience, ids: Schema.Array(Schema.String) })
);
const encodeAcknowledged = Schema.encodeSync(Acknowledged);
const decodeAcknowledged = Schema.decodeUnknownOption(Acknowledged);
/** An Add role or Edit sent without a field it has: neither takes credentials. */
const incompleteRole: View.Notice = {
  message: "Complete the form and submit it again.",
  code: "invalid_request",
  status: 422
};

/** What a member, or anyone at an address that names nothing, gets: no such page. */
const absent = (viewer: RequireSession.Viewer["Service"], id = "models") =>
  new ConnectionStore.ConnectionNotFound({ companyId: viewer.company.id, lookup: { id } });
/** A provider's connect page to anyone not an admin: as on a host without Models, one it lacks. */
const unshipped = (viewer: RequireSession.Viewer["Service"], provider: Models.Provider) =>
  new ConnectionStore.ConnectionNotFound({
    companyId: viewer.company.id,
    lookup: { integration: provider, handle: "" }
  });

const notOffered: View.Notice = {
  message: "This isn't offered for it.",
  code: "not_found",
  status: 404
};

/** "1 second", "7 seconds". */
const seconds = (count: number) => `${count} ${count === 1 ? "second" : "seconds"}`;

/** Patchy's own bound on a company's key checks, which refused one before it was sent. */
class ChecksLimited extends Schema.TaggedError<ChecksLimited>()("ModelsChecksLimited", {
  retryAfterSeconds: Schema.Int
}) {
  readonly code = "rate_limited";
  readonly status = 429;
  override get message() {
    return `This company's provider keys have been checked often in the last minute. Try again in ${seconds(this.retryAfterSeconds)}.`;
  }
}

/**
 * Spends one read from a company's bucket on this host: `models.checks.perMinute` for an admin's
 * own key checks, `models.suggestions.perMinute` for a role's suggestions, so opening dialogs
 * never uses up what replacing a leaked key needs. Answers how long to wait
 * when it is spent, before anything is sent.
 */
const spend = (
  viewer: RequireSession.Viewer["Service"],
  bucket: "models.checks.perMinute" | "models.suggestions.perMinute"
) =>
  Effect.gen(function* () {
    const minute = yield* (yield* Limits.Limits).consume({
      key: `${bucket}:${viewer.company.id}`,
      limit: yield* ContractLimits.get(bucket),
      window: "1 minute"
    });
    return minute.allowed ? undefined : minute.retryAfterSeconds;
  });

/** An admin's own check of a key, within the company's bucket for them. */
const checked = (
  viewer: RequireSession.Viewer["Service"],
  read: Effect.Effect<void, Check.KeyCheckRefused>
) =>
  Effect.gen(function* () {
    const wait = yield* spend(viewer, "models.checks.perMinute");
    if (wait !== undefined) return yield* new ChecksLimited({ retryAfterSeconds: wait });
    return yield* read;
  });

/**
 * A wait on a provider, then the viewer's authority read again before anything else happens:
 * someone no longer an admin when it answers gets what anyone not an admin gets, whatever it said.
 */
const waited = <A, E, R>(viewer: RequireSession.Viewer["Service"], wait: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(wait);
    yield* (yield* ConnectionStore.ConnectionStore).stillAdmin(viewer.company.id, viewer.user.id);
    return yield* exit;
  });

/**
 * Where a refused check of a typed key reads: under the field it is about, the key, its key id on
 * Bedrock, or the resource or region that has no address, or the address that resolves to no
 * public one; none for a refusal no field owns, an
 * outage, a rate or the provider keeping Patchy out, which reads above the form's button.
 */
const checkField = (refused: Check.KeyCheckRefused): View.Field | undefined => {
  switch (refused.reason) {
    case "key":
    case "permission":
    case "management":
    case "region":
      return refused.provider === "bedrock" ? "accessKeyId" : "key";
    case "address":
      return refused.provider === "bedrock"
        ? "region"
        : refused.provider === "openai-compatible"
          ? "address"
          : "resource";
    default:
      return undefined;
  }
};

/**
 * A typed key's free check, which connect and Replace key ask before keeping it. Credentials not
 * in their provider's form are refused as the store refuses them, before anything is sent.
 */
const checkTyped = Effect.fn("ModelsPage.checkTyped")(function* (
  viewer: RequireSession.Viewer["Service"],
  provider: Models.Provider,
  credentials: Redacted.Redacted<string>
) {
  const problem = Models.credentialsProblem(provider, credentials);
  if (problem !== undefined)
    return yield* new ConnectionStore.InvalidProviderCredentials({ provider, ...problem });
  yield* checked(viewer, (yield* ModelsSource.Source).check(provider, credentials));
});

/**
 * What a role's dialog suggests on `provider` for `kinds`, read as it opens: the capability
 * table's models where it lists them, read from nowhere, else what the provider lists to the key
 * where it gives a list. Each read spends one from the suggestions bucket; a spent bucket, or a
 * read that fails or runs past `Check.SUGGEST_MS`, suggests nothing, and nothing is unsealed or
 * counted where nothing is sent. After each read the viewer's authority is read again, so someone
 * no longer an admin starts no second read and is drawn nothing. Each model keeps the kinds it
 * was listed for, so a dialog offering more than one kind can say which, and each kind keeps its
 * share of `Check.LISTED`, so a long list of one can't crowd out another.
 */
const suggestions = Effect.fn("ModelsPage.suggestions")(function* (
  viewer: RequireSession.Viewer["Service"],
  provider: ConnectionStore.ModelProvider,
  kinds: ReadonlyArray<ModelRoleKind>
) {
  const source = yield* ModelsSource.Source;
  const store = yield* ConnectionStore.ConnectionStore;
  const models = new Map<string, Array<ModelRoleKind>>();
  const share = Math.floor(Check.LISTED / Math.max(kinds.length, 1));
  const add = (kind: ModelRoleKind, ids: ReadonlyArray<string>) => {
    for (const id of ids.slice(0, share)) models.set(id, [...(models.get(id) ?? []), kind]);
  };
  for (const kind of kinds) {
    const fixed = Models.listedModels(provider.integration, kind);
    if (fixed !== undefined) add(kind, fixed);
    else if (
      Check.suggested[provider.integration].includes(kind) &&
      (yield* spend(viewer, "models.suggestions.perMinute")) === undefined
    ) {
      const key = yield* store.providerKey(viewer.company.id, provider.id);
      add(kind, yield* source.models(provider.integration, key.credentials, kind));
      // Authority read again after each wait, before another read starts or anything is drawn.
      yield* store.stillAdmin(viewer.company.id, viewer.user.id);
    }
  }
  return {
    models: [...models].map(([id, listedFor]) => ({ id, kinds: listedFor }))
  } satisfies ModelsView.Suggestions;
});

/** The field each refusal is about, where a Models form has one. */
const fieldOf = (code: string | undefined): View.Field | undefined =>
  code === "invalid_connection_handle" || code === "connection_handle_taken"
    ? "handle"
    : code === "invalid_connection_description"
      ? "description"
      : code === "invalid_model_id" || code === "model_not_served"
        ? "model"
        : code === "role_kind_unsupported"
          ? "kind"
          : code === "invalid_connection_audience"
            ? "audience"
            : undefined;
/**
 * A store refusal as the page shows it, at its field where it has one: credentials at the value
 * the store found at fault, which each provider's form names a field after.
 */
const refusal = (
  error: ConnectionStore.ConnectionError | Check.KeyCheckRefused | ChecksLimited
): View.Notice => {
  const notice = { message: error.message, code: error.code, status: error.status };
  const field =
    error._tag === "InvalidProviderCredentials" || error._tag === "ProviderDestinationFixed"
      ? error.value
      : error._tag === "ModelsKeyCheckRefused"
        ? checkField(error)
        : fieldOf(notice.code);
  return field === undefined ? notice : { ...notice, field };
};

/** Each Models change is reported with its commit, as the admin's; a refusal reports nothing. */
const reporter = Effect.fn("ModelsPage.reporter")(function* (
  viewer: RequireSession.Viewer["Service"]
) {
  const analytics = yield* Analytics.Analytics;
  return (changed: ConnectionStore.ModelsChanged) =>
    analytics.track({
      name: "models.changed",
      principalId: viewer.user.id,
      companyId: viewer.company.id,
      properties: {
        recordId: changed.id,
        integration: changed.integration,
        change: changed.change,
        affected: changed.affected
      }
    });
});

const load = Effect.fn("ModelsPage.load")(function* (viewer: RequireSession.Viewer["Service"]) {
  const store = yield* ConnectionStore.ConnectionStore;
  const providers = yield* store.providers(viewer.company.id);
  const roles = (yield* store.list(viewer.company.id)).filter(
    (connection): connection is ConnectionStore.ModelsConnection =>
      connection.integration === "models"
  );
  const usage = yield* store.usage(viewer.company.id);
  const checks = yield* store.keyChecks(viewer.company.id);
  // Counts that can't be read leave the page and its changes working, saying so where they'd be.
  const week = yield* store
    .modelRoleWeek(viewer.company.id)
    .pipe(Effect.orElseSucceed(() => "unavailable" as const));
  return {
    providers,
    roles,
    usage,
    checks,
    week,
    now: yield* Clock.currentTimeMillis
  } satisfies ModelsView.Records;
});

/**
 * What a role's calls dialog reads beyond the page's own records: the call log and the names of
 * the people its calls ran as. No code names it, but `read`'s inferred type does: without it the
 * declaration build can't name those two services and fails (TS2883).
 */
export type CallsReaders = RuntimeLog.RuntimeLog | Users.Users;

/** What a model role's calls keep, and never do, as its calls say under them. */
const logged =
  "Each keeps its model and the tokens its provider counted, never what was sent or what came back.";

/** A role's calls over the page; an address naming no role is absent, as any dialog's is. */
const callsPage = Effect.fn("ModelsPage.callsPage")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string
) {
  const records = yield* load(viewer);
  const role = records.roles.find((item) => item.id === id);
  if (role === undefined) return yield* absent(viewer, id);
  const people = (yield* ConnectionPage.directory(viewer))?.people ?? new Map<string, string>();
  const calls = yield* ConnectionPage.recentCalls(viewer, role.id, people, logged);
  return yield* page(viewer, undefined, {
    html: ModelsView.callsDialog(role, records, calls, viewer.workspace?.proposal?.id),
    records
  });
});

/** The page, with a completed change's receipt or a refusal, and a dialog over it when it has one. */
const page = Effect.fn("ModelsPage.page")(function* (
  viewer: RequireSession.Viewer["Service"],
  notice?: View.Notice,
  overlay?: {
    readonly html: string;
    readonly records: ModelsView.Records;
    readonly status?: number;
  }
) {
  const records = overlay?.records ?? (yield* load(viewer));
  return {
    title: "Models",
    ...ModelsView.renderPage(
      { records, ...(notice === undefined ? {} : { notice }) },
      viewer.workspace?.proposal?.id
    ),
    ...(overlay === undefined ? {} : { overlay: overlay.html }),
    status: overlay?.status ?? notice?.status
  } satisfies ConnectionPage.Page;
});

/** What a role's audience form asked for, or none where it named teams and ticked none. */
const audienceOf = (choice: ConnectionPage.AudienceChoice): ConnectionStore.Audience | undefined =>
  choice.kind === "company"
    ? { kind: "company" }
    : choice.kind === "teams" && choice.teamIds.length > 0
      ? { kind: "teams", teamIds: choice.teamIds }
      : undefined;

/** Whether two audiences are the same, whatever order their teams came in. */
const sameAudience = (one: ConnectionStore.Audience, other: ConnectionStore.Audience | undefined) =>
  other !== undefined &&
  (one.kind === "company"
    ? other.kind === "company"
    : other.kind === "teams" &&
      [...one.teamIds].sort().join() === [...other.teamIds].sort().join());

/**
 * A provider's or role's dialog over the page: what `action` asks of it, drawn from what was sent
 * where a submit was refused or warned, else from what it holds.
 */
const dialogPage = Effect.fn("ModelsPage.dialogPage")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string,
  action: Exclude<ModelsView.Action, "reconnect" | "check">,
  form: ModelsView.Form & {
    readonly status?: number;
    readonly acknowledged?: string;
    /** The provider a redraw asked for the role's model on, as a confirmation sends it back. */
    readonly modelFor?: string;
    /**
     * A dialog opened afresh, which suggests a role's models; a refused save's redraw has only
     * what its request had, and asks no provider again.
     */
    readonly suggest?: true;
  } = {}
) {
  const store = yield* ConnectionStore.ConnectionStore;
  const records = yield* load(viewer);
  const provider = records.providers.find((item) => item.id === id);
  const role = records.roles.find((item) => item.id === id);
  if (provider === undefined && role === undefined) return yield* absent(viewer, id);
  // The company's teams, for a role's audience; none to someone no longer an admin.
  const teams = () =>
    Effect.gen(function* () {
      return yield* (yield* Teams.Teams)
        .list({ companyId: viewer.company.id, actorId: viewer.user.id })
        .pipe(Effect.catchTags({ RoleForbidden: () => Effect.succeed([]) }));
    });
  const html: string | undefined = yield* Effect.gen(function* () {
    if (provider !== undefined)
      switch (action) {
        case "add-role":
          return ModelsView.addRole(
            {
              provider,
              company: viewer.company.name,
              teams: yield* teams(),
              form,
              ...(form.suggest === true
                ? {
                    models: yield* suggestions(
                      viewer,
                      provider,
                      ProviderPage.kindsOf(provider.integration)
                    )
                  }
                : {})
            },
            viewer.workspace?.proposal?.id
          );
        case "rotate":
          return ModelsView.replaceKey(
            provider,
            yield* store.providerDestination(viewer.company.id, provider.id),
            form,
            viewer.workspace?.proposal?.id
          );
        case "readdress":
          return provider.integration === "openai-compatible"
            ? ModelsView.changeAddress(
                provider,
                yield* store.providerDestination(viewer.company.id, provider.id),
                form,
                viewer.workspace?.proposal?.id
              )
            : undefined;
        case "disconnect":
          return ModelsView.pauseProvider(
            provider,
            yield* store.pauseReaches(viewer.company.id, provider.id),
            form,
            viewer.workspace?.proposal?.id
          );
        case "delete":
          return ModelsView.deleteProvider(records, provider, form, viewer.workspace?.proposal?.id);
        case "edit":
        case "test":
          return undefined;
      }
    if (role !== undefined)
      switch (action) {
        case "edit": {
          // Every value the form holds, and the revision a save of it names, from one read.
          const drawn = yield* store.roleForEdit(viewer.company.id, role.id);
          const current = drawn.role;
          // A role on a provider that can't serve it here, such as one this server doesn't
          // know, carries neither provider nor model into the form: the admin chooses both.
          const mapped = mappedHere(records, current);
          // Opened afresh, it suggests the role's own kind from the provider it is on; a
          // refused save's redraw suggests nothing, asking no provider again.
          const naming = records.providers.find(
            (item) =>
              item.id === current.role.providerId &&
              Models.serves(item.integration, current.role.kind)
          );
          return ModelsView.editRole(
            {
              role: current,
              records,
              company: viewer.company.name,
              teams: yield* teams(),
              ...(naming === undefined || form.suggest !== true
                ? {}
                : {
                    models: yield* suggestions(viewer, naming, [current.role.kind])
                  }),
              form: {
                ...(form.notice === undefined ? {} : { notice: form.notice }),
                ...(form.cutOff === undefined ? {} : { cutOff: form.cutOff }),
                audience:
                  form.audience ??
                  (drawn.audience.kind === "company"
                    ? { kind: "company", teamIds: [] }
                    : { kind: "teams", teamIds: drawn.audience.teamIds }),
                submitted: form.submitted ?? {
                  providerId: mapped ? current.role.providerId : "",
                  model: mapped ? current.role.model : "",
                  description: current.description,
                  blockGuests: current.blockGuests ? "1" : ""
                },
                // A refused save keeps the revision it was drawn from, so it stays refused if stale.
                revision: form.submitted?.revision ?? drawn.revision,
                // A confirmation holds only while the form still asks what it confirmed: the
                // audience a warning was about, the provider and unchanged model a question was.
                ...(form.acknowledged !== undefined &&
                form.audience !== undefined &&
                Option.exists(decodeAcknowledged(form.acknowledged), (given) =>
                  sameAudience(given.audience, audienceOf(form.audience!))
                )
                  ? { acknowledged: form.acknowledged }
                  : {}),
                ...(form.modelFor !== undefined &&
                form.submitted?.providerId === form.modelFor &&
                (form.submitted.model ?? "").trim() === current.role.model
                  ? { modelFor: form.modelFor }
                  : {})
              }
            },
            viewer.workspace?.proposal?.id
          );
        }
        case "disconnect":
          return ModelsView.pauseRole(
            role,
            yield* store.pauseReaches(viewer.company.id, role.id),
            form,
            viewer.workspace?.proposal?.id
          );
        case "delete":
          return ModelsView.deleteRole(role, records, form, viewer.workspace?.proposal?.id);
        case "test":
          return ModelsView.testCall(
            {
              records,
              role,
              request: TestCall.requests[role.role.kind],
              notice: form.notice
            },
            viewer.workspace?.proposal?.id
          );
        case "add-role":
        case "rotate":
        case "readdress":
          return undefined;
      }
    return undefined;
  });
  if (html === undefined) return yield* page(viewer, notOffered);
  return yield* page(viewer, undefined, {
    html,
    records,
    ...(form.status === undefined && form.notice?.status === undefined
      ? {}
      : { status: form.status ?? form.notice?.status })
  });
});

/** A provider's connect page; a second key of its type asks for a name beside its credentials. */
const connectForm = Effect.fn("ModelsPage.connectForm")(function* (
  viewer: RequireSession.Viewer["Service"],
  provider: Models.Provider,
  submitted: Fields.Submitted,
  notice?: View.Notice
) {
  const providers = yield* (yield* ConnectionStore.ConnectionStore).providers(viewer.company.id);
  const words = ProviderPage.pages[provider];
  const spec = specFor(provider, providers);
  const shown = ConnectFrame.shows(spec);
  const placed =
    notice?.field !== undefined && !shown.includes(notice.field)
      ? { ...notice, field: undefined }
      : notice;
  return {
    title: `Connect ${words.integration.label}`,
    ...ConnectFrame.render(
      {
        integration: words.integration,
        spec,
        submitted,
        ...(placed === undefined ? {} : { notice: placed }),
        // Cancel goes back to where the provider was chosen.
        back:
          providers.length === 0
            ? {
                label: "Models",
                href: workspaceUrl(ModelsView.path, viewer.workspace?.proposal?.id)
              }
            : {
                label: "Connect a provider",
                href: workspaceUrl(ModelsView.providersPath, viewer.workspace?.proposal?.id)
              }
      },
      viewer.workspace?.proposal?.id
    ),
    status: notice?.status
  } satisfies ConnectionPage.Page;
});

/** Whether the company already keeps a key of this type, so this one needs a name. */
const named = (
  provider: Models.Provider,
  providers: ReadonlyArray<ConnectionStore.ModelProvider>
) => providers.some((item) => item.integration === provider);
const specFor = (
  provider: Models.Provider,
  providers: ReadonlyArray<ConnectionStore.ModelProvider>
): ConnectFrame.ConnectSpec => {
  const spec = ProviderPage.pages[provider].connect;
  if (!named(provider, providers)) return spec;
  return {
    ...spec,
    paste: {
      ...spec.paste,
      fields: [
        ...spec.paste.fields,
        {
          kind: "text",
          name: "handle",
          field: "handle",
          label: "Name",
          hint: "The first one is main, so this one needs a name of its own.",
          maxlength: 32,
          mono: true,
          exact: true,
          width: "sm"
        }
      ]
    }
  };
};

/** Renders a page; Auth supplies a live viewer, and no query parameter selects authority. */
export const read = Effect.fn("ModelsPage.read")(function* (
  viewer: RequireSession.Viewer["Service"],
  target: Target,
  query: URLSearchParams
) {
  if (viewer.role !== "admin")
    return yield* target.kind === "connect" ? unshipped(viewer, target.provider) : absent(viewer);
  if (target.kind === "connect") return yield* connectForm(viewer, target.provider, {});
  if (query.has("connect"))
    return {
      title: "Connect a provider",
      ...ModelsView.renderProviders(yield* load(viewer), viewer.workspace?.proposal?.id)
    };
  const calls = query.get("calls");
  if (calls !== null) return yield* callsPage(viewer, calls);
  const action = dialogs.find((name) => query.has(name));
  // Opened afresh, a role's dialog suggests its models; someone no longer an admin when they
  // come gets what anyone not an admin gets.
  if (action !== undefined)
    return yield* dialogPage(viewer, query.get(action) ?? "", action, { suggest: true }).pipe(
      Effect.catchTags({ ConnectionAdministrationDenied: () => Effect.fail(absent(viewer)) })
    );
  const key = query.get("result");
  if (key === "test") {
    // Drawn from the call's own row, read for this company: nothing else of the address counts.
    const records = yield* load(viewer);
    const callId = query.get("call");
    const row =
      callId === null
        ? null
        : yield* (yield* RuntimeLog.RuntimeLog).find({
            companyId: viewer.company.id,
            correlationId: callId
          });
    const notice = testReceipt(records, row);
    return {
      title: "Models",
      ...ModelsView.renderPage(
        { records, ...(notice === undefined ? {} : { notice }) },
        viewer.workspace?.proposal?.id
      )
    } satisfies ConnectionPage.Page;
  }
  return yield* page(viewer, key !== null && isResult(key) ? { message: results[key] } : undefined);
});

/** "38 ms", "1.2 seconds", "12 seconds". */
const took = (ms: number) =>
  ms < 1000
    ? `${ms} ms`
    : ms < 10_000
      ? `${(ms / 1000).toFixed(1)} seconds`
      : `${Math.round(ms / 1000)} seconds`;

/**
 * A test call's receipt from its row in recent calls: a test call, an admin's `models.` call from
 * no patch, that answered, of one of the company's roles. It names the role, the model its own
 * first read sent to, how long it took and the tokens its provider counted, the one it didn't
 * said as unknown; nothing of the answer. Any other row, or none, draws no receipt.
 */
const testReceipt = (
  records: ModelsView.Records,
  row: RuntimeLog.Call | null
): View.Notice | undefined => {
  if (
    row === null ||
    row.credentialKind !== "admin" ||
    row.patchId !== null ||
    !row.op.startsWith("models.") ||
    row.outcome !== "success" ||
    row.model === undefined ||
    row.model === null ||
    row.durationMs === null
  )
    return undefined;
  const role = records.roles.find((item) => item.id === row.connectionId);
  if (role === undefined) return undefined;
  // In the words the role's week and its calls use: a side its provider didn't report, unknown.
  const counted = [row.inputTokens, row.outputTokens].some(
    (count) => count !== null && count !== undefined
  );
  const tokens = counted
    ? `tokens ${View.tokenCount(row.inputTokens)} in · ${View.tokenCount(row.outputTokens)} out`
    : "tokens unknown";
  return {
    message: `Test call answered: models/${role.handle} on ${row.model} in ${took(row.durationMs)}, ${tokens}.`
  };
};

/** Where a test call that answered lands: the page at its role, naming only the call's row. */
const testLanded = (
  id: string,
  correlationId: string,
  proposalId?: string
): ConnectionPage.Page => ({
  title: "Models",
  body: "",
  redirect: workspaceUrl(
    `${ModelsView.path}?${new URLSearchParams({ result: "test", call: correlationId }).toString()}#${idFor("role", id)}`,
    proposalId
  )
});

/** What a test call a draining host turned away says, whenever the host saw it draining. */
const drainingWords = "This server is shutting down, so nothing was sent. Try again in a moment.";

/**
 * A test call a draining host turns away, drawn from nothing of the company's, in the template
 * the route's other static answers use, its refusal taking the focus.
 */
const drainingTest = (proposalId?: string): ConnectionPage.Page => ({
  title: "Models",
  ...indexPage({
    title: "Models",
    content: focused(
      View.feedback({
        title: "The test call failed",
        message: drainingWords,
        code: new Runtime.Draining().code,
        status: 503,
        next: { href: workspaceUrl(ModelsView.path, proposalId), label: "Back to Models" }
      })
    )
  }),
  status: 503
});

/** A test call that answered, whose row in recent calls, and so its receipt, couldn't be saved. */
const unrecorded: View.Notice = {
  title: "The test call answered",
  message:
    "The model answered, so the role works, and the call may have been charged. Patchy couldn't save its record, so there is no receipt to show.",
  status: 500
};

/** A test call whose role's model or provider's key changed since its dialog was shown. */
const changedNotice: View.Notice = {
  title: "It changed since it was shown",
  message:
    "The role's model or its provider's key changed since this was shown, so nothing was sent. This is what a test call sends now.",
  code: "connection_changed",
  status: 409
};

/** What a test call's dialog showed and its form sends back, or none when it isn't all there. */
const confirmationOf = (form: Readonly<Record<string, unknown>> | null) => {
  const providerId = form?.providerId;
  const model = form?.model;
  const revision = form?.credentialRevision;
  return typeof providerId === "string" &&
    typeof model === "string" &&
    typeof revision === "string" &&
    /^\d+$/.test(revision)
    ? { providerId, model, credentialRevision: Number(revision) }
    : undefined;
};

/** A key's dialog whose provider's key or address changed since it was drawn: nothing was sent. */
const movedNotice: View.Notice = {
  title: "It changed since it was shown",
  message:
    "This provider's key or where its calls go changed since this was shown, so nothing was sent. This is how it stands now.",
  code: "connection_changed",
  status: 409
};

/**
 * What a key's dialog showed and its form sends back, the revision of the key it was drawn at and
 * where the provider's calls went then, or none when it isn't all there. Both are compared: a
 * restored database can hand a revision out again for another address.
 */
const shownOf = (form: Readonly<Record<string, unknown>> | null) => {
  const revision = form?.credentialRevision;
  const destination = form?.destination;
  return typeof revision === "string" && /^\d+$/.test(revision) && typeof destination === "string"
    ? { revision: Number(revision), destination }
    : undefined;
};
/** Whether a key's form was drawn from the provider as one read of it stands now. */
const showsNow = (
  shown: ReturnType<typeof shownOf>,
  now: ConnectionStore.ProviderDestination
): shown is NonNullable<ReturnType<typeof shownOf>> =>
  shown !== undefined &&
  shown.revision === now.credentialRevision &&
  shown.destination === (now.destination?.name ?? "");

/**
 * A key check that never sent its key, for an OpenAI-compatible provider whose address the dial
 * refused or that isn't one Patchy keeps: the address's to change, as its row says. Check key and
 * Resume both answer it, under their own titles.
 */
const undialled = (
  refused: Check.KeyCheckRefused,
  id: string,
  proposalId?: string
): View.Notice => ({
  ...refusal(refused),
  message:
    "Its address doesn't resolve, resolves to an address that isn't public, or isn't one Patchy keeps, so its key wasn't sent. Change address gives it one, with a key for it.",
  next: {
    href: workspaceUrl(View.modelsDialogPath(id, "readdress"), proposalId),
    label: "Change address"
  }
});
/** Whether a refused key check is about an OpenAI-compatible provider's address, not its key. */
const isUndialled = (refused: Check.KeyCheckRefused, provider: Models.Provider) =>
  refused.reason === "address" && provider === "openai-compatible";

/** A refusal's way out to Edit the role. */
const editRole = (id: string, proposalId?: string) => ({
  href: workspaceUrl(View.modelsDialogPath(id, "edit"), proposalId),
  label: "Edit role"
});

/**
 * A test call's refusal in its own words, for the admin looking at the role: what happened, then,
 * for any refusal whose request may have gone (`details.sent` anything but `false`), that it may
 * have been charged, then what to do on this page, or that there is nothing to. A provider's
 * failure names the provider the call read the role on, the one its form confirmed, by the name
 * `attempt` kept, and offers Replace key only while that provider still holds the key that was
 * refused; the rest is read against the role as it now stands, so a role deleted while the call
 * ran says so and is offered nothing. `Errors.ts`'s words are a patch viewer's; these are the
 * test call's.
 */
const testRefusal = (
  error: Runtime.RuntimeError,
  records: ModelsView.Records,
  id: string,
  confirmed: NonNullable<ReturnType<typeof confirmationOf>>,
  attempt: ModelsSource.Attempt,
  proposalId?: string
): View.Notice => {
  const role = records.roles.find((item) => item.id === id);
  const provider = records.providers.find((item) => item.id === confirmed.providerId);
  // As the call read it, so a provider deleted while the call was out keeps its name.
  const target = attempt.provider ?? provider;
  const named = target === undefined ? "The provider" : ModelsView.providerName(target);
  const details = "details" in error ? error.details : undefined;
  const sent = details !== undefined && "sent" in details ? details.sent : undefined;
  const reason = "reason" in error && typeof error.reason === "string" ? error.reason : undefined;
  // What to do next, for a role that is still there: Edit it, or run its test call again. For one
  // deleted meanwhile, that it is gone, with nothing to do.
  const gone = {
    then: "The role was deleted while the call ran, so there is nothing more to test."
  };
  const editing = (then: string) =>
    role === undefined ? gone : { then, next: editRole(id, proposalId) };
  const again = (then: string) =>
    role === undefined
      ? gone
      : {
          then,
          next: {
            href: workspaceUrl(View.modelsDialogPath(id, "test"), proposalId),
            label: "Test call again"
          }
        };
  const words = ((): {
    readonly message: string;
    readonly then?: string;
    readonly next?: View.Notice["next"];
  } => {
    switch (error.code) {
      case "access_denied":
        return role === undefined
          ? {
              message:
                "The role was deleted while the call waited, so nothing was sent and there is nothing to test."
            }
          : role.status !== "connected"
            ? {
                message: "The role was paused while the call waited, so nothing was sent.",
                then: "Resume it to test it.",
                next: {
                  href: workspaceUrl(`${ModelsView.path}#${idFor("role", id)}`, proposalId),
                  label: "Go to the role"
                }
              }
            : provider !== undefined && provider.status !== "connected"
              ? {
                  message: `Its provider, ${named}, was paused while the call waited, so nothing was sent.`,
                  then: "Resume the provider to test it.",
                  next: {
                    href: workspaceUrl(
                      `${ModelsView.path}#${idFor("provider", provider.id)}`,
                      proposalId
                    ),
                    label: "Go to the provider"
                  }
                }
              : {
                  message:
                    "The call was no longer allowed when it was about to be sent, so nothing was sent.",
                  ...again("Try again.")
                };
      case "source_unavailable":
        switch (reason) {
          case "unreachable":
            // An address the dial won't take is the address's to change, not a retry's, and only
            // Change address sets one: Replace key keeps the address it can read.
            if ("refusedAddress" in error && error.refusedAddress !== undefined)
              return {
                message:
                  error.refusedAddress === "private"
                    ? `${named}'s address resolves to an address that isn't public, which Patchy never dials, so nothing was sent.`
                    : `Patchy can't read or dial the address ${named} holds, so nothing was sent.`,
                then:
                  error.refusedAddress === "private"
                    ? "Change it to an address that resolves to public ones."
                    : "Change address gives it one, with a key for it.",
                ...(provider === undefined
                  ? {}
                  : {
                      next: {
                        href: workspaceUrl(
                          View.modelsDialogPath(provider.id, "readdress"),
                          proposalId
                        ),
                        label: "Change address"
                      }
                    })
              };
            return sent === true
              ? {
                  message: `The connection to ${named} dropped after the request was sent, so whether it answered is unknown.`,
                  ...again("Run it again.")
                }
              : { message: `${named} couldn't be reached.`, ...again("Try again shortly.") };
          case "key":
            // The key the call was sent with, still the provider's and still the role's: Replace
            // key fixes one the provider refused, and is one way out for one it accepted that may
            // not make this call, a permission the key lacks. Otherwise the refusal is of a key or
            // a mapping that's gone.
            return provider !== undefined &&
              provider.credentialRevision === confirmed.credentialRevision &&
              role?.role.providerId === provider.id
              ? {
                  ...("permission" in error && error.permission === true
                    ? {
                        message: `${named} accepted the key, but it isn't allowed to call this model.`,
                        then: `${
                          provider.integration === "openai"
                            ? "Give the key, or its owner's role in the project, permission to call models"
                            : provider.integration === "bedrock"
                              ? "Give the key's IAM identity permission to call this model"
                              : "Give the key permission to call this model"
                        }, or use a key that has it.`
                      }
                    : {
                        message: `${named} doesn't accept the company's key.`,
                        then: "Replace key fixes it."
                      }),
                  next: {
                    href: workspaceUrl(View.modelsDialogPath(provider.id, "rotate"), proposalId),
                    label: "Replace key"
                  }
                }
              : role === undefined
                ? { message: `${named} didn't accept the key the call was sent with.`, ...gone }
                : {
                    message: `${named} didn't accept the key the call was sent with, and the role, its provider or its key changed while the call ran.`,
                    ...again("Run it again to test them as they are now.")
                  };
          case "access":
            return {
              message: `${named} refused access, which a new key won't change.`,
              then: "Check the provider's network rules and that its account is active."
            };
          case "policy":
            return {
              message: `${named} refused the request under rules set on it for the key or its workspace, such as an allowlist of models or a guardrail.`,
              then: "Check the provider's own settings."
            };
          case "provider":
            return sent === false
              ? {
                  message:
                    "The role's provider isn't available on this server, so nothing was sent.",
                  ...editing("Edit the role to move it to a provider this server knows.")
                }
              : { message: `${named} failed to answer.`, ...again("Try again shortly.") };
          case "stopped":
            return {
              message: "The model stopped before it finished, for a reason Patchy doesn't report.",
              ...editing("Try again, or Edit the role to use another model.")
            };
          case "answer":
            return {
              message: `${named} answered in a shape Patchy doesn't read.`,
              ...editing("Try again, or Edit the role to use another model.")
            };
          case "model":
            return {
              message: `${confirmed.model} can't take ${role === undefined ? "this kind of call" : `a ${role.role.kind} call`} on ${named}, so nothing was sent.`,
              ...editing("Edit the role to map it to a model that can.")
            };
          default:
            return { message: "The company service is unavailable.", ...again("Try again.") };
        }
      case "rate_limited":
        // The company's minute says so in its own words, with when; the host's limiter full of
        // others' keys is no fault of the company's.
        return "limitId" in error && error.limitId === "models.test.calls.perMinute"
          ? { message: error.message }
          : {
              message:
                "This server is handling too many requests to count this one, so nothing was sent.",
              ...again("Try again shortly.")
            };
      case "source_rate_limited":
        return "limit" in error && error.limit === "quota"
          ? {
              message: `${named} refused for the account's billing, credit or spend limit.`,
              then: "Check the provider's billing."
            }
          : {
              message: `${named} is limiting this key's requests for now.`,
              ...again("Try again shortly.")
            };
      case "model_refused":
        return {
          message: "The model declined to answer the test call.",
          ...editing("Edit the role to use another model.")
        };
      case "output_truncated":
        return "stop" in error && error.stop === "context_window"
          ? {
              message: "The model filled its context window before it finished answering.",
              ...editing("Run it again, or Edit the role to try another model.")
            }
          : {
              message:
                "The model stopped at the test call's 256-token cap, or its context window, before it finished answering.",
              ...editing(
                "Run it again. A model that keeps stopping here is spending the test's small allowance thinking, which doesn't mean a patch's calls with a larger cap will fail. Edit the role to try another model."
              )
            };
      case "timeout":
        return sent === false
          ? {
              message:
                "Too little of the test call's time was left to send it, so nothing was sent.",
              ...again("Try again.")
            }
          : {
              message:
                "The model didn't answer within the test call's time, so Patchy closed the connection.",
              ...editing("Try again, or Edit the role to use a faster model.")
            };
      case "busy":
        // The host's queue names the limit it was full at; a host that began draining, none.
        return "limitId" in error && typeof error.limitId === "string"
          ? {
              message: "Too many model calls are running on this server, so nothing was sent.",
              ...again("Try again shortly.")
            }
          : { message: drainingWords };
      case "invalid_request":
        return {
          message: `${named} refused the request as invalid, which can mean its model doesn't take it.`,
          ...editing("Edit the role to check its model.")
        };
      case "too_large":
        return {
          message: `${named}'s answer was larger than Patchy reads.`,
          ...editing("Try again, or Edit the role to use another model.")
        };
      default:
        return { message: error.message };
    }
  })();
  // What happened, then whether it may have been charged, then what to do.
  return {
    title: "The test call failed",
    message: `${words.message}${sent === false ? "" : " It may have been charged."}${words.then === undefined ? "" : ` ${words.then}`}`,
    code: error.code,
    status: error.status,
    ...(words.next === undefined ? {} : { next: words.next })
  };
};

/** Whether a test call's refusal is a change since its dialog was shown, which redraws it. */
const changed = (error: Runtime.RuntimeError) =>
  "reason" in error && error.reason === "connection_changed";

/** Where a change lands: the page, at the record it changed, with its receipt. */
const landed = (result: Result, anchor?: string, proposalId?: string): ConnectionPage.Page => ({
  title: "Models",
  body: "",
  redirect: workspaceUrl(
    `${ModelsView.path}?result=${result}${anchor === undefined ? "" : `#${anchor}`}`,
    proposalId
  )
});

const connect = Effect.fn("ModelsPage.connect")(function* (
  viewer: RequireSession.Viewer["Service"],
  provider: Models.Provider
) {
  const form = yield* ConnectionPage.formBody;
  const submitted = ConnectionPage.submittedOf(form);
  // A refused connect keeps what was typed, except the key.
  const refused = (notice: View.Notice) => connectForm(viewer, provider, submitted, notice);
  if (form === null) return yield* refused(ConnectionPage.unreadable);
  const store = yield* ConnectionStore.ConnectionStore;
  const words = ProviderPage.pages[provider];
  return yield* Effect.gen(function* () {
    const providers = yield* store.providers(viewer.company.id);
    const handle = named(provider, providers) ? { handle: (submitted.handle ?? "").trim() } : {};
    // A name it can't take, or one of its type already has, is refused before anything is sent.
    if (handle.handle !== undefined && !Companies.isHandle(handle.handle))
      return yield* new ConnectionStore.InvalidConnectionHandle({});
    if (providers.some((item) => item.integration === provider && item.handle === handle.handle))
      return yield* new ConnectionStore.ConnectionHandleTaken({});
    // The key is checked first, for free, holding no transaction while the provider answers,
    // and who may connect it is read again once it has.
    const credentials = words.credentials(submitted);
    yield* waited(viewer, checkTyped(viewer, provider, credentials));
    const connected = yield* store.connectProvider(
      {
        companyId: viewer.company.id,
        userId: viewer.user.id,
        provider,
        ...handle,
        credentials,
        checked: true
      },
      yield* reporter(viewer)
    );
    return landed("connect", idFor("provider", connected.id), viewer.workspace?.proposal?.id);
  }).pipe(
    // A value the store refused reads under its field, a name under Name. One refused because
    // its admin stopped being one while it waited draws nothing more: `submit` answers it.
    Effect.catch((error) =>
      error._tag === "ConnectionAdministrationDenied" ||
      error._tag === "ConnectionAdministrationUnreadable"
        ? Effect.fail(error)
        : refused(refusal(error))
    )
  );
});

const act = Effect.fn("ModelsPage.act")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string,
  kind: ModelsView.Action
) {
  // A draining host takes no new test call, before its form or anything of the company's is read.
  if (kind === "test") {
    const runtime = yield* Effect.serviceOption(Runtime.Runtime);
    if (Option.isSome(runtime) && (yield* runtime.value.draining))
      return drainingTest(viewer.workspace?.proposal?.id);
  }
  const form = yield* ConnectionPage.formBody;
  const submitted = ConnectionPage.submittedOf(form);
  const audience = ConnectionPage.audienceChoice(form);
  // A refused change draws its dialog again with what was sent; a refused Resume or Check key,
  // the page, its notice over every field.
  const refused = (notice: View.Notice) =>
    kind === "reconnect" || kind === "check" || kind === "test"
      ? page(viewer, {
          message: notice.message,
          ...(notice.title === undefined ? {} : { title: notice.title }),
          ...(notice.code === undefined ? {} : { code: notice.code }),
          ...(notice.status === undefined ? {} : { status: notice.status }),
          ...(notice.next === undefined ? {} : { next: notice.next })
        })
      : notice.code === "connection_changed"
        ? // Saved over by someone else since it was drawn: the form as the role is now.
          dialogPage(viewer, id, kind, { notice })
        : dialogPage(viewer, id, kind, {
            ...(kind === "edit" ? confirmationsOf(form ?? {}) : {}),
            submitted,
            audience,
            // One a record now refuses for what it holds, such as a role a patch just declared,
            // draws that dialog's own words for it rather than the refusal's again.
            ...(notice.code === "connection_in_use" || notice.code === "provider_in_use"
              ? { status: notice.status }
              : {
                  // Edit shows its kind fixed: a provider that can't serve it is the choice at fault.
                  notice:
                    kind === "edit" && notice.field === "kind"
                      ? { ...notice, field: "provider" }
                      : notice
                })
          });
  if (form === null) return yield* refused(ConnectionPage.unreadable);
  const store = yield* ConnectionStore.ConnectionStore;
  const input = { companyId: viewer.company.id, userId: viewer.user.id, id };
  const report = yield* reporter(viewer);
  return yield* Effect.gen(function* () {
    switch (kind) {
      case "disconnect": {
        // Committed, it lands at what it changed, which its answer names: nothing more is read.
        const changed = yield* store.changeModels({ ...input, change: { kind: "pause" } }, report);
        return landed(
          kind,
          idFor(changed.integration === "models" ? "role" : "provider", id),
          viewer.workspace?.proposal?.id
        );
      }
      case "reconnect": {
        // A paused provider resumes on its key's check: a key that fails it stays paused, the
        // failure kept as its last check, and one replaced or refused by a later check meanwhile
        // isn't resumed. A connected one, or a role, checks nothing and resumes as the store does.
        const key = yield* store
          .providerKey(viewer.company.id, id)
          .pipe(Effect.catchTags({ ConnectionNotFound: () => Effect.succeed(undefined) }));
        let passed: { readonly revision: number; readonly startedAt: string } | undefined;
        if (key !== undefined && key.status === "disconnected") {
          const outcome = yield* waited(
            viewer,
            Effect.result(
              checked(viewer, (yield* ModelsSource.Source).check(key.integration, key.credentials))
            )
          );
          if (Result.isFailure(outcome)) {
            const error = outcome.failure;
            // A refusal a check begun later overtook is no longer the key's word: as Check key
            // answers it, the provider changed meanwhile.
            if (
              error._tag === "ModelsKeyCheckRefused" &&
              (yield* store.recordKeyCheck({
                ...input,
                revision: key.credentialRevision,
                startedAt: key.startedAt,
                outcome: error.reason
              })) === "overtaken"
            )
              return yield* new ConnectionStore.ConnectionChanged({});
            return yield* refused(
              error._tag === "ModelsKeyCheckRefused" && isUndialled(error, key.integration)
                ? {
                    ...undialled(error, id, viewer.workspace?.proposal?.id),
                    title: "It stays paused"
                  }
                : { ...refusal(error), title: "It stays paused" }
            );
          }
          passed = { revision: key.credentialRevision, startedAt: key.startedAt };
        }
        // What it left stopped comes from its own transaction; nothing more is read.
        const changed = yield* store.changeModels(
          {
            ...input,
            change: { kind: "resume", ...(passed === undefined ? {} : { checked: passed }) }
          },
          report
        );
        return landed(
          changed.stopped === "roles"
            ? "reconnect-kept"
            : changed.stopped === "provider"
              ? "reconnect-stopped"
              : changed.stopped === "unknown"
                ? "reconnect-unplaced"
                : "reconnect",
          idFor(changed.integration === "models" ? "role" : "provider", id),
          viewer.workspace?.proposal?.id
        );
      }
      case "check": {
        // Check key: the stored key's free check, its outcome kept as its last for the key it
        // read, whichever way it went, unless a check of that key begun later ended first.
        const key = yield* store.providerKey(viewer.company.id, id);
        const outcome = yield* waited(
          viewer,
          Effect.result(
            checked(viewer, (yield* ModelsSource.Source).check(key.integration, key.credentials))
          )
        );
        if (Result.isFailure(outcome) && outcome.failure._tag === "ModelsChecksLimited")
          return yield* refused(refusal(outcome.failure));
        const failed =
          Result.isFailure(outcome) && outcome.failure._tag === "ModelsKeyCheckRefused"
            ? outcome.failure
            : undefined;
        const kept = yield* store.recordKeyCheck({
          ...input,
          revision: key.credentialRevision,
          startedAt: key.startedAt,
          outcome: failed === undefined ? "ok" : failed.reason
        });
        if (kept === "overtaken") return yield* new ConnectionStore.ConnectionChanged({});
        if (failed !== undefined)
          return yield* refused(
            isUndialled(failed, key.integration)
              ? {
                  ...undialled(failed, id, viewer.workspace?.proposal?.id),
                  title: "Patchy can't dial its address"
                }
              : { ...refusal(failed), title: "Its key was refused" }
          );
        return landed("check", idFor("provider", id), viewer.workspace?.proposal?.id);
      }
      case "delete":
        yield* store.changeModels({ ...input, change: { kind: "delete" } }, report);
        return landed("delete", undefined, viewer.workspace?.proposal?.id);
      case "test": {
        // Its time runs from when the request arrived, as the dev door's does, never a client's.
        const arrived = Option.getOrUndefined(yield* Effect.serviceOption(ArrivedAt));
        const deadline =
          (arrived ?? (yield* Clock.currentTimeMillis)) +
          (yield* ContractLimits.get("tier2.action.deadline"));
        const records = yield* load(viewer);
        const role = records.roles.find((item) => item.id === id);
        if (role === undefined) return yield* absent(viewer, id);
        // A role that can't run says why, with its way out, spending nothing.
        const blocked = ModelsView.untestable(records, role, viewer.workspace?.proposal?.id);
        if (blocked !== undefined)
          return yield* refused({
            title: "It can't take a test call",
            message: blocked.message,
            code: blocked.code,
            status: 409,
            next: blocked.next
          });
        // What the dialog showed is what it confirms; a form without it confirms nothing.
        const redraw = dialogPage(viewer, id, "test", { notice: changedNotice });
        const confirmed = confirmationOf(form);
        if (confirmed === undefined) return yield* redraw;
        // Its row in recent calls, an admin's call from no patch, begun only once the company's
        // minute admits it, so a refusal before then is no call; finished however it ends.
        const log = yield* RuntimeLog.RuntimeLog;
        const correlationId = yield* (yield* Cryptography.Cryptography).internalId("call");
        const row: { begun?: number; unsaved?: true } = {};
        const attempt: ModelsSource.Attempt = { sent: false };
        const begin = Effect.gen(function* () {
          yield* log
            .begin({
              companyId: viewer.company.id,
              userId: viewer.user.id,
              credentialKind: "admin",
              patchId: null,
              versionId: null,
              op: TestCall.requests[role.role.kind].op,
              resource: null,
              connectionId: role.id,
              correlationId,
              deadlineMs: Math.max(1, deadline - (yield* Clock.currentTimeMillis))
            })
            .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
          row.begun = yield* Clock.currentTimeMillis;
        });
        // The call checks the admin again with the role before it sends; once it answers, so
        // does the page, before it draws anything.
        const outcome = yield* waited(
          viewer,
          Effect.result(TestCall.run(input, role, { confirmed, deadline, attempt, begin })).pipe(
            Effect.tap((ended) =>
              Effect.gen(function* () {
                if (row.begun === undefined) return;
                const saved = yield* log
                  .finish({
                    correlationId,
                    outcome: Result.isSuccess(ended) ? "success" : "failure",
                    outcomeCode: Result.isFailure(ended) ? ended.failure.code : null,
                    durationMs: (yield* Clock.currentTimeMillis) - row.begun,
                    rowCount: null,
                    // The model its own first read sent to, and what the provider counted.
                    model: attempt.model ?? null,
                    inputTokens: attempt.usage?.inputTokens ?? null,
                    outputTokens: attempt.usage?.outputTokens ?? null
                  })
                  .pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false)
                  );
                if (!saved) row.unsaved = true;
              })
            )
          )
        );
        // An answer whose row couldn't be finished has no receipt to land on: what is known.
        if (Result.isSuccess(outcome))
          return row.unsaved
            ? yield* refused(unrecorded)
            : testLanded(id, correlationId, viewer.workspace?.proposal?.id);
        if (changed(outcome.failure)) return yield* redraw;
        return yield* refused(
          testRefusal(
            outcome.failure,
            yield* load(viewer),
            id,
            confirmed,
            attempt,
            viewer.workspace?.proposal?.id
          )
        );
      }
      case "rotate": {
        const provider = (yield* store.providers(viewer.company.id)).find((item) => item.id === id);
        if (provider === undefined) return yield* absent(viewer, id);
        // Where its calls go isn't asked again: the new key is sealed with the one it has, read
        // with its key's revision from one row, and one it can't keep, unreadable or no longer
        // taken, seals nothing.
        const now = yield* store.providerDestination(viewer.company.id, id);
        const destination = now.destination;
        const unkept = ConnectionStore.keptDestination(destination);
        if (unkept !== undefined) return yield* unkept;
        // The revision and the address the dialog was drawn at, against one read of both: a key
        // or a destination changed since sends nothing, and the dialog is drawn again as it
        // stands, so no key goes to an address its admin didn't see.
        const shown = shownOf(form);
        if (!showsNow(shown, now))
          return yield* dialogPage(viewer, id, "rotate", { notice: movedNotice });
        const credentials = ProviderPage.pages[provider.integration].credentials(
          destination?.name === undefined
            ? submitted
            : { ...submitted, [destination.value]: destination.name }
        );
        // The new key is checked first, as on connect, holding no transaction meanwhile; it
        // replaces the key it began from or none, so of two at once the later is refused.
        yield* waited(viewer, checkTyped(viewer, provider.integration, credentials));
        yield* store.changeModels(
          {
            ...input,
            change: {
              kind: "replaceKey",
              credentials,
              checked: true,
              revision: shown.revision
            }
          },
          report
        );
        return landed("rotate", idFor("provider", id), viewer.workspace?.proposal?.id);
      }
      case "readdress": {
        const provider = (yield* store.providers(viewer.company.id)).find((item) => item.id === id);
        if (provider?.integration !== "openai-compatible") return yield* absent(viewer, id);
        // From the key and address the dialog showed, against one read of both: one changed
        // since moves nothing.
        const shown = shownOf(form);
        if (!showsNow(shown, yield* store.providerDestination(viewer.company.id, id)))
          return yield* dialogPage(viewer, id, "readdress", { notice: movedNotice });
        // A new address with its key, sealed together and checked there, through the pinned dial,
        // before anything is saved; of two moves begun from the same key, the later is refused.
        const credentials = ProviderPage.pages[provider.integration].credentials(submitted);
        yield* waited(viewer, checkTyped(viewer, provider.integration, credentials));
        yield* store.changeModels(
          {
            ...input,
            change: {
              kind: "readdress",
              credentials,
              checked: true,
              revision: shown.revision
            }
          },
          report
        );
        return landed("readdress", idFor("provider", id), viewer.workspace?.proposal?.id);
      }
      case "add-role": {
        const fields = yield* decodeRole(form);
        if (fields.kind === undefined || !isKind(fields.kind))
          return yield* refused({
            message: "Choose what kind of role it is.",
            code: "invalid_request",
            status: 422,
            field: "kind"
          });
        const chosen = audienceOf(audience);
        if (chosen === undefined) return yield* new ConnectionStore.InvalidConnectionAudience({});
        const role = yield* store.createRole(
          {
            companyId: viewer.company.id,
            userId: viewer.user.id,
            handle: fields.handle.trim(),
            kind: fields.kind,
            description: fields.description,
            providerId: id,
            model: fields.model.trim(),
            audience: chosen,
            blockGuests: form.blockGuests === "1"
          },
          report
        );
        return landed("add-role", idFor("role", role.id), viewer.workspace?.proposal?.id);
      }
      case "edit": {
        const saved = yield* edit(viewer, id, form, audience, report);
        if (!("refused" in saved)) return saved;
        // Asked for its model on another provider: the form again, carrying which, so the same
        // answer sent back stands.
        return "modelFor" in saved
          ? yield* dialogPage(viewer, id, "edit", {
              ...confirmationsOf(form),
              submitted,
              audience,
              notice: saved.refused,
              modelFor: saved.modelFor
            })
          : yield* refused(saved.refused);
      }
    }
  }).pipe(
    // Refused because its admin stopped being one while it waited, it draws nothing more of the
    // company's: the route answers it as it answers anyone not an admin; one whose authority
    // couldn't be read again, as a service that's down.
    Effect.catch((error) =>
      error._tag === "ConnectionAdministrationDenied" ||
      error._tag === "ConnectionAdministrationUnreadable"
        ? Effect.fail(error)
        : refused(
            error._tag === "SchemaError"
              ? kind === "add-role" || kind === "edit"
                ? incompleteRole
                : ConnectionPage.incomplete
              : error._tag === "SqlError"
                ? {
                    message: "Company service unavailable.",
                    code: "source_unavailable",
                    status: 503
                  }
                : refusal(error)
          )
    )
  );
});

/**
 * Edit's save: the store saves all of it in one transaction, from the revision the form was drawn
 * from, or refuses it whole. Changing the provider to another type asks for its model there,
 * since a model id means nothing to another provider. A narrower audience that cuts off live
 * patches warns first, naming them; Save anyway confirms that warning alone.
 */
const edit = Effect.fn("ModelsPage.edit")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string,
  form: Readonly<Record<string, string | ReadonlyArray<string>>>,
  audience: ConnectionPage.AudienceChoice,
  report: ConnectionStore.ModelsReport
) {
  const store = yield* ConnectionStore.ConnectionStore;
  const fields = yield* decodeEdit(form);
  const chosen = audienceOf(audience);
  if (chosen === undefined) return yield* new ConnectionStore.InvalidConnectionAudience({});
  const records = yield* load(viewer);
  const drawn = yield* store.roleForEdit(viewer.company.id, id);
  const role = drawn.role;
  // Whatever the store would refuse first is refused first: a stale form, then a provider that
  // can't serve the role's kind, then a model it doesn't list where it lists them, then on
  // OpenRouter a model its rule refuses, before this page asks anything.
  if (fields.revision !== drawn.revision) return yield* new ConnectionStore.ConnectionChanged({});
  const target = records.providers.find((item) => item.id === fields.providerId);
  if (target === undefined)
    return {
      refused: {
        message: "Choose the provider it maps to.",
        code: "invalid_request",
        status: 422,
        field: "provider"
      } satisfies View.Notice
    };
  if (!Models.serves(target.integration, role.role.kind))
    return yield* new ConnectionStore.RoleKindUnsupported({ kind: role.role.kind });
  const model = fields.model.trim();
  // A provider that lists its models for the role's kind refuses another as the store would,
  // rather than ask a question whose yes it would refuse.
  const listed = Models.listedModels(target.integration, role.role.kind);
  if (listed !== undefined && !listed.includes(model))
    return yield* new ConnectionStore.ModelNotServed({ kind: role.role.kind, models: listed });
  // On OpenRouter, an id no provider names a model by reads as the store's own refusal of one,
  // as on Add role, and one its rule refuses in that reason's words, never asked about.
  if (target.integration === "openrouter") {
    if (!Models.isModelId(model)) return yield* new ConnectionStore.InvalidModelId({});
    const unmapped = Models.ineligible(target.integration, model);
    if (unmapped !== undefined)
      return yield* new ConnectionStore.InvalidModelId({
        provider: target.integration,
        reason: unmapped
      });
  }
  // Moving to another type of provider with the model unchanged asks once whether that is its
  // name there too; sent back for the same provider, the answer stands. A role on a provider
  // this host doesn't know had its model cleared from the form already.
  const before = records.providers.find((item) => item.id === role.role.providerId);
  if (
    before !== undefined &&
    mappedHere(records, role) &&
    before.integration !== target.integration &&
    model === role.role.model &&
    form.modelFor !== target.id
  )
    return {
      refused: {
        message: `Is ${model} the ${ProviderPage.pages[target.integration].model.label.toLowerCase()} name on ${ModelsView.providerName(target)} too? Save again to keep it, or change it.`,
        code: "invalid_model_id",
        status: 422,
        field: "model"
      } satisfies View.Notice,
      modelFor: target.id
    };
  const acknowledged = Option.getOrUndefined(
    decodeAcknowledged(typeof form.acknowledged === "string" ? form.acknowledged : "")
  );
  return yield* store
    .editRole(
      {
        companyId: viewer.company.id,
        userId: viewer.user.id,
        id,
        revision: fields.revision,
        providerId: target.id,
        model,
        description: fields.description,
        audience: chosen,
        blockGuests: form.blockGuests === "1",
        ...(acknowledged === undefined ? {} : { acknowledged })
      },
      report
    )
    .pipe(
      Effect.as(landed("edit", idFor("role", id), viewer.workspace?.proposal?.id)),
      Effect.catchTags({
        // Warned, nothing saved: the form again with the patches it would stop, and what Save
        // anyway must send back to confirm exactly this.
        ConnectionCutsOff: (warned) =>
          dialogPage(viewer, id, "edit", {
            ...confirmationsOf(form),
            submitted: ConnectionPage.submittedOf(form),
            audience,
            cutOff: warned.patches,
            acknowledged: encodeAcknowledged({ audience: chosen, ids: warned.ids }),
            status: 409
          })
      })
    );
});

/**
 * The confirmations an Edit form already carries, which each redraw sends back: the provider its
 * model was asked about, and the cut-off it warned of. The page and the store each still check
 * that what was confirmed is what is saved.
 */
const confirmationsOf = (form: Readonly<Record<string, string | ReadonlyArray<string>>>) => ({
  ...(typeof form.modelFor === "string" && form.modelFor !== "" ? { modelFor: form.modelFor } : {}),
  ...(typeof form.acknowledged === "string" && form.acknowledged !== ""
    ? { acknowledged: form.acknowledged }
    : {})
});

/** Whether a role's provider is one of the company's here that can serve its kind. */
const mappedHere = (records: ModelsView.Records, role: ConnectionStore.ModelsConnection) =>
  records.providers.some(
    (item) => item.id === role.role.providerId && Models.serves(item.integration, role.role.kind)
  );

/** Runs an admin's change; a refusal re-renders where it came from. */
export const submit = Effect.fn("ModelsPage.submit")(function* (
  viewer: RequireSession.Viewer["Service"],
  change: Change
) {
  // Refused before the body is read: a member's form never reaches the store. An admin demoted
  // while their connect waited gets what a member gets; a change under the page fails with the
  // denial, which its route answers as it answers anyone not an admin.
  if (viewer.role !== "admin")
    return yield* change.kind === "connect" ? unshipped(viewer, change.provider) : absent(viewer);
  return yield* change.kind === "connect"
    ? connect(viewer, change.provider).pipe(
        Effect.catchTags({
          ConnectionAdministrationDenied: () => Effect.fail(unshipped(viewer, change.provider))
        })
      )
    : act(viewer, change.id, change.kind);
});
