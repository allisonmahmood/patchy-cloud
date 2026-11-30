/**
 * `pnpm dev eval`: a suite of tasks, each given to each builder a number of
 * times on each side, the base commit and `HEAD` (or `HEAD` alone), each side
 * an evidence instance whose personas door only the grader can open. Per run: its own company and people, a copy of the side's template
 * HOME, the builder in its sandbox within the task's minutes, grading, and its
 * people retired. A run whose setup or model provider failed is retried once.
 *
 * Everything lands in `.local/evals/<suite>/`: per run the raw stream, the
 * builder's HOME (its working folder and the published source), screenshots
 * and `run.json`; then `scorecard.json` and `scorecard.md`. Raw streams and
 * homes stay on this machine; the scorecard is redacted.
 */
import * as Console from "effect/Console";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";
import type * as SqlClient from "effect/sql/SqlClient";
import { evidence, type Commit, type Side } from "../evidence.js";
import { realNode } from "../runtimes.js";
import { makeSanitizer } from "../sanitize.js";
import { loadScenario, type Scenario } from "../scenario.js";
import { type Builder, BUILDERS, type BuilderId, runBuilder, type Step } from "./builders.js";
import {
  randomId,
  retireRun,
  rolesMissing,
  runKeyMarks,
  seedRun,
  seedRunModels,
  sideDatabase,
  type SideModels,
  sideModels,
  sideSql
} from "./fixtures.js";
import { checkBrowser, grade } from "./grade.js";
import {
  fileSecrets,
  prepareHome,
  prepareTemplate,
  readSignIns,
  type SignIns,
  type ToolVersion
} from "./home.js";
import {
  DIMENSIONS,
  judge,
  JUDGE_IDS,
  type JudgeRecord,
  JUDGES,
  noVerdict,
  prepareJudges
} from "./judges.js";
import { metricsOf } from "./metrics.js";
import { type Network, openNetwork } from "./network.js";
import { bare, checkSandbox, readToolchain, runSandboxed, type Toolchain } from "./sandbox.js";
import {
  classify,
  RunRecord,
  Scorecard,
  scorecardMarkdown,
  scorecardRun,
  type Skipped
} from "./scorecard.js";
import { stage, unstageable } from "./stage.js";
import { type Task, taskPrompt } from "./task.js";

const encodeRecord = Schema.encodeSync(Schema.fromJsonString(RunRecord, { space: 2 }));
const printVerdicts = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const encodeScorecard = Schema.encodeSync(Scorecard);
const printJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

/** The scenario every side comes up on; each run seeds its own task's scenario beside it. */
const SIDE_SCENARIO = "team";
/**
 * Each side's protected API budget per address and minute, raised from the server's 60: every
 * sandboxed run reaches its side from one address, so builds and grading would share 60 a minute,
 * which isn't what an eval measures. A base from before the raise keeps the default.
 */
const API_RATE_LIMIT = 6_000;

interface Suite {
  readonly root: string;
  readonly dir: string;
  readonly doorKey: string;
  readonly signIns: SignIns;
  /** Secrets read from runs' own credential files after they ended, refreshed tokens included. */
  readonly seen: Ref.Ref<ReadonlyArray<string>>;
}

/** One side of the comparison, up for the suite: its instance and what its runs start from. */
interface SideContext {
  readonly name: "base" | "head";
  readonly commit: Commit;
  readonly apiUrl: string;
  /** The side's database, where runs are seeded and retired. */
  readonly database: Context.Context<SqlClient.SqlClient>;
  /** What the side gives its runs' model roles: its instance's keys, or why it gives none. */
  readonly models: SideModels;
  /** The side's template HOME: its release's CLI and global skill. */
  readonly template: string;
  readonly network: Network;
  /** The side's checkout, whose running fake model provider keeps its own record. */
  readonly clone: string;
}

interface Planned {
  readonly task: Task;
  readonly builder: Builder;
  readonly repeat: number;
  readonly side: SideContext;
}

const short = (text: string, max = 110) => {
  const line = text.split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

const progress = (label: string, step: Step) =>
  Console.error(
    `  ${label.padEnd(24)}  ${(step.tool === "Bash" ? (step.exitCode === null ? step.outcome : `exit ${step.exitCode}`) : step.tool.toLowerCase()).padEnd(7)}  ${short(step.input)}`
  );

/** One run, start to finish. Setup failures come back as an `infra` record, never as an error. */
const runOne = Effect.fn("Eval.runOne")(function* (
  suite: Suite,
  planned: Planned,
  attempt: number
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { task, builder, repeat, side } = planned;
  const run = randomId(6);
  const label = `${side.name}:${task.id}/${builder.id}/${repeat}${attempt > 1 ? "+" : ""}`;
  const runDir = path.join(
    suite.dir,
    "runs",
    `${side.name}-${task.id}-${builder.id}-${repeat}${attempt > 1 ? `-retry` : ""}`
  );
  yield* fs.makeDirectory(runDir, { recursive: true });
  const home = path.join(runDir, "home");
  const { scenario, dir: scenarioDir } = yield* loadScenario(suite.root, task.scenario);
  const base = {
    run,
    task: task.id,
    builder: builder.id,
    model: builder.model,
    effort: builder.effort,
    repeat,
    side: side.name,
    commit: side.commit.sha,
    dir: path.relative(suite.dir, runDir),
    judges: []
  };
  const setUp = yield* Effect.gen(function* () {
    const identities = yield* seedRun(scenario, run).pipe(Effect.provideContext(side.database));
    yield* seedRunModels(scenario, run, side.models).pipe(Effect.provideContext(side.database));
    // The marks of the run's own provider keys, which scope the fake's record to this run.
    const modelKeys =
      "keys" in side.models && (scenario.models ?? []).length > 0
        ? yield* runKeyMarks(scenario, run).pipe(
            Effect.provideContext(side.database),
            Effect.provideContext(side.models.keys)
          )
        : [];
    const spec = yield* prepareHome({
      template: side.template,
      home,
      apiUrl: side.apiUrl,
      network: side.network,
      token: identities.token,
      builder,
      signIns: suite.signIns
    });
    const door = { apiUrl: side.apiUrl, key: suite.doorKey };
    const staged = yield* stage({ task, scenario, scenarioDir, spec, identities, door });
    // The roles the run's publisher sees before the builder starts: one it doesn't see connected
    // is the setup's trouble, not the builder's, so the run doesn't start.
    if ((scenario.models ?? []).length > 0) {
      const missing = rolesMissing(
        scenario,
        yield* runSandboxed(bare(spec), "patchy", ["list", "connections", "--json"], {
          timeout: "1 minute"
        }).pipe(Effect.map((listed) => (listed.exitCode === 0 ? listed.stdout : null)))
      );
      if (missing !== null) return yield* new RolesMissing({ detail: missing });
    }
    return { identities, spec, staged, modelKeys };
  }).pipe(Effect.result);
  if (setUp._tag === "Failure") {
    yield* Console.error(`  ${label.padEnd(24)}  setup failed: ${setUp.failure.message}`);
    return {
      ...base,
      outcome: "infra",
      pass: false,
      detail: `Setup failed: ${setUp.failure.message}`,
      target: null,
      checks: [],
      metrics: null,
      log: null,
      source: null,
      screenshots: []
    } satisfies RunRecord;
  }
  const { identities, spec, staged, modelKeys } = setUp.success;
  // The run's own credential files, read after every tool call and at the end, as the trial
  // reads CLI state: a token a harness refreshes, logs and replaces is still redacted.
  const collect = Effect.gen(function* () {
    const found = [
      ...(yield* fileSecrets(path.join(home, ".codex", "auth.json"))),
      ...(yield* fileSecrets(path.join(home, ".patchy", "credentials.json")))
    ];
    if (found.length > 0) yield* Ref.update(suite.seen, (known) => [...known, ...found]);
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  yield* Console.error(`  ${label.padEnd(24)}  building as ${identities.publisher.email}`);
  const stream = yield* fs.open(path.join(runDir, "stream.jsonl"), { flag: "w" });
  const encoder = new TextEncoder();
  const log = yield* runBuilder({
    builder,
    spec,
    task: taskPrompt(task, [...identities.people, ...identities.guests]),
    timeout: Duration.minutes(task.minutes),
    record: (line) => Effect.ignore(stream.writeAll(encoder.encode(`${line}\n`))),
    onStep: (step) => collect.pipe(Effect.andThen(progress(label, step)))
  });
  const grading = grade({
    task,
    spec,
    runDir,
    people: [...identities.people, ...identities.guests],
    publisher: identities.publisher,
    door: { apiUrl: side.apiUrl, key: suite.doorKey },
    staged,
    secrets: suite.seen,
    clone: side.clone,
    modelKeys
  }).pipe(Effect.provideContext(side.database));
  // The grader's own trouble gets one more try before the run counts as infrastructure.
  const first = yield* grading;
  const graded = first.infra === null ? first : yield* grading;
  yield* Effect.ignore(retireRun(scenario, run).pipe(Effect.provideContext(side.database)));
  yield* collect;
  const { outcome, detail } = classify(log, graded);
  const pass = outcome === "built" && graded.checks.every((check) => check.status === "pass");
  const record = {
    ...base,
    outcome,
    pass,
    detail,
    target: graded.target,
    checks: graded.checks,
    metrics: metricsOf(log),
    log,
    source: graded.source,
    screenshots: graded.screenshots
  } satisfies RunRecord;
  yield* fs.writeFileString(path.join(runDir, "run.json"), encodeRecord(record));
  yield* Console.error(
    `  ${label.padEnd(24)}  ${outcome}${pass ? ", passed" : ""} in ${(log.seconds / 60).toFixed(1)} min: ${graded.checks.map((check) => `${check.name} ${check.status}`).join(", ")}`
  );
  return record;
});

/** A run, retried once when it was the infrastructure's fault rather than the builder's. */
const runWithRetry = (suite: Suite, planned: Planned) =>
  runOne(suite, planned, 1).pipe(
    Effect.flatMap((record) =>
      record.outcome === "infra" ? runOne(suite, planned, 2) : Effect.succeed(record)
    )
  );

/** A model-role run's publisher doesn't see its scenario's roles connected, so it doesn't start. */
export class RolesMissing extends Schema.TaggedError<RolesMissing>()("RolesMissing", {
  detail: Schema.String
}) {
  get message() {
    return this.detail;
  }
}

export class BaseUnavailable extends Schema.TaggedError<BaseUnavailable>()("BaseUnavailable", {
  reason: Schema.String
}) {
  override get message() {
    return `The base side couldn't come up, so there's nothing to compare against: ${this.reason} Fix the base, pick another with --base, or run --only-head.`;
  }
}

export class DoorOpen extends Schema.TaggedError<DoorOpen>()("DoorOpen", {
  side: Schema.String,
  commit: Schema.String
}) {
  override get message() {
    return `The ${this.side} instance (${this.commit.slice(0, 7)}) signs anyone in without the eval's key: its commit predates the keyed personas door, so its builders could see other runs' people. Pick a base that has it.`;
  }
}

/**
 * Whether a side's personas door refuses every request without the eval's
 * key, as every eval instance's must: the picker, and signing one of the
 * people that side itself serves in with no key or a wrong one (each side
 * runs its own scenario, so its people can differ). Each probe's own answer
 * must be 403, redirects not followed: an open door answers a sign-in with a
 * cookie and a redirect, wherever that redirect would end.
 */
export const checkDoor = Effect.fn("Eval.checkDoor")(function* (
  name: "base" | "head",
  side: {
    readonly served: {
      readonly apiUrl: string;
      readonly people: ReadonlyArray<{ readonly email: string }>;
    };
    readonly commit: { readonly sha: string };
  }
) {
  const person = side.served.people[0]?.email ?? "door-probe@patchy.local";
  const as = `as=${encodeURIComponent(person)}&return=%2F`;
  for (const probe of ["", `?${as}`, `?${as}&key=wrong`]) {
    const status = yield* HttpClient.get(`${side.served.apiUrl}/dev/sign-in${probe}`).pipe(
      Effect.map((response) => response.status),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => 0)
    );
    if (status !== 403) return yield* new DoorOpen({ side: name, commit: side.commit.sha });
  }
});

/**
 * Whether a side's instance has Models on, asked of the instance itself as the boot identity:
 * its discovery offers `models` only then, and an instance from before Models doesn't know the
 * name, so it offers it nowhere. Reads nothing but the listing.
 */
export const modelsOn = Effect.fn("Eval.modelsOn")(function* (apiUrl: string, token: string) {
  const response = yield* HttpClient.get(`${apiUrl}/api/connections`, {
    urlParams: { integrations: "models", all: "true" },
    headers: { authorization: `Bearer ${token}` }
  }).pipe(Effect.timeout("10 seconds"));
  if (response.status !== 200) return yield* new ModelsUnknown({ apiUrl, status: response.status });
  const listing = yield* decodeOffered(yield* response.json);
  return (listing.offered ?? []).some((offer) => offer.integration === "models");
});

export class ModelsUnknown extends Schema.TaggedError<ModelsUnknown>()("ModelsUnknown", {
  apiUrl: Schema.String,
  status: Schema.Int
}) {
  override get message() {
    return `The instance at ${this.apiUrl} answered its connections listing ${this.status}, so whether it has Models on is unknown.`;
  }
}

const decodeOffered = Schema.decodeUnknownEffect(
  Schema.Struct({
    offered: Schema.optionalKey(Schema.Array(Schema.Struct({ integration: Schema.String })))
  })
);

export class Unstageable extends Schema.TaggedError<Unstageable>()("Unstageable", {
  task: Schema.String,
  scenario: Schema.String,
  repo: Schema.String
}) {
  override get message() {
    return `Task ${this.task} names ${this.scenario}, whose ${this.repo} declares connections, which an eval can't make. Name a scenario whose patches declare none, such as model-roles for model roles.`;
  }
}

export class WarmUpFailed extends Schema.TaggedError<WarmUpFailed>()("WarmUpFailed", {
  side: Schema.String,
  detail: Schema.NullOr(Schema.String),
  /** Whether the suite runs this side alone (`--only-head`), with no other side to compare. */
  alone: Schema.Boolean
}) {
  override get message() {
    return `The ${this.side} side's warm-up build couldn't run, twice${this.detail === null ? "" : ` (${this.detail})`}, so its measured runs would start cold${this.alone ? "" : " against a warm side"}.`;
  }
}

export class ToolchainMismatch extends Schema.TaggedError<ToolchainMismatch>()(
  "ToolchainMismatch",
  { head: Schema.String, base: Schema.String }
) {
  override get message() {
    return `The two sides' builders would run different tools (head: ${this.head}; base: ${this.base}), so the comparison wouldn't be fair.`;
  }
}

const toolList = (installed: ReadonlyArray<ToolVersion>) =>
  [...installed]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((tool) => `${tool.name} ${tool.version}`)
    .join(", ");

/** The toolchain as head installed it: every `latest` replaced by the version it resolved to. */
export const pinnedTo = (
  toolchain: Toolchain,
  installed: ReadonlyArray<ToolVersion>
): Toolchain => {
  const version = (name: keyof Toolchain) =>
    installed.find((tool) => tool.name === name)?.version ?? toolchain[name];
  return {
    node: version("node"),
    pnpm: version("pnpm"),
    claude: version("claude"),
    codex: version("codex")
  };
};

/**
 * A side, up and ready for runs: its network, its template HOME (its own
 * release's CLI and global skill on the shared toolchain), its database.
 */
const setUpSide = Effect.fn("Eval.setUpSide")(function* (input: {
  readonly name: "base" | "head";
  readonly side: Side;
  readonly dir: string;
  readonly toolchain: Toolchain;
  readonly builders: ReadonlyArray<Builder>;
  readonly signIns: SignIns;
  /** This checkout's scenario every side comes up on, frozen across sides. */
  readonly scenario: Scenario;
}) {
  const path = yield* Path.Path;
  const database = yield* Layer.build(sideSql(yield* sideDatabase(input.side.clone)));
  // The template is warmed as an identity of the eval's own, seeded from this checkout's
  // scenario, so a side whose own scenario differs still accepts it; retired afterwards.
  const bootRun = randomId(6);
  const boot = yield* seedRun(input.scenario, bootRun).pipe(Effect.provideContext(database));
  // Its runs get their scenario's model roles only where its model calls go to its loopback fake.
  const models = yield* sideModels(
    input.name,
    input.side.clone,
    yield* modelsOn(input.side.served.apiUrl, boot.token)
  );
  yield* Console.error(
    `  ${input.name.padEnd(6)}  ${"keys" in models ? "runs get their scenario's model roles" : `no model roles: ${models.none}`}`
  );
  const network = yield* openNetwork({
    node: (yield* realNode()).execPath,
    instancePort: Number(new URL(input.side.served.apiUrl).port),
    instanceHost: new URL(input.side.served.apiUrl).hostname,
    allow: input.signIns.privateEndpoints
  });
  const template = path.join(input.dir, "homes", input.name);
  yield* Console.error(`  ${input.name.padEnd(6)}  setting up a builder's home`);
  const installed = yield* prepareTemplate({
    dir: template,
    apiUrl: input.side.served.apiUrl,
    network,
    toolchain: input.toolchain,
    builders: input.builders,
    token: boot.token
  });
  yield* retireRun(input.scenario, bootRun).pipe(Effect.provideContext(database));
  const context: SideContext = {
    name: input.name,
    commit: input.side.commit,
    apiUrl: input.side.served.apiUrl,
    database,
    models,
    template,
    network,
    clone: input.side.clone
  };
  return { context, installed };
});

/**
 * Both judges on every run that left something published, after all the
 * builds, so judging never shares a builder's timed window. Each run's
 * verdicts and attributions are written beside it (`judges/<judge>.json`), its
 * record gains the scores, and its `run.json` is written again. Judges read
 * this checkout for both sides, on a network of their own that reaches no
 * instance. A judge that can't run leaves a record saying why; the suite's
 * builds and scorecard never depend on it.
 */
const judgeAll = Effect.fn("Eval.judgeAll")(function* (input: {
  readonly root: string;
  readonly dir: string;
  readonly records: ReadonlyArray<RunRecord>;
  readonly tasks: ReadonlyArray<Task>;
  readonly sides: ReadonlyArray<SideContext>;
  readonly toolchain: Toolchain;
  readonly signIns: SignIns;
  readonly concurrency: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const judged = input.records.filter(
    (record) => record.target !== null && record.outcome !== "infra"
  );
  if (judged.length === 0) return input.records;
  const template = path.join(input.dir, "homes", "judges");
  const staging = path.join(input.dir, "judging");
  yield* Console.error("  judges  setting up the judges' home");
  const network = yield* prepareJudges({
    template,
    toolchain: input.toolchain,
    signIns: input.signIns
  }).pipe(
    Effect.catch((error) =>
      Console.error(`  judges  couldn't set up their home: ${String(error)}`).pipe(Effect.as(null))
    )
  );
  const pairs = judged.flatMap((record) => JUDGE_IDS.map((id) => ({ record, judge: JUDGES[id] })));
  if (network === null)
    return withJudges(
      input.records,
      pairs.map(({ record, judge: who }) => ({
        run: record.run,
        record: noVerdict(who, "The judges' home couldn't be set up.")
      }))
    );
  yield* Console.error(
    `Judging ${judged.length} run${judged.length === 1 ? "" : "s"} with ${JUDGE_IDS.join(" and ")}, ${input.concurrency} at a time`
  );
  const results = yield* Effect.forEach(
    pairs,
    ({ record, judge: who }) =>
      Effect.gen(function* () {
        const runDir = path.join(input.dir, record.dir);
        const result = yield* judge({
          judge: who,
          task: input.tasks.find((task) => task.id === record.task)!,
          runDir,
          staging,
          instance: input.sides.find((each) => each.name === record.side)?.apiUrl ?? null,
          source: record.source,
          screenshots: record.screenshots,
          checks: record.checks,
          log: record.log,
          checkout: input.root,
          template,
          network,
          signIns: input.signIns
        });
        yield* Effect.ignore(
          Effect.gen(function* () {
            yield* fs.makeDirectory(path.join(runDir, "judges"), { recursive: true });
            yield* fs.writeFileString(
              path.join(runDir, "judges", `${who.id}.json`),
              printVerdicts({ verdict: result.verdict, attribution: result.attribution })
            );
          })
        );
        const scores = result.record.scores;
        yield* Console.error(
          `  ${`${who.id} ${record.side}:${record.task}/${record.builder}/${record.repeat}`.padEnd(30)}  ${
            scores === null
              ? `no verdict: ${result.record.infra}`
              : DIMENSIONS.map((dimension) => `${dimension} ${scores[dimension]}`).join(", ")
          }`
        );
        return { run: record.run, record: result.record };
      }),
    { concurrency: input.concurrency }
  );
  const updated = withJudges(input.records, results);
  for (const record of updated)
    if (record.judges.length > 0)
      yield* fs
        .writeFileString(path.join(input.dir, record.dir, "run.json"), encodeRecord(record))
        .pipe(Effect.ignore);
  return updated;
});

/** Each record with the judges' records for its run. */
const withJudges = (
  records: ReadonlyArray<RunRecord>,
  results: ReadonlyArray<{ readonly run: string; readonly record: JudgeRecord }>
): ReadonlyArray<RunRecord> =>
  records.map((record) => ({
    ...record,
    judges: results.filter((each) => each.run === record.run).map((each) => each.record)
  }));

/**
 * Runs the suite on each side, `base` then `head`, or `head` alone when `base`
 * is none, and writes its scorecard; returns the scorecard and where it is.
 * Runs alternate sides, and which side goes first alternates by repeat, so
 * neither side always meets a busier machine.
 */
export const runSuite = Effect.fn("Eval.runSuite")(function* (input: {
  readonly root: string;
  readonly head: Commit;
  readonly base: Option.Option<Commit>;
  readonly tasks: ReadonlyArray<Task>;
  readonly builders: ReadonlyArray<BuilderId>;
  readonly repeats: number;
  readonly concurrency: number;
  /** Whether the judges review each run after the builds. */
  readonly judge: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* checkSandbox(input.root);
  yield* checkBrowser;
  const builders = input.builders.map((id) => BUILDERS[id]);
  const toolchain = yield* readToolchain(input.root);
  const signIns = yield* readSignIns(
    input.judge ? [...builders, ...JUDGE_IDS.map((id) => JUDGES[id])] : builders
  );
  const startedAt = DateTime.formatIso(yield* DateTime.now);
  const suiteId = `${startedAt.replace(/[-:]/g, "").replace(/\..*$/, "")}-${input.head.sha.slice(0, 7)}`;
  const dir = path.join(input.root, ".local", "evals", suiteId);
  yield* fs.makeDirectory(dir, { recursive: true });
  // Every task's scenario is loaded up front, so a bad one fails before any instance starts.
  const needsModels = new Set<string>();
  for (const task of input.tasks) {
    const { scenario } = yield* loadScenario(input.root, task.scenario);
    const refused = unstageable(scenario);
    if (refused !== undefined)
      return yield* new Unstageable({ task: task.id, scenario: task.scenario, repo: refused });
    if ((scenario.models ?? []).length > 0) needsModels.add(task.id);
  }
  const { scenario: sideScenario } = yield* loadScenario(input.root, SIDE_SCENARIO);
  const doorKey = randomId(32);
  const seen = yield* Ref.make<ReadonlyArray<string>>([]);
  const { installed, records, skipped } = yield* Effect.scoped(
    Effect.gen(function* () {
      const sides = yield* evidence({
        root: input.root,
        command: "eval",
        scenario: SIDE_SCENARIO,
        before: input.base,
        after: input.head,
        runDir: dir,
        personasKey: doorKey,
        apiRateLimit: API_RATE_LIMIT
      });
      if (sides.before.status === "unavailable")
        return yield* new BaseUnavailable({ reason: sides.before.reason });
      // Both doors before any setup: a side that would show builders other runs' people never runs.
      yield* checkDoor("head", sides.after);
      if (sides.before.status === "served") yield* checkDoor("base", sides.before.side);
      const common = { dir, builders, signIns, scenario: sideScenario };
      const head = yield* setUpSide({ ...common, toolchain, name: "head", side: sides.after });
      // Base installs exactly what head did, `latest` included, and must end up with the same.
      let base: SideContext | null = null;
      if (sides.before.status === "served") {
        const set = yield* setUpSide({
          ...common,
          toolchain: pinnedTo(toolchain, head.installed),
          name: "base",
          side: sides.before.side
        });
        if (toolList(set.installed) !== toolList(head.installed))
          return yield* new ToolchainMismatch({
            head: toolList(head.installed),
            base: toolList(set.installed)
          });
        base = set.context;
      }
      const suite: Suite = { root: input.root, dir, doorKey, signIns, seen };
      const sideList = base === null ? [head.context] : [head.context, base];
      // A task whose scenario has model roles runs only on a side that gives its runs them; the
      // scorecard says which didn't run where, and why, rather than measuring a side without them.
      const skipped: Array<Skipped> = [];
      for (const side of sideList)
        if ("none" in side.models)
          for (const task of input.tasks)
            if (needsModels.has(task.id))
              skipped.push({ task: task.id, side: side.name, reason: side.models.none });
      const runsOn = (task: Task, side: SideContext) =>
        !skipped.some((each) => each.task === task.id && each.side === side.name);
      // Repeats outermost, so an interrupted suite has every task and builder at least once.
      const planned: Array<Planned> = [];
      for (let repeat = 1; repeat <= input.repeats; repeat++)
        for (const task of input.tasks)
          for (const builder of builders)
            for (const side of base === null
              ? [head.context]
              : repeat % 2 === 1
                ? [base, head.context]
                : [head.context, base])
              if (runsOn(task, side)) planned.push({ task, builder, repeat, side });
      // One uncounted build per side first, repeat 0, so neither side's measured runs pay
      // its instance's cold start; it lands in `runs/` but not in the scorecard. A side that runs
      // none of the tasks needs none.
      yield* Console.error("Warming each side up with one uncounted build");
      const warmUps = yield* Effect.forEach(
        sideList.flatMap((side) => {
          const task = input.tasks.find((each) => runsOn(each, side));
          return task === undefined ? [] : [{ task, side }];
        }),
        ({ task, side }) => runWithRetry(suite, { task, builder: builders[0]!, repeat: 0, side }),
        { concurrency: "unbounded" }
      );
      // A warm-up that never ran leaves its side cold; any builder outcome warmed it.
      const cold = warmUps.find((record) => record.outcome === "infra");
      if (cold !== undefined)
        return yield* new WarmUpFailed({
          side: cold.side,
          detail: cold.detail,
          alone: base === null
        });
      yield* Console.error(
        `Running ${planned.length} build${planned.length === 1 ? "" : "s"}, ${input.concurrency} at a time`
      );
      const records = yield* Effect.forEach(planned, (each) => runWithRetry(suite, each), {
        concurrency: input.concurrency
      });
      const judged = input.judge
        ? yield* judgeAll({
            root: input.root,
            dir,
            records,
            tasks: input.tasks,
            sides: sideList,
            toolchain: pinnedTo(toolchain, head.installed),
            signIns,
            concurrency: input.concurrency
          })
        : records;
      return { installed: head.installed, records: judged, skipped };
    })
  );
  const card: Scorecard = {
    suite: suiteId,
    commit: input.head.sha,
    base: Option.getOrNull(Option.map(input.base, (commit) => commit.sha)),
    startedAt,
    toolchain: installed,
    runs: records.map(scorecardRun),
    ...(skipped.length === 0 ? {} : { skipped })
  };
  const sanitizer = yield* makeSanitizer({
    stateDirs: [],
    envs: [signIns.claude.env],
    identities: [...signIns.secrets, doorKey, ...(yield* Ref.get(seen))]
  });
  const markdown = yield* sanitizer.redact(scorecardMarkdown(card));
  const json = printJson(yield* sanitizer.redactJson(encodeScorecard(card)));
  yield* fs.writeFileString(path.join(dir, "scorecard.md"), `${markdown}\n`);
  yield* fs.writeFileString(path.join(dir, "scorecard.json"), `${json}\n`);
  return { dir, markdown, json };
});
