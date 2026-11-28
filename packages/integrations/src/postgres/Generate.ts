import type { PostgresDeclaration } from "@patchy/api";
import { nativeType, quoteIdentifier, surface, typeMapping } from "./Mapping.js";
import {
  accessOf,
  allows,
  hiddenFrom,
  rowSecurityApplies,
  type Snapshot
} from "@patchy/api/postgres-snapshot";
import { shapeTypes, wireShape } from "../shapeClient.js";

export interface Generated {
  readonly client: string;
  readonly context: string;
  readonly fixture: string;
}

const literal = (value: string): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
const markdown = (value: string): string =>
  `<code>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;").replaceAll("`", "&#96;").replaceAll("\r", "&#13;").replaceAll("\n", "&#10;").replaceAll("|", "&#124;")}</code>`;

const prelude = `// Generated from an immutable Postgres snapshot. Tier 2 handlers type ctx.connections with it; the host supplies the transport.
import { PatchyError, decodeError } from "patchy/client";
import type { Call, ErrorDetails, Errors, BoundaryError as ClientBoundaryError } from "patchy/client";
import type { Column } from "patchy/config";
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Parameter = null | boolean | number | string | readonly (null | boolean | number | string)[];
export type { ErrorCode, ErrorDetails, Errors, RelationIdentifier, ShapeMismatchDetails } from "patchy/client";
export type BoundaryError = ClientBoundaryError | Errors<"connection_not_declared">;
// These unions describe known Patchy refusals, not checked or exhaustive TypeScript throws.
export type GetError = BoundaryError | Errors<"relation_unknown" | "invalid_query" | "shape_mismatch">;
export type GetManyError = GetError;
export type ListError = GetError | Errors<"invalid_cursor" | "offset_exhausted">;
export type QueryError = BoundaryError | Errors<"invalid_query" | "shape_mismatch">;
export type Page<Row> = { readonly ok: true; readonly rows: readonly Row[]; readonly cursor: string | null };
export type Rows<Row> = { readonly ok: true; readonly rows: readonly Row[] };
export type Range<Row, Columns extends keyof Row> = { [K in Columns]: { readonly column: K; readonly gt?: NonNullable<Row[K]>; readonly gte?: NonNullable<Row[K]>; readonly lt?: NonNullable<Row[K]>; readonly lte?: NonNullable<Row[K]> } }[Columns];
export type ListOptions<Row, Columns extends keyof Row, Select extends readonly (keyof Row)[] | undefined = undefined> = {
  readonly eq?: Partial<Pick<Row, Columns>>;
  readonly range?: Range<Row, Columns>;
  readonly orderBy?: { readonly column: Columns; readonly direction: "asc" | "desc" };
  readonly select?: Select;
  readonly limit?: number;
  readonly cursor?: string;
};
export type Selected<Row, Select> = Select extends readonly (keyof Row)[] ? Pick<Row, Select[number]> : Row;
export interface Relation<Row, Columns extends keyof Row> {
  list<const Select extends readonly (keyof Row)[] | undefined = undefined>(options?: ListOptions<Row, Columns, Select>): Promise<Page<Selected<Row, Select>>>;
}
export interface KeyedRelation<Row, Columns extends keyof Row, Key> extends Relation<Row, Columns> {
  get(key: Key): Promise<Row | null>;
  getMany(keys: readonly Key[]): Promise<readonly (Row | null)[]>;
}
// A failed write's details.applied: false changed nothing; "unknown" may have; absent, Patchy refused it first.
export type InsertError = BoundaryError | Errors<"access_denied" | "relation_unknown" | "invalid_query" | "shape_mismatch" | "too_large" | "timeout" | "source_unavailable", "postgres.insert">;
export type UpdateError = BoundaryError | Errors<"access_denied" | "relation_unknown" | "invalid_query" | "shape_mismatch" | "too_large" | "timeout" | "source_unavailable", "postgres.update">;
export type DeleteError = BoundaryError | Errors<"access_denied" | "relation_unknown" | "invalid_query" | "too_large" | "timeout" | "source_unavailable", "postgres.delete">;
export type ExecuteError = BoundaryError | Errors<"access_denied" | "invalid_query" | "shape_mismatch" | "too_large" | "timeout" | "source_unavailable", "postgres.execute">;
/** One row by primary key, in its own transaction; it returns the row as stored, through the same columns as reads. */
export interface Inserts<Row, Insert> { insert(row: Insert): Promise<Row>; }
/** The row as changed, or null when no row matched: missing, or hidden from this role by row security. */
export interface Updates<Row, Key, Update> { update(key: Key, changes: Update): Promise<Row | null>; }
/** Whether a row went. */
export interface Deletes<Key> { delete(key: Key): Promise<boolean>; }
export type Written<Row = never> = { readonly ok: true; readonly affected: number; readonly rows: readonly Row[] };
${shapeTypes}export type Query = <const S extends Shape>(sql: string, params: readonly Parameter[], shape: S) => Promise<Rows<ShapeRow<S>>>;
/** One statement that changes data, refused before COMMIT past 1,000 changed rows; a shape reads its RETURNING rows. */
export interface Execute {
  (sql: string, params: readonly Parameter[]): Promise<Written>;
  <const S extends Shape>(sql: string, params: readonly Parameter[], shape: S): Promise<Written<ShapeRow<S>>>;
}
${wireShape}async function invoke(call: Call, op: Parameters<Call>[0], args: unknown): Promise<{ readonly ok: true; readonly rows: readonly unknown[]; readonly cursor?: string | null; readonly affected?: number }> {
  let value: unknown;
  try { value = await call(op, args); } catch (error) { throw decodeError(error, op) ?? error; }
  const error = decodeError(value, op);
  if (error) throw error;
  if (value === null || typeof value !== "object" || !("ok" in value) || value.ok !== true || !("rows" in value) || !Array.isArray(value.rows)) throw new PatchyError("invalid_request", "The Postgres transport returned an invalid response.", {});
  return value as { readonly ok: true; readonly rows: readonly unknown[]; readonly cursor?: string | null; readonly affected?: number };
}
async function written(call: Call, op: Parameters<Call>[0], args: unknown): Promise<{ readonly ok: true; readonly rows: readonly unknown[]; readonly affected: number }> {
  const value = await invoke(call, op, args);
  if (typeof value.affected !== "number") throw new PatchyError("invalid_request", "The Postgres transport returned an invalid response.", {});
  return { ok: true, rows: value.rows, affected: value.affected };
}
type Writes = { readonly insert?: true; readonly update?: true; readonly delete?: true };
function relation<Row, Columns extends keyof Row, Key, W = unknown>(connection: string, call: Call, schema: string, name: string, keyed: true, writes?: Writes): KeyedRelation<Row, Columns, Key> & W;
function relation<Row, Columns extends keyof Row>(connection: string, call: Call, schema: string, name: string, keyed: false): Relation<Row, Columns>;
function relation(connection: string, call: Call, schema: string, name: string, keyed: boolean, writes: Writes = {}): unknown {
  const identity = { connection, relation: { schema, name } };
  const list = (options: object = {}) => invoke(call, "postgres.list", { ...options, ...identity });
  if (!keyed) return { list };
  return {
    list, get: async (key: unknown) => (await invoke(call, "postgres.get", { ...identity, key })).rows[0] ?? null, getMany: async (keys: readonly unknown[]) => (await invoke(call, "postgres.getMany", { ...identity, keys })).rows,
    ...(writes.insert ? { insert: async (row: unknown) => (await written(call, "postgres.insert", { ...identity, row })).rows[0] } : {}),
    ...(writes.update ? { update: async (key: unknown, changes: unknown) => (await written(call, "postgres.update", { ...identity, key, changes })).rows[0] ?? null } : {}),
    ...(writes.delete ? { delete: async (key: unknown) => (await written(call, "postgres.delete", { ...identity, key })).affected === 1 } : {})
  };
}
`;

type SnapshotRelation = (typeof Snapshot.Type)["relations"][number];
/** The typed writes a relation offers: keyed, at write access, with the privilege discovery saw. */
const writesOf = (snapshot: typeof Snapshot.Type, relation: SnapshotRelation) => {
  const privileges = relation.primaryKey === null ? undefined : relation.privileges;
  if (privileges === undefined || !allows(accessOf(snapshot), "write")) return {};
  return {
    ...(privileges.insert ? { insert: true as const } : {}),
    ...(privileges.update && relation.columns.some((column) => column.updatable === true)
      ? { update: true as const }
      : {}),
    ...(privileges.delete ? { delete: true as const } : {})
  };
};
/** What a column is in a write, for the context's listing. */
const writeNotes = (column: SnapshotRelation["columns"][number]) =>
  [
    column.identity === undefined ? null : `identity (${column.identity.replace("_", " ")})`,
    column.generated === true ? "generated" : null,
    column.hasDefault === true ? "has a default" : null,
    column.insertable === false && column.updatable === false && column.generated !== true
      ? "not writable"
      : null
  ].filter((note) => note !== null);
/** What the context says calls may do, at the snapshot's access. */
const callsText = (snapshot: typeof Snapshot.Type) => {
  const access = accessOf(snapshot);
  const reads =
    "Reads are read-only, at most 1,000 rows and 8 MB, with 10-second statement and 15-second service deadlines.";
  if (access === "read") return `${reads} This connection only reads: there are no writes.`;
  const typed =
    "Keyed relations the role may change expose insert, update and delete: one row by primary key, in its own transaction, committed only if it changed at most one row. insert(row) returns the stored row; update(key, changes) returns the row, or null when no row matched (missing, or hidden by row security); delete(key) returns whether a row went. The insert type requires columns the database won't fill and leaves out generated and always-identity columns. Each typed write sets patchy.actor to the viewer's email for the company's audit triggers. Writes wait at most 2 seconds for locks.";
  const raw =
    access === "sql"
      ? " execute(sql, params, shape?) runs one statement that changes data, in its own transaction, refused before COMMIT past 1,000 changed rows; with a shape it returns its RETURNING rows as query does. It sets no patchy.actor."
      : "";
  return `${reads} ${typed}${raw} A failed write's error says in details.applied whether it changed anything: false means nothing changed; "unknown" means it may have, so read before trying again; absent, Patchy refused it before it reached the database. Patchy never retries a write. A read-only action can't write. In patchy dev, writes commit to the local fixture database and never reach the connection.`;
};
/** Relations row security filters for this role, for the context. */
const securityText = (snapshot: typeof Snapshot.Type) => {
  if (snapshot.bypassRowSecurity === true)
    return "Row security: ignored by this role, which bypasses it.\n\n";
  const lines = snapshot.relations.flatMap((relation) =>
    !rowSecurityApplies(snapshot, relation)
      ? []
      : [
          `- ${markdown(`${relation.schema}.${relation.name}`)}: ${hiddenFrom(snapshot, relation, "select") ? "every row hidden from this role: reads find none and updates match none" : `rows filtered by policies for ${relation.rowSecurity!.policies.join(", ")}`}`
        ]
  );
  return lines.length === 0
    ? ""
    : `Row security filters these relations for this role. The local fixture shows every row:\n\n${lines.join("\n")}\n\n`;
};

export const generate = (
  declaration: typeof PostgresDeclaration.Type & { readonly description?: string },
  input: typeof Snapshot.Type
): Generated => {
  const snapshot = surface(input);
  const rowTypes: string[] = [];
  const top: string[] = [];
  const schemas = new Map<string, string[]>();
  const topTypes: string[] = [];
  const schemaTypes = new Map<string, string[]>();
  const listing: string[] = [];
  const fixture = [
    "-- Agent-authored fixture. Write INSERT statements using the quoted names below.",
    "-- Views are synthetic tables in local development; populate their output columns.",
    "-- Domains use their resolved source base types. No production rows are fetched."
  ];
  for (const [index, relation] of snapshot.relations.entries()) {
    const row = `Row${index}`;
    rowTypes.push(
      `export interface ${row} {\n${relation.columns
        .map((column) => {
          const type = typeMapping(column.type)!.typescript;
          return `  readonly [${literal(column.name)}]: ${type}${column.nullable ? " | null" : ""};`;
        })
        .join("\n")}\n}`
    );
    const comparable =
      relation.columns
        .filter((column) => typeMapping(column.type)!.comparable)
        .map((column) => literal(column.name))
        .join(" | ") || "never";
    const keyed = relation.primaryKey !== null;
    const key = keyed
      ? `Pick<${row}, ${relation.primaryKey!.columns.map(literal).join(" | ")}>`
      : undefined;
    const writes = writesOf(snapshot, relation);
    const value = (column: SnapshotRelation["columns"][number]) =>
      `${typeMapping(column.type)!.typescript}${column.nullable ? " | null" : ""}`;
    if (writes.insert)
      rowTypes.push(
        `export interface Insert${index} {\n${relation.columns
          .filter((column) => column.insertable === true)
          .map((column) => {
            // The database fills a default, an identity or a null itself.
            const optional =
              column.nullable || column.hasDefault === true || column.identity !== undefined;
            return `  readonly [${literal(column.name)}]${optional ? "?" : ""}: ${value(column)};`;
          })
          .join("\n")}\n}`
      );
    if (writes.update)
      rowTypes.push(
        `export interface Update${index} {\n${relation.columns
          .filter((column) => column.updatable === true)
          .map((column) => `  readonly [${literal(column.name)}]?: ${value(column)};`)
          .join("\n")}\n}`
      );
    const offered = [
      writes.insert ? `Inserts<${row}, Insert${index}>` : null,
      writes.update ? `Updates<${row}, ${key}, Update${index}>` : null,
      writes.delete ? `Deletes<${key}>` : null
    ].filter((part) => part !== null);
    const writesType = offered.length === 0 ? "" : ` & ${offered.join(" & ")}`;
    const writesArgument =
      offered.length === 0
        ? ""
        : `, { ${Object.keys(writes)
            .map((name) => `${name}: true`)
            .join(", ")} }`;
    const member = `[${literal(relation.name)}]: relation<${row}, ${comparable}${key ? `, ${key}` : ""}${offered.length === 0 ? "" : `, ${offered.join(" & ")}`}>(connection, call, ${literal(relation.schema)}, ${literal(relation.name)}, ${keyed}${writesArgument})`;
    const memberType = `readonly [${literal(relation.name)}]: ${key ? `KeyedRelation<${row}, ${comparable}, ${key}>${writesType}` : `Relation<${row}, ${comparable}>`};`;
    if (relation.schema === "public") topTypes.push(memberType);
    else {
      const members = schemaTypes.get(relation.schema) ?? [];
      members.push(memberType);
      schemaTypes.set(relation.schema, members);
    }
    if (relation.schema === "public") top.push(member);
    else {
      const members = schemas.get(relation.schema) ?? [];
      members.push(member);
      schemas.set(relation.schema, members);
    }
    const exposed = ["get", "getMany", "list", ...Object.keys(writes)];
    listing.push(
      `### ${markdown(`${relation.schema}.${relation.name}`)}\n\n${relation.kind === "view" ? "View (nullable columns; synthetic fixture table)." : "Table."} ${keyed ? `Key: ${relation.primaryKey!.columns.map(markdown).join(", ")}. Exposes ${exposed.slice(0, -1).join(", ")} and ${exposed.at(-1)}.` : "No usable primary key: exposes list only; bounded offset pagination."}\n\n${relation.columns
        .map(
          (column) =>
            `- ${markdown(column.name)}: ${markdown(nativeType(column.type, snapshot)!)}${column.nullable ? ", nullable" : ""}${
              Object.keys(writes).length === 0
                ? ""
                : writeNotes(column)
                    .map((note) => `, ${note}`)
                    .join("")
            }`
        )
        .join("\n")}\n`
    );
    fixture.push(
      `-- ${JSON.stringify(`${quoteIdentifier(relation.schema)}.${quoteIdentifier(relation.name)}`)} (${relation.kind === "view" ? "synthetic view" : "table"})`
    );
    for (const column of relation.columns)
      fixture.push(
        `--   ${JSON.stringify(quoteIdentifier(column.name))}: ${JSON.stringify(nativeType(column.type, snapshot))}${column.nullable ? " nullable" : " required"}`
      );
  }
  for (const [schema, members] of schemas)
    top.push(`[${literal(schema)}]: { ${members.join(",\n")} }`);
  for (const [schema, members] of schemaTypes)
    topTypes.push(`readonly [${literal(schema)}]: { ${members.join("\n")} };`);
  // SQL that changes data exists only at `sql` access.
  const sql = accessOf(snapshot) === "sql";
  const execute = sql
    ? `  function execute(sql: string, params: readonly Parameter[]): Promise<Written>;\n  function execute<const S extends Shape>(sql: string, params: readonly Parameter[], shape: S): Promise<Written<ShapeRow<S>>>;\n  async function execute(sql: string, params: readonly Parameter[], shape?: Shape): Promise<Written<unknown>> {\n    return await written(call, "postgres.execute", { connection, sql, params, ...(shape === undefined ? {} : { shape: wireShape(shape) }) });\n  }\n`
    : "";
  const client = `${prelude}\n${rowTypes.join("\n")}\nexport interface Client {\n  readonly query: Query;\n${sql ? "  readonly execute: Execute;\n" : ""}${topTypes.join("\n")}\n}\nexport function createClient(connection: string, call: Call): Client {\n  const query: Query = async <const S extends Shape>(sql: string, params: readonly Parameter[], shape: S) => await invoke(call, "postgres.query", { connection, sql, params, shape: wireShape(shape) }) as Rows<ShapeRow<S>>;\n${execute}  return { query,${sql ? " execute," : ""}\n${top.map((member) => `    ${member}`).join(",\n")}\n  };\n}\n`;
  const exclusions =
    snapshot.exclusions
      .map(
        (item) =>
          `- ${markdown(`${item.schema}.${item.relation}${item.column ? `.${item.column}` : ""}`)}: ${item.reason}`
      )
      .join("\n") || "None.";
  for (const item of snapshot.exclusions)
    fixture.push(
      `-- Excluded ${JSON.stringify(`${item.schema}.${item.relation}${item.column ? `.${item.column}` : ""}`)}: ${item.reason}`
    );
  const context = `# Postgres connection\n\nHandle: ${markdown(declaration.handle)}\n\nDescription: ${markdown(declaration.description ?? "")}\n\nSnapshot revision: ${declaration.revision}\n\nUse the declared alias when constructing the client. Public relations are top-level; other schemas are namespaces. Names are preserved exactly; use brackets when not dottable. The query and execute members are reserved.\n\nint8 and numeric are strings. Finite floating-point values are numbers. Dates are YYYY-MM-DD; timestamps without zone are YYYY-MM-DDTHH:MM:SS.ffffff; timestamps with zone are UTC with six fractional digits and Z. JSON and arrays are unknown.\n\nAccess: ${accessOf(snapshot)}. list accepts typed eq, range, orderBy, select, limit and cursor. Keyed cursors bind filters, order and this snapshot revision. Unkeyed pagination stops at 10,000 rows. ${callsText(snapshot)}\n\n${securityText(snapshot)}query(sql, params, shape) uses strict text/integer/number/boolean/timestamp/json descriptors with optional: true for nullability. Missing or duplicate columns and nonoptional null fail with shape_mismatch; extra columns are dropped. Defaults and references are not query shape kinds. Catch unknown errors and narrow with isPatchyError; method error unions document known refusals, not exhaustive throws.\n\n## Relations\n\n${listing.join("\n")}\n## Exclusions\n\n${exclusions}\n\n## Fixture\n\nWrite ${markdown(`fixtures/postgres-${declaration.handle}.sql`)}. Views are synthetic tables. The fixture never contacts the source; unsupported PGlite SQL fails locally with the reason. Locally a column the source fills itself gets a plain default of its type, and identities count from past the fixture's highest id.\n`;
  return { client, context, fixture: `${fixture.join("\n")}\n` };
};
