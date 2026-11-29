import * as Schema from "effect/Schema";
import { DefinitionName, PostgresJson, PostgresText } from "./schemas.js";

const Name = PostgresText.check(Schema.isMaxLength(63));
const Scalar = Schema.Union([
  Schema.String,
  Schema.Number.check(Schema.isFinite()),
  Schema.Boolean,
  Schema.Null
]);
export const PostgresParameter = Schema.Union([Scalar, Schema.Array(Scalar)]);
export const PostgresRelation = Schema.Struct({ schema: Name, name: Name });
export const PostgresKey = Schema.Record(Name, Scalar);
export const PostgresShapeColumn = Schema.Struct({
  kind: Schema.Literals(["text", "integer", "number", "boolean", "timestamp", "json"]),
  optional: Schema.optionalKey(Schema.Boolean)
});
export const PostgresShape = Schema.Record(Name, PostgresShapeColumn).check(
  Schema.makeFilter((shape) => Object.keys(shape).length > 0)
);
export const PostgresList = Schema.Struct({
  connection: DefinitionName,
  relation: PostgresRelation,
  eq: Schema.optionalKey(PostgresKey),
  range: Schema.optionalKey(
    Schema.Struct({
      column: Name,
      gt: Schema.optionalKey(Scalar),
      gte: Schema.optionalKey(Scalar),
      lt: Schema.optionalKey(Scalar),
      lte: Schema.optionalKey(Scalar)
    })
  ),
  orderBy: Schema.optionalKey(
    Schema.Struct({ column: Name, direction: Schema.Literals(["asc", "desc"]) })
  ),
  select: Schema.optionalKey(Schema.Array(Name).check(Schema.isMinLength(1))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
});
export const PostgresGet = Schema.Struct({
  connection: DefinitionName,
  relation: PostgresRelation,
  key: PostgresKey
});
export const PostgresGetMany = Schema.Struct({
  connection: DefinitionName,
  relation: PostgresRelation,
  keys: Schema.Array(PostgresKey)
});
export const PostgresQuery = Schema.Struct({
  connection: DefinitionName,
  sql: PostgresText,
  params: Schema.Array(PostgresParameter),
  shape: PostgresShape
});
/** A row's values for an insert or update, by column; the host checks each against the snapshot. */
export const PostgresValues = Schema.Record(Name, PostgresJson);
/** Typed writes, one row by its relation's primary key: only at `write` access or more. */
export const PostgresInsert = Schema.Struct({
  connection: DefinitionName,
  relation: PostgresRelation,
  row: PostgresValues
});
export const PostgresUpdate = Schema.Struct({
  connection: DefinitionName,
  relation: PostgresRelation,
  key: PostgresKey,
  changes: PostgresValues
});
export const PostgresDelete = Schema.Struct({
  connection: DefinitionName,
  relation: PostgresRelation,
  key: PostgresKey
});
/** A patch's own SQL that changes data: only at `sql` access. A shape reads its RETURNING rows. */
export const PostgresExecute = Schema.Struct({
  connection: DefinitionName,
  sql: PostgresText,
  params: Schema.Array(PostgresParameter),
  shape: Schema.optionalKey(PostgresShape)
});
const Row = Schema.Record(Schema.String, Schema.Json);
/**
 * A committed write: the rows it changed, and those it returned. A typed write returns its row
 * through the snapshot's columns; SQL returns rows only through a shape.
 */
export const PostgresWritten = Schema.Struct({
  ok: Schema.Literal(true),
  affected: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rows: Schema.Array(Row)
});
export const PostgresRows = Schema.Struct({ ok: Schema.Literal(true), rows: Schema.Array(Row) });
export const PostgresPage = Schema.Struct({
  ok: Schema.Literal(true),
  rows: Schema.Array(Row),
  cursor: Schema.NullOr(Schema.String)
});
export const PostgresKeyRows = Schema.Struct({
  ok: Schema.Literal(true),
  rows: Schema.Array(Schema.NullOr(Row))
});
export const postgresOperations = {
  "postgres.list": {
    request: Schema.Struct({ op: Schema.Literal("postgres.list"), args: PostgresList }),
    response: PostgresPage,
    kind: "integration"
  },
  "postgres.get": {
    request: Schema.Struct({ op: Schema.Literal("postgres.get"), args: PostgresGet }),
    response: PostgresKeyRows,
    kind: "integration"
  },
  "postgres.getMany": {
    request: Schema.Struct({ op: Schema.Literal("postgres.getMany"), args: PostgresGetMany }),
    response: PostgresKeyRows,
    kind: "integration"
  },
  "postgres.query": {
    request: Schema.Struct({ op: Schema.Literal("postgres.query"), args: PostgresQuery }),
    response: PostgresRows,
    kind: "integration"
  },
  "postgres.insert": {
    request: Schema.Struct({ op: Schema.Literal("postgres.insert"), args: PostgresInsert }),
    response: PostgresWritten,
    kind: "integration"
  },
  "postgres.update": {
    request: Schema.Struct({ op: Schema.Literal("postgres.update"), args: PostgresUpdate }),
    response: PostgresWritten,
    kind: "integration"
  },
  "postgres.delete": {
    request: Schema.Struct({ op: Schema.Literal("postgres.delete"), args: PostgresDelete }),
    response: PostgresWritten,
    kind: "integration"
  },
  "postgres.execute": {
    request: Schema.Struct({ op: Schema.Literal("postgres.execute"), args: PostgresExecute }),
    response: PostgresWritten,
    kind: "integration"
  }
} as const;
