import type { PostgresShapeColumn } from "@patchy/api";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ColumnType, Snapshot } from "@patchy/api/postgres-snapshot";

export const quoteIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;
export const quoteLiteral = (value: string): string =>
  `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

export interface TypeMapping {
  readonly typescript: string;
  readonly comparable: boolean;
  readonly project: (quotedColumn: string) => string;
  readonly is: (value: unknown) => boolean;
}

const isDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const parsed = DateTime.make(`${value}T00:00:00Z`);
  return Option.isSome(parsed) && DateTime.formatIsoDateUtc(parsed.value) === value;
};

/** Driver timestamps are kept as text; only the whole seconds pass through DateTime. */
export const normalizeTimestamp = (value: unknown, withTimezone: boolean): string | undefined => {
  if (typeof value !== "string") return undefined;
  const match =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(
      value
    );
  if (!match || !isDate(match[1]!) || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(match[2]!))
    return undefined;
  const fraction = (match[3] ?? "").padEnd(6, "0");
  const zone = match[4];
  if (!withTimezone) return zone === undefined ? `${match[1]}T${match[2]}.${fraction}` : undefined;
  if (zone === undefined) return undefined;
  const offset =
    zone === "Z"
      ? zone
      : zone.length === 3
        ? `${zone}:00`
        : zone.length === 5
          ? `${zone.slice(0, 3)}:${zone.slice(3)}`
          : zone;
  const parsed = DateTime.make(`${match[1]}T${match[2]}${offset}`);
  if (Option.isNone(parsed)) return undefined;
  const utc = DateTime.formatIso(parsed.value).slice(0, 19);
  return /^\d{4}-/.test(utc) ? `${utc}.${fraction}Z` : undefined;
};

const identity = (column: string) => column;
const textProjection = (column: string) => `${column}::text`;
const text: TypeMapping = {
  typescript: "string",
  comparable: true,
  project: textProjection,
  is: Schema.is(Schema.String)
};
const integer: TypeMapping = {
  typescript: "number",
  comparable: true,
  project: identity,
  is: Schema.is(Schema.Int)
};
const number: TypeMapping = {
  typescript: "number",
  comparable: true,
  project: identity,
  is: Schema.is(Schema.Number.check(Schema.isFinite()))
};
const numeric: TypeMapping = {
  ...text,
  is: Schema.is(Schema.String.check(Schema.isPattern(/^-?\d+(?:\.\d+)?$/)))
};
const int8: TypeMapping = {
  ...text,
  is: Schema.is(
    Schema.String.check(
      Schema.makeFilter((value) => {
        if (!/^-?\d+$/.test(value)) return false;
        const integer = BigInt(value);
        return integer >= -9223372036854775808n && integer <= 9223372036854775807n;
      })
    )
  )
};
const json: TypeMapping = {
  typescript: "unknown",
  comparable: false,
  project: (column) => `pg_catalog.to_jsonb(${column})`,
  is: Schema.is(Schema.Json)
};
/** int8/numeric elements cross as text, as on the query path, so JSON never rounds them. Nulls and dimensions survive. */
const exactArray: TypeMapping = {
  ...json,
  project: (column) => `pg_catalog.to_jsonb(${column}::pg_catalog.text[])`
};
const timestamp = (withTimezone: boolean): TypeMapping => ({
  ...text,
  project: (column) =>
    `CASE WHEN pg_catalog.isfinite(${column}) THEN pg_catalog.to_char(${withTimezone ? `${column} AT TIME ZONE 'UTC'` : column}, 'YYYY-MM-DD"T"HH24:MI:SS.US${withTimezone ? '"Z"' : ""}') ELSE ${column}::text END`,
  is: (value) => typeof value === "string" && normalizeTimestamp(value, withTimezone) === value
});

// This allowlist drives source support, fixture-native DDL, projection and validation.
const builtins: Readonly<Record<string, TypeMapping>> = {
  int2: {
    ...integer,
    is: Schema.is(Schema.Int.check(Schema.isBetween({ minimum: -32768, maximum: 32767 })))
  },
  int4: {
    ...integer,
    is: Schema.is(Schema.Int.check(Schema.isBetween({ minimum: -2147483648, maximum: 2147483647 })))
  },
  int8,
  numeric,
  float4: number,
  float8: number,
  text,
  varchar: text,
  bpchar: text,
  name: text,
  char: text,
  uuid: {
    ...text,
    is: Schema.is(
      Schema.String.check(
        Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      )
    )
  },
  bool: {
    typescript: "boolean",
    comparable: true,
    project: identity,
    is: Schema.is(Schema.Boolean)
  },
  timestamptz: timestamp(true),
  timestamp: timestamp(false),
  date: {
    ...text,
    project: (column) =>
      `CASE WHEN pg_catalog.isfinite(${column}) THEN pg_catalog.to_char(${column}, 'YYYY-MM-DD') ELSE ${column}::text END`,
    is: Schema.is(Schema.String.check(Schema.makeFilter(isDate)))
  },
  json,
  jsonb: json
};

export const typeMapping = (type: typeof ColumnType.Type): TypeMapping | undefined => {
  if (type.kind === "enum") return text;
  if (type.kind === "array") {
    // Snapshots without element metadata name the builtin array type, e.g. pg_catalog._int8.
    const element =
      type.element === undefined
        ? `${type.baseSchema}.${type.baseName.slice(1)}`
        : `${type.element.baseSchema}.${type.element.baseName}`;
    return element === "pg_catalog.int8" || element === "pg_catalog.numeric" ? exactArray : json;
  }
  if (type.baseName === "citext") return text;
  if (type.baseSchema === "pg_catalog" && Object.hasOwn(builtins, type.baseName))
    return builtins[type.baseName];
  return undefined;
};

// Modifier ranges in SQL order for the builtins whose modifiers fixture DDL reproduces.
const modifierRanges: Readonly<Record<string, ReadonlyArray<readonly [number, number]>>> = {
  numeric: [
    [1, 1000],
    [-1000, 1000]
  ],
  varchar: [[1, 10_485_760]],
  bpchar: [[1, 10_485_760]],
  timestamp: [[0, 6]],
  timestamptz: [[0, 6]]
};

/** The builtin a column's modifiers apply to: its base type, or an array's element. */
const modifiable = (type: typeof ColumnType.Type): string | undefined => {
  const base = type.kind === "array" ? type.element : type.kind === "base" ? type : undefined;
  return base?.baseSchema === "pg_catalog" && Object.hasOwn(modifierRanges, base.baseName)
    ? base.baseName
    : undefined;
};

/** Decodes a source pg_attribute.atttypmod, e.g. numeric(8,2) to [8, 2]. Domains carry -1. */
export const typeModifiers = (
  type: typeof ColumnType.Type,
  typmod: number
): ReadonlyArray<number> | undefined => {
  const name = modifiable(type);
  if (name === undefined || typmod < 0) return undefined;
  if (name === "numeric") {
    const packed = typmod - 4;
    // The scale is a signed 11-bit field since PostgreSQL 15; earlier scales are non-negative.
    return [(packed >> 16) & 0xffff, ((packed & 0x7ff) ^ 0x400) - 0x400];
  }
  return [name === "timestamp" || name === "timestamptz" ? typmod : typmod - 4];
};

/** "" without modifiers, "(8,2)" for valid ones, undefined when the type cannot take them. */
const modifierSuffix = (type: typeof ColumnType.Type): string | undefined => {
  if (type.modifiers === undefined) return "";
  const name = modifiable(type);
  const ranges = name === undefined ? undefined : modifierRanges[name];
  return ranges !== undefined &&
    type.modifiers.length <= ranges.length &&
    type.modifiers.every((value, index) => value >= ranges[index]![0] && value <= ranges[index]![1])
    ? `(${type.modifiers.join(",")})`
    : undefined;
};

/**
 * Never execute format_type output from a remote catalog as SQL; only validated modifiers are
 * rendered. Domains use their resolved base without the domain's own modifiers.
 */
export const nativeType = (
  type: typeof ColumnType.Type,
  snapshot: typeof Snapshot.Type
): string | undefined => {
  const modifiers = modifierSuffix(type);
  if (modifiers === undefined) return undefined;
  if (type.kind === "enum") {
    return snapshot.enums.some(
      (item) => item.schema === type.baseSchema && item.name === type.baseName
    )
      ? `${quoteIdentifier(type.baseSchema)}.${quoteIdentifier(type.baseName)}`
      : undefined;
  }
  if (type.kind === "array") {
    const element = type.element;
    if (element) {
      const base = nativeType(
        { ...element, schema: element.baseSchema, name: element.baseName, sql: "" },
        snapshot
      );
      return base === undefined ? undefined : `${base}${modifiers}[]`;
    }
    if (
      type.baseSchema === "pg_catalog" &&
      type.baseName.startsWith("_") &&
      Object.hasOwn(builtins, type.baseName.slice(1))
    ) {
      return `${quoteIdentifier("pg_catalog")}.${quoteIdentifier(type.baseName.slice(1))}[]`;
    }
    return undefined;
  }
  return typeMapping(type) === undefined
    ? undefined
    : `${quoteIdentifier(type.baseSchema)}.${quoteIdentifier(type.baseName)}${modifiers}`;
};

/** Catalog identity on the source, or the resolved type used by native fixture DDL. pg_typeof has no modifiers. */
export const acceptedSourceTypes = (
  type: typeof ColumnType.Type,
  snapshot: typeof Snapshot.Type
): ReadonlyArray<string> => {
  const source = `${quoteIdentifier(type.schema)}.${quoteIdentifier(type.name)}`;
  const fixture = nativeType({ ...type, modifiers: undefined }, snapshot);
  return fixture === undefined || fixture === source ? [source] : [source, fixture];
};

const nonTextQueryOids = new Set([16, 21, 23, 700, 701, 114, 3802, 1114, 1184]);

/** Check field metadata before rows: int8/numeric never become lossy JS numbers, even when empty. */
export const queryTypeCompatible = (
  kind: (typeof PostgresShapeColumn.Type)["kind"],
  oid: number
): boolean => {
  switch (kind) {
    case "integer":
      return oid === 21 || oid === 23;
    case "number":
      return oid === 21 || oid === 23 || oid === 700 || oid === 701;
    case "boolean":
      return oid === 16;
    case "timestamp":
      return oid === 1114 || oid === 1184;
    case "text":
      return !nonTextQueryOids.has(oid) && !(oid >= 1000 && oid <= 1028);
    case "json":
      return true;
  }
};

/** A name the client takes for itself: its query and execute members, and a schema's namespace. */
export const reservedRelation = (
  schema: string,
  name: string,
  schemas: ReadonlySet<string>
): boolean =>
  schema === "query" ||
  name === "query" ||
  schema === "execute" ||
  name === "execute" ||
  (schema === "public" && schemas.has(name));

/** All consumers see the same explicitly named exclusions, including old stored snapshots. */
export const surface = (snapshot: typeof Snapshot.Type): typeof Snapshot.Type => {
  const schemas = new Set(
    [
      ...snapshot.relations.map((item) => item.schema),
      ...snapshot.exclusions.map((item) => item.schema)
    ].filter((name) => name !== "public")
  );
  const exclusions = [...snapshot.exclusions];
  const relations: Array<(typeof Snapshot.Type.relations)[number]> = [];
  for (const relation of snapshot.relations) {
    const reserved = reservedRelation(relation.schema, relation.name, schemas);
    const columns = relation.columns.filter((column) => {
      if (typeMapping(column.type) !== undefined && nativeType(column.type, snapshot) !== undefined)
        return true;
      if (
        !exclusions.some(
          (item) =>
            item.schema === relation.schema &&
            item.relation === relation.name &&
            item.column === column.name
        )
      )
        exclusions.push({
          schema: relation.schema,
          relation: relation.name,
          column: column.name,
          reason: "unsupported_type"
        });
      return false;
    });
    const previous = exclusions.some(
      (item) =>
        item.schema === relation.schema &&
        item.relation === relation.name &&
        item.column === undefined
    );
    if (reserved || previous || columns.length === 0) {
      if (
        !exclusions.some(
          (item) =>
            item.schema === relation.schema &&
            item.relation === relation.name &&
            item.column === undefined
        )
      )
        exclusions.push({
          schema: relation.schema,
          relation: relation.name,
          reason: reserved ? "reserved_name" : "unsupported_type"
        });
      continue;
    }
    const primaryKey =
      relation.primaryKey !== null &&
      relation.primaryKey.columns.every((name) =>
        columns.some(
          (column) =>
            column.name === name && !column.nullable && typeMapping(column.type)?.comparable
        )
      )
        ? relation.primaryKey
        : null;
    const foreignKeys = relation.foreignKeys.filter((key) =>
      key.columns.every((name) => columns.some((column) => column.name === name))
    );
    relations.push({ ...relation, columns, primaryKey, foreignKeys });
  }
  return { ...snapshot, relations, exclusions };
};
