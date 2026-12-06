/**
 * Isolated databases on vitest's Postgres cluster, dropped with their layers.
 * Capability tests clone the migrated, seeded template; migrator tests start empty.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { inject } from "vitest";
import { ddl, layerFromUrl, migrate, type Migrations } from "./index.js";

declare module "vitest" {
  export interface ProvidedContext {
    postgres: {
      adminUrl: string;
      templateDatabase: string;
      logins: { password: string; platformUrl: string; provisioningUrl: string; dataUrl: string };
    };
  }
}

interface TestDatabase {
  readonly name: string;
  readonly url: string;
}

/** Runs one statement on the cluster's maintenance database, with its own short-lived pool. */
const admin = (statement: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
    Effect.provide(layerFromUrl(Redacted.make(inject("postgres").adminUrl)), { local: true })
  );

const createDatabase = Effect.fn("Testing.createDatabase")(function* (template?: string) {
  const name = `patchy_test_${(yield* Random.nextInt).toString(36)}`;
  const source = template === undefined ? "" : ` TEMPLATE "${template.replaceAll('"', '""')}"`;
  yield* admin(`CREATE DATABASE "${name}"${source}`);
  const url = new URL(inject("postgres").adminUrl);
  url.pathname = `/${name}`;
  return { name, url: url.toString() } satisfies TestDatabase;
});

const dropDatabase = (database: TestDatabase) =>
  admin(`DROP DATABASE IF EXISTS "${database.name}" WITH (FORCE)`).pipe(Effect.orDie);

/** A clone of the migrated, seeded template, with its own scoped pool and database. */
export const layer = () =>
  Layer.unwrap(
    Effect.gen(function* () {
      const database = yield* Effect.acquireRelease(
        createDatabase(inject("postgres").templateDatabase),
        dropDatabase
      );
      return layerFromUrl(Redacted.make(database.url));
    })
  );

/**
 * A clone of the migrated, seeded template for a process of its own to connect to, such as a
 * started entrypoint: its URL, the database dropped when the scope closes.
 */
export const templateUrl = Effect.suspend(() =>
  Effect.acquireRelease(createDatabase(inject("postgres").templateDatabase), dropDatabase)
).pipe(Effect.map((database) => database.url));

/**
 * An empty database migrated by `migrations`, for the migrator's own tests and for a new instance's
 * first run, which the seeded template's company would have set up already. `settings` are set on
 * the database before anything connects, as an operator may change its defaults, such as
 * `default_transaction_isolation`.
 */
export const emptyLayer = (
  migrations: Migrations,
  settings: Readonly<Record<string, string>> = {}
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const database = yield* Effect.acquireRelease(createDatabase(), dropDatabase);
      for (const [name, value] of Object.entries(settings))
        yield* admin(
          `ALTER DATABASE "${database.name}" SET ${name} = '${value.replaceAll("'", "''")}'`
        );
      return Layer.effectDiscard(migrate(migrations)).pipe(
        Layer.provideMerge(layerFromUrl(Redacted.make(database.url)))
      );
    })
  );

/**
 * Runs `change` and interrupts it during its COMMIT, the moment a client
 * disconnect can land after a change committed. A deferred trigger makes
 * committing an insert into `table`, or a delete from it with `statement`,
 * wait for an advisory lock this helper holds; the interrupt is requested once
 * a COMMIT is waiting in that trigger, never during an earlier transaction of
 * `change`, and only then is the lock released, so the COMMIT can't finish
 * first. Waits for `change` to settle. Checks that a change reports with its
 * commit (`withReportedCommit`, `afterCommit`) end to end.
 */
export const interruptDuringCommit = <A, E, R>(
  table: string,
  change: Effect.Effect<A, E, R>,
  statement: "INSERT" | "DELETE" = "INSERT"
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const trigger = `held_commit_${table.replace(".", "_")}`;
    yield* Effect.acquireRelease(
      ddl(
        `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('${trigger}')); RETURN NULL; END $$`,
        `CREATE CONSTRAINT TRIGGER ${trigger} AFTER ${statement} ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${trigger}()`
      ),
      () =>
        ddl(`DROP TRIGGER ${trigger} ON ${table}`, `DROP FUNCTION ${trigger}()`).pipe(Effect.orDie)
    );
    // The lock, held by a transaction of its own until `release`.
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holder = yield* Effect.forkChild(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT pg_advisory_xact_lock(hashtext(${trigger}))`;
          yield* Deferred.succeed(held, undefined);
          yield* Deferred.await(release);
        })
      )
    );
    yield* Deferred.await(held);
    const fiber = yield* Effect.forkChild(change);
    yield* sql`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'active' AND query ILIKE 'commit%'
        AND wait_event_type = 'Lock' AND wait_event = 'advisory'`.pipe(
      Effect.repeat({ until: (rows) => rows.length === 1 }),
      Effect.timeout("10 seconds"),
      TestClock.withLive
    );
    // Starting at once requests the interrupt before the fork returns.
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber), {
      startImmediately: true
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(interrupting);
  }).pipe(Effect.scoped);
