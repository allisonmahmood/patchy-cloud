/**
 * Patchy's own logins on the compose file's Postgres, ADR-0009's three, made before the server
 * starts by `selfhost-roles.ts`, the compose file's `roles` service, signed in as the Postgres
 * container's superuser. The server is given only these logins, never the superuser.
 *
 * They are the logins `self-hosted/roles.sql` makes on a Postgres of a person's own, with one
 * password between them: the server holds all three, so a password each keeps nothing from anyone
 * who has one. Every start makes whichever is missing, gives all three the password and their
 * privileges again, and hands each of Patchy's databases, and everything the superuser made in it,
 * to the login that owns it there. On a volume made before these logins the server signed in as
 * the superuser, so the superuser made everything; on any other there is nothing to hand over.
 */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { Inventory } from "@patchy/company-database";
import * as Sql from "@patchy/sql";
import { failureCode } from "./SelfHosted.js";

/** The logins, named as `self-hosted/roles.sql` names them. */
export const logins = {
  platform: "patchy_platform",
  provisioning: "patchy_provisioning",
  data: "patchy_data"
} as const;

/** Each login's attributes, as `self-hosted/roles.sql` gives them. */
const attributes = [
  [logins.platform, "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT"],
  [logins.data, "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT"],
  [
    logins.provisioning,
    "LOGIN CREATEDB NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
  ]
] as const;

/** Postgres refused a step. Only its SQLSTATE is kept: the failure can quote the password. */
export class RolesRefused extends Schema.TaggedError<RolesRefused>()("RolesRefused", {
  step: Schema.String,
  code: Schema.optional(Schema.String)
}) {
  override get message() {
    const code = this.code === undefined ? "" : ` (${this.code})`;
    return `Postgres refused ${this.step}${code}; nothing that step does was kept.`;
  }
}

/**
 * What the superuser still owns in one of Patchy's databases once Patchy's own schemas, tables,
 * sequences and functions are handed over: something made by hand, which Patchy won't guess about.
 */
export class LeftWithSuperuser extends Schema.TaggedError<LeftWithSuperuser>()(
  "LeftWithSuperuser",
  {
    database: Schema.String,
    owner: Schema.String,
    objects: Schema.Array(Schema.String)
  }
) {
  override get message() {
    return `Postgres's superuser owns what Patchy never makes in the database ${this.database}: ${this.objects.join(", ")}. Hand each to ${this.owner} or drop it, then start again; until then the server doesn't start.`;
  }
}

/** Where a database's own objects are, past Postgres's system schemas. */
const outsideSystem = (column: string) =>
  `${column} NOT LIKE 'pg\\_%' AND ${column} <> 'information_schema'`;

/** The statements that hand what the signed-in superuser owns here to `$1`, as text. */
const handOverStatements = `WITH me AS (SELECT to_regrole(current_user) AS oid)
  SELECT format('ALTER SCHEMA %I OWNER TO %I', n.nspname, $1::text) AS statement
    FROM pg_namespace n, me WHERE n.nspowner = me.oid AND ${outsideSystem("n.nspname")}
  UNION ALL
  SELECT format('ALTER TABLE %s OWNER TO %I', c.oid::regclass, $1::text)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, me
    WHERE c.relowner = me.oid AND c.relkind IN ('r', 'p') AND ${outsideSystem("n.nspname")}
  UNION ALL
  SELECT format('ALTER SEQUENCE %s OWNER TO %I', c.oid::regclass, $1::text)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, me
    WHERE c.relowner = me.oid AND c.relkind = 'S' AND ${outsideSystem("n.nspname")}
      -- A column's own sequence follows its table, and refuses to be handed over alone.
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
        AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i'))
  UNION ALL
  SELECT format('ALTER ROUTINE %s OWNER TO %I', p.oid::regprocedure, $1::text)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, me
    WHERE p.proowner = me.oid AND ${outsideSystem("n.nspname")}`;

/** Whatever the signed-in superuser still owns here: a table's indexes and types follow it. */
const stillOwned = `WITH me AS (SELECT to_regrole(current_user) AS oid)
  SELECT 'schema ' || quote_ident(n.nspname) AS object
    FROM pg_namespace n, me WHERE n.nspowner = me.oid AND ${outsideSystem("n.nspname")}
  UNION ALL
  SELECT 'relation ' || c.oid::regclass::text FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace, me
    WHERE c.relowner = me.oid AND ${outsideSystem("n.nspname")}
  UNION ALL
  SELECT 'function ' || p.oid::regprocedure::text FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace, me
    WHERE p.proowner = me.oid AND ${outsideSystem("n.nspname")}
  UNION ALL
  SELECT 'type ' || t.oid::regtype::text FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace, me
    WHERE t.typowner = me.oid AND ${outsideSystem("n.nspname")}
  ORDER BY 1`;

/**
 * Hands `owner` every schema, table, sequence and function the signed-in superuser owns in the
 * ambient client's database, inside the caller's transaction, and refuses whatever else it owns
 * there by name, so that transaction rolls back whole.
 */
const handOver = Effect.fn("SelfHostedRoles.handOver")(function* (database: string, owner: string) {
  const sql = yield* SqlClient.SqlClient;
  const statements = yield* sql.unsafe<{ statement: string }>(handOverStatements, [owner]);
  for (const { statement } of statements) yield* sql.unsafe(statement);
  const left = yield* sql.unsafe<{ object: string }>(stillOwned);
  if (left.length > 0)
    return yield* new LeftWithSuperuser({
      database,
      owner,
      objects: left.map(({ object }) => object)
    });
});

/** Keeps a step's SQLSTATE, never the failure, which can quote the password. */
const refused =
  (step: string) =>
  <A, E, R>(effect: Effect.Effect<A, E | SqlError.SqlError, R>) =>
    Effect.catchIf(
      effect,
      (error): error is SqlError.SqlError => SqlError.isSqlError(error),
      (error) => Effect.fail(new RolesRefused({ step, code: failureCode(error) }))
    );

/** A SQL string literal, as `ALTER ROLE ... PASSWORD` takes no parameter. */
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * Makes and converges the logins, signed in at `url` as a superuser on the platform database, with
 * `password` for all three; then hands the platform database to the platform login and each company
 * database it places to the data login, with everything the superuser made in them. The logins and
 * the platform database change in one transaction, and each company database in one of its own, so
 * a failure keeps nothing of its step, and the next start does it again.
 */
export const ensure = Effect.fn("SelfHostedRoles.ensure")(function* (settings: {
  readonly url: Redacted.Redacted<string>;
  readonly password: Redacted.Redacted<string>;
}) {
  const q = Inventory.quoteIdentifier;
  const companies = yield* Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* Sql.pool({ url: settings.url, maxConnections: 1 });
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          // A statement Postgres logs would carry the password.
          yield* sql`SET LOCAL log_statement = 'none'`;
          yield* sql`SET LOCAL log_min_error_statement = 'panic'`;
          const existing = yield* sql<{ name: string }>`SELECT rolname AS name FROM pg_roles
            WHERE rolname IN ${sql.in(attributes.map(([name]) => name))}`;
          for (const [name, granted] of attributes) {
            if (!existing.some((role) => role.name === name))
              yield* sql.unsafe(`CREATE ROLE ${q(name)}`);
            yield* sql.unsafe(
              `ALTER ROLE ${q(name)} WITH ${granted} PASSWORD ${literal(Redacted.value(settings.password))}`
            );
          }
          yield* sql.unsafe(
            `GRANT ${q(logins.data)} TO ${q(logins.provisioning)} WITH SET TRUE, INHERIT FALSE`
          );
          const [current] = yield* sql<{
            database: string;
          }>`SELECT current_database() AS database`;
          const database = current!.database;
          yield* sql.unsafe(`ALTER DATABASE ${q(database)} OWNER TO ${q(logins.platform)}`);
          yield* sql.unsafe(`REVOKE ALL ON DATABASE ${q(database)} FROM PUBLIC`);
          yield* handOver(database, logins.platform).pipe(
            Effect.provideService(SqlClient.SqlClient, sql)
          );
          // Placements whose database exists; a claim that never made one has none to hand over.
          const [ledger] = yield* sql<{
            migrated: boolean;
          }>`SELECT to_regclass('public.company_databases') IS NOT NULL AS migrated`;
          const placed = ledger!.migrated
            ? yield* sql<{ name: string }>`SELECT d.datname AS name FROM company_databases c
                JOIN pg_database d ON d.datname = c.database_name ORDER BY 1`
            : [];
          for (const { name } of placed)
            yield* sql.unsafe(`ALTER DATABASE ${q(name)} OWNER TO ${q(logins.data)}`);
          return placed.map(({ name }) => name);
        })
      );
    })
  ).pipe(refused("making the logins and handing them the platform database"));
  for (const database of companies)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* Sql.pool({ url: settings.url, database, maxConnections: 1 });
        yield* sql
          .withTransaction(handOver(database, logins.data))
          .pipe(Effect.provideService(SqlClient.SqlClient, sql));
      })
    ).pipe(refused(`handing the company database ${database} to ${logins.data}`));
}, Effect.provide(Reactivity.layer));
