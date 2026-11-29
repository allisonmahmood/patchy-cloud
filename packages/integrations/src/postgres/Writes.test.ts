import { PGlite } from "@electric-sql/pglite";
import { NodeFileSystem } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { CURRENT_RELEASE, PostgresWritten, WIRE_VERSION } from "@patchy/api";
import type { Snapshot } from "@patchy/api/postgres-snapshot";
import { NodeCryptography } from "@patchy/core";
import { Binding, type Runtime } from "@patchy/runtime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { vi } from "vitest";
import * as ConnectionStore from "../ConnectionStore.js";
import * as ConnectionStoreDev from "../ConnectionStoreDev.js";
import * as Execution from "./Execution.js";
import * as Operations from "./Operations.js";

// A PGlite cold start can pass five seconds on a loaded run.
vi.setConfig({ testTimeout: 30_000 });

const type = (baseName: string) => ({
  schema: "pg_catalog",
  name: baseName,
  sql: baseName,
  baseSchema: "pg_catalog",
  baseName,
  kind: "base" as const
});
const privileges = { insert: true, update: true, delete: true };
/** What discovery records of the tables below, at the access a test gives it. */
const snapshotAt = (access: "read" | "write" | "sql"): typeof Snapshot.Type => ({
  version: 2,
  access,
  bypassRowSecurity: false,
  enums: [],
  exclusions: [],
  relations: [
    {
      schema: "public",
      name: "tickets",
      kind: "table",
      columns: [
        {
          name: "id",
          type: type("int8"),
          nullable: false,
          insertable: false,
          updatable: false,
          identity: "always"
        },
        { name: "title", type: type("text"), nullable: false, insertable: true, updatable: true },
        {
          name: "status",
          type: type("text"),
          nullable: false,
          insertable: true,
          updatable: true,
          hasDefault: true
        },
        { name: "note", type: type("text"), nullable: true, insertable: true, updatable: true }
      ],
      primaryKey: { name: "tickets_pkey", columns: ["id"] },
      foreignKeys: [],
      privileges
    },
    // The snapshot says `id` is its key; the database no longer agrees, as after a dropped key.
    {
      schema: "public",
      name: "drifted",
      kind: "table",
      columns: [
        { name: "id", type: type("int4"), nullable: false, insertable: true, updatable: true },
        { name: "label", type: type("text"), nullable: true, insertable: true, updatable: true }
      ],
      primaryKey: { name: "drifted_pkey", columns: ["id"] },
      foreignKeys: [],
      privileges
    }
  ]
});
const declaration = { kind: "postgres" as const, id: "conn-writes", handle: "ops", revision: 1 };
const viewer = {
  user: { id: "usr_writes", email: "ada@writes.example", name: "Ada" },
  company: { id: "cmp_writes", handle: "writes", name: "Writes" },
  admin: false
};
const binding = Binding.Binding.of({
  companyId: viewer.company.id,
  patchId: "writes01",
  versionId: "ver_aaaaaaaaaaaaaaaaaaaaaaaa",
  manifest: {
    manifestVersion: 1,
    release: CURRENT_RELEASE,
    tier: 2,
    tables: {},
    files: {},
    uses: { ops: declaration }
  },
  wireVersion: WIRE_VERSION,
  scope: "company",
  correlationId: "writes-test",
  principal: { userId: viewer.user.id },
  identity: viewer,
  reauthorize: Effect.succeed(viewer)
});
const connection = {
  companyId: viewer.company.id,
  id: declaration.id,
  integration: "postgres",
  handle: declaration.handle,
  description: "Ops desk",
  mode: "company",
  status: "connected",
  blockGuests: false,
  credentialRevision: 1,
  metadataRevision: 1,
  display: { host: "ops.example", port: 5432, database: "ops", role: "desk", access: "sql" },
  lastTestedAt: null,
  lastDiscoveredAt: null,
  createdBy: viewer.user.id
} satisfies typeof ConnectionStore.PostgresConnection.Type;
const decodeWritten = Schema.decodeUnknownEffect(PostgresWritten);

/**
 * Handlers over a fresh PGlite database, with an audit trigger that records `patchy.actor`, at
 * the snapshot's access and the connection's current one.
 */
const setup = Effect.fn("test.writes.setup")(function* (options: {
  readonly snapshot?: "read" | "write" | "sql";
  readonly now?: "read" | "write" | "sql";
}) {
  const fs = yield* FileSystem.FileSystem;
  const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "postgres-writes-" });
  const db = yield* Effect.acquireRelease(
    Effect.promise(() =>
      PGlite.create({
        dataDir,
        parsers: Object.fromEntries(
          Execution.textTypeOids.map((oid) => [oid, Execution.types.getTypeParser(oid, "text")])
        )
      })
    ),
    (db) => Effect.promise(() => db.close())
  );
  yield* Effect.promise(() =>
    db.exec(`CREATE TABLE tickets (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        title text NOT NULL, status text NOT NULL DEFAULT 'open', note text);
      CREATE TABLE audit (actor text, ticket bigint, action text);
      CREATE FUNCTION record_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO audit VALUES (current_setting('patchy.actor', true), COALESCE(NEW.id, OLD.id), TG_OP);
        RETURN NULL; END $$;
      CREATE TRIGGER audited AFTER INSERT OR UPDATE OR DELETE ON tickets
        FOR EACH ROW EXECUTE FUNCTION record_change();
      CREATE TABLE drifted (id int, label text);
      INSERT INTO drifted VALUES (1, 'a'), (1, 'b');
      CREATE TABLE bulk (n int);
      INSERT INTO bulk SELECT generate_series(1, 1001);`)
  );
  const transport: Execution.StatementTransport = {
    execute: (text, parameters, onRow) =>
      Effect.gen(function* () {
        const result = yield* Effect.tryPromise({
          try: () => db.query<unknown[]>(text, [...parameters], { rowMode: "array" }),
          catch: Execution.queryError
        });
        for (const row of result.rows) {
          const refused = onRow(row, result.fields);
          if (refused !== undefined) return yield* Effect.fail(refused);
        }
        return { fields: result.fields, command: null, rowCount: result.affectedRows ?? null };
      }),
    destroy: Effect.void
  };
  const statements: string[] = [];
  const execution = Execution.Execution.of({
    query: (input) => Execution.runStatement(transport, input.text, input.parameters),
    // As the pool does once it holds a backend: the caller's recheck, then the write.
    write: (input, check) =>
      (input.recheck ?? Effect.void).pipe(
        Effect.mapError((error) => Execution.WriteFailed.of(error, false)),
        Effect.andThen(
          Effect.suspend(() => {
            statements.push(input.text);
            return Execution.runWrite(transport, input, check);
          })
        )
      )
  });
  const current = {
    ...connection,
    display: { ...connection.display, access: options.now ?? "sql" }
  };
  const store = yield* ConnectionStore.ConnectionStore.pipe(
    Effect.provide(
      ConnectionStoreDev.layer([
        {
          connection: current,
          snapshots: [
            {
              revision: 1,
              metadata: { integration: "postgres", snapshot: snapshotAt(options.snapshot ?? "sql") }
            }
          ]
        }
      ])
    )
  );
  const handlers = yield* Operations.makeHandlers.pipe(
    Effect.provideService(Execution.Execution, execution),
    Effect.provideService(ConnectionStore.ConnectionStore, store)
  );
  const call = (op: keyof typeof handlers, args: unknown) =>
    handlers[op]
      .run({ connection: "ops", ...(args as object) })
      .pipe(Effect.provideService(Binding.Binding, binding));
  const rows = (text: string) =>
    Effect.promise(() => db.query<Record<string, unknown>>(text)).pipe(
      Effect.map((result) => result.rows)
    );
  return { call, rows, statements };
}, Effect.provide(NodeFileSystem.layer));
const tickets = { relation: { schema: "public", name: "tickets" } };
/** What a refusal's details say, where it has them. */
const detailsOf = (error: Runtime.RuntimeError) => ("details" in error ? error.details : undefined);
const applied = (error: Runtime.RuntimeError) => detailsOf(error)?.applied;

it.layer(NodeCryptography.layer, { timeout: 30_000 })("Postgres writes", (it) => {
  it.effect("inserts, updates and deletes one row each, committed, naming the viewer", () =>
    Effect.gen(function* () {
      const { call, rows } = yield* setup({});
      const inserted = yield* decodeWritten(
        yield* call("postgres.insert", { ...tickets, row: { title: "Printer jammed" } })
      );
      assert.deepStrictEqual(inserted, {
        ok: true,
        affected: 1,
        rows: [{ id: "1", title: "Printer jammed", status: "open", note: null }]
      });
      const updated = yield* decodeWritten(
        yield* call("postgres.update", {
          ...tickets,
          key: { id: "1" },
          changes: { status: "closed", note: "Rebooted" }
        })
      );
      assert.deepStrictEqual(updated.rows, [
        { id: "1", title: "Printer jammed", status: "closed", note: "Rebooted" }
      ]);
      const missing = yield* decodeWritten(
        yield* call("postgres.update", { ...tickets, key: { id: "99" }, changes: { status: "x" } })
      );
      assert.deepStrictEqual(missing, { ok: true, affected: 0, rows: [] });
      const deleted = yield* decodeWritten(
        yield* call("postgres.delete", { ...tickets, key: { id: "1" } })
      );
      assert.strictEqual(deleted.affected, 1);
      assert.deepStrictEqual(yield* rows("SELECT * FROM tickets"), []);
      // Patchy set patchy.actor inside each typed write's transaction; the trigger read it.
      assert.deepStrictEqual(yield* rows("SELECT actor, ticket, action FROM audit"), [
        { actor: "ada@writes.example", ticket: "1", action: "INSERT" },
        { actor: "ada@writes.example", ticket: "1", action: "UPDATE" },
        { actor: "ada@writes.example", ticket: "1", action: "DELETE" }
      ]);
    })
  );

  it.effect("refuses what the snapshot doesn't allow before anything is sent", () =>
    Effect.gen(function* () {
      const { call, statements } = yield* setup({});
      for (const row of [{}, { id: "5", title: "x" }, { title: "x", unknown: 1 }, { title: 4 }]) {
        const refused = yield* call("postgres.insert", { ...tickets, row }).pipe(Effect.flip);
        assert.strictEqual(refused.code, "invalid_request");
        assert.strictEqual(applied(refused), false);
      }
      assert.deepStrictEqual(statements, []);
    })
  );

  it.effect("rolls back a typed write that changed more than one row", () =>
    Effect.gen(function* () {
      const { call, rows } = yield* setup({});
      const refused = yield* call("postgres.update", {
        relation: { schema: "public", name: "drifted" },
        key: { id: 1 },
        changes: { label: "c" }
      }).pipe(Effect.flip);
      assert.strictEqual(refused.code, "too_large");
      assert.strictEqual(applied(refused), false);
      assert.deepStrictEqual(yield* rows("SELECT label FROM drifted ORDER BY label"), [
        { label: "a" },
        { label: "b" }
      ]);
    })
  );

  it.effect("runs SQL at the sql access, refusing past 1,000 changed rows before COMMIT", () =>
    Effect.gen(function* () {
      const { call, rows } = yield* setup({});
      const returned = yield* decodeWritten(
        yield* call("postgres.execute", {
          sql: "UPDATE bulk SET n = n + 1 WHERE n <= $1 RETURNING n",
          params: [2],
          shape: { n: { kind: "integer" } }
        })
      );
      assert.deepStrictEqual(returned, { ok: true, affected: 2, rows: [{ n: 2 }, { n: 3 }] });
      const refused = yield* call("postgres.execute", {
        sql: "UPDATE bulk SET n = 0",
        params: []
      }).pipe(Effect.flip);
      assert.strictEqual(refused.code, "too_large");
      assert.strictEqual(applied(refused), false);
      assert.deepStrictEqual(yield* rows("SELECT count(*)::int AS zero FROM bulk WHERE n = 0"), [
        { zero: 0 }
      ]);
    })
  );

  it.effect("checks the connection's access now, whatever the snapshot allowed", () =>
    Effect.gen(function* () {
      // Published at sql, since lowered to read: nothing reaches the database.
      const lowered = yield* setup({ snapshot: "sql", now: "read" });
      const refused = yield* lowered
        .call("postgres.insert", { ...tickets, row: { title: "x" } })
        .pipe(Effect.flip);
      assert.strictEqual(refused.code, "access_denied");
      assert.deepInclude(detailsOf(refused), { reason: "read_only_connection", applied: false });
      assert.deepStrictEqual(lowered.statements, []);
      // Write allows typed writes, not SQL.
      const typed = yield* setup({ snapshot: "sql", now: "write" });
      const sql = yield* typed
        .call("postgres.execute", { sql: "DELETE FROM tickets", params: [] })
        .pipe(Effect.flip);
      assert.deepInclude(detailsOf(sql), { reason: "read_only_connection", applied: false });
      assert.strictEqual((yield* typed.rows("SELECT count(*)::int AS n FROM tickets"))[0]!.n, 0);
      // A snapshot at read never offered writes, whatever the connection allows now.
      const readOnly = yield* setup({ snapshot: "read", now: "sql" });
      const forced = yield* readOnly
        .call("postgres.delete", { ...tickets, key: { id: "1" } })
        .pipe(Effect.flip);
      assert.strictEqual(forced.code, "access_denied");
      assert.deepStrictEqual(readOnly.statements, []);
    })
  );
});
