import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Dev from "./Dev.js";
import * as Execution from "./Execution.js";
import * as Clock from "effect/Clock";
import * as ConnectionStore from "../ConnectionStore.js";
import { nativeType, quoteIdentifier } from "./Mapping.js";
import type { ColumnType, Snapshot } from "@patchy/api/postgres-snapshot";
import { NodeCryptography } from "@patchy/core";

const native = (baseName: string): typeof ColumnType.Type => ({
  schema: "pg_catalog",
  name: baseName,
  sql: baseName,
  baseSchema: "pg_catalog",
  baseName,
  kind: "base"
});
const declaration = {
  kind: "postgres" as const,
  id: "fixture_connection",
  handle: "warehouse",
  revision: 1
};
const fixtureConnection: typeof ConnectionStore.PostgresConnection.Type = {
  ...declaration,
  companyId: "dev",
  integration: "postgres",
  description: "fixture",
  mode: "company",
  status: "connected",
  blockGuests: false,
  credentialRevision: 1,
  metadataRevision: 1,
  lastTestedAt: null,
  lastDiscoveredAt: null,
  createdBy: "dev",
  display: { host: "fixture", port: 5432, database: "fixture", role: "fixture" }
};
const queries = Effect.gen(function* () {
  const execution = yield* Execution.Execution;
  return {
    /** One call, with `remainingMs` of its own deadline left. */
    query: (input: Execution.QueryInput, remainingMs = 15_000) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        return yield* execution.hold(
          { ...fixtureConnection, id: input.declaration.id, handle: input.declaration.handle },
          now + remainingMs,
          Effect.succeed({
            connection: fixtureConnection,
            credentials: Effect.die("PGlite must never decrypt a key")
          }),
          (held) => held.session.query(input.text, input.parameters)
        );
      })
  };
});
const snapshot: typeof Snapshot.Type = {
  version: 1,
  enums: [{ schema: "public", name: "status", labels: ["new", "it's done"] }],
  exclusions: [],
  relations: [
    {
      schema: "public",
      name: "invoices",
      kind: "table",
      primaryKey: { name: "pk", columns: ["id"] },
      foreignKeys: [],
      columns: [
        { name: "id", type: native("int8"), nullable: false },
        {
          name: "amount",
          type: {
            ...native("numeric"),
            schema: "sales",
            name: "amount_domain",
            sql: "numeric); DROP TABLE invoices; --"
          },
          nullable: false
        },
        { name: "at", type: native("timestamptz"), nullable: false },
        {
          name: "status",
          type: {
            schema: "public",
            name: "status",
            baseSchema: "public",
            baseName: "status",
            sql: "status",
            kind: "enum"
          },
          nullable: false
        },
        { name: "tags", type: { ...native("_text"), kind: "array" }, nullable: true },
        { name: "location", type: native("point"), nullable: true }
      ]
    }
  ]
};
const fixtureSql = `INSERT INTO public.invoices VALUES
('9007199254740993', 2, '2024-03-01 00:00:00.123456+02', 'new', ARRAY['a','b']),
('9007199254740994', 10, '2024-03-01 00:00:00.000001Z', 'it''s done', NULL);
CREATE FUNCTION public.write_fixture() RETURNS integer LANGUAGE plpgsql AS $$ BEGIN UPDATE public.invoices SET amount = 99; RETURN 1; END $$;`;

it.layer(
  Layer.merge(NodeFileSystem.layer, NodePath.layer).pipe(Layer.provideMerge(NodeCryptography.layer))
)("Postgres dev fixture", (it) => {
  it.effect("names the mandatory fixture and refuses path traversal before filesystem access", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "postgres-missing-" });
      const error = yield* Effect.gen(function* () {
        yield* Execution.Execution;
      }).pipe(
        Effect.provide(
          Dev.dev(snapshot, { connectionId: declaration.id, handle: declaration.handle, root })
        ),
        Effect.flip
      );
      assert.instanceOf(error, Dev.FixtureMissing);
      if (error instanceof Dev.FixtureMissing)
        assert.strictEqual(error.path, `${root}/fixtures/postgres-warehouse.sql`);
      const traversal = yield* Effect.gen(function* () {
        yield* Execution.Execution;
      }).pipe(
        Effect.provide(
          Dev.dev(snapshot, { connectionId: "../outside", handle: declaration.handle, root })
        ),
        Effect.flip
      );
      assert.instanceOf(traversal, Dev.FixtureConfiguration);
    }).pipe(Effect.scoped)
  );

  it.effect(
    "recreates persisted state when either the fixture or snapshot changes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "postgres-stamp-" });
        yield* fs.makeDirectory(`${root}/fixtures`);
        const path = `${root}/fixtures/postgres-warehouse.sql`;
        yield* fs.writeFileString(path, fixtureSql);
        const read = Effect.gen(function* () {
          const execution = yield* queries;
          return yield* execution.query({
            companyId: "dev",
            declaration,
            parameters: [],
            text: "SELECT amount FROM public.invoices ORDER BY amount"
          });
        });
        const config = { connectionId: declaration.id, handle: declaration.handle, root };
        assert.deepStrictEqual(
          (yield* read.pipe(Effect.provide(Dev.dev(snapshot, config)), Effect.scoped)).rows,
          [["2"], ["10"]]
        );
        yield* fs.writeFileString(path, fixtureSql.replace(" 2,", " 7,"));
        assert.deepStrictEqual(
          (yield* read.pipe(Effect.provide(Dev.dev(snapshot, config)), Effect.scoped)).rows,
          [["7"], ["10"]]
        );
        const added = { name: 'new"column', type: native("text"), nullable: true };
        const changed = {
          ...snapshot,
          relations: [
            { ...snapshot.relations[0]!, columns: [...snapshot.relations[0]!.columns, added] }
          ]
        };
        // Explicit column names keep agent-authored rows valid as a nullable snapshot column is added.
        yield* fs.writeFileString(
          path,
          fixtureSql.replace(
            "public.invoices VALUES",
            'public.invoices (id, amount, "at", status, tags) VALUES'
          )
        );
        const fresh = yield* Effect.gen(function* () {
          const execution = yield* queries;
          return yield* execution.query({
            companyId: "dev",
            declaration,
            parameters: [],
            text: `SELECT ${quoteIdentifier(added.name)} FROM public.invoices`
          });
        }).pipe(Effect.provide(Dev.dev(changed, config)), Effect.scoped);
        assert.deepStrictEqual(fresh.rows, [[null], [null]]);
        assert.strictEqual(
          nativeType(snapshot.relations[0]!.columns[1]!.type, snapshot),
          '"pg_catalog"."numeric"'
        );
      }).pipe(Effect.scoped),
    30_000
  );

  it.effect(
    "destroys timed-out workers and reopens the same fixture with native comparisons, UTC times and COPY refused",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "postgres-deadline-" });
        yield* fs.makeDirectory(`${root}/fixtures`);
        yield* fs.writeFileString(`${root}/fixtures/postgres-warehouse.sql`, fixtureSql);
        yield* Effect.gen(function* () {
          const execution = yield* queries;
          const input = { companyId: "dev", declaration, parameters: [] };
          const fiber = yield* execution
            .query({ ...input, text: "SELECT pg_sleep(60)" })
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("15 seconds");
          assert.instanceOf(yield* Fiber.join(fiber), Execution.Timeout);
          assert.deepStrictEqual(
            (yield* execution.query({
              ...input,
              text: "SELECT id, amount FROM public.invoices ORDER BY amount"
            })).rows,
            [
              ["9007199254740993", "2"],
              ["9007199254740994", "10"]
            ]
          );
          // Untyped text parameters compare as numeric, and timestamptz renders in UTC.
          const result = yield* execution.query({
            ...input,
            text: 'SELECT id, amount, "at", status, tags FROM public.invoices WHERE amount > $1 ORDER BY amount',
            parameters: ["3"]
          });
          assert.deepStrictEqual(result.rows, [
            ["9007199254740994", "10", "2024-03-01 00:00:00.000001+00", "it's done", null]
          ]);
          const unsupported = yield* execution
            .query({ ...input, text: "COPY (SELECT 1) TO STDOUT" })
            .pipe(Effect.flip);
          assert.instanceOf(unsupported, Execution.InvalidQuery);
          if (unsupported instanceof Execution.InvalidQuery) {
            assert.strictEqual(unsupported.details.sqlstate, "0A000");
            assert.include(unsupported.details.message, "COPY");
          }
          // The call's own deadline bounds it when sooner; one already past runs nothing.
          const expired = yield* execution
            .query({ ...input, text: "SELECT 1" }, 0)
            .pipe(Effect.flip);
          assert.instanceOf(expired, Execution.Timeout);
          const sooner = yield* execution
            .query({ ...input, text: "SELECT pg_sleep(60)" }, 5_000)
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("5 seconds");
          assert.include(yield* Fiber.join(sooner), {
            limitId: "integration.deadline",
            value: 5_000
          });
        }).pipe(
          Effect.provide(
            Dev.dev(snapshot, { connectionId: declaration.id, handle: declaration.handle, root })
          ),
          Effect.scoped
        );
      }).pipe(Effect.scoped),
    30_000
  );
});
