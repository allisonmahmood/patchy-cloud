import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { handlerValueCheck } from "./handlerValueCheck.js";
import type { HandlerSchema } from "./handlers.js";
import { handlerValueSchema } from "./schemas.js";
import { TableRow } from "./runtime.js";

const kinds = ["text", "integer", "number", "boolean", "timestamp", "json"] as const;
// One table for each column kind, required and optional, so every column meets every value.
const columns = [
  ...kinds.map((kind) => ({ kind })),
  { kind: "member" as const },
  { kind: "ref" as const, table: "leads" }
];
const tables = Object.fromEntries(
  columns.flatMap((column) =>
    [column, { ...column, optional: true }].map((definition, index) => [
      `${column.kind}${index}`,
      { description: "One column.", columns: { a: definition }, indexes: {} }
    ])
  )
);
const scalars: readonly unknown[] = [
  null,
  true,
  false,
  0,
  -0,
  1,
  -1,
  1.5,
  2147483647,
  2147483648,
  -2147483648,
  -2147483649,
  1e21,
  "",
  "a",
  "open",
  "né 🙂",
  "nul\u0000",
  "\ud800",
  "x\udc00y",
  "2026-12-28T02:13:39.788356Z",
  "2026-12-28T02:13:39Z",
  "2026-12-28T02:13:39.7883561Z",
  "2026-12-28T02:13:39+15:59",
  "2026-12-28T02:13:39",
  "2026-12-28 02:13:39Z",
  "2024-02-29T00:00:00Z",
  "2026-02-29T00:00:00Z",
  "1900-02-29T00:00:00Z",
  "2000-02-29T00:00:00Z",
  "2026-04-31T00:00:00Z",
  "2026-12-31T23:59:59Z",
  "2026-13-01T00:00:00Z",
  "2026-01-00T00:00:00Z",
  "0000-01-01T00:00:00Z",
  "0001-01-01T00:00:00Z",
  "f".repeat(64),
  { token: "t", size: 1, contentType: "text/plain" }
];
const shapes = (value: unknown): readonly unknown[] => [
  value,
  [],
  [value],
  ["a", value],
  {},
  { a: value },
  { a: value, b: 1 },
  { b: value },
  { a: [value] },
  { [String(value)]: value }
];
const stamp = "2026-12-28T02:13:39.788356Z";
const rows = (value: unknown): readonly unknown[] => {
  const missing = { id: "row_1", createdAt: stamp, updatedAt: stamp };
  const row = { ...missing, a: value };
  return [
    row,
    missing,
    { ...row, extra: 1 },
    { ...row, id: value },
    { ...row, createdAt: value },
    { ...row, updatedAt: value }
  ];
};
const nested = (inner: HandlerSchema): readonly HandlerSchema[] => [
  inner,
  { kind: "array", element: inner },
  { kind: "nullable", value: inner },
  { kind: "object", fields: { a: inner } },
  { kind: "object", fields: { a: { ...inner, optional: true } } },
  { kind: "object", fields: { a: { ...inner, optional: true }, b: { kind: "integer" } } },
  { kind: "object", fields: { a: { kind: "array", element: { kind: "nullable", value: inner } } } }
];
const leaves: readonly HandlerSchema[] = [
  ...kinds.map((kind) => ({ kind })),
  { kind: "enum", values: ["open", "a"] },
  { kind: "fileHandle" },
  { kind: "upload" },
  { kind: "object", fields: {} }
];

const agree = (
  descriptors: readonly HandlerSchema[],
  values: readonly unknown[],
  schemaDecides: (descriptor: HandlerSchema) => boolean
) => {
  const seen = { yes: 0, no: 0 };
  for (const descriptor of descriptors) {
    const check = handlerValueCheck(descriptor, tables);
    const decode = Schema.decodeUnknownExit(handlerValueSchema(descriptor, tables), {
      onExcessProperty: "error"
    });
    for (const value of values) {
      const allowed = Exit.isSuccess(decode(value));
      const passed = check(value);
      seen[allowed ? "yes" : "no"]++;
      if (passed === allowed || (allowed && schemaDecides(descriptor))) continue;
      expect.fail(
        `${JSON.stringify(descriptor)} on ${JSON.stringify(value)}: schema ${allowed}, check ${passed}`
      );
    }
  }
  return seen;
};
// The check always refuses these, so the schema answers. It takes any value but null for an object
// with no fields.
const leftToSchema = (descriptor: HandlerSchema) =>
  /"(fileHandle|upload)"|"fields":\{\}/.test(JSON.stringify(descriptor));

it("agrees with the schema on every value shape", () => {
  const values = scalars.flatMap(shapes);
  const seen = agree(leaves.flatMap(nested), values, leftToSchema);
  expect(Math.min(seen.yes, seen.no)).toBeGreaterThan(1000);
});

it("agrees with the schema on rows, column by column", () => {
  const values = [...scalars, ...scalars.flatMap(shapes)].flatMap(rows);
  const seen = agree(
    Object.keys(tables).map((table) => ({ kind: "row", table })),
    values,
    () => false
  );
  expect(Math.min(seen.yes, seen.no)).toBeGreaterThan(1000);
});

it("a table row admits the JSON objects its wire record does", () => {
  const whole = Schema.decodeUnknownExit(TableRow);
  const record = Schema.decodeUnknownExit(Schema.Record(Schema.String, Schema.Json));
  const deep = { a: { b: [1, { c: undefined }] } };
  for (const value of [...scalars.flatMap(shapes), undefined, { a: undefined }, { a: NaN }, deep])
    expect([value, Exit.isSuccess(whole(value))]).toEqual([value, Exit.isSuccess(record(value))]);
});
