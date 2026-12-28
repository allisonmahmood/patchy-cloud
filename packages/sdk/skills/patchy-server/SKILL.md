---
name: patchy-server
description: "Build tier 2 queries, mutations and actions; type helpers, handle refusals and mutation retries, and render subscribed results."
---

# Server handlers

Start with `patchy init <dir> --tier 2 --purpose "<purpose>"`. It installs the
Preact page, a starter `server/` module, config-bound generated builders and
the exact `workerd` managed pin with install scripts disabled. Inside the repo,
use `pnpm patchy`; read `patchy-loop` for changing an existing repo's tier.

Run `pnpm patchy dev --json` and open `url` as the machine user,
`colleagueUrl` as a fixed non-admin colleague and `guestUrl` as the patch's
guest from another company. All three share disposable local data.
Queries, mutations, actions and subscriptions use the production handler engine
and callback gateway. `server/` saves atomically rebind without reloading the page;
new modules log a reminder to refresh types. Calls and nested calls in flight
finish on the old binding. Subscriptions rerun on the new one, discard crossing
results and end permanently if a handler is removed or its arguments no longer fit.
Failed builds retain the last good binding. `src/` saves still reload the shell.
`patchy-loop` says what dev does not reproduce of production.

Fill `fixtures/shared-<alias>.sql` and `fixtures/postgres-<handle>.sql` with invented
rows for `ctx.shared` tables and Postgres `ctx.connections`, and put invented shared
files in `fixtures/shared-<alias>/`; restart after fixture or config edits. PostHog,
Pidgeon, Attio, IMAP, GitHub and Notion have no fixture: `patchy-loop` says what dev reads, and
`../patchy-pidgeon/SKILL.md` and `../patchy-email/SKILL.md` that dev simulates their emails.
Read `dev.log` for each call's viewer, handler, outcome and milliseconds, `ctx.log`
output, each thrown error's message and stack, which browsers never receive, and
each simulated write, an email's with its recipients and subject.
Starting with `--json` records full wide events, invocation JSON and simulated
writes; `dev logs --json` returns `{ ok, log, text }`.

When someone says a published patch is broken, read its log before guessing:
`pnpm patchy logs --failed --json`, or without `--failed` to see what led up to
it. Each entry gives the version, handler, outcome and code, who made the call
and any agent they called through, the correlation id a browser's failure shows, its `ctx.log` lines with a
thrown error's message and stack, and the steps it made, including writes that
succeeded before it failed. Stacks point into the minified bundle, so the
message is the clue. Pages hold up to 25 entries; continue with
`--before <next>` and filter with jq. Only the owner and admins can read it.
Reproduce the failure in `patchy dev` with fixtures, fix it, publish, and check
the log for new entries.

Publish builds HTML and a closed server module, records handler descriptors
and SDK imports, and sends both artifacts. The instance re-derives descriptors
from the stored bytes in a throwaway process. Mismatch, top-level throw,
unfinished initialization or unresolved imports return `invalid_manifest`,
exit 2. Keep module initialization bounded and side-effect-free.
`server/` below tier 2 is `tier_mismatch`; zero handlers publishes with a warning.
After adding, removing or renaming a server module, run `pnpm patchy refresh`.
Refresh alone regenerates the module list; publish refuses a stale list with
`stale_generated`. Renaming an export within an existing module changes its
type-only contract without requiring a new module list.

Tier 2 is company-only. Publishing to a public patch needs `--share company`;
public sharing is `tier2_not_public`. Older tier 1 pages lose direct operations
while tier 2 is served, with `server_required` and a reload notice. A rollback
to tier 1 reopens those pages' operations; tier 2 pages always use handlers.

## Define the contract

Export handlers from `server/<module>.ts`, one directory level deep. Each export
must be a `query`, `mutation` or `action`; its name is `<module>.<export>`.
Every export is callable from the page, by any colleague who can open the patch
and with any arguments that fit its schema: there are no private handlers, and
`ctx.run` reaches only exports. Keep reusable company code in `helpers/`,
outside handler discovery. Each builder takes
`{ description?, guest?, args, result, errors?, handler }`, and `action` also
takes `readOnly: true`. `guest: true` lets the patch's guests start the
handler; see **Guests**. `args` is a field map; `result` is one descriptor. The
handler receives `(ctx, args)`. With the `notes` table `patchy-tables` defines:

```ts
// server/notes.ts
import type { Id } from "patchy/config";
import { HandlerError, mutation, query, t } from "../patchy/_generated/server.js";

export const open = query({
  args: { cursor: t.nullable(t.text()) },
  result: t.object({ rows: t.array(t.row("notes")), cursor: t.nullable(t.text()) }),
  handler: (ctx, args) =>
    ctx.tables.notes.list({
      index: "byDone",
      eq: { done: false },
      order: "desc",
      limit: 50,
      ...(args.cursor === null ? {} : { cursor: args.cursor })
    })
});

export const finish = mutation({
  args: { id: t.text() },
  result: t.row("notes"),
  errors: ["missing", "already_done"],
  handler: async (ctx, args) => {
    const id = args.id as Id<"notes">;
    const note = await ctx.tables.notes.get(id);
    if (note === null) throw new HandlerError("missing");
    if (note.done) throw new HandlerError("already_done", { since: note.updatedAt });
    return ctx.tables.notes.update(id, { done: true });
  }
});
```

The generated builders bind the config's table types. The same module exports
`QueryContext`, `MutationContext`, `ActionContext` and `ReadOnlyActionContext`
for a helper to accept, without repeating generics.
A type-only import of the server modules gives the page its handler names and
arguments; renaming a handler breaks callers at compile time. Helpers a page
imports stay browser-safe, as `patchy-loop` says.

Scalar descriptors are `t.text()`, `t.integer()`, `t.number()`, `t.boolean()`,
`t.timestamp()` and `t.json()`. Compose them with `t.object(fields)`,
`t.array(element)`, `t.enum(values)` and `t.nullable(value)`. `t.row("table")`
validates the full row, including its columns and system fields, not just its id.
Results are readonly. A row id argument is `t.text()`, a plain `string`; table
methods take `Id<"table">`, a branded string type that `patchy/config` exports,
so a `string` reaches them only through a cast such as `as Id<"table">`.

A handler's `description` says what it does, and any handler value takes
`.describe(text)`, such as `t.text().describe("The customer's legal name.")`.
Every description is nonblank and at most 2,000 characters; the build refuses
others with `invalid_manifest`, naming the file, the handler and the fix. When
`t.nullable(value)` and its value are both described, the outer description
wins. Table columns take no `.describe()`: the types and config execution refuse
it, and the table's description covers its columns.

An argument field's `.optional()` permits an omitted key. It does not permit
null; use `t.nullable(...)` for null. A table column's `.optional()` instead means
nullable. `.default()`, `t.ref()` and `t.member()` remain table-only.
`t.fileHandle()` is results-only. `t.upload()` is allowed only in action arguments.

## Choose a kind

- A query reads owned tables, declared shared tables, and owned or shared file
  metadata. `ctx.tables` is read-only; `ctx.files.<store>` and shared store
  aliases under `ctx.shared` have `list` and `stat`, not byte reads.
  `stat` returns metadata or null; every metadata entry includes `handle`.
  Read only what the screen needs, using filters and bounded pages.
- An action reads and writes owned tables, reads shared tables, reaches declared
  connections and reads or writes file bytes. `ctx.files.<store>.put(name, bytes,
options?)` accepts `Uint8Array`, `ArrayBuffer` or `Blob`; `put(name, upload)`
  adopts a staged Upload without copying bytes. `get(name)` returns bytes and
  `delete(name)` removes the object. Shared stores expose `list`, `stat` and `get`, with no writes;
  read `../patchy-shared-stores/SKILL.md` for their access and fixture contract.
- A mutation reads and writes owned tables in one atomic transaction. It cannot
  read file metadata. Use queries for file lists and metadata, and actions for
  file bytes, integrations and `ctx.run`.
- A read-only action is an action declared `readOnly: true`. Its
  `ReadOnlyActionContext` keeps an action's reads and drops its writes:
  `ctx.viewer`, `ctx.log`, declared `ctx.members`, table `get`, `getMany` and
  `list`, shared reads, file `list`, `stat` and `get`, `ctx.connections`, and
  `ctx.run` for queries only. A write is a type error, and Patchy refuses one
  forced past the types with `access_denied`. Only actions take the flag.

On a failed integration write, read `details.applied`: `false` means nothing changed; `"unknown"` means it may have. Follow that integration's recovery instructions, keeping the same Pidgeon draft key for the same email.

Queries and read-only actions are reads; every other mutation or action is a
change, even one that writes nothing. So Postgres, PostHog, Pidgeon, Attio, IMAP, GitHub and
Notion reads count as reads only from a read-only action, and a read-only action can't reply,
send or triage through Pidgeon or add, change or trash Notion rows.

All three kinds expose `ctx.members`, the company's member directory, once
`pnpm patchy add members` declares `uses.members`. The command also installs
`../patchy-members/SKILL.md`, absent until then: candidates, member columns and
resolving stored user ids to current names. Only queries track directory
dependencies. Directory reads use the platform database, outside the query's
company-database snapshot.

`ctx.viewer` is never null. It is the `Me` a page's `me()` returns:
`{ user: { id, name, email }, company: { id, handle, name }, admin: boolean, guest?: true }`.
Owned resources act as the patch, company data as the viewer. Server code holds
no credential and has no direct network path; reach outside systems through declared company integrations in actions.
Handler memory is not durable state, and handlers cannot schedule background work.

### Guests

A patch can be shared with people at other companies, its guests. A guest's
page starts only the handlers marked `guest: true`, queries, mutations and
actions alike, live queries included; any other refuses them with
`access_denied`. The mark controls entry: what a marked action reaches through
`ctx.run` follows the usual rules. `ctx.viewer` is the guest themselves, with
their own user, the patch's company, `admin: false` and `guest: true`, so a
handler checks it wherever the record or the change depends on who called.
Agent tools never take guests. A version that declares another patch's shared
table or store, or a connection an admin set to block guests, is closed to its
guests; their grants stay, and a publish that closes it to them succeeds with a
`warnings` entry saying why. On tier 1 a guest writes all of the
patch's own tables and files, as a colleague does, so use tier 2 with marked
handlers when guests mustn't write everything.

### Query snapshots and live access

A query with declared owned tables, file stores, shared tables or shared stores
uses one read-only `REPEATABLE READ` company transaction on one connection.
All its table and file-metadata callbacks reuse that snapshot, including shared
source data reads. A concurrent write cannot make two reads within the run disagree.
The query's 3 s deadline includes any bounded connection wait; cancellation
starts at that deadline, and a guest still running at 4 s is killed.

The data snapshot does not freeze authority. `ctx.shared.<alias>` rechecks the
viewer's current access on every callback. An unshare or source access loss can
refuse a later callback even if an earlier read succeeded in the same query.
Handle that refusal rather than serving an earlier value as current data.

Queries have no `ctx.connections`. Company Postgres, PostHog, Pidgeon, Attio, IMAP, GitHub and
Notion calls belong in actions, not subscribed queries. The host enforces this kind rule, even
if code bypasses the TypeScript context. A Pidgeon send takes the draft key the
page made for that email, passed in the action's arguments; read
`../patchy-pidgeon/SKILL.md`. Attio's reads are in `../patchy-attio/SKILL.md`, and a
mailbox's in `../patchy-email/SKILL.md`.

### Atomic mutations

A mutation uses one host-owned `SERIALIZABLE` company transaction. Reads see
its earlier writes, including writes to other owned tables. Patchy commits only
after validating the handler result; a throw or invalid result rolls back the
attempt. Its 5 s deadline includes connection wait, all attempts and settlement,
not 5 s per attempt. A guest still running at 6 s is killed.

On a serialization conflict, Patchy reruns the entire handler in a fresh
transaction, up to three attempts within that deadline. Treat handler memory,
time and randomness as non-authoritative. Aborted attempts leave no writes.
Repeated mutation `write_conflict` means redesign the contended write, for example by
reducing how many rows one mutation touches. `busy` means wait for capacity,
respecting `retryAfter`; it is not a serialization conflict.

Every mutation call gets a fresh key bound to its handler, loaded version,
viewer and argument snapshot. If its outcome is unknown, use the error's
`retry()` to send that same key and arguments. A committed key returns the stored
result without running the handler again. Calling the handler afresh creates
another mutation and can duplicate a committed write. Retry within 24 hours;
an expired key is refused even after its stored result has been swept.
Check `isPatchyError(error, "unknown_outcome") && error.retry` before offering
that action. A `retry()` refused before it runs, as with `busy` or
`rate_limited`, settles nothing and its error has no `retry`: the first error's
`retry` still sends the same key. An action or tier 1 write can also have an
unknown outcome, but does not have a safe mutation retry.

### Actions and nested handlers

An action has 60 s and no transaction around its callbacks or external effects.
A guest still running at 61 s is killed. `ctx.connections.<alias>` uses the
declared integration as the viewer and rechecks access on every callback,
including that the patch's owner can still build with the connection.
Each integration call has at most 15 s, or the action's remaining budget if
shorter. A disconnected connection can refuse the next call after an earlier
call succeeded.

Use typed `ctx.run.<module>.<handler>(args)` to call a sibling query or mutation
from an action. Each child has its own invocation row and parent link. A query
retains its own snapshot; a mutation owns its own transaction and host-minted
key. Its deadline is the lesser of its kind's budget and the parent's remaining
budget. The host refuses action targets. A child's key resolves its commit
uncertainty; it never makes replaying the parent action safe.

Process bulk work in bounded batches. An action is never replayed, and a failure
does not undo its completed writes. Each table write an action makes commits on
its own, so a check and the write after it are not one step; a `ctx.run`
mutation is. A file put followed by a table write is not atomic. A refused
callback throws inside the handler with Patchy's `code`; `unknown_outcome` from
a write or a `ctx.run` mutation means it may have committed, so cleanup that
runs on every error can delete what a saved row points to. Report partial
progress rather than rerunning the whole batch blindly.

`ctx.log(message, details?)` writes lines on the invocation's row, up to 32 KiB
per invocation. Exceeding it is `limit_exceeded`, not silent truncation. The log
records attribution and outcomes, not an access audit.

### Return selected files

Return a metadata entry's `handle` using `t.fileHandle()` in the result schema,
including results from nested `ctx.run` queries. The page uses
`patchy.files.url(handle)` for a frame-local blob URL,
`patchy.files.download(handle, filename?)` for a shell download, or
`useFileUrl(handle)` from `patchy/preact` for an image with `{ url, error }`.
The hook drops stale images on failure and releases its URL on unmount.
`url` and the hook fetch the file's whole bytes into the frame, each a call
against the viewer's 300 a minute and the frame's 32 outstanding. One
`list({ prefix })` returns a page of entries with their handles in a single
callback; a `stat` per row is a callback per row, 8 at a time, inside the
query's 3 s.

`t.fileHandle()` belongs only in results, never arguments or stored columns: a
row keeps the file's name, and a query mints the handle from it for the viewer.
`../patchy-files/SKILL.md` has what a handle binds, how a selection is cut off,
redemption refusals and file limits.

### Adopt staged uploads

Declare the argument as `t.upload()`, including inside objects or arrays; only
actions take one. The handler reads `upload.size`, the measured byte length, and
`upload.contentType`, a claim rather than proof of format, then adopts it once
with `await ctx.files.<store>.put(name, upload)`. `../patchy-files/SKILL.md` has
staging and discard on the page, the bounds, and what a failed write after
adoption leaves behind.

## Results and failures

Declare business error codes in `errors`, then throw `new HandlerError(code,
details?)`. Its `message` is the code itself, never a sentence; `details` is
JSON the page and agents receive. The generated client exports
`isHandlerError(error, code)`, narrowing declared codes, and `isPatchyError`
beside `patchy`; `patchy-preact` shows a page telling them apart. An undeclared
code or an invalid result becomes `handler_failed`, and so does anything else a
handler throws, a plain `Error` included, except Patchy's own refusals, which
keep their codes. The page gets only "The handler failed. Use the correlation
id to find its log.", an agent the same with the correlation id, and the thrown
message stays in the patch's log.
Patchy's refusals have `source: "patchy"`; business errors have
`source: "handler"`. Keep them separate.

Arguments are limited to 1 MiB of encoded JSON. Query and action results are
limited to 8 MiB; mutation results are limited to 64 KiB.
Oversized arguments are `too_large`; an oversized result or result-schema
violation is `handler_failed`.

The client retries a lost query reply once with the same arguments. It uses the
loaded version's served handler kind, not page-side imports or handler names.
A delivered refusal, including `unknown_outcome`, `busy`, `handler_timeout` or
a declared business error, is not a lost reply and is not retried. Actions are
never replayed.

`write_conflict` confirms that the mutation did not commit. `handler_timeout`
also requires confirmed non-commit; unresolved cancellation or commit remains
`unknown_outcome`. Closing the page does not cancel admitted work. Patchy
settles it under its original deadline and records the actual outcome.

Company call-rate admission returns `limit_exceeded`; connection or execution
capacity returns `busy`. Respect the supplied `retryAfter` before a new attempt.
Disable submit controls while a call is pending. For an action's lost reply,
inspect the resulting state before deciding which remaining steps to perform.

## Bound concurrent work

The 32 outstanding requests per frame are not a company execution allowance.
Default company bounds, counted per host replica, can refuse work earlier:

- 4 company database connections, shared by both tiers; at most 32 queued
  acquisitions wait up to 1 second within the caller's deadline, then `busy`.
- 8 actions in flight per company and 2 per viewer per patch, then `busy`.
- 2 subscription re-runs at a time per company and 2 per patch. A re-run
  holds a company connection, and one reading a shared table or store briefly
  takes a second for its access check, so re-runs can fill all 4 connections;
  none are reserved for writes.
- 100 admitted calls per second with a burst of 200, then `limit_exceeded`.

Company operating bounds may have overrides. Coalesce screen reads and use
bounded action batches rather than launching one call per card. Respect
`retryAfter`; the full registry below distinguishes contract and operating limits.

The supervisor kills a process after a 6-second event-loop stall, even inside
an action's 60-second deadline. Split synchronous work into bounded batches;
an action deadline does not grant 60 seconds of uninterrupted CPU time. A
watchdog kill is not proof of CPU abuse.

## Render from subscriptions

Call `patchy.server.<module>.<handler>(args)` for a one-shot result. For a live
screen, pass a generated query to `useQuery(handler, args)` from `patchy/preact`,
or call `.subscribe(args, onSnapshot)` and keep its returned unsubscribe function.
Mutations and actions have neither subscription API; `../patchy-preact/SKILL.md`
says when `useQuery` runs.

Both forms deliver `{ status, data, error, loading }`, with status `"loading"`,
`"ready"` or `"error"`. Render the whole `data` value and show errors separately.
An error keeps the last successful data; an initially failing query has no data.
`busy`, `rate_limited`, `source_unavailable` and `handler_timeout` back off.
A refusal inside a handler, such as an unshared source, keeps the subscription
so a reshare, or the viewer regaining the source, recovers it without a reload, even when its first run was refused.
`handler_failed`, invalid results and a removed handler end only that subscription.
Its last data and error remain visible to mounted consumers; mounting another
consumer or reconnecting does not restart it. Loss of permission to open the
document instead produces the shell's stopping notice.

Two consumers of the same handler and canonical arguments share a subscription.
Object key order does not matter; omitted fields and object fields set to
`undefined` have the same identity. Keep arguments JSON-compatible. A remount
within about one second retains the subscription. Hidden documents suspend after
30 seconds and reconcile on return; patches need no visibility timer or polling.

Patchy tracks the resources each query actually reads, including a refused
callback. Shared aliases refer to their owner's resource. Each successful run
replaces the dependency set, even if its result is unchanged; failures retain
previous and attempted dependencies until a successful run replaces them.
Read only what the screen needs to avoid wakes from unrelated resources.
Time and randomness are not dependencies.

After a mutation commits, Patchy announces its touched resources and returns
their revisions on the wire. Render from the subscription rather than merging
the mutation reply into a second copy of query state. Patchy owns presence and
reconciliation through the document stream; patches need no heartbeat or
presence table.

There are at most 64 subscriptions per document, 256 per patch and 1,024 per
company. The newest is refused without evicting another. Each snapshot is at
most 8 MiB; an oversized result ends only that subscription.

## The agent area

A tier 2 patch can have an agent area: its root `agent/` folder, one level deep
like `server/`. Every export of `agent/*.ts` is a tool, named after its export,
that people's own agents, such as Claude or Codex, call through Patchy MCP at
`<instance>/mcp`. Nothing else in the patch is reachable by agents, and tier 1
has no agent area. Agent tools are for agents only; the page can't call
them. Re-exporting a `server/` handler from `agent/`, as
`export { listDeals } from "../server/deals.js"`, makes it a tool too: one
handler under both names, with the same arguments and rules. `as` names the
tool, as in `export { list as listDeals }`, and a `guest: true` handler
re-exports like any other, its tool dropping the mark. A tool of its own can
take different arguments. Agent
access is a company switch an admin turns on at
`<instance>/settings/agent-access`; a publish with agent tools warns while it
is off, and says nothing when it is on. Each person connects their own agent
with the steps at `<instance>/agents/connect`, from Your agents, which also
lists the agents they've connected, each with Disconnect.

A tool runs as the person who connected the agent. `ctx.viewer` is that person,
under the same access rules as their page calls. `ctx.agent` is
`{ name } | null`: the client's name, a label the person approved and never
proof of who is calling. It is null for page calls, and the handlers a tool's
action reaches through `ctx.run` see the same agent. A patch can use it to hold
agents to stricter rules than people, tag the rows they write, log their calls
or refuse them. Such a check runs only where an agent can arrive: in a
`server/` handler that no tool re-exports or runs, `ctx.agent` is always null.
A tool of its own can require what the page leaves optional; its schema then
tells the agent, and a call missing the field is refused before the handler
runs.

To agents, a query or read-only action is a read and anything else is a change,
so Postgres, PostHog, Pidgeon, Attio, IMAP, GitHub and Notion reads count as reads only from a
read-only action.
Clients decide whether to ask the person before a change, and most ask every
time. Patchy's log records each change and action as "Person via Client",
failures included. A query that succeeds without `ctx.log` leaves no row; a
patch that wants agent reads seen logs them itself, using `ctx.agent` for the
name.

Each export is a `query`, `mutation` or `action` from the same generated
builders as `server/`, with shared code in `helpers/`. Files only organise
tools: moving one to another file renames nothing, two files exporting one name
are refused, and adding, removing or renaming a file needs no refresh. Inside
Patchy a tool's handler is `agent.<export>`, which is how publish and logs name
it. Page imports from `agent/` are refused, and `agent/` below tier 2 is
`tier_mismatch`.

Descriptions and schemas are all an agent knows about a tool: what it does, what
it changes, and when and why it refuses. `t.enum(values)` puts its values in the
schema; a `t.text()` argument tells the agent nothing about which strings the
handler accepts. A refusal reaches the agent with its
code and details only as a `HandlerError` whose code is in `errors`. Patchy's
own refusals keep their codes; anything else a tool throws is `handler_failed`,
with its message left in the patch's log. The ids it holds come from earlier results or from the person. The agent
reads every result in full; a row result carries `id`, `createdAt` and
`updatedAt` besides its columns. A read result over 100,000 characters is
refused, counting every row's text in full: 50 rows holding 2,000 characters of
text each reach it. A read that grows with its table, in rows or in text, needs
paging. At 300 calls a minute per person per patch, bulk work needs a tool that
takes a list.

A tool needs a `description` of at most 2,000 characters, and publish warns
about top-level arguments without `.describe()`. One patch's tools fit in
60 KiB, as agents read them with rows expanded. Tools exchange JSON only: there
are no uploads or file handles, though handlers still read the patch's own
files, and MCP can't push. `t.timestamp()` is an ISO date-time string, so an
agent must send a time of day; a plain date is a `t.text()` the handler checks.
Dev builds and publish refuse a tool that breaks these rules, naming its file;
publish lists the tools as reads and changes.

Each person has 16 calls in flight across their clients, and the first call may
wait about a second for the company's server, or up to 40 s when it is cold.
`busy` and `rate_limited` carry `retryAfterSeconds`. A change key makes a
mutation's retry write once; an action that writes is not safe to retry.

`pnpm patchy dev agent` lists the tools as an agent sees them, and
`pnpm patchy dev agent <tool> '<json>'` calls one as the dev viewer, or as the
colleague with `--colleague`; `-` reads the JSON from stdin. The call runs as an
agent's does, with `ctx.agent` `{ name: "patchy dev" }`, and dev pages show its
changes live. It answers what an agent would get, refusals exiting 2, and names
the server build that answered, saying when the latest rebuild failed and the
last good one answered instead.

<!-- generated-limits:start -->

## Limits

Contract limits are fixed for this release. Operating limits below are current defaults, not capacity promises; a company may have overrides. Handle the listed refusals. Admission is counted per host replica.

A frame may have 32 requests outstanding, but company connections and action admission can refuse earlier. Callbacks and subscription re-runs do not spend the per-viewer call rate. Calls never automatically retry busy; subscriptions back off.

After company task admission, a top-level call gets 10 seconds (`tier2.prepare.deadline`) to read the bundle and get a ready version process. Expiry returns `busy` under that limit before the handler runs. Wait one second before trying again. The execution deadline starts once the process is ready. Mutation retries, backoff and one rebind after a pre-dispatch refusal use the time left. Nested calls reuse the parent's process and take the earlier of their own and the parent's deadlines.

PGlite dev has one connection. It does not reproduce production connection contention, serialization conflicts or containment. A watchdog kill is not proof of CPU abuse. Use bounded batches for long actions.

<!-- prettier-ignore -->
| Limit id | Kind | Default | Unit | Scope | Measures | Refusal | Company override | Configuration |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- |
| `runtime.calls.perMinute` | contract | 300 | calls/minute | viewer | Calls per viewer per patch, excluding callbacks and subscription re-runs; patchy dev reads per person across every repo | `rate_limited` | No | release |
| `frame.outstanding` | contract | 32 | requests | viewer | Outstanding requests per document, including calls held while starting | `too_many_requests` | No | release |
| `frame.heldBytes` | contract | 67108864 | bytes | viewer | Total bytes held by one frame | `too_large` | No | release |
| `runtime.call.bytes` | contract | 65536 | bytes | viewer | Tier 1 operation envelope | `too_large` | No | release |
| `runtime.row.bytes` | contract | 1048576 | bytes | viewer | Encoded row per insert or update | `too_large` | No | release |
| `runtime.batch.bytes` | contract | 8388608 | bytes | viewer | Encoded insertMany batch | `too_large` | No | release |
| `runtime.postgres.bytes` | contract | 262144 | bytes | viewer | Postgres operation arguments | `too_large` | No | release |
| `runtime.result.bytes` | contract | 8388608 | bytes | viewer | Tier 1 operation result | `too_large` | No | release |
| `runtime.file.bytes` | contract | 20971520 | bytes | viewer | File bytes per operation | `too_large` | No | release |
| `runtime.mutation.deadline` | contract | 30000 | milliseconds | viewer | Tier 1 mutation deadline | `timeout` | No | release |
| `integration.deadline` | contract | 15000 | milliseconds | viewer | Each integration call within its parent deadline | `timeout` | No | release |
| `runtime.posthog.bytes` | contract | 262144 | bytes | viewer | PostHog operation arguments | `too_large` | No | release |
| `posthog.queries.concurrent` | contract | 3 | queries | host | Running PostHog queries per region and project in one server process, shared by every connection to that project | `busy` | No | release |
| `posthog.discovery.pages` | contract | 100 | pages | company | Definition pages one PostHog discovery reads, across events and both property kinds | None | No | release |
| `posthog.discovery.entries` | contract | 10000 | definitions | company | Event and property definitions one PostHog snapshot keeps | None | No | release |
| `posthog.discovery.bytes` | contract | 4194304 | bytes | company | Encoded PostHog snapshot | None | No | release |
| `posthog.discovery.description` | contract | 1000 | characters | company | One definition's description in a PostHog snapshot; a longer one is cut and marked [truncated] | None | No | release |
| `runtime.pidgeon.bytes` | contract | 1048576 | bytes | viewer | Pidgeon operation arguments, enough for a 100,000-character body however it encodes | `too_large` | No | release |
| `pidgeon.thread.messages` | contract | 20 | messages | viewer | Messages one page of a Pidgeon thread returns, oldest first | None | No | release |
| `pidgeon.sends.daily` | contract | 200 | emails | company | Emails one Pidgeon connection writes per UTC day, each counted once when its draft key is first sent, before Pidgeon sees it; replays and asking again count nothing | `source_rate_limited` | No | release |
| `pidgeon.calls.concurrent` | contract | 4 | calls | host | Pidgeon calls per inbox at once in one server process, shared by dev and published calls; an excess call waits within its deadline | `busy` | No | release |
| `pidgeon.connect.deadline` | contract | 45000 | milliseconds | company | Connecting a Pidgeon inbox, changing its access or replacing its key: every call from checking the key to reading the snapshot | `timeout` | No | release |
| `pidgeon.snapshot.labels` | contract | 500 | labels | company | Labels one Pidgeon snapshot keeps | None | No | release |
| `pidgeon.addresses.listed` | contract | 1000 | inboxes | company | Inboxes Patchy looks through, from one key, for the address the Pidgeon connect form names; an inbox past them isn't found | None | No | release |
| `runtime.attio.bytes` | contract | 262144 | bytes | viewer | Attio operation arguments: filters, order and up to 500 ids | `too_large` | No | release |
| `attio.call.bytes` | contract | 16777216 | bytes | viewer | Raw Attio answers one call collects across its query and its schema and option reads together, before decoding | `too_large` | No | release |
| `attio.call.concurrent` | contract | 4 | requests | viewer | Requests one Attio call has in flight at once: its query and its schema and option reads | None | No | release |
| `attio.calls.concurrent` | contract | 4 | calls | host | Attio calls and discoveries per workspace at once in one server process, shared by every connection to it and by dev and published calls; an excess call waits within its deadline | `busy` | No | release |
| `attio.host.concurrent` | contract | 6 | calls | host | Attio calls and discoveries at once in one server process across every workspace, each held from its first request through decoding; an excess call waits within its deadline | `busy` | No | release |
| `attio.discovery.deadline` | contract | 60000 | milliseconds | company | Connecting an Attio workspace, replacing its key or refreshing it: the key check and every discovery request | `timeout` | No | release |
| `attio.discovery.requests` | contract | 3000 | requests | company | Requests one Attio discovery sends | `too_large` | No | release |
| `attio.discovery.concurrent` | contract | 8 | requests | company | Requests one Attio discovery has in flight at once | None | No | release |
| `attio.discovery.response` | contract | 2097152 | bytes | company | One raw Attio answer during discovery | `too_large` | No | release |
| `attio.discovery.bytes` | contract | 8388608 | bytes | company | Encoded Attio snapshot, checked as discovery adds to it | `too_large` | No | release |
| `attio.discovery.objects` | contract | 200 | objects | company | Objects one Attio snapshot keeps | `too_large` | No | release |
| `attio.discovery.lists` | contract | 500 | lists | company | Lists one Attio snapshot keeps | `too_large` | No | release |
| `attio.discovery.attributes` | contract | 500 | attributes | company | Attributes one Attio object or list keeps in a snapshot | `too_large` | No | release |
| `attio.discovery.options` | contract | 2000 | options | company | Active options one Attio select or status keeps in a snapshot | `too_large` | No | release |
| `attio.discovery.optionRequests` | contract | 2000 | requests | company | Requests an Attio discovery may have sent and still read options; past it, the rest are skipped and marked | None | No | release |
| `attio.discovery.optionDeadline` | contract | 45000 | milliseconds | company | Time into an Attio discovery after which it reads no more options; the rest are skipped and marked | None | No | release |
| `notion.calls.concurrent` | contract | 3 | calls | host | Notion calls at once through one internal connection, by its bot, in a server process; an excess call waits within its deadline | `busy` | No | release |
| `runtime.notion.bytes` | contract | 500000 | bytes | viewer | Notion operation arguments: a read's filters and cursor, or the values a write sets, within Notion's own request limit | `too_large` | No | release |
| `notion.response.bytes` | contract | 8388608 | bytes | company | One raw Notion answer before decoding, the answers one call reads together, and a discovered snapshot | `too_large` | No | release |
| `notion.discovery.deadline` | contract | 60000 | milliseconds | company | Notion token check and all discovery requests when connecting, refreshing or replacing a token | `timeout` | No | release |
| `github.connection.repositories` | contract | 100 | repositories | company | Repositories in one GitHub connection, left ones included | `limit_exceeded` | No | release |
| `github.calls.concurrent` | contract | 4 | calls | host | GitHub requests per App installation at once in one server process, shared by every connection on it and by dev, published and administrative calls, token mints and discovery included; an excess call waits within its deadline | `busy` | No | release |
| `github.host.concurrent` | contract | 8 | calls | host | GitHub requests at once in one server process across every installation, a person's own reads while they connect included; an excess call waits within its deadline | `busy` | No | release |
| `github.response.bytes` | contract | 4194304 | bytes | company | One GitHub answer as collected, before it is decoded | `too_large` | No | release |
| `github.picker.repositories` | contract | 1000 | repositories | viewer | Repositories read in one installation when connecting, from the GitHub listing of the person signing in; more and the rest aren't offered | None | No | release |
| `github.picker.installations` | contract | 200 | installations | viewer | Installations of the App read when connecting, from the GitHub listing of the person signing in; more and the rest aren't offered, and the page says so | None | No | release |
| `github.picker.shown` | contract | 50 | repositories | viewer | Repositories the connect page and Change repositories list at once; a filter finds the others | None | No | release |
| `github.installation.repositories` | contract | 5000 | repositories | company | Repositories read from one installation to find which of a connection's repositories left it; more and the call fails source_unavailable | None | No | release |
| `github.discovery.deadline` | contract | 60000 | milliseconds | company | Refresh, and Resume's look for repositories that came back: reading every repository in an installation, however many requests that takes; a patch's call keeps integration.deadline | `timeout` | No | release |
| `github.cooldown.default` | contract | 60000 | milliseconds | company | How long an installation's calls are refused after a GitHub limit answer that names no time of its own | `source_rate_limited` | No | release |
| `github.flow.ttl` | contract | 600000 | milliseconds | viewer | How long a sign-in to GitHub lasts for choosing repositories, from pressing Continue with GitHub | None | No | release |
| `github.token.margin` | contract | 300000 | milliseconds | host | How long before its expiry a cached installation token stops being used | None | No | release |
| `runtime.github.bytes` | contract | 16384 | bytes | viewer | GitHub operation arguments: a repository, filters and a cursor | `too_large` | No | release |
| `github.list.items` | contract | 100 | items | viewer | Items a GitHub list without a cursor answers: workflows, a run's jobs, a commit's check runs and a pull request's reviews, and the reviews a pull request's summary counts; past it the answer says complete false | None | No | release |
| `github.log.bytes` | contract | 1048576 | bytes | viewer | The end of a job's log one call answers; a longer log answers its last bytes and says its start was cut off | None | No | release |
| `imap.test.deadline` | contract | 30000 | milliseconds | company | Connecting, testing, reconnecting, replacing the password of or refreshing an IMAP mailbox: one fresh session's TLS, CAPABILITY, login, LIST and EXAMINE INBOX | `timeout` | No | release |
| `imap.session.connect` | contract | 10000 | milliseconds | company | Opening one IMAP session: the TCP connection and TLS handshake, then separately the server's greeting | `timeout` | No | release |
| `imap.session.bytes` | contract | 16777216 | bytes | company | Bytes one IMAP Test session receives from the mail server, from the greeting to LOGOUT; past it the session is destroyed | `too_large` | No | release |
| `imap.parser.line` | contract | 1048576 | bytes | company | One IMAP response line without a literal; past it the session is destroyed | `too_large` | No | release |
| `imap.parser.literal` | contract | 4194304 | bytes | company | One IMAP literal in a response; past it the session is destroyed | `too_large` | No | release |
| `imap.parser.response` | contract | 8388608 | bytes | company | One whole IMAP response, its lines and literals together; past it the session is destroyed | `too_large` | No | release |
| `imap.snapshot.folders` | contract | 5000 | folders | company | Folders one IMAP snapshot keeps, in the order LIST names them; past it the snapshot is marked truncated | None | No | release |
| `runtime.imap.bytes` | contract | 262144 | bytes | viewer | IMAP operation arguments: a folder, search values, a cursor or checkpoint, up to 25 refs, or an email to send | `too_large` | No | release |
| `imap.send.text` | contract | 100000 | characters | viewer | Characters in the plain-text body of one email a patch sends or replies with | None | No | release |
| `imap.send.recipients` | contract | 20 | recipients | viewer | Addresses one email a patch sends or replies with goes to, To and CC together | None | No | release |
| `imap.sends.daily` | contract | 200 | emails | company | Emails one IMAP connection sends per UTC day, each counted once as Patchy hands it to the mail server, refused ones included; replays count nothing | `source_rate_limited` | No | release |
| `imap.send.deadline` | contract | 20000 | milliseconds | company | Testing a mailbox's SMTP login when an admin turns sending on, changes it or tests the connection: one session's TLS, EHLO and login | `timeout` | No | release |
| `imap.call.bytes` | contract | 33554432 | bytes | viewer | Raw bytes one IMAP read receives from the mail server across all its commands, its text fetches included; past it the session is destroyed | `too_large` | No | release |
| `imap.calls.concurrent` | contract | 2 | calls | host | IMAP reads at once in one server process per mailbox, its normalized host and login, shared by dev and published calls and by every connection to that mailbox; an excess call waits within its deadline | `busy` | No | release |
| `imap.server.concurrent` | contract | 8 | calls | host | IMAP reads at once in one server process per mail server, across its mailboxes; an excess call waits within its deadline | `busy` | No | release |
| `imap.host.concurrent` | contract | 32 | calls | host | IMAP reads at once in one server process across every mail server, each within imap.call.bytes, which bounds the mail a process downloads at once; an excess call waits within its deadline | `busy` | No | release |
| `imap.attachments.concurrent` | contract | 4 | calls | host | IMAP attachments one server process downloads and stages at once, each buffered whole up to files.stage.bytes, which bounds the memory they hold; an excess call waits within its deadline | `busy` | No | release |
| `imap.sessions.idle` | contract | 30000 | milliseconds | host | How long a logged-in IMAP session waits in a server process's pool for its next call before it logs out | None | No | release |
| `imap.sessions.pooled` | contract | 2 | sessions | host | Idle IMAP sessions a server process keeps per connection, across its credential revisions; past it the oldest logs out | None | No | release |
| `imap.page.messages` | contract | 100 | messages | viewer | Message summaries one scanMessages, listMessages or searchMessages page answers | None | No | release |
| `imap.window.uids` | contract | 1024 | UIDs | viewer | The width of the first UID window an IMAP page searches; a window that comes up short doubles the next | None | No | release |
| `imap.window.maxUids` | contract | 16384 | UIDs | viewer | The widest UID window an IMAP page searches, so no search answers more numbers than this | None | No | release |
| `imap.scan.windows` | contract | 32 | windows | viewer | UID windows one scanMessages, listMessages or searchMessages call searches before it answers what it has, with a cursor to go on | None | No | release |
| `imap.scan.milliseconds` | contract | 8000 | milliseconds | viewer | Time into one scanMessages, listMessages or searchMessages call after which it starts no further UID window; the first always runs | None | No | release |
| `imap.getMessages.refs` | contract | 25 | refs | viewer | Refs one IMAP getMessages call reads | None | No | release |
| `imap.message.text` | contract | 262144 | bytes | viewer | UTF-8 bytes of one message's cleaned text; past it the text is cut on a character and marked truncated | None | No | release |
| `imap.message.textFetch` | contract | 1048576 | bytes | viewer | Raw bytes of one message's text parts a read fetches, shared between them; past it the text is marked truncated | None | No | release |
| `imap.message.depth` | contract | 10 | levels | viewer | MIME nesting a message's structure may have, its root counted; deeper answers malformed | None | No | release |
| `imap.message.parts` | contract | 500 | parts | viewer | Nodes in one message's MIME structure, containers and leaves together; more answers malformed | None | No | release |
| `imap.download.chunk` | contract | 1048576 | bytes | company | Bytes each FETCH of an attachment download asks for, in turn; each answer is one literal, so it stays within imap.parser.literal | None | No | release |
| `imap.summary.addresses` | contract | 100 | addresses | viewer | Addresses kept of one From, To, Cc or Reply-To list; a cut list marks the summary recipientsTruncated | None | No | release |
| `imap.summary.addressBytes` | contract | 16384 | bytes | viewer | Encoded bytes of one From, To, Cc or Reply-To list; addresses past it are left off and the summary marked recipientsTruncated | None | No | release |
| `imap.summary.references` | contract | 32 | message IDs | viewer | Message-IDs kept of a References header: the first, which starts the thread, and the latest | None | No | release |
| `imap.summary.referencesBytes` | contract | 16384 | bytes | viewer | Bytes of a message's References header a summary reads | None | No | release |
| `imap.summary.flags` | contract | 50 | flags | viewer | Flags kept of one message | None | No | release |
| `imap.text.name` | contract | 255 | characters | viewer | One filename, content type, content ID or address's display name, as display text | None | No | release |
| `imap.text.address` | contract | 320 | characters | viewer | One email address; a longer one is left out, never cut | None | No | release |
| `imap.text.subject` | contract | 1000 | characters | viewer | A message's subject, as display text | None | No | release |
| `imap.text.messageId` | contract | 255 | characters | viewer | One Message-ID with its angle brackets; a longer one is left out, never cut | None | No | release |
| `imap.text.flag` | contract | 64 | characters | viewer | One message flag; a longer one is left out | None | No | release |
| `imap.text.folder` | contract | 1024 | characters | viewer | One folder path in a call, a ref or a listed folder | None | No | release |
| `imap.text.search` | contract | 256 | characters | viewer | One IMAP search value: from, to, subject or text | None | No | release |
| `tier2.prepare.deadline` | contract | 10000 | milliseconds | viewer | Top-level preparation after company task admission, including the bundle read and first ready version process | `busy` | No | release |
| `tier2.query.deadline` | contract | 3000 | milliseconds | viewer | Query execution deadline; read transaction cancellation starts at this deadline | `handler_timeout` | No | release |
| `tier2.mutation.deadline` | contract | 5000 | milliseconds | viewer | Mutation execution deadline including queue wait, retries and backoff; cancellation starts here | `handler_timeout` | No | release |
| `tier2.action.deadline` | contract | 60000 | milliseconds | viewer | Action execution deadline; children use the lesser of their deadline and the remaining parent budget | `handler_timeout` | No | release |
| `tier2.query.kill` | contract | 4000 | milliseconds | patch | Terminate query guest if still running, one second after caller deadline | None | No | release |
| `tier2.mutation.kill` | contract | 6000 | milliseconds | patch | Terminate mutation guest if still running, one second after caller deadline | None | No | release |
| `tier2.action.kill` | contract | 61000 | milliseconds | patch | Terminate action guest if still running, one second after caller deadline | None | No | release |
| `tier2.settlement.cleanup` | contract | 5000 | milliseconds | viewer | Settlement cleanup after deadline; unresolved connections are destroyed | `unknown_outcome` | No | release |
| `execution.stall` | contract | 6000 | milliseconds | patch | Process event-loop stall before termination | None | No | release |
| `execution.probe.interval` | operating | 250 | milliseconds | company | Supervisor health and resource sampling interval | None | Yes | deployment |
| `tier2.args.bytes` | contract | 1048576 | bytes | viewer | Encoded server.call arguments | `too_large` | No | release |
| `tier2.query.resultBytes` | contract | 8388608 | bytes | viewer | Encoded query result | `handler_failed` | No | release |
| `tier2.action.resultBytes` | contract | 8388608 | bytes | viewer | Encoded action result | `handler_failed` | No | release |
| `tier2.mutation.resultBytes` | contract | 65536 | bytes | viewer | Encoded mutation result, also the stored replay result cap | `handler_failed` | No | release |
| `tier2.callbacks.count` | contract | 1000 | callbacks | viewer | Callbacks per invocation; nested invocations count separately | `limit_exceeded` | No | release |
| `tier2.callbacks.outstanding` | contract | 8 | callbacks | viewer | Outstanding callbacks per invocation; excess work queues | None | No | release |
| `tier2.callbacks.bytes` | contract | 67108864 | bytes | viewer | Callback bytes per call tree across attempts and children | `limit_exceeded` | No | release |
| `tier2.callbacks.fileBytes` | contract | 20971520 | bytes | viewer | File bytes per callback body | `too_large` | No | release |
| `tier2.log.bytes` | contract | 32768 | bytes | viewer | ctx.log bytes per invocation | `limit_exceeded` | No | release |
| `tier2.mutation.keyLifetime` | contract | 86400000 | milliseconds | viewer | Mutation key retention and validity window | None | No | release |
| `tier2.mutation.keyFutureSkew` | contract | 300000 | milliseconds | viewer | Maximum mutation key timestamp ahead of server clock | None | No | release |
| `tier2.mutation.attempts` | contract | 3 | attempts | viewer | Maximum full handler attempts after serialization failures | `write_conflict` | No | release |
| `tier2.mutation.retryDelayMs` | operating | 100 | milliseconds | host | Base serialization retry delay; doubles per retry with jitter, inside the invocation deadline | None | No | deployment |
| `tier2.capability.tombstone` | operating | 300000 | milliseconds | host | Expired capability replay tombstone lifetime | None | No | deployment |
| `tier2.bundleCache.bytes` | operating | 67108864 | bytes | host | Verified server bundles kept in memory per host replica, least recently used evicted first; a bundle over a quarter of this is read from storage on every call | None | No | deployment |
| `tier2.bundleCache.entries` | operating | 256 | bundles | host | Server bundles kept in memory per host replica, within `tier2.bundleCache.bytes` | None | No | deployment |
| `serving.contentCache.bytes` | operating | 67108864 | bytes | host | Content URL documents kept in memory per host replica, raw, brotli and gzip bytes together, least recently used evicted first; a document over a quarter of this is read and sent uncompressed on every load | None | No | deployment |
| `serving.contentCache.entries` | operating | 256 | documents | host | Content URL documents kept in memory per host replica, within `serving.contentCache.bytes` | None | No | deployment |
| `company.connections` | operating | 4 | connections | company | Company connections per host replica | `busy` | Yes | deployment |
| `company.connections.hostBackends` | operating | 200 | connections | host | Company database connections open per host replica, working or idle; PATCHY_COMPANY_DB_MAX_BACKENDS | `busy` | No | legacy |
| `company.connections.pools` | operating | 100 | pools | host | Retained company pools per host replica | `busy` | No | legacy |
| `company.connections.waiters` | operating | 32 | waiters | company | Queued company connection acquisitions per host replica | `busy` | Yes | deployment |
| `company.connections.wait` | operating | 1000 | milliseconds | company | Maximum connection queue wait within caller deadline | `busy` | Yes | deployment |
| `subscriptions.reruns.company` | operating | 2 | runs | company | Simultaneous subscription re-runs per company per host replica, across its patches; set independently of `subscriptions.reruns.patch`. A re-run reading tables or stores holds a company connection, and one reading shared ones briefly takes a second for its access check, so re-runs can occupy every connection; none are reserved for writes | `busy` | Yes | deployment |
| `subscriptions.reruns.patch` | operating | 2 | runs | patch | Simultaneous subscription re-runs per patch per host replica, within `subscriptions.reruns.company`; an override of either leaves the other unchanged | None | Yes | deployment |
| `tier2.actions.company` | operating | 8 | actions | company | Actions in flight per company per host replica | `busy` | Yes | deployment |
| `tier2.actions.viewer` | operating | 2 | actions | viewer | Actions in flight per viewer per patch per host replica; a person's worker agent has its own, across its clients, beside their pages' | `busy` | Yes | deployment |
| `company.admission.rate` | operating | 100 | calls/second | company | Company tier 1 operations and tier 2 calls per host replica, worker agents' calls included; excludes public me, callbacks and re-runs | `limit_exceeded` | Yes | deployment |
| `company.admission.burst` | operating | 200 | calls | company | Company admission burst per host replica | `limit_exceeded` | Yes | deployment |
| `execution.management.bodyBytes` | operating | 16777216 | bytes | host | Serialized private management request, including pushed bundle source | `too_large` | No | deployment |
| `execution.process.rss` | operating | 536870912 | bytes | patch | Process RSS at termination; memory configured in whole MiB, 256 MiB to 2 GiB, and at most three quarters of the box's; V8's heap is capped 192 MiB below it | None | Yes | deployment |
| `execution.breaker.kills` | operating | 3 | kills | patch | Kills across all versions of one patch within the breaker window | `patch_paused` | Yes | deployment |
| `execution.breaker.window` | operating | 600000 | milliseconds | patch | Window counting process kills; breaker is off in dev | None | Yes | deployment |
| `execution.breaker.pause` | operating | 600000 | milliseconds | patch | Pause after repeated kills; a publish clears it | `patch_paused` | Yes | deployment |
| `execution.task.cpu` | operating | 1 | vCPU | company | Company task CPU. Not read: a full box is the exec task definition's size and a small box half its CPU; the id stays so existing configuration loads | None | Yes | deployment |
| `execution.task.memory` | operating | 2147483648 | bytes | company | Company task memory. Not read: every box has 1024 MiB; the id stays so existing configuration loads | None | Yes | deployment |
| `execution.residency.processes` | operating | 12 | processes | company | Loaded version processes; idle processes evicted first | `busy` | Yes | deployment |
| `execution.residency.bytes` | operating | 1610612736 | bytes | company | Aggregate private memory including supervisor, bundles and overlapping versions, and at most three quarters of the box's memory | `busy` | Yes | deployment |
| `execution.process.idle` | operating | 600000 | milliseconds | company | Ready process idle window before reap, since its last call or touch; residency still evicts idle processes first | None | Yes | deployment |
| `execution.process.load` | operating | 60000 | milliseconds | patch | Maximum unfinished initialization lifetime from spawn, even while health probes succeed | None | No | deployment |
| `execution.fleet.budget` | operating | 100 | vCPU | host | Maximum vCPU of live tasks across bound companies, draining tasks and spares; a task whose size was never verified counts as a full box | `busy` | No | deployment |
| `execution.housekeeping.interval` | operating | 5000 | milliseconds | host | Interval between fleet reconciliation and replenishment passes | None | No | deployment |
| `execution.housekeeping.lease` | operating | 15000 | milliseconds | host | Exclusive fleet housekeeping ownership window | None | No | deployment |
| `execution.pool.spares` | operating | 2 | tasks | host | Floor of full spares; target is ceil(max(floor, wake rate times measured cold start)) plus waiting companies (current revision only), within fleet budget | None | No | deployment |
| `execution.pool.smallSpares` | operating | 2 | tasks | host | Floor of small spares for the current revision, loaded like any limit and used only while small boxes are on; reserved only when no full deficit was refused for budget | None | No | deployment |
| `execution.pool.wakeWindow` | operating | 900000 | milliseconds | host | Observation window for company wake rate | None | No | deployment |
| `execution.pool.wait` | operating | 40000 | milliseconds | company | Empty-pool wait before start_failed, outside the handler's deadline; held calls are never replayed, and a worker agent's call is refused with 15 seconds to wait | `busy` | Yes | deployment |
| `execution.company.idle` | operating | 120000 | milliseconds | company | Release after no active tier 2 documents and no in-flight work, from the last document letting go or page work settling; worker agents' calls never touch it | None | Yes | deployment |
| `execution.company.smallIdle` | operating | 120000 | milliseconds | company | execution.company.idle on a small box, which only a one-member company runs on; worker agents' calls never touch it | None | Yes | deployment |
| `execution.company.agentIdle` | operating | 60000 | milliseconds | company | Release after a worker agent's last call settles, nested work and cleanup included, on a clock of its own; release waits for this and execution.company.idle both | None | Yes | deployment |
| `execution.prewarm.window` | operating | 180000 | milliseconds | company | Time a member's portal view holds their company task and likeliest tier 2 versions warm before an open; a task nobody used meanwhile is released at the next pass | None | Yes | deployment |
| `execution.document.idle` | operating | 180000 | milliseconds | company | Time a connected tier 2 document goes without activity before it lets go of its company task and version process | None | Yes | deployment |
| `execution.deploy.drain` | operating | 90000 | milliseconds | host | Deployment deregistration delay | None | No | deployment |
| `execution.endpoint.lifetime` | operating | 60000 | milliseconds | host | Reuse of an ECS task's resolved address by a host of the task's release; a failed call forgets it sooner | None | No | deployment |
| `files.handle.length` | contract | 57 | characters | viewer | Fixed authorised handle size; included in page and result bounds | None | No | release |
| `files.stage.bytes` | contract | 20971520 | bytes | viewer | Bytes per staged upload | `too_large` | No | release |
| `files.stage.count` | contract | 16 | stages | viewer | Outstanding stages per viewer per patch | `limit_exceeded` | No | release |
| `files.stage.viewerBytes` | contract | 104857600 | bytes | viewer | Outstanding staged bytes per viewer per patch | `limit_exceeded` | No | release |
| `files.stage.companyBytes` | operating | 1073741824 | bytes | company | Outstanding staged bytes per company | `limit_exceeded` | Yes | deployment |
| `files.stage.lifetime` | contract | 3600000 | milliseconds | viewer | Unadopted stage lifetime before sweep | `not_found` | No | release |
| `download.bytes` | contract | 20971520 | bytes | viewer | Generated-file download encoded bytes held by shell | `too_large` | No | release |
| `csv.characters` | contract | 10000000 | characters | viewer | Decoded CSV input characters, enforced while parsing | `limit_exceeded` | No | release |
| `csv.cells` | contract | 1000000 | cells | viewer | CSV input cells, enforced while parsing | `limit_exceeded` | No | release |
| `members.page` | contract | 50 | members | viewer | Candidate list and prefix search page size | None | No | release |
| `members.getMany` | contract | 1000 | ids | viewer | Member ids per getMany call | `limit_exceeded` | No | release |
| `subscriptions.document` | contract | 64 | subscriptions | viewer | Subscriptions per document | `limit_exceeded` | No | release |
| `subscriptions.patch` | operating | 256 | subscriptions | patch | Subscriptions per patch | `limit_exceeded` | Yes | deployment |
| `subscriptions.company` | operating | 1024 | subscriptions | company | Subscriptions per company | `limit_exceeded` | Yes | deployment |
| `stream.documents` | contract | 8 | documents | viewer | Connected documents per viewer per patch | `limit_exceeded` | No | release |
| `subscriptions.snapshot.bytes` | contract | 8388608 | bytes | viewer | Snapshot result; frame held-byte cap still applies | `too_large` | No | release |
| `stream.buffer.bytes` | operating | 16777216 | bytes | viewer | Stream output buffer; slow consumers close and resume by revision | None | Yes | deployment |
| `subscriptions.deltas.buffer` | contract | 64 | deltas | viewer | Out-of-order stream deltas before resync_required | None | No | release |
| `subscriptions.deltas.gap` | contract | 5000 | milliseconds | viewer | Open sequence gap before resync_required | None | No | release |
| `subscriptions.reconcile.interval` | operating | 30000 | milliseconds | host | Reconcile durable revisions and document authority | None | No | deployment |
| `stream.hidden.suspend` | contract | 30000 | milliseconds | viewer | Hidden document delay before suspension | None | No | release |
| `stream.remount.grace` | contract | 1000 | milliseconds | viewer | Document remount grace | None | No | release |
| `publish.repo.bytes` | contract | 10485760 | bytes | patch | File bytes in one version's repo snapshot, before base64; the CLI and publish both refuse more | `too_large` | No | release |
| `publish.repo.files` | contract | 2000 | files | patch | Files in one version's repo snapshot; the CLI and publish both refuse more | `too_large` | No | release |

<!-- generated-limits:end -->
