# Patchy Cloud API

Rendered from `PatchyApi` in `packages/api` by `pnpm --filter @patchy/api render-docs`.
Edit the schemas or renderer, then regenerate this file. There is no automated API-document drift check.

Every route lives under `/api`. Most speak JSON; runtime file routes carry raw bytes. `GET /api/release`, `POST /api/login/device` and `POST /api/login/device/token` are unauthenticated. `/api/runtime/*` admits only the shell's browser requests with the runtime headers and loaded-version admission described below; machine tokens are refused. `/api/me/shortcuts` takes a browser session and answers a form post as Patchy's pages do. Other routes need `Authorization: Bearer <token>`; a missing or invalid token is a 401 with `{ ok: false, error }`. Refusals add `code` and operation-specific fields when clients branch on them. A 429 carries `Retry-After` seconds; bearer API rate-limit responses also carry `retryAfterSeconds`. The `patchy` CLI names itself on every request with `Patchy-Cli: <release> <command> <agent>`, such as `Patchy-Cli: 0.0.1 publish claude-code`. The server records the fields that parse in usage records and nothing else; no route requires or answers the header.

Before first-run setup, the installer and release discovery work. Other API requests receive HTTP 503 with `Patchy-Setup: required` and `{ ok: false, error }`. An outage omits that header.

## auth

### `GET /api/me`

Who the bearer acts as: the user, company, role and machine.

Responses:

- `200` [Identity](#identity)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/logout`

Revoke the bearer itself. A concurrent revocation is reported as `alreadyRevoked`.

Responses:

- `200` [LoggedOut](#loggedout)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/login/device`

Begin a device login without a bearer token. Relay `verificationUrl` and `userCode` to the person, who confirms the code in their signed-in browser; the code is never typed. The login expires after ten minutes. Starts are limited per source address (`PATCHY_DEVICE_LOGIN_RATE_LIMIT_PER_MINUTE`, default 5). On a re-login, send the stored machine token's id as `previousMachineTokenId`; the old key stays live until the completing poll replaces it, and only when it belongs to the confirming user. Send the setup line's `?s=` value as `setupLink` so the person's Final step panel follows this login; the first login a live line starts binds to it, and a later one proceeds as an ordinary login. An unknown or expired value is ignored. The JSON body is limited to 4096 bytes: a declared overflow answers 413; overflow while streaming answers 400 and closes the connection, before parsing.

Request body: [StartDeviceLoginRequest](#startdeviceloginrequest)

Responses:

- `201` [DeviceLoginStarted](#deviceloginstarted)
- `400` { ok: false, error: string }
- `413` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/login/device/token`

Poll without a bearer token, at the returned interval. A poll made too soon answers `slow_down`; add five seconds to the interval. After browser confirmation, one poll mints the machine token and returns `complete`, including the confirming user's email and company handle and name in the same response. The key expires in 90 days or after 30 idle days. Complete, expired and denied logins are deleted, so a subsequent poll answers 410 `unknown`. Plaintext tokens are never stored. The JSON body is limited to 4096 bytes: a declared overflow answers 413; overflow while streaming answers 400 and closes the connection, before parsing.

Request body: [PollDeviceLoginRequest](#polldeviceloginrequest)

Responses:

- `200` [DeviceLoginWaiting](#deviceloginwaiting) | [DeviceLoginComplete](#devicelogincomplete)
- `400` { ok: false, error: string }
- `410` { ok: false, error: string, code: "expired" | "denied" | "unknown" }
- `413` { ok: false, error: string }

## viewer

### `POST /api/me/shortcuts`

Store the signed-in person's choice whether patches' single-key shortcuts fire for them: `value=on` or `value=off`, form-encoded, never a flip. A guest's choice is their own, as their account is. The browser session is the only credential. A POST from another origin, or one with neither `Origin` nor `Sec-Fetch-Site: same-origin`, is refused 403 before the session is read. Signed out, or with a session to refresh, a request naming `return` is sent back there, where that page signs in; one without, such as the shell's, gets the sign-in door (401) or Clerk's redirect to refresh the session. Someone without a company is sent to `/join`, and a deactivated account is refused 403. A request whose `Accept` names `application/json` gets the stored `{ value }`. Any other, such as a form post, is sent with a receipt to `return`, a path on this instance, or else to `/`. A missing or unknown value is 400 and changes nothing. The form is limited to 4096 bytes: a declared overflow answers 413; overflow while streaming answers 400 and closes the connection. Responses are `private, no-store`, and the route spends no per-address API limit.

Request body (`application/x-www-form-urlencoded`): [ShortcutsRequest](#shortcutsrequest)

Responses:

- `200` [ShortcutsSetting](#shortcutssetting)
- `303` no body
- `400` { ok: false, error: string }
- `401` HTML page (`text/html`)
- `403` HTML page (`text/html`)
- `413` { ok: false, error: string }

## patches

### `GET /api/patches/audiences`

Every team in the company, by id and name, for choosing an audience. The audience must still include the owner.

Responses:

- `200` [AudienceOptions](#audienceoptions)
- `401` { ok: false, error: "Missing or invalid API token." }

### `POST /api/publish`

Publish an HTML artifact, a manifest, and a server artifact on tier 2. Without `patchId` creates a patch (201); with an owned live `patchId` publishes a version (200). Authenticate, then replay by owner and `publishKey` before limits or release validation: identical payloads return the stored response and status, even after an upgrade; changed payloads answer 409 `publish_key_conflict`. New attempts require the exact current release and manifest version from `GET /api/release`. Tiers 1 and 2 may define tables and file stores, provisioned additively; tier 3 answers `tier_mismatch`, and so does tier 0, naming the move to tier 1. Tier 2 is admitted on dev and test instances; production requires the fleet executor. Tier 2 requires `server`, a closed JavaScript module. Stored bytes are inspected in a throwaway process: descriptor disagreement, load failure or timeout answers `invalid_manifest`, and so does a blank handler or value description or one over 2,000 code points, with an error naming the handler and how to fix it. A server artifact below tier 2 is `tier_mismatch`. The agent area check runs on the inspected `agent.*` handlers marked as agent tools: a tool with no description, `t.upload()` or `t.fileHandle()` anywhere in its arguments or result, and tools whose `open_patch` rendering, rows expanded, exceeds 60 KiB of UTF-8 are `invalid_manifest`, naming the tool and the fix. So is an `agent.*` handler without the agent tool mark, which only `server/agent.ts` builds; read from an older version it stays a page handler. A row naming a table the manifest doesn't define is `invalid_manifest` naming the handler (an agent tool by its tool name), as is any manifest-wide check, in its own words. Undescribed top-level agent tool arguments warn, and so does a version with agent tools while the company's agent access is off, naming where an admin turns it on. `handlers` lists agent tools as `agent.<export>` with their handler `kind`. Zero handlers warns. `artifacts.html` is always returned; tier 2 also returns `artifacts.server` and `handlers: [{name, kind}]` sorted by name. Both artifact records carry `sha256` and UTF-8 `bytes`. Publishing tier 2 to a public patch requires explicit company scope, otherwise `tier2_not_public`. Stored versions retain their wire; tier 2 wire 1 fixes the guest protocol and workerd compatibility date. Every table and file store requires a nonblank description; missing or blank descriptions and table/store name collisions answer `invalid_manifest`. Only tier 2 declares `uses`: below it, any declaration answers `tier_mismatch`, since a page below tier 2 reaches only its own patch, and its handlers reach the rest. The company directory is declared as `uses: { members: { kind: "members" } }`, without a resource id or schema stamp. Member columns require this declaration. Postgres uses carry `{ kind: "postgres", handle, id, revision }`, keyed by alias. The handle and id must name the same connected company connection, otherwise `connection_not_connected`; the revision must equal its current schema snapshot, otherwise `stale_generated` (run `patchy refresh`). Credential rotation and retargeting preserve the connection id. Postgres runtime calls retain the version's recorded snapshot. Shared-table uses carry `{ kind: "sharedTable", patchId, table, id, revision }`, keyed by alias. Shared-store uses carry `{ kind: "sharedStore", patchId, store, id, revision }`. The resolved id is `<patchId>/<table>` or `<patchId>/<store>`, never a patch name; revision stamps the source inventory. A table or store definition shares it with the company's other tier 2 patches unless it says `shared: false`; a shared store publishes read access to every file in it. Publish requires a live same-company source the publisher can open and an inventory resource marked shared, otherwise `patch_not_openable`. A stamp behind the source revision warns, not refuses. A definition with `shared: false` unshares, refusing with `has_dependants` and the distinct live declaring patches, including declarations in retained versions, unless `force` is true. Ask the person you are working for before forcing. Omission and rollback never change sharing. Ownership and lifecycle are checked before validating HTML and again at commit: another company's patch is 404; a same-company non-owner gets `not_owner` first, with the current owner. The owner gets `patch_retired` or `patch_deleted` with `purgeAt`, and must restore before publishing. Schema changes are checked before storage and rechecked under the patch lock. Preflight conservatively refuses new indexes with existing uncompressed key tuples over 2,000 bytes, and added columns that expand existing rows over the row limit. `not_additive` names every refused object, change and fix. Omitted tables and stores remain in the cumulative inventory with their data and appear as `unused`; a required column cannot be omitted. A new table or store cannot take a name the other kind holds in the inventory, even omitted. A publish replaces descriptions of the primitives it defines; omission and rollback preserve them. Description-only changes do not advance the schema revision. The revision advances for schema or sharing changes, never for a new bundle alone. File mode (empty definitions and no repo name, or file metadata) onto cumulative inventory answers `has_primitives`; an empty named repo manifest may omit all tables. Reports and schema revision are persisted for replay. HTML bundles are stored raw, without validation or transformation. Each artifact uses `PATCHY_MAX_BUNDLE_BYTES` (10 MiB), with oversized artifacts refused as 413. Creates spend the per-token create limit and live-patch quota; updates do not. `audience` is Company, Public or named teams; omitted, a create is open to the company and an update keeps its audience. It commits with the version, so a team patch is never briefly company-wide, and every publish reports it in `audience` with each team's name; `scope` stays `company` or `public` for older clients, so a team patch reports `company`. `scope` without `audience`, as older clients send, answers 400 `upgrade_required` for a patch open to teams. Named guest grants are separate from the audience. Warnings name who the audience reaches that the patch's shared sources or team-only connections don't. `manifest.name` is an exact company-scoped name (3–32 lowercase letters, digits or hyphens, starting and ending with a letter or digit); another patch's current name, or any name of a retired or deleted patch, answers 409 `name_taken` on create or rename. `patches` and `connections` are reserved names and answer 422 `reserved_name` on create. Without a name, creates derive one from `metadata.filename` without its extension (title when absent), normalize it, fall back to `patch` and add `-2`, `-3`, etc. on collision. Updates with no name retain their existing name. Rename leaves a redirect until another patch claims it; retire and delete reserve names until the deletion sweep reclaims the patch after 30 days. `manifest.description` or file mode's `metadata.description` updates the description; omitted, the cloud text remains. Descriptions collapse whitespace, permit at most 500 Unicode code points and no control characters, and are returned with `descriptionUpdatedAt`. `metadata.icon` accepts a built-in glyph (for example `{ glyph: "chart" }`) or a 24×24 SVG path with optional cutout. Each path is at most 1,024 characters. Either form can add a light `tint` (pink, yellow, blue, mint, lilac, coral or an opaque `#RRGGBB` with 4.5:1 contrast against `#12110f`). An invalid icon answers 422 `invalid_manifest`. Omit it to keep the published icon or send null to restore automatic selection. A person's choice in Settings wins until reset. Publishing an icon under that choice returns a warning. Rollback leaves both choices in place. `metadata.look` names the look a repo's page builds in, null for the Patchy look or `{ revision, createdAt }` for a company revision; when it isn't the company's current look, `warnings` names the current revision and how to catch up. The check is advisory: a failed read warns and the publish goes ahead. Absent `metadata.look` skips the check. `address` and `publicUrl` both name the absolute `/<company>/<name>` address. `repo` is the repo snapshot the bundle was built from, kept with the version for `GET /api/patches/:patchRef/repo`: `[{ path, contents, executable? }]` with relative POSIX paths (no empty, `.` or `..` segments, backslashes or control characters, at most 1,024 UTF-8 bytes), padded standard base64 contents and `executable: true` for a file its owner could run. The CLI sends it on every repo publish and never on a file publish. Paths that repeat, differ only by case or Unicode form, or make a file a folder answer 400. More than `publish.repo.files` (2,000) files or `publish.repo.bytes` (10 MiB) of decoded bytes answers 413. A published snapshot returns `artifacts.repo: { files, bytes }`, counting decoded bytes. `baseVersion` names the version the publishing copy was pulled from or last published as. When the patch has a newer version, the update answers 409 `behind` with `baseVersion`, `latestVersion` and who published it and when (`publishedBy`, `publishedAt`). It is checked before anything is stored and again under the patch row lock, so two machines publishing from one copy cannot both pass. `force` does not override it; leave `baseVersion` out to publish over newer work, after asking the person you are working for. The JSON body cap is three times the sum of the page and server bundle caps, plus twice `publish.repo.bytes`.

Request body: [PublishRequest](#publishrequest)

Responses:

- `200` [PublishUpdated](#publishupdated)
- `201` [PublishCreated](#publishcreated)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "live_patch_quota_exceeded", quota: integer } | { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "publish_key_conflict" } | { ok: false, error: string, code: "name_taken" } | { ok: false, error: string, code: "behind", baseVersion: integer, latestVersion: integer, publishedBy: { id: string, name: string }, publishedAt: string } | { ok: false, error: string, code: "patch_retired" } | { ok: false, error: string, code: "patch_deleted", purgeAt: string } | { ok: false, error: string, code: "has_dependants", hiddenCount?: number, dependants: { patchId: string, name: string, owner: { id: string, name: string } }[] } | { ok: false, error: string }
- `413` { ok: false, error: string }
- `422` { ok: false, error: string, code: "reserved_name" } | { ok: false, error: string, code: "invalid_description" } | { ok: false, error: string, code: "tier2_not_public" } | { ok: false, error: string, code: "not_additive", changes: { object: string, change: string, fix: string }[] } | { ok: false, error: string, code: "release_mismatch" | "invalid_manifest" | "tier_mismatch" | "has_primitives" | "patch_not_openable" | "connection_not_connected" | "stale_generated" }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` { ok: false, error: string, code: "busy" | "source_unavailable" }

### `GET /api/patches`

List the bearer credential's openable company patches, including public patches but never another company's. Machine tokens only; browser sessions do not grant API access. `state` is live by default, retired for retired patches, or all for live, retired and deleted patches not yet reclaimed. The recovery deadline limits restore; the deletion sweep makes a patch gone. A bare `?mine` or `mine=true` restricts the list to the token's owner; `mine=false` does not. Results are yours first, then the company's, sorted by name within each group. Each row includes the canonical id, address, owner and deactivated mark, description, lifecycle stamps, current version, tier and publish time. `purgeAt` is 30 days after deletion. Unopenable, disabled and gone patches are absent. No connections, table names or business rows are returned. Responses are private, no-store.

Responses:

- `200` { patches: [PatchSummary](#patchsummary)[] }
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `GET /api/patches/:patchRef`

Read one openable company patch by canonical id or exact name, using the same state filter as the list. Names resolve only non-deleted patches; ids resolve any retained state. A resolved patch outside the requested state answers 409 `wrong_state` with its actual state. Unknown, unopenable, disabled, foreign, gone and deleted-by-name references answer the same 404. The summary gains `title`, a cumulative `inventory: { tables, stores } | null`, and `reads` across every retained version, including declarations dropped by the current version. Existing in-company sources retain their lifecycle state even when disabled or unopenable; only openable sources expose a name. Source state does not imply permission to read it. Sources absent from the company lookup are `gone` without a name; foreign metadata is never queried. An unavailable company database means null inventory, never fabricated empty arrays. Live shared tables and stores are declarable and carry `patchy add shared-table <patchId>/<table>` or `patchy add shared-store <patchId>/<store>`. Unshared resources carry `not_shared` and an owner-name hint; off sources carry `source_off`. Reads identify stores with `store`, never a `table` field. `repo` says what `GET /api/patches/:patchRef/repo` would return for the current version: `{ versionNumber, kind, files, bytes }`, or null when that version has nothing to pull. No versions, dependants or business rows are returned. Machine tokens only. Overlong references answer 414. Responses are private, no-store.

Responses:

- `200` [PatchDetail](#patchdetail)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `GET /api/patches/:patchRef/repo`

Read one version's repo snapshot, for `patchy pull`: the current version, or `version`. Resolution, the openability gate and the state filter are the detail route's, so any member who can open the patch may read it; publishing stays the owner's. `kind: repo` returns the files the version was published from. `kind: file` is a page published from one HTML file: its one file holds that HTML under its original filename, reduced to a safe name ending in `.html`, or `index.html`. A version with neither answers 404 `no_repo` with `versionNumber` and the owner; an unknown version answers 404. The response names the patch, its state, the version's tier, the owner and the current description with `descriptionUpdatedAt`. Machine tokens only; public sharing never exposes a snapshot. Overlong references answer 414. Responses are private, no-store.

Responses:

- `200` [PatchRepo](#patchrepo)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string, code: "no_repo", versionNumber: integer, owner: { id: string, name: string } } | { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `GET /api/patches/:patchRef/primitives/:name`

Read one table or file store from a patch's cumulative inventory with the detail route's id-or-name resolution, openability gate and state filter. Returns kind, name, description, sharing, schema revision, columns and indexes, never rows or contents. Columns report their name, kind, optional flag, an optional ref target and a default only when present; an explicit null default stays present. Indexes report name, columns and uniqueness. Stores have `kind: store`, live `shared` state and empty columns and indexes. Both kinds include `declarable`, a refusal `reason` when applicable and an add `hint`. A missing table or store answers 404; an unavailable inventory answers 503 `source_unavailable`, not a missing primitive. Machine tokens only. Overlong patch references answer 414. Responses are private, no-store.

Responses:

- `200` [PrimitiveDetail](#primitivedetail)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` { ok: false, error: string, code: "busy" | "source_unavailable" }

### `GET /api/patches/:patchId/inventory`

Read the cumulative table and file-store definitions and schema revision for an openable same-company patch in any lifecycle state, including each primitive's stored description. Omitted definitions and their descriptions remain here. Unknown, disabled, gone and foreign patches answer 404. A primitive-free patch answers empty definitions and revision zero. An existing ready company database is probed for inventory even when the current version declares none: a failed platform commit may have left cumulative definitions. An unavailable database answers `source_unavailable` (or `busy`), never a fabricated empty inventory.

Responses:

- `200` [PatchInventory](#patchinventory)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` { ok: false, error: string, code: "busy" | "source_unavailable" }

### `GET /api/patches/:patchId/log`

Read one page of a patch's log, newest first: the portal's Log tab for the agent that builds the patch. Its current owner and company admins read it in any lifecycle state while they can open it; another member answers 403 `not_owner` naming the owner, and unknown, unopenable, foreign and gone patches 404, an admin outside its audience and an owner who lost access included. Each entry is a top-level handler call with its version number, handler and kind, initiating viewer and the `agent` they called through (null for their page's call), outcome and code, timings, correlation id, `ctx.log` lines (including a thrown error's message and stack) and up to 50 retained steps: nested handlers and the operations each made, successful or not, with `stepsTruncated` when it made more. Quiet successful queries roll up without entries, so tier 1 has none. `limit` is 1 to 25, default 10, and a page stops early rather than pass about 2 MiB, always holding at least one entry. `before` takes a previous page's `next`; an id from elsewhere yields an empty page. A bare `?failed` or `failed=true` keeps handler errors, failures and timeouts, searching 1,000 entries at a time: `windowEnded` says the search stopped at that edge, and `next` carries on. Machine tokens only; responses are private, no-store.

Responses:

- `200` [PatchLog](#patchlog)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/patches/:patchId/share`

Change a patch's audience without publishing a version. `audience` selects Company, Public or named teams, which must include the owner; named guest grants are kept. `scope` alone, as older clients send, still moves a Company or Public patch but answers 400 `upgrade_required` for one open to teams. The response reports `audience` with team names, `scope` as older clients read it, and `warnings` as publish does. Narrowing to teams answers 409 `has_dependants` while live patches read its tables or stores; those the owner can open are named and `hiddenCount` counts the others. Retry with `force: true` after reviewing the impact. `company` requires a company member's browser session; `public` lets anyone with the link open the current version. Only the current version of a public patch is public; older versions stay behind the company door. Public sharing while the served version is tier 2 answers `tier2_not_public`. A non-owner within the audience answers 403 `not_owner`, including an admin's machine token; people outside the audience or company answers 404. Retired patches, and deleted ones inside their recovery window, take sharing changes too, so an audience can stop naming a team; a patch past its window answers 404. The current public version may be cached for 60 seconds at both `/<company>/<name>` and `/<company>/<name>/~v/<current n>`; older versions and company patches are `private, no-store` and answer 401 without a session. The JSON body is bounded at 1.5 MiB; the larger bundle cap applies only to publishing. An oversized declared body answers 413; streaming bodies are cut off at the cap. Rejected requests leave the scope unchanged.

Request body: [ShareRequest](#sharerequest)

Responses:

- `200` [Shared](#shared)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" } | { ok: false, error: string, code: "has_dependants", hiddenCount?: number, dependants: { patchId: string, name: string, owner: { id: string, name: string } }[] }
- `413` { ok: false, error: string }
- `414` { ok: false, error: string }
- `422` { ok: false, error: string, code: "tier2_not_public" }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `GET /api/patches/:patchId/guests`

On a single-company instance, guest sharing is unavailable and this returns 400. List the guests of a patch owned by the bearer token's user: people at other companies it is shared with, oldest first, each with their user id, name, email, company and when they were added. Grants outlast public sharing and retirement, so the list stays. A same-company non-owner answers 403 `not_owner`, including an admin's machine token; another company answers 404.

Responses:

- `200` [PatchGuests](#patchguests)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/patches/:patchId/guests`

On a single-company instance, guest sharing is unavailable and this returns 400. Share an owned live patch with the person who signs in to Patchy with `email`, at another company. They can open it at once as themselves, at the returned `address`; Patchy sends nothing. Sharing with a current guest changes nothing, and sharing with a removed one adds them back. An email with no active Patchy account answers 422 `not_on_patchy`; someone in the patch's own company answers 409 `already_member`. A version guests can't open answers 422 `guests_unavailable` with `reason`: `{ code: "tier", tier }`, `{ code: "shared_source", kind, alias }` or `{ code: "connection_blocked", integration, handle }`. A model role's `connection_blocked` goes only to a caller whose integrations, named as on the connections listing, include `models`; any other, such as a CLI that doesn't name `models`, gets the same words as a 400 every CLI reads. A sharer who can't read the role gets a 400 whose words name no connection: anyone while the host's Models switch is off, and otherwise an owner outside its audience, an admin included, since this route goes by the audience alone. Any other integrations value, a repeated key or one past 200 characters included, names none and refuses nothing. A retired or deleted patch answers `wrong_state`; a same-company non-owner answers 403 `not_owner`. The JSON body is bounded at 1.5 MiB; an oversized declared body answers 413.

Request body: [GuestRequest](#guestrequest)

Responses:

- `200` [GuestShared](#guestshared)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" } | { ok: false, error: string, code: "already_member" }
- `413` { ok: false, error: string }
- `414` { ok: false, error: string }
- `422` { ok: false, error: string, code: "not_on_patchy" } | { ok: false, error: string, code: "guests_unavailable", reason: { code: "retired" } | { code: "deleted" } | { code: "tier", tier: integer } | { code: "shared_source", kind: "table" | "store", alias: string } | { code: "connection_blocked", integration: "postgres" | "posthog" | "pidgeon" | "attio" | "imap" | "github" | "models" | "notion", handle: string } }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `DELETE /api/patches/:patchId/guests/:guest`

On a single-company instance, guest sharing is unavailable and this returns 400. Stop sharing an owned patch with one guest, named by email or user id. `removed` says whether they were a guest; removing someone who isn't changes nothing. Their history in the patch keeps their name. A same-company non-owner answers 403 `not_owner`; another company answers 404.

Responses:

- `200` [GuestRemoved](#guestremoved)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/patches/:patchId/retire`

Retire an owned live patch. It stops serving and its shared tables and stores stop answering readers. Everything is retained indefinitely, including its names. Live dependants refuse with `has_dependants` unless `force` is true. Ask the person you are working for before forcing. The JSON body is bounded at 1.5 MiB, before decoding. An oversized declared body answers 413; streaming bodies are cut off at the cap. Rejected requests leave the patch unchanged.

Request body: [ForceRequest](#forcerequest)

Responses:

- `200` [Retired](#retired)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" } | { ok: false, error: string, code: "has_dependants", hiddenCount?: number, dependants: { patchId: string, name: string, owner: { id: string, name: string } }[] }
- `413` { ok: false, error: string }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `DELETE /api/patches/:patchId`

Delete an owned live or retired patch. It stops serving but retains its names, versions, tables and files through a fixed 30-day recovery window. `purgeAt` is the deadline; the deletion sweep reclaims it at or after that time. From live, dependants refuse with `has_dependants` unless `force` is true. Delete from retired has no dependant refusal. A bare `?force` means true.

Responses:

- `200` [Deleted](#deleted)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" } | { ok: false, error: string, code: "has_dependants", hiddenCount?: number, dependants: { patchId: string, name: string, owner: { id: string, name: string } }[] }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/patches/:patchId/restore`

Restore an owned retired or deleted patch to live, preserving its address and description. Deleted patches require the current time to be before `purgeAt`, otherwise `patch_deleted`. The current version's off sources refuse with `sources_off`, listing each source's table and state, including gone, unless `force` is true. Ask the person you are working for before forcing. The JSON body is bounded at 1.5 MiB, before decoding. An oversized declared body answers 413; streaming bodies are cut off at the cap. Rejected requests leave the patch unchanged.

Request body: [ForceRequest](#forcerequest)

Responses:

- `200` [Restored](#restored)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" } | { ok: false, error: string, code: "sources_off", sources: ({ patchId: string, name?: string, table: string, state: "live" | "retired" | "deleted" | "gone" } | { patchId: string, name?: string, store: string, state: "live" | "retired" | "deleted" | "gone" })[] } | { ok: false, error: string, code: "patch_deleted", purgeAt: string }
- `413` { ok: false, error: string }
- `414` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/patches/:patchId/rollback`

Move an owned live patch's address to a retained `versionNumber`, creating no version. Tables, files, sharing, name and description do not change. A missing version answers 422 `version_unavailable`; an off patch answers `wrong_state`. A rollback to tier 2 while the patch is public answers `tier2_not_public`. The JSON body is bounded at 1.5 MiB, before decoding. An oversized declared body answers 413; streaming bodies are cut off at the cap. Rejected requests leave the patch unchanged.

Request body: [RollbackRequest](#rollbackrequest)

Responses:

- `200` [RolledBack](#rolledback)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" }
- `413` { ok: false, error: string }
- `414` { ok: false, error: string }
- `422` { ok: false, error: string, code: "version_unavailable" } | { ok: false, error: string, code: "tier2_not_public" }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `PUT /api/patches/:patchId/description`

Set an owned live or retired patch's description without publishing a version. Whitespace runs collapse to spaces and surrounding whitespace is trimmed. The result is one paragraph of at most 500 Unicode code points with no control characters; invalid text answers 422 `invalid_description`. An empty string clears it. Markup is stored literally. A no-op save does not change its timestamp. Deleted patches answer `wrong_state`. The JSON body is bounded at 1.5 MiB, before decoding. An oversized declared body answers 413; streaming bodies are cut off at the cap. Rejected requests leave the patch unchanged.

Request body: [DescriptionRequest](#descriptionrequest)

Responses:

- `200` [Described](#described)
- `400` { ok: false, error: string, code: "invalid_audience_teams" | "audience_excludes_owner" | "owner_access_lost" | "connection_access_denied" | "upgrade_required" } | { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "not_owner", owner: { id: string, name: string } }
- `404` { ok: false, error: string }
- `409` { ok: false, error: string, code: "wrong_state", state: "live" | "retired" | "deleted" }
- `413` { ok: false, error: string }
- `414` { ok: false, error: string }
- `422` { ok: false, error: string, code: "invalid_description" }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

## connections

### `GET /api/connections`

List the caller's company connections, including disconnected ones, for any active member. Connected entries carry a copy-ready add hint; disconnected entries carry reason `not_connected` and a /settings/integrations hint. A model role is listed only while the host's Models switch is on, to the people its audience admits, with its `kind`, `decision` or `text`. It is connected only while it and its provider are, and then its hint is `patchy add models/<handle>`; a paused role, or one whose provider is paused or unknown to the host, is disconnected, with reason `not_connected` and a hint saying which. No answer names a role's provider. A bare all or all=true also includes every offered integration's connected state. integrations names, comma-separated, the integrations the caller decodes, such as postgres,posthog; only those connections and offers are listed, and unknown names are ignored. Omitted, or the integrations=all that CLIs from release 10 send, lists Postgres only, the shape those CLIs decode. No snapshots, credentials or business rows. Responses are private, no-store.

Responses:

- `200` { connections: { id: string, handle: string, integration: "postgres" | "posthog" | "pidgeon" | "attio" | "imap" | "github" | "models" | "notion", description: string, status: "connected" | "disconnected", hint: string, reason?: "not_connected", kind?: "decision" | "text", test?: true, paused?: true, suspended?: true }[], offered?: { integration: "postgres" | "posthog" | "pidgeon" | "attio" | "imap" | "github" | "models" | "notion", connected: boolean }[] }
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` { ok: false, error: string, code: "connection_storage_failed" }

### `GET /api/connections/:handle`

Read one company Postgres connection by its exact handle, for any active member. Kept for CLIs from before other integrations; current CLIs name the integration. Answers as /connections/postgres/:handle does.

Responses:

- `200` { integration: "postgres", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 1, relations: { schema: string, name: string, kind: "table" | "view", columns: { name: string, type: { schema: string, name: string, sql: string, baseSchema: string, baseName: string, kind: "base" | "enum" | "array", modifiers?: integer[], element?: { baseSchema: string, baseName: string, kind: "base" | "enum" } }, nullable: boolean }[], primaryKey: { name: string, columns: string[] } | null, foreignKeys: { name: string, columns: string[], target: { schema: string, relation: string, columns: string[] } }[] }[], enums: { schema: string, name: string, labels: string[] }[], exclusions: { schema: string, relation: string, column?: string, reason: "access_denied" | "relation_limit" | "column_limit" | "unsupported_type" | "reserved_name" | "key_limit" | "enum_limit" }[], revision: integer, takenAt: string } | null }
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` { ok: false, error: string, code: "connection_storage_failed" }

### `GET /api/connections/:integration/:handle`

Read one company connection by its integration and exact handle, for any active member. The current immutable snapshot includes its revision and ISO takenAt timestamp, including when the connection is disconnected. A missing snapshot is null, never an empty database. Unknown integrations, unknown handles and another company's connections answer the same 404, and so does a model role while the host's Models switch is off, outside the caller's audience, or to a caller whose integrations, named as on the listing, leave out `models`, such as a CLI that doesn't name `models`. Any other integrations value, a repeated key or one past 200 characters included, names none and refuses nothing. A model role reads disconnected while it or its provider is paused. Never returns credentials or business rows. Responses are private, no-store.

Responses:

- `200` { integration: "postgres", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 1, relations: { schema: string, name: string, kind: "table" | "view", columns: { name: string, type: { schema: string, name: string, sql: string, baseSchema: string, baseName: string, kind: "base" | "enum" | "array", modifiers?: integer[], element?: { baseSchema: string, baseName: string, kind: "base" | "enum" } }, nullable: boolean }[], primaryKey: { name: string, columns: string[] } | null, foreignKeys: { name: string, columns: string[], target: { schema: string, relation: string, columns: string[] } }[] }[], enums: { schema: string, name: string, labels: string[] }[], exclusions: { schema: string, relation: string, column?: string, reason: "access_denied" | "relation_limit" | "column_limit" | "unsupported_type" | "reserved_name" | "key_limit" | "enum_limit" }[], revision: integer, takenAt: string } | null } | { integration: "posthog", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 1, events: { name: string, description?: string }[], eventProperties: { name: string, type: string | null, description?: string }[], personProperties: { name: string, type: string | null, description?: string }[], revision: integer, takenAt: string } | null } | { integration: "pidgeon", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 2, address: { email: string, displayName: string | null }, access: "read" | "send", test: boolean, labels: { id: string, name: string, colour: string }[], revision: integer, takenAt: string } | null } | { integration: "attio", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 1, workspace: { id: string, name: string, slug: string }, scopes: string[], objects: { id: string, slug: string, name: string, attributes: { id: string, slug: string, title: string, type: "text" | "number" | "rating" | "checkbox" | "currency" | "date" | "timestamp" | "select" | "status" | "email-address" | "domain" | "phone-number" | "personal-name" | "location" | "record-reference" | "actor-reference" | "interaction", multiselect: boolean, targets?: { id: string, slug: string }[], options?: string[], optionsSkipped?: true }[] }[], lists: { id: string, slug: string, name: string, parents: { id: string, slug: string }[], attributes: { id: string, slug: string, title: string, type: "text" | "number" | "rating" | "checkbox" | "currency" | "date" | "timestamp" | "select" | "status" | "email-address" | "domain" | "phone-number" | "personal-name" | "location" | "record-reference" | "actor-reference" | "interaction", multiselect: boolean, targets?: { id: string, slug: string }[], options?: string[], optionsSkipped?: true }[] }[], excluded: { kind: "object" | "list" | "attribute", in?: { kind: "object" | "list", slug: string }, name: string, reason: "archived" | "no_slug" | "unsupported_type" | "no_parent" }[], revision: integer, takenAt: string } | null } | { integration: "notion", handle: string, description: string, status: "connected" | "disconnected", snapshot: { workspace: { id: string, name: string }, botId: string, access: "read" | "write", dataSources: { id: string, key: string, title: string, url: string, databaseTitle: string, properties: { id: string, name: string, type: string, options?: { id: string, name: string }[], groups?: { id: string, name: string, optionIds: string[] }[], relationTarget?: string }[] }[], exclusions: { source: string, name: string, reason: "unsupported_type" | "unshared_relation" }[], revision: integer, takenAt: string } | null } | { integration: "imap", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 1, host: string, port: 993 | 143, security: "tls" | "starttls", username: string, capabilities: string[], folders: { path: string, delimiter: string | null, specialUse: ("\\All" | "\\Archive" | "\\Drafts" | "\\Flagged" | "\\Junk" | "\\Sent" | "\\Trash")[], selectable: boolean }[], truncated: boolean, revision: integer, takenAt: string } | null, paused?: { at: string } } | { integration: "github", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 1, account: { id: integer, login: string, type: "User" | "Organization" }, repositories: { id: integer, name: string, defaultBranch: string, private: boolean, archived: boolean, disabled: boolean, left?: true }[], revision: integer, takenAt: string } | null } | { integration: "models", handle: string, description: string, status: "connected" | "disconnected", snapshot: { version: 1, kind: "decision" | "text", revision: integer, takenAt: string } | null }
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` { ok: false, error: string, code: "connection_storage_failed" }

## devReads

### `POST /api/connections/dev-read`

`patchy dev` reads a connection whose integration reads live in development, as the bearer: PostHog's `posthog.query`, Pidgeon's `pidgeon.read`, Attio's six reads, IMAP's six and GitHub's twelve. The machine token is the only authority: its person, company and machine are read from the token on every call and again after any wait for one of the project's, inbox's, workspace's, mailbox's or installation's slots, which answers 401 when the token stopped working meanwhile. `connection` only selects: it must name a connected connection of the operation's integration in the token's company, which any active member reads through. Other operations, including every Postgres one and every Pidgeon write, answer `invalid_request`: `patchy dev` simulates writes and never sends them here. `args` are the runtime operation's without its `connection` alias. The runtime's bounds apply: a body over the largest live bound, `runtime.pidgeon.bytes`, answers 413 `too_large` as it streams, and each operation's arguments keep their own (`runtime.posthog.bytes`, `runtime.pidgeon.bytes`, `runtime.attio.bytes`, `runtime.imap.bytes`, `runtime.github.bytes`); each call has the 15-second `integration.deadline` (`timeout`, 504), results keep the operation's own bounds and `runtime.result.bytes`, and published patches share the process's slots per PostHog project, per Pidgeon inbox, per Attio workspace, per IMAP mailbox and per GitHub installation (`busy`), and IMAP's pool of sessions. A Pidgeon read checks what comes back against the inbox and keeps held mail empty, as a published read does. An Attio read's `connection.revision` names the snapshot the repo was generated from: the instance decodes by that snapshot of that connection, and a revision it doesn't have answers 403 as an unknown connection does. Calls are limited to `runtime.calls.perMinute` per person across every repo and integration (`rate_limited`, 429), after the per-address protected-API limit. A draining host answers `busy`. Every call with a valid token and envelope, refused or not, is recorded in recent calls as a machine call with no patch or version; its failures carry the row's `correlationId`, and a live operation's refusals name it in `operation`, as a published patch's do. Success is `{ ok: true, value }`, the operation's runtime result, such as `{ ok: true, rows }` for a PostHog query; refusals are runtime failures. Responses are no-store.

Request body: [DevRead](#devread)

Responses:

- `200` [RuntimeSuccess](#runtimesuccess)
- `400` [RuntimeFailure](#runtimefailure) | { ok: false, error: string }
- `401` [RuntimeFailure](#runtimefailure) | { ok: false, error: "Missing or invalid API token." }
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure) | { ok: false, error: string }
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure) | { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

### `POST /api/connections/dev-attachment`

`patchy dev`'s `imap.stageAttachment`, as the bearer, under the dev read's authority, slots, deadline, rate limit and recent calls: the instance downloads the part as a published stage does and answers its bytes instead of staging them, for the dev daemon to stage in its own store. `args` are `{ ref, part }`. Success is the raw bytes, at most `files.stage.bytes`, with `patchy-attachment` carrying `{ size, sha256, contentType, filename }` as base64url JSON, so the daemon refuses a transfer that ends short or differs. A part past the bound answers `too_large` with nothing sent. Recent calls record its size, never its filename. Responses are no-store.

Request body: [DevAttachment](#devattachment)

Responses:

- `200` raw bytes (`application/octet-stream`)
- `400` [RuntimeFailure](#runtimefailure) | { ok: false, error: string }
- `401` [RuntimeFailure](#runtimefailure) | { ok: false, error: "Missing or invalid API token." }
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure) | { ok: false, error: string }
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure) | { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

## devModels

### `POST /api/connections/dev-model`

`patchy dev` calls a model role for real, as the bearer: `models.decide` or `models.generate`, on the provider and model an admin mapped the role to, with the company's key, which never leaves the instance. Served only while the host's Models switch is on; off, it answers exactly as a host without it would: 401 without a valid token, else 404 `Not found.`. The machine token is the only authority. Each call is checked twice as a published call is, as the token's person in place of the patch's owner: before it takes any capacity, then once queued and prepared, just before it is sent, reading the token, the role, its provider, model and key, and the person's access to the role in one snapshot. A token that stopped working meanwhile answers 401 with nothing sent. `connection` only routes: it must name a connected role of the token's company, of the operation's kind, which the person may build with; a role they may not build with answers as a missing one. `args` are the runtime operation's without its alias. In order: the token; a draining host answers `busy`; `models.dev.calls.perMinute` per person (`rate_limited`, 429), before the body is read, closing the connection; the body, read only up to `models.ingress.bytes` whether or not its length is declared (`too_large`, 413), and only within the call's time from arrival (`timeout`, 504, closing the connection); the first check; less than `models.send.floor` left answers `timeout` (504) with nothing counted; `models.dev.calls.daily` per company, person and UTC day by the database's clock (`rate_limited`, 429); then the host's one admission queue with published calls (`busy`). Each call has until the earlier of an action's deadline from when it arrived (`tier2.action.deadline`) and `expiresAt`, the local action's own deadline; it isn't sent with less than `models.send.floor` left and is cut off `models.cutoff` before then (`timeout`, 504). A client that disconnects ends its call: before it is sent, nothing is sent; after, the provider's connection is closed and the provider may still charge for it. Every refusal says in `details.sent` whether a request reached the provider, except an `unknown_outcome`. A call with a valid envelope that passed the draining and per-minute checks is one machine call in recent calls, with no patch or version, and one model attempt for the `dev` door from its first check on, never with its input or answer. Success is `{ ok: true, value }`, the operation's runtime result. Responses are no-store.

Request body: [DevModelCall](#devmodelcall)

Responses:

- `200` [RuntimeSuccess](#runtimesuccess)
- `400` [RuntimeFailure](#runtimefailure) | { ok: false, error: string }
- `401` [RuntimeFailure](#runtimefailure) | { ok: false, error: "Missing or invalid API token." }
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure) | { ok: false, error: string }
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `422` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure) | { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `502` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

## look

### `GET /api/look`

Read the caller's company look, for any active member. `current` is the current revision with its files' contents (`look.css`, `LOOK.md` and an optional `logo.svg`), or null when the company has no look. `revisions` lists every revision newest first with its author, time and note. When `current` is null, `patchyLook` holds the Patchy look that stands in, `look.css` and `LOOK.md` from the release with no logo; otherwise it is null. `admins` names the active admins, who alone change the look. `restored` is the latest restore, `{ by: { id, name }, at, note }` with `note` null when none was given, also after restoring to no look; a publish sets it back to null, and a later restore replaces it. Another company's look is never visible. Responses are private, no-store.

Responses:

- `200` [CompanyLook](#companylook)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/look/publish`

Admins only: store the files as the company's next look revision and make it current. A member answers 403 `admin_required` with the company's active `admins`. The instance runs the same checks as `patchy look publish` and refuses with 422 `invalid_look`, one line per failure in `errors`, storing nothing: the 15 `--look-*` tokens each declared once in a `:root` rule directly inside `@layer look`, and nowhere else, colours opaque `#RRGGBB`, no `@property` at all, no `!important`, nothing but `@font-face` and a leading `@charset` outside `@layer look`, no backslash-escaped names, 4.5:1 contrast for every text colour on bg and on surface and for accent-fg on accent, no `@import` and only `data:` URLs (in `url()`, `image-set()` and `src()`), a logo that is well-formed, namespace-valid XML 1.0 with no DOCTYPE, nested at most 64 elements deep, its namespaces written without surrounding spaces in at most 256 characters, and an `svg` root in the `http://www.w3.org/2000/svg` namespace, as browsers read an image, with no `<script>`, `<foreignObject>` or `on*` handlers, no NUL characters, a non-empty LOOK.md within `look.brief.bytes`, and the files together within `look.bytes`. The note is one line of 1–200 characters. The JSON body is limited to three times `look.bytes`: a declared overflow answers 413; streaming bodies are cut off at the cap.

Request body: [LookPublishRequest](#lookpublishrequest)

Responses:

- `201` [LookPublished](#lookpublished)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "admin_required", admins: { id: string, name: string }[] }
- `404` { ok: false, error: string }
- `413` { ok: false, error: string }
- `422` { ok: false, error: string, code: "invalid_look", errors: string[] }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/look/restore`

Admins only: make an earlier revision current, or send `revision: null` to leave the company with no look. An optional `note` says why, one line of 1–200 characters. Restoring moves the pointer and records the caller, the time and the note as the company's latest restore, which the response returns as `restored`; it copies nothing and adds no revision. Restoring the current revision changes nothing, the record included. An unknown revision answers 422 `revision_unavailable`; a member answers 403 `admin_required` with `admins`. The JSON body is limited to 4096 bytes.

Request body: [LookRestoreRequest](#lookrestorerequest)

Responses:

- `200` [LookRestored](#lookrestored)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `403` { ok: false, error: string, code: "admin_required", admins: { id: string, name: string }[] }
- `404` { ok: false, error: string }
- `413` { ok: false, error: string }
- `422` { ok: false, error: string, code: "revision_unavailable" }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

## feedback

### `POST /api/requests`

File a request for something Patchy can't do yet, as the token's person: `text` is its title, 3–200 characters on one line (whitespace runs collapse), and `why` the reason, at most 4,000. `patch` is the patch whose repo the CLI ran in; one outside the person's company is stored as none. The `Patchy-Cli` header names the agent, `unknown` without one, and the CLI release. Every request is stored, the same one sent twice included, and answers 201 with its `id` and `similar`: at most three requests sharing a word with the title, ranked, from the company's own and Patchy's general requests, never another company's. Each is `{ id, title, status, note? }`: a general request's status is its own and its `note` is public, such as how to use what shipped; a company request takes the status of the general request it links straight to, otherwise `open`. When one is the same need, link to it. Every free-text field is checked for credentials, such as Patchy, GitHub, AWS or OpenAI keys, private keys, JWTs and passwords in URLs: a hit answers 422 `contains_secret` with each `{ field, kind }`, never the value, and stores nothing; send it again with the credential removed or replaced by `<token>`. Emails pass. A field out of bounds or holding control characters answers 422 `invalid_text` naming the `field`. A person sends `feedback.sends.perMinute` (10) requests and feedback a minute together, over every surface, per host replica; past it, 429 `rate_limited` with `retryAfterSeconds`. After a lost reply, read the list before sending again. The JSON body is limited to 64 KiB. A self-hosted instance stores it, passes it on to Patchy's team and waits for the answer: the success adds `reachedPatchysTeam`, `"confirmed"` when Patchy's analytics answered that it stored the event, or `"unconfirmed"` when it is saved on the instance but not confirmed to have reached Patchy's team; nothing sends it again. Patchy Cloud leaves the field out. An instance with requests and feedback turned off reaches nobody on Patchy's team: once the token is checked, this route answers 404 with a sentence saying so, before reading anything of the request, and stores nothing.

Request body: [FileRequest](#filerequest)

Responses:

- `201` [RequestFiled](#requestfiled)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `413` { ok: false, error: string }
- `422` { ok: false, error: string, code: "contains_secret", secrets: { field: string, kind: string }[] } | { ok: false, error: string, code: "invalid_text", field: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `DELETE /api/requests/:id/link`

Clear the link of one of the token's person's own requests, and its reason. A request with no link answers the same. Not the person's own request answers 404 `not_found`. Spends no sends. An instance with requests and feedback turned off reaches nobody on Patchy's team: once the token is checked, this route answers 404 with a sentence saying so, before reading anything of the request, and stores nothing.

Responses:

- `200` [RequestUnlinked](#requestunlinked)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string, code: "not_found" } | { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `PUT /api/requests/:id/link`

Link one of the token's person's own requests to the same need: `to` is the id of another request of their company or of a general request, as a match or the list gave it, and `why` says why it is the same, at most 4,000 characters and checked for credentials as filing is. A link replaces the request's earlier link and reason. `link` is the target as a match shows it. An id that is not the person's own request, missing or another's alike, answers 404 `not_found`; a `to` of the request itself, another company's, feedback or none answers 422 `invalid_link`. Links don't chain: linking to a company request passes on no status. Spends no sends. The JSON body is limited to 64 KiB. An instance with requests and feedback turned off reaches nobody on Patchy's team: once the token is checked, this route answers 404 with a sentence saying so, before reading anything of the request, and stores nothing.

Request body: [LinkRequest](#linkrequest)

Responses:

- `200` [RequestLinked](#requestlinked)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string, code: "not_found" } | { ok: false, error: string }
- `413` { ok: false, error: string }
- `422` { ok: false, error: string, code: "invalid_link" } | { ok: false, error: string, code: "contains_secret", secrets: { field: string, kind: string }[] } | { ok: false, error: string, code: "invalid_text", field: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `POST /api/feedback`

Send Patchy feedback about something it did wrong, strangely or made hard, as the token's person: `text` is the note, 1–4,000 characters. `patch` and the `Patchy-Cli` header are recorded as filing a request records them. Answers 201 with its `id`. The credential check, bounds, `feedback.sends.perMinute` and the 64 KiB body limit are filing's. A self-hosted instance stores it, passes it on to Patchy's team and waits for the answer: the success adds `reachedPatchysTeam`, `"confirmed"` when Patchy's analytics answered that it stored the event, or `"unconfirmed"` when it is saved on the instance but not confirmed to have reached Patchy's team; nothing sends it again. Patchy Cloud leaves the field out. An instance with requests and feedback turned off reaches nobody on Patchy's team: once the token is checked, this route answers 404 with a sentence saying so, before reading anything of the request, and stores nothing.

Request body: [SendFeedback](#sendfeedback)

Responses:

- `201` [FeedbackSent](#feedbacksent)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `413` { ok: false, error: string }
- `422` { ok: false, error: string, code: "contains_secret", secrets: { field: string, kind: string }[] } | { ok: false, error: string, code: "invalid_text", field: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `GET /api/submissions`

List what the token's person sent, through every surface, newest first, 50 a page: `kind` keeps `request` or `feedback`, and `cursor` takes a page's `nextCursor`, null on the last page. A malformed cursor answers 400. Each item carries `id`, `kind`, `createdAt`, `surface` (`cli`, `mcp` or `dashboard`) and `agent`, null from the dashboard; a request adds its `title`, `status` and `link`, the target as a match shows it or null. Never a feedback note or any `why`. Responses are private, no-store. An instance with requests and feedback turned off reaches nobody on Patchy's team: once the token is checked, this route answers 404 with a sentence saying so, before reading anything of the request, and stores nothing.

Responses:

- `200` [Submissions](#submissions)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

### `DELETE /api/submissions/:id`

Withdraw one of the token's person's requests or feedback: it is deleted, and links other requests had to it are cleared with their reasons. Nothing else is deleted. The way out when something sensitive slipped through. Not the person's own answers 404 `not_found`. Spends no sends. A self-hosted instance also asks Patchy's team to drop it, and waits for the answer; the team's query hides it once Patchy's analytics has the withdrawal, though Patchy's analytics keeps what it was sent. The success adds `reachedPatchysTeam`, `"confirmed"` when Patchy's analytics answered that it stored the withdrawal, or `"unconfirmed"` when the submission is deleted on the instance but Patchy's team isn't confirmed to have been asked to drop it. Patchy Cloud leaves the field out. An instance with requests and feedback turned off reaches nobody on Patchy's team: once the token is checked, this route answers 404 with a sentence saying so, before reading anything of the request, and stores nothing.

Responses:

- `200` [Withdrawn](#withdrawn)
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string, code: "not_found" } | { ok: false, error: string }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }

## sdk

### `GET /api/release`

The current tooling release, manifest and wire versions, and the builder toolchain's tested versions and accepted ranges. `feedback` says whether the instance takes requests and feedback: false where they are turned off, and a CLI command that read it offers no `patchy feedback` when it fails. Unauthenticated. GET /sdk/patchy-<release>-<digest>.tgz serves the exact tarball without authentication with Cache-Control: public, max-age=31536000, immutable. The URL digest is lowercase SHA-256; integrity is the SHA-512 Subresource Integrity digest of those bytes. Every advertised URL remains retrievable after an upgrade or same-version rebuild. Discovery is no-store. Only GET tarball-shaped paths are reserved; sdk remains a valid company handle. Unknown or malformed archive names answer 404; storage failure or corrupt bytes answer 503, both no-store. GET /llms.txt (text/plain) and GET /install.mjs (text/javascript) answer without authentication, no-store, with the instance's public base URL in their commands. /llms.txt tells an outside agent how to install the CLI and log in; /install.mjs fetches this release, verifies the tarball's SHA-512 integrity before installing it under ~/.patchy/cli with the command at ~/.local/bin/patchy, then runs patchy setup.

Responses:

- `200` [Release](#release)

### `POST /api/sdk/generate`

Resolve declarations against current company metadata and return finished managed files, uses stamps and typed declaration metadata. Requires the exact current release. Refuses connection_not_connected, patch_not_openable and release_mismatch, and `uses` below tier 2 with tier_mismatch. Present skills are sticky except patchy-server below tier 2, patchy-members without uses.members and any skill this release does not ship; generation leaves those out, and the CLI removes their folders. Includes core and implied skills, typed clients, contexts and fixture stubs. Every generation includes the company's current look: `patchy/_generated/look.css`, `patchy/_generated/logo.svg` when the revision has one, and the patchy-look skill holding its brief; with no company look, the Patchy look without a logo. index.json's `look` records the revision, or null for the Patchy look, and its `lookRestore` the company's latest restore as the look read's `restored` carries it, null after a publish. The metadata response field contains Postgres snapshots, shared-table definitions with recursive source ref targets and their shared declarations, and shared-store definitions. Store fixtures use `fixtures/shared-<alias>/README.md`; existing fixture directories are never overwritten. Metadata is never written to a generated file. Never returns manifest.json, credentials or business rows or bytes. serverModules lists one-level server/*.ts filename stems discovered locally for tier 2, independent of manifest.handlers; tier 1 sends an empty list. Generation uses them only for type-only imports and never loads handler code. Unknown fields anywhere in the body answer 400. The JSON body cap is 1 MiB: a declared larger length answers 413, and streaming bodies are cut off at the cap.

Request body: { release: string, manifest: { manifestVersion: integer, release: string, name?: string, description?: string, tier: 1 | 2 | 3, tables: { [key: string]: { description: string, columns: { [key: string]: { kind: "text", optional?: boolean, default?: string } | { kind: "integer", optional?: boolean, default?: integer } | { kind: "number", optional?: boolean, default?: number } | { kind: "boolean", optional?: boolean, default?: boolean } | { kind: "timestamp", optional?: boolean, default?: "now" | string } | { kind: "json", optional?: boolean, default?: unknown } | { kind: "member", optional?: boolean, default?: unknown } | { kind: "ref", table: string, optional?: boolean, default?: string } }, indexes: { [key: string]: { columns: string[], unique?: boolean } }, shared?: boolean } }, files: { [key: string]: { description: string, shared?: boolean } }, uses: { [key: string]: { kind: "members" } | { kind: "postgres", handle: string, id?: string, revision?: integer } | { kind: "posthog", handle: string, id?: string, revision?: integer } | { kind: "pidgeon", handle: string, id?: string, revision?: integer } | { kind: "attio", handle: string, id?: string, revision?: integer } | { kind: "notion", handle: string, id?: string, revision?: integer } | { kind: "imap", handle: string, id?: string, revision?: integer } | { kind: "github", handle: string, id?: string, revision?: integer } | { kind: "models", handle: string, id?: string, revision?: integer } | { kind: "sharedTable", patchId: string, table: string, id?: string, revision?: integer } | { kind: "sharedStore", patchId: string, store: string, id?: string, revision?: integer } }, handlers?: { [key: string]: { kind: "query" | "mutation" | "action", description?: string, readOnly?: true, agentTool?: true, guest?: true, args: { [key: string]: [HandlerSchema](#handlerschema) }, result: [HandlerSchema](#handlerschema), errors?: string[] } }, sdkImports?: string[], shortcutSetting?: 1 }, serverModules: string[], patchId?: string, skills: string[] }

Responses:

- `200` { ok: true, files: { path: string, contents: string }[], metadata: { postgres: { [key: string]: { declaration: { kind: "postgres", handle: string, id: string, revision: integer }, snapshot: { version: 1, relations: { schema: string, name: string, kind: "table" | "view", columns: { name: string, type: { schema: string, name: string, sql: string, baseSchema: string, baseName: string, kind: "base" | "enum" | "array", modifiers?: integer[], element?: { baseSchema: string, baseName: string, kind: "base" | "enum" } }, nullable: boolean }[], primaryKey: { name: string, columns: string[] } | null, foreignKeys: { name: string, columns: string[], target: { schema: string, relation: string, columns: string[] } }[] }[], enums: { schema: string, name: string, labels: string[] }[], exclusions: { schema: string, relation: string, column?: string, reason: "access_denied" | "relation_limit" | "column_limit" | "unsupported_type" | "reserved_name" | "key_limit" | "enum_limit" }[] } } }, posthog: { [key: string]: { declaration: { kind: "posthog", handle: string, id: string, revision: integer }, snapshot: { version: 1, events: { name: string, description?: string }[], eventProperties: { name: string, type: string | null, description?: string }[], personProperties: { name: string, type: string | null, description?: string }[] } } }, pidgeon?: { [key: string]: { declaration: { kind: "pidgeon", handle: string, id: string, revision: integer }, snapshot: { version: 2, address: { email: string, displayName: string | null }, access: "read" | "send", test: boolean, labels: { id: string, name: string, colour: string }[] } } }, attio?: { [key: string]: { declaration: { kind: "attio", handle: string, id: string, revision: integer }, snapshot: { version: 1, workspace: { id: string, name: string, slug: string }, scopes: string[], objects: { id: string, slug: string, name: string, attributes: { id: string, slug: string, title: string, type: "text" | "number" | "rating" | "checkbox" | "currency" | "date" | "timestamp" | "select" | "status" | "email-address" | "domain" | "phone-number" | "personal-name" | "location" | "record-reference" | "actor-reference" | "interaction", multiselect: boolean, targets?: { id: string, slug: string }[], options?: string[], optionsSkipped?: true }[] }[], lists: { id: string, slug: string, name: string, parents: { id: string, slug: string }[], attributes: { id: string, slug: string, title: string, type: "text" | "number" | "rating" | "checkbox" | "currency" | "date" | "timestamp" | "select" | "status" | "email-address" | "domain" | "phone-number" | "personal-name" | "location" | "record-reference" | "actor-reference" | "interaction", multiselect: boolean, targets?: { id: string, slug: string }[], options?: string[], optionsSkipped?: true }[] }[], excluded: { kind: "object" | "list" | "attribute", in?: { kind: "object" | "list", slug: string }, name: string, reason: "archived" | "no_slug" | "unsupported_type" | "no_parent" }[] } } }, notion?: { [key: string]: { declaration: { kind: "notion", handle: string, id: string, revision: integer }, snapshot: { workspace: { id: string, name: string }, botId: string, access: "read" | "write", dataSources: { id: string, key: string, title: string, url: string, databaseTitle: string, properties: { id: string, name: string, type: string, options?: { id: string, name: string }[], groups?: { id: string, name: string, optionIds: string[] }[], relationTarget?: string }[] }[], exclusions: { source: string, name: string, reason: "unsupported_type" | "unshared_relation" }[] } } }, imap?: { [key: string]: { declaration: { kind: "imap", handle: string, id: string, revision: integer }, snapshot: { version: 1, host: string, port: 993 | 143, security: "tls" | "starttls", username: string, capabilities: string[], folders: { path: string, delimiter: string | null, specialUse: ("\\All" | "\\Archive" | "\\Drafts" | "\\Flagged" | "\\Junk" | "\\Sent" | "\\Trash")[], selectable: boolean }[], truncated: boolean } } }, github?: { [key: string]: { declaration: { kind: "github", handle: string, id: string, revision: integer }, snapshot: { version: 1, account: { id: integer, login: string, type: "User" | "Organization" }, repositories: { id: integer, name: string, defaultBranch: string, private: boolean, archived: boolean, disabled: boolean, left?: true }[] } } }, models?: { [key: string]: { declaration: { kind: "models", handle: string, id: string, revision: integer }, snapshot: { version: 1, kind: "decision" | "text" } } }, shared: { [key: string]: { declaration: { kind: "sharedTable", patchId: string, table: string, id: string, revision: integer }, tables: { [key: string]: { description: string, columns: { [key: string]: { kind: "text", optional?: boolean, default?: string } | { kind: "integer", optional?: boolean, default?: integer } | { kind: "number", optional?: boolean, default?: number } | { kind: "boolean", optional?: boolean, default?: boolean } | { kind: "timestamp", optional?: boolean, default?: "now" | string } | { kind: "json", optional?: boolean, default?: unknown } | { kind: "member", optional?: boolean, default?: unknown } | { kind: "ref", table: string, optional?: boolean, default?: string } }, indexes: { [key: string]: { columns: string[], unique?: boolean } }, shared?: boolean } }, uses: { [key: string]: { kind: "sharedTable", patchId: string, table: string, id: string, revision: integer } }, companyWide?: boolean } | { declaration: { kind: "sharedStore", patchId: string, store: string, id: string, revision: integer }, definition: { description: string, shared?: boolean }, companyWide?: boolean } } }, uses: { alias: string, id: string, revision: integer }[] }
- `400` { ok: false, error: string }
- `401` { ok: false, error: "Missing or invalid API token." }
- `404` { ok: false, error: string }
- `413` { ok: false, error: string }
- `422` { ok: false, error: string, code: "release_mismatch" | "invalid_manifest" | "tier_mismatch" | "has_primitives" | "patch_not_openable" | "connection_not_connected" | "stale_generated" }
- `429` { ok: false, error: string, code: "rate_limited", retryAfterSeconds: integer }
- `503` { ok: false, error: string, code: "busy" | "source_unavailable" }

## runtime

### `POST /api/runtime/call`

Browser-only: no bearer middleware, and machine tokens are refused. Every request requires `X-Patchy-Wire` (the decimal wire version) and `X-Patchy-Principal` (JSON `null` or `{"userId":"..."}`). Admission resolves the loaded patch/version before validating an operation. A public version answers `me` with null, and every other operation, including unknown ones, returns `not_available_on_public`. Public HTML contains no viewer identity. Company versions require a browser session (`session_expired`), a viewer who can open the patch (`access_denied`), and a principal matching that session's user (`principal_changed`); company `me` may bootstrap with null. Every document refuses direct `shared.*`, `members.*` and integration operations with `server_required`, at every tier, including retained versions that declared them: only tier 2 handlers reach them. Tier 2 documents admit handle redemption (`files.redeem`) but also refuse direct name-based tables and files, even after rollback to a lower served tier. A loaded lower-tier document cannot redeem handles and gets only `me` while tier 2 is served. Wire compatibility is checked before dispatch (`shell_outdated`). Per-viewer per-patch calls are limited to 300 per minute by the release contract; `rate_limited` is 429 with `Retry-After` seconds. Company admission also uses a per-host-replica token bucket, 100 calls/second with burst 200 by default, overridable per company. It counts company-scoped operations even without a database connection; public `me` calls spend only their per-caller allowance. Company admission refuses with `limit_exceeded` (429), `company.admission.rate`, scope `company`, the enforced rate and `retryAfter`. Callbacks and subscription re-runs do not consume another company admission. Company connections default to four slots with at most 32 waiters and a one-second wait inside the caller's deadline; queue overflow or expiry is `busy` (503) with its limit metadata and `retryAfter`. Registered limit refusals add `scope`, `limitId` and `value` (the enforced bound). `retryAfter` is in seconds and is included only when retrying is safe, never for timeouts or unknown outcomes. Runtime rate refusals identify the viewer's call rate, company admission rate, or host tracked-key capacity. Registry-backed request, row, batch, result and file size refusals, mutation and integration deadlines, and broker frame limits carry these fields. Wire request size bounds include any envelope allowance. Other bounds, such as row counts and database statement timeouts, may omit them. Contract bounds are fixed per release, as listed in `docs/limits.md`. Responses, including failures, are `Cache-Control: no-store`. The JSON envelope is `{ patchId, versionId, principal, wire, op, args }`; its principal and wire must match the required headers. Mutating and integration operations require the exact shell `Origin` (scheme, host and port); a cross-site or missing Origin is refused before execution. `me` with `args: {}` returns `{ ok: true, value: { user: { id, name, email }, company: { id, handle, name }, admin } }` on company versions, or `{ ok: true, value: null }` on public versions; `admin` is a UI hint, not additional authority. The seven `tables.*` operations resolve tables and validate rows against the loaded version's manifest, not the newest version. `get` returns a row or null; `getMany` preserves input order and nulls; `insert`, `insertMany` and `update` return their rows; `delete` returns null, including for a missing row. `update` of a missing row is `row_not_found`. Defaults apply to omitted insert fields, optional fields accept null, and explicit null for a defaulted field is `invalid_row`. `list { table, index?, eq?, range?, order?, limit?, cursor? }` returns `{ rows, cursor }`. The default index is `(createdAt, id)`; `eq` constrains leading index columns, one `range { column, gt?, gte?, lt?, lte? }` constrains the next column, and `order` is `asc` or `desc` with an id tie-breaker. Keyset cursors are bound to table, index, filters and order. The page defaults to 100 rows and is capped at 1,000; `getMany` and `insertMany` are capped at 1,000 items and 8 MiB, individual rows at 1 MiB. List and getMany results are capped at 8 MiB, checking database JSON transport before decoding and final wire bytes afterward. Transport whitespace can make its check stricter. Native PostgreSQL B-tree key-size failures are `too_large`; publishing a non-unique index adds no separate size CHECK constraint or 2,000-byte runtime write limit. The `shared.*`, `members.*` and integration operations below are tier 2 handlers' callbacks; this endpoint refuses a browser's call to them with `server_required`. `shared.get { alias, id }`, `shared.getMany { alias, ids }` and `shared.list { alias, ... }` reuse those read contracts and source indexes, without writes. The alias resolves through the loaded consumer manifest to a stable source patch id and table. Every call checks source liveness, the viewer's same-company access and the inventory's shared flag; losing any of them fails the entire call with `access_denied`, including an empty getMany. While authorized, dangling ids remain null in input order. Source definitions come from cumulative inventory, so omission from the source's active manifest does not remove access. Deletion and recreation under the same patch name never rebind a declaration. `members.list { cursor? }` and `members.search { text, cursor? }` return active company candidates as `{ rows, cursor }`, in pages of 50. Search matches a literal, case-insensitive prefix of the full name or email, not a surname or substring. Order is lowercased name, lowercased email, then id; cursors bind to company and search. `members.get { id }` resolves any company user, including deactivated users, and anyone holding one of the company's guest grants, with `guest: true`; `members.getMany { ids }` preserves input order and duplicates with null for unknown or other-company ids. More than 1,000 ids is `limit_exceeded` with `members.getMany`. Each member is `{ id, name, email, admin, active, guest? }`. A guest is never admin, and carries their email only in a patch currently shared with them, where they are active while their account is; elsewhere `active` is false and `email` empty. These reads require the fixed `members` declaration and active same-company viewer authority. Tier 2 handlers may read the directory in all three kinds; only queries track the company directory revision. Directory reads use the platform database, outside the query's company-database snapshot. A `member` column stores a user id and rejects a non-candidate with `invalid_row` on insertion or changed assignment. Member columns may be optional but cannot have defaults. An unchanged inactive id passes. Eligibility is checked when the write arrives, not when its transaction commits. `postgres.list`, `postgres.get`, `postgres.getMany` and `postgres.query` select a declared alias with `connection`; relation operations use `relation: { schema, name }`. The alias resolves through the loaded manifest to its stable connection id and pinned snapshot revision, with credentials and connected state checked live. Each operation returns `value: { ok: true, rows }`; list additionally returns `cursor`. No rowCount or truncated flag is returned. `get { key }` returns one row or null in rows; `getMany { keys }` preserves input order and missing-row nulls. Both require a usable source primary key. `list { eq?, range?, orderBy?, select?, limit?, cursor? }` quotes all identifiers and projects supported columns explicitly. `orderBy` is `{ column, direction: "asc" | "desc" }`, with primary-key tie breakers. Keyset cursors bind to connection, relation, snapshot, filters and order; unkeyed relations use offsets bounded to 10,000 (`offset_exhausted`). Default page 100, maximum 1,000. `query { sql, params, shape }` accepts scalar/null parameters and arrays of scalars. Shape columns are `{ kind: "text" | "integer" | "number" | "boolean" | "timestamp" | "json", optional? }`; defaults and refs are refused. Missing or duplicate columns and nulls in required columns fail `shape_mismatch`; extras are dropped. Integers must be safe; int8/numeric are strings, never silently rounded. Queries execute as one extended-protocol statement in a read-only transaction with a 10-second statement timeout and a 15-second deadline including queue wait. Every result is bounded during collection to 1,000 rows and 8 MiB; overflow fails the whole call. Pools allow four backends per connection, 64 per process and 60 seconds idle. Postgres failures include `relation_unknown`, `invalid_query`, `shape_mismatch`, `invalid_cursor`, `offset_exhausted` and integration boundary codes. `invalid_query` details retain the source message, SQLSTATE and position. Integration attempts are logged before execution, including denials and failures with trusted attribution; only query logs SQL text (up to 8 KiB), never parameters. `pidgeon.read { connection, operation, input }` and `pidgeon.write { connection, operation, input }` run the operations Patchy writes for one declared Pidgeon inbox, which Patchy fills in: reads `threads.list`, `threads.get`, `messages.get`, `messages.search` and `labels.list`; writes `messages.reply`, `messages.send`, `threads.update`, `threads.label` and `threads.unlabel`, which a `read` connection refuses (`access_denied`). The stored key reaches the whole Pidgeon account, so Patchy keeps every call to the connection's inbox: lists and search name it and refuse an answer carrying another inbox's row, a thread or message is shown only when it says it's the inbox's, triage reads the thread first and checks a label against the inbox's own, and a held message read or answered by id, which can't be shown to be the inbox's, answers `not_found` as an unknown id does. Each result encodes through its operation's schema, so no other field leaves the host. A send's `idempotencyKey` names one email: Patchy writes it as a Pidgeon draft in the inbox, records it under a hash of the connection, the patch and the key, and sends each draft at most once. The same key again answers what became of it (`replayed: true`); `idempotency_conflict` sends nothing more, with `details.reason` `in_progress` (another call holds it, with `retryAfter`), `mismatch` (the key went with a different email) or `unconfirmed` (Pidgeon hasn't said whether it left; the same key asks again). A send answers `status` `sent` or `held`, kept for a member of the Pidgeon account to approve. Text read in another conversation fails `access_denied` with `details.reason` `exfiltration_blocked`; the daily email budget and Pidgeon's own limits fail `source_rate_limited` with `details.limit` `budget`, `requests` or `plan`, Pidgeon's own carrying its explanation in `details.message`; mail Pidgeon couldn't take fails `source_unavailable` with `details.reason` `send_failed`, `unavailable` or `storage_full`, sending nothing. Arguments are bounded by `runtime.pidgeon.bytes`. Recent calls name each call's ids, a send's subject and recipients and a reply's CC, never a body or search text. `attio.listRecords { connection, object, eq?, contains?, range?, orderBy?, limit?, cursor? }`, `attio.getRecord { connection, object, id }`, `attio.getManyRecords { connection, object, ids }`, `attio.listEntries { connection, list, eq?, contains?, range?, orderBy?, parent?, limit?, cursor? }`, `attio.getEntry { connection, list, id }` and `attio.listMembers { connection }` read one declared Attio workspace by the snapshot its declaration's revision names, and never write. Patchy builds every request from these arguments; an attribute the snapshot lacks, an operator its type doesn't take, more than 100 values or a date-only timestamp is refused `invalid_request` before Attio sees anything. Each call reads the object's or list's current attributes beside its query and fails `shape_mismatch` naming any snapshot attribute that changed; `null` filters are checked on every row returned. Lists answer `{ ok, rows, cursor }` with `limit` 1–500 (100 by default) and a cursor bound to the call (`invalid_cursor`); gets answer `{ ok, rows }`, no row for a missing record or entry, and `getManyRecords` one row per id asked, in order, `null` for a missing one. Attio's refusals carry Patchy's own details (`invalid_request`, `invalid_query`, `shape_mismatch`, `not_found`), never Attio's words or a supplied value. Arguments are bounded by `runtime.attio.bytes`, raw answers by `attio.call.bytes`, results by `runtime.result.bytes`. Recent calls name the object or list and the row count, never a filter, an id or a value. `imap.listFolders { connection }`, `imap.folderStatus { connection, folder }`, `imap.scanMessages { connection, folder, since?, after?, cursor? }`, `imap.listMessages { connection, folder, cursor? }`, `imap.searchMessages { connection, folder, from?, to?, subject?, text?, since?, before?, unseen?, cursor? }` and `imap.getMessages { connection, refs }` read one declared mailbox and never change it: Patchy builds every command, opens folders with EXAMINE and fetches with BODY.PEEK. Folders answer `{ ok, folders, truncated }`; a folder's status `{ ok, messages, unseen, uidValidity, uidNext }`. Pages answer `{ ok, messages, cursor, done }` of at most `imap.page.messages` summaries, a scan also its `checkpoint`; a scan runs oldest first from `since` or past `after` (a checkpoint) under a bound fixed by its first page, lists and searches newest first, each in UID windows within `imap.scan.windows` and `imap.scan.milliseconds`, so a page can be empty and not `done`. A cursor binds its call (`invalid_cursor`). `getMessages` takes 1 to `imap.getMessages.refs` refs `{ connection, folder, uidValidity, uid }` and answers one per ref in order: a message with its text, parts and encryption, or `{ error: "not_found" | "malformed" | "too_large" }`, a message whose answer passes `runtime.row.bytes` being `too_large`; past `runtime.result.bytes` in all it refuses `too_large`. A ref, cursor or checkpoint made under another UIDVALIDITY fails `mailbox_reset` with `details.folder`; a ref of another connection `invalid_request`; a folder that can't be opened `not_found` with `details.folder`. A login the mail server refuses pauses the connection, and it and every later call fail `auth_failed` without contacting the server until an admin's Test or Replace password succeeds. Calls wait for `imap.calls.concurrent` per mailbox, `imap.server.concurrent` per mail server and `imap.host.concurrent` per process (`busy`); raw answers are bounded by `imap.call.bytes`, arguments by `runtime.imap.bytes`. Recent calls name the operation and a count, never a subject, a body, an address or a search value. `github.listRepos { connection }`, `github.getRepo { connection, repo }`, `github.listWorkflows { connection, repo }`, `github.listRuns { connection, repo, branch?, sha?, workflow?, event?, status?, created?, limit?, cursor? }`, `github.getRun { connection, repo, runId }`, `github.listJobs { connection, repo, runId }`, `github.getJobLog { connection, repo, jobId }`, `github.listChecks { connection, repo, ref }`, `github.listPulls { connection, repo, state?, base?, head?, orderBy?, limit?, cursor? }`, `github.getPull { connection, repo, number }`, `github.listPullFiles { connection, repo, number, limit?, cursor? }` and `github.listPullReviews { connection, repo, number }` read one declared GitHub connection and never write. `repo` is a repository's name, looked up in the connection's current set and refused `not_found` (`details.resource` `repository`) before GitHub is asked when it isn't there or has left; Patchy addresses it by numeric id, builds every request, and refuses `source_unavailable` an answer carrying another repository's id. A run, job, commit, workflow or pull request GitHub doesn't find under it is `not_found` with its `details.resource`. Every list answers `complete`: a run listing reaches GitHub's first 1,000 runs, a pull request's files its first 3,000, and a list without a cursor `github.list.items`; `limit` is 1–100 (30 by default) and a cursor is bound to the connection, the repository and the arguments (`invalid_cursor`). `getPull` adds `reviews { approved, changesRequested, complete }`, Patchy's count of each reviewer's latest approval or request for changes that isn't dismissed. `getJobLog` answers `{ ok, text, truncated, size }`, the log's last `github.log.bytes`: Patchy reads GitHub's redirect to its log store itself, only to an https `productionresultssa<N>.blob.core.windows.net` on the default port, asks the store for the length and then the closed range of the end, pinned to its ETag, sending no token, cookie or trace context and following no redirect, and refuses `source_unavailable` any other answer. Calls share `github.calls.concurrent` per installation and `github.host.concurrent` per process (`busy`); GitHub's limit answers refuse every host's calls on the installation `source_rate_limited` until its time passes. Raw answers are bounded by `github.response.bytes`, arguments by `runtime.github.bytes`. Recent calls name the repository and a count, never a filter, an id, code or a log. `server.call { handler, args, mutationKey? }` names a one-level `module.export`. Its declared business refusal is HTTP 200 `{ ok: false, source: "handler", code, details? }`; successful handler data stays inside `{ ok: true, value }`, even when the value resembles a refusal. Runtime validates the loaded version's handler descriptors and dispatches through its Executor. Admission requires a live session, an eligible loaded version and company scope; public documents cannot call handlers. Tier 2 documents cannot make name-based direct primitive or connection calls, even after rollback to tier 1 (`server_required`). While tier 2 is served, an older tier 1 document may call only `me`. Action concurrency defaults to eight per company and two per viewer per patch (`busy`). After company task admission, a top-level call has 10 s to read the bundle and get a ready version process. Expiry returns `busy` (503, `tier2.prepare.deadline`, retry after 1 s) before any handler attempt. The host then allows 3 s for queries, 5 s for mutations and 60 s for actions, plus at most 5 s for cleanup, independently of the HTTP caller. Retries, backoff and a single rebind share that execution deadline. Nested calls reuse the process and take the earlier of their own and their parent's deadlines. Unresolved effects remain `unknown_outcome`, never `handler_timeout`; a late guest reply cannot restore authority. Mutations commit owned-table writes, their key and a validated result of at most 64 KiB in one SERIALIZABLE transaction. A `40001` retries the whole handler up to three attempts in the original deadline; exhaustion is `write_conflict`, never `busy`. Mutation calls require a fresh `<ms>-<128 random bits, base64url>` key using the stream's server clock. A repeat returns the committed result; expired keys over 24 hours old, keys over five minutes ahead, and changed bindings or arguments are refused. The client's mutation `unknown_outcome.retry()` re-sends that key and captured arguments; actions are never replayed. Successful mutation replies include `revisions`, the resource revision vector committed with their writes. `handler_failed` carries a host correlation id; exception messages and stacks remain in the invocation log. The isolated local executor exercises this host path. Request bodies allow 1 MiB plus envelope for insert/update and 8 MiB plus envelope for insertMany; server.call handler arguments allow 1 MiB (`tier2.args.bytes`) with a 64 KiB allowance for the enclosing request. Postgres calls allow 256 KiB including parameters, and other calls 64 KiB. Overflow is `too_large` (413). Undeclared tables answer `table_not_declared`; invalid fields/defaults answer `invalid_row`, uniqueness conflicts `unique_violation`, and invalid pagination `invalid_cursor`. Unknown operations answer `invalid_request`. Patchy refusals use a non-200 status and `{ ok: false, source: "patchy", error, code, details?, correlationId?, scope?, limitId?, value?, retryAfter? }`; every table mutation is logged before execution and logged failures carry their runtime-log correlation id. Table and file mutations have a 30-second deadline (`runtime.mutation.deadline`), the same one their log records; past it the call fails `timeout` (504). Table and file reads are not logged. `files.list { store, prefix?, limit?, cursor? }` returns `{ files: [{ name, size, contentType, updatedAt }], cursor }`, ordered by name with a literal prefix and a keyset cursor bound to patch, store and prefix. Pages default to 100, capped at 1,000 (`PATCHY_FILE_DEFAULT_PAGE`, `PATCHY_FILE_MAX_PAGE`), with an 8 MiB result cap (`runtime.result.bytes`), including the cursor. Tier 2 callback list/stat metadata additionally includes a host-minted `handle`: 57 characters, deterministic for viewer, company, consuming patch, loaded version, source store and exact immutable object, with no filename or clock. Handles count against page and result bounds. Nested `ctx.run` results retain the parent's binding. A handle preserves the handler's selection until replacement or deletion; narrowing a row does not revoke an already returned handle. `shared.files.list { alias, prefix?, limit?, cursor? }` uses the same page contract. `shared.files.stat { alias, name }` returns metadata or null. Both recheck source access and sharing live. Tier 2 queries and actions may list and stat; only actions may get bytes. `files.delete { store, name }` removes only the index row and returns null idempotently. File mutations log store/name as their resource. `files.put`, `files.get`, `shared.files.get` and `files.redeem` require raw bytes routes; they are refused on this JSON route, never serialized as JSON/base64. `files.discard { upload }` releases a staged upload and returns null without an operation log. It requires a loaded tier 2 document, the exact shell Origin, and the stage's company, viewer, patch and version binding. Missing, expired or consumed stages return `not_found`. Public JSON files.put remains refused, including the upload-adoption form reserved for private action callbacks.

Request body: [RuntimeCall](#runtimecall)

Responses:

- `200` [ServerCallReply](#servercallreply)
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

### `PUT /api/runtime/staged-files/:patchId/:versionId`

Browser-only: no bearer middleware, and machine tokens are refused. Every request requires `X-Patchy-Wire` (the decimal wire version) and `X-Patchy-Principal` (JSON `null` or `{"userId":"..."}`). Admission resolves the loaded patch/version before validating an operation. A public version answers `me` with null, and every other operation, including unknown ones, returns `not_available_on_public`. Public HTML contains no viewer identity. Company versions require a browser session (`session_expired`), a viewer who can open the patch (`access_denied`), and a principal matching that session's user (`principal_changed`); company `me` may bootstrap with null. Every document refuses direct `shared.*`, `members.*` and integration operations with `server_required`, at every tier, including retained versions that declared them: only tier 2 handlers reach them. Tier 2 documents admit handle redemption (`files.redeem`) but also refuse direct name-based tables and files, even after rollback to a lower served tier. A loaded lower-tier document cannot redeem handles and gets only `me` while tier 2 is served. Wire compatibility is checked before dispatch (`shell_outdated`). Per-viewer per-patch calls are limited to 300 per minute by the release contract; `rate_limited` is 429 with `Retry-After` seconds. Company admission also uses a per-host-replica token bucket, 100 calls/second with burst 200 by default, overridable per company. It counts company-scoped operations even without a database connection; public `me` calls spend only their per-caller allowance. Company admission refuses with `limit_exceeded` (429), `company.admission.rate`, scope `company`, the enforced rate and `retryAfter`. Callbacks and subscription re-runs do not consume another company admission. Company connections default to four slots with at most 32 waiters and a one-second wait inside the caller's deadline; queue overflow or expiry is `busy` (503) with its limit metadata and `retryAfter`. Registered limit refusals add `scope`, `limitId` and `value` (the enforced bound). `retryAfter` is in seconds and is included only when retrying is safe, never for timeouts or unknown outcomes. Runtime rate refusals identify the viewer's call rate, company admission rate, or host tracked-key capacity. Registry-backed request, row, batch, result and file size refusals, mutation and integration deadlines, and broker frame limits carry these fields. Wire request size bounds include any envelope allowance. Other bounds, such as row counts and database statement timeouts, may omit them. Contract bounds are fixed per release, as listed in `docs/limits.md`. Responses, including failures, are `Cache-Control: no-store`. Stages raw bytes for a tier 2 action. Requires the exact shell Origin and normal principal and wire headers. Returns `{ ok: true, value: { token, size, contentType } }` with no-store. The opaque token binds company, viewer, consuming patch and loaded version. Staging and discard are unlogged transport; neither operation is available to handler callbacks. An action adopts with `files.put { store, name, upload }` through its private callback; that mutation is logged as files.put and keeps the staged content type. Before the action handler runs, the host resolves all t.upload metadata from its stage records. Adoption and a subsequent mutation are not atomic. An upload is single-use and expires after one hour. Limits are 20 MiB per stage, 16 outstanding stages and 100 MiB per viewer per patch, and 1 GiB outstanding per company.

Request body: raw bytes (`application/octet-stream`)

Responses:

- `200` [RuntimeSuccess](#runtimesuccess)
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

### `GET /api/runtime/files/:patchId/:versionId/:store/*`

Browser-only: no bearer middleware, and machine tokens are refused. Every request requires `X-Patchy-Wire` (the decimal wire version) and `X-Patchy-Principal` (JSON `null` or `{"userId":"..."}`). Admission resolves the loaded patch/version before validating an operation. A public version answers `me` with null, and every other operation, including unknown ones, returns `not_available_on_public`. Public HTML contains no viewer identity. Company versions require a browser session (`session_expired`), a viewer who can open the patch (`access_denied`), and a principal matching that session's user (`principal_changed`); company `me` may bootstrap with null. Every document refuses direct `shared.*`, `members.*` and integration operations with `server_required`, at every tier, including retained versions that declared them: only tier 2 handlers reach them. Tier 2 documents admit handle redemption (`files.redeem`) but also refuse direct name-based tables and files, even after rollback to a lower served tier. A loaded lower-tier document cannot redeem handles and gets only `me` while tier 2 is served. Wire compatibility is checked before dispatch (`shell_outdated`). Per-viewer per-patch calls are limited to 300 per minute by the release contract; `rate_limited` is 429 with `Retry-After` seconds. Company admission also uses a per-host-replica token bucket, 100 calls/second with burst 200 by default, overridable per company. It counts company-scoped operations even without a database connection; public `me` calls spend only their per-caller allowance. Company admission refuses with `limit_exceeded` (429), `company.admission.rate`, scope `company`, the enforced rate and `retryAfter`. Callbacks and subscription re-runs do not consume another company admission. Company connections default to four slots with at most 32 waiters and a one-second wait inside the caller's deadline; queue overflow or expiry is `busy` (503) with its limit metadata and `retryAfter`. Registered limit refusals add `scope`, `limitId` and `value` (the enforced bound). `retryAfter` is in seconds and is included only when retrying is safe, never for timeouts or unknown outcomes. Runtime rate refusals identify the viewer's call rate, company admission rate, or host tracked-key capacity. Registry-backed request, row, batch, result and file size refusals, mutation and integration deadlines, and broker frame limits carry these fields. Wire request size bounds include any envelope allowance. Other bounds, such as row counts and database statement timeouts, may omit them. Contract bounds are fixed per release, as listed in `docs/limits.md`. Responses, including failures, are `Cache-Control: no-store`. GET additionally requires `Sec-Fetch-Site: same-origin`, or, on a self-hosted instance at a plain-HTTP address away from loopback, where browsers send no Fetch Metadata, no `Sec-Fetch-Site` and an `X-Patchy-Principal`. Principal and wire travel only in their required headers; GET has no request body. The trailing `*` is the file name, not an object URL. Encode the full name with `encodeURIComponent(name)` so slashes travel as `%2F`; the router decodes exactly once. The wildcard also accepts slash-separated segments and avoids the router's 100-character named-parameter limit. Names are 1–512 UTF-8 bytes, with no empty, `.` or `..` segments; `store` is a camelCase manifest-defined file store. Patch ids are twelve lowercase letters or digits; version ids are `ver_` followed by 24 lowercase letters or digits. The loaded manifest, never a client-supplied name, is the authority. Raw byte bodies are not JSON or base64; the byte limit is 20 MiB (`runtime.file.bytes`), enforced against actual streamed bytes. Invalid names, undeclared stores and missing files answer `invalid_request`. Each PUT writes a fresh immutable object and changes the index only after the byte write succeeds. Files belong to the patch and store, never a version; rollback and version cleanup preserve them. The byte response carries the stored `Content-Type` and `no-store`, never a redirect to uploaded content. HTML and SVG remain bytes, never a navigable page.

Responses:

- `200` raw bytes (`application/octet-stream`)
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

### `PUT /api/runtime/files/:patchId/:versionId/:store/*`

Browser-only: no bearer middleware, and machine tokens are refused. Every request requires `X-Patchy-Wire` (the decimal wire version) and `X-Patchy-Principal` (JSON `null` or `{"userId":"..."}`). Admission resolves the loaded patch/version before validating an operation. A public version answers `me` with null, and every other operation, including unknown ones, returns `not_available_on_public`. Public HTML contains no viewer identity. Company versions require a browser session (`session_expired`), a viewer who can open the patch (`access_denied`), and a principal matching that session's user (`principal_changed`); company `me` may bootstrap with null. Every document refuses direct `shared.*`, `members.*` and integration operations with `server_required`, at every tier, including retained versions that declared them: only tier 2 handlers reach them. Tier 2 documents admit handle redemption (`files.redeem`) but also refuse direct name-based tables and files, even after rollback to a lower served tier. A loaded lower-tier document cannot redeem handles and gets only `me` while tier 2 is served. Wire compatibility is checked before dispatch (`shell_outdated`). Per-viewer per-patch calls are limited to 300 per minute by the release contract; `rate_limited` is 429 with `Retry-After` seconds. Company admission also uses a per-host-replica token bucket, 100 calls/second with burst 200 by default, overridable per company. It counts company-scoped operations even without a database connection; public `me` calls spend only their per-caller allowance. Company admission refuses with `limit_exceeded` (429), `company.admission.rate`, scope `company`, the enforced rate and `retryAfter`. Callbacks and subscription re-runs do not consume another company admission. Company connections default to four slots with at most 32 waiters and a one-second wait inside the caller's deadline; queue overflow or expiry is `busy` (503) with its limit metadata and `retryAfter`. Registered limit refusals add `scope`, `limitId` and `value` (the enforced bound). `retryAfter` is in seconds and is included only when retrying is safe, never for timeouts or unknown outcomes. Runtime rate refusals identify the viewer's call rate, company admission rate, or host tracked-key capacity. Registry-backed request, row, batch, result and file size refusals, mutation and integration deadlines, and broker frame limits carry these fields. Wire request size bounds include any envelope allowance. Other bounds, such as row counts and database statement timeouts, may omit them. Contract bounds are fixed per release, as listed in `docs/limits.md`. Responses, including failures, are `Cache-Control: no-store`. PUT additionally requires the exact shell `Origin` (scheme, host and port). The uploaded media type travels as `Content-Type`. Principal and wire travel only in their required headers; the body contains only raw file bytes. The trailing `*` is the file name, not an object URL. Encode the full name with `encodeURIComponent(name)` so slashes travel as `%2F`; the router decodes exactly once. The wildcard also accepts slash-separated segments and avoids the router's 100-character named-parameter limit. Names are 1–512 UTF-8 bytes, with no empty, `.` or `..` segments; `store` is a camelCase manifest-defined file store. Patch ids are twelve lowercase letters or digits; version ids are `ver_` followed by 24 lowercase letters or digits. The loaded manifest, never a client-supplied name, is the authority. Raw byte bodies are not JSON or base64; the byte limit is 20 MiB (`runtime.file.bytes`), enforced against actual streamed bytes. Invalid names, undeclared stores and missing files answer `invalid_request`. Each PUT writes a fresh immutable object and changes the index only after the byte write succeeds. Files belong to the patch and store, never a version; rollback and version cleanup preserve them. An admitted PUT is logged before reading its body and answers `{ ok: true, value: null }` with `no-store`. The 30-second mutation deadline includes reading the body; past it the PUT fails `timeout` (504). A failed or oversized upload preserves the previous file.

Request body: raw bytes (`application/octet-stream`)

Responses:

- `200` [RuntimeSuccess](#runtimesuccess)
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

### `GET /api/runtime/shared-files/:patchId/:versionId/:alias/*`

Browser-only: no bearer middleware, and machine tokens are refused. Every request requires `X-Patchy-Wire` (the decimal wire version) and `X-Patchy-Principal` (JSON `null` or `{"userId":"..."}`). Admission resolves the loaded patch/version before validating an operation. A public version answers `me` with null, and every other operation, including unknown ones, returns `not_available_on_public`. Public HTML contains no viewer identity. Company versions require a browser session (`session_expired`), a viewer who can open the patch (`access_denied`), and a principal matching that session's user (`principal_changed`); company `me` may bootstrap with null. Every document refuses direct `shared.*`, `members.*` and integration operations with `server_required`, at every tier, including retained versions that declared them: only tier 2 handlers reach them. Tier 2 documents admit handle redemption (`files.redeem`) but also refuse direct name-based tables and files, even after rollback to a lower served tier. A loaded lower-tier document cannot redeem handles and gets only `me` while tier 2 is served. Wire compatibility is checked before dispatch (`shell_outdated`). Per-viewer per-patch calls are limited to 300 per minute by the release contract; `rate_limited` is 429 with `Retry-After` seconds. Company admission also uses a per-host-replica token bucket, 100 calls/second with burst 200 by default, overridable per company. It counts company-scoped operations even without a database connection; public `me` calls spend only their per-caller allowance. Company admission refuses with `limit_exceeded` (429), `company.admission.rate`, scope `company`, the enforced rate and `retryAfter`. Callbacks and subscription re-runs do not consume another company admission. Company connections default to four slots with at most 32 waiters and a one-second wait inside the caller's deadline; queue overflow or expiry is `busy` (503) with its limit metadata and `retryAfter`. Registered limit refusals add `scope`, `limitId` and `value` (the enforced bound). `retryAfter` is in seconds and is included only when retrying is safe, never for timeouts or unknown outcomes. Runtime rate refusals identify the viewer's call rate, company admission rate, or host tracked-key capacity. Registry-backed request, row, batch, result and file size refusals, mutation and integration deadlines, and broker frame limits carry these fields. Wire request size bounds include any envelope allowance. Other bounds, such as row counts and database statement timeouts, may omit them. Contract bounds are fixed per release, as listed in `docs/limits.md`. Responses, including failures, are `Cache-Control: no-store`. Read-only shared-store bytes. The alias resolves through the loaded consumer manifest's `sharedStore` declaration to a stable source patch id and store. The wildcard is the file name, encoded once; slash-separated names are supported. Every read, URL creation and download checks live source access and cumulative store sharing, otherwise `access_denied`. A tier 1 consumer may read a tier 2 source. A document below its own patch's served tier gets `server_required`. GET requires `Sec-Fetch-Site: same-origin`, or, on a self-hosted instance at a plain-HTTP address away from loopback, where browsers send no Fetch Metadata, no `Sec-Fetch-Site` and an `X-Patchy-Principal`, the principal and wire headers, and no body. Responses are raw bytes under the same 20 MiB limit as owned files, with the stored media type, `no-store`, attachment disposition and a sandbox CSP. There are no shared writes.

Responses:

- `200` raw bytes (`application/octet-stream`)
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

### `GET /api/runtime/file-handles/:patchId/:versionId/:handle`

Browser-only: no bearer middleware, and machine tokens are refused. Every request requires `X-Patchy-Wire` (the decimal wire version) and `X-Patchy-Principal` (JSON `null` or `{"userId":"..."}`). Admission resolves the loaded patch/version before validating an operation. A public version answers `me` with null, and every other operation, including unknown ones, returns `not_available_on_public`. Public HTML contains no viewer identity. Company versions require a browser session (`session_expired`), a viewer who can open the patch (`access_denied`), and a principal matching that session's user (`principal_changed`); company `me` may bootstrap with null. Every document refuses direct `shared.*`, `members.*` and integration operations with `server_required`, at every tier, including retained versions that declared them: only tier 2 handlers reach them. Tier 2 documents admit handle redemption (`files.redeem`) but also refuse direct name-based tables and files, even after rollback to a lower served tier. A loaded lower-tier document cannot redeem handles and gets only `me` while tier 2 is served. Wire compatibility is checked before dispatch (`shell_outdated`). Per-viewer per-patch calls are limited to 300 per minute by the release contract; `rate_limited` is 429 with `Retry-After` seconds. Company admission also uses a per-host-replica token bucket, 100 calls/second with burst 200 by default, overridable per company. It counts company-scoped operations even without a database connection; public `me` calls spend only their per-caller allowance. Company admission refuses with `limit_exceeded` (429), `company.admission.rate`, scope `company`, the enforced rate and `retryAfter`. Callbacks and subscription re-runs do not consume another company admission. Company connections default to four slots with at most 32 waiters and a one-second wait inside the caller's deadline; queue overflow or expiry is `busy` (503) with its limit metadata and `retryAfter`. Registered limit refusals add `scope`, `limitId` and `value` (the enforced bound). `retryAfter` is in seconds and is included only when retrying is safe, never for timeouts or unknown outcomes. Runtime rate refusals identify the viewer's call rate, company admission rate, or host tracked-key capacity. Registry-backed request, row, batch, result and file size refusals, mutation and integration deadlines, and broker frame limits carry these fields. Wire request size bounds include any envelope allowance. Other bounds, such as row counts and database statement timeouts, may omit them. Contract bounds are fixed per release, as listed in `docs/limits.md`. Responses, including failures, are `Cache-Control: no-store`. Redeems a file selected by a tier 2 handler, with the signed-in viewer's normal principal and wire headers and `Sec-Fetch-Site: same-origin`, or, on a self-hosted instance at a plain-HTTP address away from loopback, where browsers send no Fetch Metadata, no `Sec-Fetch-Site` and an `X-Patchy-Principal`. The 57-character handle binds viewer, company, consuming patch, loaded version, source store and immutable object. The MAC is checked first, then the current name pointer (`not_found`), then live source access (`access_denied`). Every request rechecks authority, and reads are not logged. The response is raw bytes with stored `Content-Type`, `no-store`, sandbox CSP, attachment disposition and `X-Patchy-File-Name` containing the exact URI-encoded name. Lower-tier documents cannot redeem handles, including when their patch serves tier 2.

Responses:

- `200` raw bytes (`application/octet-stream`)
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

## runtimeStream

### `GET /api/runtime/stream`

Browser-cookie authentication only; bearer tokens are refused. `X-Patchy-Wire` is the decimal runtime wire; `X-Patchy-Principal` is JSON `{"userId":"..."}` matching the current admitted viewer, never null. GET opens one fetch-streamed SSE connection per authenticated document on tiers 1 and 2. `patchId` and `versionId` identify the retained loaded version; `documentId` is the shell's 16–128 character base64url nonce. The request needs `Sec-Fetch-Site: same-origin`, or, on a self-hosted instance at a plain-HTTP address away from loopback, where browsers send no Fetch Metadata, no `Sec-Fetch-Site` and an `X-Patchy-Principal`. Every reconnect checks the session, company and loaded version again. Company shells open this stream at bootstrap on tier 2 and on the frame's `ready` on tier 1; public shells open none. An authenticated company document keeps its stream if the patch becomes public. Frames are `data: <JSON>\n\n`, without an event field. The first frame is `{type:'hello',generation,serverTime}`, with an opaque generation and Unix milliseconds; the current `{type:'served',versionId,tier}` follows. Dev also sends `{type:'handlers',kinds}` with the complete host-inspected handler-kind map on open/reconnect and before subscription wakes after each successful server rebind. The trusted shell forwards this replacement to the existing document so newly added mutations receive client-minted mutation keys without a page reload. Replacing an open document requires its latest generation in `X-Patchy-Generation`; a stale replacement is `invalid_request` (409). The server sets no routing cookie. Multi-replica ingress must keep a browser on one replica with its own stickiness cookie on every path, such as ALB duration-based stickiness (`AWSALB`), so once the cookie is set and its replica healthy, the stream and its subscription POSTs reach the same replica. Round-robin routing without stickiness is unsupported. If concurrent first opens, a drain or failover split them or lose the generation, a 409 triggers reconnect and fresh admission. Publish and rollback send `served`; lost authority sends `access_denied`, `principal_changed` or `session_expired`. `revoked` is reserved pending the version-revocation decision in #425; no version-revocation state or action exists yet. Tier 2 opens and resumes send `starting` while ensuring a company task binding, then `ready`. A document whose viewer has made no call and changed no subscription for `execution.document.idle` lets the binding go but stays ready: its reconnects and resumes send `ready` at once, and its calls bind on demand. The broker holds `server.call` requests within its frame bounds until ready; invocation deadlines begin only at admission. A stream drop keeps held calls held. After 40 seconds without a binding, `start_failed` (`code:'busy'`, `retryAfter` seconds, and the effective `scope`, `limitId`, `value`) refuses held calls once, without replay. The shell covers the frame after two seconds, on first open and resume, with an accessible focus-held starting element. Failure offers Retry and automatic backoff while the document stays open; later ready admits only new calls. `closed` names `slow_consumer` or `replaced`. Network drops and host drain reconnect with backoff; hidden documents suspend after 30 seconds, then re-admit on return without changing loaded version. Expiry of the authenticated token ends the stream normally. A refreshable stale token answers `session_refresh_required` (401), so the browser refreshes its cookie without discarding the document. Only definitive session loss is `session_expired`. Tier 1 table subscriptions share this stream with tier 2 query subscriptions. The registry bounds `stream.documents` at 8 per viewer per patch and `stream.buffer.bytes` at 16 MiB; overflow closes with `slow_consumer`.

Responses:

- `200` SSE (`text/event-stream`), JSON data: [RuntimeStreamFrame](#runtimestreamframe)
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

### `POST /api/runtime/subscriptions`

Browser-cookie authentication only; bearer tokens are refused. `X-Patchy-Wire` must be the current decimal runtime wire, `X-Patchy-Principal` must be JSON `{"userId":"..."}` matching the admitted viewer and never null, and the request needs `Sec-Fetch-Site: same-origin`, or, on a self-hosted instance at a plain-HTTP address away from loopback, where browsers send no Fetch Metadata, no `Sec-Fetch-Site` and an `X-Patchy-Principal`. Reconcile a document's subscriptions using its loaded version, document nonce and current stream generation. Control requests share `runtime.calls.perMinute` with ordinary calls for the same viewer and patch; exhaustion is `rate_limited` (429) with `Retry-After`. Public loaded versions admit no subscription: each returns `not_available_on_public` without closing the lifecycle stream. Retained company versions remain eligible. Deltas `{type:'subscribe',sequence,subscription}` and `{type:'unsubscribe',sequence,id}` apply in order, starting at sequence 1. A subscription is `{id,op,args,vector?,revision?}`; tier 1 supports its own tables' `tables.list` and `tables.get`, and refuses `shared.*` and `members.*` with `server_required`. `get` watches the whole table. Tier 2 supports `server.call` with `{handler,args}` and no mutation key; only queries are admitted. Handlers belong to the document's retained loaded version, so publishing a version without a handler does not remove it from an already loaded document. Optional `vector` and `revision` describe the snapshot the client actually received, not the last frame the server sent. Tier 2 resume revision checks ignore keys outside the loaded version's owned tables/stores, declared shared resources and declared `members:<companyId>` directory. `{type:'replace',sequence,subscriptions}` installs the full desired set and supersedes buffered deltas through that sequence; older replacements are refused. All requests also carry `patchId`, `versionId`, `documentId` and `generation`. A gap after 5 seconds or more than 64 buffered deltas sends `resync_required`. `admitted` names the last applied sequence. `snapshot` carries `id`, decimal query `revision`, `result` and a revision `vector` with resource keys, directory `members:<companyId>` keys and source lifecycle `patch:<id>` keys; `up-to-date` carries `id`, `revision` and `vector` when the result is unchanged or resume reaches an equal vector without running the query. Successful equal-vector checks emit no `re-run` event. `error` carries `id`, `permanent` and the structured runtime or handler `error`. A missing loaded handler, `handler_failed` or a result schema failure ends only that subscription, preserving its last browser value. Declared business errors retain their `source:'handler'`, `code` and `details`. Refusals inside handlers remain recoverable; losing document authority sends a stopping lifecycle notice instead. The host traces callback resources before access checks, canonicalising shared aliases to their owner. Successful runs replace dependencies even for equal results; failed runs retain previous and attempted resources so first-access refusals wake on reshare. Mid-run wakes are retained. Only resources actually read are watched. Member reads, when declared, are outside the company-database query snapshot. Mutations return committed resource revisions; render from the subscription rather than replaying a mutation result into its data. The newest subscription is refused at 64 per document, 256 per patch or 1024 per company; snapshots are at most 8 MiB. At most two re-runs run at once per company and two per patch, each bound set separately; a re-run reading shared resources briefly takes a second company connection for its access check. Hosted query slots remain occupied until invocation resources settle, including after a timeout or document disconnect; `unknown_outcome` is retryable. Periodic durable reconciliation repairs missed wakes.

Request body: { patchId: string, versionId: string, documentId: string, generation: string, sequence: integer, type: "subscribe", subscription: { id: string, op: "tables.list" | "tables.get" | "shared.list" | "shared.get" | "members.list" | "members.search" | "members.get" | "members.getMany" | "server.call", args: { [key: string]: unknown }, vector?: { [key: string]: string }, revision?: string } } | { patchId: string, versionId: string, documentId: string, generation: string, sequence: integer, type: "unsubscribe", id: string } | { patchId: string, versionId: string, documentId: string, generation: string, sequence: integer, type: "replace", subscriptions: { id: string, op: "tables.list" | "tables.get" | "shared.list" | "shared.get" | "members.list" | "members.search" | "members.get" | "members.getMany" | "server.call", args: { [key: string]: unknown }, vector?: { [key: string]: string }, revision?: string }[] }

Responses:

- `200` { ok: true }
- `400` [RuntimeFailure](#runtimefailure)
- `401` [RuntimeFailure](#runtimefailure)
- `403` [RuntimeFailure](#runtimefailure)
- `404` [RuntimeFailure](#runtimefailure)
- `409` [RuntimeFailure](#runtimefailure)
- `413` [RuntimeFailure](#runtimefailure)
- `429` [RuntimeFailure](#runtimefailure)
- `503` [RuntimeFailure](#runtimefailure)
- `504` [RuntimeFailure](#runtimefailure)

## Agent tools

Patchy MCP's door, `patchy dev agent`, the card and the publish check show an agent the same thing, from [`packages/api/src/agentTools.ts`](../packages/api/src/agentTools.ts). These are shapes inside MCP tool results, not `HttpApi` routes.

- **Schemas.** Handler descriptors map onto JSON Schema 2020-12: objects are closed (`additionalProperties: false`) and require every field that isn't optional; nullable is `anyOf` the value or `null`, with an outer description winning over the value's; integers are `integer` between -2147483648 and 2147483647; timestamps are `{ type: "string", format: "date-time" }`; `t.json()` is `{}`, any value; enums are string enums. `t.row(table)` is the full stored row, `id`, `createdAt`, `updatedAt` and the columns, all required with optional columns nullable, closed and described "A row of <table>: <table description>" unless the value has its own description. Uploads and file handles never cross.
- **`find_patches`.** Its answer is `{ actingFor: { person, company }, total, patches, next? }`: the live patches the person can open, exactly as the portal lists them, those with agent tools first and then by name. Each entry is `open_patch`'s answer with only its tools' names, or with `detail: "tools"` each tool's `{ name, kind, description }`. With `detail: "icons"`, each entry adds the resolved `icon: { background, path, cutout? }` drawing and `canEditIcon` for visual clients. A page holds up to 50 and ends early to keep its compact JSON within 100,000 characters; `next` is an opaque cursor that carries the find's search and detail, so `{ cursor }` alone continues it. `search` matches when every word appears in the name, title, description or owner's name, ignoring case. `total` counts every match.
- **`open_patch`.** Its answer is `{ name, description, owner, address, tools }`, the owner's name cut at 200 characters, within 64 KiB of compact JSON. Each tool is `{ name, kind, description, args, returns, refusals? }`, in name order: `kind` is `read` for a query or read-only action and `change` otherwise, `args` is the closed arguments object and `refusals` lists the tool's declared error codes. `patch` is an id, a name (a former name follows its rename) or an address on this instance under the person's company. Anything else, a patch the person can't open included, is one `not_found` refusal in the same words.
- **The agent area check** refuses an `agent.*` handler without the agent tool mark, which only `server/agent.ts` builds, a tool with no description, one using `t.upload()` or `t.fileHandle()` anywhere, a row naming an undefined table, and tools whose rendering exceeds 60 KiB of UTF-8, leaving 4 KiB for the patch's name, description, owner and address. Undescribed top-level arguments warn. The CLI names the file; the instance names the tool.
- **`read_patch` and `change_patch`.** `patch` resolves as `open_patch`'s does. The tool's existence, its kind and its arguments are checked against the version served when the call arrives, which is the version it runs on, so a publish between the checks and the run changes nothing; the call runs as the person, with `ctx.agent` the client name they approved. `args` is a JSON object, at most the runtime's argument cap of compact JSON.
- **Results.** A success carries its document twice, as compact JSON text and as `structuredContent`; `read_patch` and `change_patch` answer `{ result, version }`, `version` being the version number the call ran on, adding `replayed: true` for a change key's retry of a committed change. A read's compact JSON text, measured once, is at most 100,000 characters; past that a result is refused `too_large`, saying to narrow the call and that the patch's owner can add paging. Any tool's refusal keeps the same cap: past it, the refusal keeps its code, its words (cut at 2,000 characters) and any retry wait but leaves its details out, and a refusal repeats at most 128 characters of a tool name the agent sent. A change past the cap has happened, so it answers `{ version, resultLeftOut }` without the result, `resultLeftOut` saying so and to read what is needed through the patch's read tools, and keeps `replayed: true` when it replayed.
- **`tell_patchy`.** `{ kind: "request" | "feedback", text, why? }`, sent to the [`feedback` store](#feedback) as the person, with surface `mcp` and the connection's client name as the agent. `why` is a request's alone: feedback carrying a non-blank one is refused `invalid_args`. A request answers `{ id, similar, next, url }`, `similar` holding up to three `{ id, title, status, note? }`; feedback answers `{ id, next, url }`. Self-hosted replies also include `reachedPatchysTeam` ("confirmed" or "unconfirmed"). For those replies, report delivery if the person asked for the send. An agent’s own feedback needs no interruption. `url` is the person's page of what they sent, `<public origin>/feedback`, and `next` says to tell the person about a shipped match, using its note, and that they can see or withdraw it there. Its refusals are the store's codes: `invalid_text` with `details: { field }`, `contains_secret` with `details: { secrets: [{ field, kind }] }` and `rate_limited` with `retryAfterSeconds`. An instance that doesn't reach Patchy's team doesn't offer it: its `tools/list` holds the other four, its instructions leave it out and a call to it is answered as an unknown tool, `-32602`.
- **Change keys.** `change_patch` takes `key`, any string the agent picks for one intended change. Patchy keeps only its hash, for the agent connection and patch, for 24 hours of the database's clock, and sweeps it after. The first try's version, tool and arguments are kept with it; arguments compare as canonical JSON, so key order and how a number is written don't matter. A mutation's first try runs under a fresh Runtime mutation key, and every retry of it reuses that key. A retry once Patchy has seen the change commit answers the first result with `replayed: true` without running anything. A retry after any other ending runs again under that mutation key, so Runtime commits it at most once; when Runtime's own record of the key answers, the result also carries `replayed: true`. That is how an `unknown_outcome`, whose refusal says to retry with the same key, resolves. Such a retry is allowed only while Runtime is sure to keep the key's outcome: until the mutation key, aged from the time in it, is within one try's longest run and Runtime's allowed clock skew of its 24 hours. Past that it is `key_expired`, saying to read first and use a new key. An action's key runs once: any later try is `key_used`, saying to read what it changes and retry with a new key. A try while the key's first try runs is `busy` with `retryAfterSeconds: 1`. The same key with another tool or arguments is `key_conflict`. A retry on a version other than the first try's is `version_changed`, saying to read before retrying. A key past its 24 hours names a new change. Refusals before a call would run, such as bad arguments, `wrong_kind` or a host that runs no patch code, leave the key untaken.
- **Refusals** are `isError: true` with `structuredContent: { error: { code, from: "patch" | "patchy", message, details?, retryAfterSeconds? } }` and text saying what happened and then what to do. A patch's own refusal keeps its code and details, and reads "<patch> refused <tool> (<code>): <details.message>", followed by any other details; without a message it says the tool's description in `open_patch` says when it refuses and what to do. Patchy's own are `from: "patchy"`: while the company's agent access is off, every call is `agent_access_off`, naming where an admin turns it on and the active admins by name; `unknown_tool` names the tools the patch has now and says to call `open_patch`, as do `wrong_kind`, for a change named on `read_patch` or a read on `change_patch`, after naming the right one, and `invalid_args` after the schema's words for what is wrong and where, since a publish may have changed them. `patch_retired` says who retired the patch and when, to someone who could open it; anyone else gets `not_found`. Arguments over the argument cap are `too_large` before anything runs. A runtime refusal such as `handler_failed` or `busy` keeps its code, message and details, names any correlation id and gives its retry delay in whole seconds; an action that can write and timed out, at any depth, or whose outcome is unknown adds that it may have partly happened.

## Version eligibility

The stream contract includes a reserved `revoked` frame, and the shell stops if it receives one. There is no version-revocation operation or persisted revocation state. Admission checks retained versions and the existing patch/session/access states. Who may revoke a version, how that appears and how it is undone remain open on [#425](https://github.com/allisonmahmood/patchy-cloud/issues/425). The frame is not evidence that version revocation is built.

## Private guest protocol

Wire 1 is pinned to workerd `1.20261128.1`, compatibility date `2026-09-24`.
The authoritative schemas are in [`packages/api/src/guest.ts`](../packages/api/src/guest.ts).
These are engine/inspection contracts, not public `HttpApi` routes or CLI operations.

- `BundleBinding`: company, patch and version ids plus lowercase SHA-256. `Bundle` adds the closed ESM source.
- `BindRequest`: wire and bundle. `BindReply` acknowledges the binding with `ok: true` or returns a typed binding refusal.
- `Invoke`: wire, binding, invocation id, attempt id, process generation, absolute deadline, handler, JSON arguments, initiating viewer, the worker agent `{ name }` the call runs for, and issuing-host callback address/capability. Only Patchy's agent callers set `agent`, and a nested call keeps its parent's; it is absent for a page's call, so loaders and guests that predate it keep serving pages.
- `InvokeReply`: an engine-owned `outcome` plus guest elapsed milliseconds. `returned` carries an untrusted guest `reply`, and `refusals`, absent when empty, the refusals the task's own loader and proxy gave the attempt's model calls, each as the guest got it with the status and operation a host relays it under, at most 32 and never written by guest code; `deadline` means expired before dispatch; `guest_failed` means execution or reply decoding failed. Late returns remain guest data. Only the host classifies transaction settlement and verifies guest-claimed platform refusals against its own attempt records and the task's `refusals`, preserving the recorded HTTP status rather than trusting a guest-supplied status.
- `GuestRequest`: describe or invoke. Description yields handler descriptors; invocation yields the existing `RuntimeReply` envelope without wrapping successful business data. An invocation carries `agent` only when the `Invoke` did, and handler code reads its absence as `ctx.agent` null.
- `Callback`: runtime operation, arguments and optional raw file body. `CallbackReply` preserves runtime refusals or returns JSON/file bytes. File bodies carry `Uint8Array` bytes and a content type over RPC, not JSON byte arrays.
- Host callback transport uses JSON except binary requests marked by `X-Patchy-Callback`, whose value is URI-encoded operation metadata. `Content-Type` carries the file media type. Binary replies use `X-Patchy-File-Body: 1` with the same media-type convention. Authorization is the private per-attempt bearer, never a guest field.
- File callback bodies enforce `tier2.callbacks.fileBytes` and return `too_large` with limit id, scope and value. Callback deadline expiry returns `timeout`; transport or malformed replies return `source_unavailable`. Neither classifies commit or promises a safe retry.
- Failed integration writes carry `details.applied`: `false` means nothing changed; `"unknown"` means the effect may have happened, including an earlier attempt with the same draft key. Existing provider details and retry fields are retained. Patchy-owned access refusals add `details.reason`: `read_only_action`, `read_only_connection`, `connection_paused`, `connection_removed` or `owner_cannot_use`. A changed target or place refuses `source_unavailable` with `connection_changed`. A lost downstream reply may be unknown to its caller while the host's already settled call log remains unchanged.
- Staged uploads use raw `PUT /api/runtime/staged-files/:patchId/:versionId` with a claimed Content-Type and return `{ ok: true, value: { token, size, contentType } }`. `files.discard { upload }` uses the public JSON runtime route. Both are tier-2 shell-only, bound to viewer/patch/loaded version and unlogged. Each stage is at most 20 MiB; outstanding limits are 16 stages and 100 MiB per viewer per patch and 1 GiB per company by default. Quota refusals carry the applicable limit id, scope and value.
- `t.upload()` is action-arguments-only. The SDK resolves each argument with private action-only `files.inspectUpload { upload }` before application code runs, replacing supplied metadata with stored measured size and claimed content type. It is not a public operation. Adoption uses JSON callback `files.put { store, name, upload }`, has no byte body, and logs the existing file mutation. The public JSON route still refuses files.put. Adoption and discard serialize on the stage row, and consumed, discarded, expired or differently bound uploads return not_found. Uploads expire after one hour; an object id is never authority. Adoption writes a pointer without copying bytes. A subsequent failed mutation leaves the adopted file intact.
- The private host `/callback` listener is separate from the public API and accepts only a replica-local invocation capability. `X-Patchy-Invocation-Id`, `X-Patchy-Attempt-Id` and `X-Patchy-Process-Generation` must match its immutable attempt. Ended references answer `access_denied` with the end reason for five minutes; an old attempt never gains a later attempt's authority.
- The host enforces handler-kind rules and resolves the effective principal per callback: the patch for owned resources, the live initiating viewer for shared resources, connections and members. Viewer callbacks trust the admitted JWT until its expiry, then share one backend check of its Clerk session id and subject for the rest of that invocation, including concurrent callers and failed results. The cache never crosses invocations. Every authorized callback still reloads database membership, role and deactivation without changing user or company. It allows 1,000 callbacks per invocation, queues above eight outstanding, and bounds request/reply bytes to 64 MiB per call tree. `log` callbacks accept `{ message, details? }` within 32 KiB per invocation.
- Return, deadline, supersession and process kill fence callbacks. Resource cancellation continues after the caller disconnects; unresolved resources are destroyed at the five-second cleanup bound. Mutation transactions classify acknowledged commit or rollback and reconcile uncertain commits by key. An abnormal action fence after an effect began can remain `unknown_outcome`, including an earlier completed autocommit. Fiber interruption alone is not confirmed non-commit. Callback writes and integration calls carry `invocation_id` and `effective_principal` in their operation rows.
- Required pre-dispatch journal writes share the action/mutation deadline; no handler runs before its row is confirmed. Settlement journal writes share the absolute deadline plus cleanup bound and cannot retain action slots indefinitely. When the journal is unavailable, overdue pending invocation and operation rows read as unknown while stored evidence remains available for reconciliation.
- Queries with declared company resources use one read-only `REPEATABLE READ` transaction across callbacks, with the declared resources' revision vector captured as the commit watermark before reads. Resource-free queries retain their callback lifetime without acquiring or provisioning company storage; their watermark is empty and database-held time is zero. Acquisition consumes the three-second deadline; deadline fencing starts protocol cancellation, followed by confirmed release or destruction within cleanup. Shared-table authority is checked live outside the data snapshot on every callback. Query files expose `files.list` and `files.stat` metadata; file bytes and connections are refused by the kind rule.
- Mutations run callback jobs on one host-owned SERIALIZABLE company transaction, opened on the first database callback or at result commit for a callback-free handler. Table callbacks reuse its connection and savepoints. Completion refuses queued callbacks before validated-result commit. A `40001` makes the attempt abort-only and re-invokes the entire handler up to three times within the original five-second deadline; exhaustion is `write_conflict` with `limitId: tier2.mutation.attempts`, the enforced value and viewer scope. Only the transaction owner announces written resources after commit, after releasing its company lease. Wake delivery is bounded and does not delay or change an acknowledged successful reply. Mutation success carries the committed revision vector.
- The mutation key, binding, originating invocation, argument fingerprint and result commit with the writes. An in-window key with no visible committed result may execute. Key-specific `23505` at insert or commit rolls back the loser before resolving the winner; unrelated uniqueness failures never deduplicate. Keys expire at 24 hours and reject more than five minutes of future skew. Changed patch, handler, version, viewer or arguments are refused. A resolved COMMIT on an aborted transaction is rollback, not success; uncertain commit stays `unknown_outcome`. Later key replay reconciles the originating invocation when stored commit evidence becomes available, preserving its original metering and reply-delivery record.
- Actions have a sixty-second deadline and no surrounding transaction. They read shared tables, transfer plain file bytes, and call declared integrations as the viewer with live access checks and a fifteen-second per-call deadline. `ctx.run` uses `server.call` callbacks to sibling queries and mutations; action targets are refused. Each child has its own invocation row and parent link, shares the tree byte budget, and keeps the parent's exact binding with a deadline no later than the parent's. Nested mutations have host-minted keys and independent transactions; their connection time contributes to the parent's `db_ms`.
- Descriptors may carry a `description` on a handler or any value, `readOnly: true` on an action, `guest: true` on a page handler the patch's guests may start, and `agentTool: true` on an `agent.*` handler built from a patch's `agent/` folder; absent fields are omitted, never false or null. A read-only action's capability carries its flag: the host refuses its table inserts, updates and deletes and its file puts and deletes, its `ctx.run` reaches queries only, and its connection reads stay inside `BEGIN READ ONLY` like every Postgres call. A marked agent tool is refused on every call from a page, nested calls included. A guest's call starts only a `guest: true` handler, live queries included; inside it, `ctx.run` reaches siblings under the usual rules. The worker's `viewer` carries `guest: true` only for a guest, so bundles built before guests keep serving members.
- `server.call` arguments are at most one MiB; mutation results at most 64 KiB and query/action results at most eight MiB. Result schema failures and oversized results are `handler_failed`. A lost query reply is retried once by the client, using handler kinds supplied by the loaded shell's nonce-bound bootstrap. In dev, trusted stream `handlers` frames replace those kinds after a server rebind and on reconnect, without reloading the document. Mutation `unknown_outcome` offers explicit `retry()` with the same key and captured arguments; new calls mint fresh keys from stream `hello.serverTime`. Actions and unknown kinds are never replayed.
- `InspectRequest`: wire and source only. `InspectionReply` contains descriptors or a runtime refusal. Inspection has no company binding, capability or callback path and runs in a reaped, deadline-bounded process.

See [ADR-0012](./adr/ADR-0012-credential-free-execution-service.md) for authority, lifetime and hosting contracts. Dev and test can use the local executor; production tier 2 admission requires the ECS provider (`EXECUTION_PROVIDER=ecs`), which production runs on.

## Private execution management protocol

The schemas in [`packages/api/src/management.ts`](../packages/api/src/management.ts) are private host-to-supervisor operations, never public `HttpApi` routes or CLI commands. All five routes use POST and authenticate the current or previous deployment secret as a bearer before reading JSON. Invocation capabilities are refused. The listener binds loopback or an explicitly configured private interface; deployment security groups restrict access to hosts.

- Every request may carry `taskId`, the task the host resolved. A supervisor that is not that task, or has no task identity, refuses `wrong_task` before any effect, so a stopped task's reused private address cannot reach a fresh task holding the same deployment secret. Supervisors from before this field refuse it as an unknown key, so a host sends it only to tasks running its own release's exec task definition, and reuses a resolved address only for those.
- `/bind` takes `companyId`, `bindingEpoch` and an optional guest `Bundle`. The first call reserves the company. Retrying a bundle bind at the same epoch is idempotent while its resident process is alive; rebinding after reap creates a new generation. Adoption raises the epoch. A bundle bind returns `bindingEpoch`, `binding` and `processGeneration`. Another company or a stopped task cannot reuse it. Unfinished initialization expires at `execution.process.load` (60 seconds from spawn by default), even while health probes succeed, with a `load_failed` refusal and process-report end cause.
- A bind by hash carries the version's `BundleBinding` as `binding` instead of its `Bundle`, never both. It makes the same checks as a bundle bind, waits for a loading process and checks the epoch after the wait, and returns the same reply. A supervisor whose process for that version is not alive refuses `bundle_required` before any effect, and the host sends the bundle bind. A different hash for a held version is `binding_conflict`. Older supervisors refuse `binding` as an unknown key with `invalid_request`, also before any effect, so a host sends the bundle bind after that refusal too. Fleet hosts bind by hash first only to tasks of their own release; a local task can outlive its host's checkout.
- Bind may also carry `operatingLimits` and `configRevision` together. The controller sends the resolved probe interval, process RSS, process idle, resident process count and aggregate bytes for the company. The supervisor applies them under the binding owner check, including on an idempotent bind, and ignores an older override revision at the same epoch. Probe intervals must remain below the six-second stall bound. Guests cannot configure these values.
- Bind may carry `callbackUrls`, up to 64 private IPv4 HTTP `/callback` addresses with explicit ports. An authenticated host registers its issuing address under the binding epoch check. Registrations last for the task's lifetime, so old and replacement hosts can use an already-loaded process during a rollout. Workerd still sees only one loopback proxy; the supervisor selects the target from its immutable invocation record, never guest input.
- Bind may carry `speculative: true` for a load nobody has asked for yet, such as a prewarm's. A speculative bind of a version already loading or ready returns it as any bind does; otherwise it loads only into a free slot, within both the resident process count and aggregate bytes, and refuses `busy` rather than evicting anything. Eviction takes speculative processes before any other, even one still initializing, whose bind then fails `process_killed`; a demanded bind of the version or an admitted invoke on it makes it an ordinary process. Older supervisors refuse `speculative` as an unknown key with `invalid_request` before any effect, and a host never sends the bind again without it, including the bundle bind that follows a refused bind by hash.
- `/invoke` takes `bindingEpoch` and the guest `Invoke` as `request`, including the generation returned by bind. Admission can evict idle siblings under residency pressure, never the target process; without enough capacity it refuses `busy`. Success is the guest `InvokeReply`; a killed process returns `process_killed`, not a transaction outcome. `bundle_required` and `stale_generation` are refused before dispatch, when the bound process was reaped or replaced after bind: a host binds again, once, and sends a fresh attempt for the current generation. After any other failure, transport loss included, the caller must not replay automatically.
- `/touch` takes `bindingEpoch` and a version's `BundleBinding` as `binding`. For a ready process of exactly that version and hash at the current epoch it restarts the idle clock and returns `outcome: "touched"`. A loading process keeps its initialization deadline from its bind and returns `loading`; no live process returns `absent`. Every reply also carries `idleMs`, the `execution.process.idle` window the supervisor reaps by: its last bind's setting, which a changed limit reaches only with the next bind. A host spaces its touches by the smaller of that and the configured window. A touch never loads, reserves, evicts or changes the epoch, so eviction under residency or memory pressure still applies and only a bind reloads an evicted version. A different hash is `binding_conflict`. Supervisors from before this route don't serve it, so a host touches only tasks of its own release's exec task definition.
- `/stop` takes `bindingEpoch` and optional `processGeneration`, returning 204. With a generation it kills only that process; without one it permanently stops the supervisor's admissions and reaps all processes. `/stats` remains available for reports.
- `/stats` takes `bindingEpoch` and optional `acknowledgeReports` ids. It returns company, epoch, stopped state, aggregate RSS, live process statistics and unacknowledged process reports. The host must persist reports before acknowledging them. Retried stats replies retain the same report ids.
- A process report includes its binding, epoch, generation, start and end times, end cause, CPU seconds, peak RSS, calls served, interrupted attempt identities and process wide event. A process starts at its bind, even one the task started earlier as its standby; its CPU seconds and peak RSS count the whole OS process, so an adopted standby's include its loader's start before the bind. The event's `startMs` is how long the process took from its bind until it was ready for its first call, absent when it never was, and `firstOnTask` says it was the first process its task started for the company. Hosts decode both as optional, so neighbouring releases read each other's reports. Residency peaks cover that process's lifetime, not earlier residents. The supervisor samples meters before reap. An unexpected sampling failure kills only the affected resident with end cause `metering_failed`, leaving other residents supervised. Only the host classifies each interrupted attempt by its commit outcome.
- Callback forwarding stamps `X-Patchy-Binding-Epoch`, `X-Patchy-Process-Generation`, `X-Patchy-Invocation-Id` and `X-Patchy-Attempt-Id`. The supervisor rejects ended attempts and killed generations before forwarding, independently of the host's capability checks.
- Refusals are `{ ok: false, code }`, with `scope`, `limitId` and the enforced `value` for limit refusals (`retryAfter` only where safe). Authentication returns 401; a request naming another task returns 421 `wrong_task`; stale epochs/generations, missing bundles, binding conflicts and stopped tasks return 409; residency pressure returns 503 `busy`; process loss returns 502 `process_killed`. Malformed requests and `load_failed` return 400. Private request bytes are bounded by `execution.management.bodyBytes`; oversized bodies return 413 `too_large` with the enforced limit.

Residency `busy` refusals also carry `limits`, an array of observed
`{ limitId, value, peak, configRevision: { deploymentRevision, overrideRevision } }`.
The host retains these supervisor measurements in its request event rather than
substituting the host's limit configuration.

## Shapes

### RuntimeFailure

```
{
  ok: false,
  source: "patchy",
  error: string,
  code: RuntimeCode,
  scope?: "viewer" | "patch" | "company" | "host",
  limitId?: string,
  value?: number,
  retryAfter?: number,
  details?: { [key: string]: unknown },
  correlationId?: string,
  operation?: string
}
```

### RuntimeCode

```
"connection_not_declared" | "access_denied" | "invalid_request" | "timeout" | "too_large" | "source_unavailable" | "table_not_declared" | "row_not_found" | "not_found" | "invalid_row" | "unique_violation" | "invalid_cursor" | "not_additive" | "relation_unknown" | "invalid_query" | "shape_mismatch" | "session_expired" | "session_refresh_required" | "principal_changed" | "not_available_on_public" | "shell_outdated" | "unknown_outcome" | "rate_limited" | "too_many_requests" | "busy" | "handler_failed" | "handler_timeout" | "write_conflict" | "patch_paused" | "server_required" | "tier2_not_public" | "limit_exceeded" | "offset_exhausted" | "source_rate_limited" | "idempotency_conflict" | "auth_failed" | "mailbox_reset" | "output_truncated" | "model_refused"
```

### RuntimeSuccess

```
{
  ok: true,
  value: unknown,
  revisions?: { [key: string]: string }
}
```

### ServerCallReply

```
RuntimeSuccess | HandlerFailure
```

### HandlerFailure

```
{
  ok: false,
  source: "handler",
  code: string,
  details?: unknown
}
```

### RuntimeCall

```
{ patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "postgres.list", args: { connection: string, relation: { schema: string, name: string }, eq?: { [key: string]: string | number | boolean | null }, range?: { column: string, gt?: string | number | boolean | null, gte?: string | number | boolean | null, lt?: string | number | boolean | null, lte?: string | number | boolean | null }, orderBy?: { column: string, direction: "asc" | "desc" }, select?: string[], limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "postgres.get", args: { connection: string, relation: { schema: string, name: string }, key: { [key: string]: string | number | boolean | null } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "postgres.getMany", args: { connection: string, relation: { schema: string, name: string }, keys: { [key: string]: string | number | boolean | null }[] } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "postgres.query", args: { connection: string, sql: string, params: (string | number | boolean | null | (string | number | boolean | null)[])[], shape: { [key: string]: { kind: "text" | "integer" | "number" | "boolean" | "timestamp" | "json", optional?: boolean } } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "posthog.query", args: { connection: string, name: string, query: string, values?: { [key: string]: string | number | boolean | null | (string | number | boolean | null)[] }, shape: { [key: string]: { kind: "text" | "integer" | "number" | "boolean" | "timestamp" | "json", optional?: boolean } } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "pidgeon.read", args: { connection: string, operation: "threads.list", input: { status?: "open" | "waiting" | "resolved" | "human_review", folder?: "inbox" | "archive" | "spam" | "trash", labelId?: string, limit?: integer, cursor?: string } } | { connection: string, operation: "threads.get", input: { id: string, cursor?: string } } | { connection: string, operation: "messages.get", input: { id: string } } | { connection: string, operation: "messages.search", input: { text: string, limit?: integer, cursor?: string } } | { connection: string, operation: "labels.list", input: {} } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "pidgeon.write", args: { connection: string, operation: "messages.reply", input: { id: string, text: string, cc?: string[], idempotencyKey: string } } | { connection: string, operation: "messages.send", input: { to: string[], cc?: string[], subject: string, text: string, idempotencyKey: string } } | { connection: string, operation: "threads.update", input: { id: string, status: "open" | "waiting" | "resolved" | "human_review" } } | { connection: string, operation: "threads.label", input: { id: string, labelId: string } } | { connection: string, operation: "threads.unlabel", input: { id: string, labelId: string } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "attio.listRecords", args: { connection: string, object: string, eq?: { [key: string]: null | string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string } | (string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string })[] }, contains?: { [key: string]: string }, range?: { attribute: string, gt?: number | string, gte?: number | string, lt?: number | string, lte?: number | string }, orderBy?: { attribute: string, direction?: "asc" | "desc" }, limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "attio.getRecord", args: { connection: string, object: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "attio.getManyRecords", args: { connection: string, object: string, ids: string[] } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "attio.listEntries", args: { connection: string, list: string, eq?: { [key: string]: null | string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string } | (string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string })[] }, contains?: { [key: string]: string }, range?: { attribute: string, gt?: number | string, gte?: number | string, lt?: number | string, lte?: number | string }, orderBy?: { attribute: string, direction?: "asc" | "desc" }, limit?: integer, cursor?: string, parent?: { object: string, id: string } | string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "attio.getEntry", args: { connection: string, list: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "attio.listMembers", args: { connection: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "imap.listFolders", args: { connection: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "imap.folderStatus", args: { connection: string, folder: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "imap.scanMessages", args: { connection: string, folder: string, since?: string, after?: string, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "imap.listMessages", args: { connection: string, folder: string, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "imap.searchMessages", args: { connection: string, folder: string, from?: string, to?: string, subject?: string, text?: string, since?: string, before?: string, unseen?: boolean, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "imap.getMessages", args: { connection: string, refs: { connection: string, folder: string, uidValidity: integer, uid: integer }[] } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "imap.stageAttachment", args: { connection: string, ref: { connection: string, folder: string, uidValidity: integer, uid: integer }, part: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listRepos", args: { connection: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.getRepo", args: { connection: string, repo: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listWorkflows", args: { connection: string, repo: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listRuns", args: { connection: string, repo: string, branch?: string, sha?: string, workflow?: integer | string, event?: string, status?: "queued" | "in_progress" | "completed" | "requested" | "waiting" | "pending" | "action_required" | "cancelled" | "failure" | "neutral" | "skipped" | "stale" | "success" | "timed_out", created?: { from?: string, to?: string }, limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.getRun", args: { connection: string, repo: string, runId: integer } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listJobs", args: { connection: string, repo: string, runId: integer } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.getJobLog", args: { connection: string, repo: string, jobId: integer } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listChecks", args: { connection: string, repo: string, ref: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listPulls", args: { connection: string, repo: string, state?: "open" | "closed" | "all", base?: string, head?: string, orderBy?: { field: "created" | "updated" | "popularity" | "long-running", direction?: "asc" | "desc" }, limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.getPull", args: { connection: string, repo: string, number: integer } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listPullFiles", args: { connection: string, repo: string, number: integer, limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "github.listPullReviews", args: { connection: string, repo: string, number: integer } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.listRows", args: { connection: string, source: string, eq?: { [key: string]: number | string | boolean | null }, contains?: { [key: string]: string }, range?: { property: string, gt?: number | string, gte?: number | string, lt?: number | string, lte?: number | string }, orderBy?: { property: string, direction?: "asc" | "desc" }, select?: string[], limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.getRow", args: { connection: string, source: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.markdown", args: { connection: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.search", args: { connection: string, text?: string, kind?: "page" | "data_source", limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.listPeople", args: { connection: string, limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.create", args: { connection: string, source: string, properties: { [key: string]: unknown } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.update", args: { connection: string, source: string, id: string, properties: { [key: string]: unknown } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.trash", args: { connection: string, source: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "notion.restore", args: { connection: string, source: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "models.decide", args: { connection: string, input: unknown, questions: { [key: string]: { type: "choice", instructions: string, options: { [key: string]: string } } | { type: "scale", instructions: string, levels: string[] } | { type: "yesNo", instructions: string } } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "models.generate", args: { connection: string, instructions?: string, input: unknown, maxOutputTokens: integer, output?: HandlerSchema } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "server.call", args: { handler: string, args: { [key: string]: unknown }, mutationKey?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "me", args: {} } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "members.list", args: { cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "members.search", args: { text: string, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "members.get", args: { id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "members.getMany", args: { ids: string[] } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "tables.get", args: { table: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "tables.getMany", args: { table: string, ids: string[] } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "tables.list", args: { table: string, index?: string, eq?: { [key: string]: unknown }, range?: { column: string, gt?: unknown, gte?: unknown, lt?: unknown, lte?: unknown }, order?: "asc" | "desc", limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "shared.get", args: { alias: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "shared.getMany", args: { alias: string, ids: string[] } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "shared.list", args: { alias: string, index?: string, eq?: { [key: string]: unknown }, range?: { column: string, gt?: unknown, gte?: unknown, lt?: unknown, lte?: unknown }, order?: "asc" | "desc", limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "tables.insert", args: { table: string, row: { [key: string]: unknown } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "tables.insertMany", args: { table: string, rows: { [key: string]: unknown }[] } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "tables.update", args: { table: string, id: string, patch: { [key: string]: unknown } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "tables.delete", args: { table: string, id: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.put", args: { store: string, name: string, contentType: string } | { store: string, name: string, upload: { token: string, size: integer, contentType: string } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.stage", args: { contentType: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.discard", args: { upload: { token: string, size: integer, contentType: string } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.inspectUpload", args: { upload: { token: string, size: integer, contentType: string } } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.get", args: { store: string, name: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.redeem", args: { handle: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.list", args: { store: string, prefix?: string, limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.stat", args: { store: string, name: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "shared.files.get", args: { alias: string, name: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "shared.files.list", args: { alias: string, prefix?: string, limit?: integer, cursor?: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "shared.files.stat", args: { alias: string, name: string } } | { patchId: string, versionId: string, principal: RuntimePrincipal, wire: integer, op: "files.delete", args: { store: string, name: string } }
```

### RuntimePrincipal

```
{ userId: string } | null
```

### HandlerSchema

```
{ kind: "text" | "integer" | "number" | "boolean" | "timestamp" | "json", optional?: true, description?: string } | { kind: "object", fields: { [key: string]: HandlerSchema }, optional?: true, description?: string } | { kind: "array", element: HandlerSchema, optional?: true, description?: string } | { kind: "enum", values: string[], optional?: true, description?: string } | { kind: "nullable", value: HandlerSchema, optional?: true, description?: string } | { kind: "row", table: string, optional?: true, description?: string } | { kind: "fileHandle" | "upload", optional?: true, description?: string }
```

### Release

```
{
  release: string,
  package: {
    tarball: string,
    integrity: string
  },
  manifestVersion: integer,
  wireVersion: integer,
  toolchain: {
    vite: {
      testedAgainst: string,
      accepted: string
    },
    vite-plugin-singlefile: {
      testedAgainst: string,
      accepted: string
    },
    typescript: {
      testedAgainst: string,
      accepted: string
    },
    @types/node: {
      testedAgainst: string,
      accepted: string
    }
  },
  feedback?: boolean
}
```

### Withdrawn

```
{
  ok: true,
  id: string,
  reachedPatchysTeam?: "confirmed" | "unconfirmed"
}
```

### Submissions

```
{
  submissions: ({ id: string, createdAt: string, surface: "cli" | "mcp" | "dashboard", agent: string | null, kind: "request", title: string, status: "open" | "planned" | "shipped" | "declined", link: { id: string, title: string, status: "open" | "planned" | "shipped" | "declined", note?: string } | null } | { id: string, createdAt: string, surface: "cli" | "mcp" | "dashboard", agent: string | null, kind: "feedback" })[],
  nextCursor: string | null
}
```

### FeedbackSent

```
{
  ok: true,
  id: string,
  reachedPatchysTeam?: "confirmed" | "unconfirmed"
}
```

### SendFeedback

```
{
  text: string,
  patch?: string
}
```

### RequestUnlinked

```
{
  ok: true,
  id: string,
  link: null
}
```

### RequestLinked

```
{
  ok: true,
  id: string,
  link: {
    id: string,
    title: string,
    status: "open" | "planned" | "shipped" | "declined",
    note?: string
  }
}
```

### LinkRequest

```
{
  to: string,
  why?: string | null
}
```

### RequestFiled

```
{
  ok: true,
  id: string,
  similar: { id: string, title: string, status: "open" | "planned" | "shipped" | "declined", note?: string }[],
  reachedPatchysTeam?: "confirmed" | "unconfirmed"
}
```

### FileRequest

```
{
  text: string,
  why?: string | null,
  patch?: string
}
```

### LookRestored

```
{
  ok: true,
  current: LookRevision | null,
  restored?: { by: { id: string, name: string }, at: string, note: string | null } | null
}
```

### LookRevision

```
{
  revision: integer,
  author: {
    id: string,
    name: string
  },
  createdAt: string,
  note: string
}
```

### LookRestoreRequest

```
{
  revision: integer | null,
  note?: string
}
```

### LookPublished

```
{
  ok: true,
  current: LookRevision
}
```

### LookPublishRequest

```
{
  note: string,
  files: {
    look.css: string,
    LOOK.md: string,
    logo.svg?: string
  }
}
```

### CompanyLook

```
{
  current: { revision: integer, author: { id: string, name: string }, createdAt: string, note: string, files: { look.css: string, LOOK.md: string, logo.svg?: string } } | null,
  revisions: LookRevision[],
  patchyLook: { look.css: string, LOOK.md: string } | null,
  admins: { id: string, name: string }[],
  restored?: { by: { id: string, name: string }, at: string, note: string | null } | null
}
```

### DevModelCall

```
{ op: "models.decide", connection: { id: string, handle: string, revision?: integer }, args: { input: unknown, questions: { [key: string]: { type: "choice", instructions: string, options: { [key: string]: string } } | { type: "scale", instructions: string, levels: string[] } | { type: "yesNo", instructions: string } } }, expiresAt: integer } | { op: "models.generate", connection: { id: string, handle: string, revision?: integer }, args: { instructions?: string, input: unknown, maxOutputTokens: integer, output?: HandlerSchema }, expiresAt: integer }
```

### DevAttachment

```
{
  op: "imap.stageAttachment",
  connection: {
    id: string,
    handle: string,
    revision?: integer
  },
  args: {
    ref: {
      connection: string,
      folder: string,
      uidValidity: integer,
      uid: integer
    },
    part: string
  }
}
```

### DevRead

```
{ op: "posthog.query", connection: { id: string, handle: string, revision?: integer }, args: { name: string, query: string, values?: { [key: string]: string | number | boolean | null | (string | number | boolean | null)[] }, shape: { [key: string]: { kind: "text" | "integer" | "number" | "boolean" | "timestamp" | "json", optional?: boolean } } } } | { op: "pidgeon.read", connection: { id: string, handle: string, revision?: integer }, args: { operation: "threads.list", input: { status?: "open" | "waiting" | "resolved" | "human_review", folder?: "inbox" | "archive" | "spam" | "trash", labelId?: string, limit?: integer, cursor?: string } } | { operation: "threads.get", input: { id: string, cursor?: string } } | { operation: "messages.get", input: { id: string } } | { operation: "messages.search", input: { text: string, limit?: integer, cursor?: string } } | { operation: "labels.list", input: {} } } | { op: "attio.listRecords", connection: { id: string, handle: string, revision?: integer }, args: { object: string, eq?: { [key: string]: null | string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string } | (string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string })[] }, contains?: { [key: string]: string }, range?: { attribute: string, gt?: number | string, gte?: number | string, lt?: number | string, lte?: number | string }, orderBy?: { attribute: string, direction?: "asc" | "desc" }, limit?: integer, cursor?: string } } | { op: "attio.getRecord", connection: { id: string, handle: string, revision?: integer }, args: { object: string, id: string } } | { op: "attio.getManyRecords", connection: { id: string, handle: string, revision?: integer }, args: { object: string, ids: string[] } } | { op: "attio.listEntries", connection: { id: string, handle: string, revision?: integer }, args: { list: string, eq?: { [key: string]: null | string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string } | (string | number | boolean | { object: string, id: string } | { locality?: string, region?: string, postcode?: string, countryCode?: string })[] }, contains?: { [key: string]: string }, range?: { attribute: string, gt?: number | string, gte?: number | string, lt?: number | string, lte?: number | string }, orderBy?: { attribute: string, direction?: "asc" | "desc" }, limit?: integer, cursor?: string, parent?: { object: string, id: string } | string } } | { op: "attio.getEntry", connection: { id: string, handle: string, revision?: integer }, args: { list: string, id: string } } | { op: "attio.listMembers", connection: { id: string, handle: string, revision?: integer }, args: {} } | { op: "imap.listFolders", connection: { id: string, handle: string, revision?: integer }, args: {} } | { op: "imap.folderStatus", connection: { id: string, handle: string, revision?: integer }, args: { folder: string } } | { op: "imap.scanMessages", connection: { id: string, handle: string, revision?: integer }, args: { folder: string, since?: string, after?: string, cursor?: string } } | { op: "imap.listMessages", connection: { id: string, handle: string, revision?: integer }, args: { folder: string, cursor?: string } } | { op: "imap.searchMessages", connection: { id: string, handle: string, revision?: integer }, args: { folder: string, from?: string, to?: string, subject?: string, text?: string, since?: string, before?: string, unseen?: boolean, cursor?: string } } | { op: "imap.getMessages", connection: { id: string, handle: string, revision?: integer }, args: { refs: { connection: string, folder: string, uidValidity: integer, uid: integer }[] } } | { op: "github.listRepos", connection: { id: string, handle: string, revision?: integer }, args: {} } | { op: "github.getRepo", connection: { id: string, handle: string, revision?: integer }, args: { repo: string } } | { op: "github.listWorkflows", connection: { id: string, handle: string, revision?: integer }, args: { repo: string } } | { op: "github.listRuns", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, branch?: string, sha?: string, workflow?: integer | string, event?: string, status?: "queued" | "in_progress" | "completed" | "requested" | "waiting" | "pending" | "action_required" | "cancelled" | "failure" | "neutral" | "skipped" | "stale" | "success" | "timed_out", created?: { from?: string, to?: string }, limit?: integer, cursor?: string } } | { op: "github.getRun", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, runId: integer } } | { op: "github.listJobs", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, runId: integer } } | { op: "github.getJobLog", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, jobId: integer } } | { op: "github.listChecks", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, ref: string } } | { op: "github.listPulls", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, state?: "open" | "closed" | "all", base?: string, head?: string, orderBy?: { field: "created" | "updated" | "popularity" | "long-running", direction?: "asc" | "desc" }, limit?: integer, cursor?: string } } | { op: "github.getPull", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, number: integer } } | { op: "github.listPullFiles", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, number: integer, limit?: integer, cursor?: string } } | { op: "github.listPullReviews", connection: { id: string, handle: string, revision?: integer }, args: { repo: string, number: integer } } | { op: "notion.listRows", connection: { id: string, handle: string, revision?: integer }, args: { source: string, eq?: { [key: string]: number | string | boolean | null }, contains?: { [key: string]: string }, range?: { property: string, gt?: number | string, gte?: number | string, lt?: number | string, lte?: number | string }, orderBy?: { property: string, direction?: "asc" | "desc" }, select?: string[], limit?: integer, cursor?: string } } | { op: "notion.getRow", connection: { id: string, handle: string, revision?: integer }, args: { source: string, id: string } } | { op: "notion.markdown", connection: { id: string, handle: string, revision?: integer }, args: { id: string } } | { op: "notion.search", connection: { id: string, handle: string, revision?: integer }, args: { text?: string, kind?: "page" | "data_source", limit?: integer, cursor?: string } } | { op: "notion.listPeople", connection: { id: string, handle: string, revision?: integer }, args: { limit?: integer, cursor?: string } }
```

### Described

```
{
  ok: true,
  patchId: string,
  description: string,
  descriptionUpdatedAt: string | null
}
```

### DescriptionRequest

```
{
  description: string
}
```

### RolledBack

```
{
  ok: true,
  patchId: string,
  currentVersion: integer,
  address: string
}
```

### RollbackRequest

```
{
  versionNumber: integer
}
```

### Restored

```
{
  ok: true,
  patchId: string,
  state: "live"
}
```

### ForceRequest

```
{
  force?: boolean
}
```

### Deleted

```
{
  ok: true,
  patchId: string,
  state: "deleted",
  deletedAt: string,
  purgeAt: string
}
```

### Retired

```
{
  ok: true,
  patchId: string,
  state: "retired",
  retiredAt: string
}
```

### GuestRemoved

```
{
  ok: true,
  patchId: string,
  removed: boolean
}
```

### GuestShared

```
{
  ok: true,
  patchId: string,
  address: string,
  guest: PatchGuest
}
```

### PatchGuest

```
{
  userId: string,
  name: string,
  email: string,
  company: {
    name: string
  },
  grantedAt: string
}
```

### GuestRequest

```
{
  email: string
}
```

### PatchGuests

```
{
  ok: true,
  patchId: string,
  guests: PatchGuest[]
}
```

### Shared

```
{
  ok: true,
  patchId: string,
  scope: "company" | "public",
  audience?: { kind: "company" } | { kind: "public" } | { kind: "teams", teams: { id: string, name: string }[] },
  publicUrl: string,
  warnings?: string[]
}
```

### ShareRequest

```
{
  scope?: "company" | "public",
  audience?: { kind: "company" } | { kind: "public" } | { kind: "teams", teamIds: string[] },
  force?: boolean
}
```

### PatchLog

```
{
  ok: true,
  patchId: string,
  entries: { id: string, correlationId: string, startedAt: string, settledAt: string | null, version: integer | null, handler: string, kind: "query" | "mutation" | "action", viewer: { id: string, name: string | null }, agent?: { name: string } | null, outcome: "pending" | "success" | "handler_error" | "failure" | "handler_timeout" | "unknown_outcome", code: string | null, durationMs: integer | null, guestMs: integer, dbMs: integer, callbacks: integer, attempts: integer, replyDelivered: boolean, logLines: unknown[], steps: { type: "invocation" | "call", id: string, parentId: string, at: string, name: string, kind: "query" | "mutation" | "action" | null, resource: string | null, connection: string | null, effectivePrincipal: string, outcome: "pending" | "success" | "handler_error" | "failure" | "handler_timeout" | "unknown_outcome", code: string | null, durationMs: integer | null, attempts: integer, rowCount: integer | null, logLines: unknown[] }[], stepsTruncated: boolean }[],
  next: string | null,
  windowEnded: boolean
}
```

### PatchInventory

```
{
  schemaRevision: integer,
  tables: { [key: string]: { description: string, columns: { [key: string]: { kind: "text", optional?: boolean, default?: string } | { kind: "integer", optional?: boolean, default?: integer } | { kind: "number", optional?: boolean, default?: number } | { kind: "boolean", optional?: boolean, default?: boolean } | { kind: "timestamp", optional?: boolean, default?: "now" | string } | { kind: "json", optional?: boolean, default?: unknown } | { kind: "member", optional?: boolean, default?: unknown } | { kind: "ref", table: string, optional?: boolean, default?: string } }, indexes: { [key: string]: { columns: string[], unique?: boolean } }, shared?: boolean } },
  files: { [key: string]: { description: string, shared?: boolean } }
}
```

### PrimitiveDetail

```
{
  kind: "table" | "store",
  name: string,
  description: string,
  shared: boolean,
  declarable: boolean,
  reason?: "not_shared" | "source_off",
  hint?: string,
  schemaRevision: integer,
  columns: { name: string, kind: "text" | "integer" | "number" | "boolean" | "timestamp" | "json" | "ref" | "member", optional: boolean, default?: unknown, ref?: string }[],
  indexes: { name: string, columns: string[], unique: boolean }[]
}
```

### PatchRepo

```
{
  ok: true,
  patchId: string,
  name: string,
  state: "live" | "retired" | "deleted",
  versionNumber: integer,
  tier: integer,
  owner: {
    id: string,
    name: string
  },
  description: string,
  descriptionUpdatedAt: string | null,
  kind: "repo" | "file",
  files: { path: string, contents: string, executable?: true }[]
}
```

### PatchDetail

```
{
  id: string,
  name: string,
  address: string,
  owner: {
    id: string,
    name: string,
    deactivated: boolean
  },
  mine: boolean,
  tier: integer,
  scope: "company" | "public",
  audience?: { kind: "company" } | { kind: "public" } | { kind: "teams", teams: { id: string, name: string }[] },
  description: string,
  state: "live" | "retired" | "deleted",
  retiredAt: string | null,
  deletedAt: string | null,
  purgeAt: string | null,
  currentVersion: integer,
  publishedAt: string,
  title: string,
  descriptionUpdatedAt: string | null,
  inventory: { tables: { name: string, description: string, shared: boolean, declarable: boolean, reason?: "not_shared" | "source_off", hint?: string }[], stores: { name: string, description: string, shared: boolean, declarable: boolean, reason?: "not_shared" | "source_off", hint?: string }[] } | null,
  reads: ({ alias: string, patchId: string, name?: string, table: string, state: "live" | "retired" | "deleted" | "gone" } | { alias: string, patchId: string, name?: string, store: string, state: "live" | "retired" | "deleted" | "gone" })[],
  repo?: { versionNumber: integer, kind: "repo" | "file", files: integer, bytes: integer } | null
}
```

### PatchSummary

```
{
  id: string,
  name: string,
  address: string,
  owner: {
    id: string,
    name: string,
    deactivated: boolean
  },
  mine: boolean,
  tier: integer,
  scope: "company" | "public",
  audience?: { kind: "company" } | { kind: "public" } | { kind: "teams", teams: { id: string, name: string }[] },
  description: string,
  state: "live" | "retired" | "deleted",
  retiredAt: string | null,
  deletedAt: string | null,
  purgeAt: string | null,
  currentVersion: integer,
  publishedAt: string
}
```

### PublishUpdated

```
{
  ok: true,
  patchId: string,
  versionId: string,
  versionNumber: integer,
  title: string,
  name: string,
  address: string,
  publicUrl: string,
  scope: "company" | "public",
  audience?: { kind: "company" } | { kind: "public" } | { kind: "teams", teams: { id: string, name: string }[] },
  tier: 1 | 2 | 3,
  schemaRevision: integer,
  provisioned: {
    tables: string[],
    columns: string[],
    indexes: string[],
    stores: string[]
  },
  unused: {
    tables: string[],
    columns: string[],
    indexes: string[],
    stores: string[]
  },
  artifacts: {
    html: {
      sha256: string,
      bytes: integer
    },
    server?: {
      sha256: string,
      bytes: integer
    },
    repo?: {
      files: integer,
      bytes: integer
    }
  },
  handlers?: { name: string, kind: "query" | "mutation" | "action" }[],
  warnings: string[],
  description: string,
  descriptionUpdatedAt: string | null
}
```

### PublishCreated

```
{
  ok: true,
  patchId: string,
  versionId: string,
  versionNumber: integer,
  title: string,
  name: string,
  address: string,
  publicUrl: string,
  scope: "company" | "public",
  audience?: { kind: "company" } | { kind: "public" } | { kind: "teams", teams: { id: string, name: string }[] },
  tier: 1 | 2 | 3,
  schemaRevision: integer,
  provisioned: {
    tables: string[],
    columns: string[],
    indexes: string[],
    stores: string[]
  },
  unused: {
    tables: string[],
    columns: string[],
    indexes: string[],
    stores: string[]
  },
  artifacts: {
    html: {
      sha256: string,
      bytes: integer
    },
    server?: {
      sha256: string,
      bytes: integer
    },
    repo?: {
      files: integer,
      bytes: integer
    }
  },
  handlers?: { name: string, kind: "query" | "mutation" | "action" }[],
  warnings: string[],
  description: string,
  descriptionUpdatedAt: string | null
}
```

### PublishRequest

```
{
  manifest: {
    manifestVersion: integer,
    release: string,
    name?: string,
    description?: string,
    tier: 1 | 2 | 3,
    tables: { [key: string]: { description: string, columns: { [key: string]: { kind: "text", optional?: boolean, default?: string } | { kind: "integer", optional?: boolean, default?: integer } | { kind: "number", optional?: boolean, default?: number } | { kind: "boolean", optional?: boolean, default?: boolean } | { kind: "timestamp", optional?: boolean, default?: "now" | string } | { kind: "json", optional?: boolean, default?: unknown } | { kind: "member", optional?: boolean, default?: unknown } | { kind: "ref", table: string, optional?: boolean, default?: string } }, indexes: { [key: string]: { columns: string[], unique?: boolean } }, shared?: boolean } },
    files: { [key: string]: { description: string, shared?: boolean } },
    uses: { [key: string]: { kind: "postgres", handle: string, id: string, revision: integer } | { kind: "posthog", handle: string, id: string, revision: integer } | { kind: "pidgeon", handle: string, id: string, revision: integer } | { kind: "attio", handle: string, id: string, revision: integer } | { kind: "notion", handle: string, id: string, revision: integer } | { kind: "imap", handle: string, id: string, revision: integer } | { kind: "github", handle: string, id: string, revision: integer } | { kind: "models", handle: string, id: string, revision: integer } | { kind: "sharedTable", patchId: string, table: string, id: string, revision: integer } | { kind: "sharedStore", patchId: string, store: string, id: string, revision: integer } | { kind: "members" } },
    handlers?: { [key: string]: { kind: "query" | "mutation" | "action", description?: string, readOnly?: true, agentTool?: true, guest?: true, args: { [key: string]: HandlerSchema }, result: HandlerSchema, errors?: string[] } },
    sdkImports?: string[],
    shortcutSetting?: 1
  },
  html: string,
  server?: string,
  repo?: { path: string, contents: string, executable?: true }[],
  baseVersion?: integer,
  patchId?: string,
  scope?: "company" | "public",
  audience?: { kind: "company" } | { kind: "public" } | { kind: "teams", teamIds: string[] },
  force?: boolean,
  publishKey: string,
  metadata: PublishMetadata
}
```

### PublishMetadata

```
{
  filename?: string | null,
  repoOrg?: string | null,
  repoName?: string | null,
  gitBranch?: string | null,
  gitCommitSha?: string | null,
  cliVersion?: string | null,
  fileSha256?: string | null,
  description?: string,
  icon?: { glyph: string, tint?: string } | { path: string, cutout?: string, tint?: string } | null,
  look?: { revision: integer, createdAt: string } | null
}
```

### AudienceOptions

```
{
  ok: true,
  teams: { id: string, name: string }[]
}
```

### ShortcutsSetting

```
{
  value: "on" | "off"
}
```

### ShortcutsRequest

```
{
  value: "on" | "off",
  return?: string
}
```

### DeviceLoginComplete

```
{
  ok: true,
  status: "complete",
  token: string,
  machine: {
    id: string,
    name: string
  },
  company: {
    handle: string,
    name: string
  },
  user: {
    email: string
  },
  expiresAt: string
}
```

### DeviceLoginWaiting

```
{
  ok: true,
  status: "pending" | "slow_down"
}
```

### PollDeviceLoginRequest

```
{
  deviceCode: string
}
```

### DeviceLoginStarted

```
{
  ok: true,
  deviceCode: string,
  userCode: string,
  verificationUrl: string,
  verificationUrlBare: string,
  interval: 5,
  expiresAt: string
}
```

### StartDeviceLoginRequest

```
{
  machineNameHint: string,
  previousMachineTokenId?: string,
  setupLink?: string
}
```

### LoggedOut

```
{
  ok: true,
  alreadyRevoked: boolean
}
```

### Identity

```
{
  user: {
    id: string,
    email: string,
    name: string
  },
  company: {
    id: string,
    handle: string,
    name: string
  },
  role: "member" | "admin",
  machine: {
    id: string,
    name: string
  }
}
```

### RuntimeStreamFrame

```
{ type: "hello", generation: string, serverTime: number } | { type: "served", versionId: string, tier: integer } | { type: "handlers", kinds: { [key: string]: unknown } } | { type: "snapshot", id: string, revision: string, result: unknown, vector: { [key: string]: string } } | { type: "up-to-date", id: string, revision: string, vector: { [key: string]: string } } | { type: "admitted", sequence: integer } | { type: "resync_required", sequence: integer } | { type: "error", id: string, permanent: boolean, error: RuntimeFailure | HandlerFailure } | { type: "revoked" } | { type: "session_expired" } | { type: "access_denied" } | { type: "principal_changed" } | { type: "starting" } | { type: "ready" } | { type: "start_failed", code: "busy", scope?: "viewer" | "patch" | "company" | "host", limitId?: string, value?: number, retryAfter: number } | { type: "closed", reason: "slow_consumer" | "replaced" }
```
