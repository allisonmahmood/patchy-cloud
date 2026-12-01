import * as Schema from "effect/Schema";
import type { LimitId } from "@patchy/limits/registry";

export type WireCodec = Schema.Top & Schema.Codec<unknown, unknown, never, never>;
/** A patch's arguments: the operation's input and the alias of the connection it declared. */
export type GuestCodec = Schema.Top &
  Schema.Codec<{ readonly connection: string }, unknown, never, never>;
/** A limit on one integration's JSON arguments: any `runtime.<name>.bytes` but the runtime's own. */
export type IntegrationArgsLimitId = Exclude<
  Extract<LimitId, `runtime.${string}.bytes`>,
  | "runtime.call.bytes"
  | "runtime.row.bytes"
  | "runtime.batch.bytes"
  | "runtime.result.bytes"
  | "runtime.file.bytes"
>;
interface WireBase {
  readonly op: string;
  readonly input: WireCodec;
  readonly guest: GuestCodec;
  readonly output: WireCodec;
  readonly argsLimitId: IntegrationArgsLimitId;
}
export interface ReadWire extends WireBase {
  readonly access: "read";
  readonly liveDev?: true;
  readonly revision?: true;
}
export interface WriteWire extends WireBase {
  readonly access: "write";
  readonly liveDev?: never;
  readonly revision?: never;
}
export type WireRow = ReadWire | WriteWire;
export interface IntegrationWire {
  readonly name: string;
  readonly label: string;
  readonly operations: Readonly<Record<string, WireRow>>;
}
export const integrationWire = <
  const Name extends string,
  const Ops extends Readonly<Record<string, WireRow>>
>(table: {
  readonly name: Name;
  readonly label: string;
  readonly operations: Ops;
}) => table;

type RuntimeOperations<Ops extends Readonly<Record<string, WireRow>>> = {
  readonly [K in keyof Ops as Ops[K]["op"]]: {
    readonly request: Schema.Struct<{
      readonly op: Schema.Literal<Ops[K]["op"]>;
      readonly args: Ops[K]["guest"];
    }>;
    readonly response: Ops[K]["output"];
    readonly kind: "integration";
  };
};
export const wireRuntimeOperations = <const Ops extends Readonly<Record<string, WireRow>>>(
  operations: Ops
): RuntimeOperations<Ops> =>
  Object.fromEntries(
    Object.values(operations).map((row) => [
      row.op,
      {
        request: Schema.Struct({ op: Schema.Literal(row.op), args: row.guest }),
        response: row.output,
        kind: "integration"
      }
    ])
  ) as RuntimeOperations<Ops>;

/** The wire owns enumeration; the integration supplies behavior for each local key. */
export const mapWireRows = <const Ops extends Readonly<Record<string, WireRow>>, A>(
  operations: Ops,
  make: (row: Ops[keyof Ops], name: keyof Ops & string) => A
): { readonly [K in keyof Ops as Ops[K]["op"]]: A } =>
  Object.fromEntries(
    Object.entries(operations).map(([name, row]) => [row.op, make(row as Ops[keyof Ops], name)])
  ) as {
    readonly [K in keyof Ops as Ops[K]["op"]]: A;
  };
