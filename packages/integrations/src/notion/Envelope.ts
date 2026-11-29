import { integrationWire, notionWrites, type NotionSnapshot, type NotionWrite } from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { Binding, Runtime, WriteDispatch } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Call from "../Call.js";
import * as ConnectionStore from "../ConnectionStore.js";
import type { Send } from "./Reads.js";
import * as Source from "./Source.js";
import * as Writes from "./Writes.js";

const rowWire = <T extends (typeof notionWrites)[NotionWrite]>(row: T) => ({
  ...row,
  access: "write" as const,
  argsLimitId: "runtime.notion.bytes" as const
});
export const wire = integrationWire({
  name: "notion",
  label: "Notion",
  operations: {
    create: rowWire(notionWrites.create),
    update: rowWire(notionWrites.update),
    trash: rowWire(notionWrites.trash),
    restore: rowWire(notionWrites.restore)
  }
});
type Connection = typeof ConnectionStore.NotionConnection.Type;
type Credentials = Effect.Success<ReturnType<typeof Source.parseCredentials>>;
type Failure = Source.Refusal | Runtime.RuntimeError;
type Plan = (send: Send) => Effect.Effect<unknown, Source.Refusal>;
const isRefusal = Schema.is(Source.Refusal);
export const failure = (error: Failure): Runtime.RuntimeError => {
  if (!isRefusal(error)) return error;
  const { code, dataSource, property, knownOptions, rowId, retryAfterSeconds } = error;
  if (
    code === "invalid_credentials" ||
    code === "notion_not_workspace_key" ||
    code === "notion_other_workspace"
  )
    return new Runtime.SourceUnavailable({ cause: error });
  const details = {
    ...(dataSource === undefined ? {} : { dataSource }),
    ...(property === undefined ? {} : { property }),
    ...(knownOptions === undefined ? {} : { knownOptions }),
    ...(rowId === undefined ? {} : { rowId })
  };
  return {
    code,
    status: error.status,
    message: error.message,
    details,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds })
  };
};
const decided = (error: Source.Refusal) =>
  !["source_unavailable", "timeout", "too_large", "shape_mismatch", "unknown_outcome"].includes(
    error.code
  ) ||
  (error.upstreamStatus !== undefined && error.upstreamStatus >= 300 && error.upstreamStatus < 500);
const plans = {
  create: Writes.planCreate,
  update: Writes.planUpdate,
  trash: Writes.planTrash,
  restore: Writes.planRestore
};
const operations: Call.Rows<
  typeof wire,
  Connection,
  Credentials,
  Send,
  Failure,
  never,
  NotionSnapshot,
  Plan
> = {
  create: makeRow("create"),
  update: makeRow("update"),
  trash: makeRow("trash"),
  restore: makeRow("restore")
};
function makeRow<P extends NotionWrite>(
  name: P
): Call.Rows<typeof wire, Connection, Credentials, Send, Failure, never, NotionSnapshot, Plan>[P] {
  const entry = wire.operations[name];
  const plan = plans[name] as (
    snapshot: NotionSnapshot,
    input: typeof entry.input.Type
  ) => Effect.Effect<Plan, Failure>;
  return Call.write({
    input: entry.input,
    output: entry.output,
    errors: Schema.Unknown,
    plan: (stored, input) =>
      stored.integration === "notion"
        ? plan(stored.snapshot, input)
        : Effect.fail(new Runtime.InvalidRequest({})),
    run: (held, _input, _context, execute) => execute(held.session),
    failure,
    recent: { parts: () => [entry.op], rows: () => null },
    simulate: (snapshot, input) =>
      Effect.gen(function* () {
        yield* plan(snapshot, input);
        if (name === "create")
          return { id: `dev_${yield* (yield* Cryptography.Cryptography).randomUUID}`, url: "" };
        if (!("id" in input)) return yield* new Runtime.InvalidRequest({});
        return name === "update" ? { id: input.id } : { id: input.id, inTrash: name === "trash" };
      })
  });
}
export const integration: Call.Integration<
  typeof wire,
  Connection,
  Credentials,
  Send,
  Failure,
  never,
  Source.Source | Binding.Binding,
  NotionSnapshot,
  Plan
> = {
  wire,
  operations,
  target: (display) => display.workspace.id,
  place: (display) => display.botId,
  writable: (connection) => connection.display.access === "write",
  parseCredentials: (secret) => Source.parseCredentials(secret).pipe(Effect.mapError(failure)),
  hold: Effect.fnUntraced(function* (first, deadline, admit, use) {
    const source = yield* Source.Source;
    const binding = yield* Binding.Binding;
    const hold = Call.slotted<Connection, Credentials, Send, Runtime.RuntimeError>(
      (place, until) => (effect) =>
        source
          .withSlot(
            place,
            until
          )(effect)
          .pipe(Effect.mapError((error) => (isRefusal(error) ? failure(error) : error))),
      (connection) => connection.display.botId,
      (admitted) => (request) =>
        Effect.gen(function* () {
          const credentials = yield* admitted.credentials;
          return yield* source.send(Redacted.make(credentials.key), request, {
            deadline,
            ...(request.method === "GET"
              ? {}
              : {
                  dispatch: (attempt: Effect.Effect<unknown, Source.Refusal>) =>
                    WriteDispatch.once(attempt, { decided }).pipe(
                      Effect.provideService(Binding.Binding, binding)
                    )
                })
          });
        }).pipe(
          Effect.mapError((error) =>
            isRefusal(error)
              ? error
              : new Source.Refusal({ code: "source_unavailable", cause: Redacted.make(error) })
          )
        )
    );
    return yield* hold(first, deadline, admit, use);
  })
};
