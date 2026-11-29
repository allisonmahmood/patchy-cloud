import type { IntegrationWire } from "@patchy/api";
import { Binding, Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as DevDoor from "./DevDoor.js";

type Rows<W extends IntegrationWire> = W["operations"][keyof W["operations"]];
export type ReadHandlers<W extends IntegrationWire> = {
  readonly [
    R in Rows<W> as R extends { readonly access: "read" } ? R["op"] : never
  ]: Runtime.JsonHandler;
};
type LiveReadHandlers<W extends IntegrationWire> = {
  readonly [
    R in Rows<W> as R extends { readonly liveDev: true } ? R["op"] : never
  ]: Runtime.JsonHandler;
};
interface Live {
  readonly instance: DevDoor.Instance;
  readonly notDeclared: () => Runtime.RuntimeError;
  /** Pidgeon's public union retains its stricter inner-action result decoder. */
  readonly decode?: (args: unknown, value: unknown) => Option.Option<typeof Schema.Json.Type>;
}
/** The integration's own handler for every read in its table; a missing one doesn't compile. */
interface Fixture<W extends IntegrationWire> {
  readonly fixture: ReadHandlers<W>;
}
const decodeJson = Schema.decodeUnknownOption(Schema.Json);

/** Read registration shared by live forwarding and the integration's existing fixture binding. */
export const readHandlers = Effect.fn("Integrations.readHandlers")(function* <
  const W extends IntegrationWire,
  const O extends Live | Fixture<W>
>(wire: W, options: O) {
  const handlers: Record<string, Runtime.JsonHandler> = {};
  if ("fixture" in options) {
    const fixture: Readonly<Record<string, Runtime.JsonHandler>> = options.fixture;
    for (const row of Object.values(wire.operations)) {
      if (row.access === "read") handlers[row.op] = fixture[row.op]!;
    }
  } else {
    const http = yield* HttpClient.HttpClient;
    for (const row of Object.values(wire.operations)) {
      if (row.access !== "read" || !row.liveDev) continue;
      const decode = Schema.decodeUnknownOption(row.output);
      handlers[row.op] = Runtime.handler(
        {
          kind: "integration",
          access: row.access,
          argsLimitId: row.argsLimitId,
          input: row.guest,
          output: Schema.Json
        },
        Effect.fnUntraced(function* (input) {
          const { connection: alias, ...args } = input;
          const binding = yield* Binding.Binding;
          const declaration = binding.manifest.uses[alias];
          if (
            !Object.hasOwn(binding.manifest.uses, alias) ||
            declaration?.kind !== wire.name ||
            !("id" in declaration) ||
            !("handle" in declaration)
          )
            return yield* Effect.fail(options.notDeclared());
          // `args` are already decoded by `row.guest`, and the instance decodes them again
          // with `wire.input`. A transforming input codec would need encoding before this.
          return yield* DevDoor.read(
            options.instance,
            {
              op: row.op as Parameters<typeof DevDoor.read>[1]["op"],
              connection: {
                id: declaration.id,
                handle: declaration.handle,
                ...(row.revision && "revision" in declaration
                  ? { revision: declaration.revision }
                  : {})
              },
              args
            },
            (value) =>
              options.decode === undefined
                ? Option.flatMap(decode(value), decodeJson)
                : options.decode(args, value)
          ).pipe(Effect.provideService(HttpClient.HttpClient, http));
        })
      );
    }
  }
  return handlers as O extends Fixture<W> ? ReadHandlers<W> : LiveReadHandlers<W>;
});
