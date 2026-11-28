import { RuntimeFailure, type PostgresDeclaration, type PostgresParameter } from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import { Runtime } from "@patchy/runtime/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Pg from "pg";
import * as ConnectionStore from "../ConnectionStore.js";
import type { ViewerRefusal } from "../definition.js";
import * as Source from "./Source.js";
import * as SourceClient from "./SourceClient.js";
import * as SourceNetwork from "./SourceNetwork.js";

const SecretCause = Schema.Redacted(Schema.Unknown, { disallowJsonEncode: true });
export class InvalidQuery extends Schema.TaggedError<InvalidQuery>()("PostgresInvalidQuery", {
  details: Schema.Struct({
    sqlstate: Schema.String,
    message: Schema.String,
    position: Schema.optionalKey(Schema.String)
  }),
  cause: SecretCause
}) {
  readonly code = "invalid_query";
  readonly status = 400;
  override get message() {
    return "The database rejected the query.";
  }
}
export class Timeout extends Schema.TaggedError<Timeout>()("PostgresTimeout", {
  milliseconds: Schema.optionalKey(Schema.Int),
  limitId: Schema.optionalKey(Schema.Literal("integration.deadline")),
  cause: Schema.optionalKey(SecretCause)
}) {
  readonly code = "timeout";
  readonly status = 504;
  get scope() {
    return registry["integration.deadline"].scope;
  }
  get value() {
    return this.milliseconds ?? registry["integration.deadline"].default;
  }
  override get message() {
    return `The database call exceeded its ${this.milliseconds ?? registry["integration.deadline"].default} ms deadline.`;
  }
}
export class TooLarge extends Schema.TaggedError<TooLarge>()("PostgresTooLarge", {
  bound: Schema.Literals(["rows", "bytes"]),
  limit: Schema.Int,
  limitId: Schema.optionalKey(Schema.Literal("runtime.result.bytes"))
}) {
  readonly code = "too_large";
  readonly status = 413;
  get scope() {
    return registry["runtime.result.bytes"].scope;
  }
  get value() {
    return this.limit;
  }
  override get message() {
    return `A database call is limited to ${this.limit} ${this.bound}.`;
  }
}
export class AccessDenied extends Schema.TaggedError<AccessDenied>()("PostgresAccessDenied", {}) {
  readonly code = "access_denied";
  readonly status = 403;
  override get message() {
    return "This connection is no longer available. Ask a company administrator to resume it.";
  }
}
export class SourceUnavailable extends Schema.TaggedError<SourceUnavailable>()(
  "PostgresSourceUnavailable",
  {
    stage: Schema.Literals(["access", "credentials", "connect", "query", "reset"]),
    cause: Schema.optionalKey(SecretCause)
  }
) {
  readonly code = "source_unavailable";
  readonly status = 503;
  override get message() {
    return "The database could not be reached. Check the connection and the role's access.";
  }
}
/**
 * The connection's current setting doesn't allow this write, checked once the call holds its
 * backend: it only reads, or allows typed writes but not SQL. Nothing was sent.
 */
export class ReadOnlyConnection extends Schema.TaggedError<ReadOnlyConnection>()(
  "PostgresReadOnlyConnection",
  { handle: Schema.String, needs: Schema.Literals(["write", "sql"]) }
) {
  readonly code = "access_denied";
  readonly status = 403;
  override get message() {
    return this.needs === "sql"
      ? `The Postgres connection ${this.handle} doesn't allow SQL writes, so nothing was changed. A company admin can allow them at /settings/integrations.`
      : `The Postgres connection ${this.handle} only reads, so nothing was changed. A company admin can allow writes at /settings/integrations.`;
  }
  get details() {
    return { reason: "read_only_connection" };
  }
}
/** A write changed more rows than it may, so it was rolled back before COMMIT. */
export class TooManyRows extends Schema.TaggedError<TooManyRows>()("PostgresTooManyRows", {
  affected: Schema.Int,
  limit: Schema.Int
}) {
  readonly code = "too_large";
  readonly status = 413;
  override get message() {
    return `The write changed ${this.affected} rows, more than its limit of ${this.limit}, so it was rolled back.`;
  }
  get details() {
    return { affected: this.affected, maxRows: this.limit };
  }
}
export const Errors = Schema.Union([
  InvalidQuery,
  Timeout,
  TooLarge,
  AccessDenied,
  SourceUnavailable,
  ReadOnlyConnection,
  TooManyRows
]);
export type ExecutionError = typeof Errors.Type | typeof ViewerRefusal.Type;

/**
 * A write's failure as the patch hears it: the failure it was, and whether the change may have
 * landed. `applied` is false when it failed before COMMIT was sent or COMMIT came back refused;
 * `"unknown"` once COMMIT was sent and no answer settled it. It merges into the failure's own
 * details, keeping its code, message and limit.
 */
export class WriteFailed extends Schema.TaggedError<WriteFailed>()("PostgresWriteFailed", {
  applied: Schema.Literals([false, "unknown"]),
  failure: RuntimeFailure,
  status: Schema.Int,
  cause: Schema.Defect()
}) {
  get code() {
    return this.failure.code;
  }
  override get message() {
    return this.failure.error;
  }
  get details(): Readonly<Record<string, typeof Schema.Json.Type>> {
    return { ...this.failure.details, applied: this.applied };
  }
  get limitId() {
    return this.failure.limitId;
  }
  get scope() {
    return this.failure.scope;
  }
  get value() {
    return this.failure.value;
  }
  /** A write's failure, kept whole when it already says whether the change landed. */
  static of(error: Runtime.RuntimeError, applied: false | "unknown"): WriteFailed {
    return isWriteFailed(error)
      ? error
      : new WriteFailed({
          applied,
          failure: Runtime.toFailure(error),
          status: error.status,
          cause: error
        });
  }
}
export const isWriteFailed = Schema.is(WriteFailed);

export interface QueryInput {
  readonly companyId: string;
  readonly declaration: typeof PostgresDeclaration.Type;
  readonly text: string;
  readonly parameters: ReadonlyArray<typeof PostgresParameter.Type>;
  /** The caller checked again once the call holds a backend, before anything is sent. */
  readonly recheck?: Effect.Effect<void, ExecutionError>;
}
export interface QueryResult {
  readonly fields: ReadonlyArray<{ readonly name: string; readonly dataTypeID: number }>;
  readonly rows: ReadonlyArray<ReadonlyArray<unknown>>;
}
/** One statement that changes data, in a read-write transaction of its own. */
export interface WriteInput extends QueryInput {
  /**
   * Who the change is for, set as `patchy.actor` inside its transaction so the company's own audit
   * triggers can record it. Patchy builds the SQL, so a patch can't fake it; a raw write sets none.
   */
  readonly actor?: string;
  /** The most rows the statement may change; more rolls it back before COMMIT. */
  readonly maxAffected: number;
  /** What dev's log names: who made it and what it was, such as `insert "public"."tickets"`. */
  readonly viewerId: string;
  readonly summary: string;
}
/** A write's statement as it ran, before COMMIT: what it returned and how many rows it changed. */
export interface WriteResult extends QueryResult {
  readonly affected: number;
}

export class Execution extends Context.Service<
  Execution,
  {
    readonly query: (input: QueryInput) => Effect.Effect<QueryResult, ExecutionError>;
    /**
     * Runs one write and commits it only if `check` accepts what it did; a failed check rolls it
     * back. Never retried: a failure says, in `applied`, whether the change may have landed.
     */
    readonly write: <A, E extends Runtime.RuntimeError>(
      input: WriteInput,
      check: (result: WriteResult) => Effect.Effect<A, E>
    ) => Effect.Effect<A, WriteFailed>;
  }
>()("@patchy/integrations/postgres/Execution") {}

export interface Limits {
  readonly maxPerConnection: number;
  readonly maxBackends: number;
  readonly idleMs: number;
  readonly statementMs: number;
  /** How long a write waits for a row or table lock before giving up, changing nothing. */
  readonly lockMs: number;
  readonly deadlineMs: number;
  readonly maxRows: number;
  readonly maxBytes: number;
}
export const specLimits: Limits = {
  maxPerConnection: 4,
  maxBackends: 64,
  idleMs: 60_000,
  statementMs: 10_000,
  lockMs: 2_000,
  deadlineMs: registry["integration.deadline"].default,
  maxRows: 1_000,
  maxBytes: registry["runtime.result.bytes"].default
};

/** A statement's end: its fields, and its command tag where the transport reads one. */
export interface Completion {
  readonly fields: QueryResult["fields"];
  /** The tag's command, such as `UPDATE`, or `ROLLBACK` for a COMMIT the server refused. */
  readonly command: string | null;
  /** The rows the tag says it changed or returned. */
  readonly rowCount: number | null;
}

/** One leased backend. A refused row stops execution without retaining the remaining rows. */
export interface StatementTransport {
  readonly execute: <E>(
    text: string,
    parameters: QueryInput["parameters"],
    onRow: (row: ReadonlyArray<unknown>, fields: QueryResult["fields"]) => E | undefined
  ) => Effect.Effect<Completion, ExecutionError | E>;
  readonly destroy: Effect.Effect<void>;
}

/** A command tag, `INSERT 0 3` or `UPDATE 2`, as its command and the rows it counts. */
export const completionOf = (
  fields: QueryResult["fields"],
  tag: string | undefined
): Completion => {
  const parts = tag?.trim().split(/\s+/u) ?? [];
  const last = parts.length > 1 ? Number(parts[parts.length - 1]) : Number.NaN;
  return {
    fields,
    command: parts[0] ?? null,
    rowCount: Number.isSafeInteger(last) ? last : null
  };
};

/** Per-query parsers: never mutate pg's process-wide parser registry. */
export const textTypeOids: ReadonlyArray<number> = [20, 1700, 1082, 1083, 1114, 1184, 1266];
const textArrayOid: number = 1009;
const preserveText = (value: string): string => value;
const parseTextArray: (value: string) => unknown = Pg.types.getTypeParser(textArrayOid, "text");
export const types: Pg.CustomTypesConfig = {
  getTypeParser: (oid: number, format) =>
    format !== "binary" && textTypeOids.includes(oid)
      ? preserveText
      : format !== "binary" &&
          (oid === 1016 ||
            oid === 1231 ||
            oid === 1182 ||
            oid === 1183 ||
            oid === 1115 ||
            oid === 1185 ||
            oid === 1270)
        ? parseTextArray
        : Pg.types.getTypeParser(oid, format)
};
const isDatabaseError = Schema.is(
  Schema.Struct({
    code: Schema.String.check(Schema.isPattern(/^[0-9A-Z]{5}$/u)),
    message: Schema.String,
    position: Schema.optional(Schema.String)
  })
);
/** Only query diagnostics cross the wire; connection and credential diagnostics stay redacted. */
export const queryError = (
  cause: unknown,
  statementMs = specLimits.statementMs
): ExecutionError => {
  if (isDatabaseError(cause)) {
    if (cause.code === "57014")
      return new Timeout({ milliseconds: statementMs, cause: Redacted.make(cause) });
    if (!/^(?:08|28|57P)/u.test(cause.code))
      return new InvalidQuery({
        details: {
          sqlstate: cause.code,
          message: cause.message,
          ...(cause.position === undefined ? {} : { position: cause.position })
        },
        cause: Redacted.make(cause)
      });
  }
  return new SourceUnavailable({ stage: "query", cause: Redacted.make(cause) });
};

/** Destruction is synchronous, including when connect, collection or the calling fiber is interrupted. */
export const destroy = (client: Pg.Client): void => {
  client.connection.stream.destroy();
  void client.end().catch(() => {});
};

const nativeTransport = (client: Pg.Client): StatementTransport => ({
  execute: <E>(
    text: string,
    parameters: QueryInput["parameters"],
    onRow: (row: ReadonlyArray<unknown>, fields: QueryResult["fields"]) => E | undefined
  ) =>
    Effect.callback<Completion, ExecutionError | E>((resume) => {
      let settled = false;
      let fields: QueryResult["fields"] | undefined;
      const describe = (result: Pg.QueryResult) =>
        (fields ??= result.fields.map(({ name, dataTypeID }) => ({ name, dataTypeID })));
      const finish = (effect: Effect.Effect<Completion, ExecutionError | E>, discard = false) => {
        if (settled) return;
        settled = true;
        if (discard) destroy(client);
        resume(effect);
      };
      const query = new Pg.Query({
        text,
        values: [...parameters],
        rowMode: "array",
        queryMode: "extended",
        types
      } as Pg.QueryArrayConfig);
      query.on("row", (row: ReadonlyArray<unknown>, result?: Pg.QueryResult) => {
        if (settled) return;
        try {
          const refused = onRow(row, describe(result!));
          if (refused !== undefined) finish(Effect.fail(refused), true);
        } catch (cause) {
          finish(Effect.fail(queryError(cause)), true);
        }
      });
      query.on("error", (cause) => finish(Effect.fail(queryError(cause))));
      query.on("end", (result: Pg.QueryResult) =>
        finish(
          Effect.succeed({
            fields: describe(result),
            // `command` is the tag's first word: COMMIT answers ROLLBACK when it rolled back.
            command: typeof result.command === "string" ? result.command : null,
            rowCount: typeof result.rowCount === "number" ? result.rowCount : null
          })
        )
      );
      try {
        client.query(query);
      } catch (cause) {
        finish(Effect.fail(queryError(cause)), true);
      }
      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          destroy(client);
        }
      });
    }),
  destroy: Effect.sync(() => destroy(client))
});

const ignoreRow = () => undefined;
/** A statement whose rows nobody reads: transaction control and session settings. */
const control = (
  transport: StatementTransport,
  text: string,
  parameters: QueryInput["parameters"] = []
) => transport.execute<never>(text, parameters, ignoreRow);

/** The session settings every statement runs under, reads and writes alike. */
const settings = Effect.fnUntraced(function* (transport: StatementTransport, limits: Limits) {
  yield* control(transport, `SET LOCAL statement_timeout = ${limits.statementMs}`);
  yield* control(transport, "SET LOCAL TIME ZONE 'UTC'");
  yield* control(transport, "SET LOCAL DateStyle = 'ISO, YMD'");
  // Floats print exactly on every server version (the shortest exact form on 12+).
  // Keyset cursors carry the decoded values, so a rounded float would re-match its own row.
  yield* control(transport, "SET LOCAL extra_float_digits = 3");
});

/** The statement itself, its rows collected within the row and byte caps as they arrive. */
const collect = Effect.fnUntraced(function* (
  transport: StatementTransport,
  text: string,
  parameters: QueryInput["parameters"],
  limits: Limits
) {
  const rows: Array<ReadonlyArray<unknown>> = [];
  let bytes = 2;
  let namesBytes: number | undefined;
  const completion = yield* transport
    .execute<ExecutionError>(text, parameters, (row, fields) => {
      if (rows.length >= limits.maxRows)
        return new TooLarge({ bound: "rows", limit: limits.maxRows });
      try {
        // Account for the eventual object keys as well as the array-mode values.
        namesBytes ??= fields.reduce(
          (sum, field) => sum + Buffer.byteLength(JSON.stringify(field.name)) + 1,
          0
        );
        bytes += Buffer.byteLength(JSON.stringify(row)) + namesBytes + 1;
      } catch (cause) {
        return queryError(cause, limits.statementMs);
      }
      if (bytes > limits.maxBytes)
        return new TooLarge({
          bound: "bytes",
          limit: limits.maxBytes,
          limitId: "runtime.result.bytes"
        });
      rows.push(row);
      return undefined;
    })
    .pipe(
      Effect.catchTags({
        PostgresTimeout: (cause) =>
          Effect.fail(
            new Timeout({ milliseconds: limits.statementMs, cause: Redacted.make(cause) })
          )
      }),
      // This host timer also stops a WASM backend that cannot service PostgreSQL's timer.
      Effect.timeoutOrElse({
        duration: limits.statementMs,
        orElse: () => Effect.fail(new Timeout({ milliseconds: limits.statementMs }))
      })
    );
  return { completion, rows };
});

/** Native and fixture backends share all statement policy; adapters only carry protocol rows. */
export const runStatement = Effect.fn("Postgres.runStatement")(
  (
    transport: StatementTransport,
    text: string,
    parameters: QueryInput["parameters"],
    limits: Limits = specLimits
  ): Effect.Effect<QueryResult, ExecutionError> =>
    Effect.gen(function* () {
      yield* control(transport, "BEGIN READ ONLY");
      yield* settings(transport, limits);
      const { completion, rows } = yield* collect(transport, text, parameters, limits);
      yield* control(transport, "ROLLBACK");
      yield* control(transport, "DISCARD ALL").pipe(
        Effect.mapError(
          (cause) => new SourceUnavailable({ stage: "reset", cause: Redacted.make(cause) })
        )
      );
      return { fields: completion.fields, rows };
    }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? transport.destroy : Effect.void)))
);

/** Whether a write's COMMIT has been sent: from then on, only the server's own "no" is `false`. */
export interface Dispatch {
  committing: boolean;
}

/**
 * One write, on the same policy as reads but read-write: a short lock wait, `patchy.actor` for
 * audit triggers, the statement, its affected count and `check` before COMMIT, and never a retry.
 * A failure before COMMIT, or a COMMIT the server answers with an error or a rollback, changed
 * nothing; any other failure once COMMIT is sent may have, and destroys the backend. A COMMIT
 * that worked is a success even when the session reset after it fails, which discards the session.
 */
export const runWrite = <A, E extends Runtime.RuntimeError>(
  transport: StatementTransport,
  input: Pick<WriteInput, "text" | "parameters" | "actor" | "maxAffected">,
  check: (result: WriteResult) => Effect.Effect<A, E>,
  limits: Limits = specLimits,
  dispatch: Dispatch = { committing: false }
): Effect.Effect<A, WriteFailed> =>
  Effect.gen(function* () {
    yield* control(transport, "BEGIN READ WRITE");
    yield* settings(transport, limits);
    yield* control(transport, `SET LOCAL lock_timeout = ${limits.lockMs}`);
    // A stalled host never holds the rows it locked past one statement's bound.
    yield* control(
      transport,
      `SET LOCAL idle_in_transaction_session_timeout = ${limits.statementMs}`
    );
    if (input.actor !== undefined)
      yield* control(transport, "SELECT pg_catalog.set_config('patchy.actor', $1, true)", [
        input.actor
      ]);
    const { completion, rows } = yield* collect(transport, input.text, input.parameters, limits);
    const affected = completion.rowCount ?? rows.length;
    const rolledBack = <F>(failure: F) =>
      control(transport, "ROLLBACK").pipe(Effect.ignore, Effect.andThen(Effect.fail(failure)));
    if (affected > input.maxAffected)
      return yield* rolledBack(new TooManyRows({ affected, limit: input.maxAffected }));
    const value = yield* check({ fields: completion.fields, rows, affected }).pipe(
      Effect.catch(rolledBack)
    );
    dispatch.committing = true;
    const committed = yield* control(transport, "COMMIT").pipe(
      // An error the server sends for COMMIT, such as a deferred constraint, is its rollback.
      Effect.catchTags({
        PostgresInvalidQuery: (refused) => Effect.fail(WriteFailed.of(refused, false))
      })
    );
    if (committed.command === "ROLLBACK")
      return yield* WriteFailed.of(
        new InvalidQuery({
          details: { sqlstate: "40000", message: "The transaction was rolled back at COMMIT." },
          cause: Redacted.make(committed)
        }),
        false
      );
    yield* control(transport, "DISCARD ALL").pipe(Effect.catch(() => transport.destroy));
    return value;
  }).pipe(
    Effect.mapError((error) => WriteFailed.of(error, dispatch.committing ? "unknown" : false)),
    Effect.onExit((exit) => (Exit.isFailure(exit) ? transport.destroy : Effect.void))
  );

interface Entry {
  readonly companyId: string;
  readonly id: string;
  readonly revision: number;
  readonly scope: Scope.Closeable;
  readonly credentials: Effect.Effect<
    typeof SourceClient.Settings.Type,
    ExecutionError | ConnectionStore.ConnectionChanged
  >;
  settings: typeof SourceClient.Settings.Type | undefined;
  client: Pg.Client | undefined;
  idle: boolean;
  timer: Fiber.Fiber<void> | undefined;
}

/** A real isolated-client seam for transport tests; production always uses SourceClient.open. */
export const makeWithClient = Effect.fn("Postgres.makeWithClient")(function* <R>(
  open: (
    settings: typeof SourceClient.Settings.Type
  ) => Effect.Effect<Pg.Client, SourceClient.SourceError, R | Scope.Scope>,
  cancel: (
    settings: typeof SourceClient.Settings.Type,
    client: Pg.Client
  ) => Effect.Effect<void, SourceClient.SourceError, R>,
  limits: Limits = specLimits
) {
  const dependencies = yield* Effect.context<R>();
  const store = yield* ConnectionStore.ConnectionStore;
  const poolScope = yield* Scope.Scope;
  const entries = new Set<Entry>();
  const waiters = new Set<() => void>();
  let changed = 0;
  const notify = () => {
    changed++;
    for (const resume of waiters) resume();
    waiters.clear();
  };
  const wait = (version: number) =>
    Effect.callback<void>((resume) => {
      const wake = () => resume(Effect.void);
      if (changed !== version) wake();
      else waiters.add(wake);
      return Effect.sync(() => {
        waiters.delete(wake);
      });
    });
  const stopTimer = Effect.fn("Postgres.stopIdleTimer")(function* (entry: Entry) {
    const timer = entry.timer;
    entry.timer = undefined;
    if (timer !== undefined) yield* Fiber.interrupt(timer);
  });
  const close = Effect.fn("Postgres.closeBackend")(function* (entry: Entry, idleOnly = false) {
    if (idleOnly && !entry.idle) return;
    if (!entries.delete(entry)) return;
    if (entry.client !== undefined) {
      destroy(entry.client);
      // Never extend the caller's deadline for a cancellation handshake. The original
      // socket is already destroyed; the pool scope owns the bounded best-effort request.
      if (!entry.idle && entry.settings !== undefined)
        yield* cancel(entry.settings, entry.client).pipe(
          Effect.provideContext(dependencies),
          Effect.ignore,
          Effect.forkIn(poolScope)
        );
    }
    notify();
    yield* stopTimer(entry);
    yield* Scope.close(entry.scope, Exit.void);
  });
  yield* Effect.addFinalizer(() =>
    Effect.forEach(entries, (entry) => close(entry), { discard: true })
  );
  const live = Effect.fn("Postgres.liveConnection")(function* (input: QueryInput) {
    const connection = yield* store
      .get(input.companyId, input.declaration.id)
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "ConnectionNotFound"
            ? new AccessDenied({})
            : new SourceUnavailable({ stage: "access", cause: Redacted.make(cause) })
        )
      );
    if (connection.handle !== input.declaration.handle || connection.status !== "connected")
      return yield* new AccessDenied({});
    return connection;
  });
  const acquire = Effect.fn("Postgres.checkout")((input: QueryInput) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        while (true) {
          const version = changed;
          const current = yield* restore(live(input));
          for (const entry of entries) {
            if (
              entry.companyId === input.companyId &&
              entry.id === current.id &&
              entry.idle &&
              (entry.revision !== current.credentialRevision ||
                entry.client?.connection.stream.destroyed)
            )
              yield* close(entry);
          }
          let entry: Entry | undefined;
          for (const item of entries) {
            if (
              item.companyId === input.companyId &&
              item.id === current.id &&
              item.revision === current.credentialRevision &&
              item.idle
            ) {
              entry = item;
              break;
            }
          }
          if (entry !== undefined) {
            entry.idle = false;
            yield* stopTimer(entry);
          } else {
            let count = 0;
            let credentials: Entry["credentials"] | undefined;
            for (const item of entries)
              if (item.companyId === input.companyId && item.id === current.id) {
                count++;
                if (item.revision === current.credentialRevision) credentials = item.credentials;
              }
            if (count >= limits.maxPerConnection) {
              yield* restore(wait(version));
              continue;
            }
            if (entries.size >= limits.maxBackends) {
              let unused: Entry | undefined;
              for (const item of entries)
                if (item.idle) {
                  unused = item;
                  break;
                }
              if (unused === undefined) {
                yield* restore(wait(version));
                continue;
              }
              yield* close(unused);
              continue;
            }
            const { companyId, declaration } = input;
            const revision = current.credentialRevision;
            if (credentials === undefined) {
              const gate = yield* Semaphore.make(1);
              let settings: typeof SourceClient.Settings.Type | undefined;
              credentials = gate.withPermits(1)(
                Effect.gen(function* () {
                  if (settings !== undefined) return settings;
                  const secret = yield* store
                    .poolCredentials(companyId, declaration, revision)
                    .pipe(
                      Effect.mapError((cause) =>
                        cause._tag === "ConnectionNotConnected" ||
                        cause._tag === "ConnectionNotFound"
                          ? new AccessDenied({})
                          : cause._tag === "ConnectionChanged"
                            ? cause
                            : new SourceUnavailable({
                                stage: "credentials",
                                cause: Redacted.make(cause)
                              })
                      )
                    );
                  settings = yield* Source.parseCredentials(secret).pipe(
                    Effect.mapError(
                      (cause) =>
                        new SourceUnavailable({
                          stage: "credentials",
                          cause: Redacted.make(cause)
                        })
                    )
                  );
                  return settings;
                })
              );
            }
            // Share successful decryption, not a caller's cached interruption, across the revision pool.
            // Recheck capacity after constructing the gate so reservation remains atomic.
            count = 0;
            for (const item of entries)
              if (item.companyId === input.companyId && item.id === current.id) {
                count++;
                if (item.revision === current.credentialRevision) credentials = item.credentials;
              }
            if (count >= limits.maxPerConnection || entries.size >= limits.maxBackends) continue;
            entry = {
              companyId: input.companyId,
              id: current.id,
              revision: current.credentialRevision,
              scope: Scope.makeUnsafe(),
              client: undefined,
              idle: false,
              timer: undefined,
              credentials,
              settings: undefined
            };
            entries.add(entry);
          }
          const reserved = entry;
          const ready = yield* restore(
            Effect.gen(function* () {
              // The caller and the patch's owner, once the call holds its backend.
              yield* input.recheck ?? Effect.void;
              if (reserved.client === undefined) {
                const settings = yield* reserved.credentials;
                reserved.settings = settings;
                // Override the captured context's Scope nearest acquisition, including a hung connect.
                reserved.client = yield* open(settings).pipe(
                  Scope.provide(reserved.scope),
                  Effect.provideContext(dependencies),
                  Effect.mapError(
                    (cause) =>
                      new SourceUnavailable({ stage: "connect", cause: Redacted.make(cause) })
                  )
                );
              }
              // Connection creation and queueing can race a rotation, retarget or disconnect.
              const latest = yield* live(input);
              if (latest.credentialRevision !== reserved.revision)
                return yield* new ConnectionStore.ConnectionChanged({});
              return reserved;
            })
          ).pipe(
            Effect.onExit((exit) => (Exit.isFailure(exit) ? close(reserved) : Effect.void)),
            Effect.catchTags({ ConnectionChanged: () => Effect.void })
          );
          if (ready !== undefined) return ready;
        }
      })
    )
  );
  /** A backend returns to the pool after a call that worked; any failure closes it. */
  const release = (entry: Entry, exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit)
      ? close(entry)
      : Effect.gen(function* () {
          entry.idle = true;
          entry.timer = yield* Effect.sleep(limits.idleMs).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                entry.timer = undefined;
                return close(entry, true);
              })
            ),
            Effect.forkIn(poolScope)
          );
          notify();
        });
  const deadline = () =>
    new Timeout({ milliseconds: limits.deadlineMs, limitId: "integration.deadline" });
  const query = Effect.fn("Postgres.execute")((input: QueryInput) =>
    Effect.acquireUseRelease(
      Effect.interruptible(acquire(input)),
      (entry) => runStatement(nativeTransport(entry.client!), input.text, input.parameters, limits),
      release
    ).pipe(
      Effect.timeoutOrElse({
        duration: limits.deadlineMs,
        orElse: () => Effect.fail(deadline())
      })
    )
  );
  // Checkout through COMMIT runs under the call's one deadline; it answers by whether COMMIT left.
  const write = <A, E extends Runtime.RuntimeError>(
    input: WriteInput,
    check: (result: WriteResult) => Effect.Effect<A, E>
  ) =>
    Effect.suspend(() => {
      const dispatch: Dispatch = { committing: false };
      return Effect.acquireUseRelease(
        Effect.interruptible(acquire(input)).pipe(
          Effect.mapError((error) => WriteFailed.of(error, false))
        ),
        (entry) => runWrite(nativeTransport(entry.client!), input, check, limits, dispatch),
        release
      ).pipe(
        Effect.timeoutOrElse({
          duration: limits.deadlineMs,
          orElse: () =>
            Effect.fail(WriteFailed.of(deadline(), dispatch.committing ? "unknown" : false))
        })
      );
    }).pipe(Effect.withSpan("Postgres.write"));
  return Execution.of({ query, write });
});

export const make = Effect.fn("Postgres.make")(function* (limits: Limits = specLimits) {
  const network = yield* SourceNetwork.SourceNetwork;
  return yield* makeWithClient(
    (settings) =>
      SourceClient.open(settings, "patchy-runtime").pipe(
        Effect.provideService(SourceNetwork.SourceNetwork, network)
      ),
    (settings, client) =>
      SourceClient.cancel(settings, client).pipe(
        Effect.provideService(SourceNetwork.SourceNetwork, network)
      ),
    limits
  );
});
export const layer = Layer.effect(Execution, make()).pipe(Layer.provide(SourceNetwork.layer));
