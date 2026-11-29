import { createHash } from "node:crypto";
import baseline from "./test/fixtures/integration-wire-main.json" with { type: "json" };
import notionBaseline from "./test/fixtures/notion-wire-76123fa8.json" with { type: "json" };
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { registry } from "@patchy/limits/registry";
import {
  RuntimeRequest,
  RuntimeCall,
  runtimeBodyBounds,
  runtimeBodyLimit,
  runtimeBodyLimitId,
  runtimeByteLimits
} from "./runtime.js";
import { DevRead } from "./devRead.js";
import { integrationWire, type WriteWire } from "./integrationWire.js";
import { attioWire } from "./attio.js";
import { notionWire } from "./notion.js";
import { integrationRows, integrationWires, liveDevRows } from "./integrationWires.js";
import { writeOperations } from "./guest.js";

// Captured from main cae5db57, a clean checkout. Operations added since are left out, so every
// operation main has keeps its exact schema, in main's order.
// Reproduce: node --import tsx --conditions=development packages/api/scripts/capture-integration-wire-baseline.ts <main-checkout>
type Member = Schema.Top & { readonly fields: { readonly op: { readonly literal: string } } };
for (const [name, union] of Object.entries({ RuntimeRequest, RuntimeCall, DevRead })) {
  it(`${name} keeps main's operations byte-identical`, () => {
    const expected = baseline.schemas[name as keyof typeof baseline.schemas];
    const members: ReadonlyArray<Member> = union.members;
    const kept = members.filter((member) => expected.ops.includes(member.fields.op.literal));
    expect(kept.map((member) => member.fields.op.literal)).toEqual(expected.ops);
    const rendered =
      JSON.stringify(
        Schema.toJsonSchemaDocument(Schema.Union(kept).annotate({ identifier: name })),
        null,
        2
      ) + "\n";
    expect(Buffer.byteLength(rendered)).toBe(expected.bytes);
    expect(createHash("sha256").update(rendered).digest("hex")).toBe(expected.sha256);
  });
}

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
  expect(writeOperations).toEqual(
    integrationRows.filter((row) => row.access === "write").map((row) => row.op)
  );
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

// Typechecked with the test suite: neither dev flag may be attached to a write, and a row's
// argument limit is an integration's.
const read = attioWire.operations.listRecords;
const write: WriteWire = { ...read, access: "write", liveDev: undefined, revision: undefined };
integrationWire({
  name: "typecheck",
  label: "Typecheck",
  operations: {
    // @ts-expect-error writes cannot run live in dev
    liveWrite: { ...write, liveDev: true },
    // @ts-expect-error writes cannot forward snapshot revisions
    revisionWrite: { ...write, revision: true },
    // @ts-expect-error the runtime's own limits bound no integration's arguments
    resultBound: { ...read, argsLimitId: "runtime.result.bytes" }
  }
});

it("preserves every Notion input, guest input and result from #1517", () => {
  // Each operation the baseline names still exists unchanged; an operation added since isn't in it.
  const rows = new Map(Object.entries(notionWire.operations));
  for (const [name, hashes] of Object.entries(notionBaseline)) {
    const row = rows.get(name);
    expect(row, name).toBeDefined();
    if (row === undefined) continue;
    for (const field of ["input", "guest", "output"] as const)
      expect(
        createHash("sha256")
          .update(JSON.stringify(Schema.toJsonSchemaDocument(row[field])))
          .digest("hex"),
        `${name}.${field}`
      ).toBe(hashes[field]);
  }
});
