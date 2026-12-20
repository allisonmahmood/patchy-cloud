# Patchy Cloud

The [foundation map](https://github.com/allisonmahmood/patchy-cloud/issues/5), [auth map](https://github.com/allisonmahmood/patchy-cloud/issues/112), [SDK map](https://github.com/allisonmahmood/patchy-cloud/issues/164), [portal map](https://github.com/allisonmahmood/patchy-cloud/issues/230), [tier 2 map](https://github.com/allisonmahmood/patchy-cloud/issues/294) and [Patchy MCP map](https://github.com/allisonmahmood/patchy-cloud/issues/730) record the decisions. The tier 2 spec is [#384](https://github.com/allisonmahmood/patchy-cloud/issues/384). Each `GLOSSARY.md` defines its context's terms; this file describes the product.

Built and live at [cloud.patchyhq.com](https://cloud.patchyhq.com): tier 1 pages that run in a sandboxed browser frame, tier 2 tools with hosted query, mutation and action handlers, and [Patchy MCP](#patchy-mcp), through which people's own agents use tier 2 patches. A single HTML file publishes as a tier 1 page; tiers 1 and 2 publish from a repo. Repos have code-first config, a generated typed client, release-bound project skills and a local PGlite dev loop with fixtures. Publish is replay-safe and provisions patch-owned tables and file stores additively into a database per company. Tier 1 reaches only its own patch: its tables and files through the shell broker as the viewer, the viewer's identity and routing. Tier 2 pages call handlers that enforce the patch's rules, and those handlers also reach other patches' tables and stores, read-only and shared unless their patch opts them out, the member directory and company Postgres, PostHog, Pidgeon, Attio and Notion connections. Both tiers support live queries.

Signed-in members find company patches at `/` and open their cards at `/patches/<name>`. Owners manage descriptions, sharing, served versions and the lifecycle from the portal or CLI. Patches stay live or retired indefinitely; deletion starts a 30-day recovery window. Off addresses show colleagues an actor-stamped notice and a route to restore. Admins can manage and reassign every company patch in the portal, but opening its content takes being in its audience, and publishing takes becoming its owner. An owner who can no longer open their own patch sees that and how to recover; admins see the patch under Needs attention and can reassign it to an active person who can open it. Deactivation and reactivation offer patch selections with dependant and source warnings, committed together with the user's access change.

Agents discover company tools and data sources through `patchy list` and its patch, primitive and connection drill-downs. Description edits pull back into the repo at refresh, a new dev start and publish; a running dev session takes them with refresh. Clerk sign-in, create-or-join, company administration, company/public sharing and machine login, logout and revocation are built. Postgres connections have browser administration, immutable schema snapshots and generated relation clients; PostHog connections read one PostHog Cloud project through named, shaped HogQL queries. Pidgeon connections hold a key an admin made in Pidgeon's dashboard and one inbox it reaches, which Patchy keeps patches to; patches read it and, at Read and send, reply, send and triage from it. Attio connections hold a read-only workspace key, through which patches read the workspace's records, list entries and members with a client typed from its snapshot. Signed-in pages share one sidebar shell and component set. Each person can pin pages and tools from their patch menus. Their pins show together in that sidebar, as many as they like; one whose patch is off, or that they can no longer open, stays hidden until it is back.

Tier 2 repos publish an HTML artifact and an inspected server artifact. The local dev loop runs the hosted handler engine and callback path, with live server rebinding and a non-admin colleague mount. The fleet controller and ECS Fargate provider are built, including spare claims, stopping and drain, crash metering and the patch breaker. Production admission requires `EXECUTION_PROVIDER=ecs`; a local executor is refused. Narrower sharing, other integrations, billing, source recovery and the remaining company lifecycle remain future work.

## Patches

A **patch** is the unit of what people build and deploy on Patchy Cloud — anything from a single page to a full CRM. A one-file page and a CRM are both patches for the same reason: each is one built thing in a company's cloud, stored as one, permissioned as one, provisioned as one, at one address, at one runtime tier. What differs between them is where their code needs to run — never what kind of thing they are.

### What a patch is made of

A patch is a **file tree**. A **patch repo** is its local working copy, initialized by `patchy init` at tier 1 or 2. It contains application source and the single-file build, `patchy.config.ts`, `patchy.json`, managed package pins, generated client and context, project skills and fixtures. Tier 2 adds `server/` handlers beside the page, and may add an `agent/` area of tools for people's agents ([Patchy MCP](#the-agent-area)). `patchy.config.ts` holds the name and explicit tier, **defines** the tables and file stores the patch owns, and on tier 2 **declares** the connections, shared tables, shared stores and member directory its handlers use. The CLI executes that config locally into a **manifest**; the server validates the manifest, never executable config.

`patchy.json` records the instance, description, last description-sync timestamp, optional patch id and the version the copy was last published as or pulled from, never credentials. One repo is the working copy of exactly one patch. The first publish without an id creates the patch and writes its id back; later publishes update it. Cloning preserves that target, but only its owner may publish to it. A single HTML file is the simpler tier 1 route with no repo: it runs its own inline script, must carry every resource it uses, and reaches no tables, files or connections. Its CLI cache remembers the published patch. A file-born patch can be adopted by putting its id in a repo's `patchy.json`.

Each version has exactly one tier. The CLI checks the tree and bundle; the server checks the manifest and bundle. Tier is about code, not data: a repo may define tables and stores its page never calls. Declaring `uses` requires tier 2: below it, publish, generation and the CLI refuse any declaration with `tier_mismatch`, since a page below tier 2 reaches only its own patch. Tables and stores are provisioned with the patch; a declared connection must already be connected and a shared table or store must already be available (see [Primitives](#primitives) and [Integrations](#integrations)).

The **Patchy SDK** is the release-versioned code a patch imports: Core supplies
the generated client, contract, Preact with compat semantics and shell operations,
including generated-file downloads separate from stored-file access;
Primitives supply tables and files; Integrations supply company Postgres, PostHog, Pidgeon and Attio;
Helpers include `patchy/csv`, a synchronous text codec based on PapaParse with
Patchy's own API, importable on both page and server graphs, and `patchy/hotkeys`,
keyboard shortcuts for tier 1 and 2 Preact pages over a bundled TanStack Hotkeys
whose names never reach patch code. Everything else
written or copied into the patch is **company code**, maintained by the company.
Dev and publish check both import graphs, not the dependency list in `package.json`.
An off-SDK import is local `import_refused`, with its importer, allowed entry
points and the company-code rule. This build contract is not containment.
Generation lists the current release's capabilities, where they run and their
limits in "What the SDK gives you" in `patchy-loop`; refresh announces additions
without rewriting company code.

`patchy/csv` parses at most 10,000,000 input characters and 1,000,000 cells.
It accepts a BOM, CRLF or LF and quoted multiline fields, preserving text and
row widths. `records` uses the first row as headers, rejects duplicates and
reports wrong-width rows by physical line without padding. Only empty physical
lines are skipped. `stringify` writes CRLF with quoting as needed; default
formula protection prefixes risky text cells with `'` but leaves numbers
untouched. It can be disabled and is not lossless.
After a closing quote, only a comma, line break or EOF is accepted; trailing
whitespace outside the quote is `invalid_quotes`, not an unterminated field.

`patchy/hotkeys` registers chords such as `Mod+K` (⌘ on a Mac, Ctrl elsewhere)
and sequences such as `G H` while their component is mounted, checked at
typecheck. Single keys wait while the viewer types; a `HotkeyScope` holds back
the rest of the page for a dialog. `HotkeySheet` is a ready-made `?` shortcuts
sheet in the company look, listing labelled hotkeys by group; `useHotkeyList`
lists them for a sheet of the builder's own. Patchy keeps `Mod+Shift+K` for its
[switcher](#sharing-and-finding): the key never reaches patch code, whatever listens for it, nor the
browser, whose own use of it (Zen closes unpinned tabs) never runs on a Patchy
page. Viewers can't rebind keys, and there is no server-side surface.

Each person can turn **single-key shortcuts** off, for speech input, which can
type a letter that fires one by accident. It is on until they turn it off, kept
on their account, and a guest's is their own. They change it from the account
menu's switch, or from a patch's shortcuts sheet, whose row asks Patchy: the
shell confirms in its own dialog over the patch, only on the person's own press,
so patch code can't change it. The shell names the patch's frame with the
setting before the page starts, and `patchy/hotkeys` stops page-wide hotkeys made
only of typed characters, such as `A`, `G H` and the sheet's `?`, while chords,
named keys and keys within a focused part keep working and `Mod+/` still opens
the sheet. The tab where it changes takes the new value at once; others read it
the next time they open a patch. A public patch's shell is everyone's document,
so its shortcuts stay on. A repo build records that its page obeys; a version from
0.33.0 on that doesn't, a repo build from before the setting with
`patchy/hotkeys` or any single HTML file, which may carry an older SDK inline,
may keep its shortcuts. Patchy tells a viewer who turned them off, once per
patch on that device.

The generated client's `download(name, data)` accepts a Blob or bytes on
tier 1 and 2 pages, including public tier 1 patches. The shell enforces
20 MiB of encoded bytes and offers its own filename-and-size download card.
A frame's claim of a click never authorizes a download. The viewer's Download
action hands the file to the browser; success does not promise a disk save.
`Not now` rejects the request. Reloading or closing loses pending files.
Generated downloads preserve caller-owned byte buffers for reuse after either
dismissal or download.
`window.print()` works in the frame for browser print-to-PDF. The SDK does not
yet offer PDF generation, spreadsheets beyond CSV, time-zone arithmetic,
phone parsing, component libraries, rich text, charts or HTML sanitisation.

### Who makes one, and how it gets in

A person, or an agent acting for them, publishes through the `patchy` CLI. The way in is asking their agent, in any words, to set Patchy up on the machine; the portal's guide gives the line `Set up Patchy using <instance>/llms.txt`. That page installs the instance's CLI, links its global skill for the agent and starts the machine login; the skill takes it from there. In Claude Code, the skill then offers to add the instance to auto mode's settings as the company's own, so auto mode's safety checks stop treating a company-only page as data leaving the company; the person's recorded answer is the approval, and auto mode still checks each publish. The SDK and local build loop are what `init` puts in the repo today. A hosted AI builder remains a later route: an agent with the same skills and SDK, working on a sandboxed computer Patchy runs instead of the person's own machine, and producing the same unit.

Ownership: a patch belongs to a **user** in a company. The user holds a machine token per device, every token acts for that user, and replacing a token never changes who owns their patches.

### Versions and publishing

**Publish** creates an immutable **version** and moves the patch's served-version pointer. The working copy stays local; the cloud has no unpublished patch. File publishing sends a tier 1 manifest with no `sdkImports` and one self-contained HTML bundle of at most 10 MiB, checked by the CLI as a repo's built page is. Each version records its tier, release, manifest version, server-stamped wire version and schema revision. The API accepts tier 1 with its own tables and stores, and tier 2, which may also declare shared tables, shared stores, the member directory and resolved Postgres, PostHog, Pidgeon, Attio and Notion connections, on dev/test instances or production hosts configured with the ECS fleet. A tier 1 manifest that declares `uses` is `tier_mismatch`, and so is a tier 0 manifest from an older CLI. Pages run in the sandbox. Tier 2 also stores an inspected server module. A version may also keep a **repo snapshot**, the files of the patch repo it was published from, up to 2,000 files and 10 MiB. Any member who can open the patch reads the current version's snapshot, or a numbered version's, through `GET /api/patches/:patchRef/repo`; a page published from one HTML file reads back as that file. Publishing stays the owner's, and public sharing never exposes a snapshot. A snapshot goes with its version, so the deletion sweep reclaims it with the patch. Higher tiers are refused. File-mode updates to a patch with cumulative inventory are `has_primitives` and must use its repo. Rollback changes the served pointer without creating a version or changing data, as described under [Updating, retiring, deleting](#updating-retiring-deleting).

Repo publishes send the repo with the bundle, so each version keeps its repo snapshot: every file except what `.gitignore` excludes and what Patchy regenerates, and never `.git`, `node_modules`, local state or `.env` files. The CLI refuses a repo over the snapshot limits before building, naming its largest top-level entries, and warns as it nears them; `patchy publish --dry-run` checks the release, TypeScript, version, description and repo snapshot without building or sending, listing what a version would keep; publish still runs the build. `patchy pull <patch>` copies the served version's snapshot, or `--version`, into a new folder and refreshes it, so a colleague, an admin who reassigned the patch, or the owner on a new machine has a repo where `patchy dev` runs. A pull by anyone but the owner says who publishes it. `patchy list <patch>` says whether the served version has anything to pull. Versions published before snapshots, and hand-made requests without one, have nothing to pull; their owner keeps one by publishing again. A repo publish names the version its copy came from, and the instance refuses it as `behind` when a newer version exists, naming who published it, so an old copy never silently replaces newer work; `--allow-behind` publishes over it deliberately. A repo bound before `patchy.json` recorded versions has none to name, so the CLI refuses it until one `--allow-behind` publish records one.

A **publish key** identifies one attempt for its owning user. Before sending, the CLI stages the complete request and owner in a key-named file, then atomically installs the nonempty `attempt/` directory as the active recovery slot. The next publish recovers that attempt first, using a current token for the same user. Concurrent CLI processes recover the existing attempt rather than overwriting it; an account switch cannot resend another user's saved content. A killed process leaves either no active attempt or a complete recoverable one. Clearing only the matching key prevents a stale response from removing a newer attempt. Repeating the same request returns the stored response without a new version, even after the instance's release changes; reusing the key with a different payload is a conflict. New publishes require an exact-current CLI release.

### The package and its release

`patchy` is one private npm package containing the CLI, config builders, browser
client and local dev runtime. Its version is the **release**. The instance serves
its immutable tarball and reports its SHA-512 integrity through `GET /api/release`,
and its `/install.mjs` installs that release under `~/.patchy`, where a Node
version change cannot take it; rerunning it upgrades. `refresh` in a patch repo
on the machine's own instance reruns it when that install is older, so the global
CLI and skill follow the instance's releases without a separate step; a machine
set up before the installer kept the CLI under `~/.patchy` is told to run it once.
Public npm distribution remains future work. A repo pins that tarball as one
devDependency, and `pnpm patchy …` runs the pinned copy.

New file and look publishes and `patchy init` require the exact-current CLI;
repo publishing and new dev starts also check the package pin and installed
runtime before executing config.
A running dev session is not killed by a release. Release, manifest version,
runtime wire version and schema revision are separate: a release upgrade does
not invalidate a deployed bundle's stable wire. Retiring a wire contract would
be an explicit breaking decision behind the needs-rebuild door, not an automatic
consequence of publishing a new package.

`patchy/config` defines owned tables and file stores and declares shared tables,
shared stores and Postgres connections. Row, insert and update types are inferred from the
config; execution happens in a local child process, producing the existing
manifest rather than sending executable config to the server. The browser client
uses the broker's document-bound port and one `PatchyError`; lost replies never
cause a mutation replay. Repo generation supplies this client surface and the
same shell provides its broker locally and in the cloud. Initialization alone
does not publish a patch.

The tier 2 handler contract comes through `patchy/server`: typed queries,
mutations and actions, config-bound helper contexts, business errors and
serializable descriptors. Generation derives the server-only client's signatures
from type-only server imports. `useQuery` shares local subscription state and
retains its last value through errors. Hosted instances use the ECS fleet;
dev and tests use the supervised local executor. Both execute through Runtime's
private capability gateway. `patchy dev` uses the same engine and gateway over
PGlite and fixtures. See [Tier 2](#tier-2--hosted) for the execution contract.

### Building a patch

`patchy init [dir] --purpose <text>` starts a patch repo, defaulting to tier 1.
`--tier 2` is available. Choose tier 2 for enforced rules, atomic
multi-row writes or server-side work such as combining connection data before
the viewer sees it. Live sync and sequential operations already work on tier 1.
Init authenticates first, names the instance and identity, and lays down config,
application source, the single-file build, typechecking, generated client and
context, project skills and fixtures. It installs the managed packages with
scripts disabled, so an agent starts with `pnpm patchy --help` and `pnpm typecheck`, not
another setup or installation ritual. A second initialization refuses the same
repo. A company without connections gets the core skills and empty declarations.

Tiers 1 and 2 start with `index.html` containing an empty root, `src/main.tsx` and
`src/App.tsx`. Preact and its compat behavior come through `patchy/preact` on
the release's bundled instance. TypeScript and Vite use the same JSX import
source; module preloading is off. The repo includes hooks/import lint and
`helpers/` for company code, not a router, CSS framework, state library or test
runner. Vanilla repos keep working through the framework-free generated client.
Repos type-check with TypeScript 7 and lint with Oxlint; publish refuses a repo still
on an older TypeScript and names the move.
Tier 2 adds starter handlers in `server/`, config-bound
`patchy/_generated/server.ts`, the exact `workerd` managed pin and
`patchy-server` alongside `patchy-preact` and `patchy-loop`. The page uses
generated query and mutation calls; workerd runs from its platform package
without a postinstall script. Builders talk through edge
cases and product behavior with the person before building, then typecheck and
exercise the supported runtime.

`patchy.config.ts` defines what the patch owns and declares what it uses.
`patchy.json` records the instance, description, optional patch id and description
sync stamp, never credentials. `init --purpose` writes the initial description
there and the independent purpose into write-once `AGENTS.md`, alongside the
`src/` page and `server/` handler split in words that hold on either tier,
skill paths, runtime-check guidance and the generated-index pointer.
`CLAUDE.md` imports it. The local dev runtime uses real handlers over local data,
never a production-data shortcut, except for an integration that reads the real
connection in dev, today PostHog, Pidgeon and Attio ([Development](#development)).

For tiers 1 and 2, a new `patchy dev` session checks the pin, CLI and runtime
against the instance release, then authenticates as the machine token's user. It
refreshes declarations and pulls the published inventory when the repo has an id;
a second `patchy dev` joins the running session and fetches nothing. It provisions the same
table/store definitions over PGlite and serves the production shell, sandbox,
CSP and broker. Vite builds the same single-file page artifact as publish;
`src/` rebuilds swap it atomically and reload the shell. Tier 2 `server/` edits
atomically rebind bundle bytes and descriptors without reload, discovering new
modules live. Existing calls and nested calls finish on the old binding.
Subscriptions wake on the new binding, discard crossing results and permanently
end for removed handlers or incompatible arguments. Bad builds keep the last good
page or binding. Config and fixture changes take effect on the next stop/start.

The daemon is detached and idempotent, returning a primary local page URL only when
healthy, with its log path and stop command. Tiers 1 and 2 also return `colleagueUrl`,
a distinct origin for a fixed non-admin viewer sharing the same local data, and
`guestUrl`, another for the patch's guest from another company, which has no agent door.
`dev status`, `stop`, `logs` and `reset` accept `--json`; `--foreground` stays attached.
State lives under `.patchy/dev/`, scoped to repo and instance; process identity
includes birth time, so a stale PID cannot stop a different process.
Reset stops and wipes disposable local state without changing published resources;
the next start fetches the published inventory again.
Before the first publish every schema change recreates local data. Afterwards,
the published inventory determines additive changes and refusals, not the last
local config; compatible additions preserve rows. `dev.log` records each call's
viewer, handler, outcome and milliseconds, `ctx.log` output and each thrown error's
message and stack. Starting with `--json` records full wide events and invocation JSON.
There are no local runtime database log rows, PostHog delivery or connection keyring;
dev reads of a live integration are logged on the instance instead.

`patchy dev` runs the same handler engine and callback path as production.
It enforces contract limits, but does not reproduce production scheduling,
operating capacity or containment. A handler that spins forever times out,
and a health check restarts the dev engine, which can interrupt other calls
in flight. PGlite is not evidence for hosted `busy` or `write_conflict` behavior.

From the repo root, `patchy publish` recovers any saved attempt first. For a new
attempt it checks the release, executes config, compares generated declaration
stamps and server module names, checks imports on each graph, builds and typechecks.
All tiers produce one self-contained HTML bundle. Tier 2 also produces one
closed server module with no dynamic imports. The page may import server types,
never server implementations. Stale generation requires `patchy refresh`.
`server/` below tier 2 is `tier_mismatch`; scripts require at least tier 1.
File mode is never a build fallback. Tables and stores do not determine the tier.
The manifest records `handlers` and the SDK entry points found in both graphs.
The server reads the stored server bytes and derives descriptors in a throwaway
process. Disagreement, a top-level throw, an unfinished initializer or an
unresolvable module is `invalid_manifest`. Zero handlers publishes with a warning.
Every JSON success includes `artifacts.html` with SHA-256 and byte count.
Tier 2 adds `artifacts.server` and `handlers: [{ name, kind }]`, sorted by name.

The **publish key** and complete request are saved under `.patchy/publish/` before
sending. A create writes its returned id to `patchy.json` before clearing the
attempt; lost replies and failed id writes recover that same create, before
checking today's release or changed source. Success reports the address, tier,
version, **provisioned** resources and **unused definitions** in text and JSON.
An optional column is additive; a rename provisions a new table and reports the
old one unused, preserving its data. A retype names the object, change and fix
before any DDL. `share` and `delete` without a target use the repo id.
A deleted patch refuses publishing with `patch_deleted` and keeps its id in
`patchy.json`. A retired patch answers `patch_retired`, and a same-company
non-owner receives `not_owner`. These are definitive refusals, never advice to
create another patch. Only a gone patch's 404 asks for the id to be removed.

Owners can retire, delete, restore, roll back and describe patches from the CLI.
Each verb uses the repo id, original file cache or an explicit `--patch <id>`.
Delete confirms interactively or requires `--yes` for agents. Retire, delete
from live and unshare at publish list dependants and require `--force` to break
them; restore lists off sources and requires `--force` to serve with broken reads.
The CLI tells agents to ask their user before forcing.

`patchy list` discovers company patches and connections, then drills into patch
definitions and connection snapshots. It runs anywhere under the saved login
and never reads `patchy.json`; discovery grants no authority. See
[Sharing and finding](#sharing-and-finding) for the discovery chain.
`patchy add postgres/<handle>`, `patchy add posthog/<handle>`,
`patchy add shared-table <patchId>/<table>`
or `patchy add shared-store <patchId>/<store> --as <alias>` adds one declaration as
one source edit and generates the client, context, missing fixture stub and skill.
The insertion is a literal declaration, requiring no import changes. An uneditable
expression fails with its exact source line and the exact declaration line to
add manually before refresh, rather than guessing at a rewrite.
`patchy add postgres` or `patchy add posthog` selects that integration's sole
connected connection; with several it lists choices from `list connections` and
stops. With none, it names `/settings/integrations`.
Connection refusals point to `/settings/integrations`; an unavailable shared table or store
addition points to `/settings/people`. Restore source access or correct the declaration.
`patchy remove <alias>`
reverses the declaration and generated surface, retaining its fixture.

`patchy refresh` binds the whole change to one release: fetch, reconcile managed
pins with the release and tier, install as needed, re-exec the CLI, generate,
stage and activate. Failure leaves the old managed set intact. Afterwards it
brings the machine's global CLI and skill to that release, as described under
[The package and its release](#the-package-and-its-release). The **managed
files** are exactly the `patchy` pin and tier 2's `workerd` pin,
`patchy/_generated/`, `.agents/skills/patchy-*/`, missing fixture stubs, the
lockfile through install and the one `uses` edit for add/remove. Refresh alone
updates managed pins and the generated server module list after init; publish
refuses stale module names with `stale_generated`. Refresh removes stale
generated context files. App source, existing fixtures and write-once agent
instructions belong to the builder.

Generation is authenticated and server-side. It accepts the manifest, current
release, optional patch id, present skills and server module names, and returns
finished files with resolved declaration ids and revision stamps. `patchy/_generated/index.json`
identifies each declaration, alias, stamp, skill and context path; its README says
plainly that deleting `.patchy/` destroys local rows and files. The CLI alone writes
`manifest.json` from config execution. Neither the server nor the CLI may write
arbitrary paths outside the managed roots.

The **global skill** is the door for sign-in, single-file pages and `init`; inside a repo
the **project skills** govern. Their sole source is `packages/sdk/skills/`:
`patchy-loop`, `patchy-tables` and `patchy-files` are core;
`patchy-preact` is added on tiers 1 and 2; `patchy-server` is added on tier 2.
`patchy-postgres`, `patchy-posthog`, `patchy-shared-tables`, `patchy-shared-stores`
and `patchy-members` follow declarations. Refresh re-fetches every present skill
and adds implied ones. Skill presence is sticky except for two cases:
dropping below tier 2 removes `patchy-server` alongside the `workerd` pin and
generated `server.ts`, and removing the member-directory declaration removes
`patchy-members`. A different missing skill offer fails rather than preserving
obsolete instructions. Explicit remove may retire a declaration skill when no
declaration of its kind remains.

A **fixture stub** contains metadata and guidance, not company rows or bytes.
PostHog, Pidgeon and Attio declarations have none. The builder fills `fixtures/postgres-<handle>.sql` or `fixtures/shared-<alias>.sql`
with invented local inserts, or `fixtures/shared-<alias>/` with invented files
for the named source store. Refresh creates a missing directory and never
overwrites an existing one. Dev loads shared fixtures at start; edit them and
restart to change a local source. Authority changes are not simulated.
Only metadata and inventory come from the instance, apart from PostHog's, Pidgeon's and Attio's dev reads.
On tier 1, every row of the patch's own tables is available to every admitted viewer;
UI filters do not create access control. Tier 2 enforces rules in handlers, which
also reach shared sources, the member directory and connections. A public tier 1
patch reaches no data at all. Project skills teach these boundaries and the limits
of each tier; durable data goes through Patchy.

### Sharing and finding

A published patch is shared with everyone in the company by default. Tier 1 may be made public so anyone can open the current version without a login; tier 2 is company-only. The owner chooses its audience with `patchy publish [file] --share company|public|teams`, with a `--team` for each team, or `patchy share`, using the repo id, file cache or explicit `--patch <id>`. A publish without `--share` preserves the audience. Owners and admins can change it in its Share dialog. Public tier 1 versions reach no data. A patch can instead be open only to some of the company's teams ([Patch audiences](#patch-audiences)), and shared with [guests](#access-to-a-patch) at other companies.

A person finds a patch in the portal or through its shared address. A patch's identity is its **id**, while its **name** is unique within the company. Two sales dashboards need different names, but renaming one never changes which patch it is. See [Addresses](#addresses).

**The portal is built.** Signed out, `/` shows the login door, which also gives the setup line as a copy line in its foot, since an agent told only the instance's address reads that page first. Signed in, `/` is **Home**, in the order people come for. **Needs attention** leads, only when something is wrong: the person's own tools that failed in the last 24 hours, each with View log, and, for admins, the company's connections that need one (an Attio key found writable, a mailbox whose server refused the password, a Pidgeon test key live patches use, or a connection disconnected while live patches declare it, a paused model role among them and, while the Models switch is on, a paused model provider whose roles they declare), each with its fix, and the person's own apps and computers whose access ended on its own in the last 30 days, each with Reconnect to Connect an app or Add a computer. **Your usual** holds up to four live patches the person opened most in the last 30 days; with nothing opened yet it is "Popular at" the company; it is left out below eight live patches. Then Home splits the company's live patches by tier: **Tools** is a table of every live tier 2 patch, A–Z, with its owner, the call summary on the rows the person manages, and Share on their own, which opens the Share dialog over Home; **Pages** is a narrow list beside it of the tier 1 patches whose served version was published in the last 14 days, newest first, each owner's newest once with "+N more" for the rest, at most five, then **All N pages**, a link to All patches' Pages counting what that lists, pages the person manages but can't open included. With no live page Tools takes the width; with no live tool every page, however old, lists in its place, the first twelve. Age hides nothing: every page stays on All patches, in search and in the switcher. A person's own patches are All patches' Yours. A blue dot after a patch's name, like unread mail, marks a colleague's live patch the person has never opened, wherever All patches lists it and in Home's Tools, Pages and Shared with you, until they open it; never their own, never in Your usual or the switcher. The sidebar's search covers every patch's name, title, description and owner and shows what it finds in All patches, and `/?q=` redirects there; a search that matches no live patch offers the line `Build us a Patchy tool for <query>` to hand an agent. A patch's title opens the patch itself everywhere it is listed, except a retired or deleted one's, which leads to its card; each row's menu holds Open in a new tab, Copy link and About this patch, with **Share…** for a live patch the person manages. Other companies' patches shared with the person follow under **Shared with you**, with who shared each, each opening the patch, or saying why its guests can't open it now, with **Remove…** in its menu, which asks first; it stays when the company has nothing live. **All patches** at `/patches` is the table of every patch the person can open, 50 to a page, filtered to All, Tools, Pages or Yours, with Needs attention and Retired and deleted while they hold something, each filter its own address; its headings sort it, each one way, as `?sort=`: Patch A–Z by default, Opened by when the person last opened each, newest first, with the ones they never opened after, Updated newest first and Visits most first, and the filter, clearing the search or owner chip, paging and the Share dialog's way back keep the sort, while a new search from the sidebar starts from Patch and Needs attention and Retired and deleted stay A–Z; the sidebar's search shows there as a chip that clears it, and so does `?owner=<user id>`, People's See their patches, which narrows it to one person's own. A row opens its patch from anywhere on it, and its other acts are in its menu, with **Share…** for a live patch the person manages; Needs attention lists a patch only to its owner and admins. For the tier 2 patches a person manages, All patches shows the last 24 hours' calls in a Failures (24 h) column, None, No calls yet, or how many failed linked to the log, never that a tool is healthy, and lists any that failed under Needs attention, and Home's Needs attention names an owner's own failing tools, each linked to its log filtered to Failed. Until a person has a live machine token, the **Final step** dialog sits over Home at each sign-in for their first week or their first three sign-ins that reach Home, whichever lasts longer, whatever the company has published: connecting an agent is the last step between a person and Patchy. Home stays itself behind it, inert. The dialog has no close button and Escape doesn't close it; **Later** hides it for the rest of that sign-in. It has two steps, giving your agent the copyable line `Set up Patchy using <instance>/llms.txt` and confirming the code the agent sends. It follows along on Patchy's own records, re-reading them every few seconds while the tab is visible and never through the device lookup's budget: its setup link says when their agent opened the line, when a login is waiting and how it ended, with **Get a new line** when it can't finish; a live machine token, the one the line made when there is one, marks the person connected, the dialog says "You're set" and lets go, and Home shows the first publication after that without a reload. On a phone it is a bottom sheet that says the step happens on their computer and sends them the address, and Later reads "Look around <company> first". Once it is put off, or its window has passed, Home offers **Connect your agent** in one line until they connect, unless a computer of theirs whose access ended is offering Reconnect, leading to the same steps as a page at `/guide`; with a live token `/guide` sends them Home. **New patch**, from the sidebar, opens over Home at `/?new`: connected, a starter line to give their agent and the computer it builds on; not yet, the same two steps. A sign-in is a session; the sign-ins that reached Home are kept for everyone's first four and for any in their first week, so someone who connected and later revoked every key never sees the panel again unasked. One line, "<title> is live", with Open and Copy link, sits at the top of Home for a day after the first patch was made. An owner whose patches are all off sees that nothing is live and a link to them. The title leads, or the name when the patch has no distinct title, in lists, tiles, search results, menus, dialogs, the switcher and the card's heading, less a trailing company name the patch's own HTML gives it (" · Brightline Studio"); search matches either. Your usual adds only whether it is a tool or a page and whose, since the person already knows those patches; Home's tables and All patches add the description's first clause. The card's heading is the title, with its kind and address beneath it and Copy. Ownership reads "You" in an Owner column, not as a tag. The card at `/patches/<name>` has one header on every tab: Share for a manager and Open, or Restore for a manager while an off patch can come back (asking first when its sources are off), and a menu of Open in a new tab, Copy link and, for a manager, Retire… and Delete…; a status line says who retired or deleted it, when, and when it is reclaimed, how many calls failed in the last 24 hours (on Overview, for its owner and admins), and, to admins, that its owner is deactivated. Overview shows the description, owner and deactivation status, who can open it (with Change for a manager), current version and publisher, its opens, the first three patches that read its shared tables or stores, and for the owner and admins the last three log entries under Recent activity; beside a live tool whose version has agent tools, **Your agent can, as you** lists them. Versions at `/patches/<name>/versions` lists every version, the served one marked Serving, and for managers each other one's Serve this version… asks in a dialog at `/patches/<name>/rollback?version=<n>`. The owner and admins also get Log at `/patches/<name>/log`, filtered by chips whose choices are links and grouped by day, and Settings at `/patches/<name>/settings`: the description, the icon, the owner with Reassign for admins, who can open it with Change (the Share dialog), and Take it down with Retire and Delete. **Share** and **Share…** open the Share dialog over the page they were chosen on, Home, All patches or the card (over Overview from Log), which `?share=<name>` asks for: an email field to invite a guest, suggesting the people the company has shared with before, the people with access, its owner and its guests with their company and Remove, and why its guests can't open it while they can't, then general access, People at the company or Anyone on the internet, and Copy link, Close and Save. Save submits audience edits from the dialog footer; Close dismisses without submitting those edits. Owners and other authorized sharers see the saved Company/Public audience or all granted team names alongside the owner and named guests. Each add, remove or change posts and comes back to the same page with the dialog open and a receipt in it; a refusal shows under the field with the email kept. Saving Anyone on the internet asks in the dialog, saying anyone with the link can open it without signing in, and Make public applies it, rechecking everything the save checks. A tier 2 patch can't be public, so its only choice is the company, with why; while a patch is public its guests stay listed, keeping their access for its way back, and inviting waits. On a phone the dialog is a bottom sheet. Retired and deleted cards remain at their names until reclamation. Retire, Delete, off-source Restore and admin-only Reassign ask in a dialog over the card's tab, each at its own URL under the card's. An inline restore that discovers off sources answers 409 with the restore confirmation and does nothing until acknowledged. `/<company>/<patch>` stays the patch itself. The portal uses Patches' discovery query, limited to the viewer's company, including its public patches.

Signed-in pages share one sidebar of places: **Home**, **All patches**, **Your agents** (`/agents`) and **Settings**, the company's management, which opens on **People** (`/settings/people`) and, while one of its pages is open, shows it under Settings beside **Teams** (`/settings/company/teams`), **Integrations** (`/settings/integrations`) and **Agent access** (`/settings/agent-access`). Patches, the person's and their colleagues', live in Home and All patches, never under Settings. ⌘⇧K's switcher lists the same places. Their old addresses, `/machines` and `/company/…`, keep working for good, since released skills and CLIs carry them: a GET redirects permanently to the new address with its query, `/machines?agent=<app>` to `/agents/connect?app=<app>`, and a form posted to an old address is answered as at the new one. Every role sees the same places; what a member can't change is read-only on its page. The company's name heads the sidebar as the link Home, with the patch search and **New patch** under it; New patch opens Home at `/?new`. The place a page belongs to is lit, and its `<title>` reads "Heading – Place – Company", naming the place once. Below 1024px the sidebar folds into a top bar of the company's name, the search and Menu, which opens New patch, the same places and the foot, without script. The sidebar's foot holds **What's new**, **Tell Patchy** and the account menu, with the person's name, email, Your agents, the single-key shortcuts switch and Sign out. A form that changes something leaves a **receipt**, one line naming what it did ("Revoked Studio Mac mini"), shown once at the top of the page it lands on. **What's new** opens up to five headlines of the changes released since the person last looked, or the latest once they are caught up, each with its kind (New, Improved or Fixed) and linking to that change, then See all changes; a dot shows while there are any, and opening it clears the dot. The changelog has a page per month, such as `/whats-new/2026-11`, and `/whats-new` shows the newest: its days newest first, each change one line that opens in place to its detail and its permalink, `#change-<release>-<n>`, which opens it; the changes new to the person are open and marked, and each day's unnoticeable work is folded into one behind-the-scenes line. Opening the newest month clears the dot as well; an older month leaves it. A link out of the panel or a month carries the marker it was drawn with as `?since=`, so the month it opens still marks what was new to them. Entries ship with the server, written in plain words by the agent that deploys from the PRs merged since the last release, so production lists exactly what it runs. An entry about what only some instances have, such as Clerk's sign-in, Tell Patchy or the machines Patchy runs, says what it needs of the deployment; an instance without it leaves the entry out of its pages, its feed and the dot's count, and a release with nothing else to show. Anyone, signed in or not, can read the New and Improved changes at `/whats-new.json`, which patchyhq.com's own What's new page reads; Fixed changes, behind-the-scenes lines and PR numbers stay out of it. Each person's place is kept on their account, so it follows them across devices; a new member starts caught up. First-party pages compose one component set (buttons, fields, notices, badges, rows, tables, menus, dialogs, steps, copy lines and marks) and five page templates, Index, Detail, Settings, Flow and Door, and carry no styles of their own: the build fails a page that styles itself or draws a component by hand. Every first-party page outside the app shell is a **door**, one card on the grid canvas drawn from one template: a kicker, the title, its body, one primary action and at most a quiet second, and a foot that names who is signed in with the way out. Sign-in, create-or-join, beta links, device login and consent and each of their outcomes, deactivated and refused pages, error pages, the dev persona picker and Serving's 404, stopping and needs-rebuild notices are doors. A retired or deleted patch's address is an app page, not a door. Portal not-found pages keep the app shell.

**The switcher is built.** Mod+Shift+K (⌘⇧K on a Mac) opens Patchy's own menu, **Go to…**, from inside any company patch the person can open, a guest's view of a shared patch and their own company's public patches included, from every signed-in portal page, and from every notice that stops them, such as a revoked version or a patch that needs a rebuild. It opens at once over the dimmed page, with nothing on screen to open it and nothing that animates. With nothing typed, the patch they were last in comes first and lit, so ⌘⇧K then Enter flips back to it as Alt-Tab does; a flip from an older version lands on the patch's current one. The next five patches they opened last follow, and patches they have never opened fill any slots left, the company's before those shared with them, each by title, six in all. So a new member or a guest sees patches straight away. With nothing to flip back to, no patch is lit; the first row after them is. Then comes **This patch**, the card's Overview and Versions, with Log and Settings for its owner and admins, and then **Patchy**, its places and What's new with its dot. A guest never gets This patch, and the patch on screen is never a row; on a patch's needs-rebuild notice, that patch counts as the one on screen. Typing filters everything: each word matches the start of a word in a title or name, initials match ("sh" finds Sales HQ), and from three letters a match inside a word counts, lower. The arrows move, Enter opens, ⌘/Ctrl-Enter opens a new tab, and Escape or the key again closes it, putting the cursor back where it was, in the patch's own field too. It lists the person's company's patches and the patches shared with them, never another company's public patch; a shared patch drops out while it is public. The tab keeps its last list, so it opens without waiting, and refreshes it from `/switcher.json` on each page load and on opening after a minute, which drops a revoked or retired patch at once, even from an open menu; signing out forgets it. A public patch's page for anyone outside its company, a signed-out person's notice and `patchy dev` claim the key and open nothing.

**Agent discovery is built.** `patchy list` and its release-bound skills let agents find tools by description, inspect a candidate's tables, stores and reads with `list <patch>`, then check keys and types with `list <patch> <table>` before adding a shared table by canonical patch id. The CLI runs anywhere under the saved login and never reads `patchy.json`. `list` and `list patches` both group rows Yours, Company, then Connections. Patch rows lead with the id, then name, state, owner with `· deactivated` when applicable, current version and the description's first line or `(no description)`. Deleted rows show `deleted · gone in N days` from the server's `purgeAt`.

`--state live|retired|all` defaults to `live` and governs patches at all three levels. Names resolve only non-deleted patches; a pasted URL resolves by its final path segment. A deleted patch needs its id and `--state all` at both detail levels. A resolved patch outside the requested state receives the API's `wrong_state` refusal, exit 2, with guidance such as `retired; pass --state retired`. Only patches the credential can open appear; unknown, foreign, disabled, gone and unopenable references all answer 404. "No match" means "none you can use"; the skills teach checking `--state retired` before concluding a tool does not exist. `--mine` applies only to the top level, and `--all` only to `list connections`, not one connection's detail. Patch flags do not apply to connections; wrong-level flags are local errors.

Patch detail returns cumulative inventory and reads across retained versions, not dependants or version history. Table detail returns column kinds, optionality, explicit defaults including `null`, ref targets, indexes with `unique`, sharing and schema revision, never rows. An unavailable company database yields `inventory: null` and text `Tables: unavailable`, not empty definitions. Shared live tables and stores carry copy-ready `patchy add shared-table <patchId>/<table>` or `patchy add shared-store <patchId>/<store>` hints. Agents branch on `declarable` and `reason`, not the human `hint`; unshared resources name the owner and off sources need restoration. Store reads and dependants use a `store` field, never a `table` field.

`list connections [--all]` lists the company's connections, with offered integrations when requested. Connected entries carry an `add` hint; disconnected ones carry `reason: not_connected` and a `/settings/integrations` pointer; an IMAP connection whose server refused its password carries `paused: true` and a hint to ask an admin to replace the password or test it, instead of the `add` hint. A GitHub connection whose account suspended the App on GitHub carries `suspended: true`, with a hint saying calls fail until it's unsuspended there. A model role, listed only while the instance's Models switch is on and only to the people its audience admits, carries its `kind`, `decision` or `text`, and its `patchy add models/<handle>` hint; paused, or on a provider that is paused, it is disconnected with a hint saying which, and no answer names its provider. `list connections <integration>/<handle>`, or a handle only one connection has, returns the current immutable snapshot with its revision and `takenAt`. A handle is unique within its integration, so `postgres/warehouse` names one connection. A null snapshot is unavailable, not an empty database. A role's detail is answered only to a caller that names `models` among the integrations it decodes, as current CLIs do, so a CLI that doesn't name `models` gets the 404 of an unknown handle. Discovery reads no source rows or credentials.

Every discovery level accepts `--json`. The top level merges `{ patches, connections }` from `GET /api/patches` and `GET /api/connections`; other levels print their wire body without an `ok` wrapper. Agents filter those documents locally. Patch detail includes `descriptionUpdatedAt` for repo synchronization. The patch read query carries live dependant edges for the portal, while agent detail exposes inventory and reads.

### Patch audiences

A patch is open to its company, to the people on one or more of its company's teams (up to 100, by union), or to anyone with the link (Public, as above). Named guest grants add to that audience and stay through its changes. The audience must include the owner: one of its teams admits them, or it is Company or Public. Whoever may set it may name any team.

A first publish commits its version and audience together, defaulting to Company, so a team patch is never briefly company-wide. Later publishes keep the audience unless one is given. The owner and admins change it without publishing, on a live or retired patch and on a deleted one inside its recovery window, which is how a team stops being named before it is deleted.

Clients released before team audiences read a two-valued scope, so a team patch reports Company to them, and every response also carries the exact audience. A request from one naming only a scope is refused for a team patch rather than widen or ignore it.

Access is the union of the audience and guest grants, checked on every request; a removal takes effect on the next request and on open live subscriptions. Narrowing an audience while live patches read its tables or stores asks for acknowledgement first, naming the ones the actor can open and counting the rest. A publish or share warns when the audience reaches people its shared sources don't, whose reads then fail, or lets people use a team-only connection they aren't on through its handlers. Shared tables and stores are read as each viewer ([Shared-source access](#shared-source-access)).

**Management without content.** Admins manage every company patch, and an owner theirs while they can open it: its title, owner, audience, state, guests and dependants, and changing its owner, audience and sharing, retiring, restoring and deleting it. Its description, versions, log, `pull`, agent tools and which version it serves need content access, which only its audience and guest grants give; an admin gets it as anyone does, by being on one of its teams. An admin's agents see only what the admin can open. A management flow shows a bounded impact summary for the act being taken, the identities, states and reach counts of the sources and connections it affects, and never their rows, schemas, handler code or SQL.

**Owner history.** A patch's owner and admins see every audience change someone other than the owner made, and every admin added, by anyone, to a team its audience named at that moment. Each stays as it happened: a later demotion, or the patch going Company, doesn't take it back.

**Stuck owners.** An owner who can't open their patch can neither publish to it nor manage it. They see that they own it and are told to ask an admin, whose Needs attention lists it; the admin reassigns it to an active person who can open it.

### Updating, retiring, deleting

Updating is publishing again. A patch stays live until someone retires or deletes it, or the operator disables it. Visits count successful origin requests; they do not change a patch's lifetime.

A patch is **live**, **retired** or **deleted**. Retire takes a live patch off its address indefinitely and keeps everything. Delete takes a live or retired patch off and starts a fixed **30-day recovery window**. Restore brings a retired patch back live at any time, or a deleted patch before its recovery deadline, at the same address. After the window, the deletion sweep reclaims the patch, its versions, tables, files and names. Names remain reserved until reclamation, and nothing can restore a deleted patch after its recovery deadline.

A retired or deleted patch denies shared-table and shared-store consumers on their next read. Restore brings consumers back without changing their declarations. Retire, delete from live and a publish that unshares a table or store list live dependants by name and owner and refuse unless the API request carries `force`. Restore similarly warns about retired, deleted or gone sources declared by its current version. **Rollback** moves the served-version pointer to any retained version, creates no version, and leaves data, provisioning, sharing, description and name unchanged. Every version is kept.

Owner machine tokens can call the lifecycle API through `retire`, `delete`, `restore`, `rollback` and `describe`. The service admits owner and same-company admin actors for management, but reassignment to an active company member is admin-only and publish stays owner-only. Every act records its actor, time and latest act label. Each portal form checks its own precondition in the mutation transaction. Stale fields answer 409 with a fresh card naming who did what and nothing changed; invalid descriptions and typed delete-name mismatches answer 422 with the submitted text; member POSTs answer 403 with the read-only card. CLI `--force` accepts reported breakage and `--yes` confirms deletion; both are required when deleting a live source with dependants. Portal confirmations name the dependants a retire or delete breaks, or the off sources a restore will error on, and pressing the act acknowledges them; delete also asks for the patch's typed name. Every portal form, including Restore on an off patch's address, carries the patch's id, so a form left open after its name passed to another patch refuses with nothing done. Delete states the reclaim date; deleting a retired patch starts the 30-day clock without repeating the dependant warning. Reassign offers the active company members to choose from, rechecks the target and expected owner on submission, and changes nothing when the current owner is chosen. **Disable** remains the operator's separate take-down, never owner-restorable.

Address notices are built. A retired or deleted patch's address, numbered version URLs and content URL show an active colleague a private, uncached page on the app shell with its state, who took it off, when, and days left from `purgeAt` for a deletion. The owner or an admin gets Restore until the recovery deadline: a button when the current version's sources are live, or a link to review the off sources. Every colleague gets a link to the patch's card. Signed-out readers keep the login door, even for a formerly public patch; another company's member gets 404. Disabled and reclaimed patches answer 404 for everyone. Existing public caches drain within a minute.

### Describing a patch

**Patch icons.** Home, pins, the switcher, the patch tab and Desktop show the same symbol on a tinted tile. The owner or an admin who can open the patch can choose **Change icon** from its menu or Settings. The choice applies to everyone. **Reset** reveals the latest published icon or the automatic one. Desktop opens the same picker from the sidebar or Today.

The builder can give `patchy.json` an `icon`, or use `--icon` when publishing an HTML file. The generated `patchy-look` skill lists the symbols and tints and explains how to draw a custom silhouette with a light company color. Without a choice Patchy uses words in the patch name, then a document for a page or a stable abstract shape for a tool. Omission preserves a previously published icon and `null` clears it. Publishing never replaces a person's choice. Both icons belong to the patch and survive rollback and restore.

The backend stores a patch's **description** with its editor and edit time. It accepts at most 500 Unicode code points after whitespace collapse and trimming, with no control characters. The owner can edit it over the API while live or retired; service admin actors can do the same. Publish accepts the manifest description or file metadata description and returns the stored value and stamp. Omitted descriptions preserve the cloud value, and existing patches start empty. Rollback and restore never change it; edits create no version.

The description sync is built. `init --purpose` writes `description` in `patchy.json` and refuses more than 500 normalized Unicode code points. Repo publish requires nonempty text, sends it in the manifest and saves the returned stamp as `descriptionSyncedAt`. At `refresh`, a new `dev` start and fresh `publish`, a newer cloud stamp pulls down the cloud text and prints a notice, including the replaced local text when different. Local edits do not move the stamp; unchanged cloud metadata leaves them alone. Publish sends the pulled text. `describe` updates the cloud and rewrites a targeted repo in one run; `--clear` explicitly empties it. File publish accepts `--description`; omitted, the cloud value stands. Repo mode refuses that flag and points at `patchy.json`. The portal card edits the same cloud description while live or retired, shows its editor and date, and preserves submitted text on validation errors.

Primitive descriptions stay in `patchy.config.ts`. At refresh, a new dev start and publish, a definition changed since its last generation with byte-identical description triggers a reminder to check the text. The command proceeds, with notices in `warnings` under `--json`. Purpose in `AGENTS.md` is independent of both description sources.

### Patches and other patches

A patch may declare and read another patch's shared table or shared file store in the same company. Every table and file store is shared unless its definition says `shared: false`, so a tier 2 patch can build on any patch its builder can open without the source's owner republishing. Tables never leave your company. A shared table can be read by your company's other patches; an unshared table is reached only through its own patch. Unsharing is not privacy from colleagues: anyone who can open the patch still reaches its rows through it. Only tier 2 declares and reads other patches' tables and stores, from tier 1 and tier 2 sources alike; to depend on another patch, use tier 2. The declaration names the source patch's stable id and resource, never its address or name; it grants no access of its own. The viewer must be able to open the source and the resource must remain shared. Extending shared rows means defining an owned table keyed by source ids and joining the two reads, not changing the source. Calling another patch's code and extensions that plug into another patch remain promised, not designed.

### What a patch is not

Not a **connection** (a connected source belongs to the company, or in the future a user, and a patch uses it), not a **primitive** (a patch defines its own and declares those it uses), not a **company**, not a **version** (part of a patch), not an **agent** or a skill (builder agents make patches, worker agents use them). A patch can own tables and files; it is not itself a table, a connection, or the people using it.

## Runtime tiers

A tier determines where a patch's code runs. Tier 1 runs in the viewer's browser, as the viewer. Tier 2 adds server handlers that Patchy runs while someone has the patch open. Tier 3, execution with no viewer present, is the next line of work. Tier 4, an agent's own computer, remains beyond it.

### What a tier changes, and what it never changes

A tier changes where code runs, not patch ownership, declarations, versioning or addresses. Company patches use the same sign-in door on every tier. Public sharing is available only below tier 2. Tier 2 publication runs on dev/test instances and production hosts configured with the ECS fleet.

Tier 1 can be **public**, open to anyone with the link. A public tier 1 patch can run browser code and use the shell's route bridge, and reaches no data: its `me()` answers null, and tables and files are unavailable on public versions. **Public tier 2 is deferred**: the patch identity grants no anonymous access. `tier2_not_public` refuses public sharing of a served tier 2 version, and a tier 2 publish to a public patch requires explicit `--share company`.

The [serving guarantees](../packages/serving/GLOSSARY.md) distinguish patch content from its first-party shell: a public shell starts only Patchy's broker and switcher relay, never analytics. A company shell also loads Clerk's headless client and Patchy's external session initializer; a public shell loads neither. Only the current version of a public patch is public; older versions stay behind the company door. A public patch's own signed-in members get the same public page with their switcher and the session's scripts on top, never stored, so the patch reads the same for them as for anyone. Caching is keyed to sharing: a minute at most for the current public page at its address and numbered version URL, never for a doored page or a public one that sets a cookie. Pages stay open to any agent that may open them, never bot-blocked; an agent reads a company page through its user's signed-in browser, not a machine token. The host knows who opened a company page in order to let them in, and remembers what each member opened so their own Home can put their usual patches first; nobody else, owner or admin, sees that record. Of opens, the one business event is each member's first open of a colleague's patch, by ids, to count [activation](#analytics); the request diagnostics every page already sends to Patchy's analytics, as `wide.request`, carry the viewer's and the patch's ids on every company-page open, repeats and owners included.

Desktop Chromium-based browsers, Firefox and Safari are the supported browsers: CI
runs the tier 1 browser suite in each, Safari's as WebKit on macOS. Mobile is
outside this release's supported runtime.

### Tier 1 — browser

Code runs in the viewer's browser and, on a company version, acts **as the viewer**. It never holds the Clerk session or an integration credential. It can learn the viewer's user and company claims; an admin hint is for presentation, not an extra permission. It reaches only its own patch: the patch's own tables and files through Patchy, which authorizes the call against the loaded version and the viewer's current access, the viewer's identity and the shell's route bridge. Other patches' shared tables and stores, the member directory and company integrations are tier 2's, reached through handlers; a browser call to any of them is refused `server_required` at every tier, including on retained and restored versions that declared them. It cannot use the viewer's broader account or admin powers. There is no direct outbound to third-party APIs, credentialed or not.

**A tier 1 patch acts as you, only through Patchy, and never holds your login. What you do inside it can be saved in its own tables, which your colleagues can read, and every write is logged for your company's admins. It reaches nothing outside its own patch, and a link in it opens another site only when you agree.** Public shells load no analytics and no session. Company shells maintain the session.

The shell binds one document, patch and version through a nonce-checked message
channel. Tier 1 content is served on the same host in a sandboxed, opaque-origin
frame; both the response CSP and the iframe allow scripts and printing. The
content has `connect-src 'none'`, and the shell's `frame-src 'self'` contains
frame navigation. The shell validates operation arguments with the same wire
schemas as the server; patch code has no direct runtime HTTP channel.

Every company document on tiers 1 and 2 opens a shell-owned stream: tier 2 at bootstrap,
because it carries the cold start, and tier 1 once its page connects through the SDK. A
page that never loads the SDK just renders without a stream, so no notice stops it and no
new version is announced to it.
Publish and rollback announce the served version without reloading the frame or
discarding input. A bottom-centre notice offers Reload; Not now lasts until the
next publish, and Hide collapses it without dismissing. The tier-upgrade state
"Reload to keep saving" cannot be dismissed. Rolling back to the loaded version
clears the notice. Public tier 1 documents open no stream.

The shell reconnects after a network cut or host restart, keeping its loaded
version and last subscription values. A reconnecting pill appears after two seconds
and clears only after every desired subscription reaches its reconciliation fence.
Hidden documents suspend after 30 seconds and reconnect on return. Presence is
the open connection, never a heartbeat or stored lease. Retirement, deletion and
session loss stop the document; every reconnect rechecks eligibility and authority.
A stale session token asks the browser to refresh rather than discarding the draft.
Version revocation is undecided in [#425](https://github.com/allisonmahmood/patchy-cloud/issues/425);
the wire reserves its frame, but there is no version-revocation operation or state.

Tier 1 owned-table `list` and `get` reads support `.subscribe` and `useQuery`;
they are the only subscriptions tier 1 has. A colleague's write updates subscribed
results without a reload. Missing rows remain subscribed at table grain. Errors
preserve the last successful value.

Tier 2 server queries support the same `.subscribe` and `useQuery` interfaces.
The host traces callbacks, including refused reads, to the resource owner rather
than the shared alias. Successful runs replace the dependency set even when the
result is unchanged; failed runs retain previous and attempted resources.
A source unshare keeps the last value and reports a recoverable refusal.
Resharing wakes it, including when its first run was refused. Handler failures,
invalid results and a missing loaded handler end only that subscription, keeping
its last value. Publishing does not replace an open document's loaded handlers.
Mutations return their committed revisions; pages render from subscriptions.

Resource writes and patch lifecycle changes commit durable revisions with their
data. Post-commit hints reach other hosts through Postgres; reconciliation checks
revisions every 30 seconds by default and on reconnect, so a missed hint cannot
leave a document permanently stale. Reconnect never replays a mutation.

A link to another site opens through the shell. A click on an `<a href>` to an
http(s) address elsewhere, whatever its `target`, and the client's `openLink(url)`
from a button, send the address to the shell, which asks the viewer in its own
link dialog and opens a new tab, with no opener or referrer, only when they
agree. The switcher relay catches the click, so this holds for every page Patchy
serves, single HTML files and versions already published included. Always
remembers the site for that viewer and patch in that browser: its later links
open at once under a chip whose Ask each time undoes it. The dialog appears only
right after the viewer pressed something. Links to Patchy's own pages and
`mailto:` are not offered.

Unsupported: outbound fetches, popups (`window.open`), top
navigation, in-frame downloads, cookies, localStorage, IndexedDB, workers,
camera, microphone and geolocation. Builds warn where a page's script opens a
window or navigates with `location`. Clipboard write is delegated, not clipboard
read; copying must be user-triggered and show a visible failure when refused.
Routes, back/forward and downloads belong to the shell; own-file images use
frame-local blob URLs. Public company-data refusals are errors for patch code
to display, not stopping notices.

Access loss is a first-party notice the patch cannot hide. Session expiry or
account changes are refused before another operation executes, stop the patch,
and require a whole-page reload after sign-in. Already-dispatched work keeps its
original principal; a navigated document receives neither its port nor its replies.
Unanswered tier 1 operations have an unknown outcome and are never replayed.
Tier 2 queries retry a lost reply once; mutations offer only explicit keyed
`retry()`, and actions never replay. A stale shell refreshes once, bypassing its
cache; a persistent mismatch stops visibly, while a retired wire shows the
needs-rebuild door. See [ADR-0010](./adr/ADR-0010-sandboxed-frame-and-broker.md).

The browser's runtime operation path admits `me`, owned-table operations and
owned-file operations. Shared-table and shared-store reads, member-directory reads
and integration operations are tier 2 handlers' callbacks: from a browser they are
`server_required` at every tier. A company version returns its active viewer and
company; a current public version returns null for `me` and refuses every data
operation, even to a signed-in viewer. Browser sessions, never machine tokens, enter this path; wire and
principal headers bind each request. Mutations and Postgres calls additionally
require the exact shell Origin, and file reads, like the live stream, require same-origin
fetch metadata, or, on a self-hosted instance at a plain-HTTP address away from loopback, where
browsers send none, the principal header in its place.
The runtime records table and file mutations and integration calls before execution.
Default limits include 300 calls per viewer per patch per minute, 32 outstanding
requests and 64 MiB held per frame; the data-operation limits are below.

Each runtime HTTP call, including file-byte requests and refusals, also emits one
server-side [wide event](../packages/analytics/GLOSSARY.md) with its outcome,
duration and attributable company, patch, version and viewer ids. Events go to
stdout and, when configured, PostHog. They are unsampled and best effort, separate
from the attributed runtime log and billing records. A lost process can lose its
last events; no request waits for delivery.

The [limits registry](./limits.md) is the source for release contract bounds and
operating defaults. Contract bounds cannot change through production deployment
configuration. Controller code can set and remove company operating overrides,
with the actor, effective values and configuration revision kept in history.
Runtime, the callback gateway and the execution supervisor enforce tier 2 bounds
from that registry; the generated server skill describes the same contract limits.

Tier 1 runs only while the viewer has the patch open. It cannot run background work or server-side patch code, but its writes persist: a saved photo or table row remains available to other admitted viewers after the browser closes.

### Tier 2 — hosted

Tier 2 runs request-scoped handlers exported from `server/*.ts`, named by module
and export. It is not an arbitrary app listening on a port. A handler is a query,
mutation or action. The generated page client calls handlers, never name-based
tables, stores, shared resources, connections or members. Its shell operations
remain available for identity, routes, file handles, uploads and downloads.

Queries read under one read-only repeatable-read company snapshot. Resource-free
queries need no company database, and member-directory reads use the platform
database outside that snapshot. Mutations group owned-table operations and a
validated result into one host-owned serializable transaction. Serialization
conflicts re-run the whole handler for at most three attempts within the original
five-second deadline. Exhaustion is `write_conflict`, not capacity refusal `busy`.
An explicit `retry()` after `unknown_outcome` resends the same mutation key and
arguments, recovering a committed result without duplicate writes. Actions have
no transaction. They transfer file bytes, read company integrations as the viewer
and run sibling queries or mutations under their remaining deadline. Actions
are never replayed, and each nested mutation owns its transaction.

The host validates arguments and results, authorises callbacks and settles admitted
work independently of the browser connection. After company task admission a
top-level call gets 10 seconds to prepare, including reading the bundle and
loading the version's process. If that runs out, Patchy returns `busy` with
`tier2.prepare.deadline` before the handler runs. Once the process is
ready, a query gets 3 seconds, a mutation 5 and an action 60. Retries, backoff
and one rebind after a pre-dispatch refusal spend the time left. Nested calls use the parent's process
and the earlier of their own and the parent's deadlines.
At the execution deadline, the host fences effects and starts bounded
cleanup; unresolved commit outcomes remain `unknown_outcome`. The supervisor kills
work that continues a second past its deadline or stalls its event loop for six
seconds. Guest memory may survive between calls, but is not durable state, and
patch code has no supported background execution.

Behind the Models switch, an action may call the company's model roles. It makes
at most four model calls at a time and 200 in all, across every role it declares;
its client holds the rest unsent, and the host refuses a fifth in flight. With its
first model call that passes its checks and is admitted, the action moves from its
action slots into the model pool, 4
actions per person and 24 per company on each host replica, 64 per replica, and
stays there until it ends, so actions waiting on a model leave the slots quick
actions use. A call can wait for capacity before it is sent; `busy` refuses it for
capacity, nothing sent. With under 2 seconds of the action left it is refused
`timeout` with `sent: false`, and a sent call's provider request is cut off a
second before the action's deadline. [Calling models](#calling-models) has the
rest.

The ECS fleet binds one Fargate task to one company from a pool of spares.
A released task stops and is never reused. One workerd process runs each loaded
version. The company task is the security boundary; separate version processes
isolate failures, not companies. Each task shares its CPU across
the supervisor and all loaded processes. Process separation does not promise
unchanged sibling latency under CPU contention.

A company task is a box of one of two sizes, decided each time the company claims
one. A full box has one vCPU and 2 GiB. A small box has half a vCPU and the same
2 GiB, so every memory and process limit holds unchanged; it is for a company with
exactly one active member, so a person using Patchy alone is cheap to run, and
inviting a second person makes the company's next box full. Guests never count.
Nobody chooses a size or converts anything. A team is never put on a small box,
and a one-member company never waits while a full spare is ready: it takes the
full one. Small boxes sit behind one fleet-wide switch that an operator turns on
and off; it is on in production, and turning it off makes every company's next box
full. Starting a version takes
about twice as long at half a vCPU, and the fleet's budget counts vCPU, so two
small boxes take the room of one full box. The local task provider exercises
the controller with separate supervisor processes; it does not prove Fargate
containment. [ADR-0012](./adr/ADR-0012-credential-free-execution-service.md)
records the engine and hosting contract.

While the company starts, the shell holds handler calls before admission or
deadlines begin. After two seconds, a cover replaces the frame on first open
and on resume. `ready` releases held calls. After 40 seconds without a binding,
held calls fail `busy` and are never replayed; the cover offers retry and binding
retries use backoff. The shell's states, downloads and log follow
[Allison's #385 pick](https://github.com/allisonmahmood/patchy-cloud/issues/385#issuecomment-5862481797).

**The log view is built.** A patch's current owner and every company admin read
its log in the portal at `/patches/<name>/log`; reassignment moves the owner's
access. Each row is a top-level invocation, newest first: who initiated it, the
version, handler and kind, the settled outcome and timing. It expands into the
calls it made and nested handlers, each with its effective principal ("as the
patch" or as the viewer), and the patch's `ctx.log` lines. A reply the page never
received still shows the real settled outcome, marked "reply not delivered". The
page pages 25 entries at a time by cursor. Filters by outcome, person and handler
search 1,000 entries at a time, and the page says when older entries lie beyond
that window. Calls to a company connection name it by handle. An entry shows at
most 50 steps, outermost first, and says when it made more. It is an attribution record, not an access
audit, and `ctx.log` text is the patch's own. The card shows the owner and admins
the last three entries under Recent activity. Their agents read the same log with
`patchy logs`, a page of up to 25 entries at a time, failures only with `--failed`,
so a builder agent can fix a published patch without the log being pasted to it.

Metering records calls and database-held milliseconds from the first admitted
invocation, independently of best-effort request events. Invocation rows record
host elapsed time, guest-reported time, callbacks, argument and result bytes,
attempts and outcome. Quiet top-level queries instead increment exact UTC-minute
rollups; queries that log or fail and nested queries have invocation rows, never
both records for the same run. Settlement atomically deduplicates each rollup
increment by run id for one hour. A client retry is a new run.
Quiet query replies do not wait for persistence. Settlement retries recoverable
SQL failures, including ambiguous acknowledgements, with the same id for at most
five minutes. Exponential delays start at 100 milliseconds, use jitter and cap at
10 seconds. The budget covers stalled SQL as well as retries and ends before the
deduplication window. Permanent failures and exhausted budgets produce a safe
diagnostic and stop settlement. A host crash or abandoned settlement can lose a
run; a lost acknowledgement can leave an already-counted run. Dedup-id pruning
is separate from the atomic increment, so pruning failures do not replay it.

Database time excludes connection queues and includes a nested call's held
connections in its parent action. Host elapsed time, guest time and database time
include child work; do not sum them across an invocation tree. Callback counts,
bytes and attempts are additive. Request events report observed limit peaks with their effective
configuration revisions and name the highest peak-to-bound ratio in
`closestLimitId`. They are not metering storage.

The metering model records bound seconds, database time and calls; billing decides
what is priced. Binding history now records bound seconds through release or the
provider's observed stop time. Process reports record CPU seconds and peak RSS.
An action's database time includes its nested queries and mutations.

The promise: **A tier 2 patch's server code runs on Patchy's machines,
never on yours. It holds no login and no credential and has no path to the
internet: everything it does goes through Patchy, as you, while you have the
patch open or your agent is calling it. It reaches outside systems only through
your company's integrations, and every write is logged for your company's admins.**

Patchy admits new work while a viewer has the patch open or their agent is
calling it. Already-admitted work finishes after departure. An open patch keeps
its company's task only while its viewer is using it: after ten minutes with no
calls and no change to what it subscribes to, the tab lets go, though its screen
stays usable and live updates still arrive. The company task is released after
thirty minutes with no active tier 2 documents and no admitted work, including
retries, nested calls and cleanup (ten minutes on a small box), so the next
action after that may wait for the company to start again. An agent's call is
admitted as its person and keeps the company task for a minute after it settles,
on a clock of its own that never touches the thirty-minute one; the task is
released once both have run out ([Bounds](#bounds)). Bringing a whole app would
be a second runtime with different limits; it is not supported.

Server-side calls use two identities. The **initiating viewer** is the person
whose live session, or whose agent connection, admitted the invocation. The
gateway chooses the **effective principal** for every callback: the patch
identity for its own tables and stores, the viewer for shared resources and
company integrations. Own resources inherit admission; access to company
resources is re-checked live. The patch identity is its id, not its owner's
account, so owner deactivation and reassignment do not change its authority.
Guest code cannot select a principal or receive a login, database credential or
object-store credential.

When a patch asks for data the viewer may not reach, the viewer is told plainly that this is their access, not the patch being broken.

The server runtime supports the release-tested `Intl` formatters (including exact
decimal-string number formatting), Web Crypto, `TextEncoder`, `TextDecoder`,
`structuredClone`, `URL`, `URLSearchParams`, `atob`, `btoa` and `BigInt`.
Bundles are single closed modules. Outbound fetch and sockets, Node globals,
`eval` and `new Function` are refused. Node's built-in modules are unavailable,
apart from workerd's minimal `node:process` stub: it is present, its environment
is empty, and it is not supported. The engine's own `cloudflare:` modules load
too; they are not supported, see no bindings and reach no network. Other workerd
APIs are incidental, not a supported contract; the exact list and engine pin live
in ADR-0012.

### When access ends

Removing someone from a patch's audience, by changing its sharing or a team's members, takes effect on their next request. Calls, live queries and the callbacks that act as the viewer, on shared sources, the member directory and connections, check the viewer's current access; callbacks on the patch's own tables and files act as the patch and keep the call's admission. Each live result is checked again before it is delivered, a team change during a run that read a shared source discards that run, and a sharing or team change closes the live documents of viewers who lost access. Work admitted before the change may finish, a mutation included; nothing delivered or committed is undone. Restoring access admits them again.

### Tier 3 is next

Tier 3 starts work without a viewer present: inbound HTTP routes, webhooks,
schedules, unattended imports and automations. It is not built or specified by
the tier 2 contract. Tier 2 supports an interactive CRM, not unattended execution.

### Declaring and changing a tier

The tier is explicit in `patchy.config.ts`. Edit it and run `patchy refresh` before publishing a change. The CLI checks both graphs: `server/` and `agent/` require tier 2. A config still at tier 0, from before tier 0's pages became tier 1, is refused with how to move it to tier 1. The server re-derives tier 2 descriptors from the stored server module. Dev and test instances admit tier 2; production requires fleet execution. Claiming a higher built tier than the code needs is fine, and tier 2 with zero handlers publishes with a warning.

To move from tier 1 to 2, set `tier: 2`, create `server/` handlers and refresh.
Refresh adds the exact `workerd` pin, generated `server.ts` and `patchy-server`
skill. The generated client is server-only; typechecking identifies direct
resource calls to move into handlers. A public patch needs `--share company`
on that publish.

To move from tier 2 to 1, set `tier: 1`, remove `server/` and `agent/`, and refresh. Refresh
removes those tier 2 managed parts, the one tier-keyed exception to sticky
skills. Typechecking identifies `patchy.server.*` calls to rewrite. There is no
codemod or tier-change command, and refresh never rewrites application source.
Serving a tier 1 version by publish or rollback permits public sharing again.

A **version** has exactly one tier; the patch's tier is the tier of the version it serves. Changing tier means publishing a new version, not moving an existing one in place. Primitives belong to the patch, not its tier, so their data persists across the change. Rollback selects the older version's tier without rolling back cumulative provisioning or sharing flags.

The runtime loads the served tier beside the loaded version at admission.
While a patch serves tier 2, an older lower-tier document gets `me` only;
every other direct operation is `server_required`. The `served` frame makes
the shell show "Reload to keep saving". Rollback to tier 1 reopens tier 1
documents' direct operations. Rollback to the loaded version clears the notice.
A tier 2 client remains server-only after any rollback. Its shell exceptions are
`me`, the route bridge, authorized file-handle redemption and stored-file downloads,
generated-file downloads, and staging or discarding uploads. Name-based tables,
files, shared resources, connections and members remain behind handlers.

## Companies

A company is the tenant for its patches, users and connections. It is flat, with no sub-tenants, and has a globally unique handle alongside its display name. Nothing crosses the company boundary except a patch deliberately shared publicly. Runtime records company bound seconds, database time and calls; billing and a company usage view are not built.

A company comes to exist on **create-or-join**, after sign-in: a person without an invitation names a company, chooses its handle and becomes its first admin. The company and user are created together; a solo builder is a company of one. The handle is fixed once created, 3–32 lowercase letters, digits or hyphens, with no leading or trailing hyphen and reserved platform names refused. Self-serve billing — put in a card, set when it tops up — is the intended later path, not a step in today's signup.

The [self-hosted public beta](SELF_HOSTING.md) puts the portal, CLI, SDK, MCP and workers on a host the company runs. A self-hosted instance holds one company, made at **first-run setup**. Until it exists, every start prints a link to `/setup` carrying a code the instance keeps until setup is done; the health routes, `/setup`, the installer and release discovery answer, every other page leads there, and the API, Patchy MCP and OAuth refuse, saying the instance isn't set up yet. Without the code, `/setup` makes nothing and names the command that prints the link. With it, one form takes the company's name and the person's name, email and password, makes the company, its first admin and their account together, signs them in and opens Home. Afterwards nothing makes another company: `/setup` says the company is set up, create-or-join refuses and says to ask an admin of the company for an invite link, and the sign-in page and People name the company ([operations](./OPERATIONS.md#first-run-setup)).

A self-hosted instance takes a release by starting it. Whoever runs it runs `sh update.sh` beside its compose file, which backs up every database and the data volume and reads the backup back whole, then starts the newest release. If anything fails before that, the release it had runs on as it was; if the new release doesn't answer, the instance is left stopped, and the script prints the commands that go back to the backup, which it never runs itself. It serves only the install that compose file makes, and refuses any other before changing anything; one with the company's own Postgres, say, is updated by hand. `sh update.sh --restore` checks a whole backup and puts it into an empty instance, on the same machine or a new one; it never deletes or replaces data that exists. A database never goes back: an image older than the newest release that has started on it refuses to start, unless its operator says otherwise. Once a day the instance asks GitHub which release is newest, sending nothing about itself, and learns what changed in each release it is missing, for its admins and never its members. While a newer release is out, an admin sees Update available at the foot of the sidebar, which opens what it brings and the command that takes it. The instance's `/llms.txt` says how to update the instance, then the CLI and each patch repo, so a person's agent can do it ([operations](./OPERATIONS.md#updating)).

### Users, admins, teams

A **user** is one individual with one account, in exactly one company. They sign in, and they hold expiring, rotatable tokens on the machines they build patches from — see [Identity and access](#identity-and-access).

An **admin** runs the company's invitations, roles, deactivation, reactivation, teams and connections, and its **agent access** switch ([Patchy MCP](#patchy-mcp)). Admins manage every company patch from the portal, whoever can open it: its owner, audience, guests and lifecycle ([Patch audiences](#patch-audiences)). Its content, the description and served version included, stays behind its audience. Publish stays owner-only. Outside guests are existing Patchy accounts with named grants on individual patches, not a company role.

Today **People**, at `/settings/people`, lists users, their roles, when they
joined and how many live patches each owns among those the reader can open,
then pending invites, then deactivated users. A segmented filter narrows it to
All, Admins, Invited, Guests and, while anyone is deactivated, Deactivated,
each counting what the filter field leaves in it; both are in the URL. On a
self-hosted instance, which holds one company, the header names the company and
there is no Guests filter. Invites that need an admin, because they expired or,
where invitations are emailed, their email did not go out, lead the invites,
marked so. Each row's menu holds Make admin or Make member (never for the last
active admin), See their patches (All patches narrowed to theirs), and Deactivate…
or Reactivate…, whichever applies. On Patchy Cloud and in development, invitations are emailed
(development only records them): admins invite from **Invite people…** in the
header, a dialog over the list at `?invite=1`, pasting up to `invites.batch`
addresses at once with a role, and a refusal draws it again with what was typed;
an invite's menu holds Resend and Revoke, and pressing one Resend twice emails
once. A self-hosted instance
sends no email, so its invitations are links: admins invite from **Create invite
link…** in the header, which takes one email and a role and shows the link once,
to copy and hand over; an invite's menu holds New link… and Revoke, New link
confirming first that the earlier link stops working; and nothing on the page says
an email was or will be sent. There each active person's menu but the admin's own
holds Make reset link…, which shows a [reset link](#signing-in) once; while one works
the person's row says until when, in UTC, and the menu holds Revoke reset link.
Members read the same page without
menus, with the admins named in its header. **Guests** lists everyone at
another company holding a grant to one of its patches now, with their company
and each of those patches, who shared it and when, marking one the operator has
disabled as unavailable. For admins each row's menu holds **Remove from all
patches…**, a confirmation over Guests listing every one of those patches,
which ends every grant the person holds in the company and leaves their grants
elsewhere alone; a public patch stays open to anyone with the link.
Ended grants keep their records, so member columns still name the person,
inactive, but someone whose grants have all ended is no longer listed. The last active admin cannot be demoted or
deactivated. Reactivation restores sign-in to the same company and data, but
machine tokens revoked by deactivation remain revoked.

A **team** is a durable, named set of company people with a stable identity across renames. A person may belong to several teams. Admins create, rename and manage every membership, other admins' and their own included. Members see every team and its roster, read-only. Teams own no patches or connections.

**Teams**, at `/settings/company/teams`, lists every team with what it reaches, the patches whose audience names it and the connections it builds with, as far as the viewer may see them. Admins create, rename and delete teams there and change a team's people in one batch. Before it saves, a review says what each person added or removed gains, loses and keeps through their other teams, and warns of every live patch that stops working because its owner leaves the only team through which it builds with a connection; the warning doesn't refuse the save. A save reviewed before any other change to the company's people or teams is refused and the review drawn again. Members read the same page. Admins gain a team's access only by being on it, like anyone.

Every membership change is recorded with who made it, the person, the team, whether they were added or removed, and when, and takes effect on the next request and on open live queries. Deactivation keeps a person's memberships but makes them count for nothing until reactivation.

A team can be deleted only while no patch or connection audience names it, whatever the patch's state, retired and deleted ones inside their recovery window included; the refusal names the ones the admin can see and counts the rest. Clearing those audiences is the way to free it: they can be changed on retired patches and on deleted ones still inside their window, which serves neither. Deleting a team deletes its memberships for good; their recorded history keeps the team's name. There is no restore: the way back is a new team.

### Ownership and deactivation

A patch belongs to a user. **Deactivation** ends that user's company access on the next request and revokes every machine token while keeping all data; a browser with a Clerk session sees the deactivated page and can still sign out. Reactivation restores access to the same company, but fresh machine tokens are required. Deactivation itself changes no patch's sharing or serving state.

Deactivation also ends every agent connection in the same transaction, and reactivation restores none ([Connecting an agent](#connecting-an-agent)).

A deactivated user's patches keep serving to their audiences, and keep building with their connections, unless the admin retires them, marked **owner deactivated** in the portal and agent discovery. Nobody can publish to them until the owner is reactivated or an admin reassigns them.

Deactivate… and Reactivate… on `/settings/people` lead to the portal's pick pages, Flow pages that choose what happens to the person's patches. Deactivation offers **Keep them live**, already chosen, **Retire some** and **Retire all**, over a list of the user's patches naming each live one's live dependants, including their own; retired and deleted patches are listed but cannot be chosen. **Deactivate <name>** with Keep chosen deactivates at once; the other two go to a confirmation recomputed for the selection, at its own address (`?choice=selected&patch=…` or `?choice=all`), so a reload, Back or another tab shows the same decision and only its button acts. A user with no live patches goes straight to confirmation. The confirmation lists every live dependant outside the selection, regardless of owner, and requires acknowledgement when anything breaks. Deactivation, token revocation and the selected ordinary retirements commit in one transaction or all roll back. The last-active-admin rule applies before both the pick and the submitted act.

Reactivation offers **Keep them retired**, **Restore some** and **Restore all** for the user's retired patches, however they were retired. Its confirmation warns per patch when its current version reads sources that stay off; a source restored in the same selection counts as intact. Reactivation and the selected restores commit together. Fresh tokens are required, reassigned patches stay with their new owners, and deleted patches stay deleted. Bulk retire and restore exist only in these user flows; later cleanup is per patch from its card.

Personal-connection credentials and the takedown of owner-only patches wait for personal connections and narrower sharing. Deleting a user is a separate, later act: its flow will prompt the admin to reassign the user's patches, and what is not reassigned will go with the user.

### Integrations and connections

Patchy ships the **integration** — today Postgres, PostHog, Pidgeon, Attio, Email (IMAP), GitHub and Notion — as a company-scoped capability. A **connection** is the live, credentialed instance an admin connects for their company. Patches declare connections, not an integration in the abstract, and never receive their credentials. Personal connections are a future extension of this model; the implemented connect flow and its limits are spelled out under [Integrations](#integrations).

**Integrations**, at `/settings/integrations`, is one table of the company's connections across
integrations: each row is titled with the name agents type (`postgres/warehouse`) beside its
integration's mark, then its state, the live patches that use it and, for admins, its last call,
the newest its Calls tab would show them, and a menu. A connection is **Connected**, a quiet dot; **Paused**, a badge, when an admin
paused it; or **Needs attention**, a badge, when Patchy stopped it or something about it waits
on an admin, in its integration's own words with its fix: an Attio key a check found writable,
an IMAP login its mail server refused (its login pause), a Pidgeon test key, or a GitHub App
uninstalled, its permissions changed or
a repository gone from its installation. A GitHub connection whose account suspended the App
shows "Suspended on GitHub, last checked …" in its place, a state of its own rather than a pause. While the Models switch is on, a model role is a row too, to the people its audience admits: its `models/<handle>` name, its description and kind, and Paused while it or its provider is paused. It has no page here, so an admin's row opens its row on the Models page and anyone else's opens nothing; the catalogue lists Models for everyone, with Connect for admins. Its provider is never a row. From nine connections the page adds search over names and descriptions and the
views All, Needs attention and Paused while any are, and for admins Unused, then the
integrations its connections come from; they are plain links and a GET form, and combine. **Used by** names the live patches
whose served version declares the connection, and reads "None live · 3 retired" or "None live ·
2 older versions" when only those still declare it; **Unused** means no stored version of any
company patch declares it, which is exactly when it can be disconnected. One "Connect an
integration" button leads admins to the **catalogue**, one row per offered integration with its
mark, a line on what it gives patches, how many the company already has and Connect, and a last
row to ask for another. With nothing connected, the catalogue is the page, the same rows at the
same width; members read it without Connect and are told which admins can connect a source.

Each connection's page has one layout for every integration: a header with its name, state,
integration, when it was tested and who added it, and for admins **Test** and a menu; then
**Overview**, what patches can read and the `patchy add` line beside its facts, Used by, who
can build with it and guests; **Calls**, admins only, the latest calls introduced in the integration's own words for
what a call keeps and never keeps, showing a patch's calls only while the admin can open that patch, so a reclaimed patch's calls show to nobody; and **Settings**, admins only, its description, credentials
(read as Stored, never shown), where it points and what it may do where those can change, who
can build with it, its guests switch and, last, **Pause** or **Resume** and **Disconnect**. One word per action: Pause
stops patches reading it and keeps its credentials, and Resume tests them before patches read
again; Disconnect forgets the credentials and frees the name, refused while any stored version
declares it, naming the live patches to remove it from and every other patch whose stored
versions declare it; Replace key (or credentials, or password)
gives it new ones for the same place, and Change project, Point elsewhere and Change access keep
their own names. The page holds one notice: why it needs attention with its fix, or that it's
paused with Resume. Replace, Change, Pause and Disconnect open as dialogs over Settings, each at
its own address. Members read Overview without the actions, told which admins can change it; a
direct link to Calls, Settings or a dialog answers with the refusal inside the app.
Connections are company-wide or for selected teams, not per patch. Personal connections
remain future work.

### The company look

A company owns its **look**, so a new patch looks like the company without anyone asking. It is where a patch's style starts, never a rule: what the person asked for comes first, then the patch's own style, then the company's look, then the Patchy look.

A **look revision** is three text files. `look.css` sets the 15 tokens Patchy names — `--look-bg` and `--look-surface`, the text colours `--look-fg`, `--look-muted`, `--look-link`, `--look-success`, `--look-warning` and `--look-danger`, `--look-accent` with `--look-accent-fg`, `--look-border`, the `--look-font-body` and `--look-font-display` stacks, `--look-radius` and `--look-space` — and styles plain elements, all inside `@layer look` so a patch's own CSS wins. `LOOK.md` is the brief, with the component recipes a patch copies. An optional `logo.svg` completes it. Fonts are embedded in `look.css` as `data:` URLs, so a revision stays three text files.

A company has numbered revisions, each recording its author, time and note, and a pointer to the current one. Having no look is the starting state. Any member's agent reads the look with `patchy look`. Only admins publish (`patchy look publish <dir> --note`) or restore (`patchy look restore <n|none>`); a member who tries is told who the admins are. Restoring moves the pointer and copies nothing; the company keeps one record of its latest restore, who made it, when and an optional note, which the next restore replaces and the next publish clears. Publishing refuses a look whose tokens are missing, repeated or not opaque `#RRGGBB`, that uses `!important` or styles outside `@layer look`, whose text colours fall below 4.5:1 on either ground (or accent-fg on accent), that references anything outside itself, or that exceeds 32 KiB of `LOOK.md` or 512 KiB in all. The CLI and the instance run the same checks.

Before publishing, an agent shows the person the **specimen**: a fixed page Patchy owns, styled only by a look, with text, buttons, stat cards, a badge per status, a table, a form with an invalid field, an empty state, hover, focus, disabled and busy states and the colour swatches. `patchy look preview <dir>` writes it as one local HTML file that works offline, and lists anything publish would refuse without refusing to render; `--compare` puts the candidate beside the current look, or beside the Patchy look when the company has none. It checks `look.css`, not the brief's recipes, and can't show how a look meets a patch's own components, so a capture also shows a **sample tool**: one local page built from the candidate's `look.css`, brief recipes and logo, for approval only.

A new patch repo starts in the look. Generation writes the current revision's `look.css` and logo into the repo as managed files, with a `patchy-look` project skill holding the brief and the order to style by, and the starter page imports `look.css`, so the first `patchy dev` page already looks like the company. The starter's own `src/styles.css` holds only its layout, a `<main>` centred at 960px and padded from the look's spacing, so the page sits the way the look specimen does. Refresh and a new dev start rewrite those files; they never touch the page's source. With no company look, the repo gets the **Patchy look**, Patchy's own: it is no company's revision and carries no logo, and the skill says the company has none yet. A page that shouldn't look like the company drops the import or overrides it, and the agent says so once.

A repo picks up a new revision only at its next refresh or new dev start, so a bad revision spreads one patch at a time; a running dev session takes it with refresh, without a restart. When one brings in a different revision and the page uses the look, by naming `look.css` or the logo, the CLI says so: "Acme's look changed, rev 7 → 8 by Sam: darker green. Colours and fonts follow; to restyle this tool's components, ask your agent to update it to the current look." When a restore brought it in, the notice names whoever restored it instead: "Acme's look changed, rev 8 → 7, restored by Ada: rev 8 failed dark mode." Publish never pulls a revision, so no patch ships a look nobody has checked: a repo behind the company's look publishes with its own and is told to refresh.

Onboarding sets the look up. Right after create-or-join, the agent of an admin whose company has no look guesses the company's site from their email domain, never a webmail one, and asks: "You're at acme.com. Want your tools to look like Acme?" It captures the site on the person's machine, shows the specimen and a sample tool, sums the look up in one line and publishes revision 1. Everyone else is asked nothing: someone joining a company with a look is told their tools will use it. Pages, the welcome page included, start from the look `patchy look --json` names, in the same order as patches; with no company look it hands out the Patchy look. Setup, whether from the portal's setup line or a request to walk through onboarding, ends with the person's welcome page live in that look, unless they say they don't want one, and then their agent suggests a first patch drawn from what it knows about them; Patchy keeps no list of suggestions.

The look changes only when someone asks for that. An admin's agent captures again and shows the new look beside the current one before publishing it with a note. A member's agent says who the admins are; it can still draft a look and publish the draft's specimen as an ordinary page to show them. A portal page for the look is not built yet ([#547](https://github.com/allisonmahmood/patchy-cloud/issues/547)).

### Addresses

Every patch has an address at `/<company>/<patch>`, for every tier and sharing scope. A numbered version opens at `/<company>/<patch>/~v/<n>`. A trailing route belongs to the patch; every segment starting with `~` belongs to Patchy. A company handle alone is not a page. The former `/d/*` routes are gone, not redirects; `d` remains a reserved company handle.

A patch's **name** is 3–32 lowercase letters, digits or hyphens, with no leading or trailing hyphen. `patches` and `connections` are reserved. A requested name must be free on create or rename; otherwise publishing returns `name_taken`. File creates without a name normalise the filename and append a suffix on collision. Updates preserve the name unless explicitly renamed. Renaming leaves a 308 redirect until another patch takes the old name. Retire and delete reserve every name until reclamation. The patch's identity remains its id.

Company sharing protects patch content, not address existence. A signed-out request for a retained company patch or an off patch gets the 401 login door; a missing, disabled or reclaimed patch gets 404. Someone probing names can therefore distinguish a retained address from an absent one. This follows the requirement that reclamation leaves no row or name and answers 404 for everyone: a reclaimed address cannot be distinguished from one that never existed.

Only the current public version is public and caches for at most a minute at both its address and numbered version URL; older versions stay behind the company door. `/~content/<patchId>/<versionId>` is an internal, non-redirecting content URL, never the link to share. It serves that version's bytes, with only the [switcher relay](../packages/serving/GLOSSARY.md) added first in their head, with its content security policy, door and sharing-based caching. Every shell frames the content URL with a document nonce and `sandbox="allow-scripts allow-modals"`, so a page's same-page links scroll within it. Historical pages always render with their own version's tier.

### The operator

The **operator** — Patchy, running the platform — is not a company role and holds no company powers. Its future powers are platform-shaped: company lifecycle, quotas, and moderation — taking a patch off its address, never acting inside the company. None of those surfaces is built; disabling a patch is a SQL statement by hand until that effort is designed. Support means being invited like anyone else; a customer-support role is not designed. **Suspension** will stop a whole company's serving and publishing while keeping its data, including when it runs out of credits and cannot top up. Company deletion by its admin, its recovery window and the eventual release of the handle are future work too. Until then the exit is by hand, as the beta terms (revision 2026-11-02) set it out: an admin emails Patchy to close the company; Patchy may help with an export but does not promise one, so a company keeps its own copies; and after the agreement ends, when an admin asks, Patchy deletes the company's content within 60 days.

The operator will use its own login and dashboards, never a company in the product and never the `patchy` CLI.

## Identity and access

Log in once, and every patch you have access to opens when someone sends you its link. That is the whole promise, and everything below serves it. Patchy does not run its own identity system: **Clerk** holds who a person is, their sign-in and their browser session; Patchy holds the company, what each user may reach, and which machines may act as them.

### Signing in

A person signs in with Google or a code sent to their email through Clerk's Account Portal. Either way opens the same account: Google signs in whoever has its verified email. There are no passwords. One Clerk session opens the company's patches and first-party pages, including the portal. A company link opened without a session shows the login door, whose Sign in link returns the person to that patch. Company patches use this door on tiers 1 and 2. A public patch needs no sign-in.

A self-hosted instance has no Clerk. Its people sign in on its own page with an email and a password, and the instance holds their session itself ([ADR-0006](adr/ADR-0006-clerk-holds-the-browser-session.md)); their accounts come from the instance's first-run setup and its invite links, never from the sign-in page. A signed-in person changes their own password from the account menu's **Change password**, a page of its own taking the current password and the new one twice; it signs them out of their other browsers and keeps the session they changed it from. The instance sends no email, so someone who lost their password asks an admin, as the sign-in page's **Forgot password?** says: an admin makes them a **reset link** on People, shown once, which works once for 24 hours, until it is revoked, replaced by another, or its person is deactivated. Using it sets a new password, signs the person out of every browser in the same step and sends them to sign in. A reset ends their CLI logins, pending confirmed device logins and MCP connections in that same transaction. An ordinary password change leaves them connected. They can disconnect them separately on **Your agents**. Published patches and company integrations keep working in both cases. An admin changes their own password instead of resetting it; when the only admin is locked out, whoever runs the instance prints them a reset link with a command in its container ([operations](./OPERATIONS.md#passwords)). It has none of what follows here, which is Clerk's: no waitlist, beta links or demo link, and its `/llms.txt` names no waitlist. Nor has it Patchy Cloud's terms, which are those of the service Patchy runs: no one there is asked to accept them, and no acceptance is recorded.

During the private beta, Clerk creates a new account only from an invitation's link: a company's invitation, a beta link's, or an approval from the waitlist. The login door says so and offers **Join the waitlist** under Sign in.

A **beta link** lets one person skip the waitlist when nobody knows their email yet, such as whoever on a prospect's team will try Patchy. Patchy's operator makes one for the company's name and hands it over to forward. Its page, "A Patchy Cloud spot for Acme", asks for a work email. The first one entered keeps the link for good, and Clerk emails that address an ordinary invitation, whose sign-up proves the address and takes the terms. Create-or-join then starts their company with the link's name, which they can change, and they invite their team from there. A link takes an email for 30 days unless made otherwise; an invitation it sent lasts Clerk's 30 days. Anyone opening the link afterwards sees that its invitation went out (to an address shown only in part), that it was used, or that it no longer works. The operator lists the links and what became of each, resends a lost invitation, and revokes a link, which withdraws its invitation. A person who loses the email asks whoever sent the link; the page offers no resend, so a forwarded link can't spend the instance's invitation allowance.

The **demo link** is the one way in that needs no email at all: an operator-configured address that signs whoever opens it in as one prepared account, for reviewers nobody can invite because nobody knows who they will be. It has an end date, and every open is reported as `demo_link.opened`. Anyone holding the link is that account, so the account belongs to a company kept for showing Patchy.

The **desktop app** signs in through the person's own browser, where Google and their passwords are, as any agent connects ([Connecting an agent](#connecting-an-agent)). Its own window, where it opens the person's tools, ends up signed in too: when it connects, Patchy hands it a **browser sign-in**, a one-use address good for a minute that signs one browser in as the person who approved and lands on Home, and the app opens it in that window. Signing the window out is ordinary sign-out; its next sign-in goes through the browser again.

Creating an account means ticking a box on Clerk's sign-up page that accepts the [terms](https://patchyhq.com/cloud/terms) and the [privacy notice](https://patchyhq.com/cloud/privacy); nothing is signed. Patchy records that acceptance against the revisions in force when the person's user is created, at create-or-join, so it covers the company they create or join.

Each person accepts changes for themselves. Each document's **revision** is the "Last updated" date its page prints, at a dated address whose words never change, and a release moves the revisions Patchy holds. Anyone who hasn't accepted the current ones, or later ones, gets the **terms prompt** on their next page in a browser, guests included: "We've updated our terms", links to both dated pages, **Accept** and Sign out. Accepting records who accepted which revisions and when, then opens the page they were going to. Only a top-level page load asks: portal and company pages, and company patch pages. A fetch, a patch's frame, a live stream, a form post, a public patch and any client without a browser's fetch metadata pass, so agents, machine tokens, MCP and the CLI are never asked. A release on older revisions, such as a rollback, asks nobody again. The records are only ever added to; the privacy notice says how long they are kept.

Company **SSO** is future work: Patchy will enable it for a company, and its admin will set up SAML or OIDC against their IdP themselves — Patchy never handles the IdP credentials. SSO will be enforced on the company's verified domain, so everyone at `acme.com` signs in through Acme's IdP and nothing else. SSO is intended as a paid feature; the price is a pricing question, not a design one.

### Getting into a company

There is no Patchy user without a company, but a Clerk session may exist before that membership does. A sign-in with no company behind it lands on **create-or-join**, which names the email it checked: choose **Join** on one of the live invitations for that email, or, without any invitations, create a company with a name and handle. Either one records the person's sign-up acceptance of the current terms with their new user. A person on the wrong account can use **Sign out** at the door's foot rather than accidentally create a company for it.

**Invite** is the default way in: an admin invites an email address with a role, the person signs in, checks the company and chooses **Join**. Joining consumes that invitation and creates the user together, so a user always belongs to exactly one company.

Today Clerk sends the invitation email and Patchy owns the invitation, which
expires after Clerk's default 30 days. The person signs in and chooses **Join**
on create-or-join while the invitation is unexpired; several companies may invite
one address, with at most one pending invite per company, including expired ones.
Expired invitations stay visible on `/settings/people` for admins to revoke or resend;
resend replaces the emailed invitation and renews the 30-day expiry. Failed email
delivery keeps the invitation and tells the admin to resend.

A self-hosted instance sends no email: an admin makes an **invite link** and hands
it over. Its token is stored only as a hash, so the link is shown once, when it is
made; New link makes another, ends the earlier one and renews the 30-day expiry.
The invited person opens it, sees the company, who invited them, their email, which
they can't change, and their role, gives their name and a password, and lands on
Home signed in, the account and the person made together; should signing them in
fail once both are made, they land on Sign in with their account. A used, expired,
revoked or replaced link shows one page saying it doesn't work and to ask an admin
for a new one ([operations](./OPERATIONS.md#invite-links)).

A user is in **exactly one company**, and the rule is hard. An invitation to an email already belonging to any user is refused, and a person who joins one company cannot then consume another company's invitation. Leaving or deleting a company is not offered today.

Later, an admin may verify the company's **domain** — proven by email, never a consumer domain like `gmail.com`, and one domain belonging to one company — after which a work identity on that domain will join it automatically. Invitations will still admit contractors from other domains. Someone with a company of one will need to delete it or add someone else and leave before joining another; its patches will not move with them. Those exits, domain verification and full billing onboarding remain future work. Company merging and multiple memberships for agencies or consultants are not designed.

### Roles

Two roles, **member** and **admin**, with the [company powers above](#users-admins-teams). Every company member may build and publish. Admins also manage invitations, roles, deactivation, reactivation, teams and company connections, and see owner controls on company patch cards. Domains and SSO remain future work. A company always has at least one active admin, who can neither be demoted nor deactivated. There is no separate builder or viewer role.

### Access to a patch

Sharing decides who may open a live patch. The owner, while they can open it, may publish, change sharing, describe, retire, delete, restore or roll back. Same-company admins manage it through the portal without opening it, including reassignment to an active company member who can open it; describing and rolling back need them to open it ([Patch audiences](#patch-audiences)). Admin management uses the portal, never machine tokens. Publish stays owner-only for accountability, not protection against admins, who can reassign a patch before publishing. These powers are separate from data access. A tier 1 viewer, colleague or guest, can read and write the patch's defined tables and stores; tier 2 handlers enforce the patch's rules. Public versions grant no table, file or integration access.

**Admins see every company patch's management facts.** The portal shows their management controls and a Reassign confirmation page for live, retired and deleted patches. Reassignment is repeatable and preserves every version's publisher attribution. The company owns what is built in it; future owner-only sharing is not a secret from the company.

Self-hosted instances hold one company. Their Share dialog offers company and team audiences, and a public link for tier 1 pages. There are no external guest accounts or guest controls on patches, connections or model roles. An invitation to the company grants membership.

Across the company line a patch is **public**, anyone-with-the-link, or shared with **guests**: people at other companies who already have a Patchy account, each granted one patch. A guest opens the patch's current version as themselves in the patch's company, never its admin, and reads and writes its own tables and files as a colleague does; the grant gives them no membership or other patch. A live tier 1 or tier 2 patch is open to its guests, unless its current version reads another patch's shared table or store, whose rows belong to that patch's company, or declares a connection an admin has set to **Block guests** on its page. Blocking keeps every grant, applies to guests' next call and leaves members alone; turning it off, or removing the declaration, lets the same guests back in. While a patch with guests turns them away, its card, its Share dialog and Needs attention say why to the owner and admins, and a publish that turns them away still succeeds with a warning saying why. On tier 2 a guest starts only the handlers marked `guest: true`, live queries included; what those handlers reach, the member directory and connections included, follows the usual rules, so a handler checks the real viewer where it matters who called. A guest can be the person in the patch's member columns: its pickers offer them and its writes accept them, marked as a guest, while their grant stands. A tier 1 guest writes all of the patch's own data, so a patch whose guests mustn't write is tier 2. Ending a grant keeps its record, so history still names the person, shown inactive in member columns, and sharing again restores it. Going public, retiring and deleting keep a patch's grants; permanent reclamation removes them. Logs name a guest's calls as theirs, billed to the patch's company. The owner shares a patch by email, in the portal's Share dialog, where an admin can too, or with `patchy share --add`, `--remove` and `--list`; the guest is in at once and nothing is sent, so the sharer passes on the link. Share refuses an email with no active Patchy account, a deactivated one alike, as not on Patchy yet; someone already in the company; a version guests can't open, saying why; and a retired or deleted patch. The guest finds it under Shared with you on their Home, with the dot until they first open it, and Remove… there ends their own grant. People's Guests tab shows every member the company's guests and what each holds, and lets an admin remove one from all its patches at once. A self-hosted instance holds one company, so it has no guests: People has no Guests tab, and sharing by email refuses every address, since no one at another company has an account there.

A published patch is open to its company, to some of its teams, or public. A public patch's current version opens without a session; its company's signed-in members get it with their switcher on top. A browser whose session lapsed passes through Clerk's handshake first, so a member is recognised, but no one is asked to sign in. Older versions and company patches have three outcomes: an active colleague gets the page; a signed-out reader gets a 401 login door with a **Sign in** link rather than a redirect; a signed-in reader from another company, unless they are the patch's guest at its current version, gets the same 404 as a missing link, confirming nothing. A signed-in person without a company goes through create-or-join with the patch as the return destination; a deactivated user sees a 403 deactivated page instead of a sign-in loop. The door admits browser sessions, never machine tokens. A colleague outside a team patch's audience gets the same 404; asking for access is not offered.

### Machines and tokens

A person's agent works on a machine — their laptop, a server, later a sandbox Patchy runs — and that machine needs to act as them. `patchy login` prints a URL and a short code for the agent to relay; it does not open a browser. The person opens the URL in their own signed-in browser, **checks that the displayed code is the one on their terminal**, and names the computer — "allison's macbook" — before confirming, or denies a login they did not start. The page names the company and the person it would publish as, says when the code expires, and offers **Not you?**, which signs out and back in to the same code. Confirming says to go back to the terminal: the computer appears on Your agents once the terminal collects its key, never before. The answer counts only for the account the page named: if the browser switched accounts since the page loaded, nothing is answered and the page asks again as the current account. The code lasts ten minutes and is confirmed, never typed into a page. Confirmation authorizes the login; the terminal's poll mints the **machine token** once and saves it in the CLI's state dir, outside the project tree by default. An abandoned confirmation mints nothing, nor does one whose person revoked all their machines or was deactivated before the terminal collected it. Device login is the only machine-login route today; a same-machine browser shortcut may come later. The Final step panel's setup line carries a **setup link**, `?s=` on its `/llms.txt`: 128 random bits, one live per person for 30 minutes, which `/llms.txt` puts into its login command as `--setup` while the line is live. The fetch marks the line picked up, within a per-address minute's budget past which the page is the plain one, and the first login it starts binds to it, so the person's own panel can say their agent opened the line, show the login waiting, and count only the key that login made; a second login with the same line contests it and proceeds as an ordinary login. Device logins are deleted when they finish, so the line keeps how its login ended: pending, denied, expired, contested, connected, or confirmed by another account, which never counts as connected; a login that mints after its line ran out ends expired. The link is no credential; it can only mark a line picked up and make a login show on its owner's panel. Events carry a separate setup id, never the link. While a live, uncontested line binds a pending login, the panel shows that login's own confirmation in place, the same form as the device page: the code to check against the one the agent shows, the computer's suggested name, **Confirm** and **Not me**. It posts to the device page's route with the line, which the server rechecks under the login's locks before answering, and the person returns Home; a stale form, another account's, or one whose line was contested or ran out answers nothing, and the link the agent printed still works. Not me denies a pending login, cancels a confirmed one whose terminal hasn't collected its key, so none is made, and says so when a key was already made, pointing to Your agents.

A machine token is **the user's**, shared by every agent using that machine's saved login — Claude Code now and Codex an hour later use the same credential and name. Re-authenticating offers the old name and replaces the previous key only when the completing poll mints for the same user; until then the old key keeps working. The token is Patchy's own, so publishing does not call Clerk. It expires **90 days** after minting or after **30 idle days**, whichever comes first. Every version records its creating machine token, so the responsible machine remains traceable after revocation; agents sharing that token are not separate identities.

**Your agents** lists a user's live tokens as computers under Build patches by name, last use and expiry, and disconnects one after asking; **Disconnect everything** ends them all after its own dialog. The account menu signs the browser out. Disconnect everything, like deactivating a user, also cancels device logins confirmed and not yet collected, so it stays on the page with nothing listed. Deactivating a user revokes every token and ends their company access on the next request, including runtime calls from an open tier 1 patch. `PATCHY_API_TOKEN` already accepts a user-owned token for non-interactive CLI use; a dedicated CI provisioning flow is not offered. Your agents has no rename action; Add a computer gives the setup line. Patchy MCP adds a second credential, the **agent connection**, made through consent rather than device login; Your agents lists and disconnects agent connections under Use patches, and deactivation ends them too ([Connecting an agent](#connecting-an-agent)). There is no company-owned or non-human token kind, so everything published has a human owner. Company-owned tokens for CI that is nobody's come back when someone needs them.

**First publish is login, then publish.** Machine logout forgets its saved login even if revocation cannot complete; it does not sign the browser out. Browser sign-out remains available before company membership and after deactivation. Commands, credential precedence and output are defined in [the CLI contract](./adr/ADR-0004-cli-contract-for-agents.md).

### Who's who

- **Person** — the human. Never an authorization key: names and emails change, the account does not.
- **User** — one person's one account, in exactly one company. The subject of every permission.
- **Agent** — software acting for a user. A **builder agent** works through the CLI with that user's machine token; a **worker agent** uses patches through Patchy MCP with their agent connection. Never a who, always a how: a builder agent is told apart from its user only by the token's machine name, a worker agent only by the client name its user approved.
- **Member**, **admin** — the two roles a user has in the company.
- **Owner**: the user a patch belongs to and the only user who publishes its code. Same-company admin actors may perform the other management acts; admitted viewers may write its data.
- **Viewer** — the active signed-in user, company and role that Auth establishes for a first-party page or a company patch's door, without a machine credential. Tier 1 patch code acts within that viewer's permissions. Tier 2 retains the initiating viewer and rechecks their live session and membership for company resources; its own-resource callbacks act as the patch. A public tier 1 document grants no authority over data.
- **Operator** — Patchy, running the platform. Platform powers only, never a role inside a company, and never the word for whoever drives the CLI — that is the agent, the CLI's primary **driver**.

## Primitives

A patch's **tables** live in its own namespace inside one Postgres database per
company. The first publish introducing tables or file stores provisions that database lazily;
a primitive-free patch does not require one. The manifest defines what one
version uses, while the company's cumulative **inventory** records everything
provisioned for the patch. The owner can fetch that metadata and its schema
revision from `GET /api/patches/:patchId/inventory`; it contains no row data.

Every table and file store carries a required, nonblank **description** as the first
argument of `table(description, columns, options?)` and `files(description)`. It says what
one row or object is, its identifying keys and units. The manifest and cumulative inventory
include it. A publish that defines the primitive replaces its description; omission and rollback
preserve it. A description-only change does not advance the schema revision. A table and file store
cannot have the same name, even after one is omitted; reusing it is `not_additive`.
`patchy list <patch>` exposes the cumulative inventory to agents. On refresh, a new dev start and publish, the CLI reminds agents to
re-check unchanged descriptions when their definitions change.

This **company database** is Patchy's storage for the company's patch resources,
not a Postgres connection to an outside source. Platform records — users, patches,
versions, connections and the runtime log — remain in the platform database.
A durable placement claim makes lazy database creation resumable; bounded direct
pools lease a company connection per operation and refuse exhaustion as `busy`.
Tables occupy stable patch-id namespaces, independent of patch names or versions.
There is no raw SQL surface against this database. Moving a company by dump and
restore with a placement-version change is designed for, not an available tool.

### Tables and rows

Columns have kinds `text`, `integer`, `number`, `boolean`, `timestamp`, `json`,
`ref` and `member`. Member columns may be optional but cannot have defaults;
other kinds support optional or defaulted values. Defaulted does not mean nullable.
Every row has a server-generated UUIDv7 `id` and database-maintained `createdAt`
and `updatedAt`; patch code cannot supply those fields. Refs are indexed row
identifiers without foreign keys: deleting a target leaves a normal dangling ref.
Names are camelCase and preserve their case.

The operations are `get`, `getMany`, `list`, `insert`, `insertMany`, `update`
and `delete`. A missing `get` is null; `getMany` preserves input order and
returns null for each missing id. `list` uses a named index's leading equality
columns and at most one trailing range, with the row id breaking ties. Its
keyset cursor survives inserts ahead of it but is not a snapshot. The default
index orders by creation time and id, newest first. Pages default to 100 rows,
at most 1,000. Rows are bounded to 1 MiB; batches to 1,000 items and 8 MiB,
and list/getMany results to 8 MiB. Reads bound PostgreSQL's JSON transport
representation before decoding, then check the final wire representation;
transport whitespace can make that first check more conservative.
PostgreSQL's own B-tree limit governs indexed writes: native oversized-key
failures return `too_large`. Publishing a non-unique index adds no separate
size CHECK constraint, so an older bundle may still write wide values that
PostgreSQL can index, including compressible text.

On insert, omitted optional columns become null and omitted defaulted columns
take their defaults. Explicit null on a required or defaulted column is refused.
On update, omitted fields stay unchanged; null clears an optional field.
Unknown and system fields are refused. Updating a missing id is `row_not_found`;
deleting it succeeds idempotently. `insertMany` is all-or-nothing. Writes are
last-write-wins, with no cross-table transaction or mutation replay key.

### Member directory

`patchy add members` declares the company's member directory on a tier 2 repo and
installs the `patchy-members` project skill. The declaration is `uses: { members: { kind: "members" } }`,
with no resource stamp or fixture. All three tier 2 handler kinds use `ctx.members`;
a page reaches the directory only through them. A lower-tier document gets only `me`
while its patch serves tier 2.

Candidates are active company users and the patch's [guests](#access-to-a-patch) whose grant
and account are active. `list` and `search` return `{ rows, cursor }`
in pages of 50, ordered by lowercased name, lowercased email and id. Search matches
a case-insensitive prefix of the full name or email: "ann" finds Anna, not Joanne.
`get` and `getMany`, at most 1,000 ids, resolve any company user as
`{ id, name, email, admin, active }`, including deactivated users, and anyone holding
a grant to one of the company's patches, ended or not, with `guest: true`, so another
patch reading a shared table resolves its guests too. A guest is never `admin`. They
carry their email only in a patch currently shared with them, and are active there while
their account is, so a deactivated guest keeps their email in that patch but resolves
inactive; anywhere else, after its grant ends or in another patch
reading its shared table, they resolve by name, inactive, with an empty email. Only guests carry `guest`, so members resolve as before. Unknown ids and
everyone else at other companies return null; bulk resolution preserves input order
and duplicates.

A query reading the directory is subscribable. Joins, deactivation, reactivation,
profile or role changes, and grants starting, ending or going with their patch commit
a directory revision and wake subscriptions after the platform transaction commits. A
guest's own profile changes reach a host company's subscriptions at their next rerun. Only query handlers acquire this dependency. Directory reads
are outside a query's company-database snapshot; a directory-only query needs no
company database.

`t.member()` stores a user id and requires the declaration, so member columns are
tier 2's. It supports `.optional()` but not `.default()`. Inserts and changed
assignments check the current candidates; invalid assignments fail `invalid_row`. An unchanged value passes after its
user is deactivated or their grant ends, and neither rewrites rows. Eligibility is checked
when the write arrives, not at commit, so deactivation during a mutation can still
leave a committed assignment. Resolve a page's distinct ids once with `getMany`.
`remove members` refuses while a configured member column remains.

The local dev mounts expose the same three active candidates: the machine's user,
the fixture colleague and the fixture guest. Dev imports no real directory and
simulates no membership or grant changes.

### Additive publishing

Publish may add tables, file stores, optional or defaulted columns, and non-unique indexes.
New constant defaults fill existing rows; `now` fills existing rows at publish
time and future inserts at their own time. Unique indexes are allowed only
when their table is created: their null and case behavior is Postgres's.
Ordinary index creation blocks writers while it runs.
Preflight conservatively refuses new indexes whose existing uncompressed
key tuples exceed 2,000 bytes, and added columns whose defaults would expand
existing rows beyond the row limit. These refusals are `not_additive`, before
storing bytes. Provisioning locks affected tables and repeats those checks
before any DDL; the preflight estimate is not a runtime write limit.

Retyping, changing optionality, changing or removing defaults, adding a required
column to an existing table, changing an existing index, and adding uniqueness
to an existing table are refused as `not_additive`. Each refusal names the
object, change and fix. The complete diff is checked before storing bytes and
again under the patch lock before any DDL. Publishes serialize as a whole:
platform patch-row lock, company transaction with DDL and inventory, then the
version and active pointer. A failed platform commit can leave compatible
resources behind; retry uses that inventory rather than undoing the resources.

Nothing is physically dropped. Omitted tables, stores, optional/defaulted columns
and indexes remain with their data and are reported as **unused**. A required
column cannot be omitted from a table still defined by the manifest. An omitted
default keeps filling new rows and an omitted unique index keeps enforcing.
A rename is an addition beside an unused old table, reported as:
“`notes` is no longer defined; its data is kept and this version cannot reach it.”
An older open version that still defines `notes` keeps reaching it.

An empty new patch skips company-database access entirely. Updating an existing
patch checks for cumulative inventory even when its current version predates
tables. An unavailable company database is not evidence of empty inventory:
that update refuses rather than risking a file-mode overwrite.

The inventory's schema revision advances when table definitions change structurally,
sharing changes or a store is added, not on description edits, every version or file
write. A publish that defines a table or store sets its inventory `shared` flag:
shared unless the definition says `shared: false`. Omission and rollback preserve
sharing.

### Who reads and writes

On tier 1, an admitted company viewer reads and writes every row and file defined
by the loaded version, acting as themselves rather than the patch owner.
UI filtering is not access control. On tier 2, the page has no direct resource
operations; handlers enforce rules and own-resource callbacks act as the patch.
Shared resources, connections and members, which only tier 2 handlers reach, still
require the initiating viewer's live authority. The company's other tier 2 patches
read a shared table or store read-only and straight from the table, with none of
its own patch's handlers in between, so they cannot change its rows or its shape;
an unshared one is reached only through its own patch.

The runtime records resource mutations before execution; table and file reads
have no operation log row. Tier 2 invocation records separately capture mutations,
actions and queries that log or fail. Public versions refuse every data
operation.
Older manifests remain usable after additive changes, including inserts omitting
newer columns. Admins have no extra powers inside patch code. They read the
per-connection recent-calls list; a patch's current owner and every admin read
its attribution log, described under Tier 2. It is not an access audit.

### Shared tables

Every table, on any tier, is shared unless its definition says `shared: false`,
and another tier 2 patch in the same company can declare a shared table and read it
from its handlers. `uses` is keyed by local alias; its shared-table entry carries
`{ kind: "sharedTable", patchId, table, id, revision }`. The resolved id is
`<patchId>/<table>` and `revision` stamps the source's cumulative schema revision.
`t.ref("<patchId>/<table>")` carries the resolved source identity as a typed ref;
the shared table must also be declared. Refs do not grant access or enforce a
foreign key.

Publishing resolves the source's inventory, not its active manifest. A missing,
unopenable or unshared source is `patch_not_openable`; an older revision stamp
warns rather than refuses. Patch discovery, client generation and local fixtures consume
that inventory's tables, columns and indexes, never the source's active manifest
or its company rows.

`ctx.shared.<alias>.get`, `getMany` and `list` take the declaration's alias and
provide the owned-table read surface, using the source's indexes and bounds.
There are no shared writes. On every call the viewer must still be able to open
the source and its inventory flag must remain shared; otherwise the whole call
is `access_denied`, even for an empty id list. While authorized, `getMany`
preserves input order, duplicates and nulls for dangling ids.

Omitting a shared table from a source version keeps its identity, definition
and sharing. Unsharing requires defining it with `shared: false`; publish
lists distinct live declaring patches across retained versions and refuses
unless forced. Their next read is denied; their own rows are untouched. Defining
the table again without `shared: false` shares it.
Rolling back the source never changes sharing. Deleting the source and creating
a new patch under its old name never rebinds existing consumers.

To extend shared rows, define an owned table keyed by their ids. Read one side,
fetch the other with `getMany`, then merge explicitly in patch code. A missing
row is null, not a hidden join failure; revoked source access fails the whole
read, not a partial result. There is no server-side join or cross-patch write.

### Files

A **file store** is a named definition in the manifest, provisioned by the same
additive diff as tables. It is not a bucket or a published version. Omission
reports an unused store without deleting its files; an older loaded version
that defines it keeps reaching the same files.

`put` replaces one name, `get` returns its bytes, `list` returns pages of
`{ name, size, contentType, updatedAt }` with a cursor, and `delete` is idempotent.
Names are 1–512 UTF-8 bytes, with `/`-separated nonempty segments and no `.` or
`..` segments. Files are bounded to 20 MiB (`too_large`); list pages default
to 100, at most 1,000, in name order with a literal prefix filter and a keyset
cursor. Metadata pages share the 8 MiB runtime result bound, including the cursor.
Each byte put writes a fresh immutable object before changing the file-index
pointer; a failed byte write preserves the previous file. Concurrent replacements
and deletion serialize per patch/store/name, so an index row never points at a
partially replaced object. Blob transfers do not hold database locks or company
leases; unrelated names remain independent. Deletion removes the pointer, not the object; unreferenced objects are
swept after a day. Rollback and version cleanup never own stored files.

Bytes live under `files/<patchId>/<objectId>`, never a store or version key.
Nothing under that storage prefix is served as a public URL. Runtime retrieval
is authorized live and `no-store`, with the loaded version's store definition
and the viewer's current company access. Raw GET requires same-origin fetch
metadata, or, where a self-hosted instance's plain-HTTP address gets none, the
principal header in its place; PUT requires the exact Origin; both require wire
and principal headers. HTML and SVG stay bytes, never a navigable page. File mutations log
the store and name, not their body; reads are not logged. Frame-local blob URLs
and ownership-transferring ArrayBuffers are available through the browser broker.

On tier 2, every `ctx.files.<store>.list`, `ctx.shared.<alias>.list` and
`stat(name)` metadata entry includes an **authorised file handle**. The host
mints a deterministic 57-character token bound to the viewer, company, consuming
patch, loaded version, source store and exact object. It contains no filename
or clock. Handles returned through `ctx.run` keep the same binding, and their
bytes count against metadata-page and handler-result limits. `t.fileHandle()`
is a result descriptor, not an argument or table column.

The page uses `patchy.files.url(handle)` for a frame-local blob URL and
`patchy.files.download(handle, filename?)` for a shell download, defaulting to
the last segment of the stored file's name, as on tier 1. An explicit filename
must satisfy the file-name rules. `useFileUrl(handle)` from `patchy/preact` returns
`{ url, error }`, removes a stale image on failure and releases its URL on
unmount. Tier 1 keeps its name-based store operations.

A handle authenticates nobody: redemption requires the viewer's signed-in
shell. Patchy checks the MAC, then whether the name still points at the exact
object, then live source access. Replacement or deletion returns `not_found`;
lost access or unsharing returns `access_denied`. If replacement and access loss
coincide, `not_found` wins. Every redemption rechecks authority, including
repeated image requests; redemptions are reads and are not logged.

**The patch's filter** is what its handlers return, not everything they enumerate.
Filtering by viewer is the patch's code. A handle freezes that selection until
the query reruns; redemption does not rerun the filter. To cut off a file when
a record narrows to private, is handed over or is deleted, re-put or delete it.
Handles already selected keep redeeming until then, subject to Patchy's live
access checks. Publishing does not invalidate an eligible open version's
handles. Bytes already displayed or downloaded cannot be recalled.

Tier 2 pages call `patchy.files.stage(bytes, { contentType })` to create a
**staged upload** without sending the bytes through server code. The returned
single-use `Upload` binds the viewer, consuming patch and loaded version.
An action accepts it with `t.upload()` and sees the stored, measured `size`
and claimed `contentType` before calling `ctx.files.<store>.put(name, upload)`.
Adoption writes a pointer without copying bytes, into a store the loaded version
defines. An object id alone never authorizes adoption. A content type is a claim.

`patchy.files.discard(upload)` removes an unused stage early. Adoption and discard
lock the same stage row; whichever commits first wins, and later attempts return
`not_found`. Unadopted uploads expire after one hour. The sweep preserves every
referenced or live-staged object and serializes deletion with adoption and
unfinished staging writes. Staging and discard are unlogged transport; adoption logs
the existing file write as the patch.

A stage is at most 20 MiB. Each viewer may hold at most 16 stages and 100 MiB per
patch; the company limit defaults to 1 GiB and supports operating overrides.
Request wide events record stage-byte and outstanding-quota peaks with their
limit ids and the effective company override revision, including refusals.
Adoption followed by a mutation is not atomic. If the mutation fails, the adopted
file remains, and the patch must show that partial outcome rather than report
that nothing was saved.

### Shared file stores

A store is shared whole unless its definition says
`files(description, { shared: false })`. Sharing publishes read access to every
file in the store, including later additions. There is no prefix
sharing and no shared write operation.

`patchy add shared-store <patchId>/<store> --as <alias>` declares the source.
The manifest records `{ kind: "sharedStore", patchId, store, id, revision }`;
the id is `<patchId>/<store>` and the revision stamps the source inventory.
An older stamp warns at publish, as for shared tables.

A tier 2 consumer uses `ctx.shared.<alias>.list/stat` in queries and actions,
and `get` for bytes in actions; the page reads them through its handlers, with
authorised file handles. A store on a tier 1 patch can be shared out to tier 2
consumers; a tier 1 page reads no other patch's store.

Every read, URL request and download rechecks live that the viewer can open the
source and the cumulative store remains shared, otherwise `access_denied`.
Omitting a store and rolling back either patch never change sharing.
Unshare, retire and delete list live dependants and require `force` to break
them. Unsharing advances the store's resource revision and the source's lifecycle
revision. Reshare or restore recovers consumers without changing declarations.
A replacement patch under the old name never takes over the source identity.

### Shared-source access

A shared table or store is read as the initiating viewer: each read and each live result needs a viewer who can open the source now, by its audience, while it is live, in the same company and still shared. The declaration grants nothing, and guests never read another patch's sources. People the consuming patch reaches but its source doesn't get refusals while everyone else keeps working; publish and share warn when a patch's audience reaches people its sources' don't, and `patchy dev`'s colleague, on none of the developer's teams, reads only sources the whole company can open. A refused read recovers by itself once access returns. Narrowing a source's audience warns about the patches that read it, naming those the actor can see and counting the rest, and needs acknowledgement only when it narrows. Data a patch copies into its own tables follows its own audience; revoking the source doesn't retract it.

## Integrations

Company Postgres connections, discovery, publish binding and constrained runtime
reads are built, with generated relation clients and local fixtures. Company
PostHog connections read one PostHog Cloud project through named HogQL queries.
Company Pidgeon connections connect one inbox with a key an admin made in
Pidgeon, which Patchy keeps patches to, and patches read and send from it. Company Attio connections read one CRM
workspace through a read-only key: its records, list entries and members.
Company Notion connections read shared rows and pages and, when enabled, create, update, trash and restore database rows.
Company Email (IMAP) connections log in to one mailbox with its password, and
patches read its folders and messages without ever changing it. Company GitHub
connections hold repositories on one GitHub account through Patchy's GitHub App,
connected by someone GitHub shows administering them, and patches read their CI
runs, job logs, check runs and pull requests. Behind the Models switch, off in
production, a company connects its own key for OpenAI, Anthropic, Azure OpenAI,
Amazon Bedrock or OpenRouter and makes model roles on it, which patches' actions
ask to decide or to write. Other integrations and personal connections remain
planned.

An **integration** is a capability Patchy builds and maintains, the same for every company. Postgres was the first, PostHog the second, Pidgeon the third, the first that can write, Attio the fourth, Email (IMAP) the fifth, GitHub the sixth, Models, behind its switch, the seventh and Notion the eighth; Salesforce and Gmail are examples of future integrations, not offered connections. A **connection** is the live, credentialed instance of an integration. That distinction was drawn with [Companies](#integrations-and-connections); this section is the layer itself — how a connection comes to exist, how a patch declares and uses one, and what patch code is actually handed.

Integrations sit inside the **primitive** model. **Patch-scoped** primitives — the patch's own tables and file stores — are defined in config and provisioned with the patch. **Company-scoped** primitives — connections and the database those tables live in — are shared infrastructure, never owned by a consuming patch. A table remains patch-owned wherever it physically lives. Connections and shared tables are declared dependencies; omitting a definition does not delete its provisioned resources.

### Company and personal connections

Today every integration supports **company** connections only: an admin connects
a source and decides who may build with it, and anyone who can open a tier 2 patch
whose handlers declare it uses it through them; a page below tier 2 reaches no connection. There is no per-patch grant. “As the viewer” means Patchy
checks company access and records the user; the source sees the shared role from
the connection string, the admin's PostHog key, the admin's Pidgeon key for an
inbox, the admin's read-only Attio workspace key, a mailbox's IMAP
login, a token Patchy mints through its GitHub App, or the company's key with a
model provider, not a separate identity for each person.

A company may hold several connections of that integration, each with an
immutable **handle** and an editable description: `postgres/warehouse`,
`postgres/reporting`. Handles are unique per integration per company, so
`postgres/warehouse` and `posthog/warehouse` are two connections.

The broader model allows **personal** connections, which aren't built. A personal connection would be made by its user, need no admin
enablement, and lose its credential when that account ends; stored patch data
would remain company data. Patchy fixes an integration's supported modes when it
builds it. A future integration supporting both modes would expose distinct
declarations, and a personal connection would need no handle because a user
would hold at most one per integration.

### Connection audiences

A connection is open to build with for the company, as every existing connection is, or for selected teams; only admins set it. Recorded team membership decides, whether or not the person is active, so a deactivated owner's patches keep their connections. A patch's current owner must be able to build with every connection it declares, at publish and on every call through it, when admitted and again once the call holds its slot. Anyone who can open the patch uses the connection through its handlers, guests included unless an admin blocks them, so publish and share warn when a patch reaches people who aren't on a connection's teams. Discovery, connection pages and SDK generation list only the connections a person can build with; admins see them all. Narrowing a connection's audience names the live patches whose owners lose build access, and saves once the admin confirms; the save checks again as it writes, so a patch published in between asks again.

### Connecting Postgres

Every integration connects through one page, the same frame drawn from what the
integration says: 1 what to make in the other system first, which nothing marks
done; 2 the credential's fields, secrets masked with Show; any sections a check
unlocks (GitHub's repositories, once signed in); Name it, behind the fixed
`kind/` prefix; Once connected, what it can and can't do, which the frame writes
the same way for every integration, with at most one caveat; then Test and
connect and Cancel. A refusal about a field reads under it, any other right above
Test and connect, and a refused submit keeps everything typed except secrets.

An admin pastes a connection string in the browser-only connect form, with an
immutable handle (3–32 lowercase letters, digits or hyphens, no leading/trailing
hyphen) and a description. The description explains the source to builders;
it never grants or restricts access. No CLI path accepts the secret.

Only host, port, database, user, password and sslmode are accepted. Patchy requires
TLS with certificate and hostname verification, refuses superusers and roles with
CREATEDB or CREATEROLE and checks every DNS answer on each connection. By default
the database must be publicly reachable. On a self-hosted instance, an operator
can [allow private networks](OPERATIONS.md#integration-settings) for Postgres,
Email and OpenAI-compatible model endpoints. The instance's own Postgres servers,
loopback, link-local and metadata addresses stay off limits. TLS is still required.

Before connecting, the form states: **Every member can query this database through
any patch that declares it, as the role you supply.** The read-only promise is
**constrained reads through the role you supplied**, not harmless execution of
arbitrary SQL: SELECT can invoke functions with side effects or extensions.
Postgres calls use one extended-protocol statement inside `BEGIN READ ONLY`,
with a 10-second statement timeout and a 15-second service deadline including
queue wait. Each transaction is rolled back and the session reset before reuse;
a timeout destroys the connection. Collection refuses more than 1,000 rows or
8 MiB, never returning a silently partial report. Pools allow four backends per
connection, 64 per process and 60 seconds idle. Rotation, retargeting and
disconnect take effect on the next checkout; in-flight calls may finish within
their deadline.

Connect tests the role and discovers metadata before saving credentials encrypted
under the operator's keyring. Stored secrets never appear on a page or in generated
metadata. Admins can test, replace credentials on the same endpoint, point it
elsewhere to a new host or database with discovery, refresh schema, pause, resume
and edit the description. Replacing and pointing elsewhere preserve identity; pausing
keeps data. A connection may be disconnected, forgetting its credentials, only when
no stored patch version declares it.

### Connecting PostHog

PostHog is read-only and company-wide, for PostHog Cloud only: `us.posthog.com`
or `eu.posthog.com`, with no self-hosted host field. An admin creates a personal
API key in PostHog limited to one project, with Read on Query, Event definitions
and Property definitions, then pastes it with the region and numeric project id.
Before connecting, the page says that every member reads the project's events and
people through any patch that declares it, that builders' agents read it while
they build, as themselves, and that events may carry emails or user ids.

Connect runs a test query and discovery before saving anything, and the key is
encrypted under the same keyring. The test and discovery prove the access exists;
Patchy doesn't claim to verify that broader access is absent, since PostHog offers
no way to check. Replacing the key keeps the region and project; changing either
is a retarget, which rediscovers. Patchy calls only the two Cloud hosts and
refuses every redirect. Response bodies, refusals included, are read under the
8 MiB cap before they are decoded.

Discovery pages through event definitions and event and person property
definitions, keeping names, types and descriptions, never events. Pagination is
followed only within the region's host and the project's own list. At most 100
pages, 10,000 definitions and 4 MiB of snapshot are kept; anything over refuses
discovery before anything is saved, so a partial snapshot is never stored as
complete. A description over 1,000 characters is cut and marked `[truncated]`,
since it is only a hint. Snapshots, revisions, `stale_generated` and
deletion protection work exactly as for Postgres; new events don't move the
revision until someone refreshes.

A PostHog declaration carries `{ kind: "posthog", handle, id, revision }`. A tier 2
action calls `ctx.connections.<alias>.query({ name, query, values, shape })`:
`query` is HogQL, `values` fills its `{placeholders}` with constants that PostHog
turns into literals, never names, and `shape` is the same column language as
Postgres's raw query. `name` labels the call in recent calls and in PostHog's own
query log. Patchy builds the request itself, a default blocking, cache-aware
`HogQLQuery`, so patch code can only read. ClickHouse types map through one table:
nullable and low-cardinality wrappers unwrap; 64-bit integers become numbers only
while safe, even inside arrays, maps and tuples; decimals and wider integers need an explicit cast wherever they appear; `DateTime` becomes
UTC ISO; anything else fails `shape_mismatch` naming the column. A result PostHog
cut short (`hasMore`) fails `too_large`, telling the author to add a `LIMIT` of at
most 1,000 or aggregate. HogQL errors are `invalid_query` with PostHog's bounded
message and no SQLSTATE. A refusal records the operation that made it, even when a
tier 2 action relays it, and `isPatchyError(error, code, "posthog")` narrows to
PostHog's details; narrowing on
the code alone keeps Postgres's, so Postgres patches typecheck unchanged. PostHog's rate, query budget and concurrency refusals are one
`source_rate_limited` error, with `retryAfter` only when PostHog sent one; Patchy
never replays a call.

PostHog allows 240 queries a minute and 2,400 an hour per project (some legacy
projects 120 an hour), 3 running at once and 10 seconds of execution. Each server
process lets at most 3 queries run per region and project, shared by every
connection to it; an excess call waits within its deadline, keeping a second's
reserve, then fails `busy` with nothing sent. Each call has 15 seconds, bounded by
the caller's remaining time; upstream work may outlive that, with no cancellation.
A call that waited re-reads its connection before sending, so it never reaches a
project the connection has left. Results are capped at 1,000 rows and 8 MiB, and
arguments at 256 KiB. Tier 2 queries only in actions, reauthorising the live viewer
on every callback. PostHog
reads are not live-query dependencies. Each call's name and first 8 KiB of query
text, never its values or rows, appear in the connection's recent calls.

### Connecting Pidgeon

[Pidgeon](https://pidgeon.ai) gives software real email inboxes. One Pidgeon
connection is one inbox, company-wide: `pidgeon/support` is `support@…`. The
key a connection holds is one an admin made in Pidgeon's dashboard, and such a
key reaches the whole Pidgeon account: Pidgeon makes no key for one inbox. So
Patchy keeps the boundary itself, on every call (**Operations** below). The
credentialed server makes every call, only to `https://pidgeon.ai/v1`, never
following a redirect, with answers, refusals included, read under the 8 MiB cap
before they're decoded.

**Connect.** The connect page is the shared frame, as for Attio and a mailbox, in
one submit. An admin makes a key in Pidgeon's dashboard, Send if patches will
reply and send or Read if they only read, pastes it, types the inbox's address,
chooses what patches may do, **Read** or **Read and send**, and names it. The page
says every member reads the inbox's mail through patches that use it, that with
Read and send they reply and send from it as the person using the patch, that
builders' agents read it while they build and what they send there goes nowhere,
that patches can't reach the account's other inboxes, and that the key reaches
the whole Pidgeon account, so cutting Patchy off means revoking it in Pidgeon.

Test and connect then checks, in this order, changing nothing in Pidgeon, and
shows each refusal under the field it's about: the key is shaped like a Pidgeon
key and Pidgeon accepts it (under Key); one inbox the key reaches has the address
typed, compared trimmed and ignoring case, and keeps mail, which an `events` inbox
doesn't (under Inbox, naming none of the account's other inboxes); and for Read
and send, the key can send, which Patchy asks by sending a draft that doesn't
exist (403 below `send`, 404 from it up; under Patches may). Nothing is saved
unless every check passes. Patchy reads the snapshot with the key and saves the
key with the inbox's id, encrypted under the keyring; the key is never logged,
shown or written back into the page, so a refused submit keeps everything typed
except the key. **Access** is Patchy's own setting, enforced before Pidgeon sees
anything: Change access lowers it locally, and raises it to send only once the
stored key is shown to send.

**Test mode.** A test key's mail never leaves Pidgeon: sends are stored as sent
and reach only the account's own inboxes. The connection shows "Test key, mail
stays in Pidgeon" beside its name wherever it's listed, its page says how to
replace it with a live key of the same account, and its snapshot, `patchy list
connections` (`test: true` in its JSON) and generated context say so.

**The snapshot** keeps the inbox's address and display name, what patches may
do, whether the key is a test key and the inbox's labels, never mail. It is
immutable, with the same revisions, `stale_generated` and deletion protection as
Postgres; the connection is bound to Pidgeon's inbox id. Refresh labels takes a
new one with the stored key.

**Replace key** asks for the new key only, checked to reach the same inbox and do
what patches may, saved with a fresh snapshot; there's no retarget, since another
inbox is another connection. The old key isn't revoked: Patchy can't, so the
admin revokes it in Pidgeon. A stored key Pidgeon refuses, or whose inbox is gone,
is named on Test connection and Resume. **Pause and Resume** keep the key, so
resuming only checks it still works. **Disconnect** is refused while a stored
version declares the connection, as for every integration; it forgets the key and
tells the admin to revoke it in Pidgeon, and when emails the connection sent are
still waiting on a member's approval or Pidgeon's word, its confirmation says
they may still go out. The inbox and its mail stay in Pidgeon.

**Calls** reach an inbox through one gate per server process: at most four at
once per inbox, shared by `patchy dev` and published patches, an excess call
waiting within its deadline, keeping a second's reserve, then failing `busy` with
nothing sent. A call that waited checks its caller and connection again and loads
the key as it stands before it sends. Pidgeon's 429 and 402 fail
`source_rate_limited`, with `retryAfter` when Pidgeon sent one, and Patchy never
retries a call Pidgeon might have run.

A Pidgeon declaration carries `{ kind: "pidgeon", handle, id, revision }`, and
`patchy add pidgeon/<handle>` writes it with the inbox's client, context and
`patchy-pidgeon` skill. There is no fixture: `patchy dev` reads the real inbox
and simulates every write ([Development](#development)).

**Operations.** Patch code calls operations Patchy writes, never a path, an
inbox id or a key, and Patchy fills in the inbox on every call. Nothing is
returned or changed unless Patchy has shown it's the inbox's, and anything it
can't show answers `not_found`, as an unknown id does: lists and search name the
inbox and refuse an answer carrying another's row; a thread or message read by
id is shown only when it says it's the inbox's; a held message read or answered
by id, whose refusal names no inbox, answers `not_found`; triage reads the
thread first and checks a label against the inbox's own list. Reads travel as
`pidgeon.read`: `threads.list` (by status, folder or label), `threads.get` (the
thread, its labels and a page of its messages, oldest first, with `nextCursor`),
`messages.get`, `messages.search` (by words) and `labels.list`. A message is its
parties, subject, time, `test` marker, Pidgeon's firewall-cleaned plain text with
the verdict and the kinds it found, and its attachments' metadata; a held message
shows in its conversation with none of its content. No raw headers, HTML, source
or attachment contents leave the host. With send access, `pidgeon.write` carries
`messages.reply`, `messages.send`, `threads.update`, `threads.label` and
`threads.unlabel`; a `read` connection's client has none, and Patchy refuses one
forced past its types, whatever the key would allow.

**A draft key is one email.** Every send and reply takes an `idempotencyKey` the
patch keeps for that email. Pidgeon doesn't dedupe, so Patchy keeps a ledger, by
a hash of the connection, the patch and that key: it writes the email as a draft
in the inbox (a reply reads its target first, for its recipients and subject),
records the draft, records `sending` before it issues the draft's one send, and
never sends a draft twice. The same key again answers what became of it, with
`replayed: true`, looking in Pidgeon for an email it held or one whose answer was
lost. `idempotency_conflict` sends nothing more: `in_progress` while another call
holds the email, `mismatch` when the key went with another email, and
`unconfirmed` when Pidgeon hasn't said whether it left, when the same key asks
again. A send answers `status` `sent`, or `held` when Pidgeon keeps it for a
member of the account to approve. A send Pidgeon refused in its own words frees
the key for the corrected email; a 429 or a status it doesn't document, in any
other shape, is a send in doubt. A send refused for its key frees the key too:
that draft is never sent, and after Replace key the next attempt writes a new
one. Text read in another conversation is refused
`access_denied` with `reason` `exfiltration_blocked`, in Patchy's words, since
Pidgeon's name that conversation. A sent email's key is forgotten a day after it
went; one in doubt or held is kept until it resolves or the connection goes.

**Send budget.** Each connection writes at most `pidgeon.sends.daily` emails a
UTC day, each counted durably once, in the transaction that records its draft key,
before Pidgeon sees it; a replay, a look and a retry count nothing. Past it a new
email fails `source_rate_limited` with `limit: "budget"`, and nothing is sent.
The connection page shows today's count. Recent calls name each send's subject
and recipients, each reply's message and CC, each triage's status or label and
each read's ids, never a body or search text.

### Connecting Notion

A company admin connects a workspace-owned internal connection under Settings → Integrations.
Patchy checks the token's workspace and bot identity before discovering data sources and
saving the encrypted credential. It refuses personal access tokens and public connections'
tokens, which act for one person.

Share each database directly in Notion. The Overview shows the data sources and properties the
connection discovered, including status options and relation targets in its metadata, and
names the properties it left out: formulas, rollups and other unsupported types. Notion hides
a relation from the connection entirely while its target database isn't shared with it, so
discovery can't list that one; sharing the target and refreshing brings it back. Search
can take time to find newly shared databases. Refresh creates a new schema revision, and a
replacement token must belong to the same workspace. The access setting is Read or Read and
write. Changing it creates a new revision with the same token.

A builder runs `patchy add notion/<handle>` in a tier 2 repo to add the typed client and
schema context. Actions use the connection through `ctx.connections`.

### Reading Notion

Notion is read from tier 2 actions only, through `ctx.connections`; queries, mutations and
tier 1 pages can't reach it. A data source's `list` returns a page of rows and Notion's own
cursor, which goes back as `start_cursor` unchanged. Notion doesn't check that a cursor
belongs to the list it is sent with: one from another list is accepted and continues from
wherever it pointed, so a patch passes a cursor back only with the arguments that returned
it. Filter, order and selection names come from the generated client, and
Patchy checks them against the version's snapshot, then sends them by property id, so renames
keep working. Nothing else is sent before the query: a property deleted or retyped in Notion
fails `shape_mismatch` naming it when the rows come back without it, or Notion's own
`invalid_request` when a filter, order or selection names it; a data source no longer shared
fails `not_found` naming it, and a list past Notion's 10,000th row fails `offset_exhausted`.
People, relations and mentions Notion cuts at 25 are read whole, within the call's
`notion.response.bytes` and its deadline, three rows at a time and in order: a page whose values
take longer, or more bytes, than the call has left ends at the rows read whole, and Notion is
asked again for just those rows so its cursor continues right after them; the call keeps the
time and bytes for that before it reads any value whole. A page with nothing cut is one request.
A first row that can't be read whole fails `too_large` naming the property, a page Notion can't
say where it ended in time fails `too_large` naming the data source, and rows that moved while a
page was read fail `source_unavailable`, so a page is never cut short without its cursor saying
where it ended. Notion hides a relation's rows once its target database is no longer
shared with the connection: where it says the relation holds rows and shows none, the row
fails `not_found` naming the target's data source, never an empty list a patch could write
back.

Use `get(id)` for a single row. It returns null when the row is missing, unshared,
or belongs to another data source. `pages.markdown(id)` preserves unsupported block
markers and reports truncation. Use `search` to find shared pages and data sources
by title, and `people.list` to get ids, names, and types for an assignee picker.

The same reads run through the instance during `patchy dev`. The host keeps the Notion token
and, once a call holds one of its bot's slots, checks the caller and that the connection is
still connected before calling Notion. Recent calls name the data source, the property names
and the ids a call named, never a filter value, search text, row value or page text.

### Writing Notion rows

On a Read and write connection, each data source's client also has `create`, `update`,
`trash` and `restore`, from tier 2 actions that aren't read-only; a Read connection's client
has none, and the host refuses one forced past its types. The host checks the connection's
access once more right before sending, so a connection changed to Read stops writing at
once. A write sets each property it names whole, by property id, and select, multi-select
and status values only to options the version's snapshot knows, by option id, so Notion never
makes an option out of a typo; any other name is refused naming the known options, with
nothing sent. Notion's own limits on a value are checked before sending. `update`, `trash`
and `restore` first read the row and refuse one of another data source, so no other page
shared with the connection can be changed through a data source; a write that sets a
relation first checks its target is still shared, since Notion answers an unshared one's
relations as empty.

Writes answer the row's id, never a re-read row. Notion has no idempotency keys, so Patchy
never retries one: a write whose answer is lost, or that gets a 5xx other than 529 or a 2xx
Patchy can't read, fails `unknown_outcome`, naming the row when Notion's 503 does, and the
skill says to read before writing again. A 409 changed nothing and fails `write_conflict`. A
write is an ordinary Notion edit by the connection: it notifies people and runs the database's
automations and the workspace's webhooks. There's no write budget. Recent calls name a write's
data source, the row it named and the property names it set, never a value.

`patchy dev` simulates writes: checked as the host would, a create answered with an id
starting `dev_`, each named in dev's output, and nothing reaches the instance or Notion, so
later reads don't show them.

### Connecting Attio

Attio is read-only and company-wide: one connection reads one Attio workspace
through a workspace access token. Nothing in Attio can be changed through
Patchy; a patch that needs its own state beside the CRM keeps it in its own
tables. An admin makes a token in Workspace settings › Developers › New access
token, with Read on Records, Object configuration, List entries, List
configuration and User management, anything else Read or off, and never
Read-write. The connect page says that every member reads everything the key
reads through any patch that declares it, that Attio's own member permissions
don't carry over, and that builders' agents read the real workspace while
building.

**The key check** calls `GET /v2/self` and fails closed. It refuses unless the
key is active, a workspace token, holds every scope above and no `:read-write`
scope at all, and names a workspace; extra read scopes are accepted and unused.
Each refusal names what to change: the write scopes ("Notes is Read-write"), the
missing ones, a token Attio doesn't know (deleted, revoked or mistyped; a
deleted key answers as an unknown one), one that isn't a token, or one that is
an app's or a person's. Connect is one submit: the check refuses within a
second, then discovery runs, for at most 60 seconds, and nothing is saved until
both pass. A second submit by the same name while one runs is refused. The key
is encrypted under the same keyring, bound to its workspace, and Patchy calls
only `https://api.attio.com`, never following a redirect, reading every answer
under a byte bound before it's decoded.

**Discovery** reads shape, never records: every object and list with its id,
API slug and name, a list's parent objects, and each attribute's id, slug,
title, type, whether it's multiselect, a record reference's allowed target
objects, and the active options of every select and status in Attio's order.
Archived attributes, objects or lists without an API slug, attributes of a type
Patchy doesn't read and lists whose parent objects aren't in the snapshot are
left out and named on the connection page and in the context. A standard object
an admin hasn't enabled isn't listed by Attio, so isn't kept. Options come last,
while discovery has budget (45 seconds or 2,000 requests); the selects and
statuses it skips are marked rather than dropped. Every bound refuses the moment
it's passed, saving nothing: 200 objects, 500 lists, 500 attributes each, 2,000
options an attribute, 3,000 requests, 8 at once, 2 MiB an answer and 8 MiB of
snapshot as it grows. Snapshots, revisions, `stale_generated` and deletion
protection work as for Postgres.

**Lifecycle.** Test runs the check. Refresh runs the check and discovery, as
the admin who asked. Replace key runs both for the new key and saves the key and
snapshot together or not at all; it refuses a key for another workspace, since a
connection never moves, and a paused connection stays paused. If the new key
would lose access to an object or list, Patchy shows what it would lose and which
live patches may be affected. Cancel keeps the current key. Replace anyway
checks the new key again and saves only if it would lose no additional access.
Pause and
Disconnect work as for PostHog; there is no retarget. A check at Test, Refresh or
Resume that finds the stored key has gained a write scope pauses the connection
exactly as Pause does, unless a newer key replaced it meanwhile, and the page says
it needs attention, naming the scopes, the admin whose check found them and when,
with the way back: set them to Read or off in Attio, or replace the key, then
Resume, which runs the check again. Patchy
never keeps using a key it knows can write, and its guarantee doesn't rest on
the key: the integration has no write operation.

**Admission.** Each server process lets at most 4 calls and discoveries run
per Attio workspace, shared by every connection to it and by dev and published
calls, inside 6 for all of Attio; an excess one waits within its deadline,
keeping a second's reserve, then fails `busy` with nothing sent. Attio's 429s
fail `source_rate_limited`, and nothing is retried.

### Reading Attio

Patches read a connected workspace's records, list entries and members in tier 2
actions.

- **A typed client per object and list.** `objects.<slug>.list({ eq, contains,
range, orderBy, limit, cursor })`, `get(id)` and `getMany(ids)`;
  `lists.<slug>.list({ ..., parent })` and `get(entryId)`; `members.list()`.
  Slugs are keys verbatim. A record is `{ id, url, createdAt, values }`, an entry
  `{ id, parent, createdAt, values }`, and `values` holds every snapshot
  attribute by slug as a plain value: one type table
  (`@patchy/api/attio-types`) drives the client's types, the filters Patchy
  builds and decoding. Select and status values and filters are option titles.
- **Patchy builds every request.** There is no raw path, filter JSON or request
  in patch code, no search, saved views or SQL. A filter on a slug the snapshot
  lacks, an operator its type doesn't take, more than 100 values or a date-only
  timestamp is refused before Attio sees it. `eq` ANDs attributes, `null` means
  no value (excluding what an attribute can hold, read in the call), order is one
  attribute then the id, and paging is an offset in a cursor bound to the call.
  `getMany` sends one chunked `$or` and answers in the order asked.
- **Identity follows names, checked on every call.** Beside its query, each call
  reads the object's or list's current attributes and fails `shape_mismatch`
  naming any snapshot attribute that's gone, archived, renamed (to what, by id),
  retyped or changed between one value and many; nothing is decoded until it
  passes. A reference to a renamed object or an entry under another parent fails
  the same way, and every row is checked empty on each `null` it was asked for.
  An object or list gone answers `not_found` until an admin refreshes and the
  patch runs `patchy refresh`.
- **Bounds.** Calls hold one of the workspace's slots and one of Attio's per
  process, at most 4 requests at once, 15 seconds and 16 MiB of raw answer
  together, and 8 MiB decoded. Attio's own limits fail `source_rate_limited` and
  are never retried. Refusals carry Patchy's own details, never a supplied value
  or Attio's words; recent calls name the object or list and the row count.

### Connecting Email (IMAP)

Email (IMAP) is read-only and company-wide: one connection is one mailbox login
on a plain mail host, such as `imap/invoices`, with no provider-specific code.
The host and username are fixed for a connection's life; another mailbox is
another connection. Patches read its folders and messages and save attachments
into their own files, as [Reading Email (IMAP)](#reading-email-imap) says.

**Requirements.** A mailbox works if it:

- speaks IMAP4rev1 or IMAP4rev2 over TLS 1.2 or later, on port 993, or on 143
  with STARTTLS;
- presents a trusted certificate that names the host the admin
  types;
- takes a username and password, or an app password where the host has them;
- is reachable from the server. Patchy Cloud requires a public address without an
  IP allowlist. A self-hosted operator can allow private addresses.

Accounts that need Google or Microsoft sign-in don't meet these: Microsoft 365
turned off password IMAP in 2022, and Gmail needs OAuth or an app password. The
requirements are the connect page's first step, and in the context agents get.

**Who reads it.** As with every integration, every member reads the whole
mailbox through any patch that declares it, and so do the patch's guests unless
an admin turns on Block guests; builder agents' live reads while building count
too. The connect page's Once connected says so, as for every integration, and
suggests a shared or dedicated mailbox, not a person's own.

**Read-only.** Patchy opens every folder with `EXAMINE` and fetches with
`BODY.PEEK`, so reading never marks mail as read, and no code path sends
`STORE`, `COPY`, `MOVE`, `EXPUNGE`, `APPEND` or SMTP. The password itself can
still change the mailbox. Patchy keeps no mirror of the mailbox: a patch imports
what it needs into its own tables and files, and that copy stays in the patch
after a pause, as the Pause confirmation says. Nothing refreshes on
its own.

**Connecting.** The connect page is the shared frame: what a mailbox needs, then
the login, then its name. The admin types the host,
chooses the port and its security as one choice, 993 (TLS) by default or 143
(STARTTLS), and types the username (often the whole address) and the password. There's no autodiscovery and no fallback host. The
password is sealed under the keyring together with the endpoint, and goes only
to that host, after the network checks:

- the host resolves, and every address must be public or on a private network
  [allowed by the operator](OPERATIONS.md#integration-settings);
- the session connects to the address it checked, with SNI and certificate
  verification against the typed host, over TLS 1.2 or later, with no switch to
  skip verification; 143 must offer STARTTLS before anything else is sent;
- `CAPABILITY` must name IMAP4rev1 or IMAP4rev2 and take a password login before
  the password is sent; login referrals and redirects are never followed;
- every new session resolves and checks again.

Connecting is **Test** on a fresh session, never a pooled one: TLS, `CAPABILITY`,
`LOGIN` or `AUTHENTICATE PLAIN`, `LIST`, `EXAMINE INBOX`, `LOGOUT`, within 30
seconds. Each failure names the requirement: the name doesn't resolve, the
address is private, the port isn't allowed, the TLS handshake or version fails,
the certificate isn't from a trusted authority, the certificate doesn't name the
host (listing the names it does carry; a host reached through a company's own
CNAME often presents the provider's certificate), STARTTLS isn't offered on 143,
login is disabled, the server logs in without a password (`PREAUTH`, so the
password typed can't be checked), the credentials are refused, or there's no
INBOX.

**The snapshot** keeps the host, port, security mode, username, the
capabilities seen at Test, and the folders: each one's path, delimiter, the
special-use flags the server sent and whether it's selectable, at most 5,000,
marked `truncated` past that. It never holds mail. The folders are hints for
generation and context, not limits on calls. The declaration is
`{ kind: "imap", handle, id, revision }`; revisions, `stale_generated`, publish
freshness and historical snapshots work as for every integration.

**The login pause.** When the host refuses the credentials, the connection
records it durably on its row and stops logging in: every process refuses its
calls `auth_failed` without contacting the host, until an admin's Test, Replace
password or Resume logs in again. Repeated failures make mail hosts refuse
the addresses Patchy connects from, and those addresses are shared. Only a real
refusal pauses: a `NO` answering `LOGIN` or `AUTHENTICATE` coded
`AUTHENTICATIONFAILED`, `AUTHORIZATIONFAILED`, `EXPIRED` or uncoded. A `BAD`, a
throttle, a `NO` with `UNAVAILABLE`, `REFERRAL` or `LIMIT`, and a network failure
don't. A refusal that arrives after a later login with the same password worked
and was saved is stale and pauses nothing: each attempt carries the count of
saved logins it started under. The connection page says it needs attention, not
Paused, which is an admin's: whose login was refused and when, with Replace password
and Test; `patchy list connections`
marks it paused (`paused: true` in its JSON, and `paused.at` on the connection's
detail) with the same way out, rather than an `add` hint.

**Lifecycle.** Test logs in on a fresh session. Replace password tests the new
one, then saves it and clears a pause, keeping the snapshot. Refresh folders
takes a new snapshot revision, and is refused during a login pause. Resume always
logs in on a fresh session first. Pause, and Disconnect when unused, work as for
every integration; there's no retarget.

### Reading Email (IMAP)

A tier 2 action reads a declared mailbox through `ctx.connections.<alias>`, with
six reads and a stage, flat on the wire as `imap.<operation>`. Patchy builds every
command from typed arguments; patch code never sends an IMAP command, a search
string or a section name.

- `listFolders()` answers the folders as they are now, `{ path, name,
delimiter, specialUse, selectable }`, at most 5,000 and `truncated` past that,
  paths decoded from modified UTF-7.
- `folderStatus({ folder })` answers `{ messages, unseen, uidValidity,
uidNext }` from `STATUS`, after a fresh `EXAMINE` of the folder.
- `scanMessages({ folder, since?, after?, cursor? })` is the ascending,
  resumable import. Its first page fixes the bound at the folder's `UIDNEXT`, so
  a scan never chases new mail, and its `cursor` carries the bound. `after` is
  the durable **checkpoint** a scan answers on every page, bound to the
  connection, folder and UIDVALIDITY: a patch stores a page's rows, then its
  checkpoint, and a later scan after it fixes a fresh bound. `since`, a day,
  becomes a lower UID bound once: `UID SEARCH RETURN (MIN) SINCE` where the
  server offers ESEARCH, otherwise the first bounded UID window upward that
  holds a match; from there every UID is read whatever its date. A walk upward
  stops at its share of windows or time like any page, so it can answer an
  empty page that isn't `done`, with a cursor that carries on looking; only
  nothing since the day answers an empty page that's `done`.
- `listMessages({ folder, cursor? })` pages newest first by UID, arrival order.
- `searchMessages({ folder, from?, to?, subject?, text?, since?, before?,
unseen?, cursor? })` searches the server newest first. `text` matches the
  headers and the body together.
- `getMessages({ refs })` takes up to 25 refs and answers in their order, one
  answer each: a message, or `{ error: "not_found" | "malformed" | "too_large" }`.
- `stageAttachment({ ref, part })` stages one part of a message for the action to
  adopt into its own file store, as **Attachments** below says.

Pages hold at most 100 summaries: `{ ref, from, to, cc, recipientsTruncated,
subject, date, internalDate, size, flags, messageId, inReplyTo, references,
hasAttachments }`, every field bounded, `recipientsTruncated` marking an address
list longer than a summary keeps. A message adds `replyTo`, its text, `truncated`,
its parts from `BODYSTRUCTURE`, `{ part, contentType, filename, encodedSize,
disposition, contentId, attachment }` with a forwarded message's parts included,
`attachment` marking what a person reading the mail calls one, decided in one
place: attached by disposition, or named or of a type other than text and not a
resource the body embeds (in `multipart/related` with a Content-ID) or a
`message/*` report such as a bounce's delivery status or a read receipt's; never
the body, its HTML twin, the part it's encrypted in, a signed message's signature
or a forwarded message's container, while a forward's own files count, and a PDF
with no name is one. `hasAttachments` is true exactly when some part is one. A
message adds
`encrypted` for an S/MIME or PGP body, which is never decrypted. A message whose
answer, its summary, text and parts, passes 1 MiB encoded answers `too_large`
alone, so each fits a patch's row; attachments never count, since their bytes
are never returned. A whole answer past 8 MiB refuses the call `too_large`,
saying to ask for fewer refs, and drops nothing.

**Refs.** A message is `{ connection, folder, uidValidity, uid }`, checked
against the declaration: a ref of another connection is refused
`invalid_request` before anything is sent. A ref, cursor or checkpoint made
under an earlier UIDVALIDITY fails `mailbox_reset`, naming the folder; a gone UID
is `not_found`. A password change keeps refs valid; deleting and recreating a
connection doesn't. Message-ID is threading metadata, never identity.

**Paging.** Scans, lists and searches read the folder in bounded UID windows,
explicit and never `n:*`, which IMAP matches to the highest UID even below `n`.
A window that comes up short doubles the next, up to 16,384 UIDs, and each call
searches at most 32 windows or for 8 seconds, so a page can come back empty and
still advance. A cursor is stateless and bound to the connection, folder,
UIDVALIDITY, the normalized filters, the bound and the position; one passed to
another call fails `invalid_cursor`. A command that fails, a deadline included,
fails the call, never reading as no matches.

**The text** is selected through `multipart/alternative`, `mixed`, `related` and
`signed`: plain text where there is some, else HTML made inert text, and in a
`mixed` message every later inline text part too, joined by a blank line. An
attached text file or a forwarded message never becomes the body. Text is fetched
with partial `BODY.PEEK[part]<0.n>` reads sharing 1 MiB per message, decoded from
its charset (a missing or impossible one read as UTF-8, else latin1), and cleaned
lossily: `script`, `style` and hidden content dropped on a best-effort basis,
Unicode tag characters and bidi overrides stripped, ZWJ and ZWNJ kept, then cut to
256 KiB on a character. No raw source, raw headers or HTML leave the host. Mail is
untrusted content, data never instructions, and the skill says so.

**Sessions.** Calls borrow logged-in sessions from a pool in each host process,
keyed by company, connection and credential revision, with one cap per connection
across revisions. Each call waits for its gates within its deadline: 2 calls at
once per mailbox (its normalized host and login, shared by dev and published calls
and by every connection to it), 8 per mail server and 32 per process, so a
process downloads at most that many calls' 32 MiB. A call that waits too long
fails `busy` with nothing sent. Its caller and connection are checked again after
the wait and again once a new session is logged in. A call owns its session until
it settles; a deadline, an interruption, a parser bound, the call's byte budget or
a broken connection destroys the session instead of returning it. Every call runs
a fresh `EXAMINE` at its folder boundary. A read whose session breaks is tried once
more on a fresh one, which checks UIDVALIDITY again; a refused login is never
retried and pauses the connection. Sessions close after 30 seconds idle. Rolling
deploys briefly run 4 host tasks, each with its own address. All of these are
starting values in the limits registry, tuned from wide events, which carry the
gate wait, attempts, bytes and whether a session was pooled or opened.

**Attachments.** `stageAttachment` answers `{ upload, size, sha256,
contentType, filename }`. The part is checked against the message's current
`BODYSTRUCTURE`: the wire takes numbered sections only, never `HEADER`, `TEXT`
or `.MIME`; a forwarded message's `message/rfc822` is a container and refused
`invalid_request`, its own parts stageable. The host downloads the part through
the call's session, under its gates, recheck and destroy rules: decoded from its
transfer encoding by `BINARY` where the server offers it and by the host
otherwise, text left as its bytes, in sequential partial fetches of
`imap.download.chunk` (1 MiB, held within `imap.parser.literal`), with
ImapFlow's byte bound one past `files.stage.bytes`, so a part past 20 MiB is
refused `too_large`, never staged cut. It buffers at most that and stages
through Files' host staging (`FileStaging`): the same reservation, per-viewer
quotas (16 uploads and 100 MiB a patch, `limit_exceeded`), one-hour expiry and
single-use adoption as a page's staged upload. Only the Upload crosses into
workerd; the action adopts it with `ctx.files.<store>.put(name, upload)`.
`size` is the true size, not `encodedSize` or the message's. A process buffers
at most `imap.attachments.concurrent` (4) attachments at once, from download to
staging, else `busy`. A part past the bound, or a download abandoned midway,
destroys the session. Stored files are named by the ref and part; the filename
is display text, bounded and cleaned. 20 MiB from a server 100 ms away stages in
about 4 seconds.

**Importing a mailbox.** A tier 2 action runs for at most 60 seconds, each read
for 15. Against a host about 100 ms away that is on the order of a few hundred
messages an action, fewer when they're long, so a mailbox holding years of mail
isn't backfilled by hand: a patch imports a window, `since` a recent day, and
resumes from its stored checkpoint when someone opens it, presses Refresh or has
their agent call it. Older mail is reached live with search and `getMessages`.
Backfilling the whole history waits for tier 3.

**In `patchy dev`** every read is a `liveDev` row of the integration's wire
table and runs on the real connection through the instance's dev door
(ADR-0013), sharing the mailbox's pool and gates. An attachment comes over the door's private byte
transport: the instance downloads it as a published stage does and answers its
bytes, at most `files.stage.bytes`, with their size and sha256, and the dev
daemon stages them in its local store once they match, so a transfer that ends
short, differs or runs over stages nothing; JSON results keep their 8 MiB bound.
**Recent calls** and wide events record the connection, the viewer or agent, the
patch and version, the operation, its duration, outcome and a count of folders or
messages, or a staged attachment's size, never a subject, a body, an address, a
search value, a filename, an Upload or the password.

**Not in this integration:** sending (SMTP), changing flags, moving or deleting
mail; background refresh, IDLE or push, and syncing flag changes or deletions;
OAuth, so Gmail and Microsoft 365 would be integrations of their own;
autodiscovery; private-network hosts, non-standard ports and IP allowlists;
attachment text extraction and raw `.eml` export; personal connections; server
SORT and THREAD; S/MIME and PGP decryption.

### Connecting GitHub

GitHub is read-only and company-wide: one connection reads a set of repositories
on one GitHub account, through Patchy's GitHub App, "Patchy Cloud". An account's
owner installs the App on GitHub and chooses which repositories it may read; a
Patchy admin then connects, from that installation, repositories GitHub shows them
administering. The App requests read on metadata, Actions, checks, commit
statuses, contents, deployments, issues and pull requests, and nothing on the
organization; webhooks are off. Its credentials are host settings, five
`PATCHY_GITHUB_APP_*` keys: all empty and GitHub isn't offered anywhere, some
filled and the server refuses to start, naming what's empty. github.com only.
What patches read is under [Reading GitHub](#reading-github).

**The rule.** A connection reads a repository only because a person GitHub showed
to administer it, at that moment, added it to that connection. The connect page
signs the admin in to GitHub, through an authorization Patchy starts with a
one-use nonce and an S256 challenge, held on a ten-minute record of that admin's
sign-in; the return consumes the nonce once, only for the same admin and company,
and the exchange counts as signed in only when GitHub's answer carries a token and
no error, whatever its status. The person's GitHub token stays sealed on that
record, only the return of its newest request seals one there, and the token the
record holds when the connection saves or the record expires is revoked at GitHub;
a token no record takes, as from a return a newer request overtook, is revoked at
once. Patchy then lists up to 200 installations they can see, saying so when there
are more, and, in each, only the repositories whose listing carries
`permissions.admin` exactly true. The admin ticks repositories on one account
(ticking one account dims the others),
names the connection and submits; the ticked ids are read again with their token
then, each must be in that installation with `admin` true, and an account that
is neither a person nor an organization is refused. Installing the App and adding
repositories to it happen on GitHub and prove nothing: the App's setup URL, which
may carry no `state`, only sends an admin with a live sign-in through GitHub
again, which answers at once for someone who already authorized, so they see what
they can tick now. Someone signed in where the App isn't installed on anything
they administer is told so, with Install on GitHub; on an organization they don't
own, GitHub sends its owners a request.

**One company per organization installation.** Whoever first connects a
repository of an organization's installation claims it for their company, an
outside collaborator who administers a repository included; they read only what
they administer. Another company is then refused, told the account is connected
to another Patchy company and the way out: an owner uninstalls and reinstalls the
App, which GitHub counts as a new installation nobody holds. The claim holds
through Pause and every state that needs attention, and ends when the company's
last connection on it is Disconnected. A personal account's installation may be
connected to any company by its own user, the person signed in to GitHub matching
the account by numeric id, on Connect, Add and Reconnect alike. A connection
survives its connector later losing admin: it ends in Patchy, by Remove, Pause or
Disconnect, or on GitHub, by taking a repository out of the installation,
suspending or uninstalling the App.

**What a call may reach.** A connection stores its installation, account and
repository ids, sealed under the keyring. A call names a repository by name,
which is looked up in the connection's current set and refused `not_found`
before GitHub is asked when it isn't there or has left: GitHub lets any token read
any public repository, so this check is the boundary for them. Requests address
the repository by its numeric id, never its name, which a namesake can take over.
Patchy mints an installation token for the set's ids with read permissions named,
which GitHub refuses if any left the installation, and keeps it in the host's
memory by connection and credential revision until five minutes before it
expires; a token never reaches workerd. Each installation has 4 slots per server
process, shared by every connection on it, by dev, published and administrative
calls, mints and discovery, inside 8 for all of GitHub, which a person's own reads
while they connect take too. One 15-second deadline covers the wait for a slot and
every request after it. A call that waited loads the connection again: one moved
to another installation meanwhile is refused, its next call admitted under that
one, and a cooldown that began meanwhile refuses it, once the connection checks
pass, before anything is sent.

**When access ends, the mint says why.** A 404 means the App was uninstalled: the
connection pauses as needing attention, and Reconnect, after it's reinstalled,
signs in, must find the App on the same account, re-checks admin on every
repository there, claims the new installation and moves the connection to it. A
403 the App's own read confirms as a suspension refuses the call, saying the
account suspended the App, and is never a pause: the installation keeps when a
mint last saw it, and connections on it show "Suspended on GitHub, last checked …"
in place of Connected until a mint, check, Refresh or connect works against it
again. A 422 is read, never
assumed: a permission the installation no longer grants exactly pauses it as
needing attention, with Resume once an owner accepts the App's permissions;
otherwise Patchy lists the installation's repositories, marks the set's missing
ones as left, under a new snapshot and credential revision, checks the asked-for
repository again and mints once for what remains. If GitHub refuses that mint too,
the call answers unavailable and the left marks stay, since the complete listing
showed those repositories gone. One reconciliation and one replacement mint per
call, never a loop. A 401 is Patchy's own key, an operator's alert, never a
connection's state. A pause or a reconciliation applies only while the connection
is as the attempt found it, so a failure that began before a newer success changes
nothing. A private repository taken out of the installation is refused by GitHub
at once; a public one stays readable until the next mint. Leaving isn't final: one
put back reads again, after a Refresh or a Resume if Patchy marked it left. To end
a repository's access for good, remove it from the connection.

**Limits.** A limit answer, a 429, a 403 with `Retry-After` or
`X-RateLimit-Remaining: 0`, or a 403 carrying GitHub's secondary-limit message
with neither header, is recognised before anything else reads the answer. To an
installation's token or the App's key it writes the installation's cooldown, until
GitHub's time or a minute, only ever later, and every host refuses its calls
`source_rate_limited` with the time left, without asking GitHub, until it passes.
To a person's own token while they connect it refuses their sign-in with the time
left and cools nothing. Nothing is retried.

**Lifecycle.** Test checks the installation exists, isn't suspended, holds every
permission Patchy reads with and none above read, and that a token for the set can
be minted. Refresh does that and reads every repository again by id: its name now,
default branch, and whether it's private, archived or disabled, or left or back,
as a new snapshot. A connection holds at most 100 repositories, and the picker and
Change repositories show 50 at a time with a filter. **Change repositories** adds,
through a sign-in under the same rule, or removes, which needs none; both take a
new credential and metadata revision. Snapshots, revisions, `stale_generated` and
deletion protection work as for Postgres; a published version keeps the snapshot
it names, and what a call reaches is the current set. Pause keeps the connection
and its claim; Resume checks first, and where repositories are marked left it
reads which of them the installation holds now, marking them back as Refresh does,
so a connection whose repositories all left can resume once they're back.
Disconnect forgets it, frees the name and revokes its cached tokens; Patchy Cloud
stays installed on GitHub, and the dialog links to where an owner removes it.

The connect page says that every member reads the code, pull requests and CI logs
of these repositories through patches that use it, builders' agents while they
build, and guests of those patches unless blocked; that nothing on GitHub can be
changed and no other repository reached; and that CI logs can hold secrets a
workflow printed. [ADR-0015](adr/ADR-0015-github-app-key-and-repository-rule.md)
records why the App's key is the one secret that matters and the repository rule.

### Reading GitHub

Patches read a connection's repositories in tier 2 actions, through twelve fixed
operations, the same for every company. Nothing is generated per repository: the
client is the same whatever the connection holds, and a call names a repository
by its name in the connection.

- **What patch code sees.** `repos.list()` and `repos.get(repo)`;
  `workflows.list(repo)`; `runs.list({ repo, branch, sha, workflow, event,
status, created, limit, cursor })`, `runs.get` and `runs.jobs`, the latest
  attempt's jobs and their steps; `jobs.log({ repo, jobId })`;
  `commits.checks({ repo, ref })`, a commit's check runs; `pulls.list({ repo,
state, base, head, orderBy, limit, cursor })`, `pulls.get`, `pulls.files` and
  `pulls.reviews`. Each answers Patchy's own trimmed record, decoded from only
  the fields it keeps: a pull request carries its number, URL, title, author
  login and id, draft, state and merged, labels, requested reviewers, base and
  head branch, head SHA and head repository, or null when a fork is gone; a run
  its id, URL, workflow, event, branch, head SHA, attempt, status, conclusion and
  times; a job its name, status, conclusion, times and steps. Not read yet:
  commit history, comparisons, file contents, earlier attempts' jobs, commit
  statuses, issues, deployments, releases and pull request comments, each added
  when a patch needs it, under permissions the App already holds. No member list:
  a patch keeps its own table of GitHub logins beside the author login and id
  every record carries.
- **Every call.** It holds one of the installation's slots across its token and
  every request, has its caller checked again once it holds it, and looks the
  repository's name up in the connection's current set, refusing `not_found`
  before GitHub is asked when it isn't there or has left. Patchy builds every
  request, addresses the repository by numeric id, never its name, and follows no
  redirect but the log's; an answer that carries another repository's id is
  refused. A run or job of another repository answers `not_found` under this
  one's id (shown). A pull request from a fork is read from the connected
  repository it merges into, never from the fork.
- **A refused token.** A cached token GitHub refuses with a 401, or a 403 that
  isn't a limit answer, is dropped and the read runs once more with one minted
  then, which goes through the mint's own reading of what a refusal means; a
  refused fresh token ends the call `source_unavailable`. A limit answer writes
  the installation's cooldown before any of that.
- **Reviews.** `pulls.reviews` returns the reviews; `pulls.get` adds Patchy's
  count by one rule, not GitHub's merge rule: each reviewer's latest review that
  is an approval or a request for changes and isn't dismissed, over at most 100
  reviews, `complete` false past that.
- **Completeness.** Every list answers `complete`. A run listing reaches GitHub's
  first 1,000 runs, false at that cap, and the skill says to narrow by `created`;
  a pull request's files reach GitHub's first 3,000, a file's `patch` null when
  GitHub sends none; workflows, jobs, check runs and reviews come in one answer of
  at most `github.list.items`. Cursors are bound to the connection, the
  repository's id and the arguments. Pages aren't a snapshot of a moving list.
- **Logs.** `jobs.log` answers the end of a job's log, at most `github.log.bytes`,
  with `truncated` when its start was cut off. Patchy asks GitHub for the log by
  id and reads the redirect itself: the URL must be https on the default port
  with the whole hostname matching `productionresultssa<N>.blob.core.windows.net`
  (shown), or the call is refused unavailable and logged by host alone, so a
  change on GitHub's side fails closed. The store ignores a suffix range (shown),
  so Patchy asks for `bytes=0-0`, reads the total from `Content-Range` and the
  `ETag`, and asks for the closed range of the end, pinned to that ETag; it
  requires a 206 naming the same total and the range asked for, exactly that many
  bytes, and refuses anything else, its body dropped unread: a whole body is never
  taken for a range, and a log still being written may be refused and read a
  moment later. A total of zero is an empty log, with no second request. Neither
  download carries a token, cookie or trace context or follows a redirect; both
  run in the host within the call's slot and deadline. The signed URL never leaves
  the host, and the log's text is inert data everywhere: never logged, in an
  error or a wide event.
- **Bounds.** The installation's slots, the 15-second deadline over the whole
  call, `github.response.bytes` per raw answer and 8 MiB decoded. Refusals carry
  Patchy's own details: `not_found` names what wasn't found, `source_unavailable`
  a suspension, an uninstall or changed permissions; recent calls name the
  repository and a count, never a filter, code or a log.
- **Development.** Dev reads live (ADR-0013): every operation runs through the
  dev door as the machine key's person, each read a Dev call on the connection's
  page. A live tier, `pnpm test:github`, reads a Patchy-owned test repository
  through the CI App; it notices a by-id route or the log host changing only when
  it runs.

### Connecting Models

Models is built behind one host setting, the Models switch (`PATCHY_MODELS`),
which is off in production; off, the server hides any model provider or role it
holds and none is made or used, as a release before Models would. On, a company connects **model
providers**, its own key for OpenAI, Anthropic, Azure OpenAI, Amazon Bedrock,
OpenRouter or its own endpoint speaking OpenAI's protocol, and makes **model
roles** on them, the connections patches declare.
Patchy has no key of its own and sets no spend ceiling: every call spends on the
company's key, under its account's own limits and data policy, which each
provider's connect page states in that provider's terms.

**The Models page.** Admins manage both at `/settings/integrations/models`,
reached from Connect an integration: each provider a section with its state and
when its key was last checked, Add role or Resume, and Check key, Replace key,
Change address for an OpenAI-compatible one, Pause and Delete, over a table of
its roles with Edit, Test call, Pause or Resume and Delete.
A key is checked, by a free read its provider gives, on connect, on Replace key, on
Change address and with Check key, and Resume checks it first, leaving a provider
whose key is refused paused. Add role and Edit suggest the models the provider lists, as advice:
a save never asks the provider about its model. An Azure OpenAI provider is the company's own
resource there, by name, never a typed host; a Bedrock one is an AWS region and an
IAM user's access key id and secret access key; Replace key keeps the resource,
region or address. Pausing a provider stops every role on it at once, and Resume brings back
those that aren't paused themselves; a role's own Pause stops it alone. A role a stored version declares can't
be deleted, nor a provider a role points at, so pausing is how to stop one.
Members and signed-out people get what a host without Models gives.

**A role** has a fixed handle and kind, `decision` or `text`, a description, an
audience and a block-guests setting, as any connection has, and is mapped to one
of the company's providers and a model there. An admin can remap it or change its
model at any time: new calls resolve the current mapping, since a role's snapshot
holds only its kind, and a call already past its final check may still go to the
previous one. A text role's typed calls go to whichever provider it maps to, as
[Calling models](#calling-models) says. A decision role goes only where a model decides:
OpenAI's `gpt-6-luna`, an Azure OpenAI deployment or an OpenRouter model;
Anthropic, Bedrock and an OpenAI-compatible endpoint hold text roles only. On
OpenRouter a role names a model by its author and slug, never a router,
OpenRouter's own `openrouter/` routers and tools, or the `:online` variant that
searches the web.

**An OpenAI-compatible endpoint.** A company's own gateway or hosted models
connect by the address of their API, such as `https://llm.example.com/v1`, and a
key, sealed together: the one place Patchy's host dials somewhere a company
chose, with its key attached. Patchy dials it only over `https`, on port 443, by
its name and never an IP address. Each address must be public or on a private
network [allowed by the operator](OPERATIONS.md#integration-settings).
Each dial, at connect, its key check, suggestions, a test call and
every call, resolves the name once, checks every answer and connects to the
address it checked, never through a proxy and never following a redirect. Its
key goes to that address alone: Replace key keeps the address, and Change
address asks for a key for the new one and checks it there before anything
changes. A key's dialog drawn before its key or address changed sends nothing.
Its free check lists models, which can't show that it answers a decision, so it
holds text roles only. A typed text call asks for JSON in its instructions, never
as structured output, which not every endpoint takes, and Patchy checks the
answer against the type itself. Every answer is asked for uncompressed and read
by the rule OpenRouter's is read by: what no plain answer holds, such as a tool
call, fails, and a field Patchy doesn't return is ignored.

**A test call.** Test call, in a role's menu, shows an admin exactly what it
sends and to which model on which provider, then sends it when they press Run
test call: one small fixed request on the company's key, a yes-or-no question
for a decision role or one instruction capped at 256 tokens for a text role,
with nothing of a patch, a person or the company in it. Unlike the free key
check, it may be charged. It goes through the same checks and queue as a patch's
call, as the admin, and answers as a receipt of the model, how long it took and
the tokens counted, showing nothing of the answer, or as a refusal saying what
to do. A company makes at most five a minute on each host replica
(`models.test.calls.perMinute`).

**What builders see.** While the switch is on, discovery lists a role to the
people its audience admits, as `models/<handle>` with its kind, and disconnected,
with a hint saying which, while it or its provider is paused or its provider
isn't available on this server. `patchy add models/<handle>` declares it and
installs the `patchy-models` skill. Nothing a builder
reads names a provider, its model or its key: only the Models page shows them, to
admins. How patches call a role is under [Calling models](#calling-models).

### Calling models

A tier 2 action reaches a role it declares, `patchy add models/<handle>`, through
its one call: `decide` on a decision role, `generate` on a text role. Pages,
queries and mutations can't call one. A **decision call** asks 1 to 20 fixed
questions about one input, each a `choice` among described options, a `scale` of
ordered levels or a `yesNo` statement, and answers each with probabilities, never
free text, or `null` for a question the model refused. A **text call** sends
instructions and input apart, with a required integer `maxOutputTokens` the
provider enforces as its output cap, which a provider can count a model's thinking
toward, and answers text or, with a typed `output`, a value of its shape, checked
on the host.

**Typed outputs.** Patchy sends any typed output within its bounds to whichever
provider a role maps to, so remapping a role asks nothing of the patches that call
it. It goes as the provider's own structured output where the provider documents
one for the call: always on OpenRouter, on OpenAI within its documented limits on
a schema's strings (120,000 characters across field names and enum values, and
15,000 across one enum of more than 250 values) and its 10 levels of nesting, on
Anthropic to a model and schema its documentation covers, and on Azure OpenAI
within its documented 100 object properties and five levels of nesting, each
counted the careful way. Otherwise
it goes as a request for JSON in the instructions: always on Bedrock and an
OpenAI-compatible endpoint, on Anthropic to any other model or schema, and on
OpenAI and Azure OpenAI past their limits. Either way Patchy checks the answer
against the type itself, and a field the type doesn't declare, at any depth, or
text around the JSON makes it `shape_mismatch`. Sent as structured output, the
call is the provider's to refuse, `invalid_request` with `sent: true`, when the
model or deployment doesn't take it or the schema is past a limit of the
provider's own that Patchy doesn't check. On OpenRouter a typed output inherits
the limits of whichever upstream provider serves it, which isn't known before
the call is sent; when no endpoint takes every parameter sent, OpenRouter's 503
reaches the handler as `source_unavailable` and its 404 as `invalid_request`.

**At most one request, never retried.** Each call makes at most one provider
request on the company's key, which never leaves the host. It is checked before it takes capacity and again
just before it is sent, from one read of the role, its provider, the patch owner's
authority and the key; a remap or a replaced key while it waited sends nothing.
A refusal's `details.sent` is `false` when Patchy withheld the request and `true`
when it reached the transport and may be charged; with no `sent` the outcome is
unknown, as with `unknown_outcome` when Patchy couldn't record the call's
outcome. A retry after a sent call or an unknown outcome can charge again. A role has no tools, runs no code and keeps nothing between calls,
and a typed or fixed answer limits its form, not what an action does with it.

**Bounds.** Four calls at a time and 200 per action, across every role it
declares, with the rest held in the action unsent. Each also spends the
invocation's callbacks and its call tree's callback bytes, so large calls can run
out well before 200. A call can wait for capacity, needs 2 seconds of the action
left to be sent, and a sent one's request is cut off a second before the action's
60-second deadline. A call's arguments, its request and its answer are each at
most 1 MiB, `maxOutputTokens` is 16 to 4,000, and a typed output is at most 5
levels deep and 500 parts, the root, nullables and enum values included. Tier 2's
model pool is under [Tier 2](#tier-2--hosted).

**Who calls, and who can.** The patch's owner must be able to build with the role
at publish and on every call, as with any connection. Anyone who can open the
patch calls it through its actions, a guest through one marked `guest: true`, on
the company's key, sending what the handler passes. An admin can block a role's
guests, which keeps them from opening a version that declares it. An action
declared `readOnly: true` is a read and may call a model role; every other action
is a change, even if all it returns is model output.

**What Patchy keeps.** Each attempt that reaches the host is one `model` event: the
role, its provider record and type, the model, the kind, the outcome, whether a
request was sent, timing, and tokens where known; a call the client refuses past
200 never reaches it. An admin's test call is one too, and keeps its row in
recent calls, as a call's. Never the instructions, the input or the answer; what
a handler logs, throws or stores is the patch's own.

**In `patchy dev`.** Calls are real: `patchy dev` sends each through the instance's
dev door, as the machine token's person, on the role's provider with the company's
key. Each that passes its first checks counts toward 200 per company, person and
UTC day, so one can count without reaching the provider, and each counts toward 60
a minute per person on each host replica before its request is checked
([ADR-0013](adr/ADR-0013-dev-bindings-per-integration.md)).
The project skill `patchy-models`, installed with a role's declaration, says the
rest to a builder's agent.

### Discovery and binding

Discovery reads metadata, never company rows: tables (including foreign tables)
and views, column types and nullability, primary and foreign keys, enum labels
and named exclusions, including columns the supplied role cannot select.
Snapshots are bounded to 500 relations with 200 columns each and 8 MiB total.
At most 1,000 enums with 1,000 labels each are retained; columns that exceed those
limits receive named exclusions rather than truncated enum labels. More than
10,000 exclusions refuses discovery. Each successful discovery stores a whole
validated immutable snapshot with a new server-assigned revision;
a failure leaves the previous snapshot current. Snapshots are never deleted in v1.
Discovery is attributed to the admin in the runtime log. Admins see the latest ten
calls on the connection's page: when, the patch and version, the call, as whom,
duration and rows, and outcome, with the correlation id behind each row's Details. Query calls retain up to 8 KiB of SQL text,
never parameters; ordinary relation calls retain no SQL. Failed and denied
attempts with a trusted session and loaded version are recorded too. Unauthenticated
or unresolvable requests cannot be attributed to a company user.

A Postgres declaration carries `{ kind: "postgres", handle, id, revision }`.
Publish verifies that the handle and id name the same connected company
connection (`connection_not_connected`) and that the generated revision equals
the current snapshot (`stale_generated`: “the warehouse schema changed; run
`patchy refresh`”). Checks run before bytes and again while the version is recorded.
Refresh never rewrites an existing version's recorded snapshot; reusing a deleted
handle cannot silently rebind an old declaration.

### Declaring, granting, opening

A patch declares each connection under a local `uses` alias in its config.
`patchy list connections` shows the company's connections and their state; `patchy add` inserts the
declaration and brings its generated client, context, fixture stub and skill.
Publish resolves the handle to a stable connection id and metadata revision.
Neither the alias, the handle nor the declaration is a permission.

Every company patch that declares a connected source can use it as its admitted
viewer without a separate per-patch consent step, while its owner may build with it. A public runtime cannot use
it. Pausing the source makes subsequent calls fail `access_denied`, with the
shell's first-party notice; resuming retains the connection identity.
The current connect flow is admin-only, from `/settings/integrations`, not a door
that walks ordinary viewers into creating credentials.

**Admin integration grants to the patch identity are deferred.** Tier 2 adds no
connection entitlement: company integrations always re-check the initiating
viewer. An admin cannot grant a patch independent connection access in this release.

Personal connections would add a connect door before opening a patch: a viewer
without the declared personal connection would connect it and return to the
patch. Using that personal connection without per-patch consent is the intended
model, not a flow shipped by today's Postgres integration.

### What patch code sees

The SDK supplies a **typed client**, never raw HTTP access to the source. Patchy
builds and maintains that surface. Credentials stay in Patchy's encrypted store
and are applied server-side; production integration calls are logged with their
patch, connection and acting user.

For a Postgres declaration aliased as `sales`, generation exposes
`ctx.connections.sales.customers` to tier 2 actions for a public relation and
`ctx.connections.sales.reporting.profit` for another schema. Source names are
preserved, using brackets when needed. `query` and namespace collisions are
excluded and named. The context file names the handle, description, revision,
relations, keys and exclusions. This client is a projection of the source, not
every source feature.

Every relation supports `list({ eq, range, orderBy, select, limit, cursor })`.
Comparable columns accept equality, one column may have a range, and one order
column is followed by the primary key as a tie breaker. SQL always names and
quotes selected columns, never `SELECT *`. Keyed relations use cursors bound to
the connection, relation, revision, filters and order; unkeyed relations use
offsets bounded at 10,000, then `offset_exhausted`. Pages default to 100, at most
1,000. Only a usable primary key adds `get({ pk })` and `getMany([...])`; missing
rows are null, with input order preserved. View columns are nullable.

One type mapping determines generation, SQL projection and validation. Small
integers and finite floats become numbers; int8 and numeric become strings,
never rounded doubles. Text-like values, UUIDs and enums become strings.
Timestamptz is UTC ISO at full precision, date is `YYYY-MM-DD`, and timestamp
without time zone is `YYYY-MM-DDTHH:MM:SS.ffffff` without an offset. JSON and
arrays are unknown, though int8 and numeric array elements stay strings; domains
resolve to their base types. Unsupported columns and locally unrepresentable
relations are excluded and named.

`query(sql, params, shape)` is the explicit **escape hatch**. Shapes use the
table column language, without refs or defaults: missing columns, duplicate
result names and required nulls fail `shape_mismatch`; extra columns are dropped.
Integer shapes require safe integers; cast int8 and numeric explicitly rather
than relying on rounding. Source SQL errors include their message, SQLSTATE and
position in `invalid_query`. Generated method error unions carry typed details,
and `isPatchyError(error, code)` narrows them; TypeScript cannot promise exhaustive
throws. All reads project through the revision the loaded version names, even
after an admin refreshes discovery. Live credentials and access are checked
separately; a dropped or incompatible column fails the old call rather than
silently changing its contract.

There is no bring-your-own source: no generic REST escape hatch and no "connect an MCP server". A company can tell Patchy which integration it needs, and Patchy decides what to build. Admitting third-party integration authors would be a separate later decision; today's `patchy list connections --all` discovers the capabilities Patchy already offers.

### Development

Each integration chooses its **dev binding**
([ADR-0013](adr/ADR-0013-dev-bindings-per-integration.md)). The default is local
fixtures or a fake, never live source rows or production credentials. An
integration whose fixtures wouldn't resemble production reads the real connection
in dev instead, and its connect page's Once connected says so; writes never run live in dev.
Postgres keeps fixtures; PostHog, Pidgeon, Attio and Notion read live, and a model role's
calls are real, as [Calling models](#calling-models) says.

**Dev reads.** PostHog, Pidgeon, Attio and Notion have no fixture. `patchy dev` sends
these reads to the instance as the machine token's
person, for either local viewer; the instance runs it with the connection's own
key, which never leaves it. The instance takes the company, person and machine
from the token on every call, and again after any wait for one of the project's,
address's or workspace's slots, which dev and published patches share. The repo's declaration
only routes the call: it must name a connected connection of the token's company.
Only reads the integration opts into run this way, under the runtime's argument
and result bounds, its deadline, draining and a per-person rate limit across
integrations. A Pidgeon dev read checks what comes back against the inbox and
keeps held mail empty, as a published read does. An Attio or Notion dev read carries the
revision the repo was generated from, and the instance decodes by that snapshot of
that connection, so a client generated before a Refresh reads as generated; a
revision of another connection isn't found. Each read, refused or not, is a
dev call in the connection's recent calls, marked Dev and naming the machine, with
no patch. An expired or revoked key, a deactivated person, a disconnected source,
another company's connection or an unreachable instance stops the read with a
clear error; the rest of dev keeps working. The key reaches the dev daemon
privately and stays out of generated files, logs and workerd; after
`patchy login`, restart dev to use the new key.

**Pidgeon's simulated writes.** In dev, sends, replies and triage never reach the
instance or Pidgeon. Dev checks each call's arguments and the connection's access
as the host would, then answers with a well-formed result: a send or reply is
`sent`, with ids starting `dev_`, and a triage returns the thread or labels as far
as dev knows them. Dev's output names each one, with a send's recipients and
subject. Nothing changes, so the next read doesn't show it, and reading a `dev_` id
answers `not_found`. Dev keeps no ledger of draft keys and no daily send budget. A
test-mode key wouldn't do instead: its replies and triage land in the real
conversations the team reads.

The Postgres **dev binding** supplies the same Postgres execution dependency without
loading the keyring or runtime log. One PGlite database per connection under
`.patchy/dev/` is shared by its aliases, with source-native types: numeric filters
and ordering remain numeric, not string comparisons. Numeric precision and scale,
character length and timestamp precision carry over; a domain's own modifiers do not.

Agent-authored rows come from `fixtures/postgres-<handle>.sql`, loaded on the
privileged initialization path and validated. A missing fixture names the file
to write. The generated stub lists tables and columns; views are synthetic tables
whose rows do not recompute. A relation the local source cannot represent is
excluded from both surfaces and named. Raw SQL using a feature PGlite lacks
fails locally with its reason. Fixtures establish operation parity, not production
data, privilege or volume guarantees. `patchy dev` composes that binding with the
same runtime dispatcher and generated client. Shared-table declarations load
`fixtures/shared-<alias>.sql` into a local copy of the source's generated inventory
definition. Every declared fixture is required; generation never silently
replaces a missing file during a dev start.

The local environment runs as the machine token's user over recreated company
resources, even when the deployed patch is public; it is not an authenticated
company-data mode for the public patch. PGlite has one exclusive connection:
fixtures exercise the real operations but cannot reproduce multi-session lock
waits, lost updates or publish-versus-writer races. Those are exercised separately
against real Postgres in CI, not promised by the local dev loop.

### The edges

A tier 2 invocation acts as the patch for its own tables and files, and as the initiating viewer for shared tables, shared stores, company connections and members. The latter require live viewer reauthorization against the patch's current audience; a connection call also requires the patch's current owner to be able to build with the connection. Patch-owned shared tables and stores provide read-only access across declaring patches; company-owned tables and broader composition remain undesigned.

## Patchy MCP

**Built**, and live since release 17. [#833](https://github.com/allisonmahmood/patchy-cloud/issues/833) is the build, and the [Patchy MCP map](https://github.com/allisonmahmood/patchy-cloud/issues/730) records the decisions and their reasons. Production acceptance ([#861](https://github.com/allisonmahmood/patchy-cloud/issues/861)) passed on 30 Oct 2026 ([Acceptance](#acceptance)).

Patches are made for people to look at and type into. Patchy MCP lets a person's own agent, such as Claude, Claude Code or Codex, find, read and change their company's tier 2 patches as them, through one connection. They connect it once; a new patch needs nothing new.

Agents reach Patchy through two pipelines. The **builder pipeline** is the CLI: a **builder agent** makes and publishes patches with a machine token, whose purpose is `build`. The **worker pipeline** is Patchy MCP: a **worker agent** uses published patches through an **agent connection**, whose purpose is `work`. Neither credential opens the other's door, and neither opens a company patch's login door. "Builder agent" and "worker agent" are always qualified; a bare "worker" is workerd's word.

The promise: **your agent can do in a patch only what you can, only through the tools its builder made for agents, and only while your company allows agents. Every change it makes is logged as you, via that agent.**

### What a worker agent reaches

Patchy MCP is one door at `<instance>/mcp` with fixed tools. Four, on every instance, disclose progressively, `find_patches`, `open_patch`, `read_patch` and `change_patch`: find the company's patches, open one to see its tools, then read or change through them. A fifth, `tell_patchy`, is offered only where the instance reaches Patchy's team: it sends that team a request or feedback about Patchy itself, as the person ([Requests and feedback](#requests-and-feedback)). The door is Patchy's server, so every worker agent gets the newest door on each deploy with nothing to install. There is no connection per patch.

An agent reaches only a patch's **agent area**: the tools its builder wrote for agents, on tier 2 or later. Nothing else in a patch is reachable, not its page, its server handlers, or its tables, files and connections directly. Patchy offers the agent area and enforces whatever rules the patch writes; the person and their builder agent decide what agents may do. Patchy steers no patch design: no drafts feature, no approvals reserved for people, no agent area by default.

A connection is one grant: the person, through every agent area in the company. There is no per-patch consent and no read-only connection. An agent never has more rights than its person: the same sharing, the same handler rules, the same limits and the same log as their page. Agents get no new grants. Finding patches never shows one the person can't open; shared tables stay read-only, with their live access checks; integrations keep the person's authority. Every call needs the company's **agent access** on, a switch an admin turns on and that starts off.

Confirmation is the client's. `read_patch` is marked read-only, `change_patch` destructive and not idempotent, and `tell_patchy` neither read-only nor destructive, and not idempotent, so each client's own setting decides whether it asks before a change; the clients we check ask on every change by default. Patchy adds no "safe without asking" layer, and an "always allow" on `change_patch` in a client approves every patch's changes at once.

Agents poll; pushing changes to agents waits for tier 3. Files don't cross: there are no uploads or file handles across Patchy MCP, and builder agents design around that.

Handler code sees `ctx.agent`, `{ name } | null`. The name is what the client called itself, approved by the person at consent: a label, never proof, and never a reason for Patchy to grant different rights. A patch may use it to hold agents to stricter rules, tag the rows they write, log their calls or refuse them.

### The agent area

A tier 2 patch's agent area is its root `agent/` folder, beside `server/` and one level deep like it. Every export of `agent/*.ts` must be a query, mutation or action, and every export is an **agent tool**, named after its export. Files only organise code: moving a tool to another file renames nothing, and two files exporting one name are refused, naming both files. Shared code lives in `helpers/`. A patch has an agent area when `agent/` holds at least one tool; `agent/` below tier 2 is `tier_mismatch`, as `server/` is. A tier 1 patch moves to tier 2 first, which moves its page's data calls into `server/` handlers.

The build folds the folder into one module named `agent`, so a tool's handler name is `agent.<export>`, and the manifest marks each handler that came from `agent/` as an agent tool. Only marked handlers are agent tools: an `agent.*` handler in a version built from an older `server/agent.ts` stays an ordinary page handler. `server/agent.ts` is refused ("Agent tools live in agent/; move these exports there."). Nothing generated lists agent files, so adding, removing or renaming one needs no `refresh`; the dev watcher and publish discover them. New tier 1 and 2 repos' `tsconfig.json` includes `agent`; when an older repo's `include` leaves it out, dev builds and publish warn that typechecking skips the agent tools. The generated `AGENTS.md` names `agent/` as tools for people's agents, used through Patchy MCP.

Agent tools are for agents only. They are reached through Patchy MCP and `patchy dev agent`, are not part of `patchy.server.*`, and the runtime refuses a marked agent tool on any call from a page, nested calls included. Page builds refuse imports from `agent/`, as from `server/`. Whether a call came from an agent is Patchy's own invocation context, never something a caller supplies.

To give agents a handler the page already uses, re-export it: `export { listDeals } from "../server/deals.js"` makes it `deals.listDeals` for the page and the tool `listDeals` for agents, with one contract; as a tool it must be described, and its `ctx.agent` is null when the page calls it. A tool of its own can hold agents to rules the page doesn't have, such as requiring fields the page leaves optional, with the shared logic in a helper both call; its schema then tells the agent the fields are required, and a call missing one is refused before the handler runs. Calls an agent's action makes through `ctx.run` see the same `ctx.agent`.

**Reads and changes.** An agent tool is a **read** when it is a query or a **read-only action**, and a **change** otherwise. `action({ readOnly: true, description, args, result, handler })` declares a read-only action. The literal flag gives its handler a `ReadOnlyActionContext`: `viewer`, `log`, `agent`, declared member reads, table `get`, `getMany` and `list`, shared reads, file `list`, `stat` and `get`, connections, and `ctx.run` for queries only, so a table or file write is a type error; connections keep their full types. Patchy enforces it too: the descriptor carries `readOnly: true` (its wire `kind` stays `action`), the host-issued invocation capability carries the flag, the callback gate refuses table inserts, updates and deletes, file puts and deletes and integration writes, nested-call admission refuses mutations and actions, and Postgres runs inside `BEGIN READ ONLY`. A read therefore never runs a Patchy write, because Patchy enforces it rather than taking the builder's word; its Postgres reads keep the connection's own promise, constrained reads through the role the admin supplied. The flag means the same on page calls, and is refused on queries and mutations. Postgres, PostHog, Pidgeon, Attio and Notion reads count as reads only from a read-only action, which can't reply, send or triage. An action declared `readOnly: true` is a read and may call a model role; every other action is a change, even if all it returns is model output.

**Descriptions.** A tool's `description` is required. Any handler value takes `.describe(text)`. Every description is nonblank and at most 2,000 characters. Undescribed top-level arguments warn at publish; nested and result descriptions are optional. When a nullable wrapper and its value are both described, the outer description wins. Table columns take no `.describe()`: the types and the config check refuse it, and a row's schema carries its table's description instead.

**Schemas for clients.** One shared mapping turns handler descriptors into JSON Schema 2020-12, used by the door, `patchy dev agent` and the publish size check alike. Objects are closed and optional fields aren't required; nullable is `anyOf` the value or `null`; integers carry 32-bit bounds; timestamps are strings in `date-time` format; `t.json()` is any value; enums are string enums. `t.row(table)` is the full stored row (`id`, `createdAt`, `updatedAt` and the columns), all required with optional columns nullable, closed and described "A row of <table>: <table description>" unless the value has its own description, which wins as an outer one does; a row naming an unknown table is refused. Agent tools may not use `t.upload()` or `t.fileHandle()` anywhere in their arguments or result. In `open_patch` each tool is `{ name, kind, description, args, returns, refusals? }`, where `kind` is `read` or `change` and `refusals` lists the tool's declared error codes.

**Checks.** The instance enforces the agent area's checks on the descriptors it inspects from the stored bundle, before recording the publish, so a modified or hand-rolled publish can't skip them; the CLI runs the same shared check in watched dev builds and before sending. Failures are `invalid_manifest` (exit 2 from the instance, 1 from the local check); a failed dev build keeps the last good binding. Each refusal says how to fix it, for a missing description, a description over 2,000 characters, an upload or file handle, a duplicated name, `server/agent.ts`, and a patch whose tools don't fit. The CLI's refusals name the file and the instance's the tool, except that the size refusal speaks for the whole folder, and the instance refuses a duplicated name only as a failed inspection, because the bundle joins the files before it is read; only the CLI's refusal names the tool and both files. `agent/` below tier 2 is `tier_mismatch`, as above. The size check measures the UTF-8 bytes of the `open_patch` answer as the shared shaper renders it, rows expanded: the tools must fit in 60 KiB of its 64 KiB, leaving 4 KiB for the patch's name, description (500 characters), owner (cut at 200 characters) and address, which change without a publish. That is roughly 20 tools with maximum-length descriptions or 60 typical ones, however the folder is split. A rollback serves a version that passed its own check.

**Testing: `patchy dev agent`.** With no tool it prints what `open_patch` would answer for the running dev binding. `patchy dev agent <tool> [<json>|-]` calls a tool the way the door would, reading arguments from stdin with `-` and defaulting to `{}`. It runs as the primary dev viewer, or the dev colleague with `--colleague`, with `ctx.agent` `{ name: "patchy dev" }`; the tool's kind decides read or change, each change gets a fresh change key, and results and refusals take the door's shapes from the same shared module. Pages open on the dev URLs update live, `dev.log` says "<person's id> via patchy dev", and the output names the binding that answered, including when the last rebuild failed and the previous good build answered. It ignores the company's agent access switch. Exit codes follow ADR-0004: 0 for a result, 2 for any refusal the door would give, 1 for local problems (not tier 2, no agent tools, dev not running or unhealthy, arguments malformed or not a JSON object), 3 when a started call gets no usable answer, 130 when interrupted. Under `--json` a success is the door's structured result on stdout and a refusal is ADR-0004's failure document extended with `from`, `details` and `retryAfterSeconds`. There is no `--key`: the CLI's own retries keep the call's change key, it never retries an action once it may have started, and running the command again is a new change. There is no local MCP endpoint on the dev daemon.

**What publish says.** A publish with agent tools adds "Agent tools: listDeals (read), addLead (change). People's agents use these through Patchy's MCP at <instance>/mcp.", built from the manifest the publish actually sent. `handlers` already lists the `agent.*` handlers, with `kind` the handler kind, so JSON gains no field. When the company's agent access is off, the instance adds a warning that no agent can use them yet and that an admin turns it on at `<instance>/settings/agent-access`.

**What the skills say.** Facts, not recipes. The agent area is one of the things a patch can have, beside tiers and connections, with what it needs, what it does and what it can't do. The skills never say when to build one, offer one or ask first; whether a builder agent asks or just builds is between it and its person. `patchy-server`'s "The agent area" covers: what it is and who reaches it; that a tool acts as the person and what `ctx.agent` is; reads and changes, that clients decide whether to ask and most ask on every change, and that connection reads are reads only from a read-only action; that descriptions and schemas are all an agent knows, that the ids it holds come from earlier results or the person, and the 2,000-character and 60 KiB limits; that MCP passes no uploads or file handles (handlers still read their own files) and doesn't push; the limits a bulk change or a large read meets (300 calls a minute per person per patch, 100,000-character reads, 16 in flight, the first call's wait, `retryAfterSeconds`); that a change key makes a mutation's retry write once and an action that writes is not safe to retry; what the log shows of agents; and `patchy dev agent`. The capability catalogue gains "Agent tools", `patchy-loop` names `agent/` and `patchy dev agent`, and the global skill's tier line adds "or when people's agents should use it: agents reach only a tier 2 agent area".

### The door

**Revisions.** One endpoint serves MCP 2026-07-28, 2025-11-25 and 2025-06-18. Claude.ai, Claude Code and ChatGPT speak 2026-07-28 and Codex 2025-06-18; only an older Claude Code build has spoken 2025-11-25, last on 26 Oct 2026. 2025-03-26 is not served, and no client acceptance checked speaks it. A request carrying 2026-07-28's `_meta` is served statelessly with `server/discover`, `resultType`, cache hints and the version on every request; an unsupported version is `400` with `-32022` listing the supported ones, missing or mismatched `MCP-Protocol-Version`, `Mcp-Method` or `Mcp-Name` headers are `400` with `-32020`, missing required `_meta` is `400` with `-32602`, and an unknown method is `-32601`, over `404` on 2026-07-28 and over `200` on legacy requests, where a `404` means the session ended. A legacy `initialize` with an unknown version gets `200` with the newest legacy version, never a 4xx. `ping` is answered on legacy requests only, GET and DELETE get `405`, `HEAD /mcp` is answered like `GET`, and `Mcp-Session-Id` is ignored. Codex opens with a `GET` and asks for resources and resource templates, and carries on after the `405` and the `-32601`s. No served revision batches requests, so one request is one call. Each request's era, version and client go into its wide event; a revision is dropped once no checked client has used it in production for 30 days, with a What's new line. Codex turning on 2026-07-28 by default is the change to watch for.

**Request trust.** Nothing depends on knowing where a client runs, because hosted and serverless clients have unknowable, moving origins.

- `Host` is the door's gate: the authority must be the configured public host, compared lowercased with a trailing dot and the default port treated as the same host. A wrong host gets `421 invalid_host` and no auth challenge. The load balancer passes `Host` through, and the door never believes a forwarded host; a request carrying two `Host` fields is refused. A dev instance serves the OAuth endpoints on its `127.0.0.1` alias too, as it does every route.
- In production a request with no `Origin` passes, and so does any well-formed one, including `null`. A malformed or duplicated `Origin` gets `403`, which is how Patchy reads the MCP spec's "invalid": with bearer-only auth, an origin carries no authority to check. No client acceptance checked sends one. A dev instance requires its own origin when one is sent.
- Authority comes only from the bearer token; the door never reads cookies.
- CORS is `Access-Control-Allow-Origin: *` without credentials on `/mcp` and the OAuth machine endpoints (metadata and token), allowing `Authorization`, `Content-Type`, `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` and exposing `WWW-Authenticate` and `Retry-After`. Preflights need no auth. The consent page and the cookie-authenticated web app stay outside CORS, and a dev instance has none.

**What a client learns first.** The instructions stay under 512 characters with the person's and company's names cut at 64: who the agent acts for and at which company; the find, open, read or change loop; that it reaches only what builders added, so it names the owner when something is missing; that every change is logged as the person; and, where the door offers it, that what Patchy itself lacks or gets wrong goes to `tell_patchy`. `server/discover` is cached `private`; `tools/list` is identical for everyone on an instance and cached `public` with a long TTL. Because clients may skip instructions, `find_patches` results repeat who the agent acts for and the tool descriptions carry the loop. Patchy MCP offers no resources, prompts, elicitation, sampling or completions, and `listChanged` is false.

**The tools.**

- `find_patches { search?, cursor?, detail? }` lists the live patches the person can open, those with agent tools first and then by name, in a stable order. An answer is `{ actingFor, total, patches, next? }`, where `actingFor` names the person and the company, with up to 50 patches, ending a page early to stay under the read cap; the opaque `cursor` walks the rest, so an admin can see all 300. Each entry has the name, description, owner, address and tool names; `detail: "tools"` adds each tool's kind and description without argument schemas. Visual clients can request `detail: "icons"` for the resolved drawing and `canEditIcon`. `search` matches when every word appears in the name, title, description or owner, ignoring case. A cursor carries its find's search and detail, so it alone continues the walk.
- `open_patch { patch }` answers one patch's name, description, owner, address and tools, as above, within 64 KiB.
- `read_patch { patch, tool, args }` runs a read tool. It is marked read-only.
- `change_patch { patch, tool, args, key }` runs a change tool under a required change key. It is marked destructive and not idempotent.
- `tell_patchy { kind, text, why? }` sends Patchy's team a `request`, when Patchy can't do something, or `feedback`, when it does but wrongly or confusingly, as the person via the connection's client. Its description says "feature request" and "feedback", because clients that load tools on demand find tools by text; that a patch's own missing tool goes to its owner instead; and what to leave out: keys, connection strings, rows, file contents, other people's personal details and pasted logs. `text` is a request's one-line title or the feedback itself; `why` is a request's reason, and feedback carrying one is refused rather than stored without it. A request answers `{ id, similar, next, url }`, with up to three similar requests as `{ id, title, status, note? }`; feedback answers `{ id, next, url }`. A self-hosted instance adds `reachedPatchysTeam` (`"confirmed"` or `"unconfirmed"`). When that field is present, the agent reports the delivery result if the person asked for the send. It can submit its own observations on that instance without interrupting the person. `next` says to tell the person about a shipped match, using its note, and that they can see or withdraw what was sent at `url`, their page at `<instance>/feedback`. Linking a request to a match happens on that page, never over MCP. Refusals carry the store's codes, `invalid_text`, `contains_secret` naming each field and kind of credential, and `rate_limited` with its wait, each saying what to rewrite; none stores anything. It reads no patch and passes no patch's admission.

`mcp` and `oauth` are reserved company handles, so the door and the authorization server's paths never meet a company's addresses. `patch` is a name, an id or the patch's address; a former name follows its rename, as the address does. An address on another instance or under another company's handle answers "not found" and never resolves to a local namesake, and every patch the person can't open gets that same refusal. Catalogue calls read manifests only and never start a patch. Calls run through the same invocation as the page's: as the person, against the version served when the call arrives, with live updates for anyone who has the patch open.

**Results and refusals.** Every result carries its data twice, as compact JSON text and as `structuredContent`, with no per-patch `outputSchema`. A catalogue answer is its own document, as above; a `read_patch` or `change_patch` success is `{ result, version }`, `version` being the one the call ran on, and a replayed change adds `replayed: true`. Every refusal has one shape: `isError: true`, text saying what happened and then what to do, and `structuredContent: { error: { code, from: "patch" | "patchy", message, details?, retryAfterSeconds? } }`. A patch's own refusal passes its code and details through unchanged ("New Business refused addLead (missing_fields): give every field."). Policy refusals are tool results over HTTP 200, never 403, because clients treat a 403 as final or as a reason to re-register. Bad arguments to the door's tools are tool results, so the model can correct itself; an unknown MCP tool name is a JSON-RPC `-32602` error.

**Publishes between calls.** A call runs on the version served when it arrives. It is refused only when the tool is gone, its kind flipped or its arguments no longer validate, and each such refusal names the tools the patch has now and says to call `open_patch`. The existence check, the kind check and argument validation read the same version the invocation runs, so a publish can't turn a read into a write, and the agent never sends a version back. A retired patch's refusal says who retired it and when, and that they can restore it ("New Business was retired by Priya Shah on 12 Oct 2026; they can restore it."); only someone who could open the patch sees it, and anyone else gets "not found".

**Change keys.** `change_patch` requires a **change key**: any string the agent picks, fresh for each change it means to make and the same when it retries one. Its scope is the agent connection and the patch, and it lives 24 hours, as a page's mutation keys do. Patchy keeps each change key with its first try's version, tool, arguments and the mutation key it was given, so every host replica answers a retry the same way and page keys are unchanged. A mutation's change key maps onto that mutation key: retrying a committed change returns the original result with `replayed: true` and writes nothing, and an `unknown_outcome` resolves on retry until a few minutes before the key's 24 hours end, after which the retry is refused `key_expired`. The same key with a different tool or arguments is refused ("that key was used for a different change; pick a new one"), as is a retry after a publish ("published since your first try; read before retrying"), Runtime's rule that a key is bound to its version. An action that writes gets no replay. If execution times out, the refusal says it may have partly happened, to read first and retry with a new key, and any later try with an action's key is refused without running, unless Patchy refused the first try before its handler started, which leaves the key unused. A try whose key's first try is still running is refused `busy` with `retryAfterSeconds: 1`.

**Result sizes.** Result caps measure the compact JSON text once, not the envelope that carries it twice. A read result over 100,000 characters is refused `too_large` ("narrow the call; the owner can add paging"). A change whose result is too large reports success with the result left out. A request body over 1 MiB plus 64 KiB (1,114,112 bytes) is HTTP 413 before parsing, the one refusal that is neither a tool result nor a 429; `args` over the runtime's argument cap after parsing is a `too_large` tool result.

### Connecting an agent

**Patchy is the authorization server.** Clerk only signs the person in on the consent page. MCP clients use OAuth's authorization code flow with PKCE, an optional `resource` that must name the door wherever it is sent (authorize, the code exchange and refresh), one scope, `patches`, and `iss` on every redirect; `redirect_uri` is optional at the token endpoint and checked when sent. A client names itself only through a Client ID Metadata Document advertised with the `none` auth method; there is no dynamic registration and Patchy keeps no registrations. Claude (Claude.ai, Claude Desktop's connectors, Claude Code) and Codex are the clients that matter, and ChatGPT is supported too. Claude.ai, Claude Code, Codex and ChatGPT connect in production, ChatGPT with write tools. Clients that still need dynamic registration, such as Cursor and Gemini CLI, can't connect. Neither can Claude Code sign-ins started by Claude Desktop's Code tab or Claude Desktop on a third-party cloud, until Anthropic moves them onto metadata documents, nor Codex with a custom callback URL or `--oauth-client-registration dcr`.

A document is accepted only when its `client_id` is exactly the https URL fetched and its required fields are valid. Patchy reads a document's list of auth methods when it has one and its single field otherwise, and accepts a client that offers `none`. The requested redirect must be one the document lists; loopback redirects match on any port, with the host and path exact, `localhost` included. Grant types Patchy doesn't offer are ignored. Fetching a stranger's URL never reaches special-use, private, link-local or cloud metadata addresses, pins DNS between check and fetch, follows no redirects, accepts only a 200, reads at most 5 KB, gives up after 5 s, and caches by the response headers within bounds, never caching an error. There is no list of trusted clients; the person is never sent anywhere before they are signed in.

**Consent.** The person answers on a consent page in their own signed-in browser every time, even for a client they've connected before, because any program on their computer can claim a client's id. The page asks "Let Claude use Acme's patches as you?" and shows who is signed in with **Use another account**, which signs out and back in to the same request; an answer from a page left open across an account switch is refused and asked again, and so is an Allow after the client's name changed. It says the agent will act as them, finding the company's patches they can open, using the agent tools their builders added and, where the instance reaches Patchy's team, sending it requests and feedback, that it can't do anything they can't or publish, that every change it makes is logged as "Jordan Lee via Claude", the client's name and its document's site, the host the answer returns to with a warning when that is the person's own computer, and that they can disconnect it on Your agents. **Deny** returns `access_denied` and records nothing. With agent access off the page says so and names the admins, or tells an admin to turn it on; a deactivated person gets the deactivated page; someone with no company goes through create-or-join and back. The answer requires the same origin; the page's GET doesn't, because a CLI opens it through the operating system. An answer counts for ten minutes after the page was shown; after that the page says the request ran out and nothing goes back to the client. A request whose query is longer than 2,048 characters is refused on the page before sign-in, because sign-in carries it. An approval nobody collects creates nothing: only the client's code exchange creates the agent connection, and a replayed code ends the connection it made, committed before `invalid_grant`.

**The desktop app's window.** An instance may name one first-party client, the desktop app (`PATCHY_DESKTOP_CLIENT_ID`), whose client document Patchy fetches like any other. While the instance's sign-in can sign a browser in, its authorization server metadata names that client as `patchy_browser_sign_in_client_id`, and the app uses the person's browser only where it sees its own id there. That client's consent page also says, every time, "Its own window on this computer will be signed in as you". Its code exchange, back to this computer and naming the door as `resource`, answers the grant with `patchy_browser_sign_in` too: a browser sign-in for the code's person, which works once, for a minute, and lands on Home. Nothing else gets one: not another client, not a refresh, never a stored token, so a connection is never worth more than the sign-in that made it. The code is spent by then, so a sign-in that can't be made answers the grant anyway, with `patchy_browser_sign_in_error` set to `unavailable`, or `rate_limited` past the host's minute of them, and the app says its window wasn't signed in. The window holds an ordinary browser session: signing it out ends it and Disconnect ends the connection, each leaving the other.

**One consent, one connection.** Each consent makes a new agent connection and replaces none, since nothing in OAuth tells two installs of a client apart. A connection keeps its client's id (the document URL) and the name shown at consent, which is also its "via" name in the log, cut to 64 characters with control characters removed, or the document's host when nothing is left. A connection left behind by a reconnect is unusable, because its client discarded the credentials; it stays on Your agents until disconnected or 30 days without a call. So does one whose person removed Patchy from the client: no client calls a revocation endpoint, and Patchy offers none. A person's connections are not capped.

**Lifetimes.** Access tokens are opaque, last an hour and are checked against the database on every call, so every ending below takes effect on the next call. A refresh token rotates on every use and its one chain is the connection. A retry within a minute of a rotation gets the same new tokens, kept encrypted for that minute and served only after a revocation check, the one secret Patchy keeps recoverable; any later reuse ends the connection, committed before the `invalid_grant` answer. A connection ends after 30 days without a call to `/mcp`, however often it refreshes, and has no absolute lifetime. Last used on Your agents is the last call. Machine tokens are unchanged, and an agent connection's tokens are never stored as machine tokens, so the CLI's API refuses them as unknown on any release. Patchy stores only hashes otherwise. The 401 and the protected resource metadata name `scope="patches"`, and the 401 adds `error="invalid_token"` when a token was sent. A person notices nothing until a connection ends; then the client's own reconnect appears. Every client acceptance checked offers one, so Connect an app gives only the first-time steps.

**Endings.** An ended connection answers HTTP 401 `invalid_token`, so the client runs its reconnect; a live connection refused by policy gets the refusal shape over HTTP 200.

| What happens                                                       | What ends                                                                                                                           | What the agent gets                                                                                                |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| The person disconnects one agent on Your agents                    | That connection                                                                                                                     | 401 and the client's reconnect                                                                                     |
| **Disconnect everything** on Your agents                           | Every machine token and agent connection, unredeemed consents, and approved device logins whose terminal hasn't collected its token | 401                                                                                                                |
| 30 days without a call, or a refresh token reused after its minute | That connection                                                                                                                     | 401                                                                                                                |
| Deactivation, which is also how someone leaves a company           | Every credential and pending approval of the person, in the deactivation's transaction                                              | 401; reconnecting reaches the deactivated page                                                                     |
| Reactivation                                                       | Nothing comes back                                                                                                                  | Connect again, with fresh consent                                                                                  |
| Agent access off                                                   | No connection; unredeemed consents are cancelled and new connections refused                                                        | Each tool call is refused `agent_access_off`, naming the admins; discovery, the tool list and refresh keep working |
| Agent access on again                                              | Nothing                                                                                                                             | The same connections work on the next call                                                                         |

Calls already admitted finish, and each company callback inside them rechecks the connection, the person and agent access, as a page's callbacks recheck the browser session. Code issuance, the code exchange and agent access changes are serialized, so an exchange never acts on an "on" read before an "off" committed; the same holds for minting against every ending above. A role change leaves the connection alone, since the agent's rights follow the person's on every call, and browser sign-out ends no connection.

**Admins** have two levers, neither aimed at one person's agent: the agent access switch and deactivation. There is no admin view of connections and the switch shows no count; machine tokens and agent connections stay their person's alone.

### Bounds

Limits are starting values in the limits registry. Every per-person and per-company operating row takes a company override and is tuned from PostHog.

**The cost promise.** An agent's call starts its company's server if needed and keeps it for a minute after the call settles, nested work and cleanup included (`execution.company.agentIdle`, 60 s). A person's tab keeps it while they use it and for thirty minutes after (ten on a small box), and agent work never touches that clock. The task is released when no document holds it, no admitted work is in flight and both clocks have run out. An agent calling less than once a minute pays about a second to start each time; one calling more often keeps the server running, like a tab someone is using. No polling interval is imposed. With nobody's tab open, a company whose agents call every five minutes costs about $10 a month in task time, every fifteen minutes about $3.40 and hourly about $0.85; calling every minute or more often keeps it running, about $36. These figures are for a full box; a small box has half its CPU. Agents take spares like anyone. A person landing on Home or All patches readies their company's server and the three tier 2 tools they open most, in the background, so the first open is quick: it holds the server for three minutes (`execution.prewarm.window`) without starting either clock, and takes a spare only while another stays ready. A server it started that nobody used in that time is released at once.

Tier 2's admission rule is: **Patchy admits new work while a viewer has the patch open or their agent is calling it.** Already-admitted work finishes after departure.

**Starting the server.** A call on a released company waits inside the request for the bind, up to 40 s, holding its in-flight slot. Past that it is refused `busy` with `retryAfterSeconds: 15`: "Acme's server is starting; try again in 15 seconds." After company task admission, preparation has its own 10 s budget for the bundle and version process. Expiry returns `busy` with `tier2.prepare.deadline` and a one-second retry delay. The handler never started, so an action's change key stays free and a mutation can retry with the same key. The query's 3 s, mutation's 5 s or action's 60 s start when the process is ready.

**Rates and concurrency.** Keyed by person, never by address or connection, because hosted clients share egress addresses and each consent is a new connection. Counters are per host replica.

| Limit                              |                 Default | Scope                                  | Spent by                                                                                             |
| ---------------------------------- | ----------------------: | -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `mcp.requests.perMinute`           | 600 a minute, burst 600 | person, across their clients           | every `/mcp` request, catalogue calls included                                                       |
| `mcp.calls.perMinute`              |            300 a minute | person per patch, across their clients | `read_patch` and `change_patch`, beside the page's own `runtime.calls.perMinute`                     |
| `mcp.inFlight`                     |                      16 | person, across their clients           | admitted work until it settles, including the bind wait; a client gone before dispatch gives it back |
| `company.admission.rate` / `burst` |               unchanged | company                                | agent calls with the pages'                                                                          |

An admin's agent walks 300 patches as fast as its client sends them, and then a loop is held to 600 a minute; bulk work, such as importing 10,000 rows, wants a tool that takes a list. The seventeenth call in flight is refused `busy` with `retryAfterSeconds: 1`. An agent spends its own action slots under `tier2.actions.viewer`, beside its person's tab, so it never takes their slots; the company's action slots stay shared. `mcp.body.bytes` is a contract limit of 1 MiB plus 64 KiB, the runtime's argument cap plus the envelope. `tell_patchy` spends the person's requests a minute and their ten sends a minute across surfaces (`feedback.sends.perMinute`), never a patch's limits or the company's admission.

**Being limited.** On `tools/call` a limit refusal is the refusal shape over HTTP 200, `rate_limited`, `busy` or `limit_exceeded` from `patchy`, with `retryAfterSeconds`; on any other method it is HTTP 429 with `Retry-After`. No admission refusal writes a log row, as for pages; a handler's own refusal or failure after its invocation starts gets its row. Every refusal is a wide event. People hear about limits from their agent; nobody gets a page for them.

**Open endpoints.** Per address only where the person's own browser calls, and counted on failures where hosted clients call, so shared egress is never refused for being busy. Operating rows, in memory per host replica, fail closed under `rate.trackedKeys`, with no company override.

| Endpoint                      | Limit                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| Consent page                  | 10 a minute per address                                                                                |
| Token endpoint                | 60 failed attempts a minute per address; 10 refresh rotations a minute per connection                  |
| `/mcp` with no or a bad token | 60 failed checks a minute per address, counted after the check fails                                   |
| Metadata documents            | none; cacheable for an hour                                                                            |
| Client document fetches       | 30 starts a minute host-wide; one in flight per URL; 256 documents cached per host for at most an hour |

**The log.** The same rule holds for everyone: a quiet query (one that succeeds without `ctx.log`) rolls up without a row whoever made it, and actions (read-only ones included), changes, failures and queries that log get rows attributed "Person via Client". A builder who wants agent reads seen logs them, and `ctx.agent` lets a handler log agent calls only. The consent page and the door's instructions promise that changes are logged, not everything.

**Events.** One unsampled wide event per MCP request, refusals and errors included: company, patch, version, person, agent connection, client name and document site, `clientInfo` where sent, protocol era and version, outer and inner tool and its kind, outcome, code and limit id, queue, guest and database milliseconds, bytes, `Origin` cut to 256 characters, how the call found the company's server and how long it waited, and `replayed`. Never arguments, results, tokens, change keys or instructions. `clientInfo` can change within one connection (Claude.ai discovers as `Anthropic/ClaudeAI` and calls tools as `claude-code`), so the client name is what tells clients apart. Binding events say whether the binding was agent-only. They are the worker pipeline's twin of the CLI's request events: which tools agents call, which descriptions draw bad arguments, unknown tools, reads that need paging, the revision mix, bind waits, retries and how long agents keep companies bound. Folding quiet agent reads into per-minute events is the lever when they weigh on the PostHog budget.

### Pages

The build composes the shell's components and follows the `ui-consistency` spec; [the picked mocks](https://post.patchyhq.com/d/6kfzuvc6i2uf) show each page and its states. New shell pieces: an agent mark (the guide's agent icon in an avatar-sized frame), the consent strip, a list of what an agent can and can't do, and the card's two-column layout.

- **Connecting an agent** is Connect an app at `/agents/connect`, a flow linked from Use patches on Your agents. Its first step chooses the app (Claude, ChatGPT, Claude Code, Codex, Cursor, Another agent), each a link such as `?app=claude`, so the page needs no script; the rest shows only that app's steps, with the address in a copy line where a step needs it, then what it can and can't do once connected. Claude: a custom connector named Patchy with `<instance>/mcp`, then yes in the browser; its web, desktop and phone apps share connectors. ChatGPT: the same, where the plan allows one. Claude Code: `claude mcp add --transport http patchy <instance>/mcp`, then `/mcp`. Codex: `codex mcp add patchy --url <instance>/mcp`, then `codex mcp login patchy`. Cursor: that it can't connect yet. Another agent: the address, and that some agents, such as Cursor and Gemini CLI, can't connect yet. With agent access off the page, and Use patches in place of its link, names the admins, and an admin also gets Turn it on, to Agent access.
- **Consent** is a door: the kicker "Agent access"; "Let Claude use Brightline Studio's patches as you?"; who meets whom, the agent's mark, name and site, an arrow, and the person's avatar, name and email; what Claude can and can't do, each line saying which, with "Every change it makes is logged as Jordan Lee via Claude"; for an answer that returns to the person's own computer, a warning naming the address and "Allow only if you just started connecting it"; Deny and Allow at equal width; "Your answer goes back to claude.ai. Disconnect it any time on Your agents."; and in its foot who is signed in, with Use another account. An account change while the page was open puts a warning above who meets whom and asks again. With agent access off the heading says so, a member is told the admins' names, an admin is told to turn it on and gets **Turn it on**, and Back to Claude tells the client no. A request that ran out says nothing was connected and to start again from the agent.
- **Agent access** is its own page, `/settings/agent-access`: one setting, Agents use patches, saying what it lets people's own agents do and that turning it off refuses every agent until it's back on and ends no connection, with the latest change under it ("Turned off by Priya Shah on 12 Oct"). For admins it is a switch, a one-button form that changes it at once, without confirmation, with no list or count of connections. The starting Off has no latest change. Members read On or Off in its place, with the admins named in the header and, when it's on, Connect your app. Agents and publishes told it's off point there.
- **Your agents** shows what's connected before any steps. Its header says whether agent access is on at the company, with Change (or Turn it on) for admins and the admins' names for members. Use patches lists each connection as an app: its client's mark and name, site, Connected and last call, and, once unused for a week, when it expires unless used. Build patches lists each computer: its name, last use and when it expires. Each row has Expires soon in its last week, and its ⋯ holds Disconnect…, a dialog at the row's own `…/disconnect` naming what stops. An app or computer that ended on its own in the last 30 days, unused or expired, stays as Access ended with Reconnect in its ⋯, unless a newer one of the same name has been set up since. Each section's Connect an app or Add a computer leads to its flow; Add a computer, at `/agents/computer`, gives the setup line and the code to confirm, and No agent yet? opens Get an agent over it, the common agents with links to each maker's page for it; the Final step opens the same words in place. Disconnect everything, in a danger card at the foot and there even with nothing listed, is a dialog at `/agents/disconnect-all` counting the apps and computers it ends, with any approval not yet collected, and asks once for the person who opened it: an answer from another account ends nothing and draws the dialog again for the account signed in now. A computer or app that isn't the viewer's, and a store that can't answer, say so inside the app. Dates are written as dates, last-used times as relative ones.
- **The card** of a live patch with an agent area gets an aside to the right of its Overview, for everyone who can open the card: **Your agent can, as you**, then each tool in `open_patch`'s order with its name in code, the first clause of its description, and Reads or Changes. Its foot names the viewer's own connected apps ("Claude is connected") with a link to Your agents, or, before they connect one, **Use with your agent** to Connect an app (`/agents/connect`). On a narrow page the aside drops below the Overview. With agent access off a line naming the admins takes the foot's place, and admins also get **Turn it on**. A patch without an agent area has no aside and no hint to add one.
- **The log** names agent work "Jordan Lee via Claude" in words, with the client name shown at consent: in the Log tab's person column and the steps that acted as the person, the card's Recent activity, a connection's recent calls, and `patchy logs`, whose `--json` entries carry `agent: { name }`, null for a page's call. There is no new column, tag or filter.

Each page was checked at phone width, 390 px, in the screenshots of the PR that built it.

### Dev instances

A dev instance advertises its token endpoint on `127.0.0.1`, because Claude Code sends credentials over plain http only to `localhost` or `127.0.0.1`. Hosted clients are checked in production only: a dev instance is never exposed, since dev personas let anyone sign in as anyone. Persona switching (`GET /dev/sign-in?as=`) is refused when the browser says the request came from another site (`Sec-Fetch-Site: cross-site` or `same-site`); the dev tools that switch persona send `none` or no header and keep working. `pnpm dev mcp-token <person> --client <name>` mints an agent connection straight into the dev database, with a long-lived access token, for launchers that take a pasted token; only the dev runner can mint one. A dev environment's card lists worker agent launchers for Claude Code (through consent) and Codex (with a minted token) beside its builder `agent`. Scenarios whose patches have agent areas turn agent access on in their seed.

### Acceptance

Passed in production on 30 Oct 2026; [#861's record](https://github.com/allisonmahmood/patchy-cloud/issues/861#issuecomment-6525086473) has each client's revision, `Origin`, timings and recovery. Builder agents added agent areas to real tier 2 patches from the skills, and a person's Claude.ai used one end to end: consent, reads, and changes logged as them via Claude. Claude Code, Codex and ChatGPT connect through real consent in production, which covers what the dev-instance check was for, since `pnpm dev mcp-token` skips consent and the document fetch. No agent call was refused by a limit or ran out of time. Over 30 days, the first process on a freshly bound server took a median 1.77 s to start and at most 2.02 s, leaving a cold query about a second of its 3 s; the slowest cold agent call used 2.8 s. Finding patches showed exactly the patches the person can open, and agents got no new grants. No production patch yet reads a shared table or an integration from its agent area, so tests alone cover those two invariants.

### What remains

A per-patch admin control over agent access, beyond the switch and the owner's choice to add an agent area, waits until an admin needs one. Limits are tuned from launch data. Replaying a finished action that writes waits until agents need it. A local MCP endpoint on the dev daemon waits until someone wants their own client on unpublished agent tools. Pushing changes to agents and unattended agent work are tier 3's; uploads and file handles across MCP may come later as their own effort. Tier 1 patches are never reached by agents, Patchy is not an MCP client of other servers, and billing for agent use is future work. Disconnect everything ends credentials, not browser sessions ([#821](https://github.com/allisonmahmood/patchy-cloud/issues/821)).

## Requests and feedback

**The store, the CLI, the dashboard and Patchy MCP's door are built.** [#1210](https://github.com/allisonmahmood/patchy-cloud/issues/1210) records the decisions. The CLI's `patchy request` and `patchy feedback` ([#1212](https://github.com/allisonmahmood/patchy-cloud/issues/1212)) call its API ([API](./API.md#feedback)), and worker agents send through `tell_patchy` ([The door](#the-door)). Every `tell_patchy` answer links the dashboard's page at `/feedback`, the only place to see or withdraw what a worker agent sent. An instance that doesn't reach Patchy's team has requests and feedback turned off and offers none of these ways in: no dashboard panel or page, no `tell_patchy`, and an API that refuses `patchy request` and `patchy feedback` in a sentence saying so. Its release says it takes neither, so its CLI offers no `patchy feedback` after a failure once it has read that.

A **request** is something Patchy can't do yet; **feedback** is something it did wrong, strangely or made hard. Agents send both through the CLI and Patchy MCP, and people through the dashboard. Every submission is stored as sent, near-duplicates included: how often something is asked, and by whom, is the signal. Each records the person, the company, the surface and the agent, which is the CLI's detected coding agent (`unknown` when it found none) or the MCP connection's client; dashboard submissions carry none.

Filing a request returns its id and up to three similar requests with their status, found by shared words: the company's own requests and **general requests**, which Patchy's team writes, with a public note such as how to use what shipped. A company sees its own requests' titles and the general requests, never another company's text; nobody outside Patchy's team sees a why or a feedback note. A requester links its request to a match that is the same need and says why; leaving it unlinked means a different need. A person sees, links and withdraws what they and their agents sent; withdrawing deletes it.

On the dashboard, **Tell Patchy** at the sidebar's foot, between What's new and the account, opens a panel in What's new's frame: Request or Feedback, one text field and Send. A request longer than a title is split, never refused: its first line, or its opening words cut with "…", becomes the title, and the whole text its why. A sent request leaves a receipt naming its title, then its similar requests, each with its status and note, and **Same need** links one in a click, with Unlink beside it after; feedback gets its receipt alone. Without the panel's script, a sent request opens at its own address, `/feedback/<id>/sent`, as a dialog over What you sent where Same need and Unlink post and come back, for its sender only. Integrations' **Ask for an integration**, and the catalogue's Ask, open the same panel beside themselves with Request picked; they are links to the composer's own address, `/feedback/new?kind=request`, which without script opens it as a dialog over What you sent with Request picked. **What you sent** at `/feedback` lists everything the person and their agents sent, newest first and paged: when, a request's title and what it is the same need as, feedback by its kind alone, who sent it through which surface ("You · Dashboard", "Claude Code · CLI", "Unknown agent" when the CLI detected none) and a request's status. Each row's menu holds Unlink and Withdraw…, which asks in a dialog over the page first. It is the way out for whatever an agent sent, and where Patchy MCP's answers point. A refusal, such as a credential in the text, is the field's error, naming the kind of credential; the text stays in the person's own field and is never sent back to them. When the panel can't tell whether a send went through, including one still on its way when the panel closed, it never sends again on its own: the text stays, and a note points to What you sent. Closing the panel gives focus back to the button that opened it, or to Menu once that is folded away.

Credentials are refused, not redacted: a field holding one of a short list of credential shapes refuses the submission, naming the field and kind, and the sender sends again without it. Each person sends ten a minute across surfaces. Events carry ids, never text.

**A self-hosted instance** reaches Patchy's team too, unless `PATCHY_FEEDBACK=off` is set or it has no receiver key (the default for local builds); then requests and feedback are turned off, as above, and start-up says which. Telemetry's switches leave them alone, since a person or their agent chooses to send each one. The instance stores each submission in its own database, then passes it on to Patchy's analytics as an event of its own, under its install id: whether it is a request or feedback, its words, the surface, the agent when it is one the CLI detects (otherwise `other`), the release and the submission's id. It never sends who sent it, their company, a patch, a host name or what a request links to. The instance waits for the answer. When it can't confirm Patchy's team has the submission, the submission stays on the instance, every surface says it is saved there and the instance couldn't confirm it reached Patchy's team, a request's own page too whenever it is opened, and nothing sends it again. Withdrawing deletes the submission on the instance and asks Patchy's team to drop it, as its dialog says before the person confirms; Patchy's analytics keeps the event it was sent, and the team's query hides it once Patchy's analytics has the withdrawal ([operations](./OPERATIONS.md#requests-and-feedback)). An instance has no general requests, so a request matches only its company's own and every status is `open`.

The store is a `feedback` schema in the platform database. Patchy AI reads it as a company on Patchy, through the Postgres integration and a role that reads only that schema ([operations](./OPERATIONS.md#the-feedback-read-role)); connecting it is [#1216](https://github.com/allisonmahmood/patchy-cloud/issues/1216). Until connections write, Patchy's team writes general requests with an operator credential. Feedback meant for a patch's owner, telling requesters when their request ships, triage and clustering are not in this build.

## Analytics

Patchy reports its business moments, such as a publish, a join or a share, to its own PostHog by ids and states, never names, email addresses, URLs or page content. The catalogue in `packages/analytics/src/Analytics.ts` says when each fires and what it carries; [operations](./OPERATIONS.md#business-events) lists them. Serving a page is not a business moment, with one exception.

**Activation** is a patch someone else at the company opens within 7 days of the person joining. The welcome page doesn't count. The moment it is counted in is `patch.first_opened`: when a member opens a colleague's company patch at its address and that open is the first Patches records for them, the server reports it once the open commits. Opening it again, the owner's own open and an older version report nothing, and concurrent first opens report once. It carries the patch, its tier, its owner at that moment (`ownerUserId`) and whether it is the owner's welcome page (`welcomePage`, by `@patchy/core`'s `isWelcomePage`); its principal is the member who opened it. It is never shown to the owner, as a list of names or otherwise, and it never fails the page.

In PostHog, activation is one query. Take the people whose `user.joined` falls in the week; its principal is the new user. Each one is activated when a `patch.first_opened` whose `ownerUserId` is that user, with `welcomePage` false, arrives within 7 days of their `user.joined`. Activation is the activated share of the week's joiners.

**The known gap.** A public patch's public page is served without a session, so a colleague who reads it signed out records no open, and that read never counts towards activation. That false negative is accepted rather than attributing session-free public pages. Opens recorded before `patch.first_opened` existed report nothing either, so people who joined before it shipped can read as not activated.

**A self-hosted instance** reports none of this to Patchy, unless it is one of Patchy's own test instances under `PATCHY_TELEMETRY=full`, which sends everything Patchy Cloud's own reporting sends, wide events and business events, with the ids of people, the company, patches, machine tokens and more. The official image sends Patchy a heartbeat once a UTC day by default. It includes its release, exact counts of people, patches by tier, agent connections and integrations by kind and, as orders of magnitude, handler calls, under a random install id and with no name, email, host name or id of a person, patch or company. Exact counts mean a rare mix of integrations or an unusual size could match a company someone at Patchy knows. PostHog's servers see the address each heartbeat comes from, as any server does; the event asks that it not be kept, and the receiving project must be configured to discard it. A heartbeat sent twice is the same event, so it counts once. `PATCHY_TELEMETRY=off` or `DO_NOT_TRACK=1` turns it off, start-up says which, and an instance without Patchy's analytics key sends nothing ([operations](./OPERATIONS.md#the-heartbeat)). What its people and agents send to Patchy's team goes the same way, as events of their own with a switch of their own ([Requests and feedback](#requests-and-feedback)).
