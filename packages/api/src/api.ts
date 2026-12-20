/**
 * The `/api/*` contract: auth, the viewer's own settings, patches, connections, the company
 * look, requests and feedback, browser runtime and public release discovery.
 * Request, success and error shapes come from the API's schema modules. The server
 * implements it and the CLI's client is derived from it; neither side
 * re-types a wire shape by hand. The route descriptions here are the text of
 * `docs/API.md`.
 */
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";
import * as OpenApi from "effect/http-api/OpenApi";
import {
  BadRequest,
  AudienceRefused,
  Conflict,
  DeviceLoginGone,
  DeviceLoginPoll,
  DeviceLoginStarted,
  Identity,
  IntegrationList,
  LoggedOut,
  NotFound,
  NameTaken,
  NotAdditive,
  PatchInventory,
  PatchLog,
  LOG_PAGE_MAX,
  PatchSummary,
  Behind,
  PatchDetail,
  PatchRepo,
  NoRepo,
  PatchStateFilter,
  PrimitiveDetail,
  PublishUnavailable,
  NotOwner,
  WrongState,
  PatchRetired,
  PatchDeleted,
  HasDependants,
  SourcesOff,
  ReservedName,
  InvalidDescription,
  VersionUnavailable,
  Tier2NotPublic,
  ForceRequest,
  Retired,
  Deleted,
  Restored,
  RollbackRequest,
  RolledBack,
  DescriptionRequest,
  Described,
  PatchQuotaExceeded,
  PayloadTooLarge,
  PollDeviceLoginRequest,
  HtmlPage,
  ShortcutsRequest,
  ShortcutsSetting,
  RateLimited,
  RequestTargetTooLong,
  Shared,
  ShareRequest,
  AlreadyMember,
  GuestRemoved,
  GuestRequest,
  GuestShared,
  GuestsUnavailable,
  NotOnPatchy,
  PatchGuests,
  StartDeviceLoginRequest,
  Unauthorized,
  PublishCreated,
  AudienceOptions,
  PublishRequest,
  PublishUpdated,
  PublishRefused,
  PublishKeyConflict,
  Release,
  Connections,
  ConnectionDetail,
  PostgresConnectionDetail,
  ConnectionUnavailable,
  GenerateRequest,
  Generated,
  AdminRequired,
  InvalidLook,
  CompanyLook,
  LookPublished,
  LookPublishRequest,
  LookRestored,
  LookRestoreRequest,
  LookRevisionUnavailable,
  ContainsSecret,
  FeedbackSent,
  FileRequest,
  InvalidLink,
  InvalidText,
  LinkRequest,
  RequestFiled,
  RequestLinked,
  RequestUnlinked,
  SendFeedback,
  SubmissionKind,
  SubmissionNotFound,
  Submissions,
  Withdrawn
} from "./schemas.js";
import {
  RuntimeBytes,
  RuntimeCall,
  RuntimeFailure,
  RuntimeSuccess,
  RuntimeEventStream,
  ServerCallReply,
  RuntimeSubscriptionRequest,
  RuntimeSubscriptionAccepted
} from "./runtime.js";
import {
  DEV_ATTACHMENT_HEADER,
  DEV_ATTACHMENT_PATH,
  DEV_MODEL_PATH,
  DEV_READ_PATH,
  DevAttachment,
  DevModelCall,
  DevRead
} from "./devRead.js";

/** The identity a valid bearer token resolves to, provided to every protected handler. */
export class CurrentIdentity extends Context.Service<CurrentIdentity, Identity>()(
  "@patchy/api/api/CurrentIdentity"
) {}

/**
 * When a protected request reached its route, before its bearer was looked up, in epoch
 * milliseconds: what a route whose time counts from arrival counts from.
 */
export class ArrivedAt extends Context.Service<ArrivedAt, number>()("@patchy/api/api/ArrivedAt") {}

/**
 * Bearer auth for every protected route. A missing credential and a bad one
 * answer the same 401, so the wire never says which. It also notes `ArrivedAt`
 * before it looks the bearer up.
 */
export class Authorization extends HttpApiMiddleware.Service<
  Authorization,
  { provides: CurrentIdentity | ArrivedAt; requires: never }
>()("@patchy/api/api/Authorization", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized
}) {}

/**
 * What any protected route can answer before its handler runs: the request
 * target was malformed, a per-minute bucket ran dry, or the route is not there.
 */
const protectedErrors = [BadRequest, NotFound, RateLimited] as const;

/**
 * The routes that take a patch id or name also answer 414 to an overlong
 * reference. Parameters are plain strings here on purpose: unknown or malformed
 * references are a 404 from the handler, not a 400 from the path.
 */
const patchRouteErrors = [...protectedErrors, RequestTargetTooLong] as const;
const patchParams = { patchId: Schema.String };
// A 400 decodes as the first schema it fits, so the coded one comes before `BadRequest`.
const ownerRouteErrors = [AudienceRefused, ...patchRouteErrors, NotOwner, WrongState] as const;
const readParams = { patchRef: Schema.String };
const readQuery = { state: Schema.optionalKey(PatchStateFilter) };
/** A bare query flag is true; clients encode booleans as true/false. */
const queryFlag = Schema.Literals(["", "true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value !== "false"),
    encode: SchemaGetter.transform((value) => (value ? ("true" as const) : ("false" as const)))
  })
);

/** The integrations a caller decodes: the listing refuses a value that isn't one list. */
const integrationsQuery = Schema.optionalKey(IntegrationList);
/**
 * The same, on a route that answered before callers named any: any value, so no existing request
 * is refused for it, of which only a valid list opts a caller in (`decodesIntegration`).
 */
const decodesQuery = Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]));

/** The route's paragraph in `docs/API.md`. */
const describe = (description: string) => OpenApi.annotations({ description });

export class AuthGroup extends HttpApiGroup.make("auth", { topLevel: true })
  .add(
    HttpApiEndpoint.get("me", "/me", {
      success: Identity,
      error: protectedErrors
    })
      .middleware(Authorization)
      .annotateMerge(describe("Who the bearer acts as: the user, company, role and machine.")),
    HttpApiEndpoint.post("logout", "/logout", {
      success: LoggedOut,
      error: protectedErrors
    })
      .middleware(Authorization)
      .annotateMerge(
        describe(
          "Revoke the bearer itself. A concurrent revocation is reported as `alreadyRevoked`."
        )
      ),
    HttpApiEndpoint.post("startDeviceLogin", "/login/device", {
      payload: StartDeviceLoginRequest,
      success: DeviceLoginStarted,
      error: [BadRequest, RateLimited, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Begin a device login without a bearer token. Relay `verificationUrl` and `userCode` to " +
          "the person, who confirms the code in their signed-in browser; the code is never typed. " +
          "The login expires after ten minutes. Starts are limited per source address " +
          "(`PATCHY_DEVICE_LOGIN_RATE_LIMIT_PER_MINUTE`, default 5). On a re-login, send the " +
          "stored machine token's id as `previousMachineTokenId`; the old key stays live until " +
          "the completing poll replaces it, and only when it belongs to the confirming user. " +
          "Send the setup line's `?s=` value as `setupLink` so the person's Final step panel " +
          "follows this login; the first login a live line starts binds to it, and a later one " +
          "proceeds as an ordinary login. An unknown or expired value is ignored. " +
          "The JSON body is limited to 4096 bytes: a declared overflow answers 413; " +
          "overflow while streaming answers 400 and closes the connection, before parsing."
      )
    ),
    HttpApiEndpoint.post("pollDeviceLogin", "/login/device/token", {
      payload: PollDeviceLoginRequest,
      success: DeviceLoginPoll,
      error: [BadRequest, DeviceLoginGone, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Poll without a bearer token, at the returned interval. A poll made too soon answers " +
          "`slow_down`; add five seconds to the interval. After browser confirmation, one poll " +
          "mints the machine token and returns `complete`, including the confirming user's email " +
          "and company handle and name in the same response. The key expires in 90 days or after " +
          "30 idle days. Complete, expired and denied logins are deleted, so a subsequent poll " +
          "answers 410 `unknown`. Plaintext tokens are never stored. The JSON body is limited " +
          "to 4096 bytes: a declared overflow answers 413; overflow while streaming answers " +
          "400 and closes the connection, before parsing."
      )
    )
  )
  .prefix("/api") {}

/**
 * What a signed-in person's browser changes about their own use of Patchy. Their session is the
 * only credential, as on Patchy's pages; a machine token doesn't reach these routes.
 */
export class ViewerGroup extends HttpApiGroup.make("viewer", { topLevel: true })
  .add(
    HttpApiEndpoint.post("setShortcuts", "/me/shortcuts", {
      payload: ShortcutsRequest.pipe(HttpApiSchema.asFormUrlEncoded()),
      success: [ShortcutsSetting, HttpApiSchema.Empty(303)],
      error: [BadRequest, HtmlPage(401), HtmlPage(403), PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Store the signed-in person's choice whether patches' single-key shortcuts fire for " +
          "them: `value=on` or `value=off`, form-encoded, never a flip. A guest's choice is their " +
          "own, as their account is. The browser session is the only credential. A POST from " +
          "another origin, or one with neither `Origin` nor `Sec-Fetch-Site: same-origin`, is " +
          "refused 403 before the session is read. Signed out, or with a session to refresh, a " +
          "request naming `return` is sent back there, where that page signs in; one without, " +
          "such as the shell's, gets the sign-in door (401) or Clerk's redirect to refresh the " +
          "session. Someone without a company is sent to `/join`, and a deactivated account is " +
          "refused 403. A request whose `Accept` names " +
          "`application/json` gets the stored `{ value }`. Any other, such as a form post, is " +
          "sent with a receipt to `return`, a path on this instance, or else to `/`. A missing " +
          "or unknown value is 400 and changes nothing. The form is limited to 4096 bytes: a " +
          "declared overflow answers 413; overflow while streaming answers 400 and closes the " +
          "connection. " +
          "Responses are `private, no-store`, and the route spends no per-address API limit."
      )
    )
  )
  .prefix("/api") {}

export class PatchesGroup extends HttpApiGroup.make("patches", { topLevel: true })
  .add(
    HttpApiEndpoint.get("audienceOptions", "/patches/audiences", {
      success: AudienceOptions
    }).annotateMerge(
      describe(
        "Every team in the company, by id and name, for choosing an audience. The audience must still include the owner."
      )
    ),
    HttpApiEndpoint.post("publish", "/publish", {
      payload: PublishRequest,
      success: [PublishCreated, PublishUpdated],
      error: [
        PatchQuotaExceeded,
        AudienceRefused,
        ...protectedErrors,
        PublishKeyConflict,
        NameTaken,
        Behind,
        NotOwner,
        PatchRetired,
        PatchDeleted,
        ReservedName,
        InvalidDescription,
        HasDependants,
        Tier2NotPublic,
        NotAdditive,
        PublishUnavailable,
        Conflict,
        PayloadTooLarge,
        PublishRefused
      ]
    }).annotateMerge(
      describe(
        "Publish an HTML artifact, a manifest, and a server artifact on tier 2. Without `patchId` creates a patch (201); " +
          "with an owned live `patchId` publishes a version (200). Authenticate, then replay by owner " +
          "and `publishKey` before limits or release validation: identical payloads return the " +
          "stored response and status, even after an upgrade; changed payloads answer 409 " +
          "`publish_key_conflict`. New attempts require the exact current release and manifest " +
          "version from `GET /api/release`. Tiers 1 and 2 may define tables and file stores, provisioned additively; " +
          "tier 3 answers `tier_mismatch`, and so does tier 0, naming the move to tier 1. Tier 2 is admitted on dev and test instances; production requires the fleet executor. " +
          "Tier 2 requires `server`, a closed JavaScript module. Stored bytes are inspected in a throwaway process: " +
          "descriptor disagreement, load failure or timeout answers `invalid_manifest`, and so does a blank handler or value " +
          "description or one over 2,000 code points, with an error naming the handler and how to fix it. A server artifact below tier 2 is `tier_mismatch`. " +
          "The agent area check runs on the inspected `agent.*` handlers marked as agent tools: a tool with no " +
          "description, `t.upload()` or `t.fileHandle()` anywhere in its arguments or result, and tools whose " +
          "`open_patch` rendering, rows expanded, exceeds 60 KiB of UTF-8 are `invalid_manifest`, naming the tool " +
          "and the fix. So is an `agent.*` handler without the agent tool mark, which only `server/agent.ts` " +
          "builds; read from an older version it stays a page handler. A row naming a table the manifest " +
          "doesn't define is `invalid_manifest` naming the handler " +
          "(an agent tool by its tool name), as is any manifest-wide check, in its own words. Undescribed " +
          "top-level agent tool arguments warn, and so does a version with agent tools while the company's agent " +
          "access is off, naming where an admin turns it on. `handlers` lists agent tools as `agent.<export>` with " +
          "their handler `kind`. " +
          "Zero handlers warns. `artifacts.html` is always returned; tier 2 also returns `artifacts.server` and " +
          "`handlers: [{name, kind}]` sorted by name. Both artifact records carry `sha256` and UTF-8 `bytes`. " +
          "Publishing tier 2 to a public patch requires explicit company scope, otherwise `tier2_not_public`. " +
          "Stored versions retain their wire; tier 2 wire 1 fixes the guest protocol and workerd compatibility date. " +
          "Every table and file store requires a nonblank description; missing or blank descriptions " +
          "and table/store name collisions answer `invalid_manifest`. " +
          "Only tier 2 declares `uses`: below it, any declaration answers `tier_mismatch`, since a page below " +
          "tier 2 reaches only its own patch, and its handlers reach the rest. " +
          'The company directory is declared as `uses: { members: { kind: "members" } }`, ' +
          "without a resource id or schema stamp. Member columns require this declaration. " +
          'Postgres uses carry `{ kind: "postgres", handle, id, revision }`, keyed by alias. ' +
          "The handle and id must name the same connected company connection, otherwise " +
          "`connection_not_connected`; the revision must equal its current schema snapshot, " +
          "otherwise `stale_generated` (run `patchy refresh`). Credential rotation and retargeting " +
          "preserve the connection id. Postgres runtime calls retain the version's recorded snapshot. " +
          'Shared-table uses carry `{ kind: "sharedTable", patchId, table, id, revision }`, keyed by alias. ' +
          'Shared-store uses carry `{ kind: "sharedStore", patchId, store, id, revision }`. ' +
          "The resolved id is `<patchId>/<table>` or `<patchId>/<store>`, never a patch name; " +
          "revision stamps the source inventory. A table or store definition shares it with the company's " +
          "other tier 2 patches unless it says `shared: false`; a shared store publishes read access to " +
          "every file in it. Publish requires a live same-company source " +
          "the publisher can open and an inventory resource marked shared, otherwise " +
          "`patch_not_openable`. A stamp behind the source revision warns, not refuses. " +
          "A definition with `shared: false` unshares, refusing with `has_dependants` and the distinct live declaring " +
          "patches, including declarations in retained versions, unless `force` is true. Ask the person you " +
          "are working for before forcing. Omission and rollback never change sharing. " +
          "Ownership and lifecycle are checked before validating HTML and again at commit: another company's " +
          "patch is 404; a same-company non-owner gets `not_owner` first, with the current owner. The owner " +
          "gets `patch_retired` or `patch_deleted` with `purgeAt`, and must restore before publishing. " +
          "Schema changes are checked before storage and rechecked under the patch lock. " +
          "Preflight conservatively refuses new indexes with existing uncompressed key tuples " +
          "over 2,000 bytes, and added columns that expand existing rows over the row limit. " +
          "`not_additive` names every refused object, change and fix. Omitted tables and stores remain in " +
          "the cumulative inventory with their data and appear as `unused`; a required column cannot be omitted. " +
          "A new table or store cannot take a name the other kind holds in the inventory, even omitted. " +
          "A publish replaces descriptions of the primitives it defines; omission and rollback preserve them. " +
          "Description-only changes do not advance the schema revision. The revision advances for schema or sharing changes, never for a new bundle alone. " +
          "File mode (empty definitions and no repo name, or file metadata) onto cumulative inventory " +
          "answers `has_primitives`; an empty named repo manifest may omit all tables. " +
          "Reports and schema revision are persisted for replay. " +
          "HTML bundles are stored raw, without validation or transformation. " +
          "Each artifact uses `PATCHY_MAX_BUNDLE_BYTES` " +
          "(10 MiB), with oversized artifacts refused as 413. Creates spend the per-token create limit " +
          "and live-patch quota; updates do not. `audience` is Company, Public or named teams; omitted, a create is open to the company and an update keeps its audience. " +
          "It commits with the version, so a team patch is never briefly company-wide, and every publish reports it in `audience` with each team's name; `scope` stays `company` or `public` for older clients, so a team patch reports `company`. " +
          "`scope` without `audience`, as older clients send, answers 400 `upgrade_required` for a patch open to teams. Named guest grants are separate from the audience. " +
          "Warnings name who the audience reaches that the patch's shared sources or team-only connections don't. `manifest.name` is an exact company-scoped name " +
          "(3–32 lowercase letters, digits or hyphens, starting and ending with a letter or digit); " +
          "another patch's current name, or any name of a retired or deleted patch, answers 409 `name_taken` on create or rename. " +
          "`patches` and `connections` are reserved names and answer 422 `reserved_name` on create. " +
          "Without a name, creates derive one from `metadata.filename` without its extension (title when absent), " +
          "normalize it, fall back to `patch` and add `-2`, `-3`, etc. on collision. Updates with " +
          "no name retain their existing name. Rename leaves a redirect until another patch " +
          "claims it; retire and delete reserve names until the deletion sweep reclaims the patch after 30 days. " +
          "`manifest.description` or file mode's `metadata.description` updates the description; omitted, the " +
          "cloud text remains. Descriptions collapse whitespace, permit at most 500 Unicode code points and " +
          "no control characters, and are returned with `descriptionUpdatedAt`. " +
          '`metadata.icon` accepts a built-in glyph (for example `{ glyph: "chart" }`) or a 24×24 SVG path with optional cutout. ' +
          "Each path is at most 1,024 characters. Either form can add a light `tint` (pink, yellow, blue, mint, lilac, coral or an opaque `#RRGGBB` with 4.5:1 contrast against `#12110f`). " +
          "An invalid icon answers 422 `invalid_manifest`. Omit it to keep the published icon or send null to restore automatic selection. " +
          "A person's choice in Settings wins until reset. Publishing an icon under that choice returns a warning. Rollback leaves both choices in place. " +
          "`metadata.look` names the look a repo's page builds in, null for the Patchy look or " +
          "`{ revision, createdAt }` for a company revision; when it isn't the company's current look, " +
          "`warnings` names the current revision and how to catch up. The check is advisory: a failed " +
          "read warns and the publish goes ahead. Absent `metadata.look` skips the check. " +
          "`address` and `publicUrl` both name the absolute `/<company>/<name>` address. " +
          "`repo` is the repo snapshot the bundle was built from, kept with the version for `GET /api/patches/:patchRef/repo`: " +
          "`[{ path, contents, executable? }]` with relative POSIX paths (no empty, `.` or `..` segments, backslashes or control " +
          "characters, at most 1,024 UTF-8 bytes), padded standard base64 contents and `executable: true` for a file its " +
          "owner could run. The CLI sends it on every repo " +
          "publish and never on a file publish. Paths that repeat, differ only by case or Unicode form, or make a file " +
          "a folder answer 400. More than `publish.repo.files` (2,000) files or `publish.repo.bytes` (10 MiB) of decoded " +
          "bytes answers 413. A published snapshot returns `artifacts.repo: { files, bytes }`, counting decoded bytes. " +
          "`baseVersion` names the version the publishing copy was pulled from or last published as. When the patch " +
          "has a newer version, the update answers 409 `behind` with `baseVersion`, `latestVersion` and who published " +
          "it and when (`publishedBy`, `publishedAt`). It is checked before anything is stored and again under the " +
          "patch row lock, so two machines publishing from one copy cannot both pass. `force` does not override it; leave `baseVersion` out to publish over newer " +
          "work, after asking the person you are working for. " +
          "The JSON body cap is three times the sum of the page and server bundle caps, plus twice " +
          "`publish.repo.bytes`."
      )
    ),
    HttpApiEndpoint.get("list", "/patches", {
      query: { ...readQuery, mine: Schema.optionalKey(queryFlag) },
      success: Schema.Struct({ patches: Schema.Array(PatchSummary) }),
      error: protectedErrors
    }).annotateMerge(
      describe(
        "List the bearer credential's openable company patches, including public patches but never another " +
          "company's. Machine tokens only; browser sessions do not grant API access. " +
          "`state` is live by default, retired for retired patches, or all for live, retired and deleted " +
          "patches not yet reclaimed. The recovery deadline limits restore; the deletion sweep makes a patch gone. " +
          "A bare `?mine` or `mine=true` restricts the list to the " +
          "token's owner; `mine=false` does not. Results are yours first, then the company's, sorted by " +
          "name within each group. Each row includes the canonical id, address, owner and deactivated " +
          "mark, description, lifecycle stamps, current version, tier and publish time. `purgeAt` is " +
          "30 days after deletion. Unopenable, disabled and gone patches are absent. " +
          "No connections, table names or business rows are returned. Responses are private, no-store."
      )
    ),
    HttpApiEndpoint.get("detail", "/patches/:patchRef", {
      params: readParams,
      query: readQuery,
      success: PatchDetail,
      error: [...patchRouteErrors, WrongState]
    }).annotateMerge(
      describe(
        "Read one openable company patch by canonical id or exact name, using the same state filter as " +
          "the list. Names resolve only non-deleted patches; ids resolve any retained state. " +
          "A resolved patch outside the requested state answers 409 `wrong_state` with its actual state. " +
          "Unknown, unopenable, disabled, foreign, gone and deleted-by-name references answer the same 404. " +
          "The summary gains `title`, a cumulative `inventory: { tables, stores } | null`, and `reads` " +
          "across every retained version, including declarations dropped by the current version. " +
          "Existing in-company sources retain their lifecycle state even when disabled or unopenable; " +
          "only openable sources expose a name. Source state does not imply permission to read it. " +
          "Sources absent from the company lookup are `gone` without a name; foreign metadata is never queried. " +
          "An unavailable company database means null inventory, never fabricated empty arrays. " +
          "Live shared tables and stores are declarable and carry " +
          "`patchy add shared-table <patchId>/<table>` or `patchy add shared-store <patchId>/<store>`. " +
          "Unshared resources carry `not_shared` and an owner-name hint; off sources carry `source_off`. " +
          "Reads identify stores with `store`, never a `table` field. " +
          "`repo` says what `GET /api/patches/:patchRef/repo` would return for the current version: " +
          "`{ versionNumber, kind, files, bytes }`, or null when that version has nothing to pull. " +
          "No versions, dependants or business rows are returned. Machine tokens only. " +
          "Overlong references answer 414. Responses are private, no-store."
      )
    ),
    HttpApiEndpoint.get("pull", "/patches/:patchRef/repo", {
      params: readParams,
      query: {
        ...readQuery,
        version: Schema.optionalKey(
          Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0))
        )
      },
      success: PatchRepo,
      // Before the plain 404, which would otherwise decode a `no_repo` body first and drop its code.
      error: [NoRepo, ...patchRouteErrors, WrongState]
    }).annotateMerge(
      describe(
        "Read one version's repo snapshot, for `patchy pull`: the current version, or `version`. Resolution, the " +
          "openability gate and the state filter are the detail route's, so any member who can open the patch " +
          "may read it; publishing stays the owner's. `kind: repo` returns the files the version was published " +
          "from. `kind: file` is a page published from one HTML file: its one file holds that HTML under " +
          "its original filename, reduced to a safe name ending in `.html`, or `index.html`. A version with " +
          "neither answers 404 `no_repo` with `versionNumber` and the owner; an unknown version answers 404. " +
          "The response names the patch, its state, the version's tier, the owner and the current description " +
          "with `descriptionUpdatedAt`. Machine tokens only; public sharing never exposes a snapshot. " +
          "Overlong references answer 414. Responses are private, no-store."
      )
    ),
    HttpApiEndpoint.get("primitive", "/patches/:patchRef/primitives/:name", {
      params: { ...readParams, name: Schema.String },
      query: readQuery,
      success: PrimitiveDetail,
      error: [...patchRouteErrors, WrongState, PublishUnavailable]
    }).annotateMerge(
      describe(
        "Read one table or file store from a patch's cumulative inventory with the detail route's " +
          "id-or-name resolution, openability gate and state filter. Returns kind, name, description, " +
          "sharing, schema revision, columns and indexes, never rows or contents. Columns report " +
          "their name, kind, optional flag, an optional ref target and a default only when present; " +
          "an explicit null default stays present. Indexes report name, columns and uniqueness. " +
          "Stores have `kind: store`, live `shared` state and empty columns and indexes. " +
          "Both kinds include `declarable`, a refusal `reason` when applicable and an add `hint`. " +
          "A missing table or store answers 404; an unavailable inventory answers 503 " +
          "`source_unavailable`, not a missing primitive. Machine tokens only. " +
          "Overlong patch references answer 414. Responses are private, no-store."
      )
    ),
    HttpApiEndpoint.get("inventory", "/patches/:patchId/inventory", {
      params: patchParams,
      success: PatchInventory,
      error: [...patchRouteErrors, PublishUnavailable]
    }).annotateMerge(
      describe(
        "Read the cumulative table and file-store definitions and schema revision for an openable " +
          "same-company patch in any lifecycle state, including each primitive's stored description. " +
          "Omitted definitions and their descriptions remain here. Unknown, disabled, " +
          "gone and foreign patches answer 404. A primitive-free patch answers empty definitions and revision zero. " +
          "An existing ready company database is probed for inventory even when the current version " +
          "declares none: a failed platform commit may have left cumulative definitions. An unavailable " +
          "database answers `source_unavailable` (or `busy`), never a fabricated empty inventory."
      )
    ),
    HttpApiEndpoint.get("log", "/patches/:patchId/log", {
      params: patchParams,
      query: {
        before: Schema.optionalKey(Schema.String),
        limit: Schema.optionalKey(
          Schema.NumberFromString.check(
            Schema.isInt(),
            Schema.isBetween({ minimum: 1, maximum: LOG_PAGE_MAX })
          )
        ),
        failed: Schema.optionalKey(queryFlag)
      },
      success: PatchLog,
      error: [...patchRouteErrors, NotOwner]
    }).annotateMerge(
      describe(
        "Read one page of a patch's log, newest first: the portal's Log tab for the agent that builds the " +
          "patch. Its current owner and company admins read it in any lifecycle state while they can open it; " +
          "another member answers 403 `not_owner` naming the owner, and unknown, unopenable, foreign and gone " +
          "patches 404, an admin outside its audience and an owner who lost access included. " +
          "Each entry is a top-level handler call with its version number, handler and kind, initiating " +
          "viewer and the `agent` they called through (null for their page's call), outcome and code, timings, correlation id, `ctx.log` lines (including a thrown error's " +
          "message and stack) and up to 50 retained steps: nested handlers and the operations each made, " +
          "successful or not, with `stepsTruncated` when it made more. Quiet successful queries roll up " +
          "without entries, so tier 1 has none. `limit` is 1 to 25, default 10, and a page stops " +
          "early rather than pass about 2 MiB, always holding at least one entry. `before` takes a previous " +
          "page's `next`; an id from elsewhere yields an empty page. A bare `?failed` or `failed=true` keeps " +
          "handler errors, failures and timeouts, searching 1,000 entries at a time: `windowEnded` says the " +
          "search stopped at that edge, and `next` carries on. Machine tokens only; responses are private, no-store."
      )
    ),
    HttpApiEndpoint.post("share", "/patches/:patchId/share", {
      params: patchParams,
      payload: ShareRequest,
      success: Shared,
      error: [...ownerRouteErrors, Tier2NotPublic, HasDependants, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Change a patch's audience without publishing a version. `audience` selects Company, Public or named teams, which must include the owner; named guest grants are kept. " +
          "`scope` alone, as older clients send, still moves a Company or Public patch but answers 400 `upgrade_required` for one open to teams. The response reports `audience` with team names, `scope` as older clients read it, and `warnings` as publish does. " +
          "Narrowing to teams answers 409 `has_dependants` while live patches read its tables or stores; those the owner can open are named and `hiddenCount` counts the others. Retry with `force: true` after reviewing the impact. " +
          "`company` requires a company member's browser session; `public` lets anyone with the link open the current version. " +
          "Only the current version of a public patch is public; older versions stay behind the company door. " +
          "Public sharing while the served version is tier 2 answers `tier2_not_public`. " +
          "A non-owner within the audience answers 403 `not_owner`, including an admin's machine token; people outside the audience or company " +
          "answers 404. Retired patches, and deleted ones inside their recovery window, take sharing changes too, so an audience can stop naming a team; " +
          "a patch past its window answers 404. The current public version may be cached for 60 seconds " +
          "at both `/<company>/<name>` and `/<company>/<name>/~v/<current n>`; older versions and company patches are " +
          "`private, no-store` and answer 401 without a session. " +
          "The JSON body is bounded at 1.5 MiB; the larger bundle cap applies only to publishing. " +
          "An oversized declared body answers 413; " +
          "streaming bodies are cut off at the cap. Rejected requests leave the scope unchanged."
      )
    ),
    HttpApiEndpoint.get("listGuests", "/patches/:patchId/guests", {
      params: patchParams,
      success: PatchGuests,
      error: [...ownerRouteErrors]
    }).annotateMerge(
      describe(
        "On a single-company instance, guest sharing is unavailable and this returns 400. " +
          "List the guests of a patch owned by the bearer token's user: people at other companies it is " +
          "shared with, oldest first, each with their user id, name, email, company and when they were " +
          "added. Grants outlast public sharing and retirement, so the list stays. A same-company " +
          "non-owner answers 403 `not_owner`, including an admin's machine token; another company answers 404."
      )
    ),
    HttpApiEndpoint.post("addGuest", "/patches/:patchId/guests", {
      params: patchParams,
      query: { integrations: decodesQuery },
      payload: GuestRequest,
      success: GuestShared,
      error: [...ownerRouteErrors, NotOnPatchy, AlreadyMember, GuestsUnavailable, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "On a single-company instance, guest sharing is unavailable and this returns 400. " +
          "Share an owned live patch with the person who signs in to Patchy with `email`, at another " +
          "company. They can open it at once as themselves, at the returned `address`; Patchy sends " +
          "nothing. Sharing with a current guest changes nothing, and sharing with a removed one adds " +
          "them back. An email with no active Patchy account answers 422 `not_on_patchy`; someone in " +
          "the patch's own company answers 409 `already_member`. A version guests can't open answers " +
          '422 `guests_unavailable` with `reason`: `{ code: "tier", tier }`, ' +
          '`{ code: "shared_source", kind, alias }` or `{ code: "connection_blocked", integration, handle }`. ' +
          "A model role's `connection_blocked` goes only to a caller whose integrations, named as " +
          "on the connections listing, include `models`; any other, such as a CLI that doesn't " +
          "name `models`, gets the same words as a 400 every CLI reads. A sharer who can't read the " +
          "role gets a 400 whose words name no connection: anyone while the host's Models switch " +
          "is off, and otherwise an owner outside its audience, an admin included, since this " +
          "route goes by the audience alone. Any other integrations value, a " +
          "repeated key or one past 200 characters included, names none and refuses nothing. " +
          "A retired or deleted patch answers `wrong_state`; a same-company non-owner answers 403 `not_owner`. " +
          "The JSON body is bounded at 1.5 MiB; an oversized declared body answers 413."
      )
    ),
    HttpApiEndpoint.delete("removeGuest", "/patches/:patchId/guests/:guest", {
      params: { ...patchParams, guest: Schema.String },
      success: GuestRemoved,
      error: [...ownerRouteErrors]
    }).annotateMerge(
      describe(
        "On a single-company instance, guest sharing is unavailable and this returns 400. " +
          "Stop sharing an owned patch with one guest, named by email or user id. `removed` says whether " +
          "they were a guest; removing someone who isn't changes nothing. Their history in the patch " +
          "keeps their name. A same-company non-owner answers 403 `not_owner`; another company answers 404."
      )
    ),
    HttpApiEndpoint.post("retire", "/patches/:patchId/retire", {
      params: patchParams,
      payload: ForceRequest,
      success: Retired,
      error: [...ownerRouteErrors, HasDependants, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Retire an owned live patch. It stops serving and its shared tables and stores stop answering readers. " +
          "Everything is retained indefinitely, including its names. Live dependants refuse with " +
          "`has_dependants` unless `force` is true. Ask the person you are working for before forcing. " +
          "The JSON body is bounded at 1.5 MiB, before decoding. " +
          "An oversized declared body answers 413; streaming bodies are cut off at the cap. " +
          "Rejected requests leave the patch unchanged."
      )
    ),
    HttpApiEndpoint.delete("delete", "/patches/:patchId", {
      params: patchParams,
      query: { force: Schema.optionalKey(queryFlag) },
      success: Deleted,
      error: [...ownerRouteErrors, HasDependants]
    }).annotateMerge(
      describe(
        "Delete an owned live or retired patch. It stops serving but retains its names, versions, tables " +
          "and files through a fixed 30-day recovery window. `purgeAt` is the deadline; the deletion sweep " +
          "reclaims it at or after that time. From live, dependants refuse with `has_dependants` unless " +
          "`force` is true. Delete from retired has no dependant refusal. A bare `?force` means true."
      )
    ),
    HttpApiEndpoint.post("restore", "/patches/:patchId/restore", {
      params: patchParams,
      payload: ForceRequest,
      success: Restored,
      error: [...ownerRouteErrors, SourcesOff, PatchDeleted, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Restore an owned retired or deleted patch to live, preserving its address and description. " +
          "Deleted patches require the current time to be before `purgeAt`, otherwise `patch_deleted`. " +
          "The current version's off sources refuse with `sources_off`, listing each source's table and " +
          "state, including gone, unless `force` is true. Ask the person you are working for before forcing. " +
          "The JSON body is bounded at 1.5 MiB, before decoding. " +
          "An oversized declared body answers 413; streaming bodies are cut off at the cap. " +
          "Rejected requests leave the patch unchanged."
      )
    ),
    HttpApiEndpoint.post("rollback", "/patches/:patchId/rollback", {
      params: patchParams,
      payload: RollbackRequest,
      success: RolledBack,
      error: [...ownerRouteErrors, VersionUnavailable, Tier2NotPublic, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Move an owned live patch's address to a retained `versionNumber`, creating no version. " +
          "Tables, files, sharing, name and description do not change. A missing version answers " +
          "422 `version_unavailable`; an off patch answers `wrong_state`. " +
          "A rollback to tier 2 while the patch is public answers `tier2_not_public`. " +
          "The JSON body is bounded at 1.5 MiB, before decoding. " +
          "An oversized declared body answers 413; streaming bodies are cut off at the cap. " +
          "Rejected requests leave the patch unchanged."
      )
    ),
    HttpApiEndpoint.put("describe", "/patches/:patchId/description", {
      params: patchParams,
      payload: DescriptionRequest,
      success: Described,
      error: [...ownerRouteErrors, InvalidDescription, PayloadTooLarge]
    }).annotateMerge(
      describe(
        "Set an owned live or retired patch's description without publishing a version. Whitespace runs " +
          "collapse to spaces and surrounding whitespace is trimmed. The result is one paragraph of at " +
          "most 500 Unicode code points with no control characters; invalid text answers 422 " +
          "`invalid_description`. An empty string clears it. Markup is stored literally. A no-op save " +
          "does not change its timestamp. Deleted patches answer `wrong_state`. " +
          "The JSON body is bounded at 1.5 MiB, before decoding. " +
          "An oversized declared body answers 413; streaming bodies are cut off at the cap. " +
          "Rejected requests leave the patch unchanged."
      )
    )
  )
  .middleware(Authorization)
  .prefix("/api") {}

export class ConnectionsGroup extends HttpApiGroup.make("connections", { topLevel: true })
  .add(
    HttpApiEndpoint.get("listConnections", "/connections", {
      query: { all: Schema.optionalKey(queryFlag), integrations: integrationsQuery },
      success: Connections,
      error: [ConnectionUnavailable, ...protectedErrors]
    }).annotateMerge(
      describe(
        "List the caller's company connections, including disconnected ones, for any active member. " +
          "Connected entries carry a copy-ready add hint; disconnected entries carry reason " +
          "`not_connected` and a /settings/integrations hint. A model role is listed only while " +
          "the host's Models switch is on, to the people its audience admits, with its `kind`, " +
          "`decision` or `text`. It is connected only while it and its provider are, and then " +
          "its hint is `patchy add models/<handle>`; a paused role, or one whose provider is " +
          "paused or unknown to the host, is disconnected, with reason `not_connected` and a hint " +
          "saying which. No answer names a role's provider. A bare all or all=true also includes " +
          "every offered integration's connected state. integrations names, comma-separated, the " +
          "integrations the caller decodes, such as postgres,posthog; only those connections and " +
          "offers are listed, and unknown names are ignored. Omitted, or the integrations=all that " +
          "CLIs from release 10 send, lists Postgres only, the shape those CLIs decode. No " +
          "snapshots, credentials or business rows. Responses are private, no-store."
      )
    ),
    HttpApiEndpoint.get("getConnection", "/connections/:handle", {
      params: { handle: Schema.String },
      success: PostgresConnectionDetail,
      error: [ConnectionUnavailable, ...protectedErrors]
    }).annotateMerge(
      describe(
        "Read one company Postgres connection by its exact handle, for any active member. Kept for " +
          "CLIs from before other integrations; current CLIs name the integration. Answers as " +
          "/connections/postgres/:handle does."
      )
    ),
    HttpApiEndpoint.get("getIntegrationConnection", "/connections/:integration/:handle", {
      params: { integration: Schema.String, handle: Schema.String },
      query: { integrations: decodesQuery },
      success: ConnectionDetail,
      error: [ConnectionUnavailable, ...protectedErrors]
    }).annotateMerge(
      describe(
        "Read one company connection by its integration and exact handle, for any active member. " +
          "The current immutable snapshot includes its revision and ISO takenAt timestamp, " +
          "including when the connection is disconnected. A missing snapshot is null, never an " +
          "empty database. Unknown integrations, unknown handles and another company's connections " +
          "answer the same 404, and so does a model role while the host's Models switch is off, " +
          "outside the caller's audience, or to a caller whose integrations, named as on the " +
          "listing, leave out `models`, such as a CLI that doesn't name `models`. Any other " +
          "integrations value, a repeated key or one past 200 characters included, names none " +
          "and refuses nothing. " +
          "A model role reads disconnected while it or its provider is paused. Never returns " +
          "credentials or business rows. Responses are private, no-store."
      )
    )
  )
  .middleware(Authorization)
  .prefix("/api") {}

export class LookGroup extends HttpApiGroup.make("look", { topLevel: true })
  .add(
    HttpApiEndpoint.get("getLook", "/look", {
      success: CompanyLook,
      error: protectedErrors
    }).annotateMerge(
      describe(
        "Read the caller's company look, for any active member. `current` is the current " +
          "revision with its files' contents (`look.css`, `LOOK.md` and an optional `logo.svg`), " +
          "or null when the company has no look. `revisions` lists every revision newest first " +
          "with its author, time and note. When `current` is null, `patchyLook` holds the " +
          "Patchy look that stands in, `look.css` and `LOOK.md` from the release with no logo; " +
          "otherwise it is null. `admins` names the active admins, who alone change the look. " +
          "`restored` is the latest restore, `{ by: { id, name }, at, note }` with `note` null " +
          "when none was given, also after restoring to no look; a publish sets it back to " +
          "null, and a later restore replaces it. Another company's look is never visible. " +
          "Responses are private, no-store."
      )
    ),
    HttpApiEndpoint.post("publishLook", "/look/publish", {
      payload: LookPublishRequest,
      success: LookPublished,
      error: [AdminRequired, InvalidLook, PayloadTooLarge, ...protectedErrors]
    }).annotateMerge(
      describe(
        "Admins only: store the files as the company's next look revision and make it current. " +
          "A member answers 403 `admin_required` with the company's active `admins`. The " +
          "instance runs the same checks as `patchy look publish` and refuses with 422 " +
          "`invalid_look`, one line per failure in `errors`, storing nothing: the 15 `--look-*` " +
          "tokens each declared once in a `:root` rule directly inside `@layer look`, and nowhere " +
          "else, colours opaque `#RRGGBB`, no `@property` at all, no `!important`, nothing " +
          "but `@font-face` and a leading `@charset` outside `@layer look`, no backslash-escaped " +
          "names, 4.5:1 contrast for every text colour on bg and on surface and for accent-fg on " +
          "accent, no `@import` and only `data:` URLs (in `url()`, `image-set()` and `src()`), a " +
          "logo that is well-formed, namespace-valid XML 1.0 with no DOCTYPE, nested at most 64 " +
          "elements deep, its namespaces written without surrounding spaces in at most 256 " +
          "characters, and an `svg` root in the `http://www.w3.org/2000/svg` namespace, as " +
          "browsers read an image, with no `<script>`, " +
          "`<foreignObject>` or `on*` handlers, no NUL characters, a " +
          "non-empty LOOK.md within `look.brief.bytes`, and the files together within `look.bytes`. The " +
          "note is one line of 1–200 characters. The JSON body is limited to three times " +
          "`look.bytes`: a declared overflow answers 413; streaming bodies are cut off at the cap."
      )
    ),
    HttpApiEndpoint.post("restoreLook", "/look/restore", {
      payload: LookRestoreRequest,
      success: LookRestored,
      error: [AdminRequired, LookRevisionUnavailable, PayloadTooLarge, ...protectedErrors]
    }).annotateMerge(
      describe(
        "Admins only: make an earlier revision current, or send `revision: null` to leave the " +
          "company with no look. An optional `note` says why, one line of 1–200 characters. " +
          "Restoring moves the pointer and records the caller, the time and the note as the " +
          "company's latest restore, which the response returns as `restored`; it copies " +
          "nothing and adds no revision. Restoring the current revision changes nothing, the " +
          "record included. An unknown revision answers 422 `revision_unavailable`; a member " +
          "answers 403 `admin_required` with `admins`. The JSON body is limited to 4096 bytes."
      )
    )
  )
  .middleware(Authorization)
  .prefix("/api") {}

/**
 * The feedback group's switch, inside `Authorization`: where requests and feedback are turned off,
 * it answers every route of the group once the token is checked, before anything of the request is
 * decoded. The feedback package provides it from the deployment.
 */
export class FeedbackSwitch extends HttpApiMiddleware.Service<FeedbackSwitch>()(
  "@patchy/api/api/FeedbackSwitch"
) {}

/**
 * The switch on, passing every route through: what a test of another group provides, since a test
 * server stubs the feedback group's routes too.
 */
export const feedbackSwitchOn = Layer.succeed(
  FeedbackSwitch,
  FeedbackSwitch.of((httpEffect) => httpEffect)
);

/** What a send's answer adds on a self-hosted instance, which passes each one on to Patchy's team. */
const passedOn =
  " A self-hosted instance stores it, passes it on to Patchy's team and waits for the answer: " +
  'the success adds `reachedPatchysTeam`, `"confirmed"` when Patchy\'s analytics answered that ' +
  'it stored the event, or `"unconfirmed"` when it is saved on the instance but not confirmed ' +
  "to have reached Patchy's team; nothing sends it again. Patchy Cloud leaves the field out.";

/** How every requests-and-feedback route answers where they are turned off, said on each. */
const turnedOff =
  " An instance with requests and feedback turned off reaches nobody on Patchy's team: once the " +
  "token is checked, this route answers 404 with a sentence saying so, before reading anything " +
  "of the request, and stores nothing.";

export class FeedbackGroup extends HttpApiGroup.make("feedback", { topLevel: true })
  .add(
    HttpApiEndpoint.post("fileRequest", "/requests", {
      payload: FileRequest,
      success: RequestFiled,
      error: [ContainsSecret, InvalidText, PayloadTooLarge, ...protectedErrors]
    }).annotateMerge(
      describe(
        "File a request for something Patchy can't do yet, as the token's person: `text` is its " +
          "title, 3–200 characters on one line (whitespace runs collapse), and `why` the reason, " +
          "at most 4,000. `patch` is the patch whose repo the CLI ran in; one outside the " +
          "person's company is stored as none. The `Patchy-Cli` header names the agent, " +
          "`unknown` without one, and the CLI release. Every request is stored, the same one " +
          "sent twice included, and answers 201 with its `id` and `similar`: at most three " +
          "requests sharing a word with the title, ranked, from the company's own and Patchy's " +
          "general requests, never another company's. Each is `{ id, title, status, note? }`: a " +
          "general request's status is its own and its `note` is public, such as how to use " +
          "what shipped; a company request takes the status of the general request it links " +
          "straight to, otherwise `open`. When one is the same need, link to it. Every " +
          "free-text field is checked for credentials, such as Patchy, GitHub, AWS or OpenAI " +
          "keys, private keys, JWTs and passwords in URLs: a hit answers 422 `contains_secret` " +
          "with each `{ field, kind }`, never the value, and stores nothing; send it again with " +
          "the credential removed or replaced by `<token>`. Emails pass. A field out of bounds " +
          "or holding control characters answers 422 `invalid_text` naming the `field`. A " +
          "person sends `feedback.sends.perMinute` (10) requests and feedback a minute together, " +
          "over every surface, per host replica; past it, 429 `rate_limited` with " +
          "`retryAfterSeconds`. After a lost reply, read the list before sending again. The " +
          "JSON body is limited to 64 KiB." +
          passedOn +
          turnedOff
      )
    ),
    HttpApiEndpoint.put("linkRequest", "/requests/:id/link", {
      params: { id: Schema.String },
      payload: LinkRequest,
      success: RequestLinked,
      error: [
        SubmissionNotFound,
        InvalidLink,
        ContainsSecret,
        InvalidText,
        PayloadTooLarge,
        ...protectedErrors
      ]
    }).annotateMerge(
      describe(
        "Link one of the token's person's own requests to the same need: `to` is the id of " +
          "another request of their company or of a general request, as a match or the list " +
          "gave it, and `why` says why it is the same, at most 4,000 characters and checked for " +
          "credentials as filing is. A link replaces the request's earlier link and reason. " +
          "`link` is the target as a match shows it. An id that is not the person's own " +
          "request, missing or another's alike, answers 404 `not_found`; a `to` of the request " +
          "itself, another company's, feedback or none answers 422 `invalid_link`. Links don't " +
          "chain: linking to a company request passes on no status. Spends no sends. The JSON " +
          "body is limited to 64 KiB." +
          turnedOff
      )
    ),
    HttpApiEndpoint.delete("unlinkRequest", "/requests/:id/link", {
      params: { id: Schema.String },
      success: RequestUnlinked,
      error: [SubmissionNotFound, ...protectedErrors]
    }).annotateMerge(
      describe(
        "Clear the link of one of the token's person's own requests, and its reason. A request " +
          "with no link answers the same. Not the person's own request answers 404 `not_found`. " +
          "Spends no sends." +
          turnedOff
      )
    ),
    HttpApiEndpoint.post("sendFeedback", "/feedback", {
      payload: SendFeedback,
      success: FeedbackSent,
      error: [ContainsSecret, InvalidText, PayloadTooLarge, ...protectedErrors]
    }).annotateMerge(
      describe(
        "Send Patchy feedback about something it did wrong, strangely or made hard, as the " +
          "token's person: `text` is the note, 1–4,000 characters. `patch` and the `Patchy-Cli` " +
          "header are recorded as filing a request records them. Answers 201 with its `id`. " +
          "The credential check, bounds, `feedback.sends.perMinute` and the 64 KiB body limit " +
          "are filing's." +
          passedOn +
          turnedOff
      )
    ),
    HttpApiEndpoint.get("listSubmissions", "/submissions", {
      query: {
        kind: Schema.optionalKey(SubmissionKind),
        cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64)))
      },
      success: Submissions,
      error: protectedErrors
    }).annotateMerge(
      describe(
        "List what the token's person sent, through every surface, newest first, 50 a page: " +
          "`kind` keeps `request` or `feedback`, and `cursor` takes a page's `nextCursor`, null " +
          "on the last page. A malformed cursor answers 400. Each item carries `id`, `kind`, " +
          "`createdAt`, `surface` (`cli`, `mcp` or `dashboard`) and `agent`, null from the " +
          "dashboard; a request adds its `title`, `status` and `link`, the target as a match " +
          "shows it or null. Never a feedback note or any `why`. Responses are private, " +
          "no-store." +
          turnedOff
      )
    ),
    HttpApiEndpoint.delete("withdraw", "/submissions/:id", {
      params: { id: Schema.String },
      success: Withdrawn,
      error: [SubmissionNotFound, ...protectedErrors]
    }).annotateMerge(
      describe(
        "Withdraw one of the token's person's requests or feedback: it is deleted, and links " +
          "other requests had to it are cleared with their reasons. Nothing else is deleted. " +
          "The way out when something sensitive slipped through. Not the person's own answers " +
          "404 `not_found`. Spends no sends. A self-hosted instance also asks Patchy's team to " +
          "drop it, and waits for the answer; the team's query hides it once Patchy's analytics " +
          "has the withdrawal, though Patchy's analytics keeps what it was sent. The success adds " +
          '`reachedPatchysTeam`, `"confirmed"` when Patchy\'s analytics answered that it stored ' +
          'the withdrawal, or `"unconfirmed"` when the submission is deleted on the instance but ' +
          "Patchy's team isn't confirmed to have been asked to drop it. Patchy Cloud leaves the " +
          "field out." +
          turnedOff
      )
    )
  )
  // The last middleware runs first, so the token is checked before the switch answers.
  .middleware(FeedbackSwitch)
  .middleware(Authorization)
  .prefix("/api") {}

export class SdkGroup extends HttpApiGroup.make("sdk", { topLevel: true })
  .add(
    HttpApiEndpoint.get("release", "/release", { success: Release }).annotateMerge(
      describe(
        "The current tooling release, manifest and wire versions, and the builder toolchain's tested " +
          "versions and accepted ranges. `feedback` says whether the instance takes requests and " +
          "feedback: false where they are turned off, and a CLI command that read it offers no " +
          "`patchy feedback` when it fails. " +
          "Unauthenticated. GET /sdk/patchy-<release>-<digest>.tgz " +
          "serves the exact tarball without authentication with Cache-Control: public, " +
          "max-age=31536000, immutable. The URL digest is lowercase SHA-256; integrity is the " +
          "SHA-512 Subresource Integrity digest of those bytes. Every advertised URL remains " +
          "retrievable after an upgrade or same-version rebuild. Discovery is no-store. Only " +
          "GET tarball-shaped paths are reserved; sdk remains a valid company handle. Unknown " +
          "or malformed archive names answer 404; storage failure or corrupt bytes answer 503, " +
          "both no-store. GET /llms.txt (text/plain) and GET /install.mjs (text/javascript) " +
          "answer without authentication, no-store, with the instance's public base URL in " +
          "their commands. /llms.txt tells an outside agent how to install the CLI and log in; " +
          "/install.mjs fetches this release, verifies the tarball's SHA-512 integrity before " +
          "installing it under ~/.patchy/cli with the command at ~/.local/bin/patchy, then runs " +
          "patchy setup."
      )
    ),
    HttpApiEndpoint.post("generate", "/sdk/generate", {
      payload: GenerateRequest,
      success: Generated,
      error: [PublishRefused, PublishUnavailable, PayloadTooLarge, ...protectedErrors]
    })
      .middleware(Authorization)
      .annotateMerge(
        describe(
          "Resolve declarations against current company metadata and return finished managed files, uses stamps and typed declaration metadata. " +
            "Requires the exact current release. Refuses connection_not_connected, patch_not_openable and release_mismatch, and `uses` below tier 2 with tier_mismatch. " +
            "Present skills are sticky except patchy-server below tier 2, patchy-members without uses.members and any skill this release does not ship; generation leaves those out, and the CLI removes their folders. Includes core and implied skills, " +
            "typed clients, contexts and fixture stubs. Every generation includes the company's current look: `patchy/_generated/look.css`, `patchy/_generated/logo.svg` when the revision has one, and the patchy-look skill holding its brief; with no company look, the Patchy look without a logo. index.json's `look` records the revision, or null for the Patchy look, and its `lookRestore` the company's latest restore as the look read's `restored` carries it, null after a publish. The metadata response field contains Postgres snapshots, shared-table definitions with recursive source ref targets and their shared declarations, and shared-store definitions. Store fixtures use `fixtures/shared-<alias>/README.md`; existing fixture directories are never overwritten. Metadata is never written to a generated file. Never returns manifest.json, credentials or business rows or bytes. " +
            "serverModules lists one-level server/*.ts filename stems discovered locally for tier 2, independent of manifest.handlers; tier 1 sends an empty list. Generation uses them only for type-only imports and never loads handler code. " +
            "Unknown fields anywhere in the body answer 400. The JSON body cap is 1 MiB: a declared larger length answers 413, and streaming bodies are cut off at the cap."
        )
      )
  )
  .prefix("/api") {}

/**
 * Raw handlers choose an explicit HTTP status when encoding RuntimeFailure:
 * the identical wire shape at each status cannot select its own status.
 */
const runtimeErrors = [400, 401, 403, 404, 409, 413, 429, 503, 504].map((status) =>
  RuntimeFailure.pipe(HttpApiSchema.status(status))
);

/**
 * handleRaw bypasses payload decoding, not header/param decoding. Keep these
 * permissive so admission returns runtime failures, never generic schema errors.
 */
const runtimeHeaders = {
  "x-patchy-wire": Schema.optionalKey(Schema.String),
  "x-patchy-principal": Schema.optionalKey(Schema.String),
  cookie: Schema.optionalKey(Schema.String),
  authorization: Schema.optionalKey(Schema.String),
  "content-length": Schema.optionalKey(Schema.String)
};
const runtimeFileParams = {
  patchId: Schema.String,
  versionId: Schema.String,
  store: Schema.String,
  "*": Schema.String
};
/**
 * What a browser request must show of where it came from, where nothing but this origin's own
 * pages may ask: the runtime's GETs, its stream and its subscriptions.
 */
const fromOwnPage =
  "`Sec-Fetch-Site: same-origin`, or, on a self-hosted instance at a plain-HTTP address away " +
  "from loopback, where browsers send no Fetch Metadata, no `Sec-Fetch-Site` and an " +
  "`X-Patchy-Principal`";
const runtimeAdmission =
  "Browser-only: no bearer middleware, and machine tokens are refused. Every request requires " +
  "`X-Patchy-Wire` (the decimal wire version) and `X-Patchy-Principal` (JSON `null` or " +
  '`{"userId":"..."}`). Admission resolves the loaded patch/version before validating an operation. ' +
  "A public version answers `me` with null, and every other operation, including unknown ones, " +
  "returns `not_available_on_public`. Public HTML contains no viewer identity. " +
  "Company versions require a browser session " +
  "(`session_expired`), a viewer who can open the patch (`access_denied`), and a principal " +
  "matching that session's user (`principal_changed`); company `me` may bootstrap with null. " +
  "Every document refuses direct `shared.*`, `members.*` and integration operations with " +
  "`server_required`, at every tier, including retained versions that declared them: only " +
  "tier 2 handlers reach them. Tier 2 documents admit handle redemption (`files.redeem`) but " +
  "also refuse direct name-based tables and files, even after rollback to a lower served tier. A loaded " +
  "lower-tier document cannot redeem handles and gets only `me` while tier 2 is served. " +
  "Wire compatibility is checked before dispatch (`shell_outdated`). Per-viewer per-patch calls " +
  "are limited to 300 per minute by the release contract; `rate_limited` is 429 with `Retry-After` seconds. " +
  "Company admission also uses a per-host-replica token bucket, 100 calls/second with burst 200 by default, " +
  "overridable per company. It counts company-scoped operations even without a database connection; " +
  "public `me` calls spend only their per-caller allowance. Company admission refuses with " +
  "`limit_exceeded` (429), `company.admission.rate`, scope `company`, the enforced rate and `retryAfter`. " +
  "Callbacks and subscription re-runs do not consume another company admission. Company connections " +
  "default to four slots with at most 32 waiters and a one-second wait inside the caller's deadline; " +
  "queue overflow or expiry is `busy` (503) with its limit metadata and `retryAfter`. " +
  "Registered limit refusals add `scope`, `limitId` and `value` (the enforced bound). " +
  "`retryAfter` is in seconds and is included only when retrying is safe, never for timeouts " +
  "or unknown outcomes. Runtime rate refusals identify the viewer's call rate, company admission rate, " +
  "or host tracked-key capacity. Registry-backed request, row, batch, result and file size refusals, " +
  "mutation and integration deadlines, and broker frame limits carry these fields. Wire request " +
  "size bounds include any envelope allowance. Other bounds, such as row counts and database " +
  "statement timeouts, may omit them. Contract bounds are fixed per release, as listed in `docs/limits.md`. " +
  "Responses, including failures, are `Cache-Control: no-store`. ";
const runtimeFileContract =
  "The trailing `*` is the file name, not an object URL. Encode the full name with " +
  "`encodeURIComponent(name)` so slashes travel as `%2F`; the router decodes exactly once. " +
  "The wildcard also accepts slash-separated segments and avoids the router's 100-character " +
  "named-parameter limit. Names are 1–512 UTF-8 bytes, with no empty, `.` or `..` segments; " +
  "`store` is a camelCase manifest-defined file store. Patch ids are twelve lowercase letters " +
  "or digits; version ids are `ver_` followed by 24 lowercase letters or digits. The loaded " +
  "manifest, never a client-supplied name, is the authority. Raw byte bodies are not JSON or " +
  "base64; the byte limit is 20 MiB (`runtime.file.bytes`), enforced against actual streamed " +
  "bytes. Invalid names, undeclared stores and missing files answer `invalid_request`. Each PUT " +
  "writes a fresh immutable object and changes the index only after the byte write succeeds. " +
  "Files belong to the patch and store, never a version; rollback and version cleanup preserve them. ";

export class DevReadsGroup extends HttpApiGroup.make("devReads", { topLevel: true })
  .add(
    HttpApiEndpoint.post("devRead", DEV_READ_PATH, {
      payload: DevRead,
      success: RuntimeSuccess,
      error: [...runtimeErrors, ...protectedErrors]
    }).annotateMerge(
      describe(
        "`patchy dev` reads a connection whose integration reads live in development, as the " +
          "bearer: PostHog's `posthog.query`, Pidgeon's `pidgeon.read`, Attio's six reads, IMAP's six and GitHub's twelve. The machine token is " +
          "the only authority: its person, company and machine are read from the token on every " +
          "call and again after any wait for one of the project's, inbox's, workspace's, mailbox's or installation's slots, which " +
          "answers 401 when the token stopped working meanwhile. `connection` only selects: it " +
          "must name a connected connection of the operation's integration in the token's " +
          "company, which any active member reads through. Other operations, including every " +
          "Postgres one and every Pidgeon write, answer `invalid_request`: `patchy dev` " +
          "simulates writes and never sends them here. `args` are the runtime operation's " +
          "without its `connection` alias. The runtime's bounds apply: a body over the largest " +
          "live bound, `runtime.pidgeon.bytes`, answers 413 `too_large` as it streams, and each " +
          "operation's arguments keep their own (`runtime.posthog.bytes`, " +
          "`runtime.pidgeon.bytes`, `runtime.attio.bytes`, `runtime.imap.bytes`, `runtime.github.bytes`); each call has the 15-second `integration.deadline` " +
          "(`timeout`, 504), results keep the operation's own bounds and `runtime.result.bytes`, " +
          "and published patches share the process's slots per PostHog project, per Pidgeon " +
          "inbox, per Attio workspace, per IMAP mailbox and per GitHub installation (`busy`), and IMAP's pool of sessions. A Pidgeon read checks what comes back against the inbox and " +
          "keeps held mail empty, as a published read does. An Attio read's `connection.revision` names the " +
          "snapshot the repo was generated from: the instance decodes by that snapshot of that connection, " +
          "and a revision it doesn't have answers 403 as an unknown connection does. Calls are limited to " +
          "`runtime.calls.perMinute` per person across every repo and integration " +
          "(`rate_limited`, 429), after the per-address protected-API limit. A draining host " +
          "answers `busy`. Every call with a valid token and envelope, refused or not, is " +
          "recorded in recent calls as a machine call with no patch or version; its failures " +
          "carry the row's `correlationId`, and a live operation's refusals name it in " +
          "`operation`, as a published patch's do. Success is `{ ok: true, value }`, the " +
          "operation's runtime result, such as `{ ok: true, rows }` for a PostHog query; " +
          "refusals are runtime failures. Responses are no-store."
      )
    ),
    HttpApiEndpoint.post("devAttachment", DEV_ATTACHMENT_PATH, {
      payload: DevAttachment,
      success: RuntimeBytes,
      error: [...runtimeErrors, ...protectedErrors]
    }).annotateMerge(
      describe(
        "`patchy dev`'s `imap.stageAttachment`, as the bearer, under the dev read's authority, " +
          "slots, deadline, rate limit and recent calls: the instance downloads the part as a " +
          "published stage does and answers its bytes instead of staging them, for the dev " +
          "daemon to stage in its own store. `args` are `{ ref, part }`. Success is the raw " +
          `bytes, at most \`files.stage.bytes\`, with \`${DEV_ATTACHMENT_HEADER}\` carrying ` +
          "`{ size, sha256, contentType, filename }` as base64url JSON, so the daemon refuses a " +
          "transfer that ends short or differs. A part past the bound answers `too_large` with " +
          "nothing sent. Recent calls record its size, never its filename. Responses are no-store."
      )
    )
  )
  .middleware(Authorization)
  .prefix("/api") {}

/** The statuses a model call's own endings add to the runtime's: the model's answer, and a huge one. */
const modelErrors = [422, 502].map((status) => RuntimeFailure.pipe(HttpApiSchema.status(status)));

/**
 * Bearer auth as every protected route has it, with the call's arrival noted before it, so the
 * door's ceiling counts from arrival.
 */
export class DevModelsGroup extends HttpApiGroup.make("devModels", { topLevel: true })
  .add(
    HttpApiEndpoint.post("devModel", DEV_MODEL_PATH, {
      payload: DevModelCall,
      success: RuntimeSuccess,
      error: [...runtimeErrors, ...modelErrors, ...protectedErrors]
    }).annotateMerge(
      describe(
        "`patchy dev` calls a model role for real, as the bearer: `models.decide` or " +
          "`models.generate`, on the provider and model an admin mapped the role to, with the " +
          "company's key, which never leaves the instance. Served only while the host's Models " +
          "switch is on; off, it answers exactly as a host without it would: 401 without a valid " +
          "token, else 404 `Not found.`. The machine token is the only authority. Each call is " +
          "checked twice as a published call is, as the token's person in place of the patch's " +
          "owner: before it takes any capacity, then once queued and prepared, just before it is " +
          "sent, reading the token, the role, its provider, model and key, and the person's access " +
          "to the role in one snapshot. A token that stopped working meanwhile answers 401 with " +
          "nothing sent. `connection` only routes: it must name a connected role of the token's " +
          "company, of the operation's kind, which the person may build with; a role they may not " +
          "build with answers as a missing one. `args` are the runtime operation's without its " +
          "alias. In order: the token; a draining host answers `busy`; " +
          "`models.dev.calls.perMinute` per person (`rate_limited`, 429), before the body is " +
          "read, closing the connection; the body, read only up to `models.ingress.bytes` " +
          "whether or not its length is declared (`too_large`, 413), and only within the call's " +
          "time from arrival (`timeout`, 504, closing the connection); the first check; less than `models.send.floor` left " +
          "answers `timeout` (504) with nothing counted; `models.dev.calls.daily` per company, " +
          "person and UTC day by the database's clock (`rate_limited`, 429); then the host's one " +
          "admission queue with published calls (`busy`). Each call has until the earlier of an " +
          "action's deadline from when it arrived (`tier2.action.deadline`) and `expiresAt`, the " +
          "local action's own deadline; it isn't sent with less than `models.send.floor` left and " +
          "is cut off `models.cutoff` before then (`timeout`, 504). A client that disconnects ends " +
          "its call: before it is sent, nothing is sent; after, the provider's connection is " +
          "closed and the provider may still charge for it. Every refusal says in `details.sent` " +
          "whether a request reached the provider, except an `unknown_outcome`. A call with a " +
          "valid envelope that passed the draining and per-minute checks is one machine call in " +
          "recent calls, with no patch or version, and one model attempt for the `dev` door from " +
          "its first check on, never with its input or answer. Success is `{ ok: true, value }`, " +
          "the operation's runtime result. Responses are no-store."
      )
    )
  )
  .middleware(Authorization)
  .prefix("/api") {}

export class RuntimeGroup extends HttpApiGroup.make("runtime", { topLevel: true })
  .add(
    HttpApiEndpoint.post("call", "/runtime/call", {
      headers: { ...runtimeHeaders, origin: Schema.optionalKey(Schema.String) },
      payload: RuntimeCall,
      success: ServerCallReply,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        runtimeAdmission +
          "The JSON envelope is `{ patchId, versionId, principal, wire, op, args }`; its principal " +
          "and wire must match the required headers. Mutating and integration operations require " +
          "the exact shell `Origin` (scheme, host and port); a cross-site or missing Origin is " +
          "refused before execution. `me` with `args: {}` returns " +
          "`{ ok: true, value: { user: { id, name, email }, company: { id, handle, name }, admin } }` " +
          "on company versions, or `{ ok: true, value: null }` on public versions; `admin` is a UI " +
          "hint, not additional authority. The seven `tables.*` operations resolve tables and validate " +
          "rows against the loaded version's manifest, not the newest version. `get` returns a row " +
          "or null; `getMany` preserves input order and nulls; `insert`, `insertMany` and `update` " +
          "return their rows; `delete` returns null, including for a missing row. `update` of a " +
          "missing row is `row_not_found`. Defaults apply to omitted insert fields, optional fields " +
          "accept null, and explicit null for a defaulted field is `invalid_row`. " +
          "`list { table, index?, eq?, range?, order?, limit?, cursor? }` returns `{ rows, cursor }`. " +
          "The default index is `(createdAt, id)`; `eq` constrains leading index columns, one " +
          "`range { column, gt?, gte?, lt?, lte? }` constrains the next column, and `order` is " +
          "`asc` or `desc` with an id tie-breaker. Keyset cursors are bound to table, index, " +
          "filters and order. The page defaults to 100 rows and is capped at 1,000; `getMany` and " +
          "`insertMany` are capped at 1,000 items and 8 MiB, individual rows at 1 MiB. List and " +
          "getMany results are capped at 8 MiB, checking database JSON transport before decoding " +
          "and final wire bytes afterward. Transport whitespace can make its check stricter. " +
          "Native PostgreSQL B-tree key-size failures are `too_large`; publishing a non-unique " +
          "index adds no separate size CHECK constraint or 2,000-byte runtime write limit. " +
          "The `shared.*`, `members.*` and integration operations below are tier 2 handlers' callbacks; " +
          "this endpoint refuses a browser's call to them with `server_required`. " +
          "`shared.get { alias, id }`, `shared.getMany { alias, ids }` and `shared.list { alias, ... }` " +
          "reuse those read contracts and source indexes, without writes. The alias resolves through " +
          "the loaded consumer manifest to a stable source patch id and table. Every call checks " +
          "source liveness, the viewer's same-company access and the inventory's shared flag; losing " +
          "any of them fails the entire call with `access_denied`, including an empty getMany. " +
          "While authorized, dangling ids remain null in input order. Source definitions come from " +
          "cumulative inventory, so omission from the source's active manifest does not remove access. " +
          "Deletion and recreation under the same patch name never rebind a declaration. " +
          "`members.list { cursor? }` and `members.search { text, cursor? }` return active " +
          "company candidates as `{ rows, cursor }`, in pages of 50. Search matches a literal, " +
          "case-insensitive prefix of the full name or email, not a surname or substring. " +
          "Order is lowercased name, lowercased email, then id; cursors bind to company and search. " +
          "`members.get { id }` resolves any company user, including deactivated users, and " +
          "anyone holding one of the company's guest grants, with `guest: true`; " +
          "`members.getMany { ids }` preserves input order and duplicates with null for unknown " +
          "or other-company ids. More than 1,000 ids is `limit_exceeded` with `members.getMany`. " +
          "Each member is `{ id, name, email, admin, active, guest? }`. A guest is never admin, " +
          "and carries their email only in a patch currently shared with them, where they are active " +
          "while their account is; elsewhere `active` is false and `email` empty. These reads require the fixed " +
          "`members` declaration and active same-company viewer authority. Tier 2 handlers may read " +
          "the directory in all three kinds; only queries track the company directory revision. Directory reads use the platform " +
          "database, outside the query's company-database snapshot. A `member` column stores " +
          "a user id and rejects a non-candidate with `invalid_row` on insertion or changed " +
          "assignment. Member columns may be optional but cannot have defaults. An unchanged inactive id passes. Eligibility is " +
          "checked when the write arrives, not when its transaction commits. " +
          "`postgres.list`, `postgres.get`, `postgres.getMany` and `postgres.query` select a " +
          "declared alias with `connection`; relation operations use `relation: { schema, name }`. " +
          "The alias resolves through the loaded manifest to its stable connection id and pinned " +
          "snapshot revision, with credentials and connected state checked live. Each operation " +
          "returns `value: { ok: true, rows }`; list additionally returns `cursor`. No rowCount or " +
          "truncated flag is returned. `get { key }` returns one row or null in rows; " +
          "`getMany { keys }` preserves input order and missing-row nulls. Both require a usable " +
          "source primary key. `list { eq?, range?, orderBy?, select?, limit?, cursor? }` quotes " +
          "all identifiers and projects supported columns explicitly. `orderBy` is `{ column, " +
          'direction: "asc" | "desc" }`, with primary-key tie breakers. Keyset cursors bind to ' +
          "connection, relation, snapshot, filters and order; unkeyed relations use offsets bounded " +
          "to 10,000 (`offset_exhausted`). Default page 100, maximum 1,000. " +
          "`query { sql, params, shape }` accepts scalar/null parameters and arrays of scalars. " +
          'Shape columns are `{ kind: "text" | "integer" | "number" | "boolean" | ' +
          '"timestamp" | "json", optional? }`; defaults and refs are refused. Missing or duplicate ' +
          "columns and nulls in required columns fail `shape_mismatch`; extras are dropped. " +
          "Integers must be safe; int8/numeric are strings, never silently rounded. " +
          "Queries execute as one extended-protocol statement in a read-only transaction with " +
          "a 10-second statement timeout and a 15-second deadline including queue wait. " +
          "Every result is bounded during collection to 1,000 rows and 8 MiB; overflow fails the " +
          "whole call. Pools allow four backends per connection, 64 per process and 60 seconds idle. " +
          "Postgres failures include `relation_unknown`, `invalid_query`, `shape_mismatch`, " +
          "`invalid_cursor`, `offset_exhausted` and integration boundary codes. `invalid_query` " +
          "details retain the source message, SQLSTATE and position. Integration attempts are " +
          "logged before execution, including denials and failures with trusted attribution; " +
          "only query logs SQL text (up to 8 KiB), never parameters. " +
          "`pidgeon.read { connection, operation, input }` and `pidgeon.write { connection, operation, input }` " +
          "run the operations Patchy writes for one declared Pidgeon inbox, which Patchy fills in: " +
          "reads `threads.list`, `threads.get`, `messages.get`, `messages.search` and `labels.list`; " +
          "writes `messages.reply`, `messages.send`, `threads.update`, `threads.label` and " +
          "`threads.unlabel`, which a `read` connection refuses (`access_denied`). The stored key " +
          "reaches the whole Pidgeon account, so Patchy keeps every call to the connection's inbox: " +
          "lists and search name it and refuse an answer carrying another inbox's row, a thread or " +
          "message is shown only when it says it's the inbox's, triage reads the thread first and " +
          "checks a label against the inbox's own, and a held message read or answered by id, which " +
          "can't be shown to be the inbox's, answers `not_found` as an unknown id does. Each result " +
          "encodes through its operation's schema, so no other field leaves the host. A send's " +
          "`idempotencyKey` names one email: Patchy writes it as a Pidgeon draft in the inbox, records " +
          "it under a hash of the connection, the patch and the key, and sends each draft at most once. " +
          "The same key again answers what became of it (`replayed: true`); `idempotency_conflict` " +
          "sends nothing more, with `details.reason` `in_progress` (another call holds it, with " +
          "`retryAfter`), `mismatch` (the key went with a different email) or `unconfirmed` (Pidgeon " +
          "hasn't said whether it left; the same key asks again). A send answers `status` `sent` or " +
          "`held`, kept for a member of the Pidgeon account to approve. Text read in another " +
          "conversation fails `access_denied` with `details.reason` `exfiltration_blocked`; the daily " +
          "email budget and Pidgeon's own limits fail `source_rate_limited` with `details.limit` " +
          "`budget`, `requests` or `plan`, Pidgeon's own carrying its explanation in `details.message`; " +
          "mail Pidgeon couldn't take fails `source_unavailable` with `details.reason` `send_failed`, " +
          "`unavailable` or `storage_full`, sending nothing. Arguments are " +
          "bounded by `runtime.pidgeon.bytes`. Recent calls name each call's ids, a send's subject " +
          "and recipients and a reply's CC, never a body or search text. " +
          "`attio.listRecords { connection, object, eq?, contains?, range?, orderBy?, limit?, cursor? }`, " +
          "`attio.getRecord { connection, object, id }`, `attio.getManyRecords { connection, object, ids }`, " +
          "`attio.listEntries { connection, list, eq?, contains?, range?, orderBy?, parent?, limit?, cursor? }`, " +
          "`attio.getEntry { connection, list, id }` and `attio.listMembers { connection }` read one declared " +
          "Attio workspace by the snapshot its declaration's revision names, and never write. Patchy builds " +
          "every request from these arguments; an attribute the snapshot lacks, an operator its type doesn't " +
          "take, more than 100 values or a date-only timestamp is refused `invalid_request` before Attio sees " +
          "anything. Each call reads the object's or list's current attributes beside its query and fails " +
          "`shape_mismatch` naming any snapshot attribute that changed; `null` filters are checked on every row " +
          "returned. Lists answer `{ ok, rows, cursor }` with `limit` 1–500 (100 by default) and a cursor bound " +
          "to the call (`invalid_cursor`); gets answer `{ ok, rows }`, no row for a missing record or entry, and " +
          "`getManyRecords` one row per id asked, in order, `null` for a missing one. Attio's refusals carry " +
          "Patchy's own details (`invalid_request`, `invalid_query`, `shape_mismatch`, `not_found`), never " +
          "Attio's words or a supplied value. Arguments are bounded by `runtime.attio.bytes`, raw answers by " +
          "`attio.call.bytes`, results by `runtime.result.bytes`. Recent calls name the object or list and the " +
          "row count, never a filter, an id or a value. " +
          "`imap.listFolders { connection }`, `imap.folderStatus { connection, folder }`, " +
          "`imap.scanMessages { connection, folder, since?, after?, cursor? }`, `imap.listMessages { connection, folder, cursor? }`, " +
          "`imap.searchMessages { connection, folder, from?, to?, subject?, text?, since?, before?, unseen?, cursor? }` and " +
          "`imap.getMessages { connection, refs }` read one declared mailbox and never change it: Patchy builds every " +
          "command, opens folders with EXAMINE and fetches with BODY.PEEK. Folders answer `{ ok, folders, truncated }`; " +
          "a folder's status `{ ok, messages, unseen, uidValidity, uidNext }`. Pages answer `{ ok, messages, cursor, done }` " +
          "of at most `imap.page.messages` summaries, a scan also its `checkpoint`; a scan runs oldest first from `since` " +
          "or past `after` (a checkpoint) under a bound fixed by its first page, lists and searches newest first, each in " +
          "UID windows within `imap.scan.windows` and `imap.scan.milliseconds`, so a page can be empty and not `done`. " +
          "A cursor binds its call (`invalid_cursor`). `getMessages` takes 1 to `imap.getMessages.refs` refs " +
          "`{ connection, folder, uidValidity, uid }` and answers one per ref in order: a message with its text, parts and " +
          'encryption, or `{ error: "not_found" | "malformed" | "too_large" }`, a message whose answer passes ' +
          "`runtime.row.bytes` being `too_large`; past `runtime.result.bytes` in all it refuses `too_large`. A ref, cursor or checkpoint made " +
          "under another UIDVALIDITY fails `mailbox_reset` with `details.folder`; a ref of another connection " +
          "`invalid_request`; a folder that can't be opened `not_found` with `details.folder`. A login the mail server " +
          "refuses pauses the connection, and it and every later call fail `auth_failed` without contacting the server until " +
          "an admin's Test or Replace password succeeds. Calls wait for `imap.calls.concurrent` per mailbox, " +
          "`imap.server.concurrent` per mail server and `imap.host.concurrent` per process (`busy`); raw answers are bounded " +
          "by `imap.call.bytes`, arguments by `runtime.imap.bytes`. Recent calls name the operation and a count, never a " +
          "subject, a body, an address or a search value. " +
          "`github.listRepos { connection }`, `github.getRepo { connection, repo }`, " +
          "`github.listWorkflows { connection, repo }`, " +
          "`github.listRuns { connection, repo, branch?, sha?, workflow?, event?, status?, created?, limit?, cursor? }`, " +
          "`github.getRun { connection, repo, runId }`, `github.listJobs { connection, repo, runId }`, " +
          "`github.getJobLog { connection, repo, jobId }`, `github.listChecks { connection, repo, ref }`, " +
          "`github.listPulls { connection, repo, state?, base?, head?, orderBy?, limit?, cursor? }`, " +
          "`github.getPull { connection, repo, number }`, `github.listPullFiles { connection, repo, number, limit?, cursor? }` " +
          "and `github.listPullReviews { connection, repo, number }` read one declared GitHub connection and never write. " +
          "`repo` is a repository's name, looked up in the connection's current set and refused `not_found` " +
          "(`details.resource` `repository`) before GitHub is asked when it isn't there or has left; Patchy addresses " +
          "it by numeric id, builds every request, and refuses `source_unavailable` an answer carrying another " +
          "repository's id. A run, job, commit, workflow or pull request GitHub doesn't find under it is `not_found` " +
          "with its `details.resource`. Every list answers `complete`: a run listing reaches GitHub's first 1,000 runs, " +
          "a pull request's files its first 3,000, and a list without a cursor `github.list.items`; `limit` is 1–100 " +
          "(30 by default) and a cursor is bound to the connection, the repository and the arguments " +
          "(`invalid_cursor`). `getPull` adds `reviews { approved, changesRequested, complete }`, Patchy's count of each " +
          "reviewer's latest approval or request for changes that isn't dismissed. `getJobLog` answers " +
          "`{ ok, text, truncated, size }`, the log's last `github.log.bytes`: Patchy reads GitHub's redirect to its " +
          "log store itself, only to an https `productionresultssa<N>.blob.core.windows.net` on the default port, asks " +
          "the store for the length and then the closed range of the end, pinned to its ETag, sending no token, " +
          "cookie or trace context and following no redirect, and refuses `source_unavailable` any other answer. " +
          "Calls share `github.calls.concurrent` per installation and `github.host.concurrent` per process (`busy`); " +
          "GitHub's limit answers refuse every host's calls on the installation `source_rate_limited` until its time " +
          "passes. Raw answers are bounded by `github.response.bytes`, arguments by `runtime.github.bytes`. Recent " +
          "calls name the repository and a count, never a filter, an id, code or a log. " +
          "`server.call { handler, args, mutationKey? }` names a one-level `module.export`. " +
          'Its declared business refusal is HTTP 200 `{ ok: false, source: "handler", code, details? }`; ' +
          "successful handler data stays inside `{ ok: true, value }`, even when the value resembles a refusal. " +
          "Runtime validates the loaded version's handler descriptors and dispatches through its Executor. " +
          "Admission requires a live session, an eligible loaded version and company scope; public documents cannot call handlers. " +
          "Tier 2 documents cannot make name-based direct primitive or connection calls, even after rollback to tier 1 (`server_required`). " +
          "While tier 2 is served, an older tier 1 document may call only `me`. " +
          "Action concurrency defaults to eight per company and two per viewer per patch (`busy`). " +
          "After company task admission, a top-level call has 10 s to read the bundle and get a ready version process. " +
          "Expiry returns `busy` (503, `tier2.prepare.deadline`, retry after 1 s) before any handler attempt. " +
          "The host then allows 3 s for queries, 5 s for mutations and 60 s for actions, plus at most 5 s for cleanup, independently of the HTTP caller. " +
          "Retries, backoff and a single rebind share that execution deadline. Nested calls reuse the process and take the earlier of their own and their parent's deadlines. " +
          "Unresolved effects remain `unknown_outcome`, never `handler_timeout`; a late guest reply cannot restore authority. " +
          "Mutations commit owned-table writes, their key and a validated result of at most 64 KiB in one SERIALIZABLE transaction. " +
          "A `40001` retries the whole handler up to three attempts in the original deadline; exhaustion is `write_conflict`, never `busy`. " +
          "Mutation calls require a fresh `<ms>-<128 random bits, base64url>` key using the stream's server clock. " +
          "A repeat returns the committed result; expired keys over 24 hours old, keys over five minutes ahead, and changed bindings or arguments are refused. " +
          "The client's mutation `unknown_outcome.retry()` re-sends that key and captured arguments; actions are never replayed. " +
          "Successful mutation replies include `revisions`, the resource revision vector committed with their writes. " +
          "`handler_failed` carries a host correlation id; exception messages and stacks remain in the invocation log. " +
          "The isolated local executor exercises this host path. " +
          "Request bodies allow 1 MiB plus envelope for " +
          "insert/update and 8 MiB plus envelope for insertMany; server.call handler arguments allow " +
          "1 MiB (`tier2.args.bytes`) with a 64 KiB allowance for the enclosing request. Postgres calls allow " +
          "256 KiB including parameters, and other calls 64 KiB. Overflow is `too_large` (413). Undeclared tables answer `table_not_declared`; " +
          "invalid fields/defaults answer `invalid_row`, uniqueness conflicts `unique_violation`, " +
          "and invalid pagination `invalid_cursor`. Unknown operations answer `invalid_request`. " +
          'Patchy refusals use a non-200 status and `{ ok: false, source: "patchy", error, code, details?, correlationId?, scope?, limitId?, value?, retryAfter? }`; every table mutation is ' +
          "logged before execution and logged failures carry their runtime-log correlation id. " +
          "Table and file mutations have a 30-second deadline (`runtime.mutation.deadline`), " +
          "the same one their log records; past it the call fails `timeout` (504). " +
          "Table and file reads are not logged. `files.list { store, prefix?, limit?, cursor? }` " +
          "returns `{ files: [{ name, size, contentType, updatedAt }], cursor }`, ordered by name " +
          "with a literal prefix and a keyset cursor bound to patch, store and prefix. Pages default " +
          "to 100, capped at 1,000 (`PATCHY_FILE_DEFAULT_PAGE`, `PATCHY_FILE_MAX_PAGE`), with an " +
          "8 MiB result cap (`runtime.result.bytes`), including the cursor. " +
          "Tier 2 callback list/stat metadata additionally includes a host-minted `handle`: 57 characters, " +
          "deterministic for viewer, company, consuming patch, loaded version, source store and exact " +
          "immutable object, with no filename or clock. Handles count against page and result bounds. " +
          "Nested `ctx.run` results retain the parent's binding. A handle preserves the handler's " +
          "selection until replacement or deletion; narrowing a row does not revoke an already returned handle. " +
          "`shared.files.list { alias, prefix?, limit?, cursor? }` uses the same page contract. " +
          "`shared.files.stat { alias, name }` returns metadata or null. Both recheck source access " +
          "and sharing live. Tier 2 queries and actions may list and stat; only actions may get bytes. " +
          "`files.delete { store, name }` removes only the index row and returns null idempotently. " +
          "File mutations log store/name as their resource. `files.put`, `files.get`, " +
          "`shared.files.get` and `files.redeem` require raw bytes routes; they are refused on this JSON route, " +
          "never serialized as JSON/base64. `files.discard { upload }` releases a staged upload and " +
          "returns null without an operation log. It requires a loaded tier 2 document, the exact " +
          "shell Origin, and the stage's company, viewer, patch and version binding. Missing, expired " +
          "or consumed stages return `not_found`. Public JSON files.put remains refused, including " +
          "the upload-adoption form reserved for private action callbacks."
      )
    ),
    HttpApiEndpoint.put("stageFile", "/runtime/staged-files/:patchId/:versionId", {
      params: { patchId: Schema.String, versionId: Schema.String },
      headers: {
        ...runtimeHeaders,
        origin: Schema.optionalKey(Schema.String),
        "content-type": Schema.optionalKey(Schema.String)
      },
      payload: RuntimeBytes,
      success: RuntimeSuccess,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        runtimeAdmission +
          "Stages raw bytes for a tier 2 action. Requires the exact shell Origin and normal principal " +
          "and wire headers. Returns `{ ok: true, value: { token, size, contentType } }` with no-store. " +
          "The opaque token binds company, viewer, consuming patch and loaded version. Staging and " +
          "discard are unlogged transport; neither operation is available to handler callbacks. " +
          "An action adopts with `files.put { store, name, upload }` through its private callback; " +
          "that mutation is logged as files.put and keeps the staged content type. Before the action " +
          "handler runs, the host resolves all t.upload metadata from its stage records. Adoption " +
          "and a subsequent mutation are not atomic. An upload is single-use and expires after one " +
          "hour. Limits are 20 MiB per stage, 16 outstanding stages " +
          "and 100 MiB per viewer per patch, and 1 GiB outstanding per company."
      )
    ),
    HttpApiEndpoint.put("putFile", "/runtime/files/:patchId/:versionId/:store/*", {
      params: runtimeFileParams,
      headers: {
        ...runtimeHeaders,
        origin: Schema.optionalKey(Schema.String),
        "content-type": Schema.optionalKey(Schema.String)
      },
      payload: RuntimeBytes,
      success: RuntimeSuccess,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        runtimeAdmission +
          "PUT additionally requires the exact shell `Origin` (scheme, host and port). The " +
          "uploaded media type travels as `Content-Type`. Principal and wire travel only " +
          "in their required headers; the body contains only raw file bytes. " +
          runtimeFileContract +
          "An admitted PUT is logged before reading its body and answers `{ ok: true, value: null }` " +
          "with `no-store`. The 30-second mutation deadline includes reading the body; past it the " +
          "PUT fails `timeout` (504). A failed or oversized upload preserves the previous file."
      )
    ),
    HttpApiEndpoint.get("getFile", "/runtime/files/:patchId/:versionId/:store/*", {
      params: runtimeFileParams,
      headers: {
        ...runtimeHeaders,
        "sec-fetch-site": Schema.optionalKey(Schema.String)
      },
      success: RuntimeBytes,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        runtimeAdmission +
          `GET additionally requires ${fromOwnPage}. ` +
          "Principal and wire travel only in their required headers; GET has no request body. " +
          runtimeFileContract +
          "The byte response carries the stored `Content-Type` and `no-store`, never a redirect " +
          "to uploaded content. HTML and SVG remain bytes, never a navigable page."
      )
    ),
    HttpApiEndpoint.get("getSharedFile", "/runtime/shared-files/:patchId/:versionId/:alias/*", {
      params: {
        patchId: Schema.String,
        versionId: Schema.String,
        alias: Schema.String,
        "*": Schema.String
      },
      headers: {
        ...runtimeHeaders,
        "sec-fetch-site": Schema.optionalKey(Schema.String)
      },
      success: RuntimeBytes,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        runtimeAdmission +
          "Read-only shared-store bytes. The alias resolves through the loaded consumer manifest's " +
          "`sharedStore` declaration to a stable source patch id and store. The wildcard is the " +
          "file name, encoded once; slash-separated names are supported. Every read, URL creation " +
          "and download checks live source access and cumulative store sharing, otherwise " +
          "`access_denied`. A tier 1 consumer may read a tier 2 source. A document below its own " +
          `patch's served tier gets \`server_required\`. GET requires ${fromOwnPage}, ` +
          "the principal and wire headers, and no body. Responses are raw bytes under the same " +
          "20 MiB limit as owned files, with the stored media type, `no-store`, attachment " +
          "disposition and a sandbox CSP. There are no shared writes."
      )
    ),
    HttpApiEndpoint.get("redeemFile", "/runtime/file-handles/:patchId/:versionId/:handle", {
      params: {
        patchId: Schema.String,
        versionId: Schema.String,
        handle: Schema.String
      },
      headers: {
        ...runtimeHeaders,
        "sec-fetch-site": Schema.optionalKey(Schema.String)
      },
      success: RuntimeBytes,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        runtimeAdmission +
          "Redeems a file selected by a tier 2 handler, with the signed-in viewer's normal " +
          `principal and wire headers and ${fromOwnPage}. The 57-character handle ` +
          "binds viewer, company, consuming patch, loaded version, source store and immutable object. " +
          "The MAC is checked first, then the current name pointer (`not_found`), then live source " +
          "access (`access_denied`). Every request rechecks authority, and reads are not logged. " +
          "The response is raw bytes with stored `Content-Type`, `no-store`, sandbox CSP, attachment " +
          "disposition and `X-Patchy-File-Name` containing the exact URI-encoded name. Lower-tier " +
          "documents cannot redeem handles, including when their patch serves tier 2."
      )
    )
  )
  .prefix("/api") {}

export class RuntimeStreamGroup extends HttpApiGroup.make("runtimeStream", { topLevel: true })
  .add(
    HttpApiEndpoint.get("stream", "/runtime/stream", {
      query: {
        patchId: Schema.optionalKey(Schema.String),
        versionId: Schema.optionalKey(Schema.String),
        documentId: Schema.optionalKey(Schema.String)
      },
      headers: {
        ...runtimeHeaders,
        "sec-fetch-site": Schema.optionalKey(Schema.String),
        "x-patchy-generation": Schema.optionalKey(Schema.String)
      },
      success: RuntimeEventStream,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        "Browser-cookie authentication only; bearer tokens are refused. " +
          "`X-Patchy-Wire` is the decimal runtime wire; `X-Patchy-Principal` is JSON " +
          '`{"userId":"..."}` matching the current admitted viewer, never null. ' +
          "GET opens one fetch-streamed SSE connection per authenticated document on tiers 1 and 2. " +
          "`patchId` and `versionId` identify the retained loaded version; `documentId` is the " +
          `shell's 16–128 character base64url nonce. The request needs ${fromOwnPage}. ` +
          "Every reconnect checks the session, company and loaded version again. Company " +
          "shells open this stream at bootstrap on tier 2 and on the frame's `ready` on tier 1; " +
          "public shells open none. An authenticated " +
          "company document keeps its stream if the patch becomes public. Frames are `data: <JSON>\\n\\n`, without an event field. " +
          "The first frame is `{type:'hello',generation,serverTime}`, with an opaque generation " +
          "and Unix milliseconds; the current `{type:'served',versionId,tier}` follows. " +
          "Dev also sends `{type:'handlers',kinds}` with the complete host-inspected handler-kind map " +
          "on open/reconnect and before subscription wakes after each successful server rebind. " +
          "The trusted shell forwards this replacement to the existing document so newly added " +
          "mutations receive client-minted mutation keys without a page reload. " +
          "Replacing an open document requires its latest generation in " +
          "`X-Patchy-Generation`; a stale replacement is `invalid_request` (409). " +
          "The server sets no routing cookie. Multi-replica ingress must keep a browser on one " +
          "replica with its own stickiness cookie on every path, such as ALB duration-based " +
          "stickiness (`AWSALB`), so once the cookie is set and its replica healthy, the stream and " +
          "its subscription POSTs reach the same replica. Round-robin routing without stickiness " +
          "is unsupported. If concurrent first opens, a drain or failover split them or lose the " +
          "generation, a 409 triggers reconnect and fresh admission. " +
          "Publish and rollback send `served`; lost authority sends " +
          "`access_denied`, `principal_changed` or `session_expired`. `revoked` is reserved pending " +
          "the version-revocation decision in #425; no version-revocation state or action exists yet. " +
          "Tier 2 opens and resumes send `starting` while ensuring a company task binding, then `ready`. " +
          "A document whose viewer has made no call and changed no subscription for `execution.document.idle` " +
          "lets the binding go but stays ready: its reconnects and resumes send `ready` at once, and its calls bind on demand. " +
          "The broker holds `server.call` requests within its frame bounds until ready; invocation deadlines begin only at admission. " +
          "A stream drop keeps held calls held. After 40 seconds without a binding, " +
          "`start_failed` (`code:'busy'`, `retryAfter` seconds, and the effective `scope`, `limitId`, `value`) refuses held calls once, without replay. " +
          "The shell covers the frame after two seconds, on first open and resume, with an accessible focus-held starting element. " +
          "Failure offers Retry and automatic backoff while the document stays open; later ready admits only new calls. " +
          "`closed` names `slow_consumer` or `replaced`. Network drops and host drain " +
          "reconnect with backoff; hidden documents suspend after 30 seconds, then re-admit on " +
          "return without changing loaded version. Expiry of the authenticated token ends the " +
          "stream normally. A refreshable stale token answers `session_refresh_required` (401), " +
          "so the browser refreshes its cookie without discarding the document. Only definitive " +
          "session loss is `session_expired`. Tier 1 table subscriptions share this stream with tier 2 query subscriptions. " +
          "The registry bounds `stream.documents` at 8 per viewer per patch and " +
          "`stream.buffer.bytes` at 16 MiB; overflow closes with `slow_consumer`."
      )
    ),
    HttpApiEndpoint.post("subscriptions", "/runtime/subscriptions", {
      headers: {
        ...runtimeHeaders,
        "sec-fetch-site": Schema.optionalKey(Schema.String)
      },
      payload: RuntimeSubscriptionRequest,
      success: RuntimeSubscriptionAccepted,
      error: runtimeErrors
    }).annotateMerge(
      describe(
        "Browser-cookie authentication only; bearer tokens are refused. `X-Patchy-Wire` " +
          "must be the current decimal runtime wire, `X-Patchy-Principal` must be JSON " +
          '`{"userId":"..."}` matching the admitted viewer and never null, and ' +
          `the request needs ${fromOwnPage}. Reconcile a document's subscriptions ` +
          "using its loaded version, document nonce and current stream generation. Control " +
          "requests share `runtime.calls.perMinute` with ordinary calls for the same viewer " +
          "and patch; exhaustion is `rate_limited` (429) with `Retry-After`. Public loaded " +
          "versions admit no subscription: each returns `not_available_on_public` without closing " +
          "the lifecycle stream. Retained company versions remain eligible. Deltas " +
          "`{type:'subscribe',sequence,subscription}` and `{type:'unsubscribe',sequence,id}` " +
          "apply in order, starting at sequence 1. " +
          "A subscription is `{id,op,args,vector?,revision?}`; tier 1 supports its own tables' " +
          "`tables.list` and `tables.get`, and refuses `shared.*` and `members.*` with `server_required`. `get` watches the whole table. " +
          "Tier 2 supports `server.call` with `{handler,args}` and no mutation key; only queries " +
          "are admitted. Handlers belong to the document's retained loaded version, so publishing " +
          "a version without a handler does not remove it from an already loaded document. " +
          "Optional `vector` and `revision` describe the snapshot the client actually received, " +
          "not the last frame the server sent. Tier 2 resume revision checks ignore keys outside " +
          "the loaded version's owned tables/stores, declared shared resources and declared `members:<companyId>` directory. " +
          "`{type:'replace',sequence,subscriptions}` installs the full desired set and supersedes " +
          "buffered deltas through that sequence; older replacements are refused. All requests " +
          "also carry `patchId`, `versionId`, `documentId` and `generation`. A gap after 5 seconds " +
          "or more than 64 buffered deltas sends `resync_required`. `admitted` names the last " +
          "applied sequence. `snapshot` carries `id`, decimal query `revision`, `result` and " +
          "a revision `vector` with resource keys, directory `members:<companyId>` keys and source lifecycle `patch:<id>` keys; " +
          "`up-to-date` carries `id`, `revision` and `vector` when " +
          "the result is unchanged or resume reaches an equal vector without running the query. " +
          "Successful equal-vector checks emit no `re-run` event. " +
          "`error` carries `id`, `permanent` and the structured runtime or handler `error`. " +
          "A missing loaded handler, `handler_failed` or a result schema failure ends only that " +
          "subscription, preserving its last browser value. Declared business errors retain their " +
          "`source:'handler'`, `code` and `details`. Refusals inside handlers remain recoverable; " +
          "losing document authority sends a stopping lifecycle notice instead. The host traces " +
          "callback resources before access checks, canonicalising shared aliases to their owner. " +
          "Successful runs replace dependencies even for equal results; failed runs retain previous " +
          "and attempted resources so first-access refusals wake on reshare. Mid-run wakes are retained. " +
          "Only resources actually read are watched. Member reads, when declared, are outside the " +
          "company-database query snapshot. Mutations return committed resource revisions; render " +
          "from the subscription rather than replaying a mutation result into its data. " +
          "The newest subscription is refused at 64 per document, 256 per patch or 1024 per " +
          "company; snapshots are at most 8 MiB. At most two re-runs run at once per company and " +
          "two per patch, each bound set separately; a re-run reading shared resources briefly " +
          "takes a second company connection for its access check. Hosted query slots remain occupied until invocation resources settle, " +
          "including after a timeout or document disconnect; `unknown_outcome` is retryable. " +
          "Periodic durable reconciliation repairs missed wakes."
      )
    )
  )
  .prefix("/api") {}

export class PatchyApi extends HttpApi.make("patchy")
  .add(
    AuthGroup,
    ViewerGroup,
    PatchesGroup,
    ConnectionsGroup,
    DevReadsGroup,
    DevModelsGroup,
    LookGroup,
    FeedbackGroup,
    SdkGroup,
    RuntimeGroup,
    RuntimeStreamGroup
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "Patchy Cloud API",
      description:
        "Every route lives under `/api`. Most speak JSON; runtime file routes carry raw bytes. " +
        "`GET /api/release`, `POST /api/login/device` and `POST /api/login/device/token` are " +
        "unauthenticated. `/api/runtime/*` admits only the shell's browser requests with the " +
        "runtime headers and loaded-version admission described below; machine tokens are refused. " +
        "`/api/me/shortcuts` takes a browser session and answers a form post as Patchy's pages do. " +
        "Other routes need `Authorization: Bearer <token>`; a missing or invalid token is a " +
        "401 with `{ ok: false, error }`. Refusals add `code` and operation-specific fields when " +
        "clients branch on them. A 429 carries `Retry-After` seconds; bearer API rate-limit " +
        "responses also carry `retryAfterSeconds`. The `patchy` CLI names itself on every " +
        "request with `Patchy-Cli: <release> <command> <agent>`, such as " +
        "`Patchy-Cli: 0.0.1 publish claude-code`. The server records the fields that parse in " +
        "usage records and nothing else; no route requires or answers the header."
    })
  ) {}
