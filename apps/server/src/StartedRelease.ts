/**
 * No going back, for a self-hosted instance. A release upgrades by starting: its migrations run at
 * start, and any published release moves straight to the newest. A database never goes back, so
 * the platform database records the newest release that has started on it, in `started_release`,
 * and a self-hosted image refuses to start on a database newer than itself: one a newer release has
 * started on, even across an update that carried no migration, or one holding a migration the image
 * doesn't have. `PATCHY_ALLOW_OLDER_IMAGE=true` starts it anyway.
 *
 * Only the self-hosted entrypoint runs `migrate`, before the server opens its own pool; the
 * server's own migration then has nothing left to apply. Patchy Cloud and development never read
 * or write the record, and keep accepting a ledger newer than their build, which a rollback of
 * Patchy Cloud relies on.
 */
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Sql from "@patchy/sql";

/** A release as `/api/release` reports it and images are tagged with, such as `0.52.0`. */
export const Release = Schema.String.check(
  Schema.isPattern(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/)
);

/** Negative when release `a` is older than `b`, positive when newer, 0 when they are the same. */
export const compareReleases = (a: string, b: string) => {
  const [x, y] = [a, b].map((release) => release.split(".").map(Number));
  for (let part = 0; part < 3; part++) {
    const difference = (x?.[part] ?? 0) - (y?.[part] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

/** The database is newer than this image: a newer release started on it, or migrated it. */
export class DatabaseNewer extends Schema.TaggedError<DatabaseNewer>()("DatabaseNewer", {
  /** This image's release. */
  release: Schema.String,
  /** The newest release that started on the database, when it is newer than this image's. */
  started: Schema.optional(Schema.String),
  /** The database's newest migration, when this image doesn't have it. */
  migration: Schema.optional(Schema.Number)
}) {
  override get message() {
    const ran =
      this.started === undefined
        ? `a release newer than this image's ${this.release}, which doesn't have its migration ${this.migration}`
        : `Patchy ${this.started}, newer than this image's ${this.release}`;
    return `This database has run ${ran}. A database never goes back to an older release, so Patchy won't start. Start ${this.started ?? "that release"} or newer, or restore the pre-update backup to a new project with sh update.sh --restore backups/<folder>. PATCHY_ALLOW_OLDER_IMAGE=true starts this image anyway, at the risk of what the newer release wrote.`;
  }
}

/** Whether an image older than its database may start on it anyway; false unless set. */
export const allowOlderImage = Config.Boolean("PATCHY_ALLOW_OLDER_IMAGE").pipe(
  Config.withDefault(false)
);

/**
 * The lock self-hosted starts take in turn, as a Postgres advisory lock's key. Patchy Cloud and
 * development never take it.
 */
const STARTS_LOCK = 7_461_726_520_115;

const Tables = Schema.Struct({ ledger: Schema.Boolean, record: Schema.Boolean });
const tables = SqlSchema.findOne({
  Request: Schema.Void,
  Result: Tables,
  execute: () =>
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`SELECT to_regclass(${Sql.LEDGER_TABLE}) IS NOT NULL AS ledger,
        to_regclass('started_release') IS NOT NULL AS record`
    )
});
const highestMigration = SqlSchema.findOne({
  Request: Schema.Void,
  Result: Schema.Struct({ id: Schema.NullOr(Schema.Int) }),
  execute: () =>
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`SELECT max(migration_id) AS id FROM ${sql(Sql.LEDGER_TABLE)}`
    )
});
const startedRelease = SqlSchema.findOneOption({
  Request: Schema.Void,
  Result: Schema.Struct({ release: Release }),
  execute: () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT release FROM started_release`)
});

/**
 * Migrates the platform database to `release`, this image's, by `migrations`, its record, in one
 * transaction: it takes the self-hosted starts' own lock, then locks the ledger as the migrator
 * does, and only then looks for the record, refuses a database newer than `release`
 * (`DatabaseNewer`) unless `allowOlderImage`, runs the migrations and records the newer of
 * `release` and what was recorded. So the check, the migrations and the record commit together or
 * not at all, starts take turns from a new database's first on, and no start reads the record
 * before another that is migrating has committed it. A database from before the record has none
 * until this first start of a release that keeps it, which records itself. A start an older image
 * is allowed keeps the newer release recorded, so the next older start needs the setting too.
 */
export const migrate = Effect.fn("StartedRelease.migrate")(
  function* (migrations: Sql.Migrations, release: string) {
    const sql = yield* SqlClient.SqlClient;
    const allowed = yield* allowOlderImage;
    const highest = Math.max(0, ...Object.keys(migrations).map((key) => Number.parseInt(key, 10)));
    yield* sql.withTransaction(
      Effect.gen(function* () {
        // Held to the end of the transaction. A new database has no ledger to lock yet, so this is
        // what keeps two first starts apart.
        yield* sql`SELECT pg_advisory_xact_lock(${STARTS_LOCK}::bigint)`;
        if ((yield* tables(undefined)).ledger)
          yield* sql`LOCK TABLE ${sql(Sql.LEDGER_TABLE)} IN ACCESS EXCLUSIVE MODE`;
        // Read under the locks: a start that was migrating may have made the record meanwhile.
        const found = yield* tables(undefined);
        const started = found.record
          ? Option.map(yield* startedRelease(undefined), (row) => row.release)
          : Option.none<string>();
        const migration = found.ledger ? (yield* highestMigration(undefined)).id : null;
        const newer = Option.filter(started, (recorded) => compareReleases(recorded, release) > 0);
        if (Option.isSome(newer) || (migration !== null && migration > highest)) {
          const refusal = new DatabaseNewer({
            release,
            started: Option.getOrUndefined(newer),
            migration: Option.isNone(newer) && migration !== null ? migration : undefined
          });
          if (!allowed) return yield* refusal;
          yield* Console.warn(
            `PATCHY_ALLOW_OLDER_IMAGE=true, so Patchy ${release} starts on a database that has run ${refusal.started === undefined ? "a newer release" : refusal.started}.`
          );
        }
        yield* Sql.migrate(migrations);
        const recorded = Option.isSome(newer) ? newer.value : release;
        yield* sql`INSERT INTO started_release (release) VALUES (${recorded})
        ON CONFLICT (only_row) DO UPDATE SET release = EXCLUDED.release`;
        if (Option.isSome(started) && compareReleases(release, started.value) > 0)
          yield* Console.log(
            `This database last ran Patchy ${started.value}; it now runs ${release}.`
          );
      })
    );
  },
  Effect.catchTags({ SchemaError: Effect.die, NoSuchElementError: Effect.die })
);
