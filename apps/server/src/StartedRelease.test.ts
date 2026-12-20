import { expect, it } from "@effect/vitest";
import { migrate as migrateLikePatchyCloud } from "@patchy/sql";
import * as Testing from "@patchy/sql/testing";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { migrations } from "./migrations.js";
import * as StartedRelease from "./StartedRelease.js";

/** The record without its newest step: the build before it. */
const older = Object.fromEntries(
  Object.entries(migrations).filter(([key]) => key !== "0057_started_release")
);

/** A self-hosted start of `release`, with `PATCHY_ALLOW_OLDER_IMAGE` as `allow` sets it. */
const start = (release: string, record = migrations, allow?: string) =>
  StartedRelease.migrate(record, release).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(allow === undefined ? {} : { PATCHY_ALLOW_OLDER_IMAGE: allow })
      )
    )
  );

const recorded = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(sql<{ readonly release: string }>`SELECT release FROM started_release`, (rows) =>
    rows.map((row) => row.release)
  )
);
const highest = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(
    sql<{ readonly id: number }>`SELECT max(migration_id) AS id FROM schema_migrations`,
    ([row]) => row?.id
  )
);

it("compares releases by their numbers, not their text", () => {
  expect(StartedRelease.compareReleases("0.10.0", "0.9.0")).toBeGreaterThan(0);
  expect(StartedRelease.compareReleases("0.52.0", "0.53.0")).toBeLessThan(0);
  expect(StartedRelease.compareReleases("1.0.0", "0.99.9")).toBeGreaterThan(0);
  expect(StartedRelease.compareReleases("0.52.0", "0.52.0")).toBe(0);
});

it.layer(Testing.emptyLayer({}))("a self-hosted database's releases", (it) => {
  it.effect("migrates a new database, records its release and moves forward", () =>
    Effect.gen(function* () {
      yield* start("0.52.0");
      expect(yield* recorded).toEqual(["0.52.0"]);
      expect(yield* highest).toBe(57);
      yield* start("0.53.0");
      expect(yield* recorded).toEqual(["0.53.0"]);
    })
  );

  it.effect("refuses an older release, even with no migration between them", () =>
    Effect.gen(function* () {
      const refused = yield* start("0.52.0").pipe(Effect.flip);
      expect(refused).toBeInstanceOf(StartedRelease.DatabaseNewer);
      expect(refused.message).toBe(
        "This database has run Patchy 0.53.0, newer than this image's 0.52.0. A database never goes back to an older release, so Patchy won't start. Start 0.53.0 or newer, or restore the pre-update backup to a new project with sh update.sh --restore backups/<folder>. PATCHY_ALLOW_OLDER_IMAGE=true starts this image anyway, at the risk of what the newer release wrote."
      );
      expect(yield* recorded).toEqual(["0.53.0"]);
      // The same release starts again.
      yield* start("0.53.0");
    })
  );

  it.effect("starts an older image when allowed, keeping the newer release recorded", () =>
    Effect.gen(function* () {
      yield* start("0.52.0", migrations, "true");
      expect(yield* recorded).toEqual(["0.53.0"]);
      // Allowed once isn't allowed always.
      yield* start("0.52.0").pipe(Effect.flip);
      expect((yield* start("0.51.0", migrations, "false").pipe(Effect.flip))._tag).toBe(
        "DatabaseNewer"
      );
    })
  );

  it.effect("leaves Patchy Cloud's migrations accepting the newer ledger", () =>
    Effect.gen(function* () {
      // The server's own migration, as Patchy Cloud and development run it, by an older record.
      expect(yield* migrateLikePatchyCloud(older)).toEqual([]);
    })
  );
});

it.layer(Testing.emptyLayer(older))("a database from before the record", (it) => {
  it.effect("starts, records its release, and then refuses an image without the record", () =>
    Effect.gen(function* () {
      yield* start("0.51.0");
      expect(yield* recorded).toEqual(["0.51.0"]);
      expect(yield* highest).toBe(57);
      // The build before the record, at a release no older: refused by the migration it lacks.
      const refused = yield* start("0.51.0", older).pipe(Effect.flip);
      expect(refused.message).toBe(
        "This database has run a release newer than this image's 0.51.0, which doesn't have its migration 57. A database never goes back to an older release, so Patchy won't start. Start that release or newer, or restore the pre-update backup to a new project with sh update.sh --restore backups/<folder>. PATCHY_ALLOW_OLDER_IMAGE=true starts this image anyway, at the risk of what the newer release wrote."
      );
    })
  );
});

/** Waits until a statement on this database waits for a lock another transaction holds. */
const waiting = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql`SELECT pid FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`.pipe(
    Effect.repeat({ until: (rows) => rows.length === 1 }),
    Effect.timeout("10 seconds"),
    TestClock.withLive
  )
);

it.layer(Testing.emptyLayer(older))(
  "a database from before the record, started twice at once",
  (it) => {
    it.effect("refuses an older start that waited while a newer one made the record", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const locked = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        // A newer release's start part way: it holds the ledger, then migrates and records itself.
        const newer = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE`;
              yield* Deferred.succeed(locked, undefined);
              yield* Deferred.await(go);
              yield* migrateLikePatchyCloud(migrations);
              yield* sql`INSERT INTO started_release (release) VALUES ('0.52.0')`;
            })
          )
        );
        yield* Deferred.await(locked);
        // Saw no record before the ledger was free; reads it once it is.
        const olderStart = yield* Effect.forkChild(Effect.exit(start("0.51.0")));
        yield* waiting;
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(newer);
        const exit = yield* Fiber.join(olderStart);
        expect(Exit.isFailure(exit) && String(exit.cause)).toContain(
          "This database has run Patchy 0.52.0, newer than this image's 0.51.0."
        );
        expect(yield* recorded).toEqual(["0.52.0"]);
      })
    );
  }
);

it.layer(Testing.emptyLayer({}))("a new database's first starts", (it) => {
  it.effect("take turns, leaving the newer release recorded", () =>
    Effect.gen(function* () {
      const exits = yield* Effect.all([start("0.51.0"), start("0.52.0")].map(Effect.exit), {
        concurrency: 2
      });
      // Whichever went first, the newer is recorded, and only the older may be refused.
      expect(yield* recorded).toEqual(["0.52.0"]);
      expect(Exit.isSuccess(exits[1]!)).toBe(true);
      if (Exit.isFailure(exits[0]!))
        expect(String(exits[0].cause)).toContain("newer than this image's 0.51.0");
    })
  );
});
