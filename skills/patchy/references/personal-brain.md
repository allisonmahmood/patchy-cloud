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
> verify that this agent can find it and read its brief. Start empty; do not analyze
> coding history or company patches, ask an interview, or edit global instructions.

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
