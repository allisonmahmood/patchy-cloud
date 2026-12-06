# patchy

One package for [Patchy Cloud](https://github.com/allisonmahmood/patchy-cloud): the `patchy` CLI, config builders, browser client and local dev runtime. It publishes single HTML files as tier 1 pages, and tier 1 and 2 repos. Tier 2 runs handlers on hosted execution and on the local executor under `patchy dev`. Every publish carries a machine token. New patches default to company scope; tier 1 can be shared publicly, but tier 2 cannot.

An agent is the primary driver, so the CLI promises a contract an agent can branch on without reading prose: an [exit code that says who has to act](#exit-codes), `--json` on every command, and one resolution of which instance is being targeted. The contract is [ADR-0004](../../docs/adr/ADR-0004-cli-contract-for-agents.md).

The CLI talks to whichever instance you point it at — Patchy Cloud, or the `pnpm dev` instance of a checkout — and falls back to `http://localhost:3000`, a server running from this repo on your own machine.

## Run it

Requires Node.js 22.22.0 or newer, with npm. The package is private and not published to a registry: each instance serves its own release and an installer for it. An agent given `Set up Patchy using https://pages.example.com/llms.txt` reads the install line there. On macOS and Linux:

```sh
work=$(mktemp -d) && curl -fsS 'https://pages.example.com/install.mjs' -o "$work/install.mjs" && node "$work/install.mjs"
patchy login --api-url https://pages.example.com
```

The installer reads the instance's unauthenticated `GET /api/release`, downloads the exact `package.tarball` and checks its bytes against the SHA-512 `package.integrity` before running `npm install --prefix ~/.patchy/cli --ignore-scripts --no-audit --no-fund` on them. That catches a damaged or mismatched download, not a compromised instance. `~/.patchy/cli` is outside every Node's npm prefix, so a Node version manager (mise, nvm, fnm, asdf) switching or removing Node leaves the CLI. The command is `~/.local/bin/patchy`, a link to the package's executable, which runs on whichever Node is current and refuses one older than 22.22.0; on Windows it is `%USERPROFILE%\.local\bin\patchy.cmd`. The installer then runs the new CLI's [`patchy setup`](#patchy-setup---remove) by absolute path, which keeps the skill under `~/.patchy` too, and prints the executable and skill paths. A `patchy` an earlier installer left in the current Node's npm prefix, which would run first, is removed. It refuses Node older than 22.22.0, a missing npm, or a `~/.local/bin/patchy` it did not make, and names the fix when `~/.local/bin` is not on `PATH` or another `patchy` runs first. Rerunning it is the upgrade path: it always reinstalls the instance's current release. It takes no arguments, or only `--release <version>`, as refresh runs it, which installs nothing unless the instance still serves that release; anything else stops it with that usage before it downloads or writes anything. Windows PowerShell runs the same installer; `/llms.txt` has its line, which calls `patchy.cmd`. To uninstall, run `patchy setup --remove`, then delete `~/.local/bin/patchy` and `~/.patchy/cli`.

Contributors working in this checkout can instead run `pnpm --filter patchy build`. It puts an executable at `packages/patchy/dist/bin.js` and packs the release tarball. Symlink that executable as `patchy` into a directory on your `PATH`; adding `dist` alone exposes `bin.js`, not `patchy`. Agents read the copy of the skill that `patchy setup` made, so run `patchy setup` again after rebuilding to give them your skill changes. Alternatively, replace `patchy` in the commands below and in login's returned `next` command with `node /absolute/path/to/packages/patchy/dist/index.js`.

The package bundles its runtime dependencies and installs offline without running install scripts. Inside a patch repo it is pinned as one exact devDependency; `pnpm patchy` runs that copy. `GET /api/release` reports the tarball URL and SHA-512 integrity. See [ADR-0011](../../docs/adr/ADR-0011-one-package-one-release.md) for the release and stable-wire boundary.

The URL is `/sdk/patchy-<release>-<digest>.tgz`, with the full SHA-256 of the
tarball as its digest. Old advertised URLs remain available. If the same
version is rebuilt with different bytes, refresh changes the URL and installs
those bytes rather than reusing the previous package.

First run is `patchy login`, then `patchy publish ./plan.html`. A person at a real
terminal confirms in their browser while login waits. An agent receives a URL,
code and next command, relays them to the person, and runs that next command
after the handoff; it never opens a browser. Publishing the same file again
updates the same patch. Inside a `pnpm dev` worktree, the seeded key works
without a login, and a saved login takes precedence over that seed.

## Personal Brain setup

The current starter (initial template version 3) starts empty and includes
patch-scoped brief/search, lesson inspection, retained-source reading and an
attributed learning mutation. The person's working agent interprets taste from
explicit corrections. Its private page shows the lessons and their support.
The generated `patchy-loop` skill describes consulting an existing Brain during
normal patch work; `list --mine --json` identifies it by personal scope without
creating one. The original version 1 starter supplied only empty brief/status.
Existing Brains keep their original code and provenance until an explicit owner
edit/publish. Version 3 adds `edit` and `forget`, using the write fence from status
and the inspected lesson revision. Correction replaces current wording without
archiving it; forgetting also removes its supporting observation and permanently
suppresses the identified event. A genuinely new correction can teach similar
guidance. Existing version 1/2 Brains are not upgraded by setup; safe upgrade must
prevent older unguarded handlers from writing again. History import remains future
work. See the global Personal Brain reference for authorization and conflict handling.

`patchy brain setup [dir] --json` creates or resumes the signed-in person's private
Personal Brain in their current company. It verifies the publishing identity and
looks up that person's Brain on the instance. An existing Brain returns immediately
without installation, init, pull, build or publish, even without the original
working copy. Its served version and personal content stay unchanged.

When absent, setup initializes the one bundled empty tier 2 template using ordinary
project generation and publishing. The initial working copy goes under the CLI's
state directory, keyed by instance/company/person, or into the optional empty
`dir`. An unrelated directory is refused. Initial template provenance lives in
`patchy.json`; it is local recovery context, not the platform's identity or a
promise that the code is unchanged. The current template has unshared lesson,
observation, event and control tables, with no stores or source imports. Its page
and agent tools share the maintained memory implementation.

Interrupted or uncertain publishing reuses the existing saved publish key and
payload. Rerun the same command with the same directory; never delete its pending
attempt to retry. A concurrent creator resolves the winner without publishing an
update onto it. Setup checks the current lifecycle after publication/replay.
Retired/deleted Brains report the restore path, unavailable access reports repair,
and neither creates a replacement or upgrades code.

Success is `{ ok: true, outcome: "created" | "existing", brain: { patchId,
address, state: "live", initialTemplateVersion, versionNumber, purgeAt? },
agentAccess: { verified: false, mcpUrl }, warnings: string[] }`. The initial template version records
creation provenance separately from the current served version. The command
confirms persistence, while agent readiness requires the existing MCP connection
to discover the same patch, open it and read `agent.status` and `agent.brief`.
A CLI publishing key does not authenticate that connection. The global skill's
`references/personal-brain.md` owns the copyable setup prompt and those steps;
it reuses sign-in directly without welcome-page onboarding or global instruction
changes. Empty means no retained knowledge, not completed history analysis.

### Optional coding history

`patchy brain import --source codex --repo <published-repo> --scan --json` reports
local metadata coverage without reading messages or learning. After separate
permission, replace `--scan` with `--allow-history`. `--codex <executable>` reuses
an existing Codex installation/login and its `patchy` MCP connection to the same
instance; the CLI publishing key is never agent authentication. `--max-events`
bounds a run to 1–1000 new analysis attempts (default 100). Existing and suppressed
events do not consume that budget. A non-null `next` is a stateless traversal
anchor: pass it as `--after-event` to continue within the authorized scope. It is
not a delivery acknowledgement; omitted/conflicting items can be retried by
starting a fresh traversal. A missing anchor refuses continuation.

The existing Brain must expose compatible import/forget controls (new maintained
v4); incompatible Brains remain unchanged. Scope comes from the repo's canonical
patch id, confirmed through metadata, not analysis of company content. Only this
repo's local active/archived authored text is eligible. Legacy records without
canonical turn/client-message identity, attachments, subagents, other repos and
analysis sessions are excluded. Codex paginated history is preferred; structured
full-history reading supports clients without that operation. Unsupported coverage
is explicit; no direct database or transcript-file fallback.

JSON is `{ ok, mode: "coverage" | "import", source, brainId, patchId, threads,
eligibleThreads, excludedThreads, unavailable, reviewed, created, existing,
suppressed, omitted, unsupported, oversized, conflicts, failed, deferred,
complete, next, continued, exclusions }`; import adds body-free `receipts` (lesson id/revision) and
`items` (opaque event fingerprint/outcome). Partial runs return usable results at
exit 0 with `complete: false`; missing permission/scope or incompatible controls
are exit 1, instance refusals retain the normal exit ladder. Stopping is 130.

There is no durable importer queue or prose checkpoint. Retry rereads authorized
sources and resolves Brain identities before analysis. An unbound manual forget leaves an opaque `manual_forgotten` marker and refuses
history import until its native identity can be proven. Normal new corrections
remain usable. Unknown original manual source revisions conflict instead of
being silently adopted. Existing owner corrections
are preserved; forgotten events remain suppressed; changed sources conflict.
Analysis uses the configured Codex provider and ephemeral execution, which does
not promise provider-side deletion. Original transcripts remain at source.

## Config and browser client

Public subpaths are explicit: `patchy/config` and `patchy/dev` for tooling,
`patchy/client` for the generated browser client, `patchy/server` for handler
contracts, `patchy/preact`, `patchy/preact/jsx-runtime`,
`patchy/preact/jsx-dev-runtime` and `patchy/hotkeys` for pages, and `patchy/csv`
for both graphs.
Package exports are not all page entry points.

### Bundled UI runtime

`patchy/preact` supplies Preact with compat semantics, hooks and signals. It
bundles exact Preact 11.2.0, `@preact/signals` 2.11.4 and
`@preact/signals-core` 1.14.5. Do not add direct Preact dependencies or
`pnpm.overrides`. Compat initializes before rendering through any of the three
entries. In DEV the SDK initializes debugging against that same instance;
patch code never imports `preact/debug`.

Import UI functions from `patchy/preact`, for example `render`, `useState`,
`useSignal`, `signal`, `computed`, `memo` and `forwardRef`. Set TypeScript's
`jsx: "react-jsx"` and `jsxImportSource: "patchy/preact"` and Vite's
`oxc.jsx.importSource: "patchy/preact"` when writing TSX. Compat transitions
are synchronous; there is no React scheduler. Preact's types are type exports
of `patchy/preact` too, including attribute and event types such as
`HTMLAttributes`, `CSSProperties` and `TargetedEvent`; `JSX` holds only what
the compiler reads, such as `Element` and `IntrinsicElements`.

Tiers 1 and 2 start with `src/main.tsx` and `src/App.tsx`, an empty HTML root, and
matching JSX settings. `pnpm lint` checks hooks, including `useQuery`, and refuses
React or direct Preact imports. No router, CSS framework, state library or test
runner is installed. Vanilla repos still use the
framework-free generated client; refresh never replaces application source.
The starter shows pending reads and saves, ignores an initial read after unmount,
and prevents writes while the initial read or a save is pending.
`useQuery(read, args)` and `read.subscribe(args, listener)` support tier 1 owned
table `list` and `get` in both local dev and hosted pages.
For example, `useQuery(client.tables.notes.list, {})` returns
`{ status, data, error, loading }`; render `data?.rows` and display `error` without
discarding the last successful value. A missing `get` stays subscribed and
updates when that row appears. Unsubscribe with the function returned by `.subscribe`.
The shared registry canonicalizes arguments and has a one-second remount grace.
Reconnect catches up to durable revision fences without replaying writes; the
shell's reconnecting pill stays visible until catch-up completes.

Dev and publish check the page graph, not `package.json`. Runtime imports may
use `patchy/preact`, its two JSX runtimes, `patchy/csv`, `patchy/hotkeys` and the
relative generated client. `patchy/csv` is a shipped Helper on both page and server
graphs; `patchy/hotkeys` is a page-only Helper.
The generated client uses `patchy/client` internally and re-exports
`isPatchyError` for pages. It and `patchy/preact` keep Tab and Shift+Tab inside
the page's topmost modal dialog when the dialog is plain: ordinary containers
and text, with buttons, links, selects, checkboxes, summaries, one-line inputs
and elements with `tabindex="0"`, and nothing that scrolls, pops over, or adds,
hides or reorders stops, while no popover is open in the page. In Safari and
Chromium-based browsers on a Mac, Option+Tab, Safari's Tab to every control,
wraps the same way; Firefox on a Mac doesn't move focus by Option+Tab. That
holds under Safari's and macOS's default keyboard settings, which a page can't
read; with either changed, Tab or Option+Tab can still leave the dialog. A richer
dialog keeps the browser's own Tab, which can leave the patch's frame, as
`showModal()` alone lets it.
Tooling and type-only imports do not enter the page graph. An off-SDK import,
including one hidden by an alias or removed by tree shaking, is local exit 1,
`import_refused`. Its message names the package, importer and allowed entries,
then states: "anything else, write or copy into your patch as your company's own
code". It points to "What the SDK gives you" in `patchy-loop`. The import check
is a build contract, not a security boundary.
CSS imports, including nested stylesheets, obey the same package rule. Relative
or root-absolute paths cannot bypass it by naming an installed dependency.
Imports from `server/` are type-only. Vite's injected module-preload helper is
tooling; importing it directly from page source is still refused.

Contributors can run `pnpm --filter patchy build` followed by
`pnpm test:packed-preact-e2e`. It installs the real release with pnpm, checks
the installed UI tree and JSX types, exercises optimized dev and the single-file
production bundle in Chromium, and installs a same-version repack through a new
digest URL.

### CSV import and export

`patchy/csv` is based on PapaParse, with its own synchronous text API rather
than exposed PapaParse options. Import it in tier 1 and 2 pages or tier 2
server handlers:

```ts
import { parse, records, stringify, CsvError } from "patchy/csv";

parse(text); // string[][]
records(text); // { headers: string[], records: Record<string, string>[],
//   errors: { line: number, expected: number, actual: number }[] }
stringify(rows, { formulaProtection: true }); // string
```

`parse` preserves text and each row's field count, with no trimming, type
conversion or padding. Both parsers accept a leading BOM, CRLF or LF and
quoted multiline fields. They skip only empty physical lines, not
whitespace-only, quoted-empty or delimiter-only rows. A final line terminator
adds no extra row. Empty input returns `[]` from `parse`.
A closing quote must be followed immediately by a comma, line break or EOF.
Whitespace outside it throws `invalid_quotes`; intended whitespace belongs inside the quotes.

`records` takes the first retained row as headers and rejects duplicate
headers. A wrong-width row is omitted from `records` and reported in `errors`,
with its 1-based starting physical line, expected field count and actual
field count. It never pads or truncates a row. Empty input returns
`{ headers: [], records: [], errors: [] }`.

Parsing enforces at most 10,000,000 input characters and 1,000,000 cells.
Fatal failures throw `CsvError` with `code` and a 1-based physical `line`
when applicable. An unterminated quote fails the entire parse and names the
opening quote's physical line, rather than returning partial data.
Limit errors carry `code: "limit_exceeded"`, `limitId` of `csv.characters`
or `csv.cells`, and `value` containing that limit's fixed bound.

`stringify(rows, options?)` accepts readonly rows of strings and numbers.
It writes CRLF and quotes fields as needed. Formula protection is on by
default: text starting with `=`, `+`, `-`, `@`, a tab or a CR receives a
leading `'`; numbers are untouched. This is not lossless, because parsing
that output retains the apostrophe. `{ formulaProtection: false }` preserves
the original text instead of adding this protection.

### Keyboard shortcuts

`patchy/hotkeys` gives tier 1 and 2 Preact pages keyboard shortcuts. It is
Patchy's API over TanStack Hotkeys, which is bundled into the entry at an exact
version with Preact external; none of TanStack's names or types are exported.

```tsx
import { HotkeyScope, formatHotkey, useHotkey, useHotkeyList } from "patchy/hotkeys";

useHotkey("G H", () => patchy.route.set("/"), { label: "Go home" });
useHotkey("Mod+K", openSearch, { label: "Search", repeat: false });
useHotkey("Enter", saveTitle, { within: titleField });
```

A hotkey is a chord such as `"Mod+K"`, `"?"` or `"Alt+ArrowUp"`, or a sequence
of chords separated by single spaces, such as `"G H"`. A symbol is the character
it types, any ASCII one, so `"+"` and `"Mod++"` are chords. `Mod` is ⌘ on a Mac
and Ctrl elsewhere; modifiers come in the order Mod, Alt, Shift, and match
exactly, so `"J"` doesn't fire on Shift+J. A string that isn't a hotkey fails
typecheck, naming the step to fix and what to write; `Chord` types hotkeys
built from data, and `HotkeyBinding<Chord | "G H">[]` a table of them that
names its sequences. Patchy keeps `"Mod+Shift+K"` for its switcher, and the
key never reaches patch code, whatever listens for it, `patchy dev` included:
the types refuse it, and one cast past them is skipped with a console warning. Two enabled
hotkeys with the same keys in one scope both fire, and the console warns once
naming both. `within: ref` ties a hotkey to one element, any element including
SVG: it fires only while focus is on it or inside it, as `:focus-within` reads
it. The narrowest place wins, the element's hotkey, then the dialog's, then the
page's, even over a sequence further out that is under way, and a key a
narrower sequence takes as a step is no step for one further out; a key the
narrower place doesn't take goes on to the next. While a `<HotkeyScope>` is mounted, only
the hotkeys registered by components it renders fire; the component that renders
it is outside it. A held hotkey doesn't block its keys, so the browser still
acts on them. A text field keeps the keys that type, compose or edit text,
whatever a hotkey's options say; Mod chords that don't edit, Escape, and a
one-line field's own Enter and arrows for a hotkey within it leave it, and none
does for a hotkey with `whileTyping: false`. A key the
page already handled with `preventDefault()` fires no hotkey and steps no
sequence.
`formatHotkey`, `hotkeyKeys` and `useHotkeyList` show hotkeys to the viewer:
⌘ and ↵ ␣ ⌫ ⌦ ⇥ on a Mac, Ctrl and words such as `Ctrl+Enter` and `Tab` elsewhere. The two
helpers check a literal like `useHotkey` does, and also take modifiers alone,
such as `"Mod"`.
The `patchy-hotkeys` project skill states the text-field, propagation, native
`<dialog>`, composition, layout and repeat rules.

`<HotkeySheet />` is a ready-made shortcuts sheet, one per page: a `?` button
where it is mounted, and a modal dialog that it, `?` and Mod+/ open, over
dialogs and from text fields too. It lists the commands for the current context,
the labelled hotkeys that work where focus was, the narrower of two with the
same keys, under their `group` option, and its own openers last. Each command
is a button, and its keys run it too, unless a step of them is the sheet's own
Escape or Tab: the sheet closes, focus and the text selection go back, then the
command runs, and a polite live region announces it, inside a modal dialog
where focus is in one. `title` and `hotkey` change its heading and the key that opens it in
place of `?`, and `group` the heading its own rows list under. Mod+/ always opens it, ahead of
the page's hotkeys, however narrow. `openHotkeySheet()` opens the
mounted one from a control of the page's own, such as a menu item or a dialog's
button. While it is open, its `HotkeyScope` holds every other hotkey back;
Escape, its close button or a click outside closes it alone, and focus
returns. It draws with `--look-*` tokens in `hotkey-*` classes, and in the
page's font and text colour without a look. The first one mounted adds its
defaults after the page's styles: the button's in `@layer look.patchy-hotkeys`,
beneath the look's own rules, so it is one of the look's buttons; the sheet's in
`@layer patchy-hotkeys`, after the page's layers, which it reverts on the
sheet's parts. It also adds a reset first in `<head>`. Element rules in the
page's stylesheets, layered or not, don't reach the sheet. Its unlayered rules
with a class, attribute or pseudo-class can, `button:hover` included, and so can
layers declared after the sheet first mounts; the `?` button also takes the
page's layered styles, as its own buttons do. A page that replaces `<head>`
wholesale loses the reset until the sheet next opens. Its dialog renders in the
page's `<body>`, outside the patch's root element, so restyle it with selectors
that don't depend on where it's mounted, such as `.hotkey-sheet …`, and set
`--look-*` overrides on `:root` or `body`.

A viewer can turn single-key shortcuts off, for speech input, from the sheet's
first row or the account menu on Patchy's own pages, and `patchy/hotkeys` obeys.
While they are off, a page-wide hotkey whose every step types a character,
Shift included, such as `"A"`, `"G H"` or the sheet's `"?"`, fires nothing and
leaves its key to the page. Mod and Alt chords, named keys such as Escape and
the arrows, a sequence with either, and hotkeys `within` an element still fire,
so a key that belongs to one part of the page is written `within` it. The sheet
keeps each stopped command as a button with its keys drawn off, and its row asks
Patchy, which confirms the change in its own dialog; patch code can't change it.
Patchy names the patch's frame with the setting before the page starts, so the
page reads it in `window.name`, which patch code leaves alone. A public patch's
shell has no viewer, so its shortcuts stay on. A repo build records
`shortcutSetting: 1` in its manifest, since the CLI built its page with this
release's SDK. A version from 0.33.0 on without it may carry an older
`patchy/hotkeys` and keep its shortcuts: a repo build from before the setting
that imports it, or a single HTML file, which records no imports and is
published as it is. Patchy tells a viewer who turned them off, until they
dismiss it for that patch.

### Generated downloads and printing

The generated client's `download(name, data): Promise<null>` accepts `Blob`,
`Uint8Array` or `ArrayBuffer`. It is Core on tier 1 and 2 pages, including
public tier 1 patches, and needs no store declaration. Stored-file downloads
remain separate capabilities with their own access checks.
Byte inputs are copied before transfer to the shell; the caller keeps its
`Uint8Array` or `ArrayBuffer` intact for reuse, including after `Not now`.

```ts
import { patchy } from "../patchy/_generated/client.js";
import { stringify } from "patchy/csv";

const csv = stringify([
  ["Name", "Balance"],
  ["Avery", -12]
]);
await patchy.download("balances.csv", new Blob([csv], { type: "text/csv" }));
```

The shell enforces 20 MiB of encoded bytes, not characters. It shows its own
download card with the filename and size; the viewer must click Download
there, because a frame's claim of a user click is not trusted. `Not now`
discards the offer and rejects the promise. Success means the browser took
the file, not that the person saved it to disk. Reloading or closing loses
pending files.

### Links to other sites

A link to another site is a plain `<a href>`; its `target` changes nothing.
When the viewer clicks it, Patchy's shell shows the address in its own dialog
and opens a new tab, with no opener or referrer, if they agree. Always
remembers that site for that viewer and patch in that browser. This needs no
SDK, so it holds in a single HTML file too. From a button, the generated
client's `openLink(url: string | URL): void` asks the same way; call it during
the viewer's click, since the dialog appears only right after a press. It
returns nothing: the page never learns whether the tab opened. Only http(s)
addresses on other sites are offered.

```tsx
<a href={lead.postUrl}>Open post</a>
<button type="button" onClick={() => patchy.openLink(lead.postUrl)}>Open post</button>
```

`window.open()` does nothing in the frame, and navigating with `location`
leaves the patch blank. Builds warn where the company's page source does
either, as `<file>:<line>: …`: `patchy publish` in `warnings`, `patchy dev` in
`dev.log` after each rebuild, and `patchy validate` and a single-file publish
for inline scripts up to 1 MiB. `publish --dry-run` doesn't build, so it
doesn't check this.

`window.print()` works in the frame for browser print-to-PDF. The SDK does
not yet offer PDF generation, spreadsheets beyond CSV, time-zone arithmetic,
phone parsing, component libraries, rich text, charts or HTML sanitisation.
These are missing SDK features, not restrictions on company code.

### Tier 2 contract

`patchy/server` exports engine-neutral `query`, `mutation`, `action`,
`HandlerError` and `t`. The SDK generates config-bound builders and helper
context types in `patchy/_generated/server.ts`, plus a server-only client whose
handler signatures come from type-only server imports. Runtime callables resolve
lazily, so renaming an export in an existing module does not require regeneration.
Refresh discovers module names from one-level `server/*.ts` filenames and sends
them separately from manifest handler descriptors. Adding, removing or renaming
a module needs refresh. It never loads or bundles those sources; unfinished
handler code does not block generation. Nested modules, invalid names and
symbolic links are refused locally.
Declared business errors retain their `source: "handler"`, code and details across
HTTP and broker transports; similarly shaped successful data remains data.
The client retries a lost query reply once with its original arguments. The shell
supplies the loaded version's inspected handler kinds at bootstrap, so the page
never imports server implementations to decide whether retry is safe. Missing or
invalid kind metadata disables retry. Actions and delivered refusals are never
automatically retried.

`t` adds objects, arrays, enums, nullable values, full rows, result-only file
handles and action-argument uploads. Optional argument keys may be absent;
optional columns remain nullable. Defaults and refs are table-only. Queries
cannot write, mutations cannot reach shared data, connections, file bytes or
`ctx.run`, and actions can call only sibling queries and mutations.
`action({ readOnly: true, … })` declares a read-only action: its context keeps
an action's reads and runs only queries, and Patchy refuses a write forced past
the types. Only actions take the flag. Every handler takes an optional
`description` and every handler value `.describe(text)`; table columns take
none, and config execution refuses one with `invalid_manifest`. Descriptions are
nonblank and at most 2,000 characters; the build and the instance refuse others
as `invalid_manifest`, naming the handler and the fix, and the build also names
its file.
Server-side shared reads return promises, without browser subscription methods
or query stores.

Generated server queries expose `.subscribe(args, onSnapshot)` and work with
`useQuery(handler, args)` through the same document stream as tier 1 tables.
Mutations and actions cannot subscribe. The framework-free registry shares
canonical arguments and retains subscriptions across a one-second remount grace;
hidden suspension and reconnection use the shell's existing stream machinery.
`useQuery` observes the registry through the bundled Preact external-store hook.
It ignores stale frames and preserves the last value through recoverable and
permanent errors. Refusals inside a handler recover on restore or reshare,
including an initial access failure. `handler_failed`, invalid results and
removed handlers end only their subscription; new consumers and reconnects do
not restart an ended subscription while it remains mounted.

Every tier 2 `ctx.files.<store>.list`, `ctx.shared.<alias>.list` and non-null
`stat(name)` entry includes a branded `FileHandle`. Return selected handles
with `t.fileHandle()`. The page uses `patchy.files.url(handle)` for a frame-local
blob URL, `patchy.files.download(handle, filename?)` for a shell download, or
`useFileUrl(handle)` from `patchy/preact` for `{ url, error }` with automatic URL
cleanup. The hook clears stale images on failure. Tier 1 retains name-based
store URLs and downloads.

Handles bind the viewer, company, consuming patch, loaded version, source store
and exact object. Every redemption rechecks live access. Replacement or deletion
returns `not_found`; lost access or unsharing returns `access_denied`, with
replacement taking precedence. Redemption does not rerun the handler's filter:
to cut off an already selected file after a record narrows, re-put or delete it.
Already delivered bytes cannot be recalled.

The CLI's server build wraps discovered modules with `createGuest`, the wire-1
entry exported by `patchy/server`. It derives descriptors from actual handler
exports, builds kind-specific contexts and sends operations through an
invocation-bound RPC stub. It receives no callback credential. File bytes stay
binary; host refusals and declared business errors retain their structured replies.
SDK query-shape validation preserves its own `invalid_request` refusals without
trusting arbitrary handler-created `PatchyError` objects.

Queries, mutations and actions run through the same handler engine and callback
gateway with the ECS fleet in production and the pinned local executor in dev
and tests. [Operations](../../docs/OPERATIONS.md#the-execution-service) covers
the execution service and fleet.
A query with declared data resources shares one read-only `REPEATABLE READ`
company snapshot across its callbacks, with a 3-second deadline. Resource-free
queries need no company database lease and report an empty watermark and zero
database-held time.
Shared-table authority is still checked live on every callback. File reads in
queries are `list` and `stat`, returning metadata with authorised handles. Actions have
60 seconds, plain-byte file operations, declared connections with a 15-second
per-call limit, and typed nested queries or mutations under the parent's remaining
deadline. Actions have no transaction of their own.

Mutations use one host-owned `SERIALIZABLE` transaction, with up to three
whole-handler attempts inside a 5-second deadline. Exhausted serialization
conflicts return `write_conflict`, not `busy`. Results are at most 64 KiB and
are validated before commit. Every call gets a fresh mutation key from the
stream's server clock. An `unknown_outcome` error offers `retry()` with the
same key and captured arguments; a repeat returns the committed result.
A new call is not that retry and can duplicate a write. Actions are never replayed.

Tier 2 publication builds and uploads both HTML and server artifacts, then the
instance re-derives handler descriptors from stored bytes before recording the
version. Production uses the ECS fleet executor; dev and tests use the local
executor. Query subscriptions use the same runtime. `patchy dev` uses the
supervised production handler engine and callback gateway, with live server
rebinding and a separate non-admin colleague URL.
The `patchy-server` skill documents handler behavior and registry limits.
Tier 2 pages stage bytes with `patchy.files.stage(bytes, { contentType })` and
discard unused uploads with `patchy.files.discard(upload)`. An action accepts
`t.upload()` and adopts with `ctx.files.<store>.put(name, upload)`, without a
byte copy. Its `size` is host-measured; its `contentType` is a claim. Uploads
are single-use and bound to viewer, patch and loaded version, expiring after
one hour. Each is at most 20 MiB; outstanding bounds are 16 stages and 100 MiB
per viewer per patch, and 1 GiB per company by default. Staging is unlogged;
adoption logs a file write. A later failed mutation does not undo adoption:
the patch must present the partial outcome.

### Config

```ts
import {
  defineConfig,
  table,
  t,
  files,
  postgres,
  posthog,
  pidgeon,
  attio,
  imap,
  github,
  sharedTable
} from "patchy/config";

export default defineConfig({
  name: "team-notes",
  tier: 1,
  tables: {
    notes: table(
      "One team note per id; parent identifies another note.",
      {
        title: t.text(),
        body: t.text().optional(),
        done: t.boolean().default(false),
        created: t.timestamp().default("now"),
        parent: t.ref("notes").optional()
      },
      { indexes: { byDone: ["done"] } }
    )
  },
  files: { attachments: files("Note attachments keyed by note id and filename.") },
  uses: {
    sales: postgres("warehouse"),
    analytics: posthog("product"),
    support: pidgeon("support"),
    crm: attio("crm"),
    invoices: imap("invoices"),
    repos: github("platform"),
    contacts: sharedTable("abcdefghijkl", "contacts")
  }
});
```

`models(handle)` declares one of the company's model roles, a tier 2 action's
`decide` for a decision role or `generate` for a text role. It resolves only on an
instance whose Models switch is on, which production's isn't yet.

`table(description, columns, options?)` and `files(description, options?)` require a
nonblank description. Say what one row or object represents, its identifying
keys, and units where relevant, such as integer cents or elapsed seconds.
Config execution refuses missing or blank descriptions and a name shared by a
table and a file store. CLI commands report these failures as `invalid_manifest`.
Descriptions are config-owned metadata: publishing a definition replaces its
description, omission keeps it, and rollback leaves it unchanged. A
description-only publish does not advance the schema revision.

Every table and file store is shared unless its options say `shared: false`. The
company's other tier 2 patches can declare a shared one and read it from their
handlers, read-only; an unshared one is reached only through its own patch, which
anyone who can open that patch still does. A publish that defines `shared: false`
unshares it, and refuses with `has_dependants` while live consumers read it unless
`--force` is passed. Defining it again without `shared: false` shares it; omission
and rollback never change sharing.

`Row<typeof config, "notes">`, `Insert<typeof config, "notes">` and
`Update<typeof config, "notes">` infer the owned table contract. Rows include
branded `id`, `createdAt` and `updatedAt`; writes cannot supply system columns.
Optional columns accept null. Defaulted columns may be omitted on insert but do
not accept null; updates are partial. Other kinds are `integer`, `number` and
`json` (read as `unknown`). Refs are branded row ids, not foreign keys.

`executeConfig(path)` from `patchy/config` runs the config in a child
process and returns a validated manifest. It requires the sibling generated
`patchy/_generated/index.json`, even when `uses` is empty. Each stamp records
`alias`, resolved `id`, `revision`, and its resolved `declaration` (including
`kind` and the authored handle or source patch/table/store). The `members`
declaration carries no stamp. Missing, duplicate, removed or rebound stamped declarations fail locally with `stale_generated`; run
`patchy refresh`. The server never executes config. The CLI's generation path
executes without resolution, then stamps the instance's returned ids and revisions.
Config files use
Node's native TypeScript loader, including explicit `.ts` extensions for local
TypeScript imports.

The tier 1 browser entrypoint exposes owned tables and file stores, `me()` and `route`:
a tier 1 page reaches only its own patch. Connections, shared tables and stores and the
member directory are tier 2's, through handlers; a tier 1 config that declares any of them
is refused with `tier_mismatch` at refresh, dev and publish. It uses the hosted shell's
document-bound port; patch frames must not fetch the runtime directly. HTTP and
port transport constructors remain internal, not public client exports. All
runtime failures use `PatchyError` and `isPatchyError(error, code)`; a lost reply
is `unknown_outcome`, never an automatic replay. A call's refusal records its
`operation`; an integration's refusal that a tier 2 action relays keeps the
integration's. `isPatchyError(error, code, from)` narrows by an operation such
as `posthog.query` or an integration such as `posthog`, whose details it then
types. Narrowing on the code alone types Postgres's details.
Limit refusals may also carry `scope`, `limitId`, `value` and `retryAfter`.
`value` is the enforced bound from the [limits registry](../../docs/limits.md);
`retryAfter` is a delay in seconds and appears only when retrying is safe.

On a company patch, every viewer who can open it can read and write all its own
tables and files; there are no row rules or separate write scopes. On a public
tier 1 patch, `me()` returns null, and tables and files fail with
`not_available_on_public`, even for company members.
The route bridge still works. The frame has no direct outbound fetch, client
storage, popups, workers or device access; a link to another site opens
through Patchy's own dialog.

Owned tables expose `get`, `getMany`, `list`, `insert`, atomic `insertMany`,
`update` and idempotent `delete`; shared tables expose only the three reads.
`get` returns null when missing; `getMany` preserves input order with nulls for
missing rows, while revoked shared access fails the entire call. `list` returns
`{ rows, cursor }`, uses a declared index for filtering and keyset pagination,
and defaults to the built-in `(createdAt, id)` index newest first. A missing-row
update fails `row_not_found`. Table and file mutations and integration calls are
logged for company admins in the cloud, not in local dev.

`client.route.get(): Promise<string>` reads the patch-relative path, including
the initial deep link. `client.route.set(path): Promise<null>` asks the shell to
push a new path without navigating the frame. Paths start with `/` and must not
contain a query, fragment, traversal or another origin. The initial link and
back/forward report routes percent-decoded. A set first reports the path as
requested; the shell's route event right after it settles an encoded request
such as `set("/caf%C3%A9")` on `/café`. Routing works on both company and public
patches. `client.route.subscribe(listener)` returns an
unsubscribe function; listeners receive the initial route, acknowledged sets
and browser back/forward changes. Notifications are asynchronous; unsubscribe
and `client.close()` stop them, including notifications queued before cleanup.

File `url(name)` returns a cached frame-local blob URL, never a public object URL.
`client.files.attachments.download(name): Promise<null>` instead asks the outer
shell to start a browser download; resolution acknowledges that request, not
that the user saved the file. File operations on public patches reject with
`not_available_on_public`, which application code can catch without ending the
shell session.

A store is shared whole unless `files("Source documents", { shared: false })`
opts it out. Sharing publishes read access to every file in that store. Add it with
`patchy add shared-store <patchId>/<store> --as assets` on a tier 2 repo. Its
queries use `ctx.shared.assets.list/stat`; actions also use `get` for bytes. A
store on any tier can be shared out.

Every shared read, URL request and download checks that the source is openable
and its store is still shared, including cached bytes. Unsharing, retiring or
deleting a source refuses while live consumers depend on it unless forced.
Forced changes deny the next read; resharing or restoring the source recovers
access. Omission and rollback never change source sharing. A replacement patch
under the old name does not rebind the declaration.

`put(name, bytes, { contentType })` transfers ownership when given an
`ArrayBuffer` or a `Uint8Array` covering its entire `ArrayBuffer`: sending it
detaches the caller's buffer, even if the operation later fails. Copy it first
if it must remain usable. A subview is copied into an isolated buffer containing
only its selected bytes; unrelated backing bytes remain attached and are never
sent. A `Blob` is read into a new buffer for transfer, leaving the blob usable.

The internal generated `client.ts` template imports the config's **type** and
`manifest.json`'s **value**. The package's browser graph has no Node, Effect or
PGlite runtime. The same tier 1 shell supplies the broker in the cloud and
`patchy/dev`; the latter composes real handlers over local PGlite and fixtures.

### Member directory

On a tier 2 repo, run `patchy add members` to declare `uses: { members: { kind: "members" } }`.
The config helper `members()` from `patchy/config` produces the same declaration.
Its alias is fixed; it needs no source id, revision stamp or local fixture.
Generation adds the `patchy-members` skill and `ctx.members` in queries,
mutations and actions. Without the declaration there is no typed directory
client.

`list({ cursor? }?)` and `search(text, { cursor? }?)` return candidate pages
of 50 as `{ rows, cursor }`. Search is a case-insensitive prefix of full name
or email, not fuzzy or surname search. `get(id)` and `getMany(ids)` resolve
`{ id, name, email, admin, active }`, including deactivated users, and the
company's guests with `guest: true`. A guest carries their email only in a
patch currently shared with them, and is active there while their account is;
elsewhere they resolve by name, inactive, with an empty email. Unknown ids and everyone else at other
companies resolve to null. `getMany` accepts at most 1,000 ids and preserves
input order and duplicates. Candidates are active company users and the
patch's active guests.

Only queries track directory dependencies, so a subscribed query reading the
directory reruns on joins, deactivation, profile changes and guest grants
starting or ending. Directory reads
come from the platform database, outside a query's company-database snapshot.
A page's direct directory call is refused `server_required`, and a lower-tier
document of a patch serving tier 2 still gets only `me`.

`t.member()` is a table column storing a string user id. It supports `.optional()`
but refuses `.default()`; supply an eligible user id explicitly on insert.
Inserts and changed assignments require a current candidate or fail with
`invalid_row`; an unchanged deactivated id
passes. Deactivation never rewrites stored rows. Eligibility is checked on
arrival, not at transaction commit. Resolve a page's distinct owners once with
`getMany`. Use `t.text()` for handler id arguments; `t.member()` is not a handler
schema, while `t.row()` includes member columns.

Both dev listeners list the same two active candidates: the machine token's
user and the fixture colleague. Dev never imports the real company directory
or simulates authority changes. `patchy remove members` refuses while a
configured member column exists. Successful removal removes the typed client
and member skill, without changing users or stored ids.

## Commands

### Discovery

`patchy list` runs anywhere with the saved login and normal instance overrides.
It is not a repo command and never reads `patchy.json`, even inside a patch repo.
Use the pinned `pnpm patchy` there; pass `--api-url` when discovery should target
an instance other than the normally resolved one.

| command                                          | behaviour                                                                                                                                             | `--json` success                                                                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `patchy list` or `patchy list patches`           | Lists patches grouped Yours, Company, then Connections. Both forms include connections.                                                               | `{ patches, connections }`, merged from `GET /api/patches` and `GET /api/connections`.                              |
| `patchy list <patch>`                            | Prints the patch row, full description, cumulative Tables and Stores, then Reads across retained versions, with declaration hints or refusal reasons. | Patch detail wire body with `inventory` and `reads`.                                                                |
| `patchy list <patch> <primitive>`                | Describes one table or file store, never rows or file contents.                                                                                       | Primitive detail wire body with `kind`, `name`, `description`, `shared`, `schemaRevision`, `columns` and `indexes`. |
| `patchy list connections [--all]`                | Lists company connections of every integration and their state; `--all` also shows offered integrations.                                              | Connections wire body `{ connections, offered? }`.                                                                  |
| `patchy list connections <integration>/<handle>` | Prints the current immutable metadata snapshot with its revision and `takenAt`. A bare handle names the only connection with it.                      | Connection detail wire body `{ integration, handle, description, status, snapshot }`.                               |

Every level accepts `--json`; success has no added `ok` wrapper. Filter JSON
locally when choosing candidates by description. Flags apply only at these levels:

- `--state live|retired|all` defaults to `live`. It filters patches at the top
  level and governs patch resolution at both detail levels. `all` includes
  deleted patches not yet reclaimed, including those past `purgeAt` awaiting the sweep.
- `--mine` applies only to `list` and `list patches`, restricting their patches.
- `--all` applies only to `list connections`, not one connection's detail.
  Patch flags do not apply to connections. A flag at the wrong level is a
  local error, exit 1.

Patch rows lead with the canonical id, then name, state, owner, current version
such as `v7`, and the description's first line or `(no description)`. Deactivated
owners carry `· deactivated`; deleted patches show `deleted · gone in N days`
from the server's `purgeAt`. A null inventory prints `Tables: unavailable`,
not an empty inventory. A null connection snapshot is unavailable, not an empty
database. Table detail includes each column's kind, optionality, explicit default
including `null`, ref target, indexes with `unique`, sharing and schema revision.

Find candidates with `list`, inspect their tables, stores and reads with
`list <patch>`, then inspect a resource with `list <patch> <table-or-store>`.
Choose only entries marked `declarable: true` and carry the canonical patch id
into `patchy add shared-table <patchId>/<table>` or
`patchy add shared-store <patchId>/<store>`. Unshared entries name the owner;
retired or deleted sources must be restored.
Agents branch on `declarable`, `reason`, a connection's `paused` and a role's `kind`, not the human `hint`.
A `paused` IMAP connection's server refused its password, which the pages call Needs
attention: every call fails `auth_failed` until an admin's Test or Replace password, so `list
connections` says so instead of an add hint.
A model role is listed only by an instance whose Models switch is on, with its `kind`,
`decision` or `text`, printed after its state (`connected · decision role`). Paused, or on a
model provider that is paused, it is disconnected, and its hint says which and that an admin
resumes it at `/settings/integrations/models`; no answer names the provider. The CLI names the
integrations it decodes on a connection's detail, and an instance answers a role's detail only
to a CLI that names `models`.

Names and canonical ids are accepted; a pasted URL resolves by its final path
segment. Names resolve only non-deleted patches. A deleted patch needs its id
and `--state all` at both detail levels. A resolved patch outside the requested
state is the API's `wrong_state` refusal, exit 2: a retired patch says
`retired; pass --state retired`, a deleted patch says
`deleted; pass --state all`, and a live patch needs `--state live` or `all`.
In JSON, `wrong_state` carries the actual `state` beside `code`.
Only patches the credential can open appear. "No match" means "none you can use";
check `list --state retired` before concluding a tool does not exist.

### Patch repo commands

Use the instance-installed CLI outside a repo and the pinned `pnpm patchy` inside.
The private package is not available as `npx patchy@latest`; use the
instance's release tarball as described above.

| command                                                                                                                                                                                                                                                                                                                                                                                                                                              | behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `--json` success                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `patchy init [dir] [--tier 1\|2] [--purpose <text>]`                                                                                                                                                                                                                                                                                                                                                                                                 | Authenticates first, prints instance and identity, refuses a CLI whose release differs from the instance's, then installs the release and generates a new repo. Tier 1 is the default; tier 2 adds handlers and its managed engine pin. An initialized target is refused.                                                                                                                                                                                                                            | `{ ok, dir, release, tier, generated, skills, installed }`                                                              |
| `patchy refresh`                                                                                                                                                                                                                                                                                                                                                                                                                                     | Reconciles managed pins and generated files with the release and tier as one transaction, installing and re-executing a new CLI as needed, then brings this machine's global CLI and skill to the release.                                                                                                                                                                                                                                                                                           | `{ ok, release: { from, to }, changed: { pin, generated, skills, fixtures }, globalCli?, addedCapabilities, warnings }` |
| `patchy pull <patch> [dir] [--version <n>] [--state live\|retired\|all]`                                                                                                                                                                                                                                                                                                                                                                             | Copies the repo snapshot of a patch's served version, or `--version`, into a new folder (`./<name>` by default), stamps `patchy.json` with this instance, the patch, the version and the cloud description, then refreshes it, so `pnpm patchy dev` runs there. Any member who can open the patch may pull; only its owner publishes. A patch that isn't live, or a failed install or generation, keeps the files and warns how to finish. A page published from one HTML file arrives as that file. | `{ ok, dir, patchId, name, state, versionNumber, kind, files, owner, mine, setUp, release?, warnings }`                 |
| `patchy add postgres/<handle> [--as <alias>]`, `patchy add posthog/<handle> [--as <alias>]`, `patchy add pidgeon/<handle> [--as <alias>]`, `patchy add attio/<handle> [--as <alias>]`, `patchy add imap/<handle> [--as <alias>]`, `patchy add github/<handle> [--as <alias>]`, `patchy add models/<handle> [--as <alias>]`, `patchy add shared-table <patchId>/<table> [--as <alias>]` or `patchy add shared-store <patchId>/<store> [--as <alias>]` | Inserts one literal declaration into `uses` as one source edit, without changing imports, then generates client, context, missing fixture (none for PostHog, Pidgeon, Attio, IMAP, GitHub or Models) and skill. An uneditable block names its source line and the declaration to add manually.                                                                                                                                                                                                       | `{ ok, alias, declaration, generated, skills, addedCapabilities, warnings }`                                            |
| `patchy add notion/<handle> [--as <alias>]`                                                                                                                                                                                                                                                                                                                                                                                                          | Declares the Tier 2 Notion connection in `uses`, then generates its typed client, its data sources and properties under `patchy/_generated/context/`, and the `patchy-notion` skill. No fixture: dev reads the real workspace.                                                                                                                                                                                                                                                                       | `{ ok, alias, declaration, generated, skills, addedCapabilities, warnings }`                                            |
| `patchy add members`                                                                                                                                                                                                                                                                                                                                                                                                                                 | Adds the fixed `members` declaration, typed client and `patchy-members` skill. No id, revision stamp or fixture.                                                                                                                                                                                                                                                                                                                                                                                     | `{ ok, alias: "members", declaration: { kind: "members" }, generated, skills, addedCapabilities, warnings }`            |
| `patchy remove <alias>`                                                                                                                                                                                                                                                                                                                                                                                                                              | Reverses the declaration and generated output; removes an unused declaration skill. Leaves any fixture. Refuses `remove members` while a configured `t.member()` column exists.                                                                                                                                                                                                                                                                                                                      | `{ ok, alias, removed, addedCapabilities, warnings }`                                                                   |

`patchy add postgres`, `patchy add posthog`, `patchy add pidgeon`, `patchy add attio`, `patchy add imap`, `patchy add github`, `patchy add notion` or `patchy add models` selects that integration's sole connected
connection; with several it lists copy-ready choices from `list connections` and stops.
With none, it names `/settings/integrations`.

`patchy add models/<handle> [--as <alias>]` declares a model role an instance with Models on
lists, as `{ kind: "models", handle }`, and generates its typed client: `decide` for a decision
role, `generate` for a text role, and installs the `patchy-models` skill. A role that isn't listed is refused as any connection is
(`connection_not_connected`, exit 2). One that is listed but paused, or on a paused provider,
says which with its listing's hint, as does bare `patchy add models` when the company's only role
it lists is stopped; nothing is written.
The default connection alias camel-cases the handle's hyphens; a shared table or
store alias defaults to its resource name. `--as` overrides the default.

Initialization and pull require an empty or new target directory and an existing parent.
Without `--purpose`, it asks only at an interactive human terminal; agent, JSON
and non-terminal invocations must supply the flag:

```sh
patchy init ./team-notes --tier 1 --purpose "Track our team's notes" --json
# Inside ./team-notes:
pnpm patchy list connections
pnpm patchy add postgres/warehouse --as sales
pnpm patchy refresh --json
pnpm typecheck
pnpm patchy remove sales --json
```

Use tier 1 by default. Choose tier 2 when the tool needs enforced rules, atomic
multi-row writes or server-side work. Live sync and sequential operations are
already available on tier 1. To start on tier 2:

```sh
patchy init ./team-approvals --tier 2 --purpose "Approve team requests with enforced rules" --json
```

Tier 2 adds a starter handler module in `server/`, config-bound builders in
`patchy/_generated/server.ts`, and `patchy-server` alongside `patchy-preact` and
`patchy-loop`. Its page uses generated server query and mutation calls.
The release's exact `workerd` pin installs with scripts disabled; execution
spawns its platform package's binary, not a postinstall-created wrapper. Publish
and `patchy dev` run the repo's own pinned `workerd`, so a `patchy` installed
outside the repo builds tier 2 as the pinned `pnpm patchy` does.

Use actual connection names from `list connections`; inspect one with
`list connections <integration>/<handle>`, such as `postgres/warehouse`. Shared-table targets come from the discovery
chain above, using the response's canonical patch id.
Connecting, resuming and replacing a connection belong to an admin's browser at
`/settings/integrations`; no CLI command accepts a
connection string. A shared source must be openable; restore its access with its
owner or correct the declaration. With no publishing key, non-interactive init
exits 1 with `Run: patchy login` before laying down files. A company with no
connections still gets the core skills and empty `uses`.

The generated repo includes:

```text
patchy.config.ts              definitions and uses declarations
patchy.json                   instance, patch description and sync stamp; optional patch id
package.json, pnpm-lock.yaml   managed pins; install already ran with scripts disabled
index.html, src/main.tsx, src/App.tsx  tiers 1 and 2 Preact page
src/styles.css                the page's layout: a centred main column, after the look
server/                       tier 2 starter handlers
vite.config.ts, tsconfig.json  single-file build, JSX settings, typechecking
.oxlintrc.json                tiers 1 and 2 import and hooks lint
helpers/                      company-owned helpers
AGENTS.md, CLAUDE.md            purpose, layout, skills, index; @AGENTS.md
patchy/_generated/             README, index, client, manifest, context, look.css; logo.svg when the look has one; server.ts on tier 2
.agents/skills/patchy-*/       core, look, page, tier-driven and declaration-driven skills
fixtures/                     postgres-<handle>.sql, shared-<alias>.sql or shared-<alias>/README.md
.gitignore                    excludes .patchy/, node_modules/, dist/
```

`AGENTS.md` is written once, says install already ran, points at the generated
index, and describes the `src/` page and `server/` handler split for either tier.
It points to the release-bound `patchy-loop` skill for how to exercise the
configured tier, so refresh can update that workflow without rewriting `AGENTS.md`.
The repo typechecks without added setup, and `pnpm patchy --help` runs its pinned
copy. Commands run `patchy.config.ts` with Node's built-in type stripping, so the
config uses erasable TypeScript only: no `enum`, `namespace` or constructor
parameter properties. `pnpm patchy dev` supports tiers 1 and 2, each with both
viewer mounts; tier 2 runs handlers against invented local data.

To move between tiers, edit `tier` in `patchy.config.ts`, then run `pnpm patchy refresh`.

- Moving to tier 2 adds the `workerd` pin, generated `server.ts` and
  `patchy-server` skill. Create `server/` handlers and run `pnpm typecheck`;
  its errors identify the direct resource calls to move out of the page.
  Publish with `--share company` if the patch is public.
- Moving to tier 1 removes those managed parts. Remove `server/`, refresh and
  run `pnpm typecheck`; its errors identify every `patchy.server.*` call to
  rewrite. Handler-enforced rules and multi-operation transactions do not carry over.
  Serving a tier 1 version through publish or rollback permits public sharing
  again; local config alone does not.

Refresh does not migrate source, rewrite agent instructions or change the
patch id. Existing patch data stays in place in either direction.

`init --purpose` writes the initial description to `patchy.json` and the purpose
to `AGENTS.md`. They are independent after initialization. Descriptions are one
paragraph, at most 500 Unicode code points after trimming and collapsing
whitespace, with no control characters. An overlong purpose reports its count
and the bound; the interactive prompt asks again.

`patchy.json` is `{ instance, patch?, description, descriptionSyncedAt? }`.
Edit `description` there, front-loading what the tool does. Repo publish requires
nonempty text and reports `invalid_manifest` if it is missing or invalid.
The manifest carries that text; a successful publish records the returned
`descriptionUpdatedAt` as `descriptionSyncedAt`.

At `refresh`, a new `dev` start and `publish`, a newer cloud description stamp
pulls the cloud text into `patchy.json` and records the stamp. When the text
differs, the notice says "The description was changed in the portal to '…';
check it" and quotes the replaced local text; a moved stamp over the same text
is recorded without one. Publish sends the pulled text. A local edit does not
change the stamp, so it is kept unless the cloud has changed too.

Those three commands also compare executed table and store definitions against
`patchy/_generated/manifest.json`. A changed definition with byte-identical
description produces a reminder to check that text. New definitions and changes
to both definition and description do not. Writing an omitted boolean default
as `false` does not change the definition. Notices do not block the command;
JSON includes them in `warnings`, including in the failure document if a later
step fails. Text mode prints those notices before the error.

Managed generation writes are exactly the `patchy` package pin and tier 2's
`workerd` pin, `patchy/_generated/`, `.agents/skills/patchy-*/`, missing fixture
stubs, the lockfile through install, the `workerd` entry under `allowBuilds` in
`pnpm-workspace.yaml`, and one `uses` edit for add/remove. pnpm 11
locks a tarball already in its store without an integrity and later refuses that
entry, so init and refresh write the release's integrity from `GET /api/release`
into the `patchy` entry. pnpm 12 fails `install`, `add` and `remove` when it
ignores a build script, and Patchy runs workerd's platform binary directly, so
init and refresh add `workerd: false` under `allowBuilds` in
`pnpm-workspace.yaml`, unless the repo already chose for workerd, through
aliases or merge keys too. They edit only plain layouts: one document with LF
or CRLF line breaks whose block mapping starts at column 0, with no anchors,
aliases, merge keys, `?` keys, tags or document markers, and `allowBuilds`
absent, or a block or one-line flow mapping whose keys are all scalars. Any
other file is left byte for byte, and refresh warns
with the line to add: `allowBuilds: { workerd: false }`, or `workerd: false`
under the existing `allowBuilds`. The installed release does both, so an older
CLI's refresh does too. A failed install relays pnpm's reason:
pnpm 11's first `ERR_PNPM_` line, or pnpm 12's error code and causes.
Refresh alone updates the pins and generated server module list after init;
dev and publish do not repair them. It removes stale generated context files.
The CLI writes `manifest.json` from local config execution; the server never
returns that file. Server paths are checked against the managed roots. Existing
fixtures, app source and agent instructions are not overwritten.
Deleting `.patchy/` destroys local rows and files.
Generation returns typed declaration metadata for the local runtime alongside
the managed files; full snapshots are not written into `patchy/_generated/`.
Description sync separately updates `patchy.json`; the pulled text remains
there if a later generation or build step fails, with its notice in the failure.

Refresh fetches one release, reconciles the pins with the release and tier,
installs as needed, re-execs that CLI for generation and the toolchain check,
then stages and activates the set. Failure leaves the old managed set intact.
Refresh, add, remove and dev start take `.patchy/refresh-lock`, which records
its owner process; a second command refuses while that owner is alive. A run
killed outright (SIGKILL, a closed terminal) can leave a mix of old and new
managed files, its lock and its `.patchy/refresh-*` transaction directory. The
next command reclaims the lock once its owner is gone. The next refresh
regenerates every managed root, reinstalls even when the pins match, then
removes the dead run's directory; dev start leaves it for that refresh. A lock
with no owner the CLI can identify is never reclaimed: the refusal names it,
and it can be removed by hand only when no other patchy command is running.
Skills are sticky: refresh re-fetches every present skill and adds any the
config implies.
`patchy-server` is the sole tier-keyed exception, removed below tier 2.
`patchy-members` follows the members declaration and is removed when it is absent.
A present skill the release doesn't ship, as after a rollback past the release
that added it, is removed by refresh and a new dev start, which name each skill
they remove in `warnings`.
Edit definitions, declarations and invented fixtures; never hand-edit generated
clients, stamps or project skills. Module additions, removals and renames need
refresh before publishing; a stale module list is `stale_generated`.
`changed.pin` in refresh's JSON is true when either managed pin changes,
including adding or removing `workerd`; rollback restores both pins and their
installation if the transaction fails.

Refresh announces new SDK capabilities in text and `addedCapabilities` in JSON,
including where each runs and its limits. Entries have
`{ id, group, name, entrypoints, runs, limits }`. Generation stores the release
catalogue in `patchy/_generated/index.json` and renders it into `patchy-loop`,
grouped Core, Primitives, Integrations and Helpers. An older repo without this
inventory receives the current catalogue once; repeating refresh returns `[]`.
A refresh that moves the repo across releases also lists, in `warnings`, each
change those releases record as able to make an existing patch build or behave
differently, oldest first, as `Changed in <version>: …`. The release refresh
installs lists them from its What's new releases, comparing the repo's last
generation, so a refresh run by an older pinned CLI lists them too.
The `patchy-preact` project skill is included on tiers 1 and 2.

Last, refresh brings this machine's global CLI and skill to the release, so a
machine that works in existing repos doesn't keep an old global skill. It acts
only when `PATCHY_STATE_DIR` is unset, whatever it would point at, the instance
doesn't come from a worktree's `.local/dev/env`, and the instance saved in
`~/.patchy` is the repo's, compared as `instance_mismatch` compares them: a dev
environment, eval or trial has its own state dir, dev env or home and never
reaches a person's. A `patchy` package under `~/.patchy/cli` older than the
release, by version, is updated by the instance's `/install.mjs`, downloaded to
a temporary folder and run by the current Node with `--release <release>`; no
shell reads the instance address. The download must be a 200 of at most 1 MiB,
within 30 seconds. A same-version rebuild is not older, and nothing is
downgraded: the installer refuses a release the instance moved to after refresh
read it. JSON gains `globalCli: { from, to, skill }`, with the updated
`SKILL.md`, and text says the same in one line, only once `~/.patchy/cli` holds
the release. When the download is outside those bounds, the installer stops, or
it finishes leaving another version, refresh still succeeds with a warning
holding the reason and the install line. A global skill
with no `~/.patchy/cli`, left by an install from before the installer kept the
CLI there, is a warning with the install line; after it runs once, refreshes
keep both current. A defect in this step is silent or a warning; only
interruption stops it. `add`, `remove` and `pull` never do this, and the
installed release's child processes don't either, so it happens once per
refresh. It runs from the first refresh that starts on a pinned CLI that has
it: `pnpm patchy refresh` starts on the repo's pin, so a refresh from an older
pin moves the repo without checking, and the next refresh checks.

### Builder-owned toolchain

Vite, `vite-plugin-singlefile`, TypeScript and `@types/*` belong to the builder.
Init writes caret ranges; refresh never edits those keys or adds overrides.
`workerd` is the only other managed pin, present exactly on tier 2.
`GET /api/release` reports `toolchain`, with a `testedAgainst` version and
`accepted` range for each scaffold dependency.

Dev and publish inspect the Vite and single-file plugin they actually load,
including a plugin resolved from a shared config. An unsupported version exits
1 with `kind: "local"` and `code: "toolchain_unsupported"`, naming the loaded
version, accepted range and upgrade command. For this release:

```sh
pnpm add --save-dev 'vite@^8.3.0' 'vite-plugin-singlefile@^2.3.3'
```

Publish also refuses a TypeScript outside its accepted range, before it syncs the
description or runs anything: patches publish on TypeScript 7. The refusal names
the upgrade, `pnpm add --save-dev 'typescript@^7.0.2'`, and points at the
`patchy-loop` skill, which lists the accepted ranges and the move from ESLint,
which can't run beside TypeScript 7, to Oxlint. Dev and refresh only warn about it.

Refresh reports required upgrades in text and JSON `warnings`, but leaves
the upgrade to the builder. The release refresh installs runs the check and
names them, so a repo refreshed by an older pinned CLI hears them too.
`release_mismatch` still checks the Patchy pin, CLI and runtime; toolchain
support is a separate check.

Version checks run inside Vite's normal build lifecycle, preserving its
`NODE_ENV` initialization and `.env` precedence. Dev retains the builder's
logging configuration. Publish suppresses native progress output and keeps
warnings and errors off the CLI's JSON stdout.

### `patchy dev [--foreground]`

Start this repo's local runtime, detached and idempotent. Exit 0 means the
runtime and first single-file build are healthy; output contains the local
page URL, `colleagueUrl` and `guestUrl` for tiers 1 and 2, log path and `pnpm patchy dev stop --api-url ...` command, using the
repo's pinned CLI. A second start joins the same daemon without a key, a
request to the instance or a release check, so it pulls nothing from Patchy:
JSON reports `joined: true`, where the start that created the session reports
`false`, and text adds a line saying so. `patchy refresh` brings look and
description changes into the repo while a session runs, and the session's
build-watch serves a new look without a restart. Start and status report the session's saved release and full
`/api/me` identity, not the current login or a newer release.

New starts resolve a key, check the pin/CLI/installed runtime release, then
authenticate `/api/me` and bind the viewer to the machine token's user. They pull
published inventory if `patchy.json` has an id and regenerate declarations. The production shell,
CSP, sandbox, broker and runtime admission are reused without Clerk or the
production runtime log store. The primary URL uses the machine token's user;
the colleague URL has a distinct origin and a fixed non-admin viewer in the
same company, and the guest URL another, as the patch's guest from another
company, with no agent door. All three share local tables, files, fixtures and
subscriptions.
No connection keyring is loaded.

`patchy dev` runs the same handler engine and callback path as production.
It does not reproduce production scheduling, operating capacity or containment. A handler
that spins forever times out, and a health check restarts the dev engine, which
can interrupt other calls in flight. Contract limits (including result sizes,
deadlines and registry limits) still apply; production operating capacity does
not. Local PGlite results are not evidence for hosted `busy` or `write_conflict`
behavior.

`dev.log` records each settled call's viewer, handler, outcome and milliseconds,
plus `ctx.log` output. Handler failures include their original message and stack
locally; browsers still receive the normal redacted error. A daemon started with
`--json` writes full wide-event JSON and invocation records to the log. Simulated
integration writes also emit `{ type: "simulated", integration, viewerId, connection, operation, summary }`;
`integration` is the integration key, such as `"pidgeon"`. There are
no local runtime log rows or PostHog event delivery; the instance logs PostHog dev
reads as Dev calls on the connection's page.

Vite runs in build-watch mode, not as an unrestricted dev server. A successful
`src/` rebuild atomically swaps the single-file page and reloads the whole shell.
A `server/` or `agent/` edit rebuilds and atomically rebinds its bundle and
descriptors without reloading the browser. New modules and agent files are
discovered automatically; `dev.log` tells you to run `patchy refresh` for a new
module's types, and agent files need none. In-flight calls and their nested calls
finish on their original binding. Existing subscriptions rerun on the new one,
discarding results that cross the swap; removed handlers or incompatible arguments
end that subscription permanently. Failed builds keep the last good binding or
page and log the error. Config and fixture changes need `dev stop` followed by `dev`.

| command      | behaviour                                                                                      | `--json` success                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `dev`        | Start, or join a healthy session with `joined: true`.                                          | `{ ok, healthy: true, joined, url, colleagueUrl?, guestUrl?, logPath, stop, pid, release, identity, warnings }` |
| `dev status` | Inspect; exits 1 with `not_running` unless healthy.                                            | `{ ok, healthy: true, url, colleagueUrl?, guestUrl?, logPath, stop, pid, release, identity, warnings }`         |
| `dev stop`   | Stop this repo and instance, keeping local data. Stale process identities are never signalled. | `{ ok, healthy: false, reset: false }`                                                                          |
| `dev logs`   | Print the dev log.                                                                             | `{ ok, log, text }`                                                                                             |
| `dev reset`  | Stop and wipe disposable local state. Published resources are unchanged; run `dev` afterwards. | `{ ok, healthy: false, reset: true }`                                                                           |
| `dev agent`  | Call the running binding's agent tools as people's agents do; see below.                       | `open_patch`'s answer, or `{ result, version }`                                                                 |

`--foreground` waits and streams logs; Ctrl-C stops a session it started.
Joining an existing session leaves it running on interruption. Under `--json`
only the readiness document is printed; use `dev logs --json` to read logs.

### `patchy dev agent [<tool>] [<json>|-] [--colleague]`

Tries a tier 2 repo's agent tools against the running `patchy dev` session, the
way Patchy MCP's door calls them, before anything is published. With no tool it
prints what `open_patch` would answer: the patch's name, description and owner,
its dev URL as the address, and each tool with its kind, description, argument
and result schemas and declared refusals. With a tool it calls it with the JSON
object given, read from stdin with `-`, or `{}` when omitted.

The call goes through Runtime's agent invocation as the primary dev viewer, or
as the dev colleague with `--colleague`, and handler code sees `ctx.agent` as
`{ name: "patchy dev" }`. A query or read-only action is a read and anything else
a change. Each change gets a fresh change key; a mutation's is its mutation key,
which the daemon keeps when it retries an `unknown_outcome`, so the retry writes
once. An action is never retried, and running the command again is a new change;
there is no `--key`. Pages open on the dev URLs update live, and `dev.log` shows
the call's viewer as `<viewer> via patchy dev`. The company's agent access switch
doesn't apply here, and the daemon serves no MCP endpoint.

Answers take the door's shapes. Text output is the answer as indented JSON,
then a line naming the server build that answered: builds count from 1 for the
session, as `dev.log`'s `Server build N ready` lines do, and a call's `version` is
its build. When the latest rebuild failed, the line says the last good build
answered instead; under `--json` that line rides in `warnings`, and without it the
newest build answered.

| exit | when                                                                                                                                                                                                                      | `--json`                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 0    | a result                                                                                                                                                                                                                  | stdout: `open_patch`'s answer or `{ result, version }`, adding `warnings` when the last good build answered |
| 2    | any refusal the door would give: the patch's own, `unknown_tool`, `invalid_args`, `too_large` for a call over the door's body cap or a read over 100,000 characters, or Patchy's runtime refusal such as `handler_failed` | stderr: `{ ok: false, error, kind: "rejected", code, from, details?, retryAfterSeconds?, warnings? }`       |
| 1    | dev not running or unhealthy (`not_running`), not tier 2 or no agent tools (`no_agent_tools`), arguments that aren't one JSON object                                                                                      | stderr: the usual failure document                                                                          |
| 3    | a started call got no usable answer, so it may have run; read `dev logs` before calling it again                                                                                                                          | stderr: the usual failure document, `kind: "unreachable"`                                                   |
| 130  | interrupted                                                                                                                                                                                                               |                                                                                                             |

Local state lives in `.patchy/dev/<instance-hash>/`, including the daemon
record with its release and authenticated identity, log, PGlite data and
filesystem content. Incomplete or malformed daemon records are refused and
left untouched; they are never filled in from the current login. Process birth
time prevents a stale record from signalling a reused PID. Before the first publish,
every schema change recreates local rows/files. After publishing, the inventory
is the baseline: compatible additions preserve rows, and a forbidden retype
returns the same `not_additive` message as publish. A conflicting unpublished
local-only definition may be recreated; it never becomes the baseline.
Fresh or reset state fetches and materialises that full inventory before applying the current
manifest. Omitted published columns and indexes remain in the local schema,
including unique constraints; omission does not relax writes.

Each Postgres declaration needs `fixtures/postgres-<handle>.sql`; aliases of
one connection share its PGlite. PostHog, Pidgeon, Attio, IMAP and GitHub declarations need no
fixture: dev reads the real project, inbox, workspace, mailbox or repositories through the instance's
dev read door as the key's person, for either viewer (ADR-0013). An Attio read
carries the snapshot revision the repo was generated from. The key reaches the daemon on stdin only
when such a declaration exists, never argv, the environment, state files or
`dev.log`, and never workerd. A refused key fails `access_denied` naming
`patchy login` and a dev restart; an unreachable instance fails `source_unavailable`
and the rest of dev keeps working. Pidgeon's sends, replies and triage and Notion's writes never leave
the daemon: each is checked as the host checks it, answered with ids starting
`dev_`, and written to `dev.log` with its recipients and subject. Simulation checks
the generated snapshot's access as of dev start. Restart dev after an admin changes
access; lowering access while dev runs can make a published call refuse even
when simulation succeeds.
A model role declaration needs no fixture either: dev sends each `decide` and `generate` to the
instance's dev model door, which makes the call for real on the role's provider with the
company's key, as the key's person, for either viewer, after the same checks a published call
gets (ADR-0013). Each person has `models.dev.calls.daily` such calls a UTC day and
`models.dev.calls.perMinute` a minute; past either the call is refused `rate_limited` with that
`limitId`, and their messages say which and when to try again. A refusal says in
`details.sent` whether anything reached the provider; it has no `sent` when that is unknown: the
instance couldn't be reached, answered outside its wire, redirected the call, which dev never
follows, or refused it in a way something in front of the instance could have, or hadn't answered
by the action's deadline, so the call may have been sent and charged, and calling again can charge
again. A call
with less than `models.send.floor` of its action left is refused `timeout` before it is sent.
Shared tables need `fixtures/shared-<alias>.sql`
and use cumulative source definitions, including retained ref targets whose
declaration was omitted from the source's current manifest. Missing files fail naming the
file, rather than silently generating an empty replacement. Invent the fixture
rows; dev fetches metadata only, never production rows, bytes or credentials,
apart from those PostHog reads.
Tier 2 handlers read these fixtures through `ctx.shared` and `ctx.connections`
using the same callback operations as hosted execution.

Shared stores need `fixtures/shared-<alias>/`. Refresh creates a missing
directory with a README naming the source store; it leaves an existing directory
untouched, even if its README was removed. Put invented files in it. Dev loads
bytes recursively at startup, keeps relative filenames, and skips the directory's
README. Dev infers content types from extensions, ignoring case: `svg`, `png`,
`jpg`, `jpeg`, `gif`, `webp`, `pdf`, `txt`, `csv`, `json` and `html`. Other extensions
or no extension use `application/octet-stream`; bytes are not inspected or changed.
Each start clears and reloads that source store, so deleting a fixture file removes
it from the next session. Edit fixtures and restart dev to change a source locally.
Dev does not simulate source authority changes.

### `patchy login [--complete [code]] [--wait <seconds>] [--setup <link>]`

Log this machine in to the resolved instance. Start sends this machine's
hostname as the name hint, plus the saved login key's id on re-login.
`--setup <link>` comes from the login command `/llms.txt` prints for a person's
setup line; it lets their Final step panel follow this login. A rerun with a
different link starts a new login instead of resuming the pending one.
An agent rerun with a pending login polls once rather than creating another code: it returns
`pending`, `logged_in`, or the instance's terminal refusal, not a new handoff.
The original URL and code remain valid until answered or expired.
`--api-url <url>` also saves the instance choice. The returned `next` retains
that flag, since a worktree's dev env or `PATCHY_API_URL` outranks saved config.
Keep the flag on later publishes when overriding those sources.

```sh
patchy login --api-url https://pages.example.com --json
# Relay verificationUrl and userCode, then run next with --json added:
patchy login --complete XXXX-XXXX --api-url 'https://pages.example.com' --json
# Continue only when status is "logged_in"; then check the publishing identity:
patchy whoami --api-url https://pages.example.com --json
patchy publish ./plan.html --api-url https://pages.example.com --json
```

Use the returned code, not the placeholder. The person opens the URL in their
own browser, signs in with Google or an emailed code if needed,
and checks the email on create-or-join if this is their first sign-in. They
join an invited company or, with no invitation, create one with a name and
handle, then return to the confirmation page. If the email is wrong, use
**Not you? Sign out** instead of creating a company under the wrong account.
They check the code, company and email, name the machine, and confirm;
**Deny** cancels a login they did not request or no longer want.

The poll mints the publishing key after confirmation; the CLI saves it locally
and never prints it. It works for 90 days or 30 idle days, whichever comes
first; disconnect this computer on **Your agents** at `/agents`. Re-login with a saved
login key for the same user inherits its name and replaces it when the terminal
completes, without changing ownership of any patches. Keys from `auth set`,
the environment or the dev seed are not named as predecessors.

Before publishing, `whoami` verifies which user, company and machine the
credential chain actually selects. In particular, `PATCHY_API_TOKEN` still
overrides a successful saved login; resolve an unintended override before publishing.

Login blocks only when stdin is a terminal, `--json` is absent, and none of
`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CURSOR_AGENT`, `CODEX_SANDBOX`,
`CODEX_SANDBOX_NETWORK_DISABLED`, `GEMINI_CLI`, `OPENCODE`, `CLINE_ACTIVE`,
`AI_AGENT` or `CI` is set. That human path prints the handoff and waits until
the person answers or the code expires. On a new login, every other path prints
the handoff and why it did not wait, then exits 0. An agent relays both the URL
and code, never opens a browser, and follows `next`.

`--complete` uses the pending login; an optional code must match it or the
command exits 1 (`local`), naming the live code. Pass the code as a separate
argument (`--complete XXXX-XXXX`, not `--complete=XXXX-XXXX`).
Polling follows the returned interval, adding five seconds on `slow_down`.
`--wait` bounds polling, including in-flight responses (default 60 seconds);
`--wait 0` instead waits for one poll's answer. An unanswered request at the
deadline is exit 3 (`unreachable`), not a fabricated `pending` answer; the local
login record is retained for the same completion command. A real pending answer
followed by exhaustion of the wait budget is exit 0 and can be resumed with `next`.
Denied, expired and unknown are instance answers, exit 2 (`rejected`); the CLI
polls even if the local expiry has passed. Completion saves the key and machine,
clears the pending login, and prints the user/company receipt returned with the
key. No further identity request is needed. Once a complete response arrives,
the CLI finishes saving it even if local persistence runs past the wait deadline.

When `PATCHY_API_TOKEN` is non-empty, successful login also prints “Login saved. PATCHY_API_TOKEN is still set and takes precedence over this login.” The JSON completion result includes this notice in `warnings` (an empty array without an override).

Under `--json`, exactly one success document is written:

| result        | document                                                                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Handoff       | `{ ok, status: "awaiting_confirmation", verificationUrl, verificationUrlBare, userCode, expiresAt, interval, next, agentNextSteps, notWaitingBecause }` |
| Still waiting | `{ ok, status: "pending", userCode, expiresAt, next, agentNextSteps }`                                                                                  |
| Complete      | `{ ok, status: "logged_in", instanceUrl, company: { handle, name }, user: { email }, machine: { id, name }, credentialsPath, warnings }`                |

`next` is `patchy login --complete <userCode>`, retaining a shell-quoted
`--api-url` when the instance was selected by flag. It does not include `--json`;
append that flag when resuming to receive one of the JSON status documents above.
`agentNextSteps` tells the agent to show the person the URL and code, leave the
browser to them, and run `next`. Neither the publishing key nor the private
device code is in these documents.

### `patchy logout`

Forget the resolved instance's stored credential and pending login first,
then revoke only the key just deleted through `POST /api/logout`. A 401 means
it is already invalid and counts as success. An unreachable instance cannot
undo the local logout: exit 0, with this warning:

> Logged out on this machine, but Patchy couldn't disconnect it. It ends on its own after 30 idle days, or disconnect it now on Your agents.

Logout removes only local stored credentials. Inside a worktree it says
_This worktree's dev instance still publishes with its seeded key_;
`whoami` then names the seeded machine again. With `PATCHY_API_TOKEN` set it
warns that the publishing key from the environment is not its to remove. Neither
that key nor the seed is sent for courtesy revocation. Logout does not sign
the browser out; use **Sign out** in the dashboard's account menu for that.

`--json` prints `{ ok, instanceUrl, revoked, warnings }`. `revoked` is true
when the deleted key was revoked or already invalid; it is false if no
stored key existed or revocation could not be completed. Warnings are in
the document, never on stderr.

### `patchy auth set [--token-stdin] [--api-url <url>]`

Save a machine token you already hold (`source: "auth-set"`), rather than starting a login. The [instance resolution order](#environment-variables) applies, including the dev env. Saving a key for one instance leaves other instances untouched. By default, `auth set` requires a terminal and reads the key from a non-echoing prompt. Pass `--api-url` to also save that base URL. Ordinary first-run publishing uses `patchy login`; this command remains for existing keys, including the dev seed and packed automation.

```sh
patchy auth set --api-url https://pages.example.com
```

For automation that already has a key, the packed workflow saves it through
stdin without putting the token in an argument or output:

<!-- patchy-packed-cli-e2e:start -->

```sh
set +x
: "${PATCHY_SETUP_URL:?Set PATCHY_SETUP_URL to your Patchy Cloud instance}"
: "${PATCHY_SETUP_TOKEN:?Set PATCHY_SETUP_TOKEN to a machine token you already hold}"
printf '%s' "$PATCHY_SETUP_TOKEN" | patchy auth set --token-stdin --api-url "$PATCHY_SETUP_URL"
```

<!-- patchy-packed-cli-e2e:end -->

### `patchy whoami [--api-url <url>]`

Verify the configured credentials against the instance. Prints the user, company, role and machine.

```sh
patchy whoami
# User: Patchy Dev (dev@patchy.local)
# Company: Patchy Dev (patchy-dev)
# Role: admin
# Machine: Dev Machine (tok_dev)
```

`--json` returns `Identity` directly, with no `ok` wrapper:
`{ user: { id, email, name }, company: { id, handle, name }, role, machine: { id, name } }`.
The machine id is its token id. With no key, this command exits 1 (`local`),
`Run: patchy login`; a rejected key is exit 2.

### `patchy status [--api-url <url>]`

Report what the publishing state looks like on this machine for the resolved instance. It is strictly local — it never contacts the instance it names — and it exits `0` whether or not anything is configured, so it answers rather than checks. JSON is its only output format, with or without `--json`.

```sh
patchy status
# {
#   "instanceUrl": "https://pages.example.com",
#   "instanceSource": "config",
#   "hasToken": true,
#   "tokenSource": "login",
#   "stateDir": "/home/you/.patchy",
#   "cliVersion": "0.0.1"
# }
```

`instanceSource` names what selected the URL: `flag`, `dev-env`, `env`, `config`, or `default`. `hasToken` walks the same credential chain as every authenticated command: `PATCHY_API_TOKEN`, stored credential for this instance, then the dev seed. `tokenSource` is `login` or `auth-set` for the selected saved key, or `null` for an environment/dev-env key, an older entry without provenance, or no usable key. The token itself is never printed.

Credentials the probe cannot read — a file in the previous single-instance format,
malformed JSON, an unreadable file, or an invalid entry for this instance — are
reported as `hasToken: false` rather than raised as an error. An environment key
still wins without reading that file. Otherwise, the commands that spend a key
fail closed on it: follow their local-state error rather than repeatedly trying
login or publishing. The probe leaves stored credentials untouched.

This is a picture of local availability, not proof that the instance will accept
a key. Use `whoami` for that. A false result also does not prove no key exists:
one may be in a file the probe could not read.

### `patchy setup [--remove]`

Register the package's bundled global skill with agents. Setup copies the whole
`global-skill` directory, references included, to `~/.patchy/skills/patchy` and
links that copy as `~/.agents/skills/patchy` and `~/.claude/skills/patchy`:
symlinks on macOS and Linux, junctions on Windows. The copy lives outside the
package it came from, so agents keep the skill when that package is replaced or
removed, as when a Node version manager switches away from an npm prefix that
held it. It follows the home directory, not `PATCHY_STATE_DIR`. The installer
runs setup; run it yourself after installing some other way.

Every run replaces the copy with the running release's skill, dropping files
that release no longer ships. The new copy is written to a `.patchy-*` folder
beside the old one and swapped in with two renames, so an agent never reads half
a copy. A run that fails keeps the old copy; if it cannot put it back, its error
names the folder where it is kept. A run killed between the two renames leaves
no copy, both links dangling and that folder behind; running setup or the
install line again recovers.
Setup owns that copy, links to it, and links an earlier release made to a
`patchy` package's `skills/patchy` directory, including a dangling one left by
an npm prefix that is gone. It creates missing links, replaces owned links into
a package and leaves correct ones untouched. It checks the copy and both links
before changing any: a real directory, a file or a link to anything else at an
agent path, or a file or link at the copy's path, is exit 1 with
`code: "skill_conflict"` naming the path, and nothing changes. `--remove`
deletes only the links and copy it owns and warns about anything else it leaves
in place.

```sh
patchy setup --json
# { "ok": true, "linked": ["/home/you/.agents/skills/patchy", "/home/you/.claude/skills/patchy"],
#   "skill": "/home/you/.patchy/skills/patchy/SKILL.md" }
```

`--remove --json` returns `{ ok, removed, warnings }`.

### `patchy validate <file>`

Check an HTML file locally as publish would, without publishing: it must carry every resource it uses and fit the 10 MiB tier 1 cap. Inline script and style and `data:` URLs pass; a `<script src>`, `<link>`, or image, font, CSS `url()` or `@import` from an address is refused, each named. A page over the cap is `too_large`, with a largest-contributor report. Exits non-zero on a refusal; prints warnings otherwise, such as a missing `<title>` or an inline script that calls `window.open()` or navigates with `location`, neither of which works in a patch.

```sh
patchy validate ./plan.html
```

### `patchy publish [file] [--name <name>] [--share company|public|teams] [--team <name-or-id>]… [--patch <patch-id>] [--new] [--description <text>] [--force] [--allow-behind] [--dry-run] [--api-url <url>]`

First recover the pending publish in this mode's instance-scoped attempt directory. Otherwise check the executing CLI release against `GET /api/release`; a different release is `release_mismatch`, exit 1, naming the instance's install line, since rerunning the installer is how a global CLI upgrades. Then check the file as `validate` does, and publish it with a tier 1 manifest, empty `tables`, `files` and `uses`, and no `sdkImports`. File mode never reads `patchy.json`. On success it prints the address, patch ID, tier, version number, provisioned and unused resources, and sharing scope. The JSON response includes `name`, `address`, `scope: "company" | "public"`, `tier`, `schemaRevision`, `provisioned`, `unused` and `warnings`. `publicUrl` equals `address`; the scope, not that field name, controls who may read it.

Without a file, run from the patch repo root. The config supplies its name and
tier; `patchy.json` supplies its instance, description and optional patch id.
A different effective `--api-url`, dev env or `PATCHY_API_URL` fails locally with
`instance_mismatch`, naming both URLs before any HTTP request. Correct the
override rather than removing the patch id or rebinding the repo.
`--share` works in either mode; `--name`, `--patch` and `--new` are file-only.
File publishing accepts `--description <text>`; omitted, the cloud description
stands. Repo mode refuses that flag and points at `patchy.json`.
`--force` accepts an unshare that breaks live dependants. Without it, the instance
returns `has_dependants` with their names and owners. Ask the person you are
working for before forcing.
A repo publish sends `patchy.json`'s `version` as `baseVersion`. When someone has
published a newer version since this copy was pulled or last published, the
instance refuses with `behind`, exit 2, naming that version, who published it and
when. Pull it into a new folder and make the change there, or, once the person
agrees to replace the newer work, publish with `--allow-behind`, which sends no
`baseVersion`. `--force` does not override it; `--allow-behind` is repo-only.
A repo bound to a patch with no `version` in `patchy.json`, last published before
the CLI recorded one, can't be checked, so publish refuses it locally with
`unknown_base_version`, exit 1, before building or sending anything. Pull a fresh
copy with `patchy pull <patch>`, or publish with `--allow-behind` once the person
agrees to replace whatever is live. That publish records a version, so only a
legacy repo's first publish since this check needs the flag. A repo's first
publish, before it names a patch, sends no `baseVersion` and needs no flag.

Repo publish first recovers `.patchy/publish/<instance-hash>/attempt/<key-hash>.json`.
Otherwise it checks the exact pin, executing CLI and installed runtime against
the instance release; executes config; checks generated declarations and server
module names; builds with the repo's Vite toolchain; checks both import graphs;
runs `tsc --noEmit`; and checks the evident tier. Stale generation fails locally
with `stale_generated` before the build; run `patchy refresh`.
A build that cannot resolve imports names the first three, each with the file
that imports it, and counts the rest: a `patchy/_generated/logo.svg` the current
look no longer has, for example. Other build and `tsc` output stays out of the
error.
Leftover files or external resource dependencies fail loudly. Bundle inspection checks
resource completeness: embed resources, inline scripts and styles, and remove
CSS `@import`. It is not a security policy and does not restrict hyperlinks:
fragment, relative and external anchors are navigation, which the runtime sandbox
governs. The local HTML cap is 10 MiB; an excess is `too_large`, with a
largest-contributor report. `server/`, `agent/` or a `uses` declaration below
tier 2 remains `tier_mismatch`, and so does a config still at tier 0: "Tier 0 is
now tier 1. Set `tier: 1` and run `patchy refresh`." A failed repo build never
falls back to a single file.

Tier 2 bundles `server/` into one closed module with no dynamic imports.
The server graph allows `patchy/server`, `patchy/csv`, generated server
helpers and company code. The page imports server modules only as types.
The agent area, `agent/*.ts` one level deep, joins the same module: its files
fold into the module `agent`, so each export is the handler `agent.<export>`,
marked in the manifest as an agent tool that only people's agents may call. A
re-export such as `export { listDeals } from "../server/deals.js"` is one
handler under both names. Nothing generated lists agent files, so the dev
watcher and publish discover them without `refresh`. A name two agent files
export, `server/agent.ts` and a nested `agent/` folder are local
`invalid_manifest`; a page import from `agent/` is `import_refused`. When
`tsconfig.json` leaves out an agent file, dev builds and publish warn that
`pnpm typecheck` skips the agent tools.
`handlers`, `sdkImports` and `shortcutSetting` are recorded in the manifest. The instance inspects
the stored server bytes in a throwaway process; descriptor disagreement, a
top-level throw, an unresolved import or an unfinished initializer is
`invalid_manifest`, exit 2. Local descriptor failures are exit 1. Zero handlers
publishes with a warning.
The agent area check runs in watched dev builds and before sending, and again
on the instance. It refuses an agent tool with no description, `t.upload()` or
`t.fileHandle()` anywhere in a tool's arguments or result, a row naming a table
the patch doesn't define, and tools that don't fit 60 KiB of the 64 KiB
`open_patch` answer people's agents read, measured with rows expanded. Each is
`invalid_manifest` with its fix: exit 1 locally, naming the tool's file, and
exit 2 from the instance, naming the tool. The instance also refuses the
unmarked `agent.*` handlers a hand-rolled `server/agent.ts` publish carries. A failed dev build keeps serving the
last good binding. Publish warns about undescribed top-level tool arguments. A
publish with agent tools adds a line built from the manifest it sent, such as
`Agent tools: addLead (change), listDeals (read). People's agents use these
through Patchy's MCP at <instance>/mcp.`; JSON gains no field, since `handlers`
lists them as `agent.<export>` with their handler `kind`. While the company's
agent access is off, publish warns that no agent can use them yet and that an
admin turns it on at `<instance>/settings/agent-access`. When the patch has guests and the
version would close it to them, such as by declaring a connection an admin set to
block guests, publish still succeeds, exit 0, and a `warnings` entry says why.

Every publish JSON success includes `artifacts.html: { sha256, bytes }`.
Tier 2 adds `artifacts.server: { sha256, bytes }` and
`handlers: [{ name, kind }]`, sorted by name. Recovery persists both bodies.

Repo publish also sends the **repo snapshot**, so the version keeps the repo it
was built from for `patchy pull`. It holds every file except what `.gitignore`
excludes, read as git reads nested `.gitignore` files, and never `.git`,
`node_modules` or `.patchy/` at any depth, `patchy/_generated/`,
`.agents/skills/patchy-*`, `.env`, `.env.*` or `.DS_Store`. Where git's case
sensitivity differs between systems, a file either reading ignores stays out.
`.gitignore` files themselves are always kept, so a pulled copy keeps the same
files at its next publish, and executable files stay executable. Anyone in the company who can open the patch can pull it, so keep
secrets out of the repo. More than 2,000 files or 10 MiB is `too_large`, exit 1,
naming the top-level entries using most of either limit, to add to `.gitignore`;
past 80% of either limit, publish warns, naming them the same way. A `.gitignore` that
leaves out `package.json`, `patchy.json`, `patchy.config.ts`, `index.html` or
`vite.config.ts`, or paths that differ only by case or Unicode form, are
`invalid_manifest`. Symlinks are left out with a warning. The packing happens
before the build, and the JSON success adds `artifacts.repo: { files, bytes }`
and a `Repo:` line in text.

`patchy publish --dry-run` checks the release, TypeScript, version, description
and repo snapshot without building or sending; publish still runs the build. For
what it checks, it refuses as publish does, in publish's order:
`unknown_base_version` unless `--allow-behind` is passed, `release_mismatch` for
an installed release that doesn't match the instance's, `toolchain_unsupported`
for TypeScript the release can't build with, and `invalid_manifest` when
`patchy.json` has no valid description after the sync. Then it measures the
snapshot with publish's exclusions and limits: `patchy.json` counts as the
description sync would leave it, read from the portal as publish reads it and
written nowhere. It reports the snapshot's files and bytes against its limits,
every top-level entry with its files and bytes, those using most of either limit
first, and the near-limit warning, or refuses with the `too_large` document
publish gives when nothing it doesn't check fails first. JSON is `{ ok: true,
dryRun: true, note, repo: { files, bytes, limits: { bytes, files }, entries: [{
path, files, bytes }] }, warnings }`, `note` saying what it checked and a
folder's `path` ending in `/`. It writes nothing. A pending publish stays as it
is for the next publish to recover, and `warnings` says so. These happen only at
publish, so publish can still refuse a repo the dry run passed: running
`patchy.config.ts`, checking the last generated manifest and server list,
finding server and agent code, the tier 2 workerd pin, the build, typecheck, and
the instance's own checks, such as `behind` and `has_dependants`. With a file it
is local, exit 1; `patchy validate` checks a file.

The complete request, owner and local notices are persisted in an atomically
selected attempt directory before sending; recovery retains those notices.
Creates and updates apply the returned patch id, version number and
description sync stamp to `patchy.json`, preserving the stored instance and its spelling. A conflicting
existing patch id or a late instance edit refuses local application and retains
the attempt. A moved repo recovers at its current root, even if its tree or
release changed. Preserve `.patchy/publish/` until recovery succeeds; replacement
credentials must belong to the original user. Restore an unintended target edit
before retrying recovery; a result never rebinds the repo.
Each successful invocation publishes or recovers exactly one version.

```sh
patchy publish ./plan.html
# Publishing to https://pages.example.com (target came from the saved config).
# Published patch
# URL: https://pages.example.com/acme/plan
# Scope: company (signed-in colleagues in your company)
# Patch ID: k7f2m9x1a3b8
# Tier: 1
# Version: 1
# Provisioned tables: none.
# Provisioned columns: none.
# Provisioned indexes: none.
# Provisioned stores: none.
# Unused tables: none.
# Unused columns: none.
# Unused indexes: none.
# Unused stores: none.
```

Credential selection is deterministic: `PATCHY_API_TOKEN` wins, then the token stored for the resolved instance, then the token seeded beside a dev-env URL. A login therefore outranks the seed. With no key, publish exits 1 (`local`), `Run: patchy login`. A rejected credential is reported as-is; the CLI never starts a login or obtains a replacement on your behalf.

Publishing a previously seen file updates the same patch. `--patch <patch-id>` is update-only for a live patch owned by your user, through any of that user's machine tokens. A same-company non-owner receives `not_owner`; a retired or deleted target receives `patch_retired` or `patch_deleted`. These definitive refusals preserve the repo's patch id. Restore the patch or arrange reassignment before publishing; only a gone target requires intentionally creating another patch.

Every patch has an address at `/<company>/<name>` and numbered versions at `/<company>/<name>/~v/<n>`. Set or rename it with `--name quarterly-plan`: 3–32 lowercase letters, digits or hyphens, no leading or trailing hyphen. An explicit collision is `name_taken`; `patches` and `connections` are reserved names. Without `--name`, a create normalises the filename, falls back to `patch` when unusable, and adds `-2`, `-3`, and so on on collision. Republishing keeps its name unless explicitly renamed. The old name redirects with 308 until another patch takes it. Retire and delete reserve the patch's names until the deletion sweep reclaims it.

Before sending, the CLI authenticates the publishing key and saves the whole request, a fresh `publishKey`, the owning user ID, the original file path and cache application context in its instance-scoped state directory. The next `publish` authenticates again and recovers that attempt **before** checking today's file, cache, flags or release. A replacement token for the same owner can recover it; a different user is refused locally without sending the saved content or deleting the attempt. A successful replay updates the original file's cache and exits without another version, even if you passed a different file or `--new`.

Recovery accepts retained receipts from before description or artifact metadata was added.
It validates the receipt before applying its patch identity and clearing the
attempt. Under `--json`, the retained fields are preserved without inventing
`description`, `descriptionUpdatedAt` or `artifacts`. Fresh publishes require
all three fields from the instance.

Authentication failures, throttling, quota refusals, lost replies, server failures and failed cache writes keep the attempt recoverable. A definitive refusal clears it so you can correct the input or target state and start a fresh attempt. The complete [definitive-refusal clearing list in ADR-0004](../../docs/adr/ADR-0004-cli-contract-for-agents.md#definitive-publish-refusals) includes ownership and lifecycle refusals. Keep the state directory and sign in as the original owner when recovering; never discard an attempt merely because its result is unknown. An attempt an older patchy saved for a tier 0 page can't be sent again: the next publish clears it and exits 1, saying to run `patchy list` and publish the page again if it's missing.

Concurrent invocations through the same instance and state directory resend the same persisted attempt rather than replacing it or refusing contention. Each authenticates the attempt's original owner before sending, including an invocation that loses the race to create it. Killing a process leaves the attempt available for recovery. A response clears only its matching publish key, so a stale response cannot remove a newer attempt.
If the selected attempt settles before a competing invocation can read it, that
invocation exits locally asking to run publish again rather than sending its own
unselected payload.

The executing CLI must match the instance release exactly. A local mismatch exits 1 with `kind: "local"` and `code: "release_mismatch"`; an instance mismatch exits 2 with `kind: "rejected"`. Outside a repo, rerun the instance's installer, whose line the message names; inside a repo, run `pnpm patchy refresh`. Repo publishing admits tier 1 and 2 with declared resources; tier 2 production admission requires fleet execution. New local dev starts check the same release; a running session survives upgrades.

File publishing onto a patch with cumulative table or store inventory is still
`has_primitives` (422, exit 2, `rejected`), even if its current version omits
those definitions. Publish that patch from its repo, now supported by this CLI.
For `patch_not_openable`, correct the shared-table declaration or restore source
access. For `connection_not_connected`, an admin resumes it at
`/settings/integrations`; `stale_generated` requires `pnpm patchy refresh`.
Connection secrets belong only in the admin's browser connect or replace form,
never CLI arguments or an agent transcript.

Without `--share`, a new patch is open to the company and an update keeps its audience. `--share company`, `--share public` or `--share teams --team <name>` sets it in any direction while publishing the new version ([Patch audiences](#patch-audiences)):

```sh
patchy publish ./plan.html --share public --json
patchy publish ./plan.html                 # updates content, stays public
patchy publish ./plan.html --share company # updates content, takes it back inside
```

### `patchy share <file> <company|public|teams> [--team <name-or-id>]… [--force]` or `patchy share --patch <patch-id> <company|public|teams> [--team <name-or-id>]… [--force]`

Change an existing patch's sharing without publishing a version, or its [guests](#guests-patchy-share-file---add-email---remove-email-or-user-id-or---list). Name the file it was published from to use the CLI's per-instance cache, or pass `--patch <patch-id>`; one or the other, not both. Only the owner user can change sharing, through any of their machine tokens. Company membership or an admin role alone does not grant that right.

From a published repo, `patchy share company|public|teams` uses `patchy.json` without
a file or `--patch`. An unpublished repo is a local refusal.
`patchy share --share company|public|teams` selects the same audience explicitly.

Sharing a served tier 2 version publicly is `tier2_not_public`, exit 2, through
both the CLI and portal. The instance reads the served version, not local config.
Publishing tier 2 to a public patch requires `patchy publish --share company`.
To roll a public patch back to tier 2, change its scope to company first.
While tier 2 is served, older tier 1 pages get only `me`; other direct operations
are `server_required` until rollback serves tier 1 again. Tier 2 pages always
use their handlers, even after rollback.

```sh
patchy share ./plan.html public
# Changed patch sharing
# URL: https://pages.example.com/acme/plan
# Scope: public (anyone with the link)
# Patch ID: k7f2m9x1a3b8

patchy share --patch k7f2m9x1a3b8 company --json
# {"ok":true,"patchId":"k7f2m9x1a3b8","scope":"company","publicUrl":"https://pages.example.com/acme/plan"}
```

Narrowing a source to selected teams returns `has_dependants` (exit 2) before changing anything when declared dependants are within your management authority. Review the reported tools, then repeat with `--force` to accept possible shared-read failures. JSON refusals carry the same `dependants` array. Widening access and changes without visible dependants need no acknowledgement.

Share uses the same credential chain as publish. With no key it exits 1 (`local`), `Run: patchy login`; a missing cached file target is also `local`. A same-company non-owner receives `not_owner`. Sharing changes work on retired patches and on deleted ones inside their recovery window; guest changes need a live patch and otherwise receive `wrong_state`. A foreign or gone patch, or one past its recovery window, answers 404. Each is `rejected`, exit 2.

#### Guests: `patchy share [file] --add <email>`, `--remove <email-or-user-id>` or `--list`

A patch's guests are people at other companies it is shared with. Each opens it
as themselves, signed in to their own Patchy account; the link alone grants
nothing. `--add` shares it at once and sends nothing, so pass the returned
address on. The target is chosen as for a scope change: the repo's `patchy.json`,
a published file, or `--patch <id>`. Only the owner can use these, through any of
their machine tokens; in the portal, an admin can too.

```sh
patchy share --add jo@pine.example
# Shared with Jo Rivera (jo@pine.example), Pine Studio
# They open it as themselves at https://pages.example.com/acme/plan. Patchy sends nothing, so send them the link.
# Patch ID: k7f2m9x1a3b8

patchy share ./plan.html --list --json
# {"ok":true,"patchId":"k7f2m9x1a3b8","guests":[{"userId":"usr_…","name":"Jo Rivera","email":"jo@pine.example","company":{"name":"Pine Studio"},"grantedAt":"2026-10-30T10:00:00.000Z"}]}

patchy share --patch k7f2m9x1a3b8 --remove jo@pine.example --json
# {"ok":true,"patchId":"k7f2m9x1a3b8","removed":true}
```

Pass exactly one of a scope, `--add`, `--remove` or `--list`; anything else is
`local`, exit 1, before a request. Adding a current guest changes nothing, and
adding a removed one brings them back. `--remove` answers `removed: false` for
someone who wasn't a guest. Grants outlast public sharing and retirement, so a
patch's guests stay listed; while it is public, anyone can open it anyway.

`--add` refusals are `rejected`, exit 2, each with a stable `code`:
`not_on_patchy` when the email has no active Patchy account, `already_member`
for someone in the patch's own company, `guests_unavailable` with `reason` when
guests can't open the patch's current version, and `wrong_state` for a retired
or deleted patch. `reason.code` is `tier` (with `tier`), `shared_source` (with
`kind` and `alias`, another patch's shared table or store) or
`connection_blocked` (with `integration` and `handle`, a connection an admin
blocked guests from), and the text says how to let them in. `--add` names the
integrations the CLI decodes, so an instance names a model role in `reason` only to a
CLI that decodes one; to a CLI that doesn't name `models` it answers the same words as a 400.
A sharer who can't read the role gets a 400 saying only that a connection the patch uses blocks
guests: anyone while Models is off, and otherwise an owner the role's audience doesn't admit. This
route goes by the audience alone, so an admin who owns the patch but is outside it gets the
unnamed 400 here, while the browser's Share dialog names the role to an admin.

Only the current version of a public patch is public; older versions stay behind the company door. Read company pages through the user's signed-in browser. The current public version has `Cache-Control: public, max-age=60` at both `/<company>/<name>` and `/<company>/<name>/~v/<current n>`. Older versions, and all versions after changing to company, have origin responses of `private, no-store` and answer 401 to a cookie-free fetch. A previously cached public copy may remain reachable for up to 60 seconds; already downloaded copies cannot be recalled.

### Lifecycle and description commands

All commands below accept `--json`. Omit the target in a published repo to use
its `patchy.json` id, pass the original HTML file to use its per-instance cache,
or pass `--patch <id>`. A file and `--patch` conflict. An unpublished repo is a
local refusal. These acts never create patches.

| command                                                                        | behaviour                                                                                                                                       | `--json` success                                        |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `patchy retire [file] [--patch <id>] [--force]`                                | Retire a live owned patch indefinitely, preserving everything.                                                                                  | `{ ok, patchId, state: "retired", retiredAt }`          |
| `patchy delete [file] [--patch <id>] [--yes] [--force]`                        | Delete from live or retired for a fixed 30-day recovery window. Confirm interactively or pass `--yes`; non-interactive calls without it exit 1. | `{ ok, patchId, state: "deleted", deletedAt, purgeAt }` |
| `patchy restore [file] [--patch <id>] [--force]`                               | Bring a retired or deleted patch back live at its existing address before `purgeAt`.                                                            | `{ ok, patchId, state: "live" }`                        |
| `patchy rollback <n> [file] [--patch <id>]`                                    | Serve retained version `n` of a live patch. Tables, files, sharing, description and name do not move.                                           | `{ ok, patchId, currentVersion, address }`              |
| `patchy describe "<text>" [--patch <id>]` or `patchy describe <file> "<text>"` | Set the description while live or retired; repo mode rewrites `patchy.json` in the same run.                                                    | `{ ok, patchId, description, descriptionUpdatedAt }`    |
| `patchy describe [file] --clear [--patch <id>]`                                | Clear the cloud description, rather than passing empty or whitespace-only text. A cleared repo description must be filled before publishing.    | Same description response.                              |

Retire and delete from live refuse with `has_dependants` unless forced; delete
from retired needs no dependant acknowledgement. Restore refuses with
`sources_off` when its current version reads retired, deleted or gone sources.
Both refusals print the full list and end with "Ask the person you are working
for before forcing." `--yes` confirms deletion; it does not accept dependant
breakage. `--force` accepts breakage; it does not confirm deletion.

Refusals are `rejected`, exit 2. The failure document preserves `code` and the
applicable `dependants`, `sources`, `state`, `owner` or `purgeAt` fields.
`wrong_state` reports the current state; `version_unavailable` refuses a missing
rollback version. `not_owner` names the owner and asks for reassignment, never a
new patch. Publishing off patches returns `patch_retired` or `patch_deleted`,
with restoration or admin guidance. Restore past `purgeAt` is `patch_deleted`.

A successful delete forgets matching file-cache entries only after the response.
It keeps the repo id and reserves every name until reclamation. Restore a deleted
file patch by id because its cache entry is gone. A still-fresh public cache may
serve for up to 60 seconds; downloaded copies cannot be recalled.

### `patchy logs [--patch <id>] [--failed] [--limit <n>] [--before <cursor>]`

Print one page of a published patch's log, newest first: what the portal's Log
tab shows its owner and admins. Use it when someone says a published patch is
broken, then fix the bug and publish. Inside a published repo it reads
`patchy.json`'s patch; elsewhere pass `--patch`. Only tier 2 handler calls write
entries: mutations and actions always, queries only when they log or fail.

Each entry names its time, version, handler and kind, outcome and code, duration
and the person who made the call, "Jordan Lee via Claude" when their agent made
it, then its correlation id, its `ctx.log` lines and the steps it made: nested
handlers and table, file and connection calls,
successful or not. A thrown error's message and stack are a log line. Stacks
point into the minified server bundle, so trust the message over line numbers.
A browser's failure reports its correlation id; grep for it to find the entry.

- `--failed` keeps handler errors, failures and timeouts. It searches 1,000
  entries at a time and says when to continue past them.
- `--limit` is 1 to 25, default 10. A page stops early rather than pass about
  2 MiB, always holding at least one entry.
- `--before` takes the cursor the previous page printed, to read older entries.

Text prints each step under the handler that made it and stops after about
2 MiB, saying so; `--json` always holds the whole page. There is no search or
follow mode: page with `--before` and filter with `grep` or `jq`. `--json` prints `{ ok, patchId, entries, next, windowEnded }`, documented
in [`docs/API.md`](../../docs/API.md); `next` is the cursor for `--before`, or
null at the start of the log. An entry's `agent` is `{ name }` when the person's
agent made the call and null for their page's; an instance from before agents
sends none, which the CLI prints as null. Another member's key is refused with `not_owner`,
exit 2, naming the owner.

### Requests and feedback

Tell Patchy's team what Patchy can't do yet, a **request**, or what it did wrong,
strangely or made hard, **feedback**. Each send is stored as the signed-in person,
with the coding agent and CLI release from the `Patchy-Cli` header; inside a
published patch repo it also names `patchy.json`'s patch. These commands run
anywhere with the saved login and accept `--json`. Any text argument, or `--why`,
may be `-` to read it from stdin; only one of them per call.

| command                                                      | behaviour                                                                                                                                                  | `--json` success                                                  |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `patchy request "<what Patchy should do>" [--why "<need>"]`  | Stores the request, then prints its id and up to three similar requests, the company's own and Patchy's general ones, shipped ones with their public note. | `{ ok, id, similar: [{ id, title, status, note?, link }], next }` |
| `patchy request link <id> <match-id> [--why "<reason>"]`     | Links your request to a match that is the same need, replacing any earlier link.                                                                           | `{ ok, id, link }`                                                |
| `patchy request unlink <id>`                                 | Clears the link and its reason.                                                                                                                            | `{ ok, id, link: null }`                                          |
| `patchy feedback "<what you ran, expected, and happened>"`   | Stores the feedback and prints its id.                                                                                                                     | `{ ok, id }`                                                      |
| `patchy request list` or `patchy feedback list`              | One page of what you sent of that kind, through any surface, newest first; `--cursor` takes the page's `nextCursor`. Never a note or a why.                | `{ submissions, nextCursor }`                                     |
| `patchy request withdraw <id>` or `patchy feedback withdraw` | Deletes one of yours, and clears other requests' links to it.                                                                                              | `{ ok, id }`                                                      |

A filed request is exit 0 whether or not it has matches. Each match's `link` is
the exact command that links to it, its ids quoted for the shell when they need
it, and `next` says what is left: nothing, unless
a match fully meets the need, or has shipped and the person should hear so.
[`docs/API.md`](../../docs/API.md#feedback) owns the wire fields.

Before sending, the CLI checks what the store would refuse anyway and exits 1,
`local`, with nothing sent: a request outside 3–200 characters once whitespace
collapses, a why or feedback over 4,000, stdin that isn't UTF-8 or passes that
bound (reading stops there), and an id that isn't `req_` or `fbk_` and 24
lowercase letters and digits, as the store mints them. A match id isn't checked:
a general request's id is Patchy's team's.

Refusals are `rejected`, exit 2, in the instance's words with their `code`:
`contains_secret` names the field and kind of credential to remove,
`invalid_text` the field out of bounds, `rate_limited` when to send again,
`not_found` an id that isn't one of yours, and `invalid_link` a match you
couldn't have been shown. An instance without requests answers these routes
with its catch-all 404, which is exit 2: "<instance> doesn't take requests yet."
A refusal whose body can't be read is exit 3. A send whose answer is lost or
unreadable is exit 3 and may have been stored: the CLI never sends it again, and
its message says to check `list` first.

### The company look

A company has numbered look revisions and a pointer to the current one. Having
no look is the starting state. Any member's agent reads and previews the look;
only admins publish or restore it. These commands run anywhere with the saved
login and accept `--json`.

`patchy look --json` is how an agent settles a single-file page's style. With a
company look, `current.files` holds it and `patchyLook` is null. With none,
`current` is null and `patchyLook` holds the Patchy look's `look.css` and
`LOOK.md`, the release's own and without a logo, which stands in. `admins`,
each `{ id, name }`, are who can change it. `restored` is the company's latest
restore, `{ by: { id, name }, at, note }` with `note` null when none was given,
and null once a later publish sets the look; an instance from before restores
were recorded leaves it out. The text shows it under the byline, also after
`restore none`: "Restored by Ada on 2026-10-07: rev 8 failed dark mode." Pass
the reason the person gave with `look restore --note`; it is optional, and the
CLI refuses a blank or over-long note before sending.

| command                                           | behaviour                                                                                                                                                                                                | `--json` success                                                                                                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `patchy look`                                     | Prints the current revision's number, author, date, note and file sizes, who restored it when a restore set it, then every revision newest first, and who the admins are.                                | Wire body `{ current: { revision, author, createdAt, note, files } \| null, revisions, patchyLook, admins, restored }`, files' contents included. |
| `patchy look publish <dir> --note "<text>"`       | Admins: checks `look.css`, `LOOK.md` and an optional `logo.svg` in `<dir>`, then publishes them as the next revision and makes it current. Other files in the folder are not sent; a warning names them. | `{ ok, current, warnings? }`                                                                                                                      |
| `patchy look restore <n\|none> [--note "<text>"]` | Admins: makes revision `n` current again, or `none` leaves the company with no look. It moves the pointer, adds no revision and records who restored it, when and why.                                   | `{ ok, current, restored }`, with `current` null for `none`                                                                                       |
| `patchy look preview [<dir>] [--compare]`         | Writes the specimen as one HTML file and prints its path: in the look in `<dir>`, without one in the company's look or the Patchy look standing in, or with `--compare` the folder beside it.            | `{ ok, path, failures, warnings? }`                                                                                                               |

`look publish` checks the folder before sending anything, and the instance runs
the same checks again. A failing look is `invalid_look`, its message one line per
failure: exit 1 from the CLI's own check, exit 2 if the instance refuses it. A
CLI whose release differs from the instance's is `release_mismatch`, exit 1,
naming the installer line, before the look is sent.

- `look.css` declares each of the 15 tokens (`--look-bg`, `--look-surface`,
  `--look-fg`, `--look-muted`, `--look-link`, `--look-success`,
  `--look-warning`, `--look-danger`, `--look-accent`, `--look-accent-fg`,
  `--look-border`, `--look-font-body`, `--look-font-display`, `--look-radius`,
  `--look-space`) exactly once, in a `:root` rule directly inside `@layer look`
  where it always applies, and no other `--look-*` name. No media query or class
  sets a token, and a look registers no `@property`. Colours are opaque `#RRGGBB`.
- Every text colour (fg, muted, link, success, warning, danger) reaches 4.5:1 on
  bg and on surface, and accent-fg reaches it on accent.
- There is no `!important`, and everything except `@font-face` and a leading
  `@charset` sits inside `@layer look`, so a patch's own CSS always wins. Names
  are written plainly, never with backslash escapes.
- The look is self-contained: no `@import`, and every `url()` and every address
  in `image-set()` or `src()` is a `data:` URL. Fonts are embedded in `look.css`.
  The logo is one `<svg>` that embeds what it shows (`#fragment` links are fine),
  with no `<script>`, `<foreignObject>` or `on*` handlers.
- `logo.svg` is read as strict XML 1.0, the way a browser reads an image:
  well-formed, its `svg` root in the SVG namespace
  (`xmlns="http://www.w3.org/2000/svg"`), every prefix such as `xlink:` declared,
  no HTML entities such as `&nbsp;`, no `<!DOCTYPE>`, nesting at most 64 elements
  deep, and namespaces written without surrounding spaces in at most 256
  characters. An inline `<svg>` copied from a page passes once serialized as XML.
- No file holds a NUL character.
- `LOOK.md` is not empty and at most 32 KiB, and the three files together are at
  most 512 KiB (`look.brief.bytes` and `look.bytes` in [the limits](../../docs/limits.md)).

The note is required, one line of 1–200 characters. A member's publish or
restore is `admin_required`, exit 2; the failure document carries `admins`, each
`{ id, name }`, so the agent can say who to ask. A revision the company does not
have is `revision_unavailable`, exit 2.

The specimen is a fixed page that ships with the CLI, so every agent shows the
same one: headings, text with a link and muted meta, buttons, stat cards, a badge
per status, a table, a form with an invalid field, an empty state, hover, focus,
disabled and busy states, and the colour swatches. Only the look styles it. It
shows `look.css`, not the brief's recipes, and can't show how a look meets a
patch's own components; the page says so.

`look preview` writes `look-preview.html` in the state directory
(`PATCHY_STATE_DIR`, default `~/.patchy`), the one place every working CLI can
write, and each preview replaces the last, so a browser tab that reloads shows
the latest. The file embeds the look's fonts and logo and its content security
policy refuses every other request, so it works offline and never loads what a
patch couldn't. Show it to the person, or open it for them. A single-look file
passes `patchy validate`, so a member's agent can publish it as a page to show an
admin. A folder alone needs
no login and sends nothing; the company's look is read with `patchy look`'s
request. `--compare` frames each look separately, labelled, so neither's element
styles reach the other, and each frame fits its look, so one full-page
screenshot shows both whole. With no company look, the Patchy look that stands
in for it is shown instead, labelled "The Patchy look" with a note that the
company has none; it carries no logo, so its masthead shows the brief's heading.

Preview never refuses a look it can read. `failures` lists every reason `look
publish` would refuse the folder, each line exactly as publish words it, and is
empty when it would publish; neither the company's nor the Patchy look is
checked. Text mode
prints them after the path. A folder missing `look.css` or `LOOK.md` is a local
refusal, exit 1, as for publish, and `warnings` names any other file in it.
`--compare` with no folder is local, exit 1.

Every generation, at `init`, `refresh` and a new `dev` start, writes the company's
current look into the patch repo as managed files: `patchy/_generated/look.css`,
`patchy/_generated/logo.svg` when the revision has one, and the `patchy-look`
project skill, which holds the order to style by and the revision's brief. With
no company look it writes the Patchy look instead, with no logo. In
`patchy/_generated/index.json`, `look` records the revision the files came from
as `patchy look` shows it, `{ revision, author: { id, name }, createdAt, note }`,
or `null` for the Patchy look, and `lookRestore` the company's latest restore as
`patchy look --json`'s `restored` carries it, `null` after a publish. A new repo's
`src/main.tsx` imports `look.css`, so the first page is already in
the look; the single-file build inlines it, embedded fonts included. Its
`src/styles.css`, loaded after the look, holds only the layout: the
page's `<main>` centred at 960px and padded from `--look-space`. A page that
doesn't import it keeps its own style, and refresh never edits page source. A
`dev` that joins a running session generates nothing; `refresh` brings a new
revision into it.

A page uses the look when its source names `patchy/_generated/look.css` or
`logo.svg`: any `.html`, `.css` or script file outside `node_modules/`, `dist/`,
dot folders and `patchy/_generated/`, on a line that isn't a comment. An alias,
or a file nothing imports, is outside that rule.

When `refresh` (including `add` and `remove`) or a new `dev` start brings in a
revision other than the one `index.json` had, such a page hears it in text and
in JSON `warnings`: "Acme's look changed, rev 7 → 8 by Sam: darker green.
Colours and fonts follow; to restyle this tool's components, ask your agent to
update it to the current look." A first look reads `none → rev 1` and a
return to no look `rev 1 → none, so the Patchy look stands in`. When a restore
set the incoming look, `index.json`'s `lookRestore` names the restorer and
their note instead of the revision's author, whichever way the number moves:
"Acme's look changed, rev 8 → 7, restored by Ada: rev 8 failed dark mode.", or
"rev 8 → none, restored by Ada. The Patchy look stands in." A restore that
leaves the repo on the revision it has stays silent. When the new look has no logo and the page names `logo.svg`, the
notice adds that the reference must go, since the next build fails on it. A dev
start whose first build then fails keeps the notice in its failure. If
`/api/me` doesn't answer, the notice says "The company's look changed".

Repo `publish` never pulls a revision. For such a page it sends the revision
`index.json` names with the publish (`metadata.look`, null for the Patchy look),
and when that isn't the company's current look the instance publishes the repo's
own revision unchanged and its response warns, exit 0: "This repo has Acme's
look rev 7, but the current look is rev 8 by Sam: darker green. This version
keeps the repo's look; run patchy refresh to bring it up to date." The check is
advisory: a failed read is the warning "Could not check whether this repo's
look is current: …" and the publish goes ahead. The warning comes from the
publish response, so a failed local build or an unsuccessful upload carries
none; once the instance accepts a publish, its warnings are reported even if a
local write afterwards fails. A page that names neither file sends no look and
hears nothing.

## Exit codes

The code says who has to act, so an agent can branch on it without reading the message:

| code | kind          | meaning                                | examples                                                                                                    |
| ---- | ------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 0    | ok            | the command's act succeeded            | login handoff or still pending; logout even if courtesy revocation fails                                    |
| 1    | `local`       | correct the call, files or local state | bad args, file missing, HTML fails validation, no key, foreign login code, malformed state                  |
| 2    | `rejected`    | the instance returned a refusal        | rejected key, missing target, quota/rate limit, decoded `busy`/`source_unavailable`, terminal login refusal |
| 3    | `unreachable` | no usable answer from the instance     | DNS/connect/timeout, an unmodelled 5xx, a body the CLI could not read                                       |
| 130  | interrupted   | SIGINT or SIGTERM                      |                                                                                                             |

A decoded wire refusal is `rejected`, including the API's declared 503 `busy`
and `source_unavailable` responses. Other 4xx responses are rejected; transport
failures, unmodelled 5xx and unreadable bodies are unreachable. A bug in the CLI
is `Unexpected error: <message>`, exit 1; add `--log-level debug` for the stack.
After an answer the CLI could not use, such as an unmodelled 5xx or an
unreadable body, or after an `Unexpected error`, the CLI adds `If Patchy got this wrong, tell Patchy's team: patchy feedback "<what you ran and what happened>"`
on the next line, or `feedbackHint` under `--json`. No answer at all or one cut off
mid-body, a refusal, a local mistake, a sign-in state and `patchy feedback`'s own
failures carry none.
Text diagnostics can include multiple repair or validation lines. Branch on the
exit code and optional domain code, not prose or its line count.

Examples of login's terminal refusals (all exit 2):

- `The login was denied in the browser. Nothing was saved. Run: patchy login`
- `The login expired before it was confirmed (codes last ten minutes). Run: patchy login`
- `No login is pending for code XXXX-XXXX on <instance>; it may already have been reported. Run: patchy login`

`patchy login --complete --wait 0` answering `pending` is exit 0.
After logout outside a worktree, with no environment key, `patchy whoami`
is exit 1 with `Run: patchy login`. A failed courtesy revocation is only a
warning after the local logout succeeds, never exit 3.

## Global flags

Every command takes these, before or after the subcommand:

- `--api-url <url>` — the highest-precedence instance override; for repo commands it must match the authoritative stored instance. See [precedence](#environment-variables).
- `--json` prints one result document on stdout. Command success shapes are documented above; `auth set` prints `{ "ok": true, "instanceUrl" }`, `validate` prints `{ "ok": true, "warnings" }`, and `whoami`, `publish`, `share`, `retire`, `delete`, `restore`, `rollback`, `describe`, `logs`, `look`, `look publish`, `look restore`, `request link`, `request unlink`, `feedback`, `withdraw` and both `list`s of requests and feedback print the API shapes in [`docs/API.md`](../../docs/API.md); `request` adds `link` and `next`. Publish and share include `scope`. `status` prints JSON either way.

A failure is `{ ok: false, error, kind, code?, state?, owner?, dependants?, sources?, purgeAt?, versionNumber?, baseVersion?, latestVersion?, publishedBy?, publishedAt?, admins?, feedbackHint?, warnings? }`
on stderr, ordinarily with empty stdout and the exit code for `kind`. Lifecycle
refusals retain the affected owner, patch state, dependant/source lists or reclaim
date; `admin_required` retains the company's `admins`. `feedbackHint` is the line [above](#exit-codes) that offers `patchy feedback`. Notices discovered before a later failure remain in `warnings`; success
warnings stay in the stdout document. There is no separate JSON-mode warning output.

Branch on `kind`/exit first, then `code`. Codes preserve wire refusals and identify
local checks, including repo validation, `invalid_description`, `invalid_look`, and dev's
`not_additive` and `not_running`. Local checks are exit 1, `local`; the same code
on a wire refusal is exit 2, `rejected`. Meanings and remedies are in the
[local-code contract](../../docs/adr/ADR-0004-cli-contract-for-agents.md#local-repo-refusal-codes).
Other local failures may have no code; terminal login refusals currently use
`kind` and `error` without a code.

An argument parse failure under `--json` is a `local` failure with empty stdout;
without `--json`, it is one line on stderr, and usage may precede it on stdout.

## Command flags

- `--complete [code]` — on `login`, finish the pending device login; an optional code must match the saved one.
- `--wait <seconds>` — on `login --complete`, poll for up to this long (default 60); zero polls once and returns immediately if still pending.
- `--token-stdin` — on `auth set`, read exactly one non-empty token from redirected stdin. This is the explicit automation path and is rejected when stdin is a terminal.
- `--name <name>` — on file-mode `publish`, set or rename the patch; repo mode uses `patchy.config.ts`.
- `--share company|public|teams` — on `publish` and `share`, set who may open the patch; `teams` takes the teams named by `--team`. Without it, creates are open to the company and updates keep their audience.
- `--team <name-or-id>` — with `--share teams`, a team that can open the patch, by name or id; repeat it for each team. Alone it means `--share teams`.
- `--new` — on `publish`, always create a new patch with a server-generated ID instead of updating the one previously published from this path. It cannot be combined with `--patch`.
- `--patch <patch-id>` — on `publish`, update a specific existing patch. This is update-only and never creates a new patch. It cannot be combined with `--new`.
- `--patch <patch-id>`: on `share`, `retire`, `delete`, `restore`, `rollback` and `describe`, name the patch instead of using the repo id or file cache. It cannot be combined with a file argument. On `logs`, read that patch's log instead of the repo's.
- `--failed`, `--limit <n>` and `--before <cursor>`: on `logs`, keep only failed calls, set the page size (1 to 25, default 10) and continue from a previous page.
- `--force`: on `retire`, `delete`, `restore` and `publish`, accept the reported dependant/source breakage. Ask the person you are working for first.
- `--allow-behind`: on repo `publish`, publish over versions published since this copy was pulled or last published. Ask the person you are working for first.
- `--dry-run`: on repo `publish`, check the release, TypeScript, version, description and repo snapshot without building or sending, and list what the version would keep; publish still runs the build.
- `--yes`: on `delete`, confirm deletion without an interactive prompt. Required for agent, JSON and non-terminal calls; it does not imply `--force`.
- `--clear`: on `describe`, remove the description instead of supplying text.
- `--description <text>`: on file-mode `publish`, set the description. Repo mode refuses the flag and points at `patchy.json`.
- `--tier 1|2` — on `init`, the new repo's declared tier; default 1.
- `--purpose <text>` — on `init`, required for agent, JSON and non-terminal invocations; asked at an interactive human terminal otherwise.
- `--as <alias>`: on `add`, override the default camelCased connection handle or shared table/store name.
- `--state live|retired|all` filters top-level patches and governs patch resolution at both detail levels of `list`; the default is `live`.
- `--mine` restricts patches to yours on `list` and `list patches` only.
- `--all` includes offered integrations and their state on `list connections` only, not connection detail.
- `--foreground` — on `dev`, wait and stream logs after readiness; interruption stops only a session this invocation started.
- `--note <text>` — on `look publish`, required: why this revision exists, such as `darker green`.
- `--compare` — on `look preview`: the folder's look beside the company's, or the Patchy look when it has none.
- `--why <text>` — on `request`, the need behind it and its constraints; on `request link`, why the match meets the need. `-` reads it from stdin.
- `--cursor <cursor>` — on `request list` and `feedback list`, continue from a page's `nextCursor`.

## Environment variables

- `PATCHY_API_URL` — API base URL. Overrides saved CLI config; overridden by `--api-url` and by a dev env. An effective override must match a repo's stored instance. Default outside repo mode: `http://localhost:3000`.
- `PATCHY_API_TOKEN`: machine token used by authenticated commands, including discovery, repo preparation, publishing and lifecycle management. It overrides every other token; `auth set` does not read it, and `logout` does not remove or revoke it. No configured key means a local error naming `patchy login`.
- `PATCHY_STATE_DIR` — directory for the CLI's config, credentials, pending logins, patch cache and latest look preview. Default: `~/.patchy`.

Setting any of these to the empty string means the same thing as leaving it unset.

For `list`, `init` and file-oriented commands, the instance is resolved once per command,
in this order: `--api-url`, then the nearest upward `.local/dev/env` that `pnpm dev`
writes in a worktree, then `PATCHY_API_URL`, then saved `config.json`, then the
default.

Repo commands (`refresh`, `add`, `remove`, `dev` and its subcommands,
no-file `publish`, untargeted lifecycle/description/sharing commands and private generation) treat the
instance in `patchy.json` as authoritative. The effective override follows
`--api-url` > dev env > `PATCHY_API_URL`; if present it must match the stored URL
after normalization, otherwise `instance_mismatch` refuses before any HTTP
request. Only the effective override is compared: ignored lower-precedence
settings cannot cause a mismatch. With no override, the repo instance has source
`project` and wins over saved config and the default. A matching override keeps
its usual URL source and credential behavior; publishing never rewrites the
stored instance. `list`, `init` and file mode do not read this repo binding.

The dev seed is available only when the URL source is `dev-env`. An explicit
`--api-url` selects `flag` even for the same URL: use a stored credential or
`PATCHY_API_TOKEN` then, rather than expecting the dev-env token to follow the flag.

## The `Patchy-Cli` header

Every request a command sends to the instance names the CLI in one header,
`Patchy-Cli: <release> <command> <agent>`, such as
`Patchy-Cli: 0.0.1 publish codex`. The instance records it in its usage records,
and the agent and release on each request or feedback sent; nothing else depends on it. The command is the one you ran (`auth set`,
`status`, `setup` and `validate` send no requests; `look publish`,
`look restore` and `look preview` send `look`, and `request`'s and `feedback`'s subcommands send
`request` and `feedback`). The agent is the first of
these whose variable is set in the CLI's environment (`GROK_AGENT` only at
`1`), or `unknown`:

| Agent         | Variable                    |
| ------------- | --------------------------- |
| `codex`       | `CODEX_THREAD_ID`           |
| `cursor`      | `CURSOR_AGENT`              |
| `gemini-cli`  | `GEMINI_CLI`                |
| `kilo-code`   | `KILO`                      |
| `opencode`    | `OPENCODE`                  |
| `copilot-cli` | `COPILOT_CLI`               |
| `grok`        | `GROK_AGENT=1`              |
| `crush`       | `CRUSH`                     |
| `qwen-code`   | `QWEN_CODE`                 |
| `pi`          | `PI_CODING_AGENT`           |
| `augment`     | `AUGMENT_AGENT`             |
| `roo-code`    | `ROO_ACTIVE`                |
| `cline`       | `CLINE_ACTIVE`              |
| `claude-code` | `CLAUDE_CODE_CHILD_SESSION` |

Presence counts; the CLI never sends a variable's value. A harness's commands
inherit the variables of whatever launched it, which is why Claude Code, the
usual outer shell, comes last.

## State

The CLI stores state under `~/.patchy` (or `PATCHY_STATE_DIR`):

- `config.json` — the saved API base URL.
- `credentials.json` — saved machine tokens, keyed by instance, with `source: "login"` or `"auth-set"`. A login entry also carries `machine: { id, name }`. On Unix, every save creates or repairs this file to owner-only (`0600`) permissions.
- `device-login.json` — one pending login per instance: private device code, user code, both verification URLs, polling interval and expiry. Owner-only (`0600`); cleared for that instance on completion or logout.
- `publish/<instance-hash>/attempt/<key-hash>.json` — the pending publish request, original owner ID and application target, without a machine credential. Both hashes are SHA-256: the resolved API URL and publish key respectively. The owner-only payload (`0600`) is written with `wx` in a private directory (`0700`), then the complete directory atomically claims the attempt slot. An occupied slot is read and replayed, never overwritten. Settlement unlinks only that key's file and removes only an empty slot, so a stale response cannot clear a newer attempt. Repo mode uses the same layout under the repo's `.patchy/` without needing the global state directory.
- `patches.json` — the patch cache, keyed by instance and then by absolute file path, so later publishes from the same path update the same patch and `share` or `delete` can find it from the path. A successful `delete` drops every entry that pointed at the patch.
- `look-preview.html` — the latest `patchy look preview`, replaced whole by each one, never written through a link.

Credentials, pending logins and the patch cache are keyed by the resolved API base URL after trimming whitespace and trailing slashes. The remaining string must match exactly: different schemes, hosts or ports are separate entries by design.

```jsonc
// credentials.json
{ "hosts": { "https://pages.example.com": { "token": "…", "updatedAt": "…", "source": "login", "machine": { "id": "tok_…", "name": "Work laptop" } } } }
// device-login.json
{ "hosts": { "https://pages.example.com": { "deviceCode": "…", "userCode": "XXXX-XXXX", "verificationUrl": "https://pages.example.com/login/device?code=XXXX-XXXX", "verificationUrlBare": "https://pages.example.com/login/device", "interval": 5, "expiresAt": "…" } } }
// patches.json
{ "hosts": { "https://pages.example.com": { "files": { "/abs/plan.html": { "patchId": "…", "publicUrl": "…", "latestVersionNumber": 3, "updatedAt": "…" } } } } }
```

A token saved for one instance is never sent to another, and a patch ID cached for one instance is never replayed against another. Files written by an older CLI in the previous single-instance format are not migrated: the CLI stops with an error naming the file, so a token that still controls live patches is never discarded silently. Copy anything you need out of the old file, then delete it. A patch cache still named `drafts.json`, from before _patch_ replaced _draft_, is refused the same way: rename it to `patches.json` to keep updating the patches it remembers, or delete it.

## Agent skill

The package bundles the global skill at `global-skill/SKILL.md`: what Patchy is,
sign-in, single-file publishing and the `patchy init` door for building a
tool. Inside a patch repo, its project skills govern. The instance generates
those from `packages/sdk`: core loop/tables/files skills at init, Preact guidance
on tiers 1 and 2, server guidance on tier 2, and Postgres, PostHog, shared-table,
shared-store and member-directory skills added by declarations.
Refresh them through the CLI, not by editing the generated copies. See
[skill distribution](../../docs/SKILL_DISTRIBUTION.md) for the canonical sources
and the tier- and declaration-driven removal rules.

## Security

Report vulnerabilities privately by following the [security policy](https://github.com/allisonmahmood/patchy-cloud/blob/main/SECURITY.md).

## Patch audiences

A first publish is open to the company unless the person names another audience; later publishes keep it. The audience is Company, Public where the patch may be public, or one or more teams, and it must include the owner. Named guests at other companies are granted separately and stay through audience changes.

```sh
patchy audiences --json
patchy publish ./plan.html --share teams --team Design --team Engineering --json
patchy share --patch <patch-id> company --json
patchy share --patch <patch-id> --add guest@example.com --json
```

`patchy audiences` lists the company's teams. `--team` takes a team's name or id, repeats for each team, and alone means `--share teams`; an unknown team exits 1 before anything is sent. The CLI always sends the whole audience, so `share company` widens a patch open to teams.

Publish, share and `list` report `audience` (`kind`, and for teams each team's `id` and `name`), first under `--json`; receipts name the teams. `scope` stays `company` or `public` for CLIs released before team audiences, so a team patch reports `company`. Those CLIs' `share company` on a team patch is refused with `upgrade_required` instead of widening it. Refusals of a chosen audience exit 2 with `invalid_audience_teams` or `audience_excludes_owner`. An owner who lost access gets `owner_access_lost` and should ask an admin to restore their team access or reassign the patch, not publish a replacement. Each of these clears the saved attempt.

A publish or share warns when the audience reaches people the patch's shared sources don't, whose reads then fail, or lets people use a team-only connection they aren't on through its handlers.

## License

All rights reserved for now. See [LICENSE](https://github.com/allisonmahmood/patchy-cloud/blob/main/LICENSE).
