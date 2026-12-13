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

/** One request to a served entrypoint over loopback, with `Host` set as a client or proxy sets it. */
const sent = (origin: string, method: string, path: string, host?: string) =>
  new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
    request(
      new URL(path, origin),
      { method, headers: host === undefined ? {} : { host } },
      (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      }
    )
      .on("error", reject)
      .end();
  });

/** What most tests ask a served entrypoint: its `/healthz` status. */
const healthz = (origin: string) => sent(origin, "GET", "/healthz").then(({ status }) => status);

/**
 * Starts the real entrypoint in a process of its own until it serves, its routes all built, and
 * its output matches `ready` when given, runs `ask` once against it over loopback, then stops it
 * with SIGTERM. Answers with what `ask` answered, its output and every module it loaded on the way.
 */
const served = <A>(
  entrypoint: string,
  env: NodeJS.ProcessEnv,
  options: { readonly ready?: RegExp; readonly ask: (origin: string) => Promise<A> }
) =>
  new Promise<{
    readonly asked: A;
    readonly output: string;
    readonly modules: ReadonlyArray<string>;
  }>((resolve, reject) => {
    const directory = mkdtempSync(join(tmpdir(), "patchy-entrypoint-"));
    const file = join(directory, "loaded-modules");
    const child = spawn(process.execPath, command(entrypoint), {
      env: { ...env, PATCHY_LOADED_MODULES: file, PATCHY_DATA_DIR: directory }
    });
    let output = "";
    let started = false;
    let asked: { readonly value: A } | undefined;
    const timer = setTimeout(() => child.kill("SIGKILL"), subprocessTimeout);
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const address = /server listening on (\S+)/.exec(output)?.[1];
      if (started || address === undefined || (options.ready?.test(output) ?? true) === false)
        return;
      started = true;
      options.ask(address.replace("0.0.0.0", "127.0.0.1")).then(
        (value) => {
          asked = { value };
          child.kill("SIGTERM");
        },
        (error: unknown) => {
          output += `\nasking: ${String(error)}`;
          child.kill("SIGTERM");
        }
      );
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    // On close, not exit: its output has all been read by then.
    child.on("close", () => {
      clearTimeout(timer);
      try {
        if (asked === undefined)
          reject(new Error(`The entrypoint stopped before it was answered:\n${output}`));
        else
          resolve({ asked: asked.value, output, modules: readFileSync(file, "utf8").split("\n") });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });

const reaches = (modules: ReadonlyArray<string>, name: string) =>
  modules.some((url) => url.includes(`/node_modules/${name}/`));

it("Patchy Cloud's entrypoint never loads better-auth, the heartbeat or the update check, even once Clerk signs people in", () => {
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
  expect(modules.some((url) => url.endsWith("/apps/server/src/UpdateCheck.ts"))).toBe(false);
}, 75_000);

it.effect(
  "a self-hosted instance's entrypoint never loads Clerk's SDK, even serving with Clerk's settings",
  () =>
    Effect.gen(function* () {
      const databaseUrl = yield* Testing.templateUrl;
      // A demo link and Clerk's keys, which Patchy Cloud's routes would build Clerk's client from.
      const { modules } = yield* Effect.promise(() =>
        served(
          "./selfhost.ts",
          {
            ...clerkEnv(),
            DATABASE_URL: databaseUrl,
            PATCHY_PUBLIC_BASE_URL: "http://localhost:8470",
            PORT: "0",
            PATCHY_DEMO_LINK: `${"0".repeat(64)}:user_demo:2999-01-01`
          },
          { ask: healthz }
        )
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
      const { asked } = yield* Effect.promise(() =>
        served(
          "./selfhost.ts",
          {
            DATABASE_URL: databaseUrl,
            PATCHY_PUBLIC_BASE_URL: "http://localhost:8470",
            PORT: "0",
            PATCHY_DEMO_LINK: "not a demo link"
          },
          { ask: healthz }
        )
      );
      expect(asked).toBe(200);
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
          { ready: /Patchy accepted the heartbeat for /, ask: healthz }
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

it.effect(
  "a self-hosted instance names its address, warns once when it is plain HTTP away from this computer, and holds only Patchy MCP to it",
  () =>
    Effect.gen(function* () {
      const databaseUrl = yield* Testing.templateUrl;
      const { asked, output } = yield* Effect.promise(() =>
        served(
          "./selfhost.ts",
          {
            DATABASE_URL: databaseUrl,
            PATCHY_PUBLIC_BASE_URL: "http://patchy.home.arpa:8470",
            PORT: "0"
          },
          {
            // A container's health check asks the listener's own address; a proxy that rewrote
            // Host sends the address it reached the server at.
            ask: async (origin) => ({
              health: await sent(origin, "GET", "/healthz", "127.0.0.1:3000"),
              deep: await sent(origin, "GET", "/healthz/deep", "10.0.0.5"),
              elsewhere: await sent(origin, "POST", "/mcp", "patchy:3000"),
              own: await sent(origin, "POST", "/mcp", "patchy.home.arpa:8470")
            })
          }
        )
      );
      const lines = output.split("\n");
      expect(lines.filter((line) => line.startsWith("This Patchy's address is"))).toEqual([
        "This Patchy's address is http://patchy.home.arpa:8470, as PATCHY_PUBLIC_BASE_URL says. Patchy MCP answers only there, so a proxy in front must pass the Host header through."
      ]);
      expect(lines.filter((line) => line.includes("is plain HTTP"))).toEqual([
        "PATCHY_PUBLIC_BASE_URL is plain HTTP on an address other than this computer's. Passwords and sessions cross the network unencrypted, nothing copies to the clipboard, a patch that uses a browser feature reserved for HTTPS fails, and some MCP clients refuse to connect. Put an HTTPS proxy in front and set PATCHY_PUBLIC_BASE_URL to its https:// address."
      ]);
      expect(asked.health.status).toBe(200);
      expect(asked.deep.status).toBe(200);
      expect(asked.elsewhere.status).toBe(421);
      expect(JSON.parse(asked.elsewhere.body)).toMatchObject({
        error: "invalid_host",
        error_description: "Patchy's MCP answers only at http://patchy.home.arpa:8470/mcp."
      });
      // At its own address the door reads on, and asks for a token.
      expect(asked.own.status).toBe(401);
    }).pipe(Effect.scoped),
  75_000
);
