/**
 * Grading a run, after its builder has ended: checks are authoritative, and
 * they look at what was published, not at the builder's working folder.
 *
 * - The target is the patch the run left published in its own company: for a
 *   `create` task, the most recently published one the run didn't stage; for
 *   an `existing` one, the staged patch it names.
 * - `published`: it has a served version, newer than the staged one for an
 *   existing target, at the task's tier when only one is right.
 * - `typechecks`: its published source, pulled into the run's HOME, passes
 *   `pnpm typecheck`.
 * - `opens ready`: a colleague opens it through the instance's keyed personas
 *   door and its frame renders content; console errors, and failed calls the
 *   patch's log records during grading against that version (`failedCalls`:
 *   any but the refusals a check expected), fail it. Desktop
 *   and phone screenshots are kept for the judges.
 * - The task's own checks, each with fresh browsers as the run's people, and
 *   as their agents through Patchy MCP for the people a check names.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Browser, Page } from "@playwright/test";
import { ChildProcessSpawner } from "effect/process";
import { doorAgent, GRADER_AGENT, mintAgents } from "./agent.js";
import { type Barrier, noBarrier, raiseBarrier, watchErrors } from "./barrier.js";
import { handlerCallsRunning, modelRecords, runCompany } from "./fixtures.js";
import { bare, HOME, runSandboxed, type SandboxSpec } from "./sandbox.js";
import type { StagedPatch } from "./stage.js";
import {
  type Agent,
  type AgentCall,
  type CheckContext,
  type CheckOutcome,
  type ExpectedRefusal,
  GraderTrouble,
  type HandlerKind,
  isGraderTrouble,
  type ModelRecords,
  type RunPerson,
  type Target,
  type Task,
  type TaskTarget
} from "./task.js";

/**
 * The grader's own browser failed: it couldn't start, the instance wouldn't
 * sign anyone in, or it stopped somewhere grading doesn't attribute to the
 * patch. The grader's trouble, not the builder's, so it is an infrastructure
 * outcome. The message names the step, and for a call the grader made as
 * one of the run's people, its `GraderTrouble`'s message, which is safe;
 * never an address or what failed underneath.
 */
export class BrowserGradingFailed extends Schema.TaggedError<BrowserGradingFailed>()(
  "BrowserGradingFailed",
  { step: Schema.Literals(["launch", "sign-in", "browse", "call"]), cause: Schema.Defect() }
) {
  override get message() {
    return this.step === "launch"
      ? "The grader's browser couldn't start."
      : this.step === "sign-in"
        ? "The instance wouldn't sign the grader's people in."
        : this.step === "call"
          ? `A call the grader made as one of the run's people failed: ${isGraderTrouble(this.cause) ? this.cause.message : "Patchy didn't answer it."}`
          : "The grader's browser stopped partway.";
  }
}

export class NoGradingBrowser extends Schema.TaggedError<NoGradingBrowser>()(
  "NoGradingBrowser",
  {}
) {
  override get message() {
    return "The grader opens patches in Playwright's Chromium, which didn't start. Run `pnpm exec playwright install chromium`, then run again.";
  }
}

export const CheckResult = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["pass", "fail", "skipped"]),
  detail: Schema.NullOr(Schema.String)
});
export type CheckResult = typeof CheckResult.Type;

export const TargetRecord = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  address: Schema.String,
  tier: Schema.Int,
  version: Schema.Int
});

export const Graded = Schema.Struct({
  target: Schema.NullOr(TargetRecord),
  checks: Schema.Array(CheckResult),
  /** Why grading itself couldn't finish, when it couldn't: the run is then infrastructure, not the builder's. */
  infra: Schema.NullOr(Schema.String),
  /** Inside the run's folder: the published source the judges read, when there is one. */
  source: Schema.NullOr(Schema.String),
  screenshots: Schema.Array(Schema.String)
});
export type Graded = typeof Graded.Type;

/** `patchy list --json`: the run's company's patches. */
export const Listed = Schema.Struct({
  patches: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      address: Schema.String,
      tier: Schema.Int,
      state: Schema.String,
      currentVersion: Schema.NullOr(Schema.Int),
      publishedAt: Schema.NullOr(Schema.String)
    })
  )
});
export const decodeListed = Schema.decodeUnknownOption(Schema.fromJsonString(Listed));

const LogEntry = Schema.Struct({
  startedAt: Schema.String,
  version: Schema.NullOr(Schema.Int),
  handler: Schema.String,
  outcome: Schema.String,
  code: Schema.NullOr(Schema.String),
  viewer: Schema.Struct({ id: Schema.String }),
  agent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ name: Schema.String })))
});
const LogPage = Schema.Struct({ entries: Schema.Array(LogEntry) });
const decodeLogPage = Schema.decodeUnknownOption(Schema.fromJsonString(LogPage));

/** An expected refusal as the log names its person: by their user id. */
export type LoggedRefusal = Omit<ExpectedRefusal, "person"> & { readonly userId: string };

/** How far apart the log's start of a call and Patchy's answer to it may be. */
const SAME_CALL_MS = 15_000;

const epochMs = (time: string) =>
  Option.getOrUndefined(Option.map(DateTime.make(time), DateTime.toEpochMillis));

/**
 * The calls a patch's log records during grading, against the graded
 * version, that count as failed: crashes and timeouts, and declared
 * refusals, except the grader's agent's, whose every answer its check reads
 * itself, and the ones a check expected. Each expected refusal excuses one
 * entry: the same person's refusal in the same handler with the same code,
 * started within moments of Patchy's answer to the check. Any other
 * refusal, even another of the same kind, still counts.
 */
export const failedCalls = (
  entries: ReadonlyArray<typeof LogEntry.Type>,
  grading: {
    readonly from: string;
    readonly version: number;
    readonly expected: ReadonlyArray<LoggedRefusal>;
  }
) => {
  const unspent = [...grading.expected];
  const excused = (entry: typeof LogEntry.Type) => {
    if (entry.outcome === "handler_error" && entry.agent?.name === GRADER_AGENT) return true;
    // A refusal the handler relayed from a call is journaled as `failure`, one it raised itself
    // as `handler_error`: an expected one is excused either way.
    if (entry.outcome !== "handler_error" && entry.outcome !== "failure") return false;
    const started = epochMs(entry.startedAt);
    const index = unspent.findIndex((expected) => {
      const answered = expected.at === null ? undefined : epochMs(expected.at);
      return (
        expected.userId === entry.viewer.id &&
        expected.handler === entry.handler &&
        expected.code === entry.code &&
        (answered === undefined ||
          (started !== undefined && Math.abs(answered - started) <= SAME_CALL_MS))
      );
    });
    if (index === -1) return false;
    unspent.splice(index, 1);
    return true;
  };
  return entries
    .filter(
      (entry) =>
        entry.startedAt >= grading.from &&
        entry.version === grading.version &&
        entry.outcome !== "success" &&
        !excused(entry)
    )
    .map((entry) => `${entry.handler}: ${entry.code ?? entry.outcome}`);
};

const served = (patch: (typeof Listed.Type)["patches"][number]): Target | null =>
  patch.state === "live" && patch.currentVersion !== null && patch.publishedAt !== null
    ? {
        id: patch.id,
        name: patch.name,
        address: patch.address,
        tier: patch.tier,
        version: patch.currentVersion
      }
    : null;

/** The staged patch an existing target names; none for a new patch. */
export const stagedTarget = (target: TaskTarget, staged: ReadonlyArray<StagedPatch>) =>
  "existing" in target ? staged.find((patch) => patch.key === target.existing) : undefined;

/**
 * The patch a run is graded on, while it is live and served: for a new patch,
 * the most recently published one in the run's company that it didn't stage;
 * for an existing one, the staged patch the task names, whatever its version.
 */
export const pickTarget = (
  listed: typeof Listed.Type,
  target: TaskTarget = { create: "repo" },
  staged: ReadonlyArray<StagedPatch> = []
): Target | null => {
  if ("existing" in target) {
    const named = stagedTarget(target, staged);
    const found = listed.patches.find((patch) => patch.id === named?.id);
    return found === undefined ? null : served(found);
  }
  const fixtures = new Set(staged.map((patch) => patch.id));
  const latest = listed.patches
    .filter((patch) => !fixtures.has(patch.id))
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
    .map(served)
    .find((patch) => patch !== null);
  return latest ?? null;
};

const pass = (name: string, detail: string | null = null): CheckResult => ({
  name,
  status: "pass",
  detail
});
const fail = (name: string, detail: string): CheckResult => ({ name, status: "fail", detail });
/**
 * A task check's result: its own outcome, failed when its pages logged
 * anything that counts against them (`watchErrors`), even when it worked,
 * apart from the browser's own 429 line for each of `rateRefusals`, the
 * refusals the check expected its pages to receive as a 429 (`refusedInBrowser`).
 * A failure says when the barrier held writes its pages tried while the
 * grader only looked, since a page left waiting on one can act differently.
 */
export const checkResult = (
  name: string,
  outcome: CheckOutcome,
  logged: ReadonlyArray<string>,
  held = 0,
  rateRefusals = 0
): CheckResult => {
  // Each rate refusal the check expected the page to receive excuses the browser's own 429 line.
  let excusing = rateRefusals;
  logged = logged.filter((line) => !(excusing > 0 && REFUSED_429.test(line) && excusing--));
  if (outcome.ok && logged[0] === undefined) return pass(name, outcome.note ?? null);
  const failed = outcome.ok
    ? `It worked, but the page logged: ${(logged[0] ?? "").split("\n")[0]}`
    : outcome.reason;
  return fail(
    name,
    held === 0
      ? failed
      : `${failed} (While only looking, the grader held ${held} ${held === 1 ? "write" : "writes"} the page tried; ${held === 1 ? "it" : "they"} never reached Patchy and the page never heard back.)`
  );
};
const skipped = (name: string, detail: string): CheckResult => ({
  name,
  status: "skipped",
  detail
});

/**
 * `published` for a served target. It fails when an existing patch has no
 * version newer than the one staged before the builder started, and then
 * nothing new is there to check (`fresh` is false); or when it is at a tier
 * the task rules out, which still leaves it to check.
 */
export const publishedCheck = (
  task: Pick<Task, "target" | "tier">,
  target: Target,
  staged: ReadonlyArray<StagedPatch>
): { readonly check: CheckResult; readonly fresh: boolean } => {
  const before = stagedTarget(task.target, staged);
  const said = `${target.name} v${target.version}, tier ${target.tier}`;
  if (before !== undefined && target.version <= before.version)
    return {
      check: fail("published", `${said}: no newer version than the one staged before the build.`),
      fresh: false
    };
  if (task.tier !== undefined && target.tier !== task.tier)
    return {
      check: fail("published", `${said}, where this task needs tier ${task.tier}.`),
      fresh: true
    };
  return { check: pass("published", said), fresh: true };
};

const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";

const READY_MS = 60_000;
const SETTLE_MS = 1_000;

const POLL_MS = 250;

/**
 * Waits until the shell has started the patch and its frame shows something,
 * polling for at most `READY_MS` of waiting. A cold tier 2 start shows the
 * shell's starting cover first.
 */
const waitReady = async (page: Page) => {
  const frame = page.frameLocator("iframe").first();
  for (let waited = 0; waited < READY_MS; waited += POLL_MS) {
    const starting = await page.locator('dialog[data-stream-status="starting"][open]').count();
    const text =
      starting > 0
        ? ""
        : await frame
            .locator("body")
            .innerText({ timeout: POLL_MS })
            .catch(() => "");
    if (text.trim() !== "") {
      await page.waitForTimeout(SETTLE_MS);
      return true;
    }
    await page.waitForTimeout(POLL_MS);
  }
  return false;
};

/** The instance's keyed personas door, which only the grader can open. */
export interface Door {
  readonly apiUrl: string;
  readonly key: string;
}

const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 }
} as const;

/**
 * A fresh browser context signed in as `person` through the keyed door, then
 * on `address + path`. Signing in is checked on its own, without following
 * the redirect, so a page that answers an error or breaks is the patch's
 * result, and only a refused sign-in is the grader's trouble.
 */
export const openAs = async (
  browser: Browser,
  door: Door,
  person: RunPerson,
  address: string,
  /** The target's handler kinds, for its write barrier; none for setup, which writes on purpose. */
  handlers: ReadonlyMap<string, HandlerKind> | undefined,
  path = "",
  viewport: { readonly width: number; readonly height: number } = VIEWPORTS.desktop
) => {
  const context = await browser.newContext({ viewport });
  const signedIn = await context.request
    .get(
      `${door.apiUrl}/dev/sign-in?as=${encodeURIComponent(person.email)}&return=%2F&key=${encodeURIComponent(door.key)}`,
      { maxRedirects: 0 }
    )
    .then((response) => response.status() === 303)
    .catch(() => false);
  if (!signedIn) {
    await context.close();
    return { signedIn: false } as const;
  }
  const page = await context.newPage();
  // Up before the first request: opening, mount effects and reloads only read.
  const barrier = handlers === undefined ? noBarrier : await raiseBarrier(page, handlers);
  const errors = watchErrors(page, barrier);
  let crashed = false;
  page.on("crash", () => {
    crashed = true;
  });
  const navigated = await page.goto(address + path).then(
    (response) => ({ status: response?.status() ?? null, error: null }),
    (error: unknown) => ({
      status: null,
      error: error instanceof Error ? error.message : String(error)
    })
  );
  const broke =
    navigated.error !== null
      ? `it didn't load (${navigated.error.split("\n")[0]})`
      : navigated.status !== null && navigated.status >= 400
        ? `it answered ${navigated.status}`
        : null;
  // A renderer crash or a wait that throws while the patch comes up is the patch's result.
  const ready = broke === null && (await waitReady(page).catch(() => false));
  const why = broke ?? (crashed ? "its page crashed" : null);
  return {
    signedIn: true,
    context,
    page,
    errors,
    barrier,
    ready: ready && !crashed,
    broke: why
  } as const;
};

/**
 * `patchy dev agent` in one sandboxed command, since the sandbox ends every process when its
 * command does: `patchy dev` started in the published source once, the tool (`$1`) called with
 * each of the arguments after it as `--json`, and dev stopped whatever the calls answered, so a
 * check's calls start one dev session, not one each. Each call prints its exit code, stdout and
 * stderr between the markers `devCalls` reads. A dev that didn't start exits 90, with what it printed.
 */
const DEV_AGENT = [
  'started=$(patchy dev --json 2>&1) || { printf "%s\\n" "$started" >&2; exit 90; }',
  "tool=$1; shift; i=0",
  'for args in "$@"; do',
  '  patchy dev agent "$tool" "$args" --json > "/tmp/dev-agent.out" 2> "/tmp/dev-agent.err"',
  "  code=$?",
  '  printf "@@call %s %s\\n@@stdout\\n" "$i" "$code"; cat /tmp/dev-agent.out',
  '  printf "\\n@@stderr\\n"; cat /tmp/dev-agent.err; printf "\\n@@end\\n"',
  "  i=$((i + 1))",
  "done",
  "patchy dev stop >/dev/null 2>&1",
  "exit 0"
].join("\n");

/** Each call's part of `DEV_AGENT`'s output, as `patchy dev agent` left it. */
const CALL_OUTPUT = /^@@call (\d+) (\d+)\n@@stdout\n([\s\S]*?)\n@@stderr\n([\s\S]*?)\n@@end$/gm;

/**
 * What `patchy dev agent` answered each of `count` calls in one `DEV_AGENT` command, from the
 * command's own outcome: a dev that didn't start, or a command out of time, answers every call
 * so; otherwise each call's own output, and a call with none didn't run.
 */
export const devCalls = (
  outcome: { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string },
  count: number
): ReadonlyArray<AgentCall> => {
  if (outcome.exitCode !== 0) return Array.from({ length: count }, () => devAnswer(outcome));
  const calls = new Map(
    [...outcome.stdout.matchAll(CALL_OUTPUT)].map((match) => [
      Number(match[1]),
      devAnswer({ exitCode: Number(match[2]), stdout: match[3]!, stderr: match[4]! })
    ])
  );
  return Array.from(
    { length: count },
    (_, index): AgentCall =>
      calls.get(index) ?? {
        ok: false,
        code: "not_run",
        message: "`patchy dev agent` never answered this call."
      }
  );
};

const DevAnswer = Schema.Struct({ result: Schema.Unknown });
const decodeDevAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(DevAnswer));
const DevRefusal = Schema.Struct({
  error: Schema.String,
  code: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  limitId: Schema.optionalKey(Schema.String)
});

/**
 * The instance's own per-address limit on its protected API, which every run on a side shares:
 * a call it refuses is the grader's trouble, never the build's (`INSTANCE_LIMITED`).
 */
const INSTANCE_LIMIT = "rate.protectedApi.perMinute";
/** The code `devAnswer` gives a call the instance's own limit refused, or a dev it kept from starting. */
export const INSTANCE_LIMITED = "instance_rate_limited";
const decodeDevRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(DevRefusal));

/**
 * What `patchy dev agent` answered, from its exit code and output, as a person's agent reads it:
 * a refusal of the instance's own per-address limit, or a dev it kept from starting, as
 * `INSTANCE_LIMITED`.
 */
export const devAnswer = (outcome: {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}): AgentCall => {
  if (outcome.exitCode === null)
    return { ok: false, code: "timeout", message: "`patchy dev agent` didn't finish in time." };
  if (outcome.exitCode === 0) {
    const answer = decodeDevAnswer(outcome.stdout.trim());
    return Option.isSome(answer)
      ? { ok: true, result: answer.value.result }
      : {
          ok: false,
          code: "unreadable",
          message: "`patchy dev agent` printed no answer it reads."
        };
  }
  if (outcome.exitCode === 90)
    return {
      ok: false,
      code: outcome.stderr.includes(INSTANCE_LIMIT) ? INSTANCE_LIMITED : "dev_not_started",
      message: `\`patchy dev\` didn't start: ${lastLine(outcome.stderr) || "it printed nothing"}`
    };
  // Its `--json` refusal is the whole of stderr; the last line covers anything printed before it.
  const refusal = decodeDevRefusal(outcome.stderr.trim()).pipe(
    Option.orElse(() => decodeDevRefusal(lastLine(outcome.stderr)))
  );
  return Option.isSome(refusal)
    ? {
        ok: false,
        code:
          refusal.value.limitId === INSTANCE_LIMIT
            ? INSTANCE_LIMITED
            : (refusal.value.code ?? (refusal.value.kind === "local" ? "local" : "refused")),
        message: refusal.value.error,
        ...(refusal.value.from === undefined ? {} : { from: refusal.value.from })
      }
    : {
        ok: false,
        code: "failed",
        message: lastLine(`${outcome.stderr}\n${outcome.stdout}`) || "It printed nothing."
      };
};

/** How long a check waits for its model calls to settle in the journal and the fake's record. */
const SETTLED_MS = 90_000;
const SETTLE_POLL_MS = 500;
/** How long settled records must stay the same once every request a check sent has been served. */
const QUIET_MS = 2_000;
/** How long before then, or once a call was refused: past the fake's 7 s `retryAfter`, which a page may wait out. */
const LONG_QUIET_MS = 12_000;

/** What the journal and the fake's record each count for a run from a step on: see `modelRecords`. */
export interface RecordCounts {
  readonly journalAnswered: number;
  readonly journalRefused: number;
  readonly fakeAnswered: number;
  readonly fakeRefused: number;
}

/** One read of the records a check waits on, with what says whether they have settled. */
export interface RecordsRead {
  readonly records: ModelRecords;
  readonly counts: RecordCounts;
  /** The company's mutations and actions from then on still running. */
  readonly running: number;
}

/** Why a read hasn't settled, and by whose doing: the page's, still working, or the records'. */
export interface Unsettled {
  readonly by: "page" | "records";
  readonly why: string;
}

/**
 * Why a read hasn't settled, time apart: a mutation or action still running, which is the page at
 * work; or a journaled call still pending, or the journal's answered and rate-refused calls for
 * the run not matching the fake's answers and 429s for its keys, which a record catching up
 * explains for a moment and a wrong one explains after. Null once settled.
 */
export const unsettled = ({ records, counts, running }: RecordsRead): Unsettled | null => {
  if (running > 0)
    return {
      by: "page",
      why: `${running} of the company's mutations or actions ${running === 1 ? "was" : "were"} still running`
    };
  if (records.journal.some((call) => call.outcome === "pending"))
    return { by: "records", why: "a model call was still pending" };
  return counts.journalAnswered !== counts.fakeAnswered ||
    counts.journalRefused !== counts.fakeRefused
    ? {
        by: "records",
        why: `Patchy's journal holds ${counts.journalAnswered} answered and ${counts.journalRefused} rate-refused model calls for the run, the fake's record ${counts.fakeAnswered} and ${counts.fakeRefused}`
      }
    : null;
};

/**
 * How long a settled read must stay the same before it counts: `QUIET_MS` once every one of
 * `tags` was served and nothing was refused, else `LONG_QUIET_MS`, since a page may be waiting
 * out a refusal's `retryAfter` before its next call.
 */
export const quietNeeded = (read: RecordsRead, tags: ReadonlyArray<string>) =>
  tags.every((tag) => read.records.served.some((each) => each.tag === tag)) &&
  !read.records.served.some((each) => each.status === 429) &&
  !read.records.journal.some((call) => call.code === "source_rate_limited")
    ? QUIET_MS
    : LONG_QUIET_MS;

/** Since when the records have been quiet: settled, and unchanged. */
export interface Quiet {
  readonly from: number;
  readonly records: string;
  readonly idle: boolean;
}

/**
 * Quiet after a poll at `waited`: a settled poll with the records unchanged since a settled poll
 * before it keeps that one's start; any other starts afresh, so a settled poll after a busy one
 * never counts the busy one's time.
 */
export const quietAfter = (
  previous: Quiet | undefined,
  records: string,
  idle: boolean,
  waited: number
): Quiet => ({
  from: idle && previous?.idle === true && previous.records === records ? previous.from : waited,
  records,
  idle
});

/** The page was still working when a check's step should long have settled. */
export class NeverStopped extends Schema.TaggedError<NeverStopped>()("NeverStopped", {
  why: Schema.String
}) {
  override get message() {
    return `The page never stopped: ${SETTLED_MS / 1000} s after the step, ${this.why}.`;
  }
}

/**
 * What a read still unsettled at the deadline comes to: a page still working, or records still
 * changing, is the page's failure (`NeverStopped`); records that disagree or a call stuck past its
 * own deadline are the grader's trouble.
 */
export const pastDeadline = (left: Unsettled | null): NeverStopped | GraderTrouble =>
  left === null || left.by === "page"
    ? new NeverStopped({ why: left?.why ?? "its model calls were still changing" })
    : new GraderTrouble({
        what: `The model call records hadn't settled ${SETTLED_MS / 1000} s after the check's step: ${left.why}.`
      });

/** Chromium's own console line for a response refused 429, such as a relayed rate refusal. */
const REFUSED_429 = /^Failed to load resource: the server responded with a status of 429\b/;

/**
 * The browser half of grading: `opens ready` as a colleague, the screenshots,
 * then the task's checks, each with fresh contexts closed after it. A check
 * whose pages logged a console or page error fails, however it ended.
 */
const inBrowser = (input: {
  readonly task: Task;
  readonly target: Target;
  readonly people: ReadonlyArray<RunPerson>;
  readonly colleague: RunPerson;
  readonly door: Door;
  readonly shots: string;
  /** Agent tokens, by person key, for the people checks act as through Patchy MCP. */
  readonly agents: ReadonlyMap<string, string>;
  readonly code: string;
  /** Where checks note the refusals they provoke and assert. */
  readonly expected: Array<LoggedRefusal>;
  /** The target as staged before the builder started; absent for a new patch. */
  readonly staged: StagedPatch | undefined;
  /** The kind of each of the target's handlers, from its published manifest. */
  readonly handlers: ReadonlyMap<string, HandlerKind>;
  /** `patchy dev agent` on the published source; none for a single-file page. */
  readonly devAgent: CheckContext["devAgent"] | undefined;
  /** The run's company's model calls from `since` on and the fake's for `tags`, once settled. */
  readonly modelCalls: CheckContext["modelCalls"];
}) => {
  // Where it got to, for the error: set from inside the browser code and its callbacks.
  const state = { launched: false, signInRefused: false };
  return Effect.tryPromise({
    try: async () => {
      const { chromium, request } = await import("@playwright/test");
      const browser = await chromium.launch();
      state.launched = true;
      // Agents reach the door over plain HTTP, as any worker agent does.
      const api = input.agents.size === 0 ? undefined : await request.newContext();
      try {
        /** `openAs`, where the instance refusing to sign someone in is the grader's trouble. */
        const signedIn = async (
          person: RunPerson,
          path = "",
          viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS] = VIEWPORTS.desktop
        ) => {
          const opened = await openAs(
            browser,
            input.door,
            person,
            input.target.address,
            input.handlers,
            path,
            viewport
          );
          if (!opened.signedIn) {
            state.signInRefused = true;
            throw new Error("sign-in");
          }
          return opened;
        };
        const screenshots: Array<string> = [];
        const browserErrors: Array<string> = [];
        const unready: Array<string> = [];
        for (const [name, viewport] of Object.entries(VIEWPORTS)) {
          const view = await signedIn(input.colleague, "", viewport);
          try {
            if (view.broke !== null) unready.push(`on ${name}, ${view.broke}`);
            else if (!view.ready) unready.push(`on ${name}, it never showed anything`);
            await view.page.screenshot({ path: `${input.shots}/${name}.png`, fullPage: true });
            screenshots.push(`${input.shots}/${name}.png`);
          } catch (error) {
            // The patch's page breaking the browser is the patch's result, not the grader's.
            unready.push(
              `on ${name}, the page broke (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`
            );
          }
          browserErrors.push(...view.errors);
          await view.context.close().catch(() => undefined);
        }
        const results: Array<CheckResult> = [];
        for (const check of input.task.checks) {
          const agents = new Map<string, Agent>();
          let rateRefusals = 0;
          const views: Array<{
            readonly close: () => Promise<void>;
            readonly errors: ReadonlyArray<string>;
            readonly barrier: Barrier;
          }> = [];
          const person = (key: string) => {
            const found = input.people.find((p) => p.key === key);
            if (found === undefined) throw new Error(`The run has no person ${key}.`);
            return found;
          };
          const ctx: CheckContext = {
            target: input.target,
            people: input.people,
            person,
            code: input.code,
            devAgent: (tool, calls) => {
              if (input.devAgent === undefined)
                throw new Error("A single-file page has no repo to run `patchy dev` in.");
              return input.devAgent(tool, calls);
            },
            modelCalls: input.modelCalls,
            ...(input.staged === undefined ? {} : { staged: input.staged }),
            expectRefusal: ({ person: key, ...refusal }) => {
              input.expected.push({ userId: person(key).id, ...refusal });
              if (refusal.refusedInBrowser === true) rateRefusals++;
            },
            open: async (key, path) => {
              const who = person(key);
              const view = await signedIn(who, path);
              views.push({
                close: () => view.context.close(),
                errors: view.errors,
                barrier: view.barrier
              });
              if (view.broke !== null) throw new Error(`For ${who.name}, ${view.broke}.`);
              if (!view.ready) throw new Error(`The patch never showed ${who.name} anything.`);
              return {
                page: view.page,
                frame: view.page.frameLocator("iframe").first(),
                close: () => view.context.close().catch(() => undefined),
                barrier: view.barrier
              };
            },
            agent: (key) => {
              const known = agents.get(key);
              if (known !== undefined) return known;
              const token = input.agents.get(key);
              if (api === undefined || token === undefined || !(check.agents ?? []).includes(key))
                throw new Error(
                  `The check acts as ${key}'s agent without naming them in its agents.`
                );
              // Change keys are new to the person's agent across the whole grading.
              const agent = doorAgent({
                request: api,
                apiUrl: input.door.apiUrl,
                token,
                patch: input.target.id,
                keys: `${input.code}-${results.length}-${key}`
              });
              agents.set(key, agent);
              return agent;
            }
          };
          // The grader's own trouble ends grading as infrastructure; anything else is the check's.
          const outcome: CheckOutcome = await check.run(ctx).catch((error: unknown) => {
            if (isGraderTrouble(error)) throw error;
            return { ok: false, reason: error instanceof Error ? error.message : String(error) };
          });
          if (state.signInRefused) throw new Error("sign-in");
          const logged = views.flatMap((view) => view.errors);
          await Promise.all(views.map((view) => view.close().catch(() => undefined)));
          const held = views.reduce((sum, view) => sum + view.barrier.held(), 0);
          results.push(checkResult(check.name, outcome, logged, held, rateRefusals));
        }
        return { unready, browserErrors, results, screenshots };
      } finally {
        await api?.dispose();
        await browser.close();
      }
    },
    catch: (cause) =>
      new BrowserGradingFailed({
        step: gradingStep(cause, state),
        cause
      })
  });
};

/** Where the grader's own browser or calls failed, for `BrowserGradingFailed`. */
export const gradingStep = (
  cause: unknown,
  state: { readonly launched: boolean; readonly signInRefused: boolean }
) =>
  isGraderTrouble(cause)
    ? "call"
    : state.signInRefused
      ? "sign-in"
      : state.launched
        ? "browse"
        : "launch";

const PublishedHandlers = Schema.NullOr(
  Schema.Record(
    Schema.String,
    Schema.Struct({ kind: Schema.Literals(["query", "mutation", "action"]) })
  )
);
const decodeHandlers = Schema.decodeUnknownEffect(PublishedHandlers);

/**
 * The kind of each of a served version's handlers, from the manifest it was
 * published with, for the write barrier checks look behind; none at tier 1.
 */
export const handlerKinds = Effect.fn("Eval.handlerKinds")(function* (target: Target) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly handlers: unknown }>`
    SELECT manifest->'handlers' AS handlers FROM patch_versions
    WHERE patch_id = ${target.id} AND version_number = ${target.version}`;
  const published = yield* decodeHandlers(rows[0]?.handlers ?? null);
  return new Map<string, HandlerKind>(
    Object.entries(published ?? {}).map(([name, { kind }]) => [name, kind])
  );
});

/** Fails before any build starts when the grader's browser can't launch. */
export const checkBrowser = Effect.tryPromise({
  try: async () => {
    const { chromium } = await import("@playwright/test");
    await (await chromium.launch()).close();
  },
  catch: () => new NoGradingBrowser()
});

/** Grades a run once its builder has ended. Never fails: a check that can't run says why. */
export const grade = Effect.fn("Eval.grade")(function* (input: {
  readonly task: Task;
  readonly spec: SandboxSpec;
  readonly runDir: string;
  readonly people: ReadonlyArray<RunPerson>;
  readonly publisher: RunPerson;
  readonly door: Door;
  /** The scenario's patches, as published before the builder started. */
  readonly staged: ReadonlyArray<StagedPatch>;
  /** Where credentials grading makes go, for the scorecard's sanitizer. */
  readonly secrets: Ref.Ref<ReadonlyArray<string>>;
  /** The side's checkout, whose running fake model provider keeps its own record. */
  readonly clone: string;
  /** The marks of the run's own provider keys (`runKeyMarks`), which scope the fake's record to it. */
  readonly modelKeys: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listed = yield* runSandboxed(bare(input.spec), "patchy", ["list", "--json"], {
    timeout: "1 minute"
  });
  const names = [
    "published",
    "typechecks",
    "opens ready",
    ...input.task.checks.map((check) => check.name)
  ];
  /** Grading that couldn't finish: what ran so far, the rest skipped, and why. */
  const unfinished = (
    why: string,
    done: ReadonlyArray<CheckResult>,
    target: Target | null,
    source: string | null
  ): Graded => ({
    target,
    checks: [...done, ...names.slice(done.length).map((name) => skipped(name, why))],
    infra: why,
    source,
    screenshots: []
  });
  const decoded = decodeListed(listed.stdout);
  if (listed.exitCode !== 0 || Option.isNone(decoded))
    return unfinished("`patchy list` didn't answer.", [], null, null);
  const target = pickTarget(decoded.value, input.task.target, input.staged);
  const published =
    target === null
      ? {
          check: fail(
            "published",
            "existing" in input.task.target
              ? `${input.task.target.existing} isn't served any more.`
              : "Nothing new is published in the run's company."
          ),
          fresh: false
        }
      : publishedCheck(input.task, target, input.staged);
  if (target === null || !published.fresh)
    return {
      target,
      checks: [
        published.check,
        ...names.slice(1).map((name) => skipped(name, "Nothing new to check."))
      ],
      infra: null,
      source: null,
      screenshots: []
    } satisfies Graded;
  const checks: Array<CheckResult> = [published.check];

  let source: string | null = null;
  const page =
    "create" in input.task.target
      ? input.task.target.create === "page"
      : stagedTarget(input.task.target, input.staged)?.kind === "page";
  if (page) checks.push(skipped("typechecks", "A single-file page has no repo."));
  else {
    // `patchy pull` makes the folder, not its parent, and refuses one that isn't empty: a
    // retried grading starts from a fresh one.
    yield* fs.remove(path.join(input.spec.home, ".eval"), { recursive: true, force: true });
    yield* fs.makeDirectory(path.join(input.spec.home, ".eval"), { recursive: true });
    const pulled = yield* runSandboxed(
      bare(input.spec),
      "patchy",
      ["pull", target.id, `${HOME}/.eval/published`, "--version", String(target.version), "--json"],
      { timeout: "5 minutes" }
    );
    if (pulled.exitCode !== 0)
      return unfinished("`patchy pull` couldn't fetch the published source.", checks, target, null);
    source = path.join("home", ".eval", "published");
    const typecheck = yield* runSandboxed(
      { ...bare(input.spec), cwd: `${HOME}/.eval/published` },
      "pnpm",
      ["typecheck"],
      { timeout: "5 minutes" }
    );
    checks.push(
      typecheck.exitCode === 0
        ? pass("typechecks")
        : fail(
            "typechecks",
            lastLine(`${typecheck.stderr}\n${typecheck.stdout}`) || "It didn't finish."
          )
    );
  }

  const colleague =
    input.people.find((person) => person.key !== input.publisher.key) ?? input.publisher;
  const acting = new Set(input.task.checks.flatMap((check) => check.agents ?? []));
  const agents = yield* mintAgents(
    input.door.apiUrl,
    input.people.filter((person) => acting.has(person.key)),
    (token) => Ref.update(input.secrets, (known) => [...known, token])
  ).pipe(Effect.result);
  if (Result.isFailure(agents)) return unfinished(agents.failure.message, checks, target, source);
  const handlers = yield* handlerKinds(target).pipe(Effect.result);
  if (Result.isFailure(handlers))
    return unfinished(
      "The grader couldn't read the target's published handlers.",
      checks,
      target,
      source
    );
  const gradingFrom = DateTime.formatIso(yield* DateTime.now);
  const expected: Array<LoggedRefusal> = [];
  // Checks run in the browser's promises, so the two calls they make back into grading, the
  // sandbox and the side's records, run on grading's own services.
  const company = yield* runCompany(input.publisher.id);
  const services = yield* Effect.context<
    | SqlClient.SqlClient
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const onGrading = Effect.runPromiseWith(services);
  const devAgent: CheckContext["devAgent"] | undefined =
    source === null
      ? undefined
      : (tool, calls) =>
          onGrading(
            runSandboxed(
              { ...bare(input.spec), cwd: `${HOME}/.eval/published` },
              "sh",
              ["-c", DEV_AGENT, "sh", tool, ...calls.map((args) => JSON.stringify(args))],
              { timeout: "4 minutes" }
            ).pipe(Effect.map((outcome) => devCalls(outcome, calls.length)))
          );
  const read = (since: DateTime.Utc, tags: ReadonlyArray<string>) =>
    company === undefined
      ? Effect.fail(new GraderTrouble({ what: "The run's company couldn't be found." }))
      : Effect.all({
          model: modelRecords(input.clone, company, since, tags, input.modelKeys),
          running: handlerCallsRunning(company, since)
        }).pipe(
          Effect.map(({ model, running }): RecordsRead => ({
            records: model.records,
            counts: model.counts,
            running
          })),
          Effect.mapError(
            (cause) =>
              new GraderTrouble({ what: "The side's model call records couldn't be read.", cause })
          )
        );
  /**
   * Reads again until the records have settled and stayed quiet for as long as `quietNeeded`
   * says; past `SETTLED_MS`, `pastDeadline` says whose failure it is, never a snapshot for a
   * verdict.
   */
  const settled = (
    since: DateTime.Utc,
    tags: ReadonlyArray<string>,
    known: string | undefined,
    waited = 0,
    previous?: Quiet
  ): Effect.Effect<
    ModelRecords,
    GraderTrouble | NeverStopped,
    SqlClient.SqlClient | FileSystem.FileSystem | Path.Path
  > =>
    Effect.flatMap(read(since, tags), (now) => {
      const left = unsettled(now);
      const records = JSON.stringify(now.records);
      const quiet = quietAfter(previous, records, left === null, waited);
      // Records already answered settled, and unchanged since, need no quiet waited out again.
      if (left === null && (records === known || waited - quiet.from >= quietNeeded(now, tags)))
        return Effect.succeed(now.records);
      if (waited >= SETTLED_MS) return Effect.fail(pastDeadline(left));
      return Effect.sleep(SETTLE_POLL_MS).pipe(
        Effect.andThen(
          Effect.suspend(() => settled(since, tags, known, waited + SETTLE_POLL_MS, quiet))
        )
      );
    });
  const modelCalls: CheckContext["modelCalls"] = (since, tags, already) =>
    onGrading(settled(since, tags, already === undefined ? undefined : JSON.stringify(already)));
  const browsed = yield* inBrowser({
    task: input.task,
    target,
    people: input.people,
    colleague,
    door: input.door,
    shots: input.runDir,
    agents: agents.success,
    code: (yield* Random.next).toString(36).slice(2, 8),
    expected,
    staged: stagedTarget(input.task.target, input.staged),
    handlers: handlers.success,
    devAgent,
    modelCalls
  }).pipe(Effect.result);
  if (Result.isFailure(browsed)) return unfinished(browsed.failure.message, checks, target, source);

  // Failed calls during grading, against the graded version; a tier 1 patch has no log.
  let failures: ReadonlyArray<string> = [];
  if (target.tier === 2) {
    const logged = yield* runSandboxed(
      bare(input.spec),
      "patchy",
      ["logs", "--patch", target.id, "--failed", "--limit", "25", "--json"],
      { timeout: "1 minute" }
    );
    const page = decodeLogPage(logged.stdout);
    if (logged.exitCode !== 0 || Option.isNone(page))
      return unfinished("The patch's log couldn't be read.", checks, target, source);
    failures = failedCalls(page.value.entries, {
      from: gradingFrom,
      version: target.version,
      expected
    });
  }
  const { unready, browserErrors, results, screenshots } = browsed.success;
  const problems = [
    ...unready.map((problem) => `${colleague.name}'s view ${problem}`),
    ...browserErrors.slice(0, 3).map((error) => `console: ${error.split("\n")[0]}`),
    ...failures.slice(0, 3).map((failure) => `failed call ${failure}`)
  ];
  checks.push(
    problems.length === 0 ? pass("opens ready") : fail("opens ready", problems.join("; "))
  );
  checks.push(...results);
  return {
    target,
    checks,
    infra: null,
    source,
    screenshots: screenshots.map((file) => path.relative(input.runDir, file))
  } satisfies Graded;
});
