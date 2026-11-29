import { assert, it } from "@effect/vitest";
import { postgresWire } from "@patchy/api";
import type { Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { readHandlers } from "./DevReadHandlers.js";

const handler: Runtime.JsonHandler = {
  kind: "integration",
  access: "read",
  argsLimitId: "runtime.postgres.bytes",
  run: () => Effect.succeed(null)
};

it.effect("a fixture registers its handler for every read in the table", () =>
  Effect.gen(function* () {
    const fixture = {
      "postgres.list": handler,
      "postgres.get": handler,
      "postgres.getMany": handler,
      "postgres.query": handler
    };
    const handlers = yield* readHandlers(postgresWire, { fixture });
    assert.deepStrictEqual(
      Object.keys(handlers).toSorted(),
      Object.values(postgresWire.operations)
        .map((row) => row.op)
        .toSorted()
    );
  }).pipe(Effect.provide(FetchHttpClient.layer))
);

// Typechecked with the test suite: a fixture missing one of the table's reads doesn't compile.
export const missingRead = () =>
  readHandlers(postgresWire, {
    // @ts-expect-error postgres.query has no handler
    fixture: { "postgres.list": handler, "postgres.get": handler, "postgres.getMany": handler }
  });
