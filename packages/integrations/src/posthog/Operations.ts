import { posthogWire } from "@patchy/api";
import * as Call from "../Call.js";
import type * as DevDoor from "../DevDoor.js";
import { readHandlers } from "../DevReadHandlers.js";
import { PostgresRows, PostHogQuery } from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import { Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ConnectionStore from "../ConnectionStore.js";
import { ViewerRefusal } from "../definition.js";
import * as Mapping from "./Mapping.js";
import * as Source from "./Source.js";
import { target } from "./Registration.js";

export class ConnectionNotDeclared extends Schema.TaggedError<ConnectionNotDeclared>()(
  "PostHogConnectionNotDeclared",
  {}
) {
  readonly code = "connection_not_declared" as const;
  readonly status = 400;
  override get message() {
    return "This PostHog connection is not declared by this version.";
  }
}

/** The key or project stopped working after connect; only an admin can fix it. */
export class ConnectionRefused extends Schema.TaggedError<ConnectionRefused>()(
  "PostHogConnectionRefused",
  { cause: Schema.Union([Source.KeyRejected, Source.AccessDenied, Source.ProjectNotFound]) }
) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  override get message() {
    return "PostHog refused this connection's key or project. Ask a company administrator to check it at /settings/integrations.";
  }
}

export class ShapeMismatch extends Schema.TaggedError<ShapeMismatch>()("PostHogShapeMismatch", {
  column: Schema.String,
  reason: Schema.Literals(["missing", "duplicate", "type", "null", "value", "row_width"]),
  /** PostHog's ClickHouse type for the column, when it was the problem. */
  type: Schema.optionalKey(Schema.String)
}) {
  readonly code = "shape_mismatch" as const;
  readonly status = 400;
  override get message() {
    return `The PostHog result does not match the declared shape (${this.reason}${this.column === "" ? "" : ` at ${this.column}`}).`;
  }
  get details() {
    return {
      column: this.column,
      reason: this.reason,
      ...(this.type === undefined ? {} : { type: this.type })
    };
  }
}

/** PostHog stopped short of the whole result; Patchy never passes on a part as if it were all. */
export class Truncated extends Schema.TaggedError<Truncated>()("PostHogTruncated", {}) {
  readonly code = "too_large" as const;
  readonly status = 413;
  override get message() {
    return `PostHog returned only part of this result. Add a LIMIT of at most ${MAX_ROWS} rows, or aggregate.`;
  }
  get details() {
    return { maxRows: MAX_ROWS, reason: "truncated" };
  }
}

export class TooManyRows extends Schema.TaggedError<TooManyRows>()("PostHogTooManyRows", {}) {
  readonly code = "too_large" as const;
  readonly status = 413;
  override get message() {
    return `A PostHog query returns at most ${MAX_ROWS} rows. Add a LIMIT, or aggregate.`;
  }
  get details() {
    return { maxRows: MAX_ROWS };
  }
}

export const Errors = Schema.Union([
  ViewerRefusal,
  ConnectionNotDeclared,
  ConnectionRefused,
  ShapeMismatch,
  Truncated,
  TooManyRows,
  Source.RateLimited,
  Source.Unavailable,
  Source.Timeout,
  Source.InvalidQuery,
  Source.TooLarge,
  Source.Busy,
  Runtime.InvalidRequest,
  Runtime.AccessDenied,
  Runtime.SourceUnavailable,
  Runtime.TooLarge
]);

const MAX_ROWS = 1_000;
const MAX_BYTES = registry["runtime.result.bytes"].default;
type Row = Record<string, typeof Schema.Json.Type>;
const isJson = Schema.is(Schema.Json);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const encoder = new TextEncoder();

/** PostHog's columns, types and rows through the declared shape; anything else is refused. */
export const shaped = Effect.fn("PostHogOperations.shaped")(function* (
  response: Source.QueryResponse,
  shape: (typeof PostHogQuery.Type)["shape"]
) {
  if (response.hasMore) return yield* new Truncated({});
  if (response.results.length > MAX_ROWS) return yield* new TooManyRows({});
  if (response.types.length !== response.columns.length)
    return yield* new Source.Unavailable({ stage: "response" });
  const indices = new Map<string, number>();
  for (const [index, column] of response.columns.entries()) {
    if (indices.has(column)) return yield* new ShapeMismatch({ column, reason: "duplicate" });
    indices.set(column, index);
  }
  const columns: Array<{
    readonly name: string;
    readonly index: number;
    readonly kind: (typeof shape)[string]["kind"];
    readonly optional: boolean;
    readonly type: string;
    readonly parsed: Mapping.Type;
  }> = [];
  for (const [name, column] of Object.entries(shape)) {
    const index = indices.get(name);
    if (index === undefined) return yield* new ShapeMismatch({ column: name, reason: "missing" });
    const type = response.types[index]![1];
    const parsed = Mapping.parse(type);
    if (parsed === undefined || !Mapping.compatible(column.kind, parsed))
      return yield* new ShapeMismatch({ column: name, reason: "type", type });
    columns.push({
      name,
      index,
      kind: column.kind,
      optional: column.optional === true,
      type,
      parsed
    });
  }
  const rows: Row[] = [];
  for (const source of response.results) {
    if (source.length !== response.columns.length)
      return yield* new ShapeMismatch({ column: "", reason: "row_width" });
    const row: Row = {};
    for (const column of columns) {
      const raw = source[column.index];
      let value: unknown = null;
      if (raw === null || raw === undefined) {
        if (!column.optional)
          return yield* new ShapeMismatch({ column: column.name, reason: "null" });
      } else {
        value = Mapping.value(column.kind, column.parsed, raw);
        if (value === undefined || !isJson(value))
          return yield* new ShapeMismatch({
            column: column.name,
            reason: "value",
            type: column.type
          });
      }
      Object.defineProperty(row, column.name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    rows.push(row);
  }
  const result = { ok: true as const, rows };
  if (encoder.encode(encodeJson(result)).byteLength > MAX_BYTES)
    return yield* new Runtime.TooLarge({ maxBytes: MAX_BYTES, limitId: "runtime.result.bytes" });
  return result;
});

type Connection = Extract<ConnectionStore.Connection, { readonly integration: "posthog" }>;
type Failure =
  | Exclude<Source.QueryError, Source.KeyRejected | Source.AccessDenied | Source.ProjectNotFound>
  | ConnectionRefused
  | ShapeMismatch
  | Truncated
  | TooManyRows
  | Runtime.SourceUnavailable
  | Runtime.TooLarge;
type Sender = {
  readonly query: (request: Source.QueryRequest) => Effect.Effect<Source.QueryResponse, Failure>;
};
const recent: Call.Recent = {
  parts: (args) => [
    "query",
    Predicate.isObject(args) && typeof args.name === "string" ? args.name.slice(0, 100) : null
  ],
  rows: (value) =>
    Predicate.isObject(value) && Array.isArray(value.rows) ? value.rows.length : null,
  sql: (args) =>
    Predicate.isObject(args) && typeof args.query === "string" ? args.query : undefined
};
export const operations: Call.Rows<
  typeof posthogWire,
  Connection,
  Source.Credentials,
  Sender,
  Failure,
  never,
  never
> = {
  query: Call.read({
    output: PostgresRows,
    run: (held, args) =>
      held.session
        .query({
          name: args.name,
          query: args.query,
          ...(args.values === undefined ? {} : { values: args.values })
        })
        .pipe(Effect.flatMap((response) => shaped(response, args.shape))),
    failure: (error) => error,
    recent
  })
};
export const callDefinition: Call.Integration<
  typeof posthogWire,
  Connection,
  Source.Credentials,
  Sender,
  Failure,
  never,
  Source.Source,
  never
> = {
  wire: posthogWire,
  operations,
  target,
  parseCredentials: (secret) =>
    Source.parseCredentials(secret).pipe(
      Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
    ),
  // US and EU project ids overlap: the region keeps them apart.
  ...Call.slotted<Connection, Source.Credentials, Sender, Source.Busy, Source.Source>(
    (display) => `${display.region}:${display.projectId}`,
    Effect.map(Source.Source, (source) => ({
      withSlot: source.withSlot,
      session: (held) => ({
        query: (request) =>
          Effect.gen(function* () {
            const credentials = yield* held.credentials.pipe(
              Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
            );
            return yield* source.query(credentials, request).pipe(
              Effect.catchTags({
                PostHogKeyRejected: (cause) => Effect.fail(new ConnectionRefused({ cause })),
                PostHogAccessDenied: (cause) => Effect.fail(new ConnectionRefused({ cause })),
                PostHogProjectNotFound: (cause) => Effect.fail(new ConnectionRefused({ cause }))
              })
            );
          })
      })
    }))
  )
};
export const devReads = Call.devReads(callDefinition);
export const makeHandlers = Effect.gen(function* () {
  const source = yield* Source.Source;
  const connections = yield* ConnectionStore.ConnectionStore;
  return Call.handlers(
    callDefinition,
    (effect) =>
      effect.pipe(
        Effect.provideService(Source.Source, source),
        Effect.provideService(ConnectionStore.ConnectionStore, connections)
      ),
    () => new ConnectionNotDeclared({})
  );
});
/** What `patchy dev` runs: every read live through the instance's dev door. */
export const devHandlers = (instance: DevDoor.Instance) =>
  readHandlers(posthogWire, { instance, notDeclared: () => new ConnectionNotDeclared({}) });
