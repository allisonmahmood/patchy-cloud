import {
  encodeRecent,
  decodeRecent,
  mapWireRows,
  type IntegrationWire,
  connectionName
} from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { Binding, Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Access from "./Access.js";
import type * as Call from "./Call.js";
import type * as ConnectionStore from "./ConnectionStore.js";
import { readHandlers } from "./DevReadHandlers.js";
import type * as DevDoor from "./DevDoor.js";

export interface Simulated {
  readonly integration: string;
  readonly viewerId: string;
  readonly connection: string;
  readonly operation: string;
  readonly summary: string;
}
export const handlers = Effect.fn("Integrations.DevHandlers.handlers")(function* <
  W extends IntegrationWire,
  C extends ConnectionStore.Connection,
  K,
  S,
  E,
  R,
  HR,
  Snapshot,
  Plan
>(
  integration: Call.Integration<W, C, K, S, E, R, HR, Snapshot, Plan>,
  options: {
    readonly instance: DevDoor.Instance;
    readonly connections: Readonly<
      Record<string, { readonly declaration: { readonly id: string }; readonly snapshot: Snapshot }>
    >;
    readonly writable: (snapshot: Snapshot) => boolean;
    readonly notDeclared: () => Runtime.RuntimeError;
    readonly simulated: (write: Simulated) => Effect.Effect<void>;
    readonly decode?: (args: unknown, value: unknown) => Option.Option<typeof Schema.Json.Type>;
  }
) {
  const reads = yield* readHandlers(integration.wire, options);
  const cryptography = yield* Cryptography.Cryptography;
  const snapshots = new Map(
    Object.values(options.connections).map(({ declaration, snapshot }) => [
      declaration.id,
      snapshot
    ])
  );
  return mapWireRows<W["operations"], Runtime.JsonHandler>(
    integration.wire.operations,
    (wire, name) => {
      const row = integration.operations[name];
      const simulate = row.simulate;
      // Every write row simulates and no read row does (`Call.Rows`): reads are the read builder's.
      if (simulate === undefined)
        return (reads as Readonly<Record<string, Runtime.JsonHandler>>)[wire.op]!;
      // Checked against the input's type side: the gateway already decoded the arguments.
      const validate = Schema.decodeUnknownEffect(Schema.toType(wire.input));
      return Runtime.handler(
        {
          kind: "integration",
          access: wire.access,
          argsLimitId: wire.argsLimitId,
          input: wire.guest,
          output: Schema.Unknown
        },
        Effect.fnUntraced(function* (write) {
          // The alias only routes the call: `simulate` gets the operation's own input.
          const { connection: alias, ...rest } = write;
          const binding = yield* Binding.Binding;
          const declaration = binding.manifest.uses[alias];
          if (
            !Object.hasOwn(binding.manifest.uses, alias) ||
            declaration?.kind !== integration.wire.name ||
            !("id" in declaration) ||
            !("handle" in declaration)
          )
            return yield* Effect.fail(options.notDeclared());
          if (
            binding.identity === null ||
            binding.principal === null ||
            binding.identity.company.id !== binding.companyId ||
            binding.identity.user.id !== binding.principal.userId
          )
            return yield* new Runtime.AccessDenied({});
          const input = yield* validate(rest).pipe(
            Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
          );
          const fields = { label: integration.wire.label, alias, door: "dev" as const };
          const snapshot = snapshots.get(declaration.id);
          if (snapshot === undefined) return yield* new Access.ConnectionRemoved(fields);
          if (!options.writable(snapshot)) return yield* new Access.ReadOnlyConnection(fields);
          const answer = yield* simulate(snapshot, input).pipe(
            Effect.mapError(row.failure),
            Effect.flatMap((value) =>
              row
                .encode(value)
                .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })))
            ),
            Effect.provideService(Cryptography.Cryptography, cryptography)
          );
          yield* options.simulated({
            integration: integration.wire.name,
            viewerId: binding.identity.user.id,
            connection: connectionName({
              integration: integration.wire.name,
              handle: declaration.handle
            }),
            operation:
              Predicate.hasProperty(input, "operation") && Predicate.isString(input.operation)
                ? input.operation
                : wire.op,
            summary: decodeRecent(encodeRecent(row.recent.parts(write))) || wire.op
          });
          return answer;
        })
      );
    }
  );
});
