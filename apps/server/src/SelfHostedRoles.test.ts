/**
 * The compose file's `roles` service on vitest's Postgres, where `self-hosted/roles.sql` already
 * made the logins: it holds them to what that file gives them; it hands a platform database and a
 * company database a superuser-run server made, as on a volume from before the logins, to them,
 * and they use both; and it stops, keeping nothing, at what Patchy never makes.
 */
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { inject } from "vitest";
import { CompanyDatabases, PgCompanyDatabases } from "@patchy/company-database";
import * as CompanyTesting from "@patchy/company-database/testing";
import { NodeCryptography } from "@patchy/core";
import * as Sql from "@patchy/sql";
import * as Testing from "@patchy/sql/testing";
import * as SelfHostedRoles from "./SelfHostedRoles.js";

const names = Object.values(SelfHostedRoles.logins);

/** `url` signed in as `login` with the logins' password. */
const as = (url: string, login: string) => {
  const signedIn = new URL(url);
  signedIn.username = login;
  signedIn.password = inject("postgres").logins.password;
  return signedIn.toString();
};

/** Runs `work` on a pool of its own at `url`, on `database` when given. */
const at = <A, E, R>(
  url: string,
  work: Effect.Effect<A, E, R | SqlClient.SqlClient>,
  database?: string
) =>
  Effect.scoped(
    Effect.flatMap(Sql.pool({ url: Redacted.make(url), database, maxConnections: 1 }), (sql) =>
      Effect.provideService(work, SqlClient.SqlClient, sql)
    )
  ).pipe(Effect.provide(Reactivity.layer));

/** The logins' attributes, and the roles each may act as: what they hold, cluster-wide. */
const audit = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* sql`SELECT rolname AS name, rolcanlogin AS login, rolsuper AS superuser,
      rolcreatedb AS createdb, rolcreaterole AS createrole, rolreplication AS replication,
      rolbypassrls AS bypassrls, rolinherit AS inherit
    FROM pg_roles WHERE rolname IN ${sql.in(names)} ORDER BY rolname`;
  // One row per membership, whoever granted it, with the options any grant gives.
  const memberships = yield* sql`SELECT m.rolname AS member, r.rolname AS role,
      bool_or(a.admin_option) AS admin, bool_or(a.inherit_option) AS inherit,
      bool_or(a.set_option) AS set
    FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
    WHERE m.rolname IN ${sql.in(names)} GROUP BY 1, 2 ORDER BY 1, 2`;
  return { roles, memberships };
});
const plain = { superuser: false, createrole: false, replication: false, bypassrls: false };
const expected = {
  roles: [
    { name: "patchy_data", login: true, ...plain, createdb: false, inherit: true },
    { name: "patchy_platform", login: true, ...plain, createdb: false, inherit: true },
    { name: "patchy_provisioning", login: true, ...plain, createdb: true, inherit: false }
  ],
  memberships: [
    { member: "patchy_provisioning", role: "patchy_data", admin: false, inherit: false, set: true }
  ]
};

/** A database's owner, and which logins may connect to it. */
const reach = (database: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`SELECT pg_get_userbyid(datdba) AS owner,
        has_database_privilege('patchy_platform', datname, 'CONNECT') AS platform,
        has_database_privilege('patchy_provisioning', datname, 'CONNECT') AS provisioning,
        has_database_privilege('patchy_data', datname, 'CONNECT') AS data
      FROM pg_database WHERE datname = ${database}`.pipe(Effect.map((rows) => rows[0]))
  );

/** An empty database made by the superuser, as the Postgres image makes `POSTGRES_DB`. */
const emptyDatabase = Effect.acquireRelease(
  Effect.gen(function* () {
    const name = `patchy_roles_${(yield* Random.nextInt).toString(36)}`;
    yield* at(
      inject("postgres").adminUrl,
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE DATABASE "${name}"`))
    );
    const url = new URL(inject("postgres").adminUrl);
    url.pathname = `/${name}`;
    return { name, url: url.toString() };
  }),
  ({ name }) => dropDatabase(name)
);
const dropDatabase = (name: string) =>
  at(
    inject("postgres").adminUrl,
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    )
  ).pipe(Effect.orDie);

const ensure = (url: string) =>
  SelfHostedRoles.ensure({
    url: Redacted.make(url),
    password: Redacted.make(inject("postgres").logins.password)
  });

/** Tables anyone but the signed-in login owns, past the system schemas. */
const ownedByOthers = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ table: string }>`SELECT schemaname || '.' || tablename AS table FROM pg_tables
    WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND tableowner <> current_user`
);

it.layer(NodeCryptography.layer)("the roles service", (it) => {
  it.effect(
    "holds the logins to what self-hosted/roles.sql gives them, and hands them a new platform database",
    () =>
      Effect.gen(function* () {
        const superuser = inject("postgres").adminUrl;
        assert.deepStrictEqual(yield* at(superuser, audit), expected);
        const platform = yield* emptyDatabase;
        yield* ensure(platform.url);
        // Every start runs it again.
        yield* ensure(platform.url);
        assert.deepStrictEqual(yield* at(superuser, audit), expected);
        assert.deepStrictEqual(yield* at(superuser, reach(platform.name)), {
          owner: "patchy_platform",
          platform: true,
          provisioning: false,
          data: false
        });
      }).pipe(Effect.scoped)
  );

  it.effect(
    "hands what a superuser-run server made to the logins, which then use and change it",
    () =>
      Effect.gen(function* () {
        const superuser = inject("postgres").adminUrl;
        // The platform database as such a server migrated it: everything in it the superuser's.
        const platformUrl = yield* Testing.templateUrl;
        const companyId = "cmp_before_logins";
        const platform = Layer.fresh(Sql.layerFromUrl(Redacted.make(platformUrl)));
        // Its company database, made and filled with the superuser as every login.
        const before = Layer.effect(
          CompanyDatabases.CompanyDatabases,
          PgCompanyDatabases.make
        ).pipe(
          Layer.provide(PgCompanyDatabases.placementLayer),
          Layer.provide(Layer.fresh(PgCompanyDatabases.adminLayer)),
          Layer.provide(Reactivity.layer),
          Layer.provide(
            Layer.succeed(PgCompanyDatabases.CompanyDatabaseConfig, {
              adminUrl: Redacted.make(superuser),
              dataUrl: Redacted.make(superuser),
              maxBackends: 4,
              capacity: 1
            })
          ),
          Layer.provide(CompanyTesting.resourceChangesLayer),
          Layer.provideMerge(platform)
        );
        const company = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO companies (id, handle, name)
            VALUES (${companyId}, 'before-logins', 'Before logins')`;
          const databases = yield* CompanyDatabases.CompanyDatabases;
          const placement = yield* databases.ensureReady(companyId);
          yield* Effect.addFinalizer(() => dropDatabase(placement.databaseName));
          yield* databases.withCompany(companyId)(
            Effect.gen(function* () {
              const company = yield* SqlClient.SqlClient;
              yield* company.unsafe(`CREATE SCHEMA p_notes`);
              yield* company.unsafe(`CREATE TABLE p_notes.notes (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, title TEXT NOT NULL,
                "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp())`);
              yield* company.unsafe(`CREATE FUNCTION p_notes._patchy_updated_at() RETURNS trigger
                LANGUAGE plpgsql AS $patchy$ BEGIN NEW."updatedAt" = statement_timestamp();
                RETURN NEW; END; $patchy$`);
              yield* company.unsafe(`CREATE TRIGGER notes_updated_at BEFORE UPDATE ON p_notes.notes
                FOR EACH ROW EXECUTE FUNCTION p_notes._patchy_updated_at()`);
              yield* company.unsafe(`INSERT INTO p_notes.notes (title) VALUES ('kept')`);
            })
          );
          return placement.databaseName;
        }).pipe(Effect.provide(before, { local: true }));

        yield* ensure(platformUrl);
        // A start after this one finds nothing left to hand over.
        yield* ensure(platformUrl);

        const platformName = new URL(platformUrl).pathname.slice(1);
        assert.deepStrictEqual(yield* at(superuser, reach(platformName)), {
          owner: "patchy_platform",
          platform: true,
          provisioning: false,
          data: false
        });
        assert.deepStrictEqual(yield* at(superuser, reach(company)), {
          owner: "patchy_data",
          platform: false,
          provisioning: false,
          data: true
        });
        // The platform login owns every table, so it migrates them; the server's migrations ran.
        yield* at(
          as(platformUrl, "patchy_platform"),
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            assert.deepStrictEqual(yield* ownedByOthers, []);
            yield* sql`ALTER TABLE companies ADD COLUMN owner_probe INTEGER`;
            assert.deepStrictEqual(
              yield* sql`SELECT company_id AS "companyId" FROM company_databases`,
              [{ companyId }]
            );
          })
        );
        // The data login owns the company's tables, sequences and functions: it reads, writes,
        // fires the trigger and changes the table, as a publish does.
        yield* at(
          as(inject("postgres").logins.dataUrl, "patchy_data"),
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            assert.deepStrictEqual(yield* ownedByOthers, []);
            yield* sql`INSERT INTO p_notes.notes (title) VALUES ('added')`;
            yield* sql`UPDATE p_notes.notes SET title = 'kept, changed' WHERE title = 'kept'`;
            yield* sql`ALTER TABLE p_notes.notes ADD COLUMN body TEXT`;
            assert.deepStrictEqual(yield* sql`SELECT title FROM p_notes.notes ORDER BY id`, [
              { title: "kept, changed" },
              { title: "added" }
            ]);
          }),
          company
        );
      }).pipe(Effect.scoped)
  );

  it.effect("stops at what Patchy never makes, naming it, and keeps nothing it did", () =>
    Effect.gen(function* () {
      const superuser = inject("postgres").adminUrl;
      const platform = yield* emptyDatabase;
      yield* at(
        platform.url,
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`CREATE TYPE mood AS ENUM ('fine')`)
      );
      const stopped = yield* ensure(platform.url).pipe(Effect.flip);
      assert.instanceOf(stopped, SelfHostedRoles.LeftWithSuperuser);
      assert.deepStrictEqual(
        { database: stopped.database, objects: stopped.objects },
        { database: platform.name, objects: ["type mood", "type mood[]"] }
      );
      assert.strictEqual((yield* at(superuser, reach(platform.name)))?.owner, "postgres");
    }).pipe(Effect.scoped)
  );
});
