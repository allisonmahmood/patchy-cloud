import { Analytics } from "@patchy/analytics";
import { ModelRoleKind } from "@patchy/api";
import type { RequireSession } from "@patchy/auth";
import { Companies, Teams } from "@patchy/companies";
import { idFor } from "@patchy/core";
import { ContractLimits, Limits } from "@patchy/limits";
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

const dialogs = ["add-role", "rotate", "disconnect", "delete", "edit"] as const;

/** A change an admin submits. */
export type Change =
  | { readonly kind: "connect"; readonly provider: Models.Provider }
  | { readonly kind: ModelsView.Action; readonly id: string };

const results = {
  connect: "Provider connected.",
  "add-role": "Role added.",
  edit: "Role saved.",
  // Saved though its provider couldn't say whether it has the model; its first call will.
  "add-role-unchecked": "Role added. Its model couldn't be checked with its provider just now.",
  "edit-unchecked": "Role saved. Its model couldn't be checked with its provider just now.",
  rotate: "Key replaced.",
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

const isDescription = Schema.is(ConnectionStore.Description);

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
/** A model its provider says it hasn't for the company's key, refused when a role is saved. */
class ModelNotFound extends Schema.TaggedError<ModelNotFound>()("ModelsModelNotFound", {
  provider: Models.Provider,
  model: Schema.String
}) {
  readonly code = "model_not_found";
  readonly status = 400;
  override get message() {
    return `${Models.labels[this.provider]} has no model ${this.model} for this key. Check its name.`;
  }
}

/**
 * Spends one read from a company's bucket on this host: `models.checks.perMinute` for an admin's
 * own key checks, `models.suggestions.perMinute` for a role's suggestions and its model's lookup,
 * so opening dialogs never uses up what replacing a leaked key needs. Answers how long to wait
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
 * Bedrock, or the resource or region that has no address; none for a refusal no field owns, an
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
      return refused.provider === "bedrock" ? "region" : "resource";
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
 * no longer an admin starts no second read and is drawn nothing.
 */
const suggestions = Effect.fn("ModelsPage.suggestions")(function* (
  viewer: RequireSession.Viewer["Service"],
  provider: ConnectionStore.ModelProvider,
  kinds: ReadonlyArray<ModelRoleKind>
) {
  const source = yield* ModelsSource.Source;
  const store = yield* ConnectionStore.ConnectionStore;
  const models: Array<string> = [];
  for (const kind of kinds) {
    const fixed = Models.listedModels(provider.integration, kind);
    if (fixed !== undefined) models.push(...fixed);
    else if (
      Check.reads[provider.integration].suggest.includes(kind) &&
      (yield* spend(viewer, "models.suggestions.perMinute")) === undefined
    ) {
      const key = yield* store.providerKey(viewer.company.id, provider.id);
      models.push(...(yield* source.models(provider.integration, key.credentials, kind)));
      // Authority read again after each wait, before another read starts or anything is drawn.
      yield* store.stillAdmin(viewer.company.id, viewer.user.id);
    }
  }
  return { models: Check.listed(models) } satisfies ModelsView.Suggestions;
});

/**
 * Whether `provider` has `model` for the company's key, asked once when a role is saved with a
 * model or provider chosen anew: a typo guard, not a promise the role can call. `skipped` where
 * nothing is looked up (every provider but Anthropic, `Check.reads`, and a kind whose models the
 * capability table lists, which the store refuses itself); `unknown` whenever the provider can't
 * say or the suggestions bucket is spent, which saves with a receipt saying so.
 */
const lookedUp = Effect.fn("ModelsPage.lookedUp")(function* (
  viewer: RequireSession.Viewer["Service"],
  provider: ConnectionStore.ModelProvider,
  kind: ModelRoleKind,
  model: string
) {
  if (
    Models.listedModels(provider.integration, kind) !== undefined ||
    !Check.reads[provider.integration].lookup.includes(kind)
  )
    return "skipped" as const;
  if ((yield* spend(viewer, "models.suggestions.perMinute")) !== undefined)
    return "unknown" as const;
  const key = yield* (yield* ConnectionStore.ConnectionStore).providerKey(
    viewer.company.id,
    provider.id
  );
  return yield* (yield* ModelsSource.Source).lookup(
    provider.integration,
    key.credentials,
    kind,
    model
  );
});

/**
 * A role's model refused before anything is sent, as the store would refuse it: of a kind the
 * provider doesn't serve, not one the capability table lists for the kind, not in a model id's
 * form, or one OpenRouter's own rule refuses.
 */
const modelProblem = (
  provider: Models.Provider,
  kind: ModelRoleKind,
  model: string
): ConnectionStore.ConnectionError | undefined => {
  if (!Models.serves(provider, kind)) return new ConnectionStore.RoleKindUnsupported({ kind });
  // A kind whose models are listed says what it takes, before any rule of an id's form.
  const fixed = Models.listedModels(provider, kind);
  if (fixed !== undefined && !fixed.includes(model))
    return new ConnectionStore.ModelNotServed({ kind, models: fixed });
  if (!Models.isModelId(model)) return new ConnectionStore.InvalidModelId({});
  const unmapped = Models.ineligible(provider, model);
  return unmapped === undefined
    ? undefined
    : new ConnectionStore.InvalidModelId({ provider, reason: unmapped });
};

/** The field each refusal is about, where a Models form has one. */
const fieldOf = (code: string | undefined): View.Field | undefined =>
  code === "invalid_connection_handle" || code === "connection_handle_taken"
    ? "handle"
    : code === "invalid_connection_description"
      ? "description"
      : code === "invalid_model_id" || code === "model_not_served" || code === "model_not_found"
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
  error: ConnectionStore.ConnectionError | Check.KeyCheckRefused | ChecksLimited | ModelNotFound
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
  return {
    providers,
    roles,
    usage,
    checks,
    now: yield* Clock.currentTimeMillis
  } satisfies ModelsView.Records;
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
    ...ModelsView.renderPage({ records, ...(notice === undefined ? {} : { notice }) }),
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
          return ModelsView.addRole({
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
          });
        case "rotate":
          return ModelsView.replaceKey(
            provider,
            yield* store.providerDestination(viewer.company.id, provider.id),
            form
          );
        case "disconnect":
          return ModelsView.pauseProvider(
            provider,
            yield* store.pauseReaches(viewer.company.id, provider.id),
            form
          );
        case "delete":
          return ModelsView.deleteProvider(records, provider, form);
        case "edit":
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
          // Suggestions from the provider the form names, as it opened or was sent back.
          const naming = records.providers.find(
            (item) =>
              item.id === (form.submitted?.providerId ?? current.role.providerId) &&
              Models.serves(item.integration, current.role.kind)
          );
          return ModelsView.editRole({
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
          });
        }
        case "disconnect":
          return ModelsView.pauseRole(
            role,
            yield* store.pauseReaches(viewer.company.id, role.id),
            form
          );
        case "delete":
          return ModelsView.deleteRole(role, records, form);
        case "add-role":
        case "rotate":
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
    ...ConnectFrame.render({
      integration: words.integration,
      spec,
      submitted,
      ...(placed === undefined ? {} : { notice: placed }),
      // Cancel goes back to where the provider was chosen.
      back:
        providers.length === 0
          ? { label: "Models", href: ModelsView.path }
          : { label: "Connect a provider", href: ModelsView.providersPath }
    }),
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
    return { title: "Connect a provider", ...ModelsView.renderProviders(yield* load(viewer)) };
  const action = dialogs.find((name) => query.has(name));
  // Opened afresh, a role's dialog suggests its models; someone no longer an admin when they
  // come gets what anyone not an admin gets.
  if (action !== undefined)
    return yield* dialogPage(viewer, query.get(action) ?? "", action, { suggest: true }).pipe(
      Effect.catchTags({ ConnectionAdministrationDenied: () => Effect.fail(absent(viewer)) })
    );
  const key = query.get("result");
  return yield* page(viewer, key !== null && isResult(key) ? { message: results[key] } : undefined);
});

/** Where a change lands: the page, at the record it changed, with its receipt. */
const landed = (result: Result, anchor?: string): ConnectionPage.Page => ({
  title: "Models",
  body: "",
  redirect: `${ModelsView.path}?result=${result}${anchor === undefined ? "" : `#${anchor}`}`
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
    return landed("connect", idFor("provider", connected.id));
  }).pipe(
    // A value the store refused reads under its field, a name under Name. One refused because
    // its admin stopped being one while it waited draws nothing more: `submit` answers it.
    Effect.catch((error) =>
      error._tag === "ConnectionAdministrationDenied" ? Effect.fail(error) : refused(refusal(error))
    )
  );
});

const act = Effect.fn("ModelsPage.act")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string,
  kind: ModelsView.Action
) {
  const form = yield* ConnectionPage.formBody;
  const submitted = ConnectionPage.submittedOf(form);
  const audience = ConnectionPage.audienceChoice(form);
  // A refused change draws its dialog again with what was sent; a refused Resume or Check key,
  // the page, its notice over every field.
  const refused = (notice: View.Notice) =>
    kind === "reconnect" || kind === "check"
      ? page(viewer, {
          message: notice.message,
          ...(notice.title === undefined ? {} : { title: notice.title }),
          ...(notice.code === undefined ? {} : { code: notice.code }),
          ...(notice.status === undefined ? {} : { status: notice.status })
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
        return landed(kind, idFor(changed.integration === "models" ? "role" : "provider", id));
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
            return yield* refused({ ...refusal(error), title: "It stays paused" });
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
          idFor(changed.integration === "models" ? "role" : "provider", id)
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
          return yield* refused({ ...refusal(failed), title: "Its key was refused" });
        return landed("check", idFor("provider", id));
      }
      case "delete":
        yield* store.changeModels({ ...input, change: { kind: "delete" } }, report);
        return landed("delete");
      case "rotate": {
        const provider = (yield* store.providers(viewer.company.id)).find((item) => item.id === id);
        if (provider === undefined) return yield* absent(viewer, id);
        // Where its calls go isn't asked again: the new key is sealed with the one it has, and
        // one it can't keep, unreadable or no longer taken, seals nothing.
        const destination = yield* store.providerDestination(viewer.company.id, id);
        const unkept = ConnectionStore.keptDestination(destination);
        if (unkept !== undefined) return yield* unkept;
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
              revision: provider.credentialRevision
            }
          },
          report
        );
        return landed("rotate", idFor("provider", id));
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
        const handle = fields.handle.trim();
        const model = fields.model.trim();
        // What the store would refuse without a provider is refused before one is asked.
        if (!Companies.isHandle(handle))
          return yield* new ConnectionStore.InvalidConnectionHandle({});
        if (!isDescription(fields.description))
          return yield* new ConnectionStore.InvalidConnectionDescription({});
        if (
          (yield* store.list(viewer.company.id)).some(
            (connection) => connection.integration === "models" && connection.handle === handle
          )
        )
          return yield* new ConnectionStore.ConnectionHandleTaken({});
        const provider = (yield* store.providers(viewer.company.id)).find((item) => item.id === id);
        if (provider === undefined) return yield* absent(viewer, id);
        const problem = modelProblem(provider.integration, fields.kind, model);
        if (problem !== undefined) return yield* problem;
        // Its model's name is asked of its provider once: a model it hasn't is refused, and one
        // it can't say of saves, the receipt saying so.
        const looked = yield* waited(viewer, lookedUp(viewer, provider, fields.kind, model));
        if (looked === "missing")
          return yield* new ModelNotFound({ provider: provider.integration, model });
        const role = yield* store.createRole(
          {
            companyId: viewer.company.id,
            userId: viewer.user.id,
            handle,
            kind: fields.kind,
            description: fields.description,
            providerId: id,
            model,
            audience: chosen,
            blockGuests: form.blockGuests === "1"
          },
          report
        );
        return landed(
          looked === "unknown" ? "add-role-unchecked" : "add-role",
          idFor("role", role.id)
        );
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
    // company's: the route answers it as it answers anyone not an admin.
    Effect.catch((error) =>
      error._tag === "ConnectionAdministrationDenied"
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
  // What the store would refuse without a provider is refused before one is asked: a model not
  // in an id's form, not one the capability table lists for the kind (OpenAI's decisions), or one
  // OpenRouter's own rule refuses, in that reason's words, never asked about.
  const problem = modelProblem(target.integration, role.role.kind, model);
  if (problem !== undefined) return yield* problem;
  if (!isDescription(fields.description))
    return yield* new ConnectionStore.InvalidConnectionDescription({});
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
  // A model or provider chosen anew is asked of the provider once, after every refusal and the
  // question that need none; a save that keeps both asks nothing.
  const looked =
    target.id !== role.role.providerId || model !== role.role.model
      ? yield* waited(viewer, lookedUp(viewer, target, role.role.kind, model))
      : ("skipped" as const);
  if (looked === "missing")
    return yield* new ModelNotFound({ provider: target.integration, model });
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
      Effect.as(landed(looked === "unknown" ? "edit-unchecked" : "edit", idFor("role", id))),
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
