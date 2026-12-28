import { createHash } from "node:crypto";
import { assert, it } from "@effect/vitest";
import { applyChanges, maximumChangedBytes, RuntimeStreamFrame } from "@patchy/api";
import * as Schema from "effect/Schema";
import { compareLists } from "./ResultLists.js";

const sha256 = (data: string) => createHash("sha256").update(data).digest("base64");
/** What a host that sent `previous`, if anything, makes of `next`. */
const compared = (next: Schema.Json, previous?: Schema.Json): ReturnType<typeof compareLists> =>
  compareLists(
    next,
    new TextEncoder().encode(JSON.stringify(next)).byteLength,
    previous === undefined ? undefined : compared(previous).lists,
    sha256
  );
const wire = Schema.fromJsonString(RuntimeStreamFrame);
const encodeFrame = Schema.encodeSync(wire);
const decodeFrame = Schema.decodeSync(wire);
/** What a document holding `previous` makes of `next`, over the wire. */
const received = (previous: Schema.Json, next: Schema.Json) => {
  const { changes } = compared(next, previous);
  if (changes === undefined) return undefined;
  const frame = decodeFrame(
    encodeFrame({ type: "changes", id: "items", from: "1", revision: "2", vector: {}, ...changes })
  );
  assert(frame.type === "changes");
  return applyChanges(previous, frame);
};

const many = <A>(count: number, make: () => A) => Array.from({ length: count }, make);
const row = (id: number, value = "same") => ({ id, value, note: "x".repeat(80) });
const rows = Array.from({ length: 10 }, (_, id) => row(id));
const cases: Readonly<Record<string, readonly [previous: Schema.Json, next: Schema.Json]>> = {
  "one row edited": [
    { rows },
    { rows: rows.map((item) => (item.id === 4 ? row(4, "new") : item)) }
  ],
  "a row added first": [{ rows }, { rows: [row(99), ...rows] }],
  "a row removed": [{ rows }, { rows: rows.filter((item) => item.id !== 4) }],
  "rows moved": [{ rows }, { rows: rows.toReversed() }],
  "the same row more than once": [{ rows }, { rows: [...rows, row(1), row(1), row(2)] }],
  "a result that is a list": [rows, [row(99), ...rows]],
  "two lists and a count beside them": [
    { open: rows, total: 10, done: rows.slice(0, 3) },
    { open: rows.slice(1), total: 9, done: rows.slice(0, 4) }
  ],
  "a list that wasn't there, before one that was": [{ rows }, { added: [row(1)], rows }]
};
for (const [name, [previous, next]] of Object.entries(cases))
  it(`rebuilds the new result from what changed: ${name}`, () => {
    const result = received(previous, next);
    // As text, so a field out of order counts.
    assert.strictEqual(JSON.stringify(result), JSON.stringify(next));
  });

it("rebuilds any result it tells as changes, exactly", () => {
  // A small seeded generator, so a failure names a round that fails again.
  let seed = 1;
  const below = (count: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % count;
  };
  const scalars = ["", "é", "[0,1]", "__proto__", 0, -1.5, 1e21, true, false, null];
  const value = (depth: number): Schema.Json =>
    depth === 0 || below(3) === 0
      ? scalars[below(scalars.length)]!
      : below(2) === 0
        ? many(below(4), () => value(depth - 1))
        : Object.fromEntries(
            many(below(4), () => [fields[below(fields.length)]!, value(depth - 1)])
          );
  const fields = ["rows", "", "0", "10", "__proto__", "constructor", "total"];
  let told = 0;
  for (let round = 0; round < 5_000; round++) {
    // Both results draw on the same items, so much of the new one is often in the old one.
    const pool = many(1 + below(12), () =>
      below(4) === 0 ? value(2) : [value(2), "x".repeat(below(200))]
    );
    const list = () => many(below(24), () => pool[below(pool.length)]!);
    const whole = below(4) === 0;
    const build = (): Schema.Json =>
      whole
        ? list()
        : Object.fromEntries(
            many(below(5), () => [
              fields[below(fields.length)]!,
              below(4) === 0 ? value(1) : list()
            ])
          );
    const previous = build();
    const next = build();
    const result = received(previous, next);
    if (result === undefined) continue;
    told++;
    assert.strictEqual(JSON.stringify(result), JSON.stringify(next), `round ${round}`);
  }
  // Enough of them were told as changes to mean something.
  assert.isAbove(told, 500);
});

it("gives a repeated row an object of its own each time", () => {
  const next = [...rows, row(1), row(1)];
  const result = received(JSON.parse(JSON.stringify(rows)), next);
  assert.deepStrictEqual(result, next);
  assert.strictEqual(new Set(result as readonly unknown[]).size, next.length);
});

it("tells the whole of what costs more to match than to send", () => {
  const item = "x".repeat(80);
  const whole: Readonly<Record<string, Schema.Json>> = {
    "small items": { points: many(4_000, () => 1.5) },
    "too many items": { rows: many(5_001, () => item) },
    "a result too large": { rows: many(3, () => "x".repeat(maximumChangedBytes / 3)) }
  };
  for (const [name, result] of Object.entries(whole)) {
    const { lists, changes } = compared(result, result);
    assert.isUndefined(changes, name);
    assert.strictEqual(lists.size, 0, name);
  }
  // The limit is a result's, however many lists its items are in.
  const lists = Object.fromEntries(many(3, () => many(2_000, () => item)).entries());
  assert.deepStrictEqual([...compared(lists).lists.keys()], ["0", "1"]);
});

it("tells the whole result when changes would save less than half", () => {
  const next = { rows: rows.map((item) => (item.id < 6 ? row(item.id, "new") : item)) };
  assert.isUndefined(compared(next, { rows }).changes);
});

it("refuses changes told against a result the document doesn't have", () => {
  const { changes } = compared({ rows: [row(99), ...rows] }, { rows });
  assert.isDefined(changes);
  assert.isUndefined(applyChanges({ rows: rows.slice(0, 5) }, changes!));
  assert.isUndefined(applyChanges({}, changes!));
});
