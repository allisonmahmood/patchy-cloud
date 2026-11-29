import {
  mapWireRows,
  type IntegrationWire,
  type WireCodec,
  type RuntimeBodyLimitId
} from "@patchy/api";
import { Binding, Runtime } from "@patchy/runtime/core";
import type * as Effect from "effect/Effect";

type Runnable<W extends IntegrationWire, R> = {
  readonly [K in keyof W["operations"]]: {
    readonly output: WireCodec;
    readonly run: (
      args: W["operations"][K]["guest"]["Type"]
    ) => Effect.Effect<unknown, Runtime.RuntimeError, R>;
  };
};
type Metadata = Pick<
  Runtime.JsonHandler,
  "resource" | "rowCount" | "bytes" | "connectionId" | "sql"
> & { readonly tracksEffect?: true };

/** Only registration is shared: execution, services and failure projection remain integration-owned. */
export const wireHandlers = <const W extends IntegrationWire, R>(
  wire: W,
  runnable: Runnable<W, R>,
  provide: (
    effect: Effect.Effect<unknown, Runtime.RuntimeError, R>
  ) => Effect.Effect<unknown, Runtime.RuntimeError, Binding.Binding>,
  metadata: (name: keyof W["operations"] & string) => Metadata
) =>
  mapWireRows<W["operations"], Runtime.JsonHandler>(wire.operations, (row, name) => {
    const definition = runnable[name]!;
    return Runtime.handler(
      {
        kind: "integration",
        access: row.access,
        argsLimitId: row.argsLimitId as RuntimeBodyLimitId,
        input: row.guest,
        output: definition.output,
        ...metadata(name)
      },
      (args) => provide(definition.run(args))
    );
  });
