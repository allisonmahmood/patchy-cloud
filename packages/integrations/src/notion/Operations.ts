import {
  NotionWriteId,
  notionWire,
  type NotionSnapshot,
  type NotionWrite,
  type NotionRead
} from "@patchy/api";
import { ContractLimits } from "@patchy/limits";
import { Cryptography } from "@patchy/core";
import { Binding, Runtime, WriteDispatch } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Call from "../Call.js";
import * as ConnectionStore from "../ConnectionStore.js";
import { type Send, planList, planGet, planMarkdown, planSearch, planPeople } from "./Reads.js";
import * as Reads from "./Reads.js";
import * as DevHandlers from "../DevHandlers.js";
import type * as DevDoor from "../DevDoor.js";
import { type DeclarationMetadata } from "@patchy/api";
import * as Source from "./Source.js";
import * as Writes from "./Writes.js";

export const wire = notionWire;
type Connection = typeof ConnectionStore.NotionConnection.Type;
type Credentials = Effect.Success<ReturnType<typeof Source.parseCredentials>>;
type Failure = Source.Refusal | Runtime.RuntimeError;
type Plan = (send: Send) => Effect.Effect<unknown, Source.Refusal>;
const isRefusal = Schema.is(Source.Refusal);
export const failure = (error: Failure): Runtime.RuntimeError => {
  if (!isRefusal(error)) return error;
  const { code, dataSource, property, knownOptions, rowId, retryAfterSeconds } = error;
  if (
    code === "notion_key_refused" ||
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
const label = (value: unknown): string | null =>
  typeof value === "string" && /^[\p{L}\p{N}_ -]{1,80}$/u.test(value) ? value : null;
const isId = Schema.is(NotionWriteId);
export const recent = (name: NotionRead | NotionWrite): Call.Recent => ({
  parts: (args) => {
    if (!Predicate.isObject(args)) return [];
    if (name === "search" || name === "listPeople") return [];
    const properties = new Set<string>();
    for (const values of [args.properties, args.eq, args.contains])
      if (Predicate.isObject(values)) for (const key of Object.keys(values)) properties.add(key);
    for (const field of [args.range, args.orderBy])
      if (Predicate.isObject(field) && typeof field.property === "string")
        properties.add(field.property);
    if (Array.isArray(args.select))
      for (const key of args.select) if (typeof key === "string") properties.add(key);
    return [
      label(args.source),
      isId(args.id) ? args.id : null,
      ...[...properties].slice(0, 8).map(label)
    ];
  },
  rows: (value) =>
    name === "listRows" || name === "search" || name === "listPeople"
      ? Predicate.isObject(value) &&
        Array.isArray(
          value[name === "listRows" ? "rows" : name === "search" ? "results" : "people"]
        )
        ? (
            value[
              name === "listRows" ? "rows" : name === "search" ? "results" : "people"
            ] as unknown[]
          ).length
        : null
      : value === null
        ? 0
        : 1
});
const simulatedInput = <I>(snapshot: NotionSnapshot, input: I): I => {
  if (!Predicate.isObject(input)) return input;
  const live = (id: unknown) =>
    typeof id === "string" && id.startsWith("dev_") ? id.slice(4) : id;
  const relations = new Set(
    snapshot.dataSources
      .find((source) => source.key === input.source)
      ?.properties.filter((property) => property.type === "relation")
      .map((property) => property.name)
  );
  return {
    ...input,
    ...("id" in input ? { id: live(input.id) } : {}),
    ...("properties" in input && Predicate.isObject(input.properties)
      ? {
          properties: Object.fromEntries(
            Object.entries(input.properties).map(([key, value]) => [
              key,
              relations.has(key) && Array.isArray(value) ? value.map(live) : value
            ])
          )
        }
      : {})
  };
};
function readRow<N extends NotionRead, I, A>(
  name: N,
  plan: Reads.Plan<I, A>
): Call.Row<Connection, Credentials, Send, I, Failure, never, Plan> {
  return Call.read<Connection, Credentials, Send, I, Failure, never, Plan>({
    output: wire.operations[name].output,
    plan: (stored, input) =>
      stored.integration === "notion"
        ? plan(stored.snapshot, input)
        : Effect.fail(new Runtime.InvalidRequest({})),
    run: (held, _input, _context, execute) => execute(held.session),
    failure,
    recent: recent(name)
  });
}
export const operations: Call.Rows<
  typeof wire,
  Connection,
  Credentials,
  Send,
  Failure,
  never,
  NotionSnapshot,
  Plan
> = {
  listRows: readRow("listRows", planList),
  getRow: readRow("getRow", planGet),
  markdown: readRow("markdown", planMarkdown),
  search: readRow("search", planSearch),
  listPeople: readRow("listPeople", planPeople),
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
    output: entry.output,
    plan: (stored, input) =>
      stored.integration === "notion"
        ? plan(stored.snapshot, input)
        : Effect.fail(new Runtime.InvalidRequest({})),
    run: (held, _input, _context, execute) => execute(held.session),
    failure,
    recent: recent(name),
    simulate: (snapshot, input) =>
      Effect.gen(function* () {
        yield* plan(snapshot, simulatedInput(snapshot, input));
        if (name === "create")
          return { id: `dev_${yield* (yield* Cryptography.Cryptography).randomUUID}`, url: "" };
        if (!("id" in input)) return yield* new Runtime.InvalidRequest({});
        return name === "update" ? { id: input.id } : { id: input.id, inTrash: name === "trash" };
      })
  });
}
export const callDefinition: Call.Integration<
  typeof wire,
  Connection,
  Credentials,
  Send,
  Failure,
  never,
  Source.Source,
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
    const binding = yield* Effect.serviceOption(Binding.Binding);
    const budget = { remaining: yield* ContractLimits.get("notion.response.bytes") };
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
            budget,
            ...(request.method === "GET" || (request.method === "POST" && request.url !== "/pages")
              ? {}
              : {
                  dispatch: (attempt: Effect.Effect<unknown, Source.Refusal>) =>
                    WriteDispatch.once(attempt, { decided }).pipe(
                      Effect.provideService(Binding.Binding, Option.getOrThrow(binding))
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

export const integration = callDefinition;
export class ConnectionNotDeclared extends Schema.TaggedError<ConnectionNotDeclared>()(
  "NotionConnectionNotDeclared",
  {}
) {
  readonly code = "connection_not_declared" as const;
  readonly status = 400;
  override get message() {
    return "This Notion connection is not declared by this version.";
  }
}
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
export const devHandlers = Effect.fn("Notion.devHandlers")(function* (
  instance: DevDoor.Instance,
  connections: (typeof DeclarationMetadata.Type)["notion"],
  simulated: (write: DevHandlers.Simulated) => Effect.Effect<void>
) {
  return yield* DevHandlers.handlers(callDefinition, {
    instance,
    connections,
    simulated,
    writable: (snapshot) => snapshot.access === "write",
    notDeclared: () => new ConnectionNotDeclared({})
  });
});
