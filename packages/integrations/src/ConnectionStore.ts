import type * as PatchVisibility from "./PatchVisibility.js";
import {
  AttioSnapshot,
  type ConnectionDeclaration,
  type ConnectionDetail,
  GithubSnapshot,
  ImapSnapshot,
  type Integration,
  ModelRoleKind,
  ModelsSnapshot,
  NotionSnapshot,
  PidgeonSnapshot,
  PostHogSnapshot
} from "@patchy/api";
import { Snapshot } from "@patchy/api/postgres-snapshot";
import * as Companies from "@patchy/companies/Companies";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import type * as CredentialKeys from "./CredentialKeys.js";
import * as PostgresSource from "./postgres/Source.js";
import * as PostHogSource from "./posthog/Source.js";
import type * as PidgeonKeys from "./pidgeon/Keys.js";
import type * as PidgeonLedger from "./pidgeon/Ledger.js";
import * as PidgeonSource from "./pidgeon/Source.js";
import * as AttioSource from "./attio/Source.js";
import * as NotionSource from "./notion/Source.js";
import * as ImapSource from "./imap/Source.js";
import type * as GithubAccess from "./github/Access.js";
import * as GithubConnection from "./github/Connection.js";
import type * as GithubSource from "./github/Source.js";
import * as Models from "./models/Models.js";

/** One line of at most 500 characters, with no NUL, which Postgres text can't hold. */
export const Description = Schema.String.check(
  Schema.isMaxLength(500),
  Schema.makeFilter((value) => !/[\r\n\0]/.test(value))
);
/** Who may build patches with a connection: everyone in the company, or the people on its teams. */
export const Audience = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("company") }),
  Schema.Struct({
    kind: Schema.Literal("teams"),
    teamIds: Schema.Array(Schema.String).check(Schema.isMinLength(1))
  })
]);
export type Audience = typeof Audience.Type;

const fields = {
  id: Schema.String,
  companyId: Schema.String,
  handle: Companies.Handle,
  description: Description,
  mode: Schema.Literal("company"),
  status: Schema.Literals(["connected", "disconnected"]),
  /** Patches that declare it turn their guests away while it's set; an admin's choice. */
  blockGuests: Schema.Boolean,
  credentialRevision: Schema.Int,
  metadataRevision: Schema.Int,
  lastTestedAt: Schema.NullOr(Schema.String),
  lastDiscoveredAt: Schema.NullOr(Schema.String),
  createdBy: Schema.String
};
export const PostgresConnection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("postgres"),
  display: PostgresSource.Display
});
export const PostHogConnection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("posthog"),
  display: PostHogSource.Display
});
export const PidgeonConnection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("pidgeon"),
  display: PidgeonSource.Display
});
export const AttioConnection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("attio"),
  display: AttioSource.Display
});
export const NotionConnection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("notion"),
  display: NotionSource.Display
});
export const ImapConnection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("imap"),
  display: ImapSource.Display
});
export const GithubConnectionRow = Schema.Struct({
  ...fields,
  integration: Schema.Literal("github"),
  display: GithubConnection.Display,
  /**
   * When a mint last found the App suspended on the connection's account, from its installation's
   * row, which every connection on it shares; null once a mint or check works again.
   */
  suspendedAt: Schema.NullOr(Schema.String)
});
const Status = Schema.Literals(["connected", "disconnected"]);
/**
 * A model role: its fixed kind, and the provider and model an admin mapped it to, which change.
 * It holds no credential of its own; its provider does.
 */
export const ModelsConnection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("models"),
  display: Schema.Struct({}),
  role: Schema.Struct({
    kind: ModelRoleKind,
    model: Schema.String,
    providerId: Schema.String,
    /** Its provider as this release reads it; null when this release doesn't know its integration. */
    provider: Schema.NullOr(
      Schema.Struct({ integration: Models.Provider, handle: Companies.Handle, status: Status })
    )
  })
});
export type ModelsConnection = typeof ModelsConnection.Type;
/** A company connection; its integration decides what its display says. */
export const Connection = Schema.Union([
  PostgresConnection,
  PostHogConnection,
  PidgeonConnection,
  AttioConnection,
  NotionConnection,
  ImapConnection,
  GithubConnectionRow,
  ModelsConnection
]);
export type Connection = typeof Connection.Type;
/**
 * Whether patches that declare it can reach it now: connected and, for a role, mapped to a
 * provider that is connected and of an integration this release knows. A paused provider stops
 * every role on it this way: discovery and a role's detail read it as paused, while the role's own
 * status stays the admin's.
 */
export const serving = (connection: Connection) =>
  connection.status === "connected" &&
  (connection.integration !== "models" || connection.role.provider?.status === "connected");

/**
 * A model provider: the company's key for one provider, a connection of that provider's own
 * integration. Never a `Connection`: no builder lists, declares or reads one, and only an admin's
 * Models changes reach it. The first of each integration is `main`.
 */
export const ModelProvider = Schema.Struct({
  id: Schema.String,
  companyId: Schema.String,
  integration: Models.Provider,
  handle: Companies.Handle,
  status: Status,
  credentialRevision: Schema.Int,
  createdBy: Schema.String
});
export type ModelProvider = typeof ModelProvider.Type;
/** A model call's role, provider and builder authority, as `modelCall` read them together. */
export interface ModelRead {
  readonly role: ModelsConnection;
  readonly provider: ModelProvider | undefined;
  /**
   * Whether the call's builder may build with the role: the patch's owner, dev's person, or, for
   * a test call, whether its admin is still one.
   */
  readonly builderCanUse: boolean;
  /** A `patchy dev` call's machine key still authenticates its person. */
  readonly credential?: true;
  readonly key?: Redacted.Redacted<string>;
}
/**
 * What `modelCall` read: the role and the rest, or, for a `patchy dev` call whose machine key no
 * longer authenticates its person, only that, whatever became of the role or its key.
 */
export type ModelCall = ModelRead | { readonly credential: false };
/**
 * Whose authority a model call rests on: a published call's patch, by its current owner; a
 * `patchy dev` call's person, the one its machine token identifies, with the read of whether that
 * token still authenticates them, run inside the same snapshot as everything else; or the admin
 * whose test call it is, who may test any role while an active admin of the company, read in
 * that snapshot too.
 */
export type ModelBuilder =
  | { readonly patchId: string }
  | { readonly userId: string; readonly credential: Effect.Effect<boolean, SqlError> }
  | { readonly adminId: string };
/** Where a connection reads, in its integration's terms; credentials of one target share it. */
export type Target = {
  readonly [C in Connection as C["integration"]]: Pick<C, "integration" | "display">;
}[Integration];

/** A stored snapshot, decoded by the integration its own row names. */
export const Metadata = Schema.Union([
  Schema.Struct({ integration: Schema.Literal("postgres"), snapshot: Snapshot }),
  Schema.Struct({ integration: Schema.Literal("posthog"), snapshot: PostHogSnapshot }),
  Schema.Struct({ integration: Schema.Literal("pidgeon"), snapshot: PidgeonSnapshot }),
  Schema.Struct({ integration: Schema.Literal("attio"), snapshot: AttioSnapshot }),
  Schema.Struct({ integration: Schema.Literal("notion"), snapshot: NotionSnapshot }),
  Schema.Struct({ integration: Schema.Literal("imap"), snapshot: ImapSnapshot }),
  Schema.Struct({ integration: Schema.Literal("github"), snapshot: GithubSnapshot }),
  Schema.Struct({ integration: Schema.Literal("models"), snapshot: ModelsSnapshot })
]);
export type Metadata = typeof Metadata.Type;

export class ConnectionNotFound extends Schema.TaggedError<ConnectionNotFound>()(
  "ConnectionNotFound",
  {
    companyId: Schema.String,
    lookup: Schema.Union([
      Schema.Struct({ id: Schema.String, revision: Schema.optionalKey(Schema.Int) }),
      // The integration as asked for, which may be one Patchy doesn't ship.
      Schema.Struct({ integration: Schema.String, handle: Schema.String })
    ])
  }
) {
  readonly code = "connection_not_found";
  readonly status = 404;
  override get message() {
    return "This connection could not be found.";
  }
}
export class ConnectionNotConnected extends Schema.TaggedError<ConnectionNotConnected>()(
  "ConnectionNotConnected",
  {
    /**
     * Why a model role can't serve, as discovery says: paused itself, its provider paused, or its
     * provider of an integration this release doesn't know. The provider is never named.
     */
    role: Schema.optionalKey(Schema.Literals(["paused", "provider paused", "provider unavailable"]))
  }
) {
  readonly code = "connection_not_connected";
  readonly status = 409;
  override get message() {
    switch (this.role) {
      case "paused":
        return "A model role it declares is paused. Ask a company administrator to resume it at /settings/integrations/models.";
      case "provider paused":
        return "A model role it declares is on a paused model provider. Ask a company administrator to resume the provider at /settings/integrations/models.";
      case "provider unavailable":
        return "A model role it declares has a model provider that isn't available on this server.";
      case undefined:
        return "This connection is paused. Ask a company administrator to resume it.";
    }
  }
}
export class StaleGenerated extends Schema.TaggedError<StaleGenerated>()("StaleGenerated", {}) {
  readonly code = "stale_generated";
  readonly status = 409;
  override get message() {
    return "the warehouse schema changed; run `patchy refresh`";
  }
}
export class ConnectionChanged extends Schema.TaggedError<ConnectionChanged>()(
  "ConnectionChanged",
  {}
) {
  readonly code = "connection_changed";
  readonly status = 409;
  override get message() {
    return "This connection changed while the operation was running. Reload the page and try again.";
  }
}
export class ConnectionHandleTaken extends Schema.TaggedError<ConnectionHandleTaken>()(
  "ConnectionHandleTaken",
  {}
) {
  readonly code = "connection_handle_taken";
  readonly status = 409;
  override get message() {
    return "This company already has a connection with that name.";
  }
}
export class InvalidConnectionHandle extends Schema.TaggedError<InvalidConnectionHandle>()(
  "InvalidConnectionHandle",
  {}
) {
  readonly code = "invalid_connection_handle";
  readonly status = 400;
  override get message() {
    return "Use 3–32 lowercase letters, digits or hyphens for the handle, starting and ending with a letter or digit.";
  }
}
export class InvalidConnectionDescription extends Schema.TaggedError<InvalidConnectionDescription>()(
  "InvalidConnectionDescription",
  {}
) {
  readonly code = "invalid_connection_description";
  readonly status = 400;
  override get message() {
    return "Use a one-line description of at most 500 characters.";
  }
}
export class ConnectionRetargetRequired extends Schema.TaggedError<ConnectionRetargetRequired>()(
  "ConnectionRetargetRequired",
  {}
) {
  readonly code = "connection_retarget_required";
  readonly status = 409;
  override get message() {
    return "These credentials name a different database. Point the connection elsewhere to discover its schema before switching.";
  }
}
/** A Pidgeon connection is one inbox: another inbox is another connection. */
export class ConnectionRetargetUnavailable extends Schema.TaggedError<ConnectionRetargetUnavailable>()(
  "ConnectionRetargetUnavailable",
  {}
) {
  readonly code = "connection_retarget_unavailable";
  readonly status = 409;
  override get message() {
    return "A Pidgeon connection is one inbox and can't move to another. Connect the other inbox as a new connection.";
  }
}
/** A connect by this name is still running in this process; a second submit doesn't start another. */
export class ConnectInProgress extends Schema.TaggedError<ConnectInProgress>()(
  "ConnectInProgress",
  {
    name: Schema.String,
    startedAt: Schema.String
  }
) {
  readonly code = "connect_in_progress";
  readonly status = 409;
  override get message() {
    return `${this.name} is already connecting: another connect with this name started at ${this.startedAt.slice(11, 16)} UTC and is still running. Wait for it, at most a minute, then look for it in Integrations.`;
  }
}
export class ConnectionInUse extends Schema.TaggedError<ConnectionInUse>()("ConnectionInUse", {}) {
  readonly code = "connection_in_use";
  readonly status = 409;
  override get message() {
    return "A stored patch version declares this connection, so it can't be disconnected. Pause it instead.";
  }
}
export class ConnectionMutationUnavailable extends Schema.TaggedError<ConnectionMutationUnavailable>()(
  "ConnectionMutationUnavailable",
  {}
) {
  readonly code = "connection_mutation_unavailable";
  readonly status = 503;
  override get message() {
    return "Connection administration is unavailable in the local development runtime. Use the company's connections page.";
  }
}
/** A form that names no audience or no team, or a team that isn't the company's. */
export class InvalidConnectionAudience extends Schema.TaggedError<InvalidConnectionAudience>()(
  "InvalidConnectionAudience",
  { cause: Schema.optional(Schema.Defect()) }
) {
  readonly code = "invalid_connection_audience";
  readonly status = 422;
  override get message() {
    return "Select Company or one or more existing company teams.";
  }
}
export class ConnectionStorageFailed extends Schema.TaggedError<ConnectionStorageFailed>()(
  "ConnectionStorageFailed",
  {
    operation: Schema.Literals([
      "list",
      "get",
      "usage",
      "versions",
      "detail",
      "snapshot",
      "connect",
      "test",
      "rotate",
      "refresh",
      "retarget",
      "disconnect",
      "reconnect",
      "describe",
      "blockGuests",
      "blockingGuests",
      "audience",
      "delete",
      "resolve",
      "poolCredentials",
      "drafts",
      "sends",
      "pauseLogin",
      "providers",
      "models"
    ]),
    cause: Schema.Redacted(Schema.Defect())
  }
) {
  readonly code = "connection_storage_failed";
  readonly status = 503;
  override get message() {
    return "The connection could not be read or saved. Please try again.";
  }
}

/** A publish whose owner can't build with a connection it declares. */
export class ConnectionAccessDenied extends Schema.TaggedError<ConnectionAccessDenied>()(
  "ConnectionAccessDenied",
  {}
) {
  readonly code = "connection_access_denied";
  readonly status = 403;
  override get message() {
    return "The patch owner cannot build with a declared connection. Restore their connection team access or reassign the patch.";
  }
}
/** The actor stopped being an active admin before the change committed. */
export class ConnectionAdministrationDenied extends Schema.TaggedError<ConnectionAdministrationDenied>()(
  "ConnectionAdministrationDenied",
  { cause: Schema.Defect() }
) {
  readonly code = "access_denied";
  readonly status = 403;
  override get message() {
    return "Only an admin can make this change.";
  }
}
/**
 * Whether the actor is still an admin couldn't be read after a wait: neither granted nor denied,
 * so nothing of the company's is drawn and the request answers as a service that is down.
 */
export class ConnectionAdministrationUnreadable extends Schema.TaggedError<ConnectionAdministrationUnreadable>()(
  "ConnectionAdministrationUnreadable",
  { cause: Schema.Defect() }
) {
  readonly code = "service_unavailable";
  readonly status = 503;
  override get message() {
    return "Company service unavailable.";
  }
}
/**
 * The audience an admin chose stops live patches' owners building with the connection, by name;
 * saving again with acknowledgement goes ahead.
 */
export class ConnectionCutsOff extends Schema.TaggedError<ConnectionCutsOff>()(
  "ConnectionCutsOff",
  {
    /** By name, as the warning shows them. */
    patches: Schema.Array(Schema.String),
    /** By id, as a confirmation names them: a name can pass to another patch. */
    ids: Schema.Array(Schema.String)
  }
) {
  readonly code = "connection_cuts_off";
  readonly status = 409;
  override get message() {
    return `This stops ${this.patches.join(", ")} from using the connection. Nothing was changed.`;
  }
}
/** The host's Models switch is off, or its release has no Models: no provider or role is made. */
export class ModelsUnavailable extends Schema.TaggedError<ModelsUnavailable>()(
  "ModelsUnavailable",
  {}
) {
  readonly code = "models_unavailable";
  readonly status = 404;
  override get message() {
    return "Models isn't available on this server.";
  }
}
/** A provider roles still point at, named by their handles. */
export class ProviderInUse extends Schema.TaggedError<ProviderInUse>()("ProviderInUse", {
  roles: Schema.Array(Schema.String)
}) {
  readonly code = "provider_in_use";
  readonly status = 409;
  override get message() {
    const one = this.roles.length === 1;
    return `${this.roles.map((role) => `models/${role}`).join(", ")} ${one ? "uses" : "use"} this provider, so it can't be deleted. Map ${one ? "it" : "them"} to another provider or delete ${one ? "it" : "them"} first, or pause the provider instead.`;
  }
}
/** A model id no provider names a model by, or not as the role's provider does. */
export class InvalidModelId extends Schema.TaggedError<InvalidModelId>()("InvalidModelId", {
  provider: Schema.optionalKey(Models.Provider),
  /** Why, on a provider whose rule says more than an id's form (`Models.ineligible`). */
  reason: Schema.optionalKey(Schema.Literals(["form", "search", "openrouter", "router"]))
}) {
  readonly code = "invalid_model_id";
  readonly status = 400;
  override get message() {
    if (this.provider !== "openrouter")
      return "Use the model's id as its provider names it, with no spaces and at most 200 characters.";
    if (this.reason === "openrouter")
      return "Names under openrouter/ are OpenRouter's own routers and tools, and a role needs a provider's model. Map it by the model's author and slug, as in openai/gpt-5-mini.";
    if (this.reason === "router")
      return "A role needs one model, not a router: a router such as openai/auto picks a different model for each call. Map the role to the model itself, by its author and slug, as in openai/gpt-5-mini.";
    if (this.reason === "search")
      return "Use the model without :online, the variant that adds a web search to every call.";
    return "Use the model's id as OpenRouter names it, its author and slug, as in openai/gpt-5-mini.";
  }
}
/**
 * Credentials a provider doesn't take, refused before anything is kept or sent (`form`): a key no
 * request header can carry, such as none or one with a space; an Azure OpenAI resource named other
 * than Azure names one, or a host typed in its place; for Amazon Bedrock, anything but a region in
 * AWS's form, an access key id and a secret access key. Or, for Bedrock, a temporary key from AWS
 * STS rather than a long-term one (`temporary`). `value` is the one at fault, for its field.
 */
export class InvalidProviderCredentials extends Schema.TaggedError<InvalidProviderCredentials>()(
  "InvalidProviderCredentials",
  {
    provider: Models.Provider,
    reason: Schema.Literals(["form", "temporary"]),
    value: Schema.Literals([
      "key",
      "resource",
      "region",
      "address",
      "accessKeyId",
      "secretAccessKey"
    ])
  }
) {
  readonly code = "invalid_credentials";
  readonly status = 400;
  override get message() {
    if (this.provider === "openai-compatible")
      return this.value === "address"
        ? "Give the endpoint's address as https://<name>/<path>, such as https://llm.example.com/v1: https on port 443, by its name and never an IP address, with no user, query or fragment."
        : "Paste the key as the endpoint shows it: up to 512 characters, with no spaces.";
    if (this.provider === "azure-openai")
      return "Give the Azure OpenAI resource's name, as in https://<name>.openai.azure.com: 2 to 64 letters, digits and hyphens, starting and ending with a letter or digit, never a host. Then one of the resource's keys, with no spaces.";
    if (this.provider !== "bedrock")
      return "Paste the key as the provider shows it: up to 512 characters, with no spaces.";
    return this.reason === "temporary"
      ? "Amazon Bedrock needs an IAM user's long-term access key, whose id starts with AKIA. This one starts with ASIA, a temporary key from AWS STS, which needs a session token Patchy doesn't take."
      : "Amazon Bedrock takes an AWS region code such as us-east-1, never a host, and an IAM user's access key id and secret access key.";
  }
}
/**
 * A model its provider doesn't document for the role's kind, where it lists them, such as a
 * decision role on OpenAI with anything but the model its decisions take.
 */
export class ModelNotServed extends Schema.TaggedError<ModelNotServed>()("ModelNotServed", {
  kind: ModelRoleKind,
  models: Schema.Array(Schema.String)
}) {
  readonly code = "model_not_served";
  readonly status = 400;
  override get message() {
    return `A ${this.kind} role on this provider takes ${this.models.join(" or ")}.`;
  }
}
/**
 * A new key for another Azure OpenAI resource or Bedrock region than the provider's own: its roles
 * would send their input somewhere new without anyone choosing that, so it is another provider.
 */
export class ProviderDestinationFixed extends Schema.TaggedError<ProviderDestinationFixed>()(
  "ProviderDestinationFixed",
  { value: Schema.Literals(["resource", "region", "address"]), name: Schema.String }
) {
  readonly code = "provider_destination_fixed";
  readonly status = 409;
  override get message() {
    return this.value === "address"
      ? `Replace key keeps this provider at its address, ${this.name}. To move it, use Change address.`
      : `Replace key keeps this provider on its ${this.value}, ${this.name}. To use another ${this.value}, connect it as a new provider and move its roles there.`;
  }
}
/**
 * A provider whose stored credentials don't say which Azure OpenAI resource, Bedrock region or
 * address it calls, as an older form's might not: Replace key can't keep what it can't read, so it
 * refuses. An address is Change address's to replace; a resource or region, a new provider's.
 */
export class ProviderDestinationUnreadable extends Schema.TaggedError<ProviderDestinationUnreadable>()(
  "ProviderDestinationUnreadable",
  { value: Schema.Literals(["resource", "region", "address"]) }
) {
  readonly code = "provider_destination_unreadable";
  readonly status = 409;
  override get message() {
    return this.value === "address"
      ? "Patchy can't read the address this provider calls, so Replace key can't keep it. Use Change address to give it one."
      : `Patchy can't read which ${this.value} this provider calls, so Replace key can't keep it. Connect it as a new provider and move its roles there.`;
  }
}
/**
 * A provider whose stored resource, region or address today's rules don't take, as one an older
 * release took may not be: no new key can be sealed with it, so Replace key refuses. An address is
 * Change address's to replace; a resource or region, a new provider's.
 */
export class ProviderDestinationUnsupported extends Schema.TaggedError<ProviderDestinationUnsupported>()(
  "ProviderDestinationUnsupported",
  { value: Schema.Literals(["resource", "region", "address"]), name: Schema.String }
) {
  readonly code = "provider_destination_unsupported";
  readonly status = 409;
  override get message() {
    return this.value === "address"
      ? `Patchy doesn't dial the address ${this.name} now, so Replace key can't keep it. Use Change address to give it one Patchy dials.`
      : `Patchy doesn't call the ${this.value} ${this.name} now, so Replace key can't keep it. Connect a new provider and move its roles there.`;
  }
}
/**
 * Where a provider's calls go besides its key, none for one whose key alone decides, and the
 * revision of the key it is sealed with, read together. Every change of where its calls go seals
 * a new key and moves the revision, so a key's dialog that sends back the revision it was drawn
 * at names this destination too.
 */
export interface ProviderDestination {
  readonly credentialRevision: number;
  readonly destination: Models.Destination | undefined;
}
/** Why Replace key can't keep where a provider's calls go, or none when it can. */
export const keptDestination = (destination: Models.Destination | undefined) =>
  destination === undefined
    ? undefined
    : destination.name === undefined
      ? new ProviderDestinationUnreadable({ value: destination.value })
      : destination.supported
        ? undefined
        : new ProviderDestinationUnsupported({ value: destination.value, name: destination.name });
/** A role of a kind its provider serves none of, such as a decision role on Anthropic. */
export class RoleKindUnsupported extends Schema.TaggedError<RoleKindUnsupported>()(
  "RoleKindUnsupported",
  { kind: ModelRoleKind }
) {
  readonly code = "role_kind_unsupported";
  readonly status = 400;
  override get message() {
    return `This provider has no ${this.kind} models, so a ${this.kind} role can't be mapped to it.`;
  }
}
export type ResolveError =
  ConnectionAccessDenied | ConnectionNotConnected | StaleGenerated | ConnectionStorageFailed;
/** Something patches rely on a connection to reach, by a stable id, as Replace key compares it. */
export const Reach = Schema.Struct({ id: Schema.String, name: Schema.String });
export type Reach = typeof Reach.Type;

/**
 * A replacement whose discovery misses what the current snapshot reaches. The current credentials
 * stay; `patches` are the live ones that declare the connection, and `confirmation` is the sealed
 * value Replace anyway submits (`Replacement.ts`).
 */
export class ConnectionLosesReach extends Schema.TaggedError<ConnectionLosesReach>()(
  "ConnectionLosesReach",
  {
    missing: Schema.Array(Reach),
    patches: Schema.Array(Schema.String),
    confirmation: Schema.Redacted(Schema.String, { disallowJsonEncode: true })
  }
) {
  readonly code = "connection_loses_reach";
  readonly status = 409;
  override get message() {
    return "The replacement would lose access, so nothing was replaced.";
  }
}

export class InvalidReplacementConfirmation extends Schema.TaggedError<InvalidReplacementConfirmation>()(
  "InvalidReplacementConfirmation",
  { cause: Schema.optionalKey(Schema.Redacted(Schema.Defect(), { disallowJsonEncode: true })) }
) {
  readonly code = "invalid_replacement_confirmation";
  readonly status = 422;
  override get message() {
    return "This confirmation is no longer valid. Enter the replacement again to check its access.";
  }
}

export type ConnectionError =
  | ConnectionLosesReach
  | InvalidReplacementConfirmation
  | ConnectionAdministrationDenied
  | ConnectionAdministrationUnreadable
  | InvalidConnectionAudience
  | ResolveError
  | ConnectionNotFound
  | ConnectionChanged
  | ConnectionHandleTaken
  | InvalidConnectionHandle
  | InvalidConnectionDescription
  | ConnectionRetargetRequired
  | ConnectionRetargetUnavailable
  | ConnectionInUse
  | ConnectInProgress
  | ConnectionMutationUnavailable
  | ModelsUnavailable
  | ProviderInUse
  | InvalidModelId
  | RoleKindUnsupported
  | ModelNotServed
  | ProviderDestinationFixed
  | ProviderDestinationUnreadable
  | ProviderDestinationUnsupported
  | InvalidProviderCredentials
  | CredentialKeys.CredentialError
  | PostgresSource.SourceError
  | PostHogSource.SourceError
  | PidgeonSource.CallError
  | PidgeonKeys.KeysError
  | AttioSource.InspectError
  | AttioSource.OtherWorkspace
  | NotionSource.Refusal
  | ImapSource.InspectError
  | ImapSource.ConnectionPaused
  | GithubConnection.ConnectError
  | GithubAccess.CheckError
  | GithubSource.UserError
  | GithubSource.SignInFailed;

/** Who declares a connection, by the rule that decides whether it may be deleted. */
export interface Usage {
  /** Live patches whose current version declares it, by name. */
  readonly usedBy: ReadonlyArray<string>;
  /** Declaring versions of live patches that are not their current version. */
  readonly olderVersions: number;
  /** Retired, deleted (not yet reclaimed) and disabled patches with a declaring version. */
  readonly retired: number;
  readonly deleted: number;
  readonly disabled: number;
  /**
   * The other patches with a declaring version, by name: retired, deleted or disabled ones, and
   * live ones whose served version no longer declares it. With `usedBy`, every patch that keeps
   * it from being deleted.
   */
  readonly declaredBy: ReadonlyArray<string>;
  /** Some stored version of a company patch declares it, so it cannot be deleted. */
  readonly declared: boolean;
}
export const unused: Usage = {
  usedBy: [],
  olderVersions: 0,
  retired: 0,
  deleted: 0,
  disabled: 0,
  declaredBy: [],
  declared: false
};

export interface Identity {
  readonly companyId: string;
  readonly userId: string;
  readonly id: string;
}
export interface ConnectInput {
  /** A role is made by `createRole`, mapped to a provider, never connected on its own. */
  readonly integration: Exclude<Integration, "models">;
  readonly companyId: string;
  readonly userId: string;
  readonly handle: string;
  readonly description: string;
  readonly credentials: Redacted.Redacted<string>;
}
export type RotateInput = CredentialsInput | (Identity & { readonly confirmation: string });

export interface CredentialsInput extends Identity {
  readonly credentials: Redacted.Redacted<string>;
}
/** A deleted connection, as it was before it went. */
export interface Deleted {
  readonly connection: Connection;
}

/** A provider an admin connects; the first of its integration is `main` unless named. */
export interface ProviderInput {
  readonly companyId: string;
  readonly userId: string;
  readonly provider: Models.Provider;
  readonly handle?: string;
  /**
   * Its key; for Azure OpenAI, its resource's name and key as `Models.azureCredentials` seals
   * them, and for Bedrock, its three values as `Models.bedrockCredentials` does.
   */
  readonly credentials: Redacted.Redacted<string>;
  /** Its key passed the provider's free check just now, which is kept as its last. */
  readonly checked?: true;
}
/** How a provider key's last check ended: it works, or why the provider refused it. */
export const KeyCheckOutcome = Schema.Literals([
  "ok",
  "key",
  "permission",
  "access",
  "management",
  "region",
  "address",
  "quota",
  "rate",
  "unavailable"
]);
export type KeyCheckOutcome = typeof KeyCheckOutcome.Type;
/** A provider key's last check: when, and how it ended. */
export interface KeyCheck {
  readonly at: string;
  readonly outcome: KeyCheckOutcome;
}
/**
 * A role's calls over its last seven UTC days, today included: every attempt Patchy counted,
 * those that returned no answer, the tokens providers reported in and out, and, for each side,
 * how many calls a provider reported no count for, so each total says when it is only part of
 * the calls.
 */
export interface RoleWeek {
  readonly calls: number;
  readonly failures: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly inputUnreported: number;
  readonly outputUnreported: number;
}
/**
 * A provider's key as its check reads it, with the credential revision it was read at and the
 * database's clock then, when its check started.
 */
export interface ProviderKey {
  readonly integration: Models.Provider;
  readonly status: "connected" | "disconnected";
  readonly credentialRevision: number;
  readonly startedAt: string;
  readonly credentials: Redacted.Redacted<string>;
}
/** A role an admin makes from its provider: its handle and kind never change. */
export interface RoleInput {
  readonly companyId: string;
  readonly userId: string;
  readonly handle: string;
  readonly kind: ModelRoleKind;
  readonly description: string;
  readonly providerId: string;
  readonly model: string;
  /** Who may build with it, the company unless given; set with the role, so none is ever wider. */
  readonly audience?: Audience;
  readonly blockGuests?: boolean;
}
/** One change to a provider or a role. */
export type ModelsChange =
  /** Either; pausing a provider stops every role on it. */
  | { readonly kind: "pause" | "delete" }
  /**
   * Either; resuming a provider starts again its roles not paused on their own. A paused
   * provider is resumed only with `checked`, the revision and start of its key's passing check
   * (`providerKey`), and refused `connection_changed` without one, or unless that is still its
   * revision and no check of it that started later has failed; the check is kept as its last. A
   * connected one is returned as it is.
   */
  | {
      readonly kind: "resume";
      readonly checked?: { readonly revision: number; readonly startedAt: string };
    }
  /**
   * A provider's new key, in the same form as on connect (Azure OpenAI's resource name or
   * Bedrock's region with it), refused for another resource or region than its own; a paused
   * provider stays paused. With `checked`, the new key passed the provider's check just now,
   * kept as its last; without, the old key's last check goes with it.
   */
  | {
      readonly kind: "replaceKey";
      readonly credentials: Redacted.Redacted<string>;
      readonly checked?: true;
      /** The revision it began from, refused `connection_changed` once another key landed. */
      readonly revision?: number;
    }
  /**
   * An OpenAI-compatible provider's new address with a key for it, sealed together, since a key is
   * bound to the address it was checked at and never sent to another; in all else as Replace
   * key. Refused on any other provider.
   */
  | {
      readonly kind: "readdress";
      readonly credentials: Redacted.Redacted<string>;
      readonly checked?: true;
      readonly revision?: number;
    }
  /**
   * A role's provider and model; patches that declare it follow from their next call. Refused
   * onto a provider that serves no role of its kind.
   */
  | { readonly kind: "remap"; readonly providerId: string; readonly model: string };
/**
 * An admin's Edit of a role, all of it saved together or none: `revision` is the role as the
 * form was drawn from it (`roleForEdit`), so a save after another admin's is refused. A Save anyway
 * names the audience and the live patches its warning showed, and confirms only those.
 */
export interface RoleEdit extends Identity {
  readonly revision: string;
  readonly providerId: string;
  readonly model: string;
  readonly description: string;
  readonly audience: Audience;
  readonly blockGuests: boolean;
  /** What the warning it answers showed: the audience, and the live patches it stops, by id. */
  readonly acknowledged?: { readonly audience: Audience; readonly ids: ReadonlyArray<string> };
}
/** A role as its Edit is drawn: its audience, and the revision a save names. */
export interface RoleForEdit {
  readonly role: ModelsConnection;
  readonly audience: Audience;
  readonly revision: string;
}
/** A provider's or role's change, as its commit reports it. */
export interface ModelsChanged {
  readonly id: string;
  readonly integration: Models.Provider | "models";
  /** `edited` is a role's Edit that kept its mapping: its description, audience or guests. */
  readonly change:
    | "connected"
    | "created"
    | "paused"
    | "resumed"
    | "deleted"
    | "key_replaced"
    | "readdressed"
    | "remapped"
    | "edited";
  /**
   * The live patches whose next call the change reaches, by name. A pause or resume names those
   * whose role it makes unavailable or available again: a provider's, those of its roles that
   * aren't paused themselves; a role's, its own while its provider is connected. A remap names
   * the role's, a new key those of every role on the provider, and a change to the state it
   * already has, none.
   */
  readonly affected: ReadonlyArray<string>;
  /**
   * What a resume left stopped, as its transaction found it under the locks: a provider's roles
   * paused on their own, or a role's provider that is paused or this release doesn't know.
   */
  readonly stopped?: "roles" | "provider" | "unknown";
}
/** Runs with a Models change's commit; a refusal, a no-op or a rollback never runs it. */
export type ModelsReport = (changed: ModelsChanged) => Effect.Effect<void>;

/**
 * Callers authorize company membership and admin actions before entering this service. Its
 * connection reads and changes reach only the public integrations it knows, never a provider. A
 * role, while Models is on, is read, described, given an audience and blocked to guests as any
 * connection is; it is made, edited, remapped, paused, resumed and deleted only by the Models
 * methods, each of which also rechecks its actor as an active admin under the company's lock.
 */
export class ConnectionStore extends Context.Service<
  ConnectionStore,
  {
    /** The public integrations it reads: its release's, without Models while the switch is off. */
    readonly integrations: ReadonlyArray<Integration>;
    readonly audience: (companyId: string, id: string) => Effect.Effect<Audience, ConnectionError>;
    /**
     * An admin's change; the actor is rechecked as an active admin under the company lock. Under
     * that lock it refuses, unless `acknowledged`, when it stops live patches whose owners can
     * build with the connection now, so a publish landing before it can't slip past the warning.
     */
    readonly setAudience: (
      input: Identity & { readonly audience: Audience; readonly acknowledged?: boolean }
    ) => Effect.Effect<void, ConnectionError | ConnectionCutsOff>;
    /**
     * Whether this person may build with the connection: its audience admits them by their
     * recorded teams, whether or not they are active.
     */
    readonly canUse: (
      companyId: string,
      id: string,
      userId: string
    ) => Effect.Effect<boolean, ConnectionNotFound | ConnectionStorageFailed>;
    /**
     * Whether the patch's current owner may build with the connection, as every call through it
     * checks; never the handler's caller, who only needs to open the patch.
     */
    readonly ownerCanUse: (
      companyId: string,
      patchId: string,
      id: string
    ) => Effect.Effect<boolean, ConnectionNotFound | ConnectionStorageFailed>;
    readonly list: (
      companyId: string,
      userId?: string
    ) => Effect.Effect<ReadonlyArray<Connection>, ConnectionError>;
    readonly get: (companyId: string, id: string) => Effect.Effect<Connection, ConnectionError>;
    /** Each declared connection's usage by id; a connection with no entry is `unused`. */
    readonly usage: (
      companyId: string,
      userId?: string
    ) => Effect.Effect<
      ReadonlyMap<string, Usage>,
      ConnectionError,
      PatchVisibility.PatchVisibility
    >;
    /** The patch and number of stored versions, so recent calls name where they came from. */
    readonly versions: (
      companyId: string,
      ids: ReadonlyArray<string>
    ) => Effect.Effect<
      ReadonlyMap<string, { readonly patch: string; readonly number: number }>,
      ConnectionError
    >;
    /** A handle names a connection only within its integration. */
    readonly detail: (
      companyId: string,
      integration: Integration,
      handle: string,
      userId?: string
    ) => Effect.Effect<ConnectionDetail, ConnectionNotFound | ConnectionStorageFailed>;
    /** A stored snapshot, by the integration its own row names, even after its connection is gone. */
    readonly snapshot: (
      companyId: string,
      id: string,
      revision: number
    ) => Effect.Effect<Metadata, ConnectionError>;
    /**
     * `report` runs with the commit, after discovery: a disconnect during COMMIT
     * still reports, and a refusal or rollback never does.
     */
    readonly connect: (
      input: ConnectInput,
      report?: (connection: Connection) => Effect.Effect<void>
    ) => Effect.Effect<Connection, ConnectionError>;
    readonly test: (input: Identity) => Effect.Effect<Connection, ConnectionError>;
    /**
     * New credentials for the same target. A Pidgeon connection takes a new key for the same inbox
     * (Replace key), or no key and the access patches have now (Change access).
     */
    readonly rotate: (input: RotateInput) => Effect.Effect<Connection, ConnectionError>;
    readonly retarget: (input: CredentialsInput) => Effect.Effect<Connection, ConnectionError>;
    readonly refresh: (input: Identity) => Effect.Effect<Connection, ConnectionError>;
    readonly disconnect: (input: Identity) => Effect.Effect<Connection, ConnectionError>;
    readonly reconnect: (input: Identity) => Effect.Effect<Connection, ConnectionError>;
    readonly describe: (
      input: Identity & { readonly description: string }
    ) => Effect.Effect<Connection, ConnectionError>;
    /** Blocks guests from the connection, or allows them again; it applies to their next call. */
    readonly blockGuests: (
      input: Identity & { readonly block: boolean }
    ) => Effect.Effect<Connection, ConnectionError>;
    /**
     * Which of these connections block guests, in one read however many there are: what decides
     * whether a patch's guests can open it. Ids name connections across companies.
     */
    readonly blockingGuests: (
      ids: ReadonlyArray<string>
    ) => Effect.Effect<ReadonlySet<string>, ConnectionStorageFailed>;
    /**
     * Returns the connection as it was before deletion; `report` runs as `connect`'s does. A
     * Pidgeon connection's key isn't revoked: Patchy can't, so its page tells the admin to.
     */
    readonly delete: (
      input: Identity,
      report?: (connection: Connection) => Effect.Effect<void>
    ) => Effect.Effect<Deleted, ConnectionError>;
    /**
     * Hold the connection lock until the declaring version commits in the caller's platform
     * transaction. A model role is found only while the switch is on, and only while it isn't
     * paused; its provider is `resolveProviders`'.
     */
    readonly resolve: (
      companyId: string,
      declaration: ConnectionDeclaration
    ) => Effect.Effect<ConnectionDeclaration, ResolveError>;
    /**
     * After every role a version declares is resolved, hold each one's provider, shared and in id
     * order, until the caller's transaction ends, so no pause or key change lands between the
     * check and the commit; and refuse a role whose provider is paused or of an integration this
     * release doesn't know, which no call could reach. Roles first, then providers, as a remap
     * takes them, so the two never wait on each other.
     */
    readonly resolveProviders: (
      companyId: string,
      roleIds: ReadonlyArray<string>
    ) => Effect.Effect<void, ConnectionNotConnected | ConnectionStorageFailed>;
    /**
     * Live identity and credential revision, never the published metadata stamp. Decrypt only to
     * create a pool. A paused IMAP connection refuses `auth_failed`, so nothing logs in with it.
     */
    readonly poolCredentials: (
      companyId: string,
      declaration: ConnectionDeclaration,
      credentialRevision: number
    ) => Effect.Effect<Redacted.Redacted<string>, ConnectionError>;
    /**
     * Claims a Pidgeon email's row by its draft key before a worker talks to Pidgeon, charging a
     * new email to the connection's budget for `day` in the same transaction, so the count holds
     * across processes and restarts (`pidgeon/Ledger.ts`).
     */
    readonly claimDraft: (
      input: PidgeonLedger.ClaimInput
    ) => Effect.Effect<
      PidgeonLedger.Claim,
      ConnectionStorageFailed | ConnectionMutationUnavailable
    >;
    /** One change by the claim's holder, while it still holds it: whether it did. */
    readonly recordDraft: (
      change: PidgeonLedger.Change
    ) => Effect.Effect<boolean, ConnectionStorageFailed | ConnectionMutationUnavailable>;
    /** Ends a claim its holder still has. */
    readonly releaseDraft: (
      key: PidgeonLedger.Key & { readonly owner: string }
    ) => Effect.Effect<void, ConnectionStorageFailed | ConnectionMutationUnavailable>;
    /**
     * A draft key's row as it stands, with whether its claim is live: for a worker whose change's
     * answer was lost, and for a call looking for an earlier attempt before it claims.
     */
    readonly readDraft: (
      key: PidgeonLedger.Key
    ) => Effect.Effect<
      PidgeonLedger.Read | undefined,
      ConnectionStorageFailed | ConnectionMutationUnavailable
    >;
    /**
     * How many of a Pidgeon connection's emails may still leave without Patchy: a send issued and
     * not known sent, or one held for a member to approve.
     */
    readonly unsettledSends: (
      companyId: string,
      id: string
    ) => Effect.Effect<number, ConnectionStorageFailed>;
    /** How many sends and replies a Pidgeon connection has counted on `day` (UTC). */
    readonly sends: (
      companyId: string,
      id: string,
      day: string
    ) => Effect.Effect<number, ConnectionStorageFailed>;
    /**
     * Pauses an IMAP connection whose mail server refused its login during a patch's call, so no
     * host process logs in again until an admin's Test or Replace password succeeds. The caller
     * passes what it read before logging in: the credential revision and the connection's
     * `display.logins`. Records nothing once other credentials were saved, once a login with
     * these ones worked and was saved since, or when it's already paused.
     */
    readonly pauseLogin: (input: {
      readonly companyId: string;
      readonly id: string;
      readonly credentialRevision: number;
      readonly logins: number;
      readonly reply: ImapSource.Paused["reply"];
    }) => Effect.Effect<void, ConnectionStorageFailed>;

    // Models. Each refuses `ModelsUnavailable` while the switch is off, and a provider of an
    // integration this release doesn't know is not found, so no role is made or remapped to one.

    /** The company's providers, by integration and handle. */
    readonly providers: (
      companyId: string
    ) => Effect.Effect<ReadonlyArray<ModelProvider>, ConnectionError>;
    /**
     * What a model call is checked against, read together from one snapshot: the role, its
     * provider as this release reads it (none when it doesn't know its integration), whether the
     * call's builder may build with the role, and, with `key` for a builder who may, the
     * provider's key from that same read, decrypted for the one call about to be sent and never
     * kept past it.
     */
    readonly modelCall: (
      input: {
        readonly companyId: string;
        readonly roleId: string;
        readonly key: boolean;
      } & ModelBuilder
    ) => Effect.Effect<ModelCall, ConnectionError>;
    /**
     * Keeps a provider's key, sealed as every connection's credentials are, once they are in its
     * provider's form (`Models.credentialsProblem`). Nothing is called.
     */
    readonly connectProvider: (
      input: ProviderInput,
      report?: ModelsReport
    ) => Effect.Effect<ModelProvider, ConnectionError>;
    /**
     * A role on one of the company's providers, connected, with its audience and guest block from
     * the start; refused on a provider that serves no role of its kind, and for teams that aren't
     * the company's.
     */
    readonly createRole: (
      input: RoleInput,
      report?: ModelsReport
    ) => Effect.Effect<ModelsConnection, ConnectionError>;
    /**
     * The live patches a Pause of this provider or role would stop, by the rule its change
     * reports: none for one paused already; a provider's, those of its roles not paused
     * themselves; a role's, its own while its provider serves it.
     */
    readonly pauseReaches: (
      companyId: string,
      id: string
    ) => Effect.Effect<ReadonlyArray<string>, ConnectionError>;
    /**
     * Counts one model call to one of the company's roles on the database's UTC day, as a
     * failure unless it answered, adding the tokens its provider reported on each side, or one
     * call it reported no count for on that side; an id that isn't the company's role counts
     * nothing. A role's first
     * call of a day drops the company's days older than the page shows. Never what was sent or
     * what came back.
     */
    readonly countModelCall: (input: {
      readonly companyId: string;
      readonly roleId: string;
      readonly failed: boolean;
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
    }) => Effect.Effect<void, ConnectionError>;
    /** Each role's last seven UTC days, by role id; a role no call reached in them has none. */
    readonly modelRoleWeek: (
      companyId: string
    ) => Effect.Effect<ReadonlyMap<string, RoleWeek>, ConnectionError>;
    /** Each of the company's providers' last key check, by provider id; none for one never checked. */
    readonly keyChecks: (
      companyId: string
    ) => Effect.Effect<ReadonlyMap<string, KeyCheck>, ConnectionError>;
    /**
     * A provider's key, opened, for its check alone, with the revision it was read at; only an
     * admin's request asks. Nothing else reads it out of the store but a call's own read.
     */
    readonly providerKey: (
      companyId: string,
      id: string
    ) => Effect.Effect<ProviderKey, ConnectionError>;
    /**
     * Keeps how a provider key's check ended as its last, rechecking the actor as an active admin
     * first; refused `connection_changed` when its credential revision isn't `revision`, the one
     * the check read, so the outcome of an older key is never shown as the current one's. Answers
     * `overtaken`, keeping nothing, when a check of the same key that started later than
     * `startedAt` is kept already.
     */
    readonly recordKeyCheck: (input: {
      readonly companyId: string;
      readonly userId: string;
      readonly id: string;
      readonly revision: number;
      readonly startedAt: string;
      readonly outcome: KeyCheckOutcome;
    }) => Effect.Effect<"kept" | "overtaken", ConnectionError>;
    /**
     * Refuses `ConnectionAdministrationDenied` unless the actor is an active admin of the company
     * now: read again after a wait on a provider, before anything else of the company's is read.
     * A read that can't complete is `ConnectionAdministrationUnreadable`, never a denial or a pass.
     */
    readonly stillAdmin: (
      companyId: string,
      userId: string
    ) => Effect.Effect<void, ConnectionError>;
    /**
     * Where a provider's calls go besides its key, its Azure OpenAI resource, Bedrock region or
     * OpenAI-compatible address, with its key's revision, both from one read of its row; never
     * its key.
     */
    readonly providerDestination: (
      companyId: string,
      id: string
    ) => Effect.Effect<ProviderDestination, ConnectionError>;
    /** A role as its Edit is drawn, with the revision a save of that form names. */
    readonly roleForEdit: (
      companyId: string,
      id: string
    ) => Effect.Effect<RoleForEdit, ConnectionError>;
    /**
     * An admin's Edit of a role, in one transaction under the company's, the role's and both
     * providers' locks, refused whole for anything it would refuse: a stale form, a provider
     * gone or of another kind, a team that isn't the company's, an audience that cuts off live
     * patches unless confirmed for exactly those. Reported once, as `remapped` when its mapping
     * moved and `edited` otherwise; a save that changes nothing reports nothing.
     */
    readonly editRole: (
      input: RoleEdit,
      report?: ModelsReport
    ) => Effect.Effect<ModelsConnection, ConnectionError | ConnectionCutsOff>;
    /**
     * Changes a provider or a role under its lock and answers what it reaches. Deleting a provider
     * is refused while a role points at it, and a role while a stored version declares it, as for
     * every connection, so pausing is the way to stop one. A change to the state it already has
     * changes nothing and reports nothing.
     */
    readonly changeModels: (
      input: Identity & { readonly change: ModelsChange },
      report?: ModelsReport
    ) => Effect.Effect<ModelsChanged, ConnectionError>;
  }
>()("@patchy/integrations/ConnectionStore") {}
