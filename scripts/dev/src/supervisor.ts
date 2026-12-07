/**
 * The long-lived process behind `pnpm dev`: one Effect scope owning every
 * handle. Postgres is an `acquireRelease`, the server a spawned child with
 * SIGTERM-then-SIGKILL teardown, and either one exiting closes the scope so
 * nothing outlives its sibling. `NodeRuntime.runMain` turns SIGTERM from
 * `stop` into interruption, which runs the same finalizers.
 *
 * Every log line lands in `.local/dev/dev.log` with one `[service]` prefix.
 */
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { applyDevSeed } from "@patchy/auth/seed";
import * as FakeModels from "@patchy/integrations/models-fake";
import { Patches } from "@patchy/patches";
import { migrations } from "@patchy/server/migrations";
import { layerFromUrl, migrate } from "@patchy/sql";
import {
  developerEnvFile,
  readCredentialKeys,
  readDeveloperEnv,
  readGithubApp,
  readPersonasKey,
  readPersonasSecret
} from "./developerEnv.js";
import { DATABASE_NAME, Plan, signInOf } from "./plan.js";
import { alive } from "./process.js";
import { PG_FLAGS, PG_PASSWORD, PG_USER } from "./postgres.js";
import { directLoopback } from "./directLoopback.js";
import { bun, realNode } from "./runtimes.js";
import { loadScenario, seedScenario } from "./scenario.js";
import { FAILED, FakeServed, FakeStart, layout, logLine, writeEnv, writePlan } from "./state.js";

const encodeFakeStart = Schema.encodeSync(Schema.fromJsonString(FakeStart));
const encodeFakeServed = Schema.encodeSync(Schema.fromJsonString(FakeServed));

/** The fake's gateway as the server reads it from `PATCHY_DEV_MODELS_GATEWAY`. */
const encodeGateway = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ host: Schema.String, port: Schema.Int, ca: Schema.String }))
);

/**
 * embedded-postgres, and the SIGINT and SIGTERM handlers it installs as it loads, to take back
 * once the cluster is up. Those handlers stop its clusters and force the process out within five
 * seconds, which would cut this scope's own teardown short, the server's SIGTERM-then-SIGKILL
 * included. Its exit and hangup hooks stay.
 */
const loadEmbeddedPostgres = Effect.promise(async () => {
  const signals = ["SIGINT", "SIGTERM"] as const;
  const listening = new Set(signals.flatMap((signal) => process.listeners(signal)));
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const installed = signals.flatMap((signal) =>
    process
      .listeners(signal)
      .filter((listener) => !listening.has(listener))
      .map((listener) => ({ signal, listener }))
  );
  const releaseSignals = Effect.sync(() => {
    for (const { signal, listener } of installed) process.removeListener(signal, listener);
  });
  return { EmbeddedPostgres, releaseSignals };
});

export class PostgresError extends Schema.TaggedError<PostgresError>()("PostgresError", {
  stage: Schema.Literals(["start", "create-database"]),
  cause: Schema.Defect()
}) {
  override get message() {
    return `Embedded Postgres failed to ${this.stage}.`;
  }
}

export class PostgresExited extends Schema.TaggedError<PostgresExited>()("PostgresExited", {
  pid: Schema.Int
}) {
  override get message() {
    return `Embedded Postgres (pid ${this.pid}) is gone; closing the instance.`;
  }
}

export class DatabaseSetupError extends Schema.TaggedError<DatabaseSetupError>()(
  "DatabaseSetupError",
  { cause: Schema.Defect() }
) {
  override get message() {
    return "The dev database failed to seed.";
  }
}

/**
 * A failure's message, then its root cause's: a failed step names itself,
 * Postgres says why. On one line, so `failureOf` reads all of it.
 */
const reasonOf = (failure: unknown) => {
  const message = (value: unknown) =>
    (value instanceof Error ? value.message : String(value)).replace(/\s*\n\s*/g, " ");
  let root = failure;
  for (let depth = 0; depth < 8 && root instanceof Error && root.cause !== undefined; depth++) {
    root = root.cause;
  }
  return root === failure ? message(failure) : `${message(failure)}: ${message(root)}`;
};

class PackageBuildFailed extends Schema.TaggedError<PackageBuildFailed>()("PackageBuildFailed", {
  exitCode: Schema.Number
}) {
  get message() {
    return `The patchy release build failed with exit code ${this.exitCode}. See dev.log.`;
  }
}

/** The whole instance; returns when the server exits, and tears down on interruption. */
export const supervise = Effect.fn("supervise")(function* (plan: Plan) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const files = layout(plan, path);

  yield* fs.makeDirectory(files.postgresDir, { recursive: true });
  yield* fs.makeDirectory(files.storageDir, { recursive: true });

  // Every log line is one `writeAll`, so prefixes never split mid-line.
  // Effect code writes directly; embedded-postgres's plain callbacks cannot,
  // so they enqueue and a fiber appends for them.
  const log = yield* fs.open(files.logFile, { flag: "a" });
  const encoder = new TextEncoder();
  const write = Effect.fn("log")(function* (service: string, line: string) {
    const now = yield* DateTime.now;
    yield* log.writeAll(encoder.encode(logLine(DateTime.formatIso(now), service, line)));
  });
  const callbackLines = yield* Queue.unbounded<{
    readonly service: string;
    readonly line: string;
  }>();
  const enqueue = (service: string) => (message: unknown) => {
    const text = message instanceof Error ? message.message : String(message);
    for (const line of text.split("\n")) {
      if (line.trim() !== "") Queue.offerUnsafe(callbackLines, { service, line });
    }
  };
  yield* Stream.fromQueue(callbackLines).pipe(
    Stream.runForEach(({ service, line }) => write(service, line)),
    Effect.forkScoped
  );
  const say = (line: string) => write("dev", line);

  yield* say(`supervisor pid=${process.pid} worktree=${plan.worktree}`);

  // The fake model provider, on loopback in this process, so the server's model calls never
  // reach a real one. Each request it settles is a `[models]` line, without its content, and a
  // line of its own record, `models.jsonl`, which `pnpm dev eval` reads (`fakeRecord`): the record
  // starts with this supervisor and the fake's address, so it never speaks for another start.
  // Its OpenAI-compatible gateway listens beside it, over TLS under `FakeModels.GATEWAY_HOST`.
  const served = yield* Queue.unbounded<string>();
  const watched = {
    onEntry: (entry: FakeModels.Entry) => {
      enqueue("models")(
        `${entry.path} ${entry.mode || "answer"} status=${entry.status} ms=${entry.durationMs ?? "-"} closedEarly=${entry.closedEarly}`
      );
      Queue.offerUnsafe(
        served,
        encodeFakeServed({
          at: entry.at,
          path: entry.path,
          mode: entry.mode,
          status: entry.status,
          ...(entry.tag === undefined ? {} : { tag: entry.tag }),
          ...(entry.key === undefined ? {} : { key: entry.key }),
          ...(entry.answers === undefined ? {} : { answers: entry.answers }),
          ...(entry.offered === undefined ? {} : { offered: entry.offered })
        })
      );
    }
  };
  // Its gateway needs OpenSSL for the certificate it answers with; without it the instance starts
  // all the same, and an OpenAI-compatible provider's address resolves to nothing here.
  const models = yield* FakeModels.start({ ...watched, gateway: true }).pipe(
    Effect.catchTags({
      ModelsFakeCertificatesFailed: () =>
        say(
          "the OpenAI-compatible gateway needs openssl, which didn't answer; such a provider can't be connected here"
        ).pipe(Effect.andThen(FakeModels.start(watched)))
    })
  );
  yield* say(`fake model provider ${models.url}`);
  yield* fs.writeFileString(
    files.modelsRecord,
    `${encodeFakeStart({ supervisor: process.pid, url: models.url })}\n`
  );
  const record = yield* fs.open(files.modelsRecord, { flag: "a" });
  yield* Stream.fromQueue(served).pipe(
    Stream.runForEach((line) => record.writeAll(encoder.encode(`${line}\n`))),
    Effect.forkScoped
  );

  // Postgres: initdb once per state dir, then a normal start/stop pair. The
  // durability flags are off because a dev database is disposable.
  const { EmbeddedPostgres, releaseSignals } = yield* loadEmbeddedPostgres;
  const postgres = new EmbeddedPostgres({
    databaseDir: files.postgresDir,
    port: plan.ports.postgres,
    user: PG_USER,
    password: PG_PASSWORD,
    persistent: true,
    initdbFlags: ["--no-sync"],
    postgresFlags: [...PG_FLAGS],
    onLog: enqueue("postgres"),
    onError: enqueue("postgres")
  });
  const initialised = yield* fs.exists(path.join(files.postgresDir, "PG_VERSION"));
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        if (!initialised) await postgres.initialise();
        await postgres.start();
      },
      catch: (cause) => new PostgresError({ stage: "start", cause })
    }),
    // Bounded: a hung pg_ctl must not hold the teardown open forever.
    () =>
      Effect.tryPromise(() => postgres.stop()).pipe(
        Effect.timeout("15 seconds"),
        Effect.andThen(say("postgres stopped")),
        Effect.ignore
      )
  );
  // Two owners for SIGINT and SIGTERM. While the cluster starts, acquisition can't be interrupted,
  // so embedded-postgres's handlers stop it and exit, as they always have. From here on the
  // cluster is this scope's: runMain turns both signals into interruption, which stops the server
  // and then runs the release above.
  yield* releaseSignals;
  yield* Effect.tryPromise({
    try: async () => {
      const client = postgres.getPgClient("postgres");
      await client.connect();
      try {
        const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [
          DATABASE_NAME
        ]);
        if (existing.rowCount === 0) await postgres.createDatabase(DATABASE_NAME);
      } finally {
        await client.end();
      }
    },
    catch: (cause) => new PostgresError({ stage: "create-database", cause })
  });
  const postgresPid = Number(
    (yield* fs.readFileString(path.join(files.postgresDir, "postmaster.pid"))).split("\n")[0]
  );
  yield* say(`postgres pid=${postgresPid} port=${plan.ports.postgres}`);

  // The server migrates on its own way up too; running it here first means
  // the seed below always lands on the current schema. The supervisor has no
  // terminal, so a failure is written to dev.log, marked for `pnpm dev` to
  // print: a refusal (a duplicate id, or a ledger from before a squash says to
  // reset) or a step's SQL error, which the Migrator raises as a defect.
  yield* migrate(migrations).pipe(
    Effect.provide(layerFromUrl(Redacted.make(plan.databaseUrl))),
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : say(`${FAILED}The dev database failed to migrate: ${reasonOf(Cause.squash(cause))}`)
    )
  );
  const inherited = yield* Config.all({
    PATH: Config.String("PATH"),
    HOME: Config.String("HOME").pipe(Config.withDefault(plan.stateDir))
  });
  // The protected API's per-address budget, when the runner was started with one: `pnpm dev eval`
  // raises it for its sides, whose sandboxed runs all reach the instance from one address.
  const apiRateLimit = yield* Config.option(
    Config.Int("PATCHY_PROTECTED_API_RATE_LIMIT_PER_MINUTE")
  );
  // The desktop client, when the runner was started with one: a throwaway client document lets the
  // desktop app's browser sign-in run against this instance.
  const desktopClient = yield* Config.option(Config.String("PATCHY_DESKTOP_CLIENT_ID"));
  // Dev personas need no Clerk keys; only a `--clerk` instance reads them.
  const personas = signInOf(plan) === "personas";
  const devEnvFile = yield* developerEnvFile(inherited.HOME);
  const { PATCHY_DEV_CLERK_USER_ID, ...clerk } = personas
    ? {}
    : yield* readDeveloperEnv(devEnvFile);
  const credentialKeys = yield* readCredentialKeys(path.join(plan.stateDir, "dev.env"));
  // The development GitHub App, from dev.env in either sign-in mode: without it, no GitHub.
  const githubApp = yield* readGithubApp(devEnvFile);
  yield* Effect.tryPromise({
    try: () => applyDevSeed(plan.databaseUrl, PATCHY_DEV_CLERK_USER_ID || undefined),
    catch: (cause) => new DatabaseSetupError({ cause })
  });
  const personasFile = path.join(plan.stateDir, "personas.env");
  const doorKey = personas ? yield* readPersonasKey(personasFile) : Option.none();
  const signIn = personas
    ? {
        PATCHY_DEV_PERSONAS_SECRET: Redacted.value(yield* readPersonasSecret(personasFile)),
        ...(Option.isSome(doorKey)
          ? { PATCHY_DEV_PERSONAS_KEY: Redacted.value(doorKey.value) }
          : {})
      }
    : clerk;
  if (plan.environment !== undefined) {
    const { scenario } = yield* loadScenario(plan.worktree, plan.environment.scenario);
    yield* seedScenario(scenario).pipe(
      Effect.provide(layerFromUrl(Redacted.make(plan.databaseUrl))),
      Effect.mapError((cause) => new DatabaseSetupError({ cause }))
    );
    yield* say(`scenario ${plan.environment.scenario} seeded`);
  }
  yield* Patches.backfillNames().pipe(
    Effect.provide(layerFromUrl(Redacted.make(plan.databaseUrl)))
  );
  yield* say("database migrated and seeded");

  yield* say("building the patchy release artifact");
  const node = yield* realNode();
  const build = yield* spawner.spawn(
    ChildProcess.make(
      node.execPath,
      [path.join(plan.worktree, "scripts/build-patchy-package.mjs"), "--stage-for-server"],
      {
        cwd: plan.worktree,
        env: inherited,
        extendEnv: false,
        stdin: "ignore"
      }
    )
  );
  yield* build.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => write("package", line))
  );
  const buildExitCode = yield* build.exitCode;
  if (buildExitCode !== 0) return yield* new PackageBuildFailed({ exitCode: buildExitCode });

  // The server: Bun running its TypeScript directly, as production runs it,
  // so the pid we record is the one signals reach. Its env is closed: the
  // plan, what a process needs to run at all, the sign-in settings (the
  // personas secret, or Clerk's from the developer's `dev.env`), and the
  // runner's own API budget and desktop client when it was started with them,
  // so nothing else exported in the agent's shell (another DATABASE_URL, a
  // storage driver, an API token) leaks in.
  yield* say(
    personas
      ? "sign-in: dev personas (no Clerk)"
      : `clerk keys: ${Object.keys(clerk).join(", ") || "none"} (${devEnvFile})`
  );
  const server = yield* spawner.spawn(
    ChildProcess.make(
      bun,
      ["--conditions=development", path.join(plan.worktree, "scripts", "dev", "src", "server.ts")],
      {
        cwd: plan.worktree,
        env: {
          ...inherited,
          ...signIn,
          ...githubApp,
          NODE_ENV: "development",
          PATCHY_CREDENTIAL_KEYS: Redacted.value(credentialKeys),
          PORT: String(plan.ports.server),
          DATABASE_URL: plan.databaseUrl,
          PATCHY_COMPANY_DB_ADMIN_URL: plan.databaseUrl,
          PATCHY_COMPANY_DB_URL: plan.databaseUrl,
          PATCHY_STORAGE_DIR: files.storageDir,
          PATCHY_PUBLIC_BASE_URL: plan.apiUrl,
          PATCHY_DEV_MAILBOXES: files.mailboxes,
          // Models stay off in production until they're done; here they're on, against the fake.
          PATCHY_MODELS: "true",
          PATCHY_DEV_MODELS_URL: models.url,
          // The gateway an OpenAI-compatible provider's address reaches here, and nothing else.
          ...(models.gateway === undefined
            ? {}
            : { PATCHY_DEV_MODELS_GATEWAY: encodeGateway(models.gateway) }),
          ...(Option.isSome(apiRateLimit)
            ? { PATCHY_PROTECTED_API_RATE_LIMIT_PER_MINUTE: String(apiRateLimit.value) }
            : {}),
          ...(Option.isSome(desktopClient)
            ? { PATCHY_DESKTOP_CLIENT_ID: desktopClient.value }
            : {}),
          // Bun's outbound request limit raised past its 256, which production leaves alone: the
          // local executor's invokes and callbacks share this one process with the server's own.
          BUN_CONFIG_MAX_HTTP_REQUESTS: "512",
          // The fake and the local executor are on loopback: no proxy a `.env` names sits between.
          ...directLoopback
        },
        extendEnv: false,
        stdin: "ignore",
        killSignal: "SIGTERM",
        forceKillAfter: "5 seconds"
      }
    )
  );
  yield* say(
    `github: ${Object.keys(githubApp).length === 0 ? "not offered (no PATCHY_GITHUB_APP_* in dev.env)" : `the development App from ${devEnvFile}`}`
  );
  yield* say(`server pid=${server.pid} port=${plan.ports.server}`);
  yield* server.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => write("server", line)),
    Effect.forkScoped
  );

  const running: Plan = {
    ...plan,
    pids: { supervisor: process.pid, server: server.pid, postgres: postgresPid }
  };
  yield* writePlan(running);
  yield* writeEnv(running);

  // The library gives no exit hook for Postgres, so a probe stands in. Whichever
  // ends first ends the supervisor; the scope's finalizers take the other down.
  const postgresGone = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep("1 second");
      if (!(yield* alive(postgresPid))) return yield* new PostgresExited({ pid: postgresPid });
    }
  });
  yield* Effect.raceFirst(
    Effect.flatMap(server.exitCode, (code) => say(`server exited code=${code}`)),
    postgresGone
  ).pipe(Effect.catchTags({ PostgresExited: (error) => say(error.message) }));
});
