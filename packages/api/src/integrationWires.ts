import * as Schema from "effect/Schema";
import { registry } from "@patchy/limits/registry";
import { postgresWire } from "./postgres.js";
import { posthogWire } from "./posthog.js";
import { pidgeonWire } from "./pidgeon.js";
import { attioWire } from "./attio.js";
import { imapWire } from "./imap.js";
import { notionWire } from "./notion.js";
import { githubWire } from "./github.js";
import {
  wireRuntimeOperations,
  type IntegrationArgsLimitId,
  type IntegrationWire
} from "./integrationWire.js";

/** Ordered to preserve the released runtime and dev-read unions. */
export const integrationWires = [
  postgresWire,
  posthogWire,
  pidgeonWire,
  attioWire,
  imapWire,
  githubWire,
  notionWire
] as const;
type Rows<T> = T extends IntegrationWire ? T["operations"][keyof T["operations"]] : never;
export type IntegrationWireRow = Rows<(typeof integrationWires)[number]>;
export const integrationRows: ReadonlyArray<IntegrationWireRow> = integrationWires.flatMap(
  (table) => Object.values(table.operations) as Array<IntegrationWireRow>
);
export type LiveDevRow = Extract<IntegrationWireRow, { readonly liveDev: true }>;
export const liveDevRows = integrationRows.filter(
  (row): row is LiveDevRow => "liveDev" in row && row.liveDev === true
);
export const liveDevOperations = liveDevRows.map((row) => row.op);
export const writeOperations = integrationRows
  .filter((row) => row.access === "write")
  .map((row) => row.op);
export const integrationArgsLimitIds = [...new Set(integrationRows.map((row) => row.argsLimitId))];
/** The argument limits the tables use, one byte setting each. */
type UsedArgsLimitId = IntegrationWireRow["argsLimitId"];
type IntegrationByteKey<Id extends UsedArgsLimitId> = Id extends `runtime.${infer Name}.bytes`
  ? `${Name}Bytes`
  : never;
const byteKey = <Id extends UsedArgsLimitId>(id: Id) =>
  `${id.slice("runtime.".length, -".bytes".length)}Bytes` as IntegrationByteKey<Id>;
export const integrationLimitGroups = integrationArgsLimitIds.map((limitId) => ({
  key: byteKey(limitId),
  limitId
}));
export const integrationByteLimitIds = Object.fromEntries(
  integrationLimitGroups.map(({ key, limitId }) => [key, limitId])
) as { readonly [Id in UsedArgsLimitId as IntegrationByteKey<Id>]: Id };
export const integrationByteLimits = Object.fromEntries(
  integrationLimitGroups.map(({ key, limitId }) => [key, registry[limitId].default])
) as {
  readonly [K in keyof typeof integrationByteLimitIds]: number;
};
export const integrationRuntimeOperations = Object.assign(
  {},
  ...integrationWires.map((table) => wireRuntimeOperations(table.operations))
) as {
  readonly [R in IntegrationWireRow as R["op"]]: {
    readonly request: Schema.Struct<{
      readonly op: Schema.Literal<R["op"]>;
      readonly args: R["guest"];
    }>;
    readonly response: R["output"];
    readonly kind: "integration";
  };
};
export const integrationLabels = Object.fromEntries(
  integrationWires.flatMap((table) =>
    Object.values(table.operations).map((row) => [row.op, table.label])
  )
);
const rowsByOp = new Map<string, IntegrationWireRow>(integrationRows.map((row) => [row.op, row]));
/**
 * The limit on an operation's arguments, if it is an integration's. The shell bounds a call before
 * it checks the operation exists, and released shells bounded by prefix, so an unknown name under
 * an integration's prefix keeps that integration's limit and is refused exactly as before.
 */
export const integrationBodyLimitId = (op: string): IntegrationArgsLimitId | undefined => {
  const exact = rowsByOp.get(op);
  if (exact !== undefined) return exact.argsLimitId;
  const table = integrationWires.find((table) => op.startsWith(`${table.name}.`));
  return table === undefined
    ? undefined
    : integrationRows.find((row) => row.op.startsWith(`${table.name}.`))!.argsLimitId;
};
