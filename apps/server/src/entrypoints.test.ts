import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vitest";
import * as RecordingReceiver from "@patchy/analytics/testing";
import { clerkEnv } from "@patchy/auth/testing";
import * as Sql from "@patchy/sql";
import * as Testing from "@patchy/sql/testing";

const subprocessTimeout = 60_000;

/** How an entrypoint runs under the module recorder, which writes every module it loads to a file. */
const command = (entrypoint: string) => [
  "--conditions=development",
  "--import",
  fileURLToPath(new URL("./test/loaded-modules.mjs", import.meta.url)),
  fileURLToPath(new URL(entrypoint, import.meta.url))
];

/**
 * Starts the real entrypoint in a process of its own, refused before it serves anything, and
 * answers with every module it loaded: all of its static imports, and whatever it loaded on the way
 * to the refusal.
 */
const loaded = (entrypoint: string, env: NodeJS.ProcessEnv) => {
  const directory = mkdtempSync(join(tmpdir(), "patchy-entrypoint-"));
  const file = join(directory, "loaded-modules");
  try {
    const result = spawnSync(process.execPath, command(entrypoint), {
      env: { ...env, PATCHY_LOADED_MODULES: file, PATCHY_DATA_DIR: directory },
      encoding: "utf8",
      timeout: subprocessTimeout
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(1);
    expect(`${result.stdout}${result.stderr}`).not.toContain("server listening");
    return readFileSync(file, "utf8").split("\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

/**
 * Starts the real entrypoint in a process of its own until it serves, its routes all built, and
 * its output matches `ready` when given, asks its `/healthz` once over loopback, then stops it with
 * SIGTERM. Answers with that status, its output and every module it loaded on the way.
 */
const served = (entrypoint: string, env: NodeJS.ProcessEnv, ready?: RegExp) =>
  new Promise<{
    readonly health: number;
    readonly output: string;
    readonly modules: ReadonlyArray<string>;
  }>((resolve, reject) => {
    const directory = mkdtempSync(join(tmpdir(), "patchy-entrypoint-"));
    const file = join(directory, "loaded-modules");
    const child = spawn(process.execPath, command(entrypoint), {
      env: { ...env, PATCHY_LOADED_MODULES: file, PATCHY_DATA_DIR: directory }
    });
    let output = "";
    let asked = false;
    let health: number | undefined;
    const timer = setTimeout(() => child.kill("SIGKILL"), subprocessTimeout);
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const address = /server listening on (\S+)/.exec(output)?.[1];
      if (asked || address === undefined || (ready !== undefined && !ready.test(output))) return;
      asked = true;
      request(new URL("/healthz", address.replace("0.0.0.0", "127.0.0.1")), (response) => {
        health = response.statusCode;
        response.resume().on("end", () => child.kill("SIGTERM"));
      })
        .on("error", (error) => {
          output += `\n/healthz: ${error.message}`;
          child.kill("SIGTERM");
        })
        .end();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    child.on("exit", () => {
      clearTimeout(timer);
      try {
        if (health === undefined)
          reject(new Error(`The entrypoint stopped before /healthz answered:\n${output}`));
        else resolve({ health, output, modules: readFileSync(file, "utf8").split("\n") });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });

const reaches = (modules: ReadonlyArray<string>, name: string) =>
  modules.some((url) => url.includes(`/node_modules/${name}/`));

it("Patchy Cloud's entrypoint never loads better-auth or the heartbeat, even once Clerk signs people in", () => {
  // Every setting it checks, so it builds Clerk before the unreachable Postgres stops it.
  const modules = loaded("./start.ts", {
    ...clerkEnv(),
    PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
    PATCHY_S3_BUCKET: "patchy",
    PATCHY_S3_ENDPOINT: "https://storage.patchy.invalid",
    PATCHY_S3_REGION: "auto",
    PATCHY_S3_ACCESS_KEY_ID: "offline",
    PATCHY_S3_SECRET_ACCESS_KEY: "offline",
    DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/patchy",
    PATCHY_COMPANY_DB_ADMIN_URL: "postgresql://postgres:postgres@127.0.0.1:1/postgres",
    PATCHY_COMPANY_DB_URL: "postgresql://postgres:postgres@127.0.0.1:1/patchy",
    PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`
  });
  expect(reaches(modules, "@clerk/backend")).toBe(true);
  expect(reaches(modules, "better-auth")).toBe(false);
  expect(modules.some((url) => url.endsWith("/apps/server/src/Heartbeat.ts"))).toBe(false);
}, 75_000);

it.effect(
  "a self-hosted instance's entrypoint never loads Clerk's SDK, even serving with Clerk's settings",
  () =>
    Effect.gen(function* () {
      const databaseUrl = yield* Testing.templateUrl;
      // A demo link and Clerk's keys, which Patchy Cloud's routes would build Clerk's client from.
      const { modules } = yield* Effect.promise(() =>
        served("./selfhost.ts", {
          ...clerkEnv(),
          DATABASE_URL: databaseUrl,
          PATCHY_PUBLIC_BASE_URL: "http://localhost:8470",
          PORT: "0",
          PATCHY_DEMO_LINK: `${"0".repeat(64)}:user_demo:2999-01-01`
        })
      );
      expect(reaches(modules, "better-auth")).toBe(true);
      expect(reaches(modules, "@clerk/backend")).toBe(false);
    }).pipe(Effect.scoped),
  75_000
);

it.effect(
  "a self-hosted instance starts and serves with a malformed demo link, which it ignores",
  () =>
    Effect.gen(function* () {
      const databaseUrl = yield* Testing.templateUrl;
      const { health } = yield* Effect.promise(() =>
        served("./selfhost.ts", {
          DATABASE_URL: databaseUrl,
          PATCHY_PUBLIC_BASE_URL: "http://localhost:8470",
          PORT: "0",
          PATCHY_DEMO_LINK: "not a demo link"
        })
      );
      expect(health).toBe(200);
    }).pipe(Effect.scoped),
  75_000
);

it.effect(
  "a self-hosted instance tells Patchy it exists as it starts, and says how to turn that off",
  () =>
    Effect.gen(function* () {
      const databaseUrl = yield* Testing.templateUrl;
      const receiver = yield* RecordingReceiver.make("accept");
      const { output } = yield* Effect.promise(() =>
        served(
          "./selfhost.ts",
          {
            DATABASE_URL: databaseUrl,
            PATCHY_PUBLIC_BASE_URL: "http://localhost:8470",
            PORT: "0",
            PATCHY_RECEIVER_KEY: "phc_test",
            PATCHY_RECEIVER_HOST: receiver.url
          },
          /Patchy accepted the heartbeat for /
        )
      );
      expect(output).toContain(
        "Telemetry is on: once a day this instance tells Patchy its release and how much it is used, never who uses it. Set PATCHY_TELEMETRY=off or DO_NOT_TRACK=1 to turn it off."
      );
      expect(output).toContain(
        "Requests and feedback are on: what people and their agents send to Patchy goes to Patchy's team. Set PATCHY_FEEDBACK=off to turn them off."
      );
      expect(receiver.received).toHaveLength(1);
      expect(receiver.received[0]).toMatchObject({
        path: "/i/v1/analytics/events",
        key: "phc_test",
        event: "instance.heartbeat",
        distinctId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4/)
      });
    }).pipe(Effect.scoped),
  75_000
);

it.effect(
  "reset-password prints a reset link for an account with a password, and says why when it makes none",
  () =>
    Effect.gen(function* () {
      const databaseUrl = yield* Testing.templateUrl;
      const directory = mkdtempSync(join(tmpdir(), "patchy-entrypoint-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(directory, { recursive: true, force: true }))
      );
      const run = (email: string) =>
        spawnSync(process.execPath, [...command("./reset-password.ts"), email], {
          env: {
            DATABASE_URL: databaseUrl,
            PATCHY_PUBLIC_BASE_URL: "http://patchy.example:8470",
            PATCHY_LOADED_MODULES: join(directory, "loaded-modules")
          },
          encoding: "utf8",
          timeout: subprocessTimeout
        });
      const refused = (email: string, why: string) => {
        const answer = run(email);
        expect(answer.status).toBe(1);
        expect(answer.stdout).toBe("");
        expect(answer.stderr).toBe(`${why}\n`);
      };
      refused("nobody@example.com", "No one here has the email nobody@example.com.");
      // The seeded persona signs in without a password, so it has none to reset, until it has one.
      refused("dev@patchy.local", "dev@patchy.local has no password here.");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO auth_users (id, name, email)
          VALUES ('user_dev', 'Patchy Dev', 'dev@patchy.local')`;
        yield* sql`INSERT INTO auth_accounts (id, account_id, provider_id, user_id, password)
          VALUES ('acc_dev', 'user_dev', 'credential', 'user_dev', 'a stored hash')`;
      }).pipe(Effect.provide(Sql.layerFromUrl(Redacted.make(databaseUrl)), { local: true }));
      const made = run("dev@patchy.local");
      expect(made.status, made.stderr).toBe(0);
      expect(made.stdout).toMatch(
        /^Reset link for dev@patchy\.local, working once until \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC:\nhttp:\/\/patchy\.example:8470\/reset\?token=[A-Za-z0-9_-]{43}\n$/
      );
    }).pipe(Effect.scoped),
  75_000
);
