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
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Call from "../Call.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as Reads from "./Reads.js";
import type { Send } from "./Reads.js";
import * as DevHandlers from "../DevHandlers.js";
import type * as DevDoor from "../DevDoor.js";
import { type DeclarationMetadata } from "@patchy/api";
import * as Source from "./Source.js";
import * as Writes from "./Writes.js";
import { target } from "./Registration.js";
import type * as Facets from "../IntegrationFacets.js";

export const wire = notionWire;
type Connection = typeof ConnectionStore.NotionConnection.Type;
type Credentials = Effect.Success<ReturnType<typeof Source.parseCredentials>>;
type Failure = Source.Refusal | Runtime.RuntimeError;
/** A planned call, run with the held sender and its deadline, which a list's completion keeps to. */
type Plan = (send: Send, deadline: number) => Effect.Effect<unknown, Source.Refusal>;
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
const label = (value: unknown): string | null =>
  typeof value === "string" && /^[\p{L}\p{N}_ -]{1,80}$/u.test(value) ? value : null;
const isId = Schema.is(NotionWriteId);
/**
 * A call's Recent calls line: its operation, then the data source, row id and property names it
 * named, each checked on its own; never a value, filter value or search text.
 */
export const recent = (name: NotionRead | NotionWrite): Call.Recent => ({
  parts: (args) => {
    if (!Predicate.isObject(args) || name === "search" || name === "listPeople") return [name];
    const properties = new Set<string>();
    for (const values of [args.properties, args.eq, args.contains])
      if (Predicate.isObject(values)) for (const key of Object.keys(values)) properties.add(key);
    for (const field of [args.range, args.orderBy])
      if (Predicate.isObject(field) && typeof field.property === "string")
        properties.add(field.property);
    if (Array.isArray(args.select))
      for (const key of args.select) if (typeof key === "string") properties.add(key);
    return [
      name,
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
type Operation = keyof typeof wire.operations;
type Inputs = { readonly [N in Operation]: (typeof wire.operations)[N]["input"]["Type"] };
type Rows = Call.Rows<
  typeof wire,
  Connection,
  Credentials,
  Send,
  Failure,
  never,
  NotionSnapshot,
  Plan
>;
type Planner<N extends Operation> = (
  snapshot: NotionSnapshot,
  input: Inputs[N]
) => Effect.Effect<Plan, Failure>;
const row = <N extends Operation>(
  name: N,
  plan: Planner<N>
): Call.Row<Connection, Credentials, Send, Inputs[N], Failure, never, Plan> =>
  Call.read({
    output: wire.operations[name].output,
    plan: (stored, input) =>
      stored.integration === "notion"
        ? plan(stored.snapshot, input)
        : Effect.fail(new Runtime.InvalidRequest({})),
    run: (held, _input, context, execute) => execute(held.session, context.deadline),
    failure,
    recent: recent(name)
  });
const write = <N extends NotionWrite>(name: N, plan: Planner<N>) => ({
  ...row(name, plan),
  simulate: (snapshot: NotionSnapshot, input: Inputs[N]) =>
    Effect.gen(function* () {
      yield* plan(snapshot, simulatedInput(snapshot, input));
      if (name === "create")
        return { id: `dev_${yield* (yield* Cryptography.Cryptography).randomUUID}`, url: "" };
      if (!("id" in input)) return yield* new Runtime.InvalidRequest({});
      return name === "update" ? { id: input.id } : { id: input.id, inTrash: name === "trash" };
    })
});
export const operations: Rows = {
  listRows: row("listRows", Reads.planList),
  getRow: row("getRow", Reads.planGet),
  markdown: row("markdown", Reads.planMarkdown),
  search: row("search", Reads.planSearch),
  listPeople: row("listPeople", Reads.planPeople),
  create: write("create", Writes.planCreate),
  update: write("update", Writes.planUpdate),
  trash: write("trash", Writes.planTrash),
  restore: write("restore", Writes.planRestore)
};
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
  target,
  writable: (connection) => connection.display.access === "write",
  parseCredentials: (secret) => Source.parseCredentials(secret).pipe(Effect.mapError(failure)),
  // The slot is the bot's, since Notion rate-limits each bot.
  ...Call.slotted<Connection, Credentials, Send, Runtime.RuntimeError, Source.Source>(
    (display) => display.botId,
    Effect.gen(function* () {
      const source = yield* Source.Source;
      // Live dev reads carry no Binding. Only a published write marks its dispatch, and only
      // published calls write.
      const binding = yield* Effect.serviceOption(Binding.Binding);
      const budget = { remaining: yield* ContractLimits.get("notion.response.bytes") };
      return {
        withSlot: (place, until) => (effect) =>
          source
            .withSlot(
              place,
              until
            )(effect)
            .pipe(Effect.mapError((error) => (isRefusal(error) ? failure(error) : error))),
        session: (admitted, deadline): Send => {
          const send = (request: HttpClientRequest.HttpClientRequest, mutation?: true) =>
            Effect.gen(function* () {
              const credentials = yield* admitted.credentials;
              return yield* source.send(Redacted.make(credentials.key), request, {
                deadline,
                budget,
                ...(mutation === true && Option.isSome(binding)
                  ? {
                      dispatch: (attempt: Effect.Effect<unknown, Source.Refusal>) =>
                        WriteDispatch.once(attempt, { decided: Source.decided }).pipe(
                          Effect.provideService(Binding.Binding, binding.value)
                        )
                    }
                  : {})
              });
            }).pipe(
              Effect.mapError((error) =>
                isRefusal(error)
                  ? error
                  : new Source.Refusal({ code: "source_unavailable", cause: Redacted.make(error) })
              )
            );
          return Object.assign(send, { budget });
        }
      };
    })
  )
};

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

export type Facet = Facets.Satisfies<Facets.Operations, typeof import("./Operations.js")>;
