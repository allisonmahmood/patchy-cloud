# Personal Brain setup

Create or resume one private Personal Brain for the authenticated person in their
current company. Empty is a valid result. Setup grants no permission to read coding
history, analyze company patches, interview the person or change global agent
instructions, hooks or auto mode settings.

## Copyable prompt

Replace `<instance-url>` with the intended Patchy instance, including a local dev
instance for evaluation:

> Set up or resume my private Personal Brain on <instance-url> using the maintained
> Patchy skill's Personal Brain reference. Reuse working installation and sign-in.
> Verify which person and company you act as, preserve any existing Brain, and
> verify that this agent can find it and read its brief. Start empty, then offer an
> optional bounded Codex history import and wait for my permission. Do not analyze
> company patches, ask an interview, or edit global instructions.

## Install and validate identity

Use the main skill's **Publishing** instructions directly for installation,
instance selection and sign-in; do not run the onboarding conversation or publish
a welcome page. Check for a working `patchy` first. If missing, use the intended
instance's `/llms.txt` install line. A working CLI is reused; `release_mismatch`
names the installer to run for an incompatible release.

Run `patchy status --json` to resolve the instance and available publishing key,
then `patchy whoami --json` to validate it with that instance. Carry an explicitly
chosen `--api-url <url>` throughout. A local token or successful install alone does
not identify its person and company. Continue only when `whoami` identifies the
intended person and company. If missing or rejected, use the existing `patchy
login` handoff and completion; repeat `whoami` afterwards. Surface corrupt local
state or an unreachable instance with the command's repair instructions.

Done when the instance has confirmed the intended identity; do not repeat a
working login or installer.

## Create or resume

Run `patchy brain setup --json` against that same instance. An optional `[dir]`
chooses the initial working copy. Otherwise the CLI uses its state directory,
scoped to the authenticated company and person. It never uses the current app as
the Brain. The platform lookup is authoritative; names and local paths are not
identity.

- `outcome: "existing"` preserves the Brain's code, knowledge and served version.
  No install, init, pull, build or publish runs. A new computer resolves the same
  Brain without its original working copy. Use an explicit `patchy pull <patchId>`
  into a new folder only when asked to edit it.
- `outcome: "created"` means a maintained empty tier 2 template was published
  privately and then confirmed through the current own-Brain lookup.
- A lost or interrupted publish keeps its saved key and payload in the existing
  pending-publish slot. Rerun the same command and directory. Never delete that
  slot, strip the patch id or publish a replacement to get past a refusal.
- A concurrent creator converges on the winner through lookup. Never publish
  into the returned existing patch as part of setup.
- A retired/deleted Brain needs the reported restore path; unavailable access
  needs repair. Do not create a replacement. An unrelated directory or pending
  publish is retained and refused; use the command's repair instructions.

The receipt includes `brain.patchId`, `address`, lifecycle `state`, current
`versionNumber` and `initialTemplateVersion`. The initial template version records
origin, not current code integrity. Rerunning setup never upgrades an existing
Brain. Do not report knowledge as empty merely because its original template was
empty; read its brief below.

Done when setup confirms a live persisted Brain. Its `agentAccess.verified: false`
is deliberate: a CLI publishing key is not an agent connection credential.

## Verify this agent's access

Use the existing Patchy MCP connection at the receipt's `agentAccess.mcpUrl`,
authorized as the same intended person and company:

1. Use `find_patches` to discover the Brain, matching the receipt's `patchId`.
2. Use `open_patch` on that patch and inspect its available tools.
3. Use `read_patch` to call the status and brief tools discovered by `open_patch`
   with their declared arguments. The maintained template names them `agent.status`
   and `agent.brief`, both taking `{}`.

If the connection is missing, use the client's ordinary Patchy MCP connection
flow and finish authorization before retrying. Do not repurpose the CLI's
publishing key as an agent credential, invent another invocation route, or claim
agent readiness from setup's receipt. An off company agent-access setting needs
an administrator's existing settings control; surface that blocker without
creating another Brain. If an existing personalized Brain lacks a compatible
brief or status tool, report that compatibility failure; never republish the
template to repair it during setup.

Done when this agent actually discovers the same patch and receives its status
and brief. Report the Brain link and private readership. For the maintained empty
template say "Your private Personal Brain is ready. It has no retained knowledge
yet." If access is blocked, report persistence and the specific remaining
connection/access step separately. Keep any retained knowledge out of setup
receipts, diagnostic logs and broadly visible descriptions.

## During patch work

For repo work, follow the release-bound project `patchy-loop` skill's
**Personal lessons during patch work**. For single-file work, use the same
instance and authenticated person as publishing. `patchy list --mine --json`
identifies the existing Brain by `scope: "personal"`; continue without one
when absent. This reads the platform's persisted identity and creates nothing.

Open that id through the person's existing Patchy MCP connection and inspect its
tools. Brief with the target patch's canonical id from its publish receipt; new
unpublished work waits until an id exists. Read candidate applicability and
evidence against the task. A later design decision can benefit from the same
taste without matching the original correction's words. Consult Company Brain
separately where available; keep company guidance distinct and honor its rules
and the current task. Access to company content does not authorize importing it.

When authorized to learn during this work, record useful preferences from clear
corrections, scoped to the target patch. Keep the person's short correction
separate from the agent's interpretation, mark inferred taste as inferred, and
retain only enough context to explain applicability. Search first to avoid
duplicates. Use a stable native source-event key where available, otherwise one
reusable `manual:` capture key. Supply only source locators actually available.
Silence and the agent's own proposals do not establish preferences. Conflicting
feedback governs the current task. Use the correction flow below when the Brain
supports it, instead of creating competing lessons. A rejected write is unrecorded, not a
reason to stop unrelated work. Explain material applications with the lesson id
and revision; its inspect/source tools and private page show the support.

For a Brain whose status exposes `writeFence`, read status **before preparing**
each capture and pass that fence as `expectedFence`. On `stale_write`, reread
and reconsider the prepared capture; merely substituting a current fence is
not enough. Never mint another event key to bypass `source_forgotten`.

## Correcting and forgetting

Discover the Brain's actual tools. Under the owner's instruction, inspect the
target lesson and read its evidence. Use `edit` with the inspected
`expectedRevision` and `expectedFence` to replace current guidance or narrow
applicability within its existing patch. Explain that editing replaces the
lesson without archiving old wording; its original supporting correction remains.

For forget, explain that the inspected lesson and its supporting correction,
context and source reference will be removed, while the original conversation
stays untouched. Resolve an ambiguous target before applying the authorized
forget. Pass that inspect's revision and fence. After `stale_write` or
`revision_changed`, inspect again, reconsider, and explain a changed removal
footprint before retrying. `already_absent` is safe. A retry receipt may describe
an earlier commit and is not proof that a lesson still exists: inspect if needed.
Confirm disappearance through the read tools, without printing memory into logs.

Fresh maintained version 3 and later Brains support correction and forgetting;
version 4 adds import identity coordination. Version 2 supports
capture and recall; version 1 supplied only empty brief/status. Setup preserves
existing Brains and never upgrades them. Do not republish a starter over an
existing Brain to obtain controls: supported upgrades must preserve content and
prevent older unguarded handlers from writing again. Report unavailable controls.

Keep retained content in the Brain, out of public repositories and diagnostic
output. Automatic consolidation and background learning remain separate increments. Source disconnect will stop future source access/learning;
it does not itself forget previously retained lessons.

## Optional bounded coding-history import

After setup, offer this separately; skipping leaves the existing Brain usable.
Use the intended published patch repo for lesson scope, never its name or a guessed
id. Unpublished work waits until it has a canonical id. Do not fetch company-patch
content under history permission.

1. Explain that coverage discovery reads local Codex metadata for this repo. With
   that scope agreed, run `patchy brain import --source codex --repo <repo> --scan
--json` on the same instance. `--codex <executable>` selects the existing Codex
   installation when it is not on PATH. It reuses its login and the `patchy` MCP
   connection configured for this exact instance; it never extracts credentials.
2. Explain the returned exclusions and eligible conversation count. Coverage is
   local active/archived text history, not the entire hosted account. Other repos,
   subagents, analysis sessions, attachments/images and supplied instructions are
   excluded. Missing stable native identity, oversized records and unavailable
   histories remain explicit. Account filtering is advisory, not proof of consent.
3. Explain that bounded snippets go to the configured Codex model/provider under
   its existing data handling. Ephemeral analysis avoids a saved analysis session;
   it does not promise provider-side deletion. Import retains minimized evidence
   and lessons in the private Brain, leaving original transcripts untouched.
4. Only after the person authorizes that scope, run the same command with
   `--allow-history` instead of `--scan`. `--max-events <n>` bounds this invocation
   (default 100, maximum 1000 new analyses; existing/suppressed events do not consume
   that budget). If `next` is non-null, `--after-event <next>` continues the
   traversal without a durable checkpoint. Continue only within the person’s
   authorized overall bound; otherwise report the remaining work. A missing
   anchor needs a fresh traversal, never a guessed replacement. No hooks or watcher
   are installed. Stopping ends
   processing; lessons already committed remain. Reruns resolve identities before
   analysis and have no local prose queue/checkpoint to resume.
5. Report the result honestly: `complete: false` means some coverage or work remains.
   Items use opaque fingerprints/reason codes; do not print source text, locators,
   model responses or task output in diagnostics. Inspect retained receipts through
   the private Brain tools, show sources intentionally to the owner, and use a
   scoped imported lesson in a fresh task through the existing normal-work flow.

Import requires actual compatible `status` (`historyImport: true`), `importSources`,
`resolveEvent`, `remember`, inspection, edit and forget tools. New maintained v4
Brains provide these; setup never upgrades existing Brains. On incompatibility,
report the upgrade prerequisite and preserve code/content. Development trials use
invented histories until the correction/forgetting stack's checks and acceptance
are established; an open PR alone is insufficient.

Known active manual locators and overlapping source copies are reconciled before
capture. An opaque forgotten manual key cannot be reverse-mapped to a source. Such an
unbound manual forget refuses history import, including after a concurrent
forget, while normal new corrections remain usable. Do not clear suppression,
replace the Brain or invent an alias. Active manual evidence without its original
source hash also conflicts; a current hash cannot prove the source was unchanged. Verified aliases
share one lesson/observation, and forgetting suppresses all of them. A changed
source revision conflicts instead of revising or recapturing it. Stale preparations
are discarded/reconsidered; unrelated items continue. Inferred guidance stays
marked, and current instructions/company rules still govern. No company-patch
analysis, second client, ongoing learning, consolidation or interview is added.
