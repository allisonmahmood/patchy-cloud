# Publishing

The path agents use to build, publish and manage patches for a user through the `patchy` package and the instance's SDK distribution. This glossary owns both sides' language; the built unit is defined in [Patches](../patches/GLOSSARY.md).

## Language

**Personal lesson**:
Retained personal guidance about preferences or taste, supported by an explicit correction and scoped to a patch. Its basis distinguishes a directly stated preference from the working agent's interpretation. A later agent assesses its applicability to a new decision; current instructions and applicable company rules govern.

**Observation**:
The short correction and minimal context supporting one personal lesson, with stable source-event identity and an original source locator where available. It is retained evidence, not a transcript archive or a claim of independently verified source access.

**Memory event record**:
The private identity authority for a captured correction and its verified aliases. While active it links the current lesson and observation to fingerprints of the event and original capture. After forgetting it keeps only an opaque event fingerprint and forgotten state, so deleting evidence does not permit replay. An unbound manual forget uses `manual_forgotten`, refusing history import until native identity can be proven without retaining locators; normal new corrections remain usable. Multiple active fingerprints may link the same single lesson/observation; all are suppressed together on forgetting. A source revision hash detects edits and is removed with its observation. It is not prose history.

**Memory write fence**:
The current opaque value an agent reads before preparing a memory change. Correction, forgetting and supported database recovery replace it; a stale preparation cannot silently adopt the new value and write. A lesson revision separately identifies the exact inspected wording and removal footprint.

**Publishing**:
The flow from a single HTML file or patch repo to a live patch and a link announced with its [sharing scope](../patches/GLOSSARY.md). It includes choosing the instance and establishing which user's publishing key the machine holds.
_Avoid_: deployment, posting

**Instance**:
The Patchy Cloud deployment or local development server a command targets, identified by its API URL. A patch repo is bound to one instance, as are credentials and cached patches; target selection follows [ADR-0004](../../docs/adr/ADR-0004-cli-contract-for-agents.md).
_Avoid_: the server (ambiguous with the hosting codebase), host, backend, your own instance (there is one deployment; the rest are dev instances)

**Dev env**:
The local instance information a running dev loop makes available to the CLI: its URL and seeded publishing key. It offers a worktree's local target without changing a patch repo's instance binding.
_Avoid_: dotenv, the env file

**Exit-code ladder**:
The contract an agent branches on: 0 success, 1 locally fixable, 2 refused by the instance, 3 no usable answer, 130 interrupted. The complete output and failure contract lives in [ADR-0004](../../docs/adr/ADR-0004-cli-contract-for-agents.md).
_Avoid_: error code (ambiguous with the wire's `code`), status (ambiguous with HTTP and with the probe)

**State dir**:
The user-level home for the CLI's remembered instance choice, credentials, pending login, file-mode pending publish, patch cache, initial Personal Brain working copies and latest look preview. A Brain working copy is keyed by authenticated instance/company/person and is never its authoritative identity. Repo-local state is separate and travels with its patch repo.
_Avoid_: config directory, dotfiles

**Login handoff**:
The URL, code and next command that `patchy login` returns for an agent to relay to the person confirming the machine in their own browser. The agent never opens that browser; it completes the pending login after the person's answer.
_Avoid_: prompt, browser login

**Sign-in**:
The person's act of entering a browser [session](../auth/GLOSSARY.md) with Google or an emailed code. It enables company-page reading and device-login confirmation, independently of whether the machine holds a publishing key.
_Avoid_: authentication (in user-facing copy), publishing key (a machine's credential, not a browser session)

**Driver**:
Whoever is running the CLI — an agent first, a developer touching the cloud directly second. The word is deliberately not _operator_, which is Patchy running the platform ([Companies](../companies/GLOSSARY.md)).
_Avoid_: operator, user (ambiguous with the account the driver acts as)

**Agent**:
Software acting for a user: a builder agent through the CLI, or a worker agent through Patchy MCP. Never a who, always a how — it holds no identity of its own.
_Avoid_: bot, service account, agent identity

**Builder agent**:
An agent making and publishing patches through the CLI with its user's machine token: the builder pipeline's agent and the CLI's primary driver. It is indistinguishable from its user except by the machine name on the token. The CLI names which coding agent runs it, such as `claude-code`, on every request for usage records: the kind of harness, read from a variable it sets, never an identity.
_Avoid_: worker agent (Patchy MCP's), developer, builder on its own (every user can build)

**Onboarding**:
The optional, user-requested first-time setup conversation — establish where to publish and log the machine in, offer to add the instance to Claude Code's auto mode settings as the company's own, set up the company's [look](../companies/GLOSSARY.md) when its first admin wants one, then publish the welcome patch in the look that applies. Only an admin of a company with no look is asked about it; everyone else is told which look their tools use.
_Avoid_: signup, registration, setup wizard

**Setup prompt**:
The copy-paste request a person gives their agent to install the skill, log the machine in and settle the company look; a request in their own words does the same. It authorizes that first-time setup explicitly; installing the skill alone runs nothing.
_Avoid_: install snippet (older internal name), install command (only one of its parts)

**Front door**:
An instance's public `/llms.txt` and `/install.mjs`, served before anyone signs in. A person gives their agent `Set up Patchy using <instance>/llms.txt`; that page says what Patchy Cloud is, gives the install-and-login line and points at the installed global skill, which owns everything after login.
_Avoid_: landing page, docs site

**Installer**:
The instance's `/install.mjs`: a dependency-free Node script with the instance's address baked in. It verifies the current release's integrity, installs it under `~/.patchy/cli` with the command at `~/.local/bin/patchy`, so switching Node keeps it, then runs setup. Rerunning it is how a global CLI and its skill upgrade. Refresh in a patch repo bound to the machine's own instance runs it with `--release`, so it installs only the release refresh saw, when that install is older, besides moving the repo's pinned CLI.
_Avoid_: bootstrapper, npm package, self-update

**Setup**:
`patchy setup`, which copies the package's global skill directory to `~/.patchy/skills/patchy` and links that copy as `~/.agents/skills/patchy` and `~/.claude/skills/patchy`, so the skill outlives the package it came from. It owns only that copy, links to it and links an earlier setup made into a `patchy` package's skill, and refuses to replace anything else.
_Avoid_: onboarding, install

**Publishing key**:
The user-facing name for the [machine token](../auth/GLOSSARY.md), not a second kind of credential. Copy addressed to the person says publishing key; the domain and wire use machine token.
_Avoid_: token (in user-facing copy), password, account

**Patch cache**:
The file-mode, per-instance record linking a local HTML file to its patch for republishing, sharing and deletion. Repo identity belongs to the [Patch repo](../patches/GLOSSARY.md), not this cache.
_Avoid_: upload history, manifest

**Pending publish**:
A complete publish attempt whose outcome or local application remains unsettled, retaining its original content, owner and patch identity even when a repo moves. Concurrent invocations recover the same attempt only for its original owner, and settling it preserves the repo's instance binding.
_Avoid_: queued publish, upload history

**Pull**:
Copying the [repo snapshot](../patches/GLOSSARY.md) a version was published from into a new folder and setting it up the way refresh does, so it runs on today's release. Anyone in the company who can open the patch may pull it; publishing stays the owner's. A pulled `patchy.json` records the version it came from.
_Avoid_: clone, checkout, fork (a pull is the same patch), download

**Description sync**:
The reconciliation of a patch repo's description with cloud edits, using the last synchronized timestamp rather than remembered text. A newer cloud edit replaces local text with a notice; otherwise local edits remain authoritative for the next publish. The build purpose and primitive descriptions are independent. [ADR-0004](../../docs/adr/ADR-0004-cli-contract-for-agents.md) owns the command and file contract.
_Avoid_: last synced text, purpose sync, generated description

**Publish key**:
See **Publish key** in [Patches](../patches/GLOSSARY.md), distinct from the machine's publishing key.
_Avoid_: publishing key, token

**Release**:
The exact version shared by Patchy's CLI, config builders, browser client and dev runtime, named `0.<id>.0` after the newest What's new release. An instance accepts only its current release for new publishing, new repos and dev starts; unresolved publishes remain recoverable and deployed versions keep their own wire contract.
_Avoid_: wire version, patch version

**Agent area**:
A tier 2 patch's `agent/` folder, whose exports are its agent tools. A patch has one only when its code includes it, and nothing else in a patch is reachable by agents.
_Avoid_: MCP server (Patchy MCP is the one server), `server/agent.ts` (the prototype's form)

**Agent tool**:
One export of an agent area: a described query, mutation or action that a worker agent calls through Patchy MCP, named after its export. It is a read when it is a query or a read-only action, otherwise a change. Agents only; the page calls server handlers. A builder agent tries them in the dev runtime with `patchy dev agent`, which calls them as the door does.
_Avoid_: MCP tool (Patchy MCP's five fixed tools), endpoint

**Agent area check**:
The one shared check of a patch's agent tools that watched dev builds and publish run before sending and the instance runs on the stored bundle: no `agent.*` handler without the agent tool mark, each tool described, JSON only, rows naming defined tables, and all the tools fitting 60 KiB of the `open_patch` answer an agent reads. The CLI's refusals name the file, the instance's the tool.
_Avoid_: MCP validation, tool lint

**Read-only action**:
An action declared `readOnly: true`, held to reads by its context type and Patchy's callback gate, so connection reads count as reads.
_Avoid_: read action, query (a different kind), safe action

**Guest mark**:
`guest: true` on a tier 2 page handler, query, mutation or action: the patch's [guests](../companies/GLOSSARY.md) may start it, live queries included, and no unmarked one. What it reaches through `ctx.run` follows the usual rules, so it checks `ctx.viewer` where it matters who called. Agent tools never carry it.
_Avoid_: guest handler (the [Runtime](../runtime/GLOSSARY.md)'s guest is the sandboxed code that runs every handler), public handler

**Server bundle**:
The single closed module built from a tier 2 version's handler code and stored beside its browser HTML. Its hash and handler descriptors identify the server artifact in the manifest; it is distinct from the generated server module list.
_Avoid_: page bundle, manifest, hosted instance

**Environment**:
Where a patch runs: the cloud as its viewer, or the local dev runtime as the machine's user or a non-admin colleague. Both expose the same declared capabilities; local data comes from fixtures, never copied company rows, except an integration whose [dev binding](../integrations/GLOSSARY.md) reads the real connection as the machine's user.
_Avoid_: instance (the target cloud), dev env (the CLI's local-instance discovery record)

**Dev runtime**:
The patch repo's local execution of real capabilities over disposable data, under the cloud's operation contract. Tier 2 uses the production handler engine and callback path with live server rebinding. Its primary viewer is the machine token's user; tiers 1 and 2 also expose a colleague mount. Its schema baseline is the published inventory once the patch exists; its declarations use synthetic [Fixtures](../integrations/GLOSSARY.md), never production rows, unless an integration's [dev binding](../integrations/GLOSSARY.md) reads the real connection through the instance. Production scheduling, operating capacity and containment are not reproduced.
_Avoid_: mock backend, emulator, dev env

**Colleague mount**:
A second local dev URL at a distinct origin, bound to a fixed non-admin viewer in the machine user's company. It shares the primary mount's data and subscriptions so builders can exercise multi-viewer behavior without another login.
_Avoid_: impersonation, second company, second dev runtime

**Managed files**:
The release-bound parts of a patch repo maintained by Patchy's commands rather than its builder: managed pins, generated client and metadata, the company's [look](../companies/GLOSSARY.md) files, and project skills. Fixture stubs are managed only until created, and declaration commands own only their targeted config edit.
_Avoid_: scaffold (these parts continue to be maintained), all project files

**Patchy SDK**:
The release-versioned code a patch imports from Patchy, grouped Core, Primitives,
Integrations and Helpers. It is the code Patchy maintains and supports.
_Avoid_: allowlist, standard library

**Core**:
The SDK's generated client, contract, UI foundation and shell capabilities,
including generated-file downloads separate from stored-file access.
The client stays framework-free; the UI foundation is Preact with compat semantics.

**Helper**:
An optional SDK module for a common pattern, bundled into the patch that imports it,
such as `patchy/csv` for CSV text. A helper update reaches stored code after refresh,
rebuild and publish.
_Avoid_: utility, plugin, extension

**Hotkey**:
A keyboard shortcut a page registers through `patchy/hotkeys`: one chord such as
`Mod+K`, where Mod is ⌘ on a Mac and Ctrl elsewhere, or a sequence of chords such as
`G H`. It fires while its component is mounted; while a `HotkeyScope` is mounted, only
the hotkeys inside it fire. One `within` an element fires only while focus is inside it,
and the narrowest place wins: element, then dialog, then page. A text field keeps the
keys that type or edit text, whatever a hotkey asks. Patchy keeps `Mod+Shift+K` for its
switcher; the key never reaches patch code. A page-wide hotkey whose every step types a
character is a single-key shortcut, which stops for a viewer who turned
[single-key shortcuts](../companies/GLOSSARY.md) off.
_Avoid_: keybinding, shortcut key, accelerator

**Shortcuts sheet**:
The dialog that lists the commands for the current context, the labelled hotkeys that work
where focus was, under their groups, and runs them, opened by `?`, Mod+/ or from the page's
own controls. It is how a viewer reaches a dialog's single keys from its text fields.
`HotkeySheet` is the ready-made one, drawn in the company look; a builder can build
another from `useHotkeyList`.
_Avoid_: cheat sheet, help overlay, keyboard help

**Company code**:
Code a builder writes or copies into a patch instead of importing from the SDK.
The company maintains it; it still obeys the sandbox and bundle limits.
_Avoid_: vendored package, third-party code

**Managed pin**:
A release-selected dependency maintained by refresh rather than the builder:
the exact content-digest `patchy` tarball URL, plus an exact `workerd` version
only on tier 2. Builder-owned toolchain ranges are not managed pins.
_Avoid_: toolchain pin, overrides

**Compat semantics**:
The Preact behavior installed by `patchy/preact` before rendering, including
compat components and input `onChange` handling, on the same bundled instance
as hooks and signals. Transitions are synchronous; this is not React's scheduler.
_Avoid_: React runtime, direct Preact dependency

**Global skill**:
The agent instructions for entering Patchy: choosing an instance, signing the machine in, discovering company tools and data sources, publishing a single-file page or starting a patch repo. Inside a patch repo, its project skills govern building.
_Avoid_: project skill, template

**Project skill**:
A release-bound set of agent instructions for building within one patch repo, supplied by the instance for its tier, core capabilities and declared connections, shared resources or member directory. `patchy-look` is written per company: a release-bound template around the current look's brief.
_Avoid_: global skill, copied tutorial

**Patchy look**:
See **Patchy look** in [Companies](../companies/GLOSSARY.md): what a patch repo or a single-file page starts from while its company has no look.
_Avoid_: default theme, fallback style

**Discovery**:
The agent's view of its company's patches, their tables, stores and reads, and company connections. It includes only what the credential can open and identifies which sources can be declared; finding a source grants no access.
_Avoid_: search, inspect, marketplace

**Fixture stub**:
The initial, metadata-only guide for a declaration's local fixture, ready for the builder to fill with invented rows. Once present it belongs to the builder, including after that declaration is removed.
_Avoid_: production sample, seed dump

**Onboarding probe**:
The local-only report of publishing state for the resolved instance — `status --json` — that lets onboarding skip settled questions and choose login-then-publish only when no key is available. It reaches no instance and reports the same credential precedence publishing uses, so it is a setup aid, never a per-session check or proof that a key still works.
_Avoid_: health check, status check, doctor, preflight
