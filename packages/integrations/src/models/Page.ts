import { Analytics } from "@patchy/analytics";
import { ModelRoleKind } from "@patchy/api";
import type { RequireSession } from "@patchy/auth";
import { Teams } from "@patchy/companies";
import { idFor } from "@patchy/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ConnectFrame from "../ConnectFrame.js";
import * as ConnectionPage from "../ConnectionPage.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as View from "../ConnectionsView.js";
import type * as Fields from "../Fields.js";
import * as Models from "./Models.js";
import * as ProviderPage from "./ProviderPage.js";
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
  rotate: "Key replaced.",
  disconnect: "Paused.",
  reconnect: "Resumed.",
  // What a Resume leaves stopped, read before it.
  "reconnect-kept": "Resumed. Its roles paused on their own stay paused.",
  "reconnect-stopped": "Resumed. It stays stopped until its provider resumes.",
  "reconnect-unplaced":
    "Resumed. It stays stopped until Edit moves it to a provider this server knows.",
  delete: "Deleted."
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
const refusal = (error: ConnectionStore.ConnectionError): View.Notice => {
  const notice = ConnectionPage.refusal(error);
  const field =
    error._tag === "InvalidProviderCredentials" || error._tag === "ProviderDestinationFixed"
      ? error.value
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
  return { providers, roles, usage } satisfies ModelsView.Records;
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
  action: Exclude<ModelsView.Action, "reconnect">,
  form: ModelsView.Form & {
    readonly status?: number;
    readonly acknowledged?: string;
    /** The provider a redraw asked for the role's model on, as a confirmation sends it back. */
    readonly modelFor?: string;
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
            form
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
          return ModelsView.editRole({
            role: current,
            records,
            company: viewer.company.name,
            teams: yield* teams(),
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
  if (action !== undefined) return yield* dialogPage(viewer, query.get(action) ?? "", action);
  const key = query.get("result");
  return yield* page(viewer, key !== null && isResult(key) ? { message: results[key] } : undefined);
});

/**
 * What a Resume of `id` would leave stopped, for its receipt: a provider's roles paused on their
 * own, or a role's provider that is paused or this server doesn't know.
 */
const resumed = Effect.fn("ModelsPage.resumed")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string
) {
  const records = yield* load(viewer);
  const role = records.roles.find((item) => item.id === id);
  if (role === undefined)
    return records.roles.some(
      (item) => item.role.providerId === id && item.status === "disconnected"
    )
      ? "reconnect-kept"
      : "reconnect";
  return role.role.provider === null
    ? "reconnect-unplaced"
    : role.role.provider.status !== "connected"
      ? "reconnect-stopped"
      : "reconnect";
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
    const handle = named(provider, yield* store.providers(viewer.company.id))
      ? { handle: (submitted.handle ?? "").trim() }
      : {};
    const connected = yield* store.connectProvider(
      {
        companyId: viewer.company.id,
        userId: viewer.user.id,
        provider,
        ...handle,
        credentials: words.credentials(submitted)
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
  // A refused change draws its dialog again with what was sent; a refused Resume, the page.
  const refused = (notice: View.Notice) =>
    kind === "reconnect"
      ? page(viewer, notice)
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
      case "disconnect":
      case "reconnect": {
        // What a Resume leaves stopped is read before it, for its receipt alone: unread, it
        // says only that it resumed. Committed, it lands at what it changed, which its answer
        // names: nothing more is read.
        const result =
          kind === "disconnect"
            ? kind
            : yield* resumed(viewer, id).pipe(Effect.orElseSucceed(() => "reconnect" as const));
        const changed = yield* store.changeModels(
          { ...input, change: { kind: kind === "disconnect" ? "pause" : "resume" } },
          report
        );
        return landed(result, idFor(changed.integration === "models" ? "role" : "provider", id));
      }
      case "delete":
        yield* store.changeModels({ ...input, change: { kind: "delete" } }, report);
        return landed("delete");
      case "rotate": {
        const provider = (yield* store.providers(viewer.company.id)).find((item) => item.id === id);
        if (provider === undefined) return yield* absent(viewer, id);
        // Where its calls go isn't asked again: the new key is sealed with the one it has, and
        // one whose stored credentials don't say can't be kept, so nothing is sealed.
        const destination = yield* store.providerDestination(viewer.company.id, id);
        if (destination !== undefined && destination.name === undefined)
          return yield* new ConnectionStore.ProviderDestinationUnreadable({
            value: destination.value
          });
        yield* store.changeModels(
          {
            ...input,
            change: {
              kind: "replaceKey",
              credentials: ProviderPage.pages[provider.integration].credentials(
                destination?.name === undefined
                  ? submitted
                  : { ...submitted, [destination.value]: destination.name }
              )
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
        return landed("add-role", idFor("role", role.id));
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
      Effect.as(landed("edit", idFor("role", id))),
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
