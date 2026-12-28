import { expect, it } from "vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { copyDescriptor, descriptorProblem } from "./handlerCheck.js";
import { HandlerDescriptor } from "./handlers.js";

const decode = Schema.decodeUnknownExit(HandlerDescriptor, { onExcessProperty: "error" });
const text = { kind: "text" };
const nodes: readonly unknown[] = [
  ...[
    "text",
    "integer",
    "number",
    "boolean",
    "timestamp",
    "json",
    "fileHandle",
    "upload",
    "nope"
  ].map((kind) => ({ kind })),
  { kind: "enum", values: ["a", "b"] },
  { kind: "enum", values: ["a", "a"] },
  { kind: "enum", values: [] },
  { kind: "enum", values: [1] },
  { kind: "enum", values: Array(1) },
  { kind: "row", table: "leads" },
  { kind: "row", table: "Leads" },
  { kind: "row" },
  Object.create({ kind: "text", optional: true }),
  Object.assign(Object.create({ optional: true, description: "Inherited." }), { kind: "text" }),
  { kind: "enum", values: Object.assign(["a", "b"], { toJSON: () => ["c"] }) },
  { kind: "enum", values: Object.assign(["a", "b"], { [Symbol.iterator]: () => ["c"].values() }) },
  { kind: "text", fields: {} },
  { kind: "__proto__" },
  { kind: "toString" },
  null,
  "text",
  [],
  {}
];
const marks: readonly object[] = [
  {},
  { optional: true },
  { optional: false },
  { optional: undefined },
  { description: "What it is." },
  { description: 1 },
  { default: "x" },
  { default: undefined },
  { extra: 1 }
];
const wrapped = (node: unknown): readonly unknown[] => [
  node,
  { kind: "array", element: node },
  { kind: "nullable", value: node },
  { kind: "object", fields: { a: node } },
  { kind: "object", fields: { "": node } },
  { kind: "array", element: { kind: "object", fields: { a: { kind: "nullable", value: node } } } }
];

it("a handler's plain check agrees with its schema, and keeps the same contract", () => {
  const every = nodes.flatMap((node) =>
    marks.flatMap((mark) =>
      wrapped(
        typeof node === "object" && node !== null && !Array.isArray(node)
          ? { ...node, ...mark }
          : node
      )
    )
  );
  const base = { kind: "query", args: {}, result: text };
  const odd = [
    undefined,
    null,
    true,
    false,
    "",
    "query",
    "action",
    1,
    [],
    [""],
    ["a"],
    Array(1),
    {},
    text
  ];
  const values: unknown[] = [
    ...every.flatMap((node) =>
      [
        { kind: "query" },
        { kind: "mutation" },
        { kind: "action" },
        { kind: "query", agentTool: true }
      ].flatMap((handler) => [
        { ...handler, args: { a: node }, result: text },
        { ...handler, args: {}, result: node }
      ])
    ),
    ...[
      base,
      {
        kind: "action",
        readOnly: true,
        description: "Finds leads.",
        args: { ids: { kind: "array", element: text, optional: true } },
        result: { kind: "nullable", value: { kind: "row", table: "leads" } },
        errors: ["not_found"]
      }
    ].flatMap((handler) =>
      [
        "kind",
        "description",
        "readOnly",
        "agentTool",
        "guest",
        "args",
        "result",
        "errors",
        "extra"
      ].flatMap((key) => [
        handler,
        Object.fromEntries(Object.entries(handler).filter(([name]) => name !== key)),
        ...odd.map((change) => ({ ...handler, [key]: change }))
      ])
    ),
    ...odd
  ];
  const seen = { yes: 0, no: 0 };
  for (const value of values) {
    const decoded = decode(value);
    const expected = Exit.isSuccess(decoded);
    seen[expected ? "yes" : "no"]++;
    const copy = copyDescriptor(value);
    const problem = descriptorProblem(copy);
    if ((problem === undefined) !== expected)
      expect.fail(`${JSON.stringify(value)}: schema ${expected}, check ${problem}`);
    if (Exit.isSuccess(decoded)) expect(copy).toEqual(decoded.value);
  }
  expect(Math.min(seen.yes, seen.no)).toBeGreaterThan(500);
});
