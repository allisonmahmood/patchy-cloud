---
name: patchy-loop
description: Build in a Patchy repo, discover company tools and data sources, refresh generated files, choose declarations, or diagnose release and local-development boundaries. Read before changing patch code.
---

# Build in a patch repo

## Start with the repo

Talk through edge cases and product behaviour with the person before building.

1. Read `AGENTS.md` for the purpose and layout, then `patchy/_generated/README.md` and `patchy/_generated/index.json` for available skills, declarations, context paths and revision stamps. Initialization already installed dependencies: use the pinned `pnpm patchy` command, not a global copy, and do not reinstall as a setup ritual. `pnpm patchy --help` lists commands in this release.
2. Read `patchy.config.ts` for the tier, owned tables and file stores, and, on tier 2, the declarations in `uses`. Choose the page workflow from the tier and existing source:
   - Tiers 1 and 2 start with Preact in `src/App.tsx`, mounted by `src/main.tsx`. Read `../patchy-preact/SKILL.md` before changing components or hooks.
   - Tier 2 puts handlers in `server/`. Read `../patchy-server/SKILL.md`; the page calls `patchy.server.<module>.<handler>`, not tables, named files or connections directly. Tools for people's agents go in `agent/`, the agent area, which the same skill covers.
   - A vanilla tier 1 repo keeps its existing entrypoint and framework-free generated client. Refresh does not convert it to Preact. Its pages get paths of their own through the same `patchy.route`; Routes in `../patchy-preact/SKILL.md` has the contract.
     Read `../patchy-tables/SKILL.md` for rows, `../patchy-files/SKILL.md` for bytes, and each declaration's skill and generated context before using it. In a scripted page, import the generated client by relative path; from `src/App.tsx` or `src/main.ts`, use `import { patchy } from "../patchy/_generated/client.js"`.
3. Edit source, config and invented fixtures. Read `../patchy-look/SKILL.md` before styling a page: the company look it starts in and the order to style by. Run `pnpm patchy refresh` after changing definitions, declarations, tier or server module filenames. The generated index must name every declaration and its context before you use it. Run `pnpm typecheck` and, when `package.json` supplies a lint script, `pnpm lint`; the Preact scaffold supplies both. Repair source or config, never generated output.
4. Run `pnpm patchy dev --json` and open `url`. Tiers 1 and 2 also return `colleagueUrl`, a separate origin for a fixed non-admin viewer on none of your teams, and `guestUrl`, another for the patch's guest from another company, all sharing the same local data. Exercise the viewers the change touches through the real shell, using invented fixtures. The command is healthy on return and idempotent: a second run joins the running session with `joined: true` and pulls nothing from Patchy. That is routine, not staleness; run `pnpm patchy refresh` when the person wants cloud changes such as a new look or description in the session, not on every join. `src/` rebuilds reload the shell; tier 2 `server/` and `agent/` saves atomically rebind without reload and discover new files; new server modules log a reminder to refresh types, and agent files need none. Existing calls and nested calls finish on their old binding. Subscriptions rerun on the new one, discard crossing results and end permanently for removed handlers or incompatible arguments. Failed builds retain the last good binding. Config and fixture edits need stop/start. A standalone Vite preview cannot exercise capabilities. With tools in `agent/`, `pnpm patchy dev agent` lists them as an agent sees them and `pnpm patchy dev agent <tool> '<json>'` calls one, as `../patchy-server/SKILL.md` says.
   Patchy ships no browser: drive the page in desktop Chromium with your own browser tools or Playwright from npm. Each URL opens as its viewer with no sign-in, so a fresh browser without cookies works; keep each URL's `127.0.0.1` host. The patch is the shell page's one frame, `iframe#patch`, on an origin of its own: its elements are inside that frame, out of reach of the shell page's script. The frame takes focus as the patch loads, so keys reach it without a click; on tier 2, a "Starting your tools" cover holds focus until it closes, and keys pressed while it's up don't reach the patch. Patchy's own cards, such as a download's, sit in the shell page outside the frame: clicking a card's text takes focus out of the patch, and its buttons hand it back. The patch gets the tool's keyboard and mouse as a person's input; script differs. The shell's Download button ignores a script's click, an event dispatched in the shell page never reaches the frame, and a key dispatched inside the frame can run a matching hotkey but types nothing. QA output such as screenshots stays out of the repo, as [Commands and ownership](#commands-and-ownership) says.
5. When asked to publish, run `pnpm patchy publish` from the repo root. It recovers any saved attempt first; otherwise checks the release, executes config, verifies declarations and server module names, typechecks and builds the HTML bundle. Tier 2 also builds a closed server module; the instance re-derives its handlers before serving it. Fix `stale_generated` with `pnpm patchy refresh`, build errors in source, and `not_additive` using the reported object/change/fix. Publish also keeps this repo with the version, as `artifacts.repo` reports (see [Commands and ownership](#commands-and-ownership)). Tier 2 is company-only: publish to a public patch with `--share company`. Report the address, scope, tier, version, artifacts, handlers, provisioned and unused resources.

## What the SDK gives you

This catalogue describes the installed release, not future capabilities. Import the generated client by a relative path. Page runtime imports are patchy/preact with its JSX runtimes, patchy/csv and patchy/hotkeys; server runtime imports are patchy/server and patchy/csv. Everything else is company code: write or copy it into the patch.

### Core

- Typed definitions and declarations. Entrypoints: `patchy/config`. Runs: Build time, in patchy.config.ts. Limits: Not a page runtime import. Refresh generates the client and declaration context.
- Framework-free client, viewer identity and routing. Entrypoints: `patchy/_generated/client.ts`. Runs: Tier 1 and 2 pages through the hosted shell and patchy dev. Limits: Import by relative path. The generated implementation uses patchy/client; app code does not import it directly. Tier 1 reaches only its own tables and files; tier 2 uses server handlers, which also reach connections, shared sources and members. me() is null on public tier 1 patches. Routing is shell-mediated; there is no outbound fetch or client storage.
- Generated-file downloads. Entrypoints: `patchy/_generated/client.ts: patchy.download`. Runs: Tier 1 and 2 pages through the shell, including public tier 1 pages and patchy dev. Limits: download(name, data) accepts Blob, Uint8Array or ArrayBuffer, up to 20 MiB of encoded bytes enforced by the shell. The viewer approves the shell's filename and size card; Not now rejects. Success means browser handoff, not a saved file. Reloading or closing loses pending files. Separate from stored-file downloads.
- Preact with compat semantics. Entrypoints: `patchy/preact`, `patchy/preact/jsx-runtime`, `patchy/preact/jsx-dev-runtime`. Runs: Page. Limits: Bundled Preact, hooks and signals share one instance. Transitions are synchronous and there is no concurrent scheduler. Desktop Chromium-based browsers, Firefox and Safari are supported; mobile is outside this release.
- useQuery adapter. Entrypoints: `patchy/preact`. Runs: Tier 1 and 2 company pages through the hosted shell and patchy dev. Limits: Accepts owned table list/get callables or generated server queries. Returns status, data, error and loading. Retains data through errors; a permanent error ends the subscription without restarting for another consumer or reconnect.
- Typed handler contract. Entrypoints: `patchy/server`, `patchy/_generated/server.ts`. Runs: Build time, for server handler definitions and types. Limits: Query, mutation and action builders are available. Publish bundles one closed server module and the instance re-derives its descriptors. Page imports of server code must be type-only.
- Server handlers. Entrypoints: `patchy/_generated/client.ts: patchy.server`, `patchy/_generated/server.ts`. Runs: Tier 2 company pages through hosted execution and the local executor under patchy dev. Limits: Queries share a read-only snapshot with a 3-second deadline; resource-free queries need no company database. Mutations use one SERIALIZABLE transaction, up to three attempts in 5 seconds and a keyed retry() for unknown outcomes. Actions have 60 seconds, declared connections and nested queries or mutations. Shared access is checked per callback. Lost query replies retry once; actions are never replayed. Args are at most 1 MiB, mutation results 64 KiB and query/action results 8 MiB. Local dev uses the same engine and callback path with live server rebinding and a colleague mount, not production scheduling, operating capacity or containment.
- Live server queries. Entrypoints: `patchy/_generated/client.ts: patchy.server.<module>.<query>.subscribe`, `patchy/preact: useQuery`. Runs: Tier 2 company pages through the hosted shell and patchy dev, over the document stream. Limits: Queries only. Host-observed reads determine dependencies; read only what the screen needs. A source refusal can recover after reshare, even on the first run. Permanent errors retain the last data. Canonical arguments share one subscription, with remount grace, hidden suspension and reconciliation. At most 64 subscriptions per document, 256 per patch, 1,024 per company and 8 MiB per snapshot. Member reads are outside the company snapshot.
- Agent tools. Entrypoints: `agent/*.ts`, `patchy/_generated/server.ts`. Runs: Tier 2, called by people's own agents through Patchy MCP at <instance>/mcp, as the person who connected them. Limits: Every export of agent/*.ts is a described query, mutation or action, named after its export; pages can't call them. Queries and read-only actions are reads, everything else changes. Agents know only descriptions and schemas. Descriptions are at most 2,000 characters and one patch's tools at most 60 KiB, rows expanded. JSON only: no uploads, file handles or push. Agent access is a company switch an admin turns on.
- Authorised file handles. Entrypoints: `patchy/_generated/client.ts: patchy.files.url and patchy.files.download`, `patchy/preact: useFileUrl`. Runs: Tier 2 company pages through the signed-in shell. Limits: Handlers return 57-character handles from file metadata. Every redemption checks live authority. url(handle) returns a frame-local blob URL; useFileUrl releases it on change or unmount and clears failed images. Downloads need a click on the shell's filename and size card. Closing or reloading discards pending downloads.
- Staged uploads. Entrypoints: `patchy/_generated/client.ts: patchy.files.stage and patchy.files.discard`, `patchy/_generated/server.ts: t.upload and ctx.files`. Runs: Tier 2 company pages through the shell; adoption in actions, including patchy dev. Limits: Stage at most 20 MiB without sending bytes through server code. Uploads are single-use, viewer/patch/version-bound and expire after one hour. At most 16 stages and 100 MiB per viewer per patch; 1 GiB per company by default. Adoption writes a file pointer, not a copy. A following mutation is separate: if it fails, the file remains. A content type is a claim.

window.print() works in the frame, including browser print-to-PDF.

### Primitives

- Live table subscriptions. Entrypoints: `patchy/_generated/client.ts: table.list.subscribe and table.get.subscribe`, `patchy/preact: useQuery`. Runs: Tier 1 company pages and patchy dev through the document stream. Limits: The page's own tables only; tier 2 queries cover everything else. Render the whole result; get wakes at table grain. At most 64 subscriptions per document and 8 MiB per snapshot. A permanent error ends the subscription with its last value retained.
- Owned tables. Entrypoints: `patchy/_generated/client.ts: patchy.tables`, `patchy/_generated/server.ts: ctx.tables`. Runs: Tier 1 pages through the broker; tier 2 queries, mutations and actions; local PGlite in patchy dev. Limits: Indexed reads. Tier 1 writes act as the viewer, with no cross-call transaction or row-level authorization. Tier 2 writes act as the patch; mutation handlers group owned-table operations into one transaction and enforce the patch's rules. Queries are read-only. Rows are at most 1 MiB, batches at most 1,000 rows and 8 MiB, and list pages at most 1,000 rows.
- Owned file stores and downloads. Entrypoints: `patchy/_generated/client.ts: patchy.files`, `patchy/_generated/server.ts: ctx.files`. Runs: Tier 1 pages through the broker; tier 2 queries read metadata and actions read or write bytes; downloads through the shell; local files in patchy dev. Limits: Objects are at most 20 MiB; names are at most 512 UTF-8 bytes. Tier 1 url(name) returns a frame-local blob URL, not a public link. Tier 2 pages use handles returned by handlers, not store names. File writes are not part of a mutation transaction. A shared store publishes read access to every file.
- Shared-table reads. Entrypoints: `patchy/_generated/server.ts: ctx.shared`. Runs: Tier 2 queries and actions; synthetic fixtures in patchy dev. Limits: Tier 2 declares a shared source first; a table on any tier can be shared out. Reads are bounded and indexed; writes are unavailable. Source sharing and access are checked live.
- Shared file-store reads. Entrypoints: `patchy/_generated/server.ts: ctx.shared`. Runs: Tier 2 queries and actions; invented file fixtures in patchy dev. Limits: Stores are shared whole and read-only. Tier 2 queries read list and stat metadata; actions also read bytes. Every read and download checks live source access and sharing. Files are at most 20 MiB; list pages at most 1,000 files.
- Company member directory and member columns. Entrypoints: `patchy/config: members and t.member`, `patchy/_generated/server.ts: ctx.members`. Runs: Tier 2 queries, mutations and actions; two mount identities in patchy dev. Limits: Declare with patchy add members. Candidates are active company users; resolution includes deactivated users. Prefix search only, pages of 50, getMany at most 1,000 ids. Queries track directory dependencies. Member columns need the declaration, so they are tier 2's, and check new assignments on arrival, outside the company transaction snapshot. Outsiders and direct page operations are refused.


### Integrations

- Company Postgres reads. Entrypoints: `patchy/_generated/server.ts: ctx.connections`. Runs: Tier 2 actions; synthetic fixtures in patchy dev. Limits: Declare a connected company source. Read-only queries return at most 1,000 rows and 8 MiB, with a 10-second statement timeout and a 15-second service deadline bounded by the action's remaining time. Credentials stay with Patchy and access is checked on each call. Queries and mutations cannot use ctx.connections; Postgres reads are not live-query dependencies.
- Company PostHog reads. Entrypoints: `patchy/_generated/server.ts: ctx.connections`. Runs: Tier 2 actions. patchy dev reads the real project through the instance as the machine key's person. Limits: Declare a connected company PostHog Cloud project. query({ name, query, values, shape }) runs one named, read-only HogQL query; values are constants for its placeholders. At most 1,000 rows and 8 MiB, 256 KiB of arguments and a 15-second service deadline bounded by the action's remaining time. A result PostHog cut short fails too_large; PostHog's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; PostHog reads are not live-query dependencies.
- Company email on Pidgeon. Entrypoints: `patchy/_generated/server.ts: ctx.connections`. Runs: Tier 2 actions. patchy dev reads the real address through the instance as the machine key's person and simulates every write, sending nothing. Limits: Declare a connected company inbox. Reads list conversations, read a thread a page at a time with nextCursor, search by words and list labels; message text is plain, cleaned by Pidgeon's firewall, with its verdict, and attachments are names, types and sizes only. With send access, reply, send and triage: Patchy sends each idempotencyKey's email at most once, a send answers sent or held, and each connection has a daily send budget, which its context names. 1 MiB of arguments, 8 MiB results and a 15-second service deadline bounded by the action's remaining time. Queries and mutations cannot use ctx.connections; Pidgeon reads are not live-query dependencies.
- Company CRM reads on Attio. Entrypoints: `patchy/_generated/server.ts: ctx.connections`. Runs: Tier 2 actions. patchy dev reads the real workspace through the instance as the machine key's person. Limits: Declare a connected Attio workspace, read-only. objects.<slug>.list, get and getMany, lists.<slug>.list and get, and members.list, typed from the snapshot: eq, contains, range and orderBy by attribute slug, option titles exact, null for no value, limit 1–500 with a cursor. Each call checks the workspace's current attributes and fails shape_mismatch naming one that changed. At most 500 ids to getMany, 256 KiB of arguments, 8 MiB results and a 15-second service deadline bounded by the action's remaining time. Attio's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; Attio reads are not live-query dependencies.
- Company mailbox reads over IMAP. Entrypoints: `patchy/_generated/server.ts: ctx.connections`. Runs: Tier 2 actions. patchy dev reads the real mailbox through the instance as the machine key's person. Limits: Declare a connected IMAP mailbox, read-only: folders are opened with EXAMINE and fetched with BODY.PEEK, so nothing changes the mailbox or marks mail read. listFolders, folderStatus, scanMessages (oldest first from since or past a stored checkpoint, resumable), listMessages (newest first), searchMessages (newest first, a window at a time, so a page can be empty and not done) and getMessages (up to 25 refs, each message's cleaned text up to 256 KiB and its parts); stageAttachment stages one part, up to 20 MiB, as an Upload the action adopts with ctx.files.<store>.put, within the viewer's 16 staged uploads and 100 MiB. Pages hold 100 summaries; a ref from before a folder's UIDVALIDITY changed fails mailbox_reset; a refused password pauses the connection and calls fail auth_failed. 256 KiB of arguments, 8 MiB results and a 15-second service deadline bounded by the action's remaining time; two reads run at once per mailbox. Queries and mutations cannot use ctx.connections; IMAP reads are not live-query dependencies.
- Company repositories' CI and pull requests on GitHub. Entrypoints: `patchy/_generated/server.ts: ctx.connections`. Runs: Tier 2 actions. patchy dev reads the real repositories through the instance as the machine key's person. Limits: Declare a connected GitHub connection, read-only: a set of repositories on one account, each named by its name in the connection. repos.list and get, workflows.list, runs.list (newest first, filtered by branch, sha, workflow, event, status and created), runs.get, runs.jobs (the latest attempt's), jobs.log (the end of a job's log, at most 1 MiB, with truncated when its start was cut), commits.checks, pulls.list, pulls.get (with Patchy's review count, not GitHub's merge rule), pulls.files and pulls.reviews. A repository outside the connection fails not_found before GitHub is asked. Every list answers complete; runs reach GitHub's first 1,000, a pull request's files its first 3,000, lists without a cursor 100; limit 1–100 with a cursor. 16 KiB of arguments, 8 MiB results and a 15-second service deadline bounded by the action's remaining time. GitHub's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; GitHub reads are not live-query dependencies.
- Company Notion reads and writes. Entrypoints: `patchy/_generated/server.ts: ctx.connections`. Runs: Tier 2 actions. patchy dev reads the real workspace through the instance as the machine key's person and simulates writes. Limits: Declare a connected Notion workspace. <data source>.list and get, pages.markdown, search and people.list, typed from the snapshot: list takes eq, contains, range and orderBy by property name, ANDed, option names exact, null for an empty property, select for the properties it returns, and limit 1–100 with Notion's own cursor. Properties resolve by id, so a rename keeps reading; a selected property deleted or retyped fails shape_mismatch naming it, a data source no longer shared fails not_found naming it, and a list past Notion's 10,000th row fails offset_exhausted. get answers null for a row that's missing, unshared or another data source's; markdown keeps Notion's <unknown> tags and its truncated mark; people, relations and mentions Notion cuts at 25 are read whole within the call's deadline and bytes: a page whose values take longer ends at the rows read whole, its cursor right after them, so page on while the cursor isn't null; a first row that can't be read whole fails too_large naming the property, so select fewer columns, a page Notion can't say where it ended in time fails too_large naming the data source, so ask for a smaller limit, and rows that moved while a page was read fail source_unavailable, so try again. A Read and write connection adds <data source>.create, update, trash and restore, typed from the snapshot: each sets the properties it names whole, options by id from the snapshot only, and update, trash and restore refuse another data source's row. Writes notify people and run automations as an edit in Notion does, are never retried, and fail unknown_outcome when Notion may have saved one; read before writing again. 500 KB of arguments, 8 MiB results and a 15-second service deadline bounded by the action's remaining time. Notion's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; Notion reads are not live-query dependencies.

Postgres, PostHog, Pidgeon, Attio, IMAP and GitHub are the shipped company integrations, called from tier 2 actions. Pidgeon has no thread assignment, per-person read state, HTML, raw headers, attachment contents or sent attachments. Attio is read-only, with no notes, tasks, comments, meetings, emails, files, search, saved views or OR across attributes. IMAP is read-only, with no sending, moving, flagging or deleting, attachments past 20 MiB, attachments' text, raw source, server sort or threads, push, or reading without a viewer. GitHub is read-only, with no re-runs, merges, comments or labels, commit history, comparisons, file contents, issues, deployments, releases, pull request comments, earlier attempts' jobs, commit statuses, member list, webhooks or reading without a viewer.

### Helpers

- CSV text codec. Entrypoints: `patchy/csv`. Runs: Page and server import graphs; tier 1 and 2 pages and tier 2 handlers. Limits: Based on PapaParse with Patchy's own synchronous parse, records and stringify API. Parsing allows 10,000,000 input characters and 1,000,000 cells. Records reject duplicate headers and report wrong-width rows by physical line without padding. Stringify writes CRLF; formula protection is on by default, leaves numbers untouched and is not lossless.
- Keyboard shortcuts. Entrypoints: `patchy/hotkeys`. Runs: Page import graph; tier 1 and 2 Preact pages, in the hosted shell and patchy dev. Limits: Chords such as Mod+K and space-separated sequences such as G H, checked when the page typechecks. Mod is ⌘ on a Mac and Ctrl elsewhere; Patchy keeps Mod+Shift+K for its switcher, and the page never hears it. Hotkeys fire while their component is mounted; single keys wait while the viewer types in a field. HotkeyScope holds back the rest of the page's hotkeys for a dialog; useHotkeyList lists labelled hotkeys for a shortcuts sheet. Keys the browser keeps, such as Mod+T and Mod+W, never reach the page. A viewer who turns single-key shortcuts off stops page-wide hotkeys made only of typed characters, such as A, G H and ?; chords, named keys and hotkeys within an element still fire, and Mod+/ always opens a mounted HotkeySheet. Public patches keep theirs. window.name carries the setting and is Patchy's. Viewers can't rebind keys.

The SDK does not yet offer PDF generation, spreadsheets beyond CSV, time-zone arithmetic, phone parsing, component libraries, rich text, charts or HTML sanitisation.


## Moving tiers

Tier 1 is the default. It reaches only its own patch: its tables and files, the
viewer and routing, with live sync and sequential operations. Use tier 2 for
enforced rules, atomic writes (several rows at once, or a value such as a total
that several people change at once) or server-side work, and for anything
outside the patch: company connections, other patches' shared tables and stores,
and the member directory with its member columns. Below tier 2, `uses` declares
nothing: refresh, dev and publish refuse a declaration with `tier_mismatch`.
To depend on another patch, use tier 2: every table and store of a live
same-company patch the viewer can open can be read by the company's other tier 2
patches unless its patch opted it out with `shared: false`.

- To move from tier 1 to 2, set `tier: 2` in `patchy.config.ts`, create handler
  modules in `server/`, then run `pnpm patchy refresh`. It adds the exact
  `workerd` pin, config-bound `patchy/_generated/server.ts` and `patchy-server`.
  Run `pnpm typecheck`; the server-only client identifies every direct call to
  move into a handler. Use queries for reads, mutations for atomic owned-table
  writes and actions for files or integrations. Then add the connections, shared
  sources or members the handlers need. Publish with `--share company` if the
  patch is currently public.
- To move from tier 2 to 1, remove every `uses` declaration and member column,
  set `tier: 1`, remove `server/` and `agent/`, then run `pnpm patchy refresh`. It removes the `workerd` pin, generated `server.ts`
  and `patchy-server` skill. The server skill follows the tier; the members skill
  follows its declaration. Other installed skills stay sticky.
  Run `pnpm typecheck` and rewrite every `patchy.server.*` call it names.
  Tier 1 cannot retain handler-enforced rules or multi-operation transactions.
  Publishing or rolling back to a tier 1 version makes public sharing possible
  again; a local config edit alone does not change the served tier.

Refresh never migrates application source or rewrites `AGENTS.md`. Both moves
keep the same patch id and its data. The typecheck must pass before publishing.

## Source and import boundaries

`src/` owns the page.
On every tier, `index.html`'s `<title>` names the patch's browser tab; init starts
it from the patch's name, so give it the tool's name as people say it.
Put reusable company code in `helpers/`; page-only helpers
may stay under `src/`. `server/` contains tier 2 handler modules, and `agent/`
the tier 2 agent tools, which only people's agents call.
Importing a helper at runtime also imports its dependency
graph: a server import inside a helper leaks into the page. Keep shared helpers
browser-safe and use `import type` for server contracts.

Dev and publish check page and server graphs, not `package.json`. An unsupported runtime
import is local `import_refused`, exit 1; the message names the package, importer
and allowed entrypoints. Use the catalogue above, or write or copy the code into
the patch as your company's own code. `patchy/config` is for config execution,
not page runtime imports. Framework-free tier 1 pages still use the generated client.

## CSV import and export

`patchy/csv` is based on PapaParse. It has its own synchronous text API, not
PapaParse's options, and works in both page and server import graphs:

```ts
import { parse, records, stringify, CsvError } from "patchy/csv";

parse(text); // string[][]
records(text); // { headers: string[], records: Record<string, string>[],
//   errors: { line: number, expected: number, actual: number }[] }
stringify(rows, { formulaProtection: true }); // string
```

`parse` and `records` accept a leading BOM, CRLF or LF and quoted multiline
fields. Cells stay strings, with no trimming or type conversion. Only empty
physical lines are skipped; whitespace-only, quoted-empty and delimiter-only
rows remain. A final line terminator adds no extra row. `parse` preserves each
row's field count, including empty cells and uneven widths.
A closing quote must be followed immediately by a comma, line break or EOF.
Whitespace outside it is `invalid_quotes`; put intended whitespace inside the quotes.

`records` uses the first retained row as headers. Duplicate headers throw.
A wrong-width row is omitted from `records` and reported in `errors` with
its 1-based starting physical line, expected field count and actual field
count. Rows are never padded or truncated. Empty input returns empty headers,
records and errors.

Both parsers enforce 10,000,000 input characters and 1,000,000 cells while
parsing. Fatal failures throw `CsvError` with `code` and a 1-based physical
`line` when applicable. An unterminated quote fails the entire parse and
names the opening quote's physical line; no partial result is returned.
Limit errors carry `code: "limit_exceeded"`, `limitId` of `csv.characters`
or `csv.cells`, and `value` containing that limit's fixed bound.

`stringify(rows, options?)` accepts readonly rows of strings and numbers,
writes CRLF and quotes fields as needed. Formula protection defaults to
`true`: a text cell starting with `=`, `+`, `-`, `@`, a tab or a CR gets a
leading `'`. Numbers are untouched. This is not lossless; parsing protected
output preserves the added apostrophe. Use `{ formulaProtection: false }`
only when the export needs the original text rather than this protection.

## Generated downloads and printing

The generated client's `patchy.download(name, data): Promise<null>` accepts
`Blob`, `Uint8Array` or `ArrayBuffer` on tier 1 and 2 pages, including public
tier 1 patches. It is Core, separate from stored-file downloads in
`../patchy-files/SKILL.md`; it needs no file store.
Byte inputs are copied before transfer to the shell, so the caller can reuse
them after dismissal or download.

```ts
const csv = stringify([
  ["Name", "Balance"],
  ["Avery", -12]
]);
await patchy.download("balances.csv", new Blob([csv], { type: "text/csv" }));
```

The shell enforces 20 MiB of encoded bytes, not characters, and shows a
download card with the filename and size. The viewer must click Download
there; a claimed click inside the frame grants no permission. `Not now`
discards the offer and rejects with `invalid_request` and
`details.reason: "download_discarded"`. The promise waits for the viewer without
a runtime-call timeout. Resolution means browser handoff, not that the person
saved the file to disk. Closing or reloading loses pending files; closing the
client rejects pending calls with `unknown_outcome`. Show export success only
after the handoff.

`window.print()` works in the frame, including the browser's print-to-PDF.
The catalogue states which generation and formatting helpers the SDK does
not yet offer; those gaps are not prohibitions on company code.

## Description and look notices

`patchy.json.description` is the patch's published description; front-load what
the tool does. The purpose in `AGENTS.md` stays independent, and table/store
descriptions live in `patchy.config.ts`.

At refresh, new dev starts and fresh publish, a newer cloud description stamp
pulls that text into `patchy.json`, recording `descriptionSyncedAt`. Relay the
"The description was changed in the portal to '…'; check it" notice and check
the text; it quotes the replaced local text. A local edit leaves
the stamp unchanged. Publish sends the pulled text and records the returned stamp.
Repo publish requires a nonempty description of at most 500 normalized Unicode
code points. Use `pnpm patchy describe "<text>"` to update both cloud and repo
without publishing. `describe --clear` explicitly empties it; refill before publish.
`publish --description` and `--name` are file-only. Repo publishing takes the
description from `patchy.json` and the name from `patchy.config.ts`.

Refresh, new dev starts and publish also compare executed definitions with the
last generated manifest. If a table or store changed but its description did
not, check the reminder against what one row or object means, its keys and units.
Update its config description if needed. These notices do not stop commands;
under `--json` they are entries in `warnings`, including when a later step
fails. Relay them even on failure; a publish retry retains the saved notices.

A page uses the look when its source names `patchy/_generated/look.css` or
`logo.svg` on a line that isn't a comment; aliases and files nothing imports are
outside that rule. When refresh, add, remove or a new dev start brings in another
company look revision, such a page gets a notice: "Acme's look changed, rev 7 → 8
by Sam: darker green. Colours and fonts follow; to restyle this tool's
components, ask your agent to update it to the current look." After a restore it
names the restorer instead: "Acme's look changed, rev 8 → 7, restored by Ada:
rev 8 failed dark mode." Relay it, and
restyle components only when the person asks you to update the tool to the
current look. Publish never pulls a revision: it ships the repo's own and warns
when that isn't the company's current one. Run `pnpm patchy refresh` first if
the person wants the current look published.

## Discover before declaring

1. Run `pnpm patchy list --json` and choose candidate patches by description.
   `list patches` is identical and also includes connections. No match means
   "none you can use"; check `list --state retired --json` before concluding a
   tool does not exist.
2. Run `pnpm patchy list <patch> --json` for its cumulative tables, stores and
   reads across retained versions. Names and canonical ids work; a pasted URL
   resolves by its final path segment. Null `inventory` means unavailable,
   not an empty set.
3. Run `pnpm patchy list <patch> <table-or-store> --json` to inspect its
   definition, sharing and schema revision. These commands inspect metadata,
   never rows or file contents.
4. Choose a table or store marked `declarable: true`, then run
   `pnpm patchy add shared-table <patchId>/<table> --as <alias>` or
   `pnpm patchy add shared-store <patchId>/<store> --as <alias>` with the
   returned canonical id. Branch on `declarable` and `reason`, not the human
   `hint`. Ask the named owner about `not_shared`; `source_off` needs
   restoration before use.

`list` runs anywhere under the saved login and never reads `patchy.json`.
It uses normal instance selection, not the repo's binding; pass `--api-url`
when needed. `--state live|retired|all` defaults to `live` at all three patch
levels. Keep `--state retired` on a retired candidate's drill-down. Deleted
patches need their id and `--state all` at both detail levels, never a name.
An API `wrong_state` refusal is exit 2 with the actual state and flag guidance.
Its JSON failure includes the patch's actual `state` beside `code`.
`--mine` applies only to `list` and `list patches`; `--all` applies only to
`list connections`, not connection detail. Patch flags do not apply to
connections. Wrong-level flags are local errors, exit 1.
Every level accepts `--json`: the top merges `{ patches, connections }`;
all other levels print the wire body with no added `ok` wrapper.

For a company connection, run `pnpm patchy list connections`, then
`pnpm patchy list connections <integration>/<handle>` for its snapshot and
`takenAt`: a Postgres schema, a PostHog project's events and properties, a Pidgeon inbox and its labels, an Attio workspace's objects and lists, an IMAP mailbox and its folders, a GitHub account and its repositories, or a Notion workspace's shared data sources and properties.
`list connections --all` adds offered integrations. A null snapshot is
unavailable, not an empty source. Only connected entries carry an `add` hint;
disconnected entries point to `/settings/integrations`. Discovery grants no access.
An admin can set a connection to block guests on its page: a patch that declares
it is closed to its guests while that's on, and publishing to a patch with guests
says so in `warnings` without failing.
An admin can also let only selected teams build with a connection. Discovery and
`add` list only the connections you can build with; a patch declares one only while
its owner is on one of its teams, and every call checks the owner again. Anyone who
can open the patch uses the connection through its handlers, so publish and share
warn when the patch reaches people who aren't on its teams.

## Commands and ownership

- `pnpm patchy add postgres/<handle> --as sales`, `pnpm patchy add posthog/<handle> --as analytics`, `pnpm patchy add pidgeon/<handle> --as inbox`, `pnpm patchy add attio/<handle> --as crm`, `pnpm patchy add imap/<handle> --as mail`, `pnpm patchy add github/<handle> --as repos` or `pnpm patchy add shared-table <patchId>/<table> --as contacts` edits `uses` and generates its client, context, fixture stub (none for PostHog, Pidgeon, Attio, IMAP or GitHub) and skill. Choose the target through discovery above. `add postgres` and `add posthog` choose that integration's sole connected connection; with several they list choices from `list connections` and stop. Connection setup belongs to an admin at `/settings/integrations`; keep credentials out of the repo and transcript.
- `pnpm patchy add notion/<handle> --as tasks` adds the Notion declaration, client, schema context and `../patchy-notion/SKILL.md`. Use the generated client from a Tier 2 action.
- `pnpm patchy remove sales` reverses the declaration and its generated output, and removes its declaration skill when no declaration of that kind remains. It leaves the fixture for you and says so.
- An uneditable `uses` expression fails with its exact source line and, for add, the exact literal declaration line to insert. Either make `uses` an explicit object literal while preserving its meaning and retry, or add the declaration yourself and run `pnpm patchy refresh`. Do not bypass the refusal by editing generated metadata.
- `pnpm patchy refresh` fetches one release, updates the managed pins and installs if needed, re-execs that CLI, executes config, generates, and activates the managed set transactionally. Failure retains the previous set. It refreshes every present skill and adds config-implied skills. `patchy-server` follows the tier and `patchy-members` follows its declaration; other installed skills stay sticky. A present skill this release doesn't ship is removed, so no stale instructions remain; refresh and a new `pnpm patchy dev` start name each skill they remove in `warnings`. It announces newly recorded SDK capabilities with their entrypoints, where they run and limits; `--json` returns them in `addedCapabilities`. Older repos record the full catalogue once, and an unchanged refresh returns an empty list. A refresh that moves the repo across releases also lists, in `warnings`, each change in them that can make an existing patch build or behave differently, as `Changed in <version>: …`; check the patch against each before publishing. Last, on this machine's own instance (no `PATCHY_STATE_DIR`, no worktree `.local/dev/env`, and the instance saved in `~/.patchy` is this repo's), refresh brings the machine's global CLI and skill to the instance's release by running the instance's installer for an older install under `~/.patchy/cli`; `--json` returns `globalCli: { from, to, skill }` when they moved, `to` being the version installed. A failed update, or a global skill from an install that predates `~/.patchy/cli`, is a `warnings` line with the install line; the refresh still succeeds. A refresh started by a pinned CLI from before this check skips it; the next refresh checks.
- Every command accepts `--json`: success is one stdout document; failure is `{ ok: false, error, kind, code?, state?, owner?, dependants?, sources?, purgeAt?, reason?, feedbackHint?, warnings? }` on stderr. Inspect and relay `warnings` even on failure. `feedbackHint` appears only when Patchy itself may be at fault, and offers `patchy feedback`. Exit 1 is locally fixable, 2 an instance refusal, 3 no usable answer, 130 interrupted. Branch on a returned `code`, not prose. Missing key: `Run: patchy login`; relay the login URL and code to the person.
- Repo publish sends this repo with the bundle, and the version keeps it: every file except what `.gitignore` excludes, `.git`, `node_modules`, `.patchy/`, `patchy/_generated/`, `.agents/skills/patchy-*/`, `.env`, `.env.*` and `.DS_Store`. Anyone in the company who can open the patch can copy it with `patchy pull`, so no secret belongs in the repo. More than 2,000 files or 10 MiB is local `too_large`, naming the largest top-level entries; add what the patch doesn't need to `.gitignore`. Publish warns past 80% of either limit. Symlinks are left out with a warning. Untracked files go too: the snapshot is the folder on disk, not git's index.
- Keep what builds, runs and maintains the patch: its source, `AGENTS.md` and other instructions, fixtures, and the docs the patch needs. Research inputs, QA output such as screenshots and reports, and bulky source material stay out: put them outside the repo or in `.gitignore`.
- `pnpm patchy publish --dry-run` checks the release, TypeScript, version, description and repo snapshot without building or sending; publish still runs the build. It lists what the version would keep, top-level entries with files and bytes, warns near the limits, refuses as publish would over them and for the version, the installed release, TypeScript or a missing description, and writes nothing.
- Repo publish sends `patchy.json`'s `version`; when someone published a newer version since this copy was pulled or last published, it refuses with `behind`, naming that version and who published it. Pull it into a new folder and make the change there, or publish with `--allow-behind` once the person agrees to replace the newer work. `--force` does not override it. A repo that names a `patch` but no `version`, last published by an older CLI, is refused locally with `unknown_base_version` for the same two choices; publishing with `--allow-behind` records a version, so it's needed once.
- A first publish is Company-wide unless the person specifies another audience. `--share company|public`, or `--share teams` with a `--team <name>` for each team, sends the whole audience, so `share company` opens a team patch to the company; `pnpm patchy audiences --json` lists the company's teams. Do not invent or create teams while publishing. Named guests receive access per patch with `share --add`; only existing active Patchy accounts can become guests. Later publication keeps its audience and requires ownership and current access. `owner_access_lost` means ask an admin to restore the owner's team access or reassign the patch, not publish a new one. Report the returned `audience`, which names the teams, not `scope` alone, and relay a warning that the audience reaches people its shared sources or team-only connections don't.
- Repo publish writes its returned id, version number and description sync stamp into `patchy.json`. Preserve `.patchy/publish/` after interruption or failed writes and rerun as the same owning user; recovery precedes release checks and rebuilding. Untargeted `share`, `retire`, `delete --yes`, `restore`, `rollback <n>` and `describe` use that id. Keep it on `not_owner`, `patch_retired` or `patch_deleted`; arrange reassignment or restoration. Only a gone patch's 404 calls for removing `patch` when intentionally starting a new patch.
- `pnpm patchy share --add <email>` shares the published patch with a guest: someone at another company, who opens it as themselves with their own Patchy account. It applies at once and sends nothing, so pass on the returned `address`. `--list` returns its guests as `{ userId, name, email, company: { name }, grantedAt }`, and `--remove <email-or-user-id>` stops sharing with one, answering `removed: false` for someone who wasn't a guest. Adding a current guest changes nothing; adding a removed one brings them back. Pass exactly one of a scope, `--add`, `--remove` or `--list`; any other mix is local, exit 1. Only the owner can, through any of their machine tokens; in the portal an admin can too. `--add` refuses, exit 2, with `not_on_patchy` when the email has no active Patchy account, `already_member` for someone in the patch's own company, `wrong_state` for a retired or deleted patch, and `guests_unavailable` when guests can't open the current version. Its `reason` names the source: `{ code: "tier", tier }`, `{ code: "shared_source", kind, alias }` for another patch's shared table or store, or `{ code: "connection_blocked", integration, handle }` for a connection an admin blocked guests from. Branch on `reason.code`, not the text.
- Retire and delete from live refuse with `has_dependants`; restore with unavailable sources refuses with `sources_off`. Relay the list and ask the person you are working for before forcing. `--force` accepts breakage, including an unshare at publish; `--yes` only confirms deletion. Delete keeps everything for 30 days until `purgeAt`, retire indefinitely. Rollback changes only the live served version, not data, sharing, description or name.
- `pnpm patchy logs [--failed]` prints a page of the published patch's log, newest first, for its owner and admins; `patchy-server` says how to debug from it. Continue with `--before <next>`.
- When Patchy itself can't do what the person needs, or gets something wrong, follow Requests and feedback in the global `patchy` skill, or in `node_modules/patchy/global-skill/SKILL.md` where that skill isn't installed.
- `pnpm patchy dev status`, `stop`, `logs` and `reset` inspect or control this repo and instance only. `reset` stops and wipes disposable local state without changing published resources; start again afterwards to fetch the published inventory. `--foreground` stays attached and streams logs; interrupting a session it started stops it. On `release_mismatch`, run `pnpm patchy refresh`; an existing session is not killed by an upgrade.

Managed generation files are exactly the `patchy` pin and tier 2's `workerd` pin, `patchy/_generated/`, `.agents/skills/patchy-*/`, missing fixture stubs, the lockfile through installation, `workerd: false` under `allowBuilds` in `pnpm-workspace.yaml` and one `uses` edit for add/remove. Refresh owns pin changes and the generated server module list, and removes stale generated context files. Adding, deleting or renaming a server module requires refresh; publish refuses a stale list with `stale_generated`. Description sync separately updates `patchy.json`; pulled text remains there if a later step fails, with its notice in the failure. Never manually edit `_generated/`, the managed skills or revision stamps. The CLI writes `manifest.json` from local config execution; the instance returns finished files and resolved declaration stamps, never executable config. `AGENTS.md`, `CLAUDE.md`, application source and existing fixtures remain yours after initialization.

Commit config, `patchy.json` with its description and sync stamp, generated output, skills, fixtures and lockfile. Keep personal credentials outside the repo. `.patchy/`, `node_modules/` and `dist/` are ignored. Deleting `.patchy/` destroys local rows and files; it is not an innocuous cache cleanup.

## Toolchain

TypeScript, Vite, `vite-plugin-singlefile` and `@types/node` belong to the repo; refresh never rewrites them. This release accepts:

| Package                  | Accepted   | Tested against |
| ------------------------ | ---------- | -------------- |
| `typescript`             | `^7.0.2`   | 7.0.2          |
| `vite`                   | `^8.3.0`   | 8.4.0          |
| `vite-plugin-singlefile` | `^2.3.3`   | 2.3.4          |
| `@types/node`            | `^22.19.0` | 22.20.7        |

Publish refuses an installed TypeScript, Vite or single-file plugin outside its range with local `toolchain_unsupported`, exit 1. Dev refuses Vite and the plugin but runs TypeScript 6 with a warning; refresh only warns, naming each upgrade. Run the command in the message, then retry. `@types/node` isn't checked; new repos start on its range.

typescript-eslint can't run beside TypeScript 7, so a repo that lints with ESLint moves to Oxlint, which new repos use. Run `pnpm remove eslint typescript-eslint eslint-plugin-react-hooks` and `pnpm add --save-dev 'oxlint@^1.90.0'`, set the `lint` script to `oxlint`, delete `eslint.config.js`, and write the `.oxlintrc.json` in `../patchy-preact/SKILL.md`, keeping any rules of the repo's own. Publish doesn't check the linter.

## Data boundary

Development uses local PGlite data and agent-authored fixtures. Only metadata and published inventory come from the instance, never production rows or files, except PostHog, Pidgeon, Attio, IMAP, GitHub and Notion: they have no fixture, and dev reads the real connected source through the instance as the publishing key's person, each read logged on the connection as a Dev call. Nothing is written: Pidgeon's sends, replies and triage and Notion's writes are simulated in dev and never sent. Fill each declaration's fixture stub with invented local `INSERT` statements matching its header; views are synthetic local tables. Missing fixtures are not permission to query production. Owned-table example rows are inserted through the local generated client, not a cloud data dump.

New starts bind the primary viewer from the publishing key's `/api/me` identity and refresh declaration metadata. Tiers 1 and 2 also mount a fixed non-admin colleague. `dev.log` records viewer, handler, outcome, milliseconds, `ctx.log` output and each thrown error's message and stack. Starting with `--json` records full wide events and invocation JSON; `dev logs --json` returns `{ ok, log, text }`. No local runtime log rows, PostHog event delivery or connection keyring are used; PostHog reads are logged on the instance. Before the first publish, schema changes recreate local data. Afterwards, the published inventory is the baseline: additive changes preserve rows, and changes publish would refuse are refused locally with the same object/change/fix. A local-only schema incompatible with an otherwise valid config can be recreated.

Simulated integration writes check the generated snapshot's access as of dev start. Restart `patchy dev` if an admin changed access. If access was lowered while dev runs, simulation can still succeed where a published call will refuse. On a failed published integration write, read `details.applied`: `false` means nothing changed; `"unknown"` means it may have, so follow the integration's recovery instructions.

`patchy dev` runs the same handler engine and callback path as production.
It does not reproduce production scheduling, operating capacity or containment. A handler
that spins forever times out, and a health check restarts the dev engine, which
can interrupt other calls in flight. Contract limits still apply; production
operating capacity does not. PGlite is not evidence for hosted `busy` or
`write_conflict` behavior. Tier 2 reads invented shared and Postgres fixtures
through `ctx.shared` and `ctx.connections`; PostHog, Pidgeon, Attio, IMAP, GitHub and Notion actions read
the real connected source through the instance, as the publishing key's
person for either viewer.

On tier 1, every readable row is available to every admitted viewer, including guests from other companies the patch is shared with, and owned-table and file writes act as the viewer. A guest's `me()` names them in the patch's company with `guest: true` and `admin: false`. A tier 1 guest writes all of the patch's own data; when guests mustn't, use tier 2, where a guest starts only the handlers marked `guest: true`, as `../patchy-server/SKILL.md` says. UI filters and `me()` are not row-level authorization or a place to hide secrets. Tier 2 puts enforced rules in handlers; owned resources act as the patch, while company data is authorized as the initiating viewer. Writes are logged for company admins. Shared tables, Postgres, PostHog, Attio, IMAP and GitHub are read-only, checked against live source access; an Attio connection reads everything its workspace key reads, an IMAP connection the whole mailbox, and a GitHub connection its repositories' runs, logs and pull requests, for every viewer. A Pidgeon connection that may send replies, sends and triages as its inbox, for the viewer. A Notion connection reads what is shared with its bot and, where an admin allowed Read and write, creates, updates, trashes and restores rows as that bot, for the viewer; `patchy dev` simulates those writes. A public tier 1 patch reaches no data: `me()` returns null, and tables and files return `not_available_on_public` for everyone. Tier 2 cannot be public.

## Presence and live screens

Patchy owns presence through each document's stream, including reconnect and
access-loss notices. Keep presence out of patch tables and heartbeat code.
Render from the subscription's latest result rather than copying mutation
replies into a second query-state cache. Tier 1 table subscriptions and tier 2
query subscriptions use the same document stream in
local dev and hosted company pages. Read `patchy-server` for handler and
subscription limits.

## Links to other sites

Write a link as a plain `<a href="https://…">`; `target` changes nothing. When
the viewer clicks it, Patchy shows them the address in its own dialog and opens
a new tab if they agree. They can choose Always for that site in this patch.
From a button or other handler, call the generated client's
`patchy.openLink(url)` during the viewer's click:

```tsx
<a href={lead.postUrl}>Open post</a>
<button type="button" onClick={() => patchy.openLink(lead.postUrl)}>Open post</button>
```

`openLink` returns nothing and the page never learns whether the tab opened.
Only http(s) addresses on other sites are offered, and only right after a
click or key press, so a link can't be opened on load or from a timer.
`window.open()` and assigning `location` don't work in the frame; `patchy dev`
logs a warning in `dev.log` for each, and publish lists them in `warnings`.

## Tier 1 constraints

A tier 1 patch acts as the viewer only through Patchy and never holds their login. Use the generated client through the shell's broker; there is no direct runtime HTTP access from a frame.

- No outbound fetches, external scripts, styles or assets. Bundle code and styles into one HTML file; use embedded data or blob URLs for images, fonts and media. Outside systems, other patches and the member directory are tier 2's.
- No client storage: `localStorage`, IndexedDB and cookies are unavailable. Save durable state in declared tables and file stores; keep transient UI state in memory.
- No popups (`window.open` does nothing), top navigation, in-frame downloads or workers. For another site, see Links to other sites above. Shell-mediated routing and downloads belong to the broker; do not invent unsupported client methods or navigate around the sandbox. Address segments beginning with `~` belong to Patchy.
- Native form submission is blocked, including its `submit` event. Use `type="button"` click handlers and an Enter hotkey within each input, `useHotkey("Enter", save, { within: field })` from `patchy/hotkeys`, calling the generated client. `reportValidity()` still checks fields; `patchy-look` says how a failing one shows as invalid.
- No camera, microphone or geolocation. Clipboard writes must be user-triggered and have a visible failure state.
- Access loss is not a broken patch. The shell owns notices for `access_denied`, `session_expired` and `principal_changed`; a changed session needs a fresh page under the new identity. Once the patch is company-only again, a page opened while it was public gets `principal_changed` (a member or guest) or `session_expired` (signed out) with no notice; show the refusal. A reload checks access again, as any company link does. Never swallow these into an empty success result.
- `unknown_outcome` means a request left without a reply. Never automatically replay a mutation. Reconcile by reading before offering a deliberate retry.

Use bounded pages, not fetch-everything browser filtering. Respect `too_large`, `rate_limited`, `limit_exceeded`, `too_many_requests` and `busy` rather than fanning out more calls. Automatic retries back off, honour `retryAfter` and stop after a few tries; access loss and `not_available_on_public` end them at once. The frame allows 32 outstanding requests or 64 MiB held, not 32 simultaneous company operations. By default each company has 4 database connections per host replica, with at most 32 waiters for at most 1 second inside the call's deadline; contention returns `busy`. Company admission defaults to 100 calls/second with a burst of 200 and returns `limit_exceeded`. Respect `retryAfter`; company operating bounds may have overrides. The viewer limit is 300 calls per patch per minute. The tier 1 HTML bundle cap is 10 MiB; table, file and Postgres skills describe their own bounds. Tier 2 action and re-run concurrency bounds are in `patchy-server`.
