import { AttioSnapshot } from "@patchy/api";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { defineIntegration, type ReachItem } from "../definition.js";
import { generate } from "./Generate.js";
import { operations, callDefinition } from "./Operations.js";
import * as Source from "./Source.js";

const metadata = {
  schema: AttioSnapshot,
  discover: Effect.fn("Attio.metadata.discover")(function* (credentials: Source.Credentials) {
    const source = yield* Source.Source;
    return (yield* source.inspect(Redacted.make(credentials.key))).snapshot;
  })
};

const reaches = (snapshot: AttioSnapshot): ReadonlyArray<ReachItem> => [
  ...snapshot.objects.map(({ id, name }) => ({ id: `object:${id}`, name: `${name} (object)` })),
  ...snapshot.lists.map(({ id, name }) => ({ id: `list:${id}`, name: `${name} (list)` }))
];

// Keep declaration emission pointed at the operation module's public types.
export const attio: typeof callDefinition & {
  readonly name: "attio";
  readonly modes: readonly ["company"];
  readonly credentials: typeof Source.Credentials;
  readonly metadata?: typeof metadata;
  readonly reaches: typeof reaches;
  readonly operations: typeof operations;
  readonly generate: typeof generate;
} = defineIntegration({
  ...callDefinition,
  name: "attio",
  modes: ["company"],
  credentials: Source.Credentials,
  metadata,
  reaches,
  operations,
  generate
});
