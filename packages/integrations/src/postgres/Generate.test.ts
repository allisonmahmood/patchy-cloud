import { assert, it } from "@effect/vitest";
import { transformSync } from "esbuild";
import * as Schema from "effect/Schema";
import { generate } from "./Generate.js";
import type { Snapshot } from "@patchy/api/postgres-snapshot";
import * as PatchyClient from "../../../patchy/src/client.js";
import { t } from "../../../patchy/src/config.js";
import { expect } from "vitest";
import { typecheck } from "../../../../test/typescript.js";

const text = {
  schema: "pg_catalog",
  name: "text",
  sql: "text",
  baseSchema: "pg_catalog",
  baseName: "text",
  kind: "base" as const
};
const id = { ...text, name: "int8", baseName: "int8", sql: "int8" };
const snapshot: typeof Snapshot.Type = {
  version: 1,
  enums: [{ schema: "public", name: "status", labels: ["open"] }],
  exclusions: [],
  relations: [
    {
      schema: "public",
      name: "accounts",
      kind: "table",
      columns: [
        { name: "id", type: id, nullable: false },
        { name: "name", type: text, nullable: false },
        {
          name: "status",
          type: {
            schema: "public",
            name: "status",
            sql: "status",
            baseSchema: "public",
            baseName: "status",
            kind: "enum"
          },
          nullable: false
        }
      ],
      primaryKey: { name: "pk", columns: ["id"] },
      foreignKeys: []
    },
    {
      schema: "sales",
      name: "daily totals",
      kind: "view",
      columns: [{ name: "name", type: text, nullable: true }],
      primaryKey: null,
      foreignKeys: []
    }
  ]
};
const declaration = {
  kind: "postgres" as const,
  handle: "warehouse",
  id: "connection",
  revision: 3
};

it("compiles projected keys, keyless views, query shapes and discriminated known errors", () => {
  const generated = generate(declaration, snapshot);
  const files: Readonly<Record<string, string>> = {
    "generated.ts": generated.client,
    "consumer.ts": `import { createClient, type ListError } from "./generated.js";
import { isPatchyError } from "patchy/client";
import { t } from "patchy/config";
const db = createClient("sales", async () => ({ ok: true, rows: [], cursor: null }));
async function use(nullableFlag: boolean) {
  const page = await db.accounts.list({ eq: { id: "9" }, range: { column: "id", gt: "1" }, orderBy: { column: "name", direction: "asc" }, select: ["name"] });
  const name: string = page.rows[0]!.name;
  // @ts-expect-error projection omitted id
  page.rows[0]!.id;
  // @ts-expect-error selected column does not exist
  db.accounts.list({ select: ["missing"] });
  // @ts-expect-error native bigint takes a string
  db.accounts.list({ eq: { id: 9 } });
  // @ts-expect-error wrong range value for column
  db.accounts.list({ range: { column: "id", gt: 4 } });
  const row = await db.accounts.get({ id: "9" });
  const key: string | undefined = row?.id;
  const addedLabel: NonNullable<typeof row>["status"] = "added_after_discovery";
  // @ts-expect-error a keyless view does not expose get
  db.sales["daily totals"].get({ name: "x" });
  const view = await db.sales["daily totals"].list();
  const nullable: string | null = view.rows[0]!.name;
  const query = await db.query("SELECT 1 AS n", [], { n: { kind: "integer" }, at: { kind: "timestamp", optional: true } });
  const number: number = query.rows[0]!.n;
  const at: string | null = query.rows[0]!.at;
  const dynamic = await db.query("SELECT NULL::integer AS n", [], { n: { kind: "integer", optional: nullableFlag } });
  const dynamicValue: number | null = dynamic.rows[0]!.n;
  // @ts-expect-error a runtime optional flag may permit null
  const requiredValue: number = dynamic.rows[0]!.n;
  // @ts-expect-error references are not an escape-hatch kind
  db.query("SELECT 1", [], { n: { kind: "ref" } });
  // @ts-expect-error defaults are not accepted by query shape
  db.query("SELECT 1", [], { n: { kind: "integer", default: 1 } });
  const built = await db.query("SELECT 1 AS n", [], { n: t.integer(), title: t.text().optional() });
  const builtNumber: number = built.rows[0]!.n;
  const builtTitle: string | null = built.rows[0]!.title;
  // @ts-expect-error defaulted builders are not query shapes
  db.query("SELECT 1", [], { n: t.integer().default(1) });
  // @ts-expect-error ref builders are not query shapes
  db.query("SELECT 1", [], { n: t.ref("notes") });
  try { await db.accounts.list(); } catch (error: unknown) {
    if (isPatchyError(error, "invalid_query")) {
      const sqlstate: string = error.details.sqlstate;
      const position: string | undefined = error.details.position;
    }
    if (isPatchyError(error, "shape_mismatch")) {
      if (error.details.reason === "source_schema_changed") {
        const schema: string = error.details.relation.schema;
        const relation: string = error.details.relation.name;
        // @ts-expect-error a relation schema failure does not identify one column
        error.details.column;
      } else {
        const column: string = error.details.column;
        const reason: "missing" | "duplicate" | "type" | "null" | "value" | "row_width" = error.details.reason;
        // @ts-expect-error an ordinary shape failure carries column rather than relation
        error.details.relation;
      }
    }
    if (isPatchyError(error, "relation_unknown")) {
      const schema: string = error.details.relation.schema;
      const relation: string = error.details.relation.name;
    }
    if (isPatchyError(error, "offset_exhausted")) {
      const maximum: 10000 = error.details.maxOffset;
    }
    if (isPatchyError(error, "too_large")) {
      const maximum: 1000 | undefined = error.details.maxRows;
    }
  }
}
function inspect(error: ListError) {
  if (error.code === "invalid_query") { const sqlstate: string = error.details.sqlstate; }
  if (error.code === "shape_mismatch") {
    if (error.details.reason === "source_schema_changed") {
      const relation: string = error.details.relation.name;
    } else {
      const column: string = error.details.column;
    }
  }
}
`
  };
  assert.deepStrictEqual(typecheck(files), []);
});

it("preserves arbitrary names without prototype mutation and narrows transport refusals", async () => {
  const malicious = "__proto__";
  const generated = generate(
    { ...declaration, description: '<script>alert("x")</script>\n# forged' },
    {
      ...snapshot,
      relations: [
        { ...snapshot.relations[0]!, name: malicious },
        { ...snapshot.relations[0]!, name: 'x"\n</script>/*' }
      ]
    }
  );
  const javascript = transformSync(generated.client, {
    loader: "ts",
    format: "cjs",
    target: "es2022"
  }).code;
  const exports = new Function("module", "require", `${javascript}\nreturn module.exports;`)(
    { exports: {} },
    (name: string) => {
      assert.strictEqual(name, "patchy/client");
      return PatchyClient;
    }
  ) as {
    createClient: (
      connection: string,
      call: (op: string, args: unknown) => Promise<unknown>
    ) => Record<
      string,
      {
        get: (key: unknown) => Promise<unknown>;
        list: () => Promise<unknown>;
      }
    > & { query(sql: string, params: readonly unknown[], shape: unknown): Promise<unknown> };
  };
  const seen: unknown[] = [];
  const client = exports.createClient("alias", async (op: string, args: unknown) => {
    seen.push([op, args]);
    return { ok: true, rows: [{ id: "7", name: "Kept" }], cursor: null };
  });
  assert.isTrue(Object.hasOwn(client, malicious));
  assert.strictEqual(Object.getPrototypeOf(client), Object.prototype);
  assert.deepStrictEqual(await client[malicious]!.get({ id: "7" }), { id: "7", name: "Kept" });
  assert.deepStrictEqual(seen, [
    [
      "postgres.get",
      { connection: "alias", relation: { schema: "public", name: malicious }, key: { id: "7" } }
    ]
  ]);
  await client.query("SELECT 1 AS n", [], { n: t.integer(), title: t.text().optional() });
  assert.deepStrictEqual(seen[1], [
    "postgres.query",
    {
      connection: "alias",
      sql: "SELECT 1 AS n",
      params: [],
      shape: { n: { kind: "integer", optional: false }, title: { kind: "text", optional: true } }
    }
  ]);
  await expect(client.query("SELECT 1", [], { n: t.integer().default(1) })).rejects.toMatchObject({
    code: "invalid_request"
  });
  await expect(client.query("SELECT 1", [], { n: t.ref("notes") })).rejects.toMatchObject({
    code: "invalid_request"
  });
  await expect(
    client.query("SELECT 1", [], { n: { kind: "integer", default: 1 } })
  ).rejects.toMatchObject({ code: "invalid_request" });
  await expect(
    client.query("SELECT 1", [], { n: { kind: "integer", extra: true } })
  ).rejects.toMatchObject({ code: "invalid_request" });
  const failing = exports.createClient("alias", async () => ({
    ok: false,
    source: "patchy",
    code: "invalid_query",
    error: "column missing",
    details: { sqlstate: "42703", message: "column missing", position: "8" }
  }));
  try {
    await failing[malicious]!.list();
    assert.fail("expected refusal");
  } catch (error) {
    assert.isTrue(PatchyClient.isPatchyError(error, "invalid_query"));
    assert.instanceOf(error, PatchyClient.PatchyError);
    assert.propertyVal(error, "source", "patchy");
    const parsed = Schema.decodeUnknownSync(
      Schema.Struct({ details: Schema.Struct({ sqlstate: Schema.String }) })
    )(error);
    assert.strictEqual(parsed.details.sqlstate, "42703");
  }
  assert.notInclude(generated.context, "<script>");
  assert.notInclude(generated.context, "\n# forged");
  assert.isTrue(
    generated.fixture.split("\n").every((line) => line === "" || line.startsWith("--"))
  );
});

const int = (baseName: "int4" | "int8") => ({ ...text, name: baseName, baseName, sql: baseName });
/** A table each kind of column fills differently, and one the role may only append to. */
const writable = (access: "read" | "write" | "sql"): typeof Snapshot.Type => ({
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
          type: int("int8"),
          nullable: false,
          insertable: false,
          updatable: false,
          identity: "always"
        },
        {
          name: "seq",
          type: int("int4"),
          nullable: false,
          insertable: true,
          updatable: false,
          identity: "by_default"
        },
        { name: "title", type: text, nullable: false, insertable: true, updatable: true },
        {
          name: "status",
          type: text,
          nullable: false,
          insertable: true,
          updatable: true,
          hasDefault: true
        },
        {
          name: "shout",
          type: text,
          nullable: true,
          insertable: false,
          updatable: false,
          generated: true
        },
        { name: "note", type: text, nullable: true, insertable: true, updatable: true }
      ],
      primaryKey: { name: "tickets_pkey", columns: ["id"] },
      foreignKeys: [],
      privileges: { insert: true, update: true, delete: true }
    },
    {
      schema: "public",
      name: "logs",
      kind: "table",
      columns: [
        {
          name: "id",
          type: int("int8"),
          nullable: false,
          insertable: true,
          updatable: false,
          hasDefault: true
        },
        { name: "line", type: text, nullable: false, insertable: true, updatable: false }
      ],
      primaryKey: { name: "logs_pkey", columns: ["id"] },
      foreignKeys: [],
      privileges: { insert: true, update: false, delete: false }
    }
  ]
});

it("types writes by what each column is and what the role and access allow", () => {
  const files: Readonly<Record<string, string>> = {
    "sql.ts": generate(declaration, writable("sql")).client,
    "write.ts": generate(declaration, writable("write")).client,
    "read.ts": generate(declaration, writable("read")).client,
    "consumer.ts": `import { createClient } from "./sql.js";
import { createClient as writeClient } from "./write.js";
import { createClient as readClient } from "./read.js";
import { isPatchyError } from "patchy/client";
const call = async () => ({ ok: true, affected: 1, rows: [] });
const db = createClient("ops", call);
async function use() {
  const row = await db.tickets.insert({ title: "Printer jammed" });
  const id: string = row.id;
  const shout: string | null = row.shout;
  await db.tickets.insert({ title: "Printer jammed", status: "closed", note: null, seq: 4 });
  // @ts-expect-error the database won't fill title
  db.tickets.insert({ status: "open" });
  // @ts-expect-error an always-identity column takes no value
  db.tickets.insert({ title: "x", id: "1" });
  // @ts-expect-error a generated column takes no value
  db.tickets.insert({ title: "x", shout: "X" });
  const changed = await db.tickets.update({ id: "1" }, { status: "closed", note: null });
  const status: string | undefined = changed?.status;
  // @ts-expect-error an identity isn't updated
  db.tickets.update({ id: "1" }, { seq: 2 });
  const gone: boolean = await db.tickets.delete({ id: "1" });
  await db.logs.insert({ line: "Started" });
  // @ts-expect-error the role can't update logs
  db.logs.update({ id: "1" }, { line: "x" });
  // @ts-expect-error the role can't delete logs
  db.logs.delete({ id: "1" });
  const result = await db.execute("UPDATE tickets SET status = $1 RETURNING id", ["open"], { id: { kind: "text" } });
  const affected: number = result.affected;
  const first: string = result.rows[0]!.id;
  const bare = await db.execute("DELETE FROM tickets WHERE status = $1", ["closed"]);
  // @ts-expect-error without a shape nothing comes back
  bare.rows[0]!.id;
  // @ts-expect-error SQL that changes data needs the sql access
  writeClient("ops", call).execute("DELETE FROM tickets", []);
  await writeClient("ops", call).tickets.insert({ title: "x" });
  // @ts-expect-error a read-only connection writes nothing
  readClient("ops", call).tickets.insert({ title: "x" });
  try { await db.tickets.insert({ title: "x" }); } catch (error: unknown) {
    if (isPatchyError(error, "invalid_query", "postgres.insert")) {
      const applied: false | "unknown" | undefined = error.details.applied;
      const sqlstate: string = error.details.sqlstate;
    }
  }
}
`
  };
  assert.deepStrictEqual(typecheck(files), []);
  const context = generate(declaration, writable("write")).context;
  assert.include(context, "Exposes get, getMany, list, insert, update and delete.");
  assert.include(context, "identity (by default)");
  assert.notInclude(context, "execute(sql");
  assert.include(generate(declaration, writable("sql")).context, "execute(sql");
});
