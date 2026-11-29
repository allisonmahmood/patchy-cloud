import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { RuntimeRequest, RuntimeCall } from "./runtime.js";
import { DevRead } from "./devRead.js";

// Captured from main f38df584 before schema edits; verified unchanged on main 37071470.
// Reproduce: node --import tsx --conditions=development packages/api/scripts/capture-integration-wire-baseline.ts <main-checkout>
for (const [name, schema] of Object.entries({ RuntimeRequest, RuntimeCall, DevRead })) {
  it(`${name} is byte-identical to main`, () => {
    const before = readFileSync(
      new URL(`./test/fixtures/integration-wire-main/1565-main-${name}.json`, import.meta.url),
      "utf8"
    );
    expect(JSON.stringify(Schema.toJsonSchemaDocument(schema), null, 2) + "\n").toBe(before);
  });
}

import { integrationWire, type WriteWire } from "./integrationWire.js";
import { attioWire } from "./attio.js";
import {
  integrationRows,
  integrationWires,
  liveDevRows,
  writeOperations
} from "./integrationWires.js";
import {
  runtimeBodyBounds,
  runtimeBodyLimit,
  runtimeBodyLimitId,
  runtimeByteLimits
} from "./runtime.js";
import { registry } from "@patchy/limits/registry";

it("every integration's shell bound comes from its row, including unknown prefixed names", () => {
  for (const row of integrationRows) {
    expect(runtimeBodyLimitId(row.op)).toBe(row.argsLimitId);
    expect(runtimeBodyLimit(row.op)).toBe(registry[row.argsLimitId].default);
  }
  for (const table of integrationWires) {
    const row = integrationRows.find((row) => row.op.startsWith(`${table.name}.`))!;
    expect(runtimeBodyLimitId(`${table.name}.unknown`)).toBe(row.argsLimitId);
    expect(runtimeBodyLimit(`${table.name}.unknown`)).toBe(registry[row.argsLimitId].default);
  }
  expect(liveDevRows.every((row) => row.access === "read")).toBe(true);
  expect(writeOperations).toEqual(["pidgeon.write"]);
});

it("widest-body attribution preserves the released tie order", () => {
  const bounds = runtimeBodyBounds({
    ...runtimeByteLimits,
    callBytes: 0,
    rowBytes: 20_000_000,
    batchBytes: 20_000_000,
    serverArgsBytes: 20_000_000
  });
  expect(
    bounds.reduce((largest, next) => (next.maxBytes > largest.maxBytes ? next : largest)).limitId
  ).toBe("runtime.batch.bytes");
});

// Typechecked with the test suite: neither dev flag may be attached to a write.
const read = attioWire.operations.listRecords;
const write: WriteWire = { ...read, access: "write", liveDev: undefined, revision: undefined };
integrationWire({
  name: "typecheck",
  label: "Typecheck",
  operations: {
    // @ts-expect-error writes cannot run live in dev
    liveWrite: { ...write, liveDev: true },
    // @ts-expect-error writes cannot forward snapshot revisions
    revisionWrite: { ...write, revision: true }
  }
});
