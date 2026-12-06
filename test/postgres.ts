import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import type { TestProject } from "vitest/node";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";
import { applyDevSeed } from "@patchy/auth/seed";
import * as Patches from "../packages/patches/src/Patches.js";
import { migrations } from "../apps/server/src/migrations.js";
import { layerFromUrl, migrate, pool } from "../packages/sql/src/index.js";
import { PG_FLAGS, PG_PASSWORD, PG_USER } from "../scripts/dev/src/postgres.js";

const USER = PG_USER;
const PASSWORD = PG_PASSWORD;
const TEMPLATE_DATABASE = "patchy_test_template";
/** The password of the logins `self-hosted/roles.sql` makes here, all three alike. */
const LOGIN_PASSWORD = "local-test-login";

interface PostgresTestContext {
  adminUrl: string;
  templateDatabase: string;
  /**
   * The logins `self-hosted/roles.sql` makes, made with it by a login with CREATEROLE and
   * CREATEDB and no more: the platform login on the empty platform database it owns, and the
   * provisioning and data logins, whose URLs name no database.
   */
  logins: { password: string; platformUrl: string; provisioningUrl: string; dataUrl: string };
}

declare module "vitest" {
  export interface ProvidedContext {
    postgres: PostgresTestContext;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // Every server and CLI test sees the same real release, built before workers start.
  for (const script of ["build-core-scripts.mjs", "build-serving-broker.mjs"])
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url))],
      { stdio: "pipe" }
    );
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../scripts/build-patchy-package.mjs", import.meta.url)),
      "--stage-for-server"
    ],
    { stdio: "pipe" }
  );
  const databaseDir = await mkdtemp(path.join(os.tmpdir(), "patchy-postgres-"));
  const port = await availablePort();
  const embedded = new EmbeddedPostgres({
    databaseDir,
    port,
    user: USER,
    password: PASSWORD,
    persistent: false,
    postgresFlags: [...PG_FLAGS],
    onLog() {},
    onError(error) {
      console.error(error);
    }
  });

  try {
    await embedded.initialise();
    await embedded.start();
    await embedded.createDatabase(TEMPLATE_DATABASE);

    const adminUrl = connectionString(port, "postgres");
    const templateUrl = connectionString(port, TEMPLATE_DATABASE);
    // vitest's globalSetup is not Effect code, so the Migrator runs from a
    // Promise here: one migrated template, cloned per test database.
    await Effect.runPromise(
      migrate(migrations).pipe(Effect.provide(layerFromUrl(Redacted.make(templateUrl))))
    );
    // The same rows `pnpm dev` seeds, so a test and the dev instance agree
    // on which token works.
    await applyDevSeed(templateUrl);
    await Effect.runPromise(
      Patches.backfillNames().pipe(Effect.provide(layerFromUrl(Redacted.make(templateUrl))))
    );

    await makeLogins(port, adminUrl);

    project.provide("postgres", {
      adminUrl,
      templateDatabase: TEMPLATE_DATABASE,
      logins: {
        password: LOGIN_PASSWORD,
        platformUrl: connectionString(port, "patchy", "patchy_platform", LOGIN_PASSWORD),
        provisioningUrl: connectionString(port, "postgres", "patchy_provisioning", LOGIN_PASSWORD),
        dataUrl: connectionString(port, "", "patchy_data", LOGIN_PASSWORD)
      }
    });
  } catch (error) {
    await embedded.stop();
    await rm(databaseDir, { recursive: true, force: true });
    throw error;
  }

  return async () => {
    await embedded.stop();
    await rm(databaseDir, { recursive: true, force: true });
  };
}

function connectionString(
  port: number,
  database: string,
  user: string = USER,
  password: string = PASSWORD
): string {
  return `postgresql://${user}:${password}@127.0.0.1:${port}${database === "" ? "" : `/${database}`}`;
}

/**
 * Makes the logins with `self-hosted/roles.sql`, as docs/OPERATIONS.md has a person run it, signed
 * in as an operator with CREATEROLE and CREATEDB, the least the file asks: its statements, each
 * ending with a semicolon at the end of a line, on one session. Then that operator gives each
 * login the test password, where a person uses psql's `\password`.
 */
async function makeLogins(port: number, adminUrl: string): Promise<void> {
  const operator = "patchy_test_operator";
  const statements = readFileSync(new URL("../self-hosted/roles.sql", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(/;[ \t]*(?:\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
  const passwords = ["patchy_platform", "patchy_provisioning", "patchy_data"].map(
    (login) => `ALTER ROLE ${login} PASSWORD '${LOGIN_PASSWORD}'`
  );
  const run = (url: string, all: ReadonlyArray<string>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* pool({ url: Redacted.make(url), maxConnections: 1 });
          for (const statement of all) yield* sql.unsafe(statement);
        })
      ).pipe(Effect.provide(Reactivity.layer))
    );
  await run(adminUrl, [
    `CREATE ROLE ${operator} LOGIN CREATEROLE CREATEDB PASSWORD '${LOGIN_PASSWORD}'`
  ]);
  await run(connectionString(port, "postgres", operator, LOGIN_PASSWORD), [
    ...statements,
    ...passwords
  ]);
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not allocate a Postgres test port.");
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}
