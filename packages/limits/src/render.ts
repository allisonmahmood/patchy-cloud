import { registry, type LimitDefinition, type LimitId } from "./registry.js";

const entries = Object.entries(registry) as [LimitId, LimitDefinition][];

function table(rows: readonly [LimitId, LimitDefinition][]): string {
  return [
    "<!-- prettier-ignore -->",
    "| Limit id | Kind | Default | Unit | Scope | Measures | Refusal | Company override | Configuration |",
    "| --- | --- | ---: | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      ([id, limit]) =>
        `| \`${id}\` | ${limit.kind} | ${limit.default} | ${limit.unit} | ${limit.scope} | ${limit.measure} | ${limit.refusal === null ? "None" : `\`${limit.refusal}\``} | ${limit.overridable ? "Yes" : "No"} | ${limit.configuration ?? (limit.kind === "contract" ? "release" : "deployment")} |`
    )
  ].join("\n");
}

/** The contract ticket embeds this generated section in patchy-server. */
export function renderServerSkillLimits(): string {
  return [
    "## Limits",
    "",
    "Contract limits are fixed for this release. Operating limits below are current defaults, not capacity promises; a company may have overrides. Handle the listed refusals. Admission is counted per host replica.",
    "",
    `A frame may have ${registry["frame.outstanding"].default} requests outstanding, but company connections and action admission can refuse earlier. Callbacks and subscription re-runs do not spend the per-viewer call rate. Calls never automatically retry busy; subscriptions back off.`,
    "",
    preparation,
    "",
    "PGlite dev has one connection. It does not reproduce production connection contention, serialization conflicts or containment. A watchdog kill is not proof of CPU abuse. Use bounded batches for long actions.",
    "",
    table(
      entries.filter(
        ([id]) =>
          !id.startsWith("rate.") &&
          !id.startsWith("look.") &&
          !id.startsWith("invites.") &&
          !id.startsWith("oauth.") &&
          !id.startsWith("mcp.") &&
          !id.startsWith("feedback.") &&
          !id.startsWith("brain.") &&
          // A builder learns Models' limits from `patchy-models`, whose section is below.
          !id.startsWith("tier2.models.") &&
          !id.startsWith("models.")
      )
    ),
    ""
  ].join("\n");
}

const limit = (id: LimitId) => registry[id].default;
const seconds = (id: LimitId) => limit(id) / 1000;
const size = (id: LimitId) =>
  limit(id) % 1048576 === 0 ? `${limit(id) / 1048576} MiB` : `${limit(id)} bytes`;

/** The bounds section of the `patchy-models` skill: what a builder's model calls meet. */
export function renderModelsSkillLimits(): string {
  return [
    "## Bounds",
    "",
    "These are contract limits, fixed for this release, except the action slots' and the model pool's, which are current defaults; a company may have overrides of each of those but `tier2.models.replica`. A refusal past one names it in `limitId`, except `maxOutputTokens` and the typed-output bounds, refused `invalid_request` without one.",
    "",
    `- An action runs ${limit("models.calls.inFlight")} model calls at a time (\`models.calls.inFlight\`) and makes ${limit("models.calls.perAction")} in all (\`models.calls.perAction\`), across every role it declares, refused attempts included. Calls past ${limit("models.calls.inFlight")} wait in the action, unsent, in the order made. Past ${limit("models.calls.perAction")}, each call is refused \`limit_exceeded\`, nothing sent.`,
    `- Each model call also spends one of its invocation's ${limit("tier2.callbacks.count")} callbacks (\`tier2.callbacks.count\`), and its request and answer count toward its call tree's ${size("tier2.callbacks.bytes")} of callback bytes (\`tier2.callbacks.bytes\`), so a batch of large calls can be refused \`limit_exceeded\`, nothing sent, well before ${limit("models.calls.perAction")}. \`../patchy-server/SKILL.md\` describes both.`,
    `- Every call shares its action's ${seconds("tier2.action.deadline")}-second deadline (\`tier2.action.deadline\`), waiting included. A call left less than ${seconds("models.send.floor")} seconds to be sent is refused \`timeout\` with \`sent: false\` (\`models.send.floor\`). A sent call's provider request is cut off ${seconds("models.cutoff")} second before the deadline (\`models.cutoff\`) and refused \`timeout\` with \`sent: true\`.`,
    `- \`maxOutputTokens\` is an integer from 16 to ${limit("models.generate.maxOutputTokens")} (\`models.generate.maxOutputTokens\`).`,
    `- A typed output is at most ${limit("models.output.depth")} levels below its root object (\`models.output.depth\`) and ${limit("models.output.nodes")} parts in all (\`models.output.nodes\`), counting the root, every field, element and nullable, and each enum value.`,
    `- A call's arguments are at most ${size("models.ingress.bytes")} encoded (\`models.ingress.bytes\`), and the request Patchy would send, instructions, input, questions and schema together, at most ${size("models.request.bytes")} (\`models.request.bytes\`); past either it is refused \`too_large\`, nothing sent. An answer past ${size("models.answer.bytes")} (\`models.answer.bytes\`) is refused \`too_large\` with \`sent: true\`, none of it returned.`,
    `- On a published host each action starts in an action slot and holds it until it ends or joins the model pool: by default ${limit("tier2.actions.viewer")} in flight per viewer per patch, a person's pages together and their agent apart, and ${limit("tier2.actions.company")} per company, on each host replica (\`tier2.actions.viewer\`, \`tier2.actions.company\`). An action that finds either full is refused \`busy\` without waiting for a slot, before its handler runs, naming the limit in \`limitId\`, with \`retryAfter\` 1. \`../patchy-server/SKILL.md\` describes both.`,
    `- An action joins the model pool with its first model call that passes its checks and is admitted, and stays until it ends: ${limit("tier2.models.viewer")} such actions per person, across their patches, pages and agent, and ${limit("tier2.models.company")} per company, on each host replica (\`tier2.models.viewer\`, \`tier2.models.company\`), within one across companies (\`tier2.models.replica\`). A call can wait for capacity before it is sent; \`busy\` refuses it for capacity, nothing sent, naming the limit in \`limitId\`, with \`retryAfter\` 1 when it was refused without waiting. For a model call, only a draining host in \`patchy dev\` gives \`busy\` with \`retryAfter\` and no \`limitId\`.`,
    `- \`patchy dev\` makes at most ${limit("models.dev.calls.daily")} model calls a UTC day per company and person, across every repo (\`models.dev.calls.daily\`), counting each that passes its first checks, so one can count without reaching the provider; and ${limit("models.dev.calls.perMinute")} a minute per person on each host replica (\`models.dev.calls.perMinute\`), counted before the request is checked. Past either it is refused \`rate_limited\` with \`retryAfter\`, nothing sent. Published patches don't count against them.`,
    ""
  ].join("\n");
}

const preparation = `After company task admission, a top-level call gets ${seconds("tier2.prepare.deadline")} seconds (\`tier2.prepare.deadline\`) to read the bundle and get a ready version process. Expiry returns \`busy\` under that limit before the handler runs. Wait one second before trying again. The execution deadline starts once the process is ready. Mutation retries, backoff and one rebind after a pre-dispatch refusal use the time left. Nested calls reuse the parent's process and take the earlier of their own and the parent's deadlines.`;

export function renderLimitsMarkdown(): string {
  return [
    "# Limits",
    "",
    "Generated from `packages/limits/src/registry.ts`. Run `pnpm --filter @patchy/limits render-docs` after changing the registry. Do not edit this file by hand.",
    "",
    "Contract limits are constants in the release. Production deployment configuration cannot change them; tests can inject explicit contract values. Operating limits have deployment defaults and, where marked, per-company overrides. Runtime, the callback gateway and the execution supervisor enforce the tier 2 bounds below.",
    "",
    "## Configuration and overrides",
    "",
    "`OperatingLimits` loads `PATCHY_LIMITS_JSON`, a JSON object mapping managed operating limit ids to positive finite numbers. Unknown ids, contract ids and rows marked `legacy` are refused. An omitted id uses its registry default. The deployment revision is a SHA-256 digest of the sorted, resolved managed operating values, including release defaults. It changes automatically when an effective value changes; there is no operator-maintained revision variable.",
    "",
    "Tier 2 enforcers read `OperatingLimits.get`. Existing control-plane rates and the host backend budget retain their named environment variables or fixed defaults. Their rows are marked `legacy` in the registry and are refused by both the JSON configuration and the override controller, including reads, rather than reported with a value that might not be enforced. Existing runtime and frame contract bounds read the registry and are not deployment-configurable.",
    "",
    "Controller code uses `OperatingLimits.setOverride` and `removeOverride`, never row edits. Each write records the company, limit id, actor, timestamp, old and new effective values, old and new override values, and configuration revision. Removing an override restores the current deployment value. `get` returns the effective value with `{ deploymentRevision, overrideRevision }`; `history` returns the changes. The durable company revision advances atomically with each change and survives removal. The deployment revision distinguishes changes to the deployment defaults, so a measurement identifies both settings in force.",
    "",
    "Host-wide limits cannot have company overrides. Per-company admission counters remain per host replica. A limit refusal identifies `code`, `scope`, `limitId` and the effective `value`, with `retryAfter` in seconds only where retrying is safe.",
    "",
    "## Registry",
    "",
    table(entries),
    "",
    "## Generation for the server skill",
    "",
    "`renderServerSkillLimits()` from `@patchy/limits/render` generates the limits section for the `patchy-server` skill, and `renderModelsSkillLimits()` the bounds section for the `patchy-models` skill. `pnpm --filter @patchy/limits render-docs --skill` prints the server's section. The normal `render-docs` command updates this document, the checked-in snapshot at `packages/limits/generated/server-skill-limits.md`, and the marked sections in `packages/sdk/skills/patchy-server/SKILL.md` and `packages/sdk/skills/patchy-models/SKILL.md`; tests fail if any output is stale.",
    "",
    "## Units and settlement",
    "",
    "All byte limits, including process RSS and Fargate memory, are recorded in bytes. Defaults use binary multiples where the decision names KiB, MiB or GiB; Fargate memory defaults are converted from MiB. Deadlines, idle windows and retention periods are milliseconds; retry delays on the wire are seconds. A scope of viewer may be further bound to a patch or document as the measure column states.",
    "",
    preparation,
    "",
    "At a caller deadline, effects are fenced and cancellation begins. It does not promise rollback by that instant. An unresolved mutation commit is `unknown_outcome`, not `handler_timeout`; settlement destroys an unresolved connection after its cleanup bound. Query and mutation cancellation use their caller deadlines. No per-invocation CPU or memory guarantee is claimed.",
    "",
    "## Runaway code and residency",
    "",
    `The execution supervisor probes and samples process CPU/RSS every ${registry["execution.probe.interval"].default} ms while a process loads or serves a call, and an idle one once its last good probe is a second old. It kills a process still running at its caller deadline plus ${registry["tier2.query.kill"].default - registry["tier2.query.deadline"].default} ms, after ${registry["execution.stall"].default} ms without a successful probe, or at ${registry["execution.process.rss"].default} bytes RSS. V8's old generation is capped 192 MiB below that line, and a process V8 aborts for heap ends as memory too. Every in-flight attempt is reported to the host for commit-outcome classification; a kill alone never establishes rollback.`,
    "",
    `Residency permits ${registry["execution.residency.processes"].default} loaded version processes and ${registry["execution.residency.bytes"].default} bytes of aggregate private memory, or three quarters of the box's if that is less, including the supervisor, bundles, reports and overlapping versions. Enforcement continues while processes are loaded. Memory pressure evicts the largest idle process first; otherwise the oldest idle process goes first. If none is idle, new work receives busy. Processes idle for ${registry["execution.process.idle"].default} ms are reaped.`,
    "",
    "The local executor applies the aggregate ceiling only to supervised workerd processes. Its PGlite, fixture and Vite host does not consume that budget. The dedicated fleet supervisor retains host-inclusive accounting; both modes keep the same process count, per-process RSS and watchdog enforcement.",
    "",
    "Process reports retain CPU seconds and peak RSS sampled before the operating system removes the process record. The host receives and acknowledges these reports over the private management channel. CPU is attributed to the patch version, not individual invocations. The company task is the security boundary; process separation provides availability isolation. Local execution uses the same watchdog but proves neither Fargate containment nor per-invocation CPU or memory isolation.",
    "",
    "## Company tasks and the fleet",
    "",
    "A company task is a box of one of two sizes. A full box is half a vCPU and 1 GiB. A small box is a quarter vCPU with the same memory, for a company with exactly one active member while the fleet's small-boxes switch is on; the switch is off by default. The host asks for either size at launch, over the exec task definition's own one vCPU and 2 GiB, which is what it launches another release's spares at during a deploy. With it off every claim is full, and a small box still bound keeps its size until its tail ends. `execution.task.cpu` and `execution.task.memory` are not read.",
    "",
    `The controller targets, for full spares, ceil(max(${registry["execution.pool.spares"].default}, full wakes per millisecond over ${registry["execution.pool.wakeWindow"].default} ms times measured full cold-start milliseconds)) plus distinct companies currently waiting for a full box on an empty pool (for the current revision only; staged revisions warm to the floor). While small boxes are on, the current revision also keeps small spares to ceil(max(${registry["execution.pool.smallSpares"].default}, the same for small)) plus companies waiting for a small box; a one-member company takes a full spare when no small one is ready, and a wake counts toward the size of the spare it took. Surplus ready spares above each size's target are trimmed newest-first after ${registry["execution.pool.wait"].default} ms unused. Spares, bound tasks and draining tasks share the ${registry["execution.fleet.budget"].default}-vCPU fleet budget: each counts its own vCPU, one never verified at readiness counts as a full box, and a spare is reserved only with a full box's room left. Small spares are reserved only when no full deficit was refused for budget. One replica holds the ${registry["execution.housekeeping.lease"].default} ms housekeeping lease; passes run every ${registry["execution.housekeeping.interval"].default} ms.`,
    "",
    `A first open waits at most ${registry["execution.pool.wait"].default} ms for a company task binding. The shell holds calls within its normal byte and outstanding-call bounds, shows the starting cover after two seconds and refuses held calls busy on start_failed, without replay. It retries binding with backoff while open. A worker agent's call waits inside its request for the bind for as long, holding its in-flight slot; past that it is refused busy with 15 seconds to wait. The preparation budget begins after company task admission. Release follows ${registry["execution.company.idle"].default} ms (${registry["execution.company.smallIdle"].default} ms on a small box) with no active tier 2 documents and no admitted work, including nested calls, retries and cleanup. A worker agent's call keeps the task ${registry["execution.company.agentIdle"].default} ms after it settles, nested work and cleanup included, on a clock of its own that never touches the documents'; the task is released once no document holds it, no admitted work is in flight and both have run out. A connected document is active until it goes ${registry["execution.document.idle"].default} ms without its first stream, a change to its subscriptions or a call from its viewer; reconnects, reconciliation and other people's writes do not count. An inactive document stays ready: its next call and live updates bind the company on demand. The controller fences admissions before stopping a task; released tasks never become spares.`,
    "",
    `Across host replicas and versions, ${registry["execution.breaker.kills"].default} watchdog kills within ${registry["execution.breaker.window"].default} ms pause the patch for ${registry["execution.breaker.pause"].default} ms. Admission returns patch_paused with retryAfter. A new publish clears the pause; rollback and sharing changes do not. The breaker is off in the no-pool development executor.`,
    "",
    "Binding history meters company bound seconds through the provider's observed stop time, including reconciliation after a lost task. Supervisor process reports are stored before acknowledgement. These records do not depend on best-effort wide-event delivery.",
    ""
  ].join("\n");
}
