import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Dev from "./Dev.js";
import * as Execution from "./Execution.js";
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
          const execution = yield* Execution.Execution;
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
          const execution = yield* Execution.Execution;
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
          const execution = yield* Execution.Execution;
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
        }).pipe(
          Effect.provide(
            Dev.dev(snapshot, { connectionId: declaration.id, handle: declaration.handle, root })
          ),
          Effect.scoped
        );
      }).pipe(Effect.scoped),
    30_000
  );

  it.effect(
    "commits writes to the fixture database, which keeps them across calls and restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "postgres-writes-" });
        yield* fs.makeDirectory(`${root}/fixtures`);
        // The fixture gives its own ids and an audit trigger, as an agent may write one.
        yield* fs.writeFileString(
          `${root}/fixtures/postgres-desk.sql`,
          `INSERT INTO public.tickets (id, title) VALUES (1, 'Seeded'), (2, 'Seeded too');
CREATE TABLE public.audit (actor text);
CREATE FUNCTION public.record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  INSERT INTO public.audit VALUES (current_setting('patchy.actor', true)); RETURN NULL; END $$;
CREATE TRIGGER audited AFTER INSERT ON public.tickets FOR EACH ROW EXECUTE FUNCTION public.record();`
        );
        const desk = {
          kind: "postgres" as const,
          id: "desk_connection",
          handle: "desk",
          revision: 1
        };
        const writable: typeof Snapshot.Type = {
          version: 2,
          access: "write",
          enums: [],
          exclusions: [],
          relations: [
            {
              schema: "public",
              name: "tickets",
              kind: "table",
              primaryKey: { name: "tickets_pkey", columns: ["id"] },
              foreignKeys: [],
              privileges: { insert: true, update: true, delete: true },
              columns: [
                { name: "id", type: native("int8"), nullable: false, identity: "always" },
                { name: "title", type: native("text"), nullable: false, insertable: true },
                {
                  name: "opened",
                  type: native("timestamptz"),
                  nullable: false,
                  insertable: true,
                  hasDefault: true
                }
              ]
            }
          ]
        };
        const told: Array<Dev.Wrote> = [];
        const layer = Dev.dev(
          writable,
          { connectionId: desk.id, handle: desk.handle, root },
          Execution.specLimits,
          (write) => Effect.sync(() => told.push(write))
        );
        const insert = Effect.gen(function* () {
          const execution = yield* Execution.Execution;
          return yield* execution.write(
            {
              companyId: "dev",
              declaration: desk,
              text: "INSERT INTO public.tickets AS stored (title) VALUES ($1) RETURNING stored.id",
              parameters: ["Printer jammed"],
              actor: "ada@desk.example",
              maxAffected: 1,
              viewerId: "usr_ada",
              summary: 'insert "public"."tickets"'
            },
            (result) => Effect.succeed(result.rows)
          );
        });
        const count = Effect.gen(function* () {
          const execution = yield* Execution.Execution;
          return (yield* execution.query({
            companyId: "dev",
            declaration: desk,
            parameters: [],
            text: "SELECT count(*)::int, max(id)::text, count(*) FILTER (WHERE opened IS NOT NULL)::int, (SELECT string_agg(actor, ',') FROM public.audit) FROM public.tickets"
          })).rows[0];
        });
        // The local identity counts on past the fixture's own ids.
        assert.deepStrictEqual(
          yield* Effect.gen(function* () {
            const first = yield* insert;
            const second = yield* insert;
            return [first, second, yield* count];
          }).pipe(Effect.provide(layer), Effect.scoped),
          [[["3"]], [["4"]], [4, "4", 4, "ada@desk.example,ada@desk.example"]]
        );
        // A restart with the same snapshot and fixture keeps what dev wrote.
        assert.deepStrictEqual(yield* count.pipe(Effect.provide(layer), Effect.scoped), [
          4,
          "4",
          4,
          "ada@desk.example,ada@desk.example"
        ]);
        assert.deepStrictEqual(told, [
          {
            viewerId: "usr_ada",
            connection: "postgres/desk",
            summary: 'insert "public"."tickets"'
          },
          { viewerId: "usr_ada", connection: "postgres/desk", summary: 'insert "public"."tickets"' }
        ]);
      }).pipe(Effect.scoped),
    60_000
  );
});
