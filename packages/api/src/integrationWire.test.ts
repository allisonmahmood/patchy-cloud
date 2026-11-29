import { createHash } from "node:crypto";
import baseline from "./test/fixtures/integration-wire-main.json" with { type: "json" };
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { RuntimeRequest, RuntimeCall } from "./runtime.js";
import { DevRead } from "./devRead.js";

// Captured from main f38df584 before schema edits; verified unchanged on main 37071470.
// Reproduce: node --import tsx --conditions=development packages/api/scripts/capture-integration-wire-baseline.ts <main-checkout>
for (const [name, schema] of Object.entries({ RuntimeRequest, RuntimeCall, DevRead })) {
  it(`${name} is byte-identical to main`, () => {
    // Notion is additive; the previously shipped operations must remain byte-identical.
    const previous = Schema.Union(
      schema.members.filter(
        (member) =>
          !String(
            member.fields.op.ast._tag === "Literal" ? member.fields.op.ast.literal : ""
          ).startsWith("notion.")
      )
    ).annotate({ identifier: name });
    const rendered = JSON.stringify(Schema.toJsonSchemaDocument(previous), null, 2) + "\n";
    const expected = baseline.schemas[name as keyof typeof baseline.schemas];
    expect(Buffer.byteLength(rendered)).toBe(expected.bytes);
    expect(createHash("sha256").update(rendered).digest("hex")).toBe(expected.sha256);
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
  expect(writeOperations).toEqual([
    "pidgeon.write",
    "notion.create",
    "notion.update",
    "notion.trash",
    "notion.restore"
  ]);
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

import notionBaseline from "./test/fixtures/notion-wire-76123fa8.json" with { type: "json" };
import { notionWire } from "./notion.js";
it("preserves every Notion input, guest input and result from #1517", () => {
  for (const [name, row] of Object.entries(notionWire.operations))
    for (const field of ["input", "guest", "output"] as const)
      expect(
        createHash("sha256")
          .update(JSON.stringify(Schema.toJsonSchemaDocument(row[field])))
          .digest("hex")
      ).toBe(notionBaseline[name as keyof typeof notionBaseline][field]);
});
