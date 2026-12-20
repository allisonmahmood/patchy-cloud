---
name: patchy
description: Publish an HTML page on Patchy Cloud, start a patch repo for a tool (frontend only, or with server code and tools for agents), find company tools or data sources, manage a patch's lifecycle or description, read a Patchy link, change the company look, run onboarding, or tell Patchy's team what it lacks or got wrong.
---

# Patchy

Use this global skill to publish a page, start a tool's patch repo, discover
company tools and data sources, manage a patch, read one, change the company look,
tell Patchy's team what it lacks or got wrong, or sign the machine in.
Inside a patch repo, its project skills govern building.

## Onboarding

Read `references/onboarding.md` and follow it when the user asks to be walked through
Patchy Cloud's onboarding, asks to redo their Patchy setup, or asks in any words to get
this machine ready to use Patchy, such as the portal's setup line
(`Set up Patchy using <instance>/llms.txt`).
That reference owns the whole flow —
the company look, the welcome patch, the first suggestion, the probe's key names, and
the words to say to the user, which are the source of truth for user-facing copy
anywhere in this skill.

## Finding tools and data sources

For an existing tool or reusable data source, settle the instance and identity
as described under Publishing, then use the discovery chain:

1. Run `patchy list --json` and choose candidate patches by their descriptions.
   `list patches` is identical, including the connections group. No match means
   "none you can use"; run `patchy list --state retired --json` before concluding
   a tool does not exist.
2. Run `patchy list <patch> --json` for each candidate's tables, stores and reads.
   Use its name or canonical id; a pasted URL resolves by its final path segment.
   Null `inventory` means unavailable, not no tables.
3. Run `patchy list <patch> <table-or-store> --json` to inspect metadata,
   sharing and schema revision without reading rows or bytes. Choose resources
   marked `declarable: true`. In a consuming repo, use
   `pnpm patchy add shared-table <patchId>/<table>` or
   `pnpm patchy add shared-store <patchId>/<store> --as <alias>`,
   carrying the canonical id returned by discovery, not the name or address.

`list` runs anywhere under the saved login and never reads `patchy.json`.
Inside a repo use the pinned `pnpm patchy`; its discovery target still comes
from the normal instance selection, not the repo binding.
`--state live|retired|all` defaults to `live` and applies at all three patch
levels. Keep `--state retired` when drilling into a retired candidate. A deleted
patch needs its id and `--state all` at both detail levels; it never resolves by
name. An API `wrong_state` refusal is exit 2 and names the needed state flag,
such as `retired; pass --state retired` or `deleted; pass --state all`.
Its JSON failure includes the actual patch `state` beside `code`.
`--mine` is top level only. `--all` is only for `list connections`; neither patch
flag applies to connections. Wrong-level flags are local errors, exit 1.

For a company connection, run `patchy list connections`, then
`patchy list connections <integration>/<handle>`, such as `postgres/warehouse` or
`posthog/product`, `pidgeon/support`, `attio/crm`, `imap/invoices`, `github/platform` or `notion/tasks`, to inspect its snapshot and `takenAt`.
`list connections --all` also shows offered integrations. A null snapshot means
unavailable, not an empty source. Select a connected handle and add it from
the consuming repo with `pnpm patchy add <integration>/<handle> --as <alias>`.
`add postgres`, `add posthog`, `add pidgeon`, `add attio`, `add imap`, `add github` or `add notion` selects that integration's sole connected
connection; with several, it lists choices from `list connections` and stops.

All levels accept `--json`. Top-level success is `{ patches, connections }`
merged from two routes; the other levels print the wire body with no `ok`
wrapper. Branch on `declarable`, `reason`, `paused` (an IMAP connection whose password its server refused, which fails every call until an admin fixes it) and `suspended` (a GitHub connection whose account suspended the App, which fails every call until it's unsuspended on GitHub), never parse the human `hint`.
Unshared tables and stores name their owner; off sources need restoration
before use. Disconnected connections, which the pages call paused, point to the
admin's browser at `/settings/integrations`. Listing grants no access and reads no rows
or file contents.

## Where patch files live

A page's file and a tool's repo are how they get updated. Republishing a file updates
the patch it created. A tool's repo is where its changes are made; each publish also
keeps a copy with the version, which [pull](#working-on-a-tool-without-its-repo) gets
back. Keep both somewhere lasting:

- The person's choice wins: a folder they name, the patch repo they are working in,
  or the file a page was published from.
- Otherwise, new work goes in a `Patchy` folder in their home directory: a page as
  `~/Patchy/<file>.html`, a tool with `patchy init ~/Patchy/<folder>`. In PowerShell
  the folder is `"$HOME\Patchy"`. Create it when missing; `init` refuses a missing
  parent directory.
- Never a session scratch or temporary folder. Look captures and other throwaway work
  are exempt.
- A new page takes a file name not already in its folder, and its first publish adds
  `--new`, since a cache entry can outlive a deleted file. Republishing it updates
  its patch.
- Tell the person where it lives when you create it.

## Building a tool

When the user wants a tool with its own rows, files or company connections,
start a patch repo: a single-file page can run script, but it has no data of its own.

A repo's **tier** is where its code runs, set by `tier` in `patchy.config.ts`:

- **Tier 1 is frontend code only.** All of it runs in the viewer's browser, as
  the viewer. It reaches the patch's own tables and files, who the viewer is and
  the page's routes, and nothing else: no server code, no company connections,
  no outbound network. Live sync between viewers and sequential steps work
  here. Its rules are advisory, because a viewer can make the same writes from
  devtools. It can be shared public, where it reaches no data.
- **Tier 2 adds server code.** Handlers in `server/` run on Patchy while someone
  has the patch open or their agent is calling it, and the page calls them
  instead of its tables. Handlers enforce rules. A mutation reads and writes
  the patch's tables in one transaction, as a write across tables, or a value
  such as a total that several people change at once, needs. Handlers also
  reach outside the patch: other patches' tables and stores (every table and
  file store of a live same-company patch the viewer can open can be read by
  the company's other tier 2 patches unless its patch opted it out with
  `shared: false`) and the member directory, all read-only,
  and company connections (Postgres, PostHog, Attio, an IMAP mailbox and GitHub
  repositories' CI runs, job logs and pull requests, each read-only, and
  Notion, which reads shared rows and pages and, when its connection allows, writes database rows, and
  Pidgeon, which reads one inbox's email and, when its connection allows, sends
  it). An action can also call a model through a company model role, when
  `patchy list connections` lists one. Tools in `agent/` are what people's own
  agents call, as them, through Patchy MCP; tier 1 has no agent tools. It cannot
  be shared public.

Neither tier starts work with nobody there: schedules, webhooks and inbound
routes are not built, and handlers reach outside systems only through company
connections. A tool that needs more is a [request](#requests-and-feedback).

Tier 1 is the smaller thing to build. Start at tier 2 when the tool needs
anything only tier 2 has — including depending on another patch; a repo moves
between tiers later, as below.

Use the instance-installed CLI described under Publishing, settle the instance
and identity, and complete the login handoff below if needed. Then run:

```bash
patchy init ~/Patchy/team-tool --tier 1 --purpose "The user's purpose for this tool" --json
```

For tier 2, use the same command with `--tier 2`. It adds starter handlers in
`server/`, config-bound `patchy/_generated/server.ts`, the release's exact
`workerd` pin with install scripts disabled, and `patchy-server` alongside
`patchy-preact` and `patchy-loop`.

Use the user's actual purpose and the folder
[Where patch files live](#where-patch-files-live) picks. Initialization authenticates
first; without a key it exits 1 with `Run: patchy login`, not a half-created repo.
It installs the pinned package and generates client, context, fixture stubs and
project skills; tiers 1 and 2 start with an empty HTML root and Preact components
in `src/main.tsx` and `src/App.tsx`. It refuses a second initialization there.
Do not reinstall.
The purpose also initializes `description` in `patchy.json`, at most 500 Unicode
code points after whitespace normalization. Front-load what the tool does.
The purpose in `AGENTS.md` is independent; edit `patchy.json` for the published
description and `patchy.config.ts` for table/store descriptions.

Inside that repo read `AGENTS.md`, `.agents/skills/patchy-loop/SKILL.md` and
`patchy/_generated/index.json`, then use `pnpm patchy`, the pinned copy.
The project skills teach Preact, tables, files and declarations in Patchy's own terms.
Use the discovery chain above before adding a dependency.
`pnpm patchy add postgres/<handle> --as <alias>`,
`pnpm patchy add posthog/<handle> --as <alias>`,
`pnpm patchy add pidgeon/<handle> --as <alias>`,
`pnpm patchy add attio/<handle> --as <alias>`,
`pnpm patchy add imap/<handle> --as <alias>`,
`pnpm patchy add github/<handle> --as <alias>`,
`pnpm patchy add notion/<handle> --as <alias>`,
`pnpm patchy add shared-table <patchId>/<table> --as <alias>` or
`pnpm patchy add shared-store <patchId>/<store> --as <alias>` adds a declaration
and generates its client, context, fixture stub and skill. Shared stores publish
read access to every file in the store. `pnpm patchy remove <alias>`
reverses it while leaving its fixture. `pnpm patchy refresh` updates the managed
pins, generated server module list, other generated files and present skills
transactionally, removing stale generated context while preserving application source.
Then, on this machine's own instance (no `PATCHY_STATE_DIR`, no worktree
`.local/dev/env`, and the instance saved in `~/.patchy` is the repo's), it brings
this machine's global CLI and skill to the instance's release: an install under
`~/.patchy/cli` older than that release is updated by the instance's installer,
and the result's `globalCli: { from, to, skill }` names the version installed
and the updated copy of this skill. If the update stops, including when the
instance moved to another release meanwhile, the refresh still succeeds with a
warning holding the reason and the install line. A global skill
from an install made before the installer kept the CLI under `~/.patchy` gets a
warning with the install line; once it has run, refreshes keep both current. A
refresh started by a pinned CLI from before this check moves the repo without
it; the next refresh checks.
To move between tiers 1 and 2, edit `tier` in `patchy.config.ts`, then refresh.
Follow the loop skill's "Moving tiers" steps to migrate calls and add or remove
`server/`. Refresh adds or removes the `workerd` pin, generated `server.ts` and
`patchy-server` skill with the tier. The `patchy-members` skill follows its
declaration; other installed skills stay sticky.
Refresh's `addedCapabilities` JSON list names new SDK capabilities, where they run and
their limits. Read the generated loop skill's catalogue before choosing imports.
Never manually edit `patchy/_generated/` or managed project skills.

For people assignments or directory display, run `pnpm patchy add members`.
It adds `patchy-members` and the typed directory client without importing the
company's users into the repo. Read that project skill before adding `t.member()`
columns or directory queries. `pnpm patchy remove members` refuses while a
configured member column remains.

Publish from the repo root with `pnpm patchy publish [--share company|public]`.
Tier 2 is company-only; a public patch needs `--share company` when publishing
tier 2. Serving a tier 1 version makes public sharing possible again.
Publish checks the release, declaration stamps, server module list, types,
imports and tier, then builds the HTML and, on tier 2, the server artifact.
It records the patch id and description sync stamp in `patchy.json`,
preserving its authoritative instance. On `instance_mismatch`, correct the effective URL
override to match the stored instance; the refusal names both URLs before any
HTTP request. Keep the instance binding and patch id intact.
On local `import_refused`, use the SDK entrypoints in the generated loop skill
or write or copy the dependency into the patch as your company's own code.
On `stale_generated`, run `pnpm patchy refresh`; on `invalid_manifest`, fix the
config and its imports, or the named `patchy.json.description` field. On a build failure, fix the repo rather than publishing
`dist/index.html` as a single file.
`too_large` means reduce the largest contributors reported: the local HTML cap
is 10 MiB. `tier_mismatch` means the code does not fit the tier: `server/` needs
tier 2, and a config still at tier 0 needs `tier: 1` and `pnpm patchy refresh`.
Bundle inspection requires embedded resources and inline scripts/styles;
CSS `@import` is unsupported. It is a resource-completeness check; the runtime
sandbox governs what a page may do. Fragment, relative and external anchors are
navigation, not missing resources.

Before publishing, run `pnpm patchy dev --json` and exercise the local shell at
`url`. Tiers 1 and 2 also return `colleagueUrl`, a separate origin for a fixed
non-admin viewer, and `guestUrl`, another for the patch's guest from another
company, all sharing the same local data. Tier 2 handlers and subscriptions
use the supervised production engine and callback gateway over local PGlite and
fixtures. `server/` edits atomically rebind without reload; calls and nested calls
in flight finish on the old binding, while subscriptions rerun on the new one.
Removed handlers or incompatible arguments end affected subscriptions permanently.
New modules are discovered live with a reminder to refresh types; failed builds
leave the last good binding serving. `src/` edits still reload the shell.

`patchy dev` runs the same handler engine and callback path as production.
It does not reproduce production scheduling, operating capacity or containment. A handler
that spins forever times out, and a health check restarts the dev engine, which
can interrupt other calls in flight. Contract limits still apply; production
operating capacity does not. PGlite is not evidence for hosted `busy` or
`write_conflict` behavior. Production hosting requires the fleet executor.

`dev status`, `stop`, `logs` and `reset` accept `--json`. Reset stops and wipes
disposable local state, not published resources. Start again to fetch the published
inventory. Config and fixture changes need stop/start. New starts check the release,
authenticate as the machine user and regenerate declarations; existing sessions
survive release changes. `--foreground` stays attached with logs.
`dev.log` records viewer, handler, outcome, milliseconds, `ctx.log` and each
thrown error's message and stack. Starting with `--json` records full wide events and invocation
JSON; `dev logs --json` returns `{ ok, log, text }`. No local runtime log rows
are written. PostHog, Pidgeon, Attio, IMAP, GitHub and Notion have no fixture: dev reads the real
project, inbox, workspace, mailbox or repositories through the instance as the key's person, and the
instance logs each read as a Dev call. Pidgeon's sends, replies and triage and Notion's writes are simulated
in dev and never sent; `dev.log` names each one.
Use invented local fixture inserts. On tier 1, every row of the patch's own
tables is available to whoever can open it; it has no outbound access or client
storage.
Tier 2 puts access rules in handlers. The project skills carry the complete
runtime limits and development boundaries.

Repo recovery lives under `.patchy/publish/`. Keep it after interruptions or a
failed `patchy.json` write and rerun `pnpm patchy publish` as the same owning user.
Recovery precedes release checks and rebuilding, returning the original result.
Untargeted sharing and lifecycle commands use the repo id.
Keep the patch id on `not_owner`, `patch_retired` or `patch_deleted`. Ask for reassignment or restoration rather than creating another patch. Only a gone patch's 404 calls for intentionally removing `patch` before a new create.

## Working on a tool without its repo

When a tool's repo isn't on this machine, because a colleague built it or a laptop is
gone, pull it into a lasting folder:

```sh
patchy pull <name|id|address> ~/Patchy/<folder> --json
```

It copies the repo the served version was published from, or `--version <n>`'s, and
sets it up on today's release like `refresh`, so `pnpm patchy dev` runs there.
Without a folder it uses `./<name>`; the folder must be new or empty. Anyone in the
company who can open the tool can pull it; only its owner publishes. The result's
`mine: false` and its text name the owner; `not_owner` on publish means ask them or
an admin to reassign it. `patchy list <name>` says whether a pull will work.

- `no_repo`, exit 2, means that version was published without its repo, before Patchy
  kept them. Its `owner` can publish again from their repo to keep one.
- A retired or deleted tool needs `--state retired` or `--state all`. Its files arrive
  without setup; run `patchy refresh` there once it's restored. A failed install or
  generation also keeps the files, and the warning says what to fix.
- A page published from one HTML file arrives as that file, with the publish line to
  update it.
- The pulled `patchy.json` records the version it came from. Publishing from a copy
  older than the patch's newest version refuses with `behind`, naming who published
  the newer one; pull again into a new folder, or publish with `--allow-behind` once
  the person agrees to replace that work.

Everything a repo publish keeps, everyone in the company who can open the tool can
read, so secrets never belong in the repo. `.env` files never go with it, and neither
does anything `.gitignore` excludes.

## Managing a patch

Use the pinned `pnpm patchy` in a repo; its id is the default target. Outside a
repo, use the HTML file it was published from or `--patch <id>`, never both.
These commands never create a patch and require its owner's publishing key.

- `retire [file] [--patch <id>]` takes a live patch off indefinitely, keeping its data and versions.
- `delete [file] [--patch <id>] --yes` takes a live or retired patch off for 30 days. Ask the user first. Without `--yes`, only a human terminal can confirm; an agent gets local exit 1.
- `restore [file] [--patch <id>]` brings a retired patch back at any time, or a deleted patch before its `purgeAt`, at the same address. A deleted file's cache entry is forgotten, so restore it by id.
- `rollback <n> [file] [--patch <id>]` serves retained version n of a live patch. Data, sharing, description and name stay unchanged.
- `describe "<text>"`, `describe <file> "<text>"` or `describe "<text>" --patch <id>` edits a live or retired patch's description. Use `describe [file] --clear [--patch <id>]` to empty it. Without a file or `--patch`, describe uses the repo id and rewrites `patchy.json`; explicit targets do not change the local repo.
- `logs [--patch <id>] [--failed]` prints a page of a tier 2 patch's log, newest first: each call's version, handler, outcome, `ctx.log` lines, thrown error and steps. Read it when someone says a published patch is broken; an admin's key reads it too. Page with `--before <next>` and filter with grep or jq.

Every verb accepts `--json`. Branch on `kind`/exit first, then `code`; refusal documents preserve
`owner`, `state`, `dependants`, `sources` or `purgeAt` when applicable.
`has_dependants` lists the live tools that retire, delete or an unshare would
break. `sources_off` lists sources that a restored tool would fail to read.
Ask the person you are working for before retrying with `--force`.
`--yes` confirms deletion, not breakage; `--force` accepts breakage, not deletion.
Publish also accepts `--force` for an unshare.

`wrong_state` means the act does not apply to the current state. `not_owner`
names the owner; ask them or an admin to reassign it. `patch_retired` and
`patch_deleted` on publish mean restore it or ask an admin. Past `purgeAt`,
restoration is refused. Keep the repo id on all these refusals; they never call
for a fork.

## Choosing a patch icon

For a new patch, pick a familiar object that tells people what it does. Prefer
a built-in glyph and a light tint from the company look. For a report, use
`patchy publish report.html --icon chart` or
`--icon '{"glyph":"chart","tint":"mint"}'`. Other useful glyphs include
`book`, `calendar`, `check`, `people`, `receipt` and `target`. Patchy draws the
tile and supplies the favicon.

In a repo, set `"icon": { "glyph": "chart", "tint": "mint" }` in `patchy.json`.
The generated `patchy-look` skill lists every glyph and explains how to draw
an original silhouette with SVG path data. The same object works as JSON
with file mode's `--icon`. If unsure, omit the icon. Patchy chooses one for a
new patch and keeps the published choice on updates. Use `null` to restore
automatic selection. An icon chosen in Settings wins until the person resets it.

## Keeping descriptions current

Repo publish requires a nonempty `patchy.json.description`. File publishing uses
`publish page.html --description "What this page does"`; omitted, the cloud value
stands. That flag is refused in repo mode.

`refresh`, a new `dev` start and fresh `publish` pull cloud description edits into
`patchy.json` when their timestamp is newer than `descriptionSyncedAt`. Relay
the "changed in the portal" notice and check the text; it quotes replaced local
text when different. Publish sends the pulled text and records its returned
stamp. A local edit does not advance the stamp.

These commands also remind you when a table/store definition changed since its
last generation but its description did not. Check what one row or object means,
its keys and units, and update the config description if needed. Notices do not
block commands; under `--json`, read `warnings` on success or failure. Publish
recovery retains the saved attempt's notices.

## Requests and feedback

`patchy request` and `patchy feedback` reach Patchy's team, the people who build
Patchy: not the company, a patch's owner or your harness's own feedback tool. A
patch's own bug, or an agent tool it lacks, goes to that patch's owner. A
self-hosted Patchy can have them turned off, and then says so.

- **Request** when Patchy can't do what the person needs, such as an integration,
  a command or an SDK capability, even after a workaround. Name the capability,
  not a guessed command, and put the need and its constraints in `--why`:
  `patchy request "Gmail integration" --why "Sales tracks replies in the pipeline patch; reading is enough" --json`.
  It stores the request and exits 0 with up to three `similar` requests. Run a
  match's `link` command, with `--why`, only when it is the same need. A shipped
  match's `note` says how to use it now; `next` says what is left.
- **Feedback** when Patchy did something wrong, surprising or harder than it
  should be. Say what you ran, what you expected and what happened:
  `patchy feedback "Ran patchy publish --json; expected a URL; got exit 3, then the same publish worked" --json`.

Send once per problem, when you finish or give up. On Patchy Cloud, tell the
person the id. When a self-hosted instance returns `reachedPatchysTeam`, tell
the person the id and delivery result if they asked you to send it. You can
send your own observations there without interrupting them.
Patchy attaches the person, company, agent and CLI version; the rest is your own
words about the problem. Leave out keys, connection strings, rows, file contents,
other people's personal details and pasted logs. `contains_secret` names the
field to rewrite. Text or `--why` of `-` reads stdin. After exit 3 the send may
have been stored: check `patchy request list` or `patchy feedback list` before
sending again. `withdraw <id>` deletes one. From a self-hosted Patchy,
`reachedPatchysTeam: "confirmed"` means Patchy's analytics answered that it
stored the event. `"unconfirmed"` means a send is saved on that Patchy but not
confirmed to have reached Patchy's team, or a withdrawn one is deleted there but
Patchy's team isn't confirmed to have been asked to drop it.

## Good fits

- implementation plans
- architecture notes
- design briefs
- stakeholder-facing drafts
- polished reports
- quick visual previews of agent-generated work

For the single-file flow, keep secrets, private URLs, local filesystem paths and
production documentation of record off the published page; a tool that keeps data
is a patch repo. Publish only material the intended audience may read: the
user's explicitly chosen audience; Public only by explicit choice.

## Publishing

The `patchy` CLI publishes one self-contained HTML document as a page and returns its
view URL.
A first publish is Company-wide unless the person specifies another audience.
Pass `--share company|public`, or `--share teams` with a `--team <name>` for each
team. `patchy audiences --json` lists the company's teams; never invent one, and
never create teams while publishing. On instances with multiple companies, guests receive access to individual
patches with `patchy share --add`. Later publishes keep the audience; `--share` sends
the whole new one, so `share company` opens a team patch to the company.
Report the returned `audience` after every publish and share.

The audience must include the owner. Named guest grants stay through audience
changes; guests need active outside-company Patchy accounts. If `owner_access_lost`
is returned, ask an admin to restore the owner's team access or reassign this patch
instead of creating a replacement. A warning that the audience reaches people the
patch's sources or connections don't means those people will see errors or reach
team data through it; tell the person.

Requires Node.js 22.22.0 or newer, with npm, and the `patchy` CLI on `PATH`.
If the CLI is missing or its release differs from the intended instance,
install from that instance, not a registry: its `/llms.txt` has the install
line. The intended instance is the one the user named, otherwise the `apiUrl`
in the state directory's `config.json` (`$PATCHY_STATE_DIR`, default
`~/.patchy`); ask where to publish only when neither exists. On macOS and Linux:

```bash
work=$(mktemp -d) && curl -fsS 'https://<instance>/install.mjs' -o "$work/install.mjs" && node "$work/install.mjs"
```

The installer verifies the release's SHA-512 integrity before installing it
under `~/.patchy/cli`, outside every Node's npm prefix, so switching Node keeps
it. It puts the command at `~/.local/bin/patchy`, copies this skill to
`~/.patchy/skills/patchy` and links it as `~/.agents/skills/patchy` and
`~/.claude/skills/patchy` through `patchy setup`, and prints the executable and
skill paths. When it fails, its message names the fix: relay it. When the fix is
putting `~/.local/bin` on `PATH`, the install itself worked: call the printed
executable by its path in place of `patchy` until the person's shells find it.
Rerunning it upgrades, and moves an install an earlier installer left in the
current Node's npm prefix. A refresh in a patch repo on this machine's instance
reruns it when the install is older than the instance's release. A real
directory already at a skill path is `skill_conflict`: ask the person before
moving it, then run `patchy setup` again. In Windows PowerShell, use the PowerShell line from `/llms.txt` and call
every `patchy` command as `patchy.cmd`.
Contributors in a source checkout may instead run `pnpm --filter patchy build`
and symlink `packages/patchy/dist/bin.js` as `patchy` into a directory on `PATH`.
Agents read a copy of this skill, so rerun `patchy setup` after each rebuild.

Settle the instance and available key before login or publish:

```bash
patchy status --json
```

Use the reported instance if it matches the user's intended destination. If
`instanceSource` is `default`, no choice is saved: use the address the user gave
or ask where to publish; the localhost fallback needs a running server.
Carry a chosen `--api-url <url>` on subsequent commands. `hasToken` means a key
is available, not that it acts as the person: run `patchy whoami --json` when a
key is present and check the user and company against the intended publisher.
A dev seed such as **Dev Machine** is a development identity, not proof of the
person's company membership. For publishing as the person, finish `patchy login`
even when the seed works, unless `whoami` already identifies the intended user
and company. Use the seed directly only for an intentional seed-owned dev check.
With no key or a different publishing identity, run `patchy login --json` for
the chosen instance and follow the handoff. Resolve an overriding
`PATCHY_API_TOKEN` first; saving a login cannot override it.

### Login handoff

If login says the instance needs setup, ask the operator to open the private link
from `docker compose logs patchy` themselves. Retry after they finish setup.

Run the login command `/llms.txt` printed as it stands, `--setup` included when it
has one: that lets the person's Final step panel follow along.

1. On `status: "awaiting_confirmation"`, relay **both** `verificationUrl` and
   `userCode`, using the handoff wording in
   [onboarding step 2](references/onboarding.md#2-log-in),
   including its first-sign-in and wrong-account guidance. Read that wording
   when login is needed without starting onboarding.
   **Never open a browser for a login handoff.**
2. After relaying the handoff, run the returned `next` command **with `--json`
   appended** (`patchy login --complete <userCode> --json`, retaining any returned
   `--api-url`). `next` does not include `--json` itself. Completion waits up to
   a minute; `pending` is exit 0, not failure. Relay that it is still waiting and
   reuse the same completion command when the person is ready. A rerun of
   `login --json` polls the live code once and reports its status,
   not another handoff; keep the original URL/code. An explicit foreign code is
   a local refusal. An unanswered request at the wait deadline is exit 3, not
   `pending`: the outcome is unknown, so reuse the same completion command.
   Denied, expired or unknown is exit 2: relay the refusal and start again only
   when the person wants to.
3. Continue only on `logged_in`, which names the instance, company, user and machine
   and confirms the publishing key was saved. Run `patchy whoami --json` for the
   same instance before publishing, including when a key was already available.
   Name the user, company and machine it reports. A successful login does not
   override `PATCHY_API_TOKEN`; completion reports that override in `warnings`.
   Relay any warning and resolve an unintended identity before publishing.
   Then resume the requested operation with the file and flags it chose: `init` for
   a tool, or validate and publish a page, adding `--new` on its first publish:

```bash
patchy validate ~/Patchy/plan.html && patchy publish ~/Patchy/plan.html --new --json
```

Skip login only when `whoami` already identifies the intended publisher, then
validate and publish. A person running `patchy login` at a real terminal with no
agent variables and no `--json` gets the handoff but waits in one command;
an agent always uses the two-step flow.
`--api-url <url>` on login saves the instance choice and stays in `next`.
Keep that flag on subsequent publishing commands when overriding a worktree
or environment-selected instance; both outrank saved config.

Call the credential the user's **publishing key**: it is this machine's user-owned
machine token, not the browser's sign-in. Say **sign in** for the person in their
browser and **log this machine in** for publishing. Signing in uses Google or
an emailed code. The poll mints the key after browser confirmation;
it works for 90 days or 30 idle days, whichever comes first, and the person can
disconnect this computer on **Your agents** at `/agents`. Re-login replaces the saved login key only
when it belongs to the same user, without changing ownership of their pages.

To log this machine out, run `patchy logout`. It forgets the stored publishing key
and pending login first, then tries to revoke only that deleted key. A failed
courtesy revocation is exit 0 with a warning, not a failed logout. Relay warnings:
a worktree still publishes with its seeded key, and an environment key is not the
CLI's to remove. `logout --json` returns `{ ok, instanceUrl, revoked, warnings }`;
browser sign-out is a separate control, **Sign out** in the account menu.

### Publishing behavior

- For `list`, file mode and `init`, instance selection follows `--api-url`, the
  `.local/dev/env` a `pnpm dev` wrote in this checkout, `PATCHY_API_URL`, then
  saved config. With none set, the CLI tries `http://localhost:3000`, requiring
  a running local server. Repo commands instead bind to `patchy.json`'s
  instance: select the effective override in flag > dev env > environment
  order, then require it to match the stored URL after normalization.
  `instance_mismatch` refuses before HTTP; ignored lower-precedence settings
  do not conflict. Without an override the repo has source `project`;
  matching overrides retain their source and credential behavior.
  Settle the instance before publishing — `status --json` reports its own
  resolved target and source, and text-mode `publish` prints the publish target.
- Discovery, publish, lifecycle, description, sharing and whoami require a publishing key. With no key, they exit
  `1` (`local`), `Run: patchy login`; follow the login handoff above, then retry the
  original command. A local-state error needs the named repair first; `status`
  can report no key when a credential file is unreadable or malformed.
  No command starts a login on the caller's behalf.
- Protected commands and `status` use the same credential chain:
  `PATCHY_API_TOKEN`, then the key stored for this instance (`login` or `auth-set`),
  then the dev env's seeded key.
  A login outranks the seed; an environment key overrides both.
  The seed is available only with `instanceSource: "dev-env"`; explicitly passing
  `--api-url` does not carry it along, even when the URL is the same.
- A rejected key is a hard error. Log in again as the same user to keep editing
  that user's pages; if an environment key overrides it, resolve that override.
- A new publish checks the executing CLI against `GET /api/release`, then validates the file;
  `patchy init` and `patchy look publish` check it too.
  A `release_mismatch` names both releases and the instance's install line:
  rerun it to upgrade the CLI, then retry. Inside a patch repo, use `pnpm patchy refresh`.
  File mode synthesises a tier 1 manifest with no resources. Repo mode admits
  tiers 1 and 2 with tables and stores; only tier 2 declares shared tables,
  shared stores, members and Postgres, PostHog, Pidgeon, Attio, IMAP, GitHub and Notion connections.
  Tier 2 publishes both HTML and server artifacts. Hosted execution uses the
  fleet in production and the local executor in dev and tests. Tier 2 is company-only.
  If the instance returns `has_primitives`, publish from the patch's repo, not a
  file: omitted definitions still count as inventory.
- An interrupted file publish keeps the complete attempt under the state dir;
  repo publish keeps it under `.patchy/publish/`. Rerun `publish`
  with the same instance, state and owning user: it authenticates that user before
  resending the saved content, then applies the original result without another version.
  After moving a repo with its `.patchy/`, recover from its new root. Creates and
  updates record the returned patch id and description sync stamp, preserving the
  stored instance spelling. A conflicting patch id or late instance edit retains the attempt:
  restore an unintended target edit before retrying, rather than rebinding
  the repo to apply a result.
  A replacement token for the same user works; another account is refused locally.
  Authentication, rate-limit and quota failures retain the attempt. Preserve the state
  directory until recovery succeeds, including after a killed process. Atomic
  selection of the nonempty `attempt/` directory chooses one complete request;
  concurrent publishes resend it after checking its original owner.
  Success or a definitive payload refusal unlinks only that publish key's file,
  so a stale response leaves a newer attempt intact. For the complete conditions
  that clear rather than retain an attempt, read
  [definitive publish refusals](https://github.com/allisonmahmood/patchy-cloud/blob/main/docs/adr/ADR-0004-cli-contract-for-agents.md#definitive-publish-refusals):
  decoded 413s, selected 422s or 422s carrying `errors`, selected 409s and the
  matching unavailable-update 404. A decoded 413 needs a smaller fresh payload.
  `patch_not_openable` is definitive (exit 2): correct the shared-table/store declaration
  or restore source access before publishing a fresh attempt.
  `connection_not_connected` and `stale_generated` are also definitive (exit 2).
  An admin resumes it at `/settings/integrations`; a stale declaration needs a
  regenerated snapshot stamp. Connection strings belong only in the person's
  browser connect or replace form, never in CLI arguments or an agent transcript.
- Republishing the same local file updates the patch it already created on that instance
  and preserves its sharing scope unless `--share company` or `--share public` is supplied.
  Pass `--new` to force a fresh patch, or `--patch` to update a known patch only.
- In file mode only, use `--name quarterly-plan` to set or rename a patch:
  3–32 lowercase letters, digits or hyphens, no leading or trailing hyphen.
  Repo publishing takes its name from `patchy.config.ts` and refuses `--name`.
  Without the flag, a new file publish derives its name from the filename and
  adds a suffix on collision; republishing keeps it.
  `name_taken` is a definitive refusal (exit 2): choose another name and retry.
  Renaming leaves a 308 redirect until another patch takes the old name.
  Retire and delete reserve every name until reclamation. Names never select an update target.
- Set sharing during publish with `patchy publish './plan.html' --share public` or
  `--share company`. Change it without publishing a version with
  `patchy share './plan.html' public` or `patchy share './plan.html' company`;
  `patchy share --patch <id> public` (or `company`) selects an id instead of the cached
  file, exactly one target. Only the owner user may change sharing, through any of
  their machine tokens. A same-company non-owner receives `not_owner`; another company gets 404.
- Only on instances with multiple companies can a patch have guests. Each opens it as themselves
  with their own Patchy account. `patchy share './plan.html' --add <email>` shares it at once
  and sends nothing, so pass on the returned `address`; `--list` shows its guests and
  `--remove <email>` stops sharing with one. Same targets as a scope change, owner only.
  `not_on_patchy` means the email has no Patchy account yet, `already_member` that they're
  in the company already, and `guests_unavailable` says, in its `reason`, what keeps guests
  out of the current version and how to let them in.
- Announce the returned `audience`, naming its teams, and any guests. `scope` is what older CLIs read: a team patch reports `scope: company` though only its teams can open it. `public` admits anyone with the link only at the current version.
  Publish returns `name` and `address`; `publicUrl` equals the address, not a grant of public access.
- Only the current version of a public patch is public; older versions stay behind the company door.
  The current version is public at both `/<company>/<name>` and `/<company>/<name>/~v/<current n>`.
  Older versions, and all versions after taking a patch back to company, have origin responses
  of `private, no-store` and answer 401 without a session. Previously public copies may remain
  cached for up to 60 seconds; already downloaded copies cannot be recalled.
- When Claude Code's auto mode blocks a publish, never retry it another way. The
  denial names its rule. Most rules, such as Excess Sensitive Detail, clear when the
  person approves: name what it objected to and who would see the page, and ask with
  the AskUserQuestion tool whether to publish it as it is. No approval clears Data
  Exfiltration: say so, and offer a page without the detail it objected to. If their
  settings do not name this instance yet, also offer onboarding's
  [auto mode entry](references/onboarding.md#3-claude-codes-auto-mode).
- For take-down and recovery, follow [Managing a patch](#managing-a-patch).
  If the user chooses deletion, confirm first, then use
  `patchy delete './plan.html' --yes` or `patchy delete --patch <id> --yes`.
  Restore by id before the returned `purgeAt`, 30 days after deletion.
  The origin stops serving it immediately, but a public copy may remain cached
  for up to 60 seconds; downloaded copies cannot be recalled.
- CLI state lives in the state dir, `~/.patchy` by default. The `status --json` probe
  reports what this machine already holds, without touching the network; its six keys
  and their values are tabled in `references/onboarding.md`.
- The exit code says who has to act, so branch on it before reading the message: `1` is
  yours to fix without the network (arguments, the file, validation, local state), `2`
  means the instance returned a decoded wire refusal (including a declared 503
  `busy` or `source_unavailable`), and `3` means there was no usable answer
  (network failure, undecodable body or unmodelled 5xx) — try later or contact
  Patchy about the unavailable instance. `130` is an interruption.
- Every command takes `--json`: one JSON document on stdout on success;
  `{ ok: false, error, kind, code?, state?, owner?, dependants?, sources?, purgeAt?, feedbackHint?, warnings? }`
  on stderr on failure. `kind` is `local`, `rejected` or `unreachable` and matches
  the exit code. Branch on `kind`/exit first, then `code` when present.
  `feedbackHint` appears only when Patchy itself may be at fault (an unmodelled 5xx,
  an unreadable body, an unexpected error) and offers `patchy feedback`.
  Relay `warnings` even when a later step fails. Repo checks emit local
  `instance_mismatch`, `release_mismatch`, `toolchain_unsupported`, `stale_generated`,
  `invalid_manifest`, `import_refused`, `too_large` and `tier_mismatch` (exit 1).
  On `toolchain_unsupported`, run the upgrade command in the error to update the
  builder-owned Vite and single-file plugin, then retry. `refresh` only warns and
  never rewrites those dependencies.
  Invalid description text caught before sending a request is local
  `invalid_description`; the same code from the instance is `rejected` (exit 2).
  Other local failures may have no code.
  For machine-branching remedies,
  read the [local-code contract](https://github.com/allisonmahmood/patchy-cloud/blob/main/docs/adr/ADR-0004-cli-contract-for-agents.md#local-repo-refusal-codes).
  `publish --json` prints the instance's response as it is on the wire
  (`patchId`, `name`, `address`, `publicUrl`, `scope`, `tier`, `versionNumber`, `schemaRevision`,
  `provisioned`, `unused`, `warnings`, …).
  When a team-audience change returns `has_dependants`, show the affected tools to the person before retrying `patchy share` with `--force`. The refused call changes nothing.
  `share --json` prints `{ "ok": true, "patchId", "scope", "audience", "publicUrl" }`.
  Stderr carries failures only.
  `delete --json` prints `{ "ok": true, "patchId", "state": "deleted", "deletedAt", "purgeAt" }`.
  Prefer JSON when an address, id or recovery deadline is going into a script.

## Reading a patch

Open the returned `address`: `/<company>/<name>`, or append `/~v/<n>` for a version.
Read company pages and older versions of public patches through the user's signed-in browser,
and a current public page in any browser, as described below. A publishing key never
opens a patch page. Old names may redirect with 308; follow the destination using the
same browser access. `/~content/<patchId>/<versionId>` is internal, not a sharing
link; the former `/d/*` URLs are gone. If required browser access is unavailable,
say so and ask the user to open the link or supply the content.

Tier 1 pages run inside the sandboxed frame. Use the browser to read and interact
with that frame, not the outer shell's HTML or the internal content URL. Deep
links and back/forward use `client.route.get()`, `set(path)` and `subscribe(listener)`,
including on public patches. Own-file images use blob URLs and downloads use
`client.files.<store>.download(name)`. A link to another site is a plain
`<a href>`: Patchy shows the viewer the address and opens it in a new tab when
they agree; from a button, call `client.openLink(url)`. The patch has no outbound
fetch, popups (`window.open` does nothing), top navigation, in-frame downloads,
localStorage, IndexedDB, cookies, workers, camera, microphone or geolocation. Clipboard
writes must be user-triggered and show a visible failure when unavailable.
Async clipboard permission can still be denied for an opaque frame. A user-triggered
`copy` event via `document.execCommand("copy")` is a compatibility fallback; if both
paths fail, show selectable text and a visible error rather than claiming success.
A public tier 1 patch returns null from `me`, and reaches no data: tables and
files reject with `not_available_on_public`, even for company members.
Patch code handles that error; it does not replace the page or disable local routing.

Runtime notices belong to Patchy, not the uploaded document. `session_expired`
and `principal_changed` require the notice's Sign in link and a whole-page reload;
never replay an unanswered write. Once a patch is company-only again, a page
opened while it was public can get them with no notice; a whole-page reload
checks access again, as any company link does. `access_denied` has no reload
offer: report the access restriction. A needs-rebuild door requires the owner
to refresh, rebuild and publish. A shell mismatch refreshes once automatically;
a terminal mismatch is a visible failure to report, not an invitation to keep
refreshing.

When a page refuses access, report the refusal rather than treating its HTML as the patch:

- **401, Sign in**: "This patch needs your browser sign-in. Open its Sign in link,
  then I'll read it through your browser." Use the door's Sign in link (also in
  `x-patchy-sign-in-url`); it returns to the patch. Do not send a publishing key or
  copy session cookies into a URL fetch.
- **303 to `/join`**: "Sign-in worked; finish creating or joining your company in
  the browser, then return to the patch."
- **403, deactivated**: "Your Patchy user is deactivated. Ask a company admin to
  reactivate it." Repeated sign-in will not restore access.
- **404**: "I can't open this patch with your current access. It may be missing or
  belong to another company." Those cases are deliberately indistinguishable;
  do not claim which occurred or offer a request-access control that does not exist.

## The company look

A company's **look** is how its tools and pages look by default: `look.css`, which sets
15 `--look-*` tokens and styles plain elements inside `@layer look`; a brief, `LOOK.md`,
with the brand's read, voice and component recipes; and an optional `logo.svg`.
`patchy look --json` reads it anywhere with the saved login. `current.files` is the
company's look. With none, `current` is null and `patchyLook` holds the Patchy look,
Patchy's own, which stands in. `admins` names who can change it.

Embedded fonts can make the read half a megabyte, so write it to a file
(`patchy look --json > look.json`). Read the brief, the revision and `admins` from that
file, and copy `look.css` and the logo into a page or folder with a script, never
through your context. When the read fails, follow its error: log
in again, or retry a rate-limited or busy answer. With the instance unreachable, say
so and write the page in a plain style of its own rather than an invented look.

### Styling a page

Before writing a page, settle its style; the first of these that applies wins:

1. What the person asked for in this conversation.
2. The page's own style, when you are updating a page that has one.
3. The company look.
4. The Patchy look.

A page in a look carries that look's `look.css` verbatim in its first `<style>` block
and its own CSS, outside any layer, in a second, so the page's CSS wins wherever they
meet. Use the tokens for every colour, font, radius and gap, tints from `color-mix()`,
and the brief's read, type, layout, voice and recipes. The logo goes in as
`<img src="data:image/svg+xml;base64,…" alt="<company>">`; the Patchy look has none,
so use the company's name. A page that deliberately looks like something else, such as
a Halloween page or one in a client's brand, says so once and asks no permission. The
page's 10 MiB cap includes `look.css` and its embedded fonts.

### Changing the look

The look changes only on an explicit request to change it, such as "update our look
from acme.com" or "make our green darker"; writing or restyling a page leaves it
alone. Read the person's role from `patchy whoami --json`.

- **A member** hears that only admins can change it, named from `admins`. Offer to
  draft it anyway: capture it into a folder, run `patchy look preview <dir>`, copy
  the file it writes into `~/Patchy` under a file name not already there, since the
  next preview overwrites it, and publish that copy as an ordinary page for them to
  show an admin (`patchy publish <copy> --new --json`); the single-look preview
  passes `validate`.
- **An admin's** new look is captured by `references/look-capture.md`, or for a small
  change, `current.files` copied into a folder and edited. Before publishing,
  `patchy look preview <dir> --compare` writes it beside the company's look, or the
  Patchy look when there is none; a full-page screenshot shows both looks whole.
  Publish once they agree: `patchy look publish <dir> --note "<why>" --json`.
  `patchy look restore <n>` brings back an earlier revision, and `restore none`
  leaves the company with no look; pass the reason the person gave as
  `--note "<why>"`, so the notices name it.

A patch repo picks up a new revision at its next `refresh` or new `dev` start; a running
dev session takes it with `refresh`. A single-file page keeps the look it was published
with until someone updates it.

## What a page holds

Produce one complete HTML file that carries everything it uses. It publishes as a
tier 1 page and runs in Patchy's sandboxed frame, so its script runs. The file is
capped at 10 MiB.

Allowed:

- semantic HTML
- inline `<script>` and `<style>` blocks: a look's `look.css` first, the page's own after
- normal metadata: charset, viewport, title
- same-page links (`href="#totals"`) for a contents list or back-to-top; the frame
  opens no other page or site, so cite sources in text
- `data:` URLs for images, fonts, media and CSS textures

Refused at `validate` and publish, naming each one:

- anything loaded from outside the file: `<script src>`, `<link>`, and images, fonts,
  CSS `url()` or `@import` from an address
- CSS the check can't parse

Never published: secrets, private URLs and local paths.

In the frame a page has no network, storage, popups or downloads; [Reading a
patch](#reading-a-patch) lists the rest. Links to other sites work as plain
`<a href>`: Patchy asks the reader, then opens a new tab. `patchy validate`
warns where a script uses `window.open` or `location` instead.

## Output pattern

1. Settle the style by [the order above](#styling-a-page), reading
   `patchy look --json` when a look applies, so you know which one you are writing to
   before you write.
2. Write the artifact as one `.html` file where
   [Where patch files live](#where-patch-files-live) puts it, complete and
   self-contained. For a restrained technical report, that means clear sections,
   tables, and diagrams where they clarify the work.
3. Run `validate` until it passes.
4. Publish with `--json` so the response gives the actual scope; set `--share` only for
   an explicit sharing choice. With no key, finish the login handoff above before retrying.
5. Return `publicUrl` and announce who can open it from the returned `audience`.

## Pitfalls

- Sharing scope controls readership; a publishing key controls publishing, not browser
  access. Confirm the user's company before publishing sensitive company material.
- Keep publishing keys and private device codes out of chat, command arguments and
  output. Login saves the key itself; relay only the handoff's URL and user code.
- A publishing key acts as its user. Losing or revoking a key does not change
  ownership; another machine token for that user can still update, share or delete their pages.
- Patchy Cloud is not a social scheduler. The output pattern above hosts single-file
  HTML pages; a tool with data or server code is a [patch repo](#building-a-tool).
- Hand over a link or a local file rather than pasting giant HTML into chat.
