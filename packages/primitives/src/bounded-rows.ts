import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { TableRow } from "@patchy/api";
import { Inventory } from "@patchy/company-database";
import { Runtime } from "@patchy/runtime/core";

const decodeEnvelope = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      rows: Schema.Array(TableRow),
      bytes: Schema.Number,
      hasMore: Schema.Boolean,
      exceeded: Schema.Boolean
    })
  )
);
/**
 * The text `to_char(…, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` gives, from what Postgres writes for a
 * UTC timestamp in JSON: no zone, no trailing zeros, and an era on a year before 1.
 */
const microseconds = (written: string) => {
  const text = written.endsWith(" BC") ? written.slice(0, -3) : written;
  const point = text.indexOf(".");
  return point === -1 ? `${text}.000000Z` : `${text.padEnd(point + 7, "0")}Z`;
};
/**
 * One page of `query`, which gives `columns` and a `__position` counting from 1 in page order.
 * It leaves `timestamps` as `timestamp` values in UTC: formatting them in SQL took longer than
 * reading the page. `bytes` is the size of the rows as Postgres wrote them.
 */
export const boundedRows = Effect.fn("Primitives.boundedRows")(function* (
  sql: SqlClient.SqlClient,
  page: {
    readonly query: string;
    readonly values: ReadonlyArray<unknown>;
    readonly columns: ReadonlyArray<string>;
    readonly timestamps: ReadonlyArray<string>;
    readonly size: number;
    readonly maxBytes: number;
  }
) {
  const { values, timestamps, maxBytes } = page;
  const size = `$${values.length + 1}`;
  const budget = `$${values.length + 2}`;
  const cells = page.columns
    .map((name) => `"__selected".${Inventory.quoteIdentifier(name)}`)
    .join(", ");
  // The database gates the payload, not the driver: PGlite materializes complete query results.
  const envelopes = yield* sql
    .unsafe(
      `WITH "__encoded" AS MATERIALIZED (
        SELECT "__selected"."__position", row_to_json("__cells") AS "__row"
        FROM (${page.query}) AS "__selected", LATERAL (SELECT ${cells}) AS "__cells"
      ),
      "__budget" AS (
        SELECT COALESCE(sum(octet_length("__row"::text) + 1)
            FILTER (WHERE "__position" <= ${size}), 0) + 2 AS bytes,
          COALESCE(max("__position"), 0) > ${size} AS "hasMore"
        FROM "__encoded"
      )
      SELECT COALESCE((
        SELECT json_agg("__row" ORDER BY "__position")
        FROM "__encoded" WHERE "__position" <= ${size} AND "__budget".bytes <= ${budget}
      ), '[]'::json) AS rows,
      bytes::double precision AS bytes, "hasMore", bytes > ${budget} AS exceeded FROM "__budget"`,
      [...values, page.size, maxBytes]
    )
    .pipe(Effect.map(decodeEnvelope));
  const envelope = envelopes[0]!;
  if (envelope.exceeded)
    return yield* new Runtime.TooLarge({ maxBytes, limitId: "runtime.result.bytes" });
  for (const row of envelope.rows) {
    // Parsed from this query's own reply, so nothing else holds the row yet.
    const written: Record<string, Schema.Json> = row;
    for (const name of timestamps) {
      const value = written[name];
      if (typeof value === "string") written[name] = microseconds(value);
    }
  }
  return envelope;
});
