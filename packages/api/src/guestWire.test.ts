import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Guest from "./guest.js";
import * as GuestWire from "./guestWire.js";
import { limitRefusal } from "./limits.js";
import { runtimeCodes } from "./runtimeCodes.js";

const strict = { onExcessProperty: "error" } as const;
const decodeReply = Schema.decodeUnknownExit(Guest.GuestReply, strict);
const decodeCallback = Schema.decodeUnknownExit(Guest.Callback, strict);
const isReply = (value: unknown) => Exit.isSuccess(decodeReply(value));
const isCallback = (value: unknown) => Exit.isSuccess(decodeCallback(value));

const odd: readonly unknown[] = [
  null,
  "",
  "text",
  "viewer",
  -1,
  1.5,
  true,
  false,
  [],
  {},
  [1],
  { a: 1 },
  { a: "b" },
  { a: { b: null } }
];
/** What a structured clone carries and JSON doesn't. */
const cloned = [undefined, Number.NaN, Infinity, new Date(0), 1n, new Map(), new Uint8Array(1)];

/** Every value with each key dropped, and set to each of `changes`, `extra` included. */
const variants = (value: object, keys: readonly string[], changes: readonly unknown[]) => [
  value,
  ...[...keys, "extra"].flatMap((key) => [
    Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)),
    ...changes.map((change) => ({ ...value, [key]: change }))
  ])
];

describe("the guest wire's checks agree with its schemas", () => {
  it.effect("on replies, as parsed JSON", () =>
    Effect.gen(function* () {
      const keys = ["ok", "value", "revisions", "source", "code", "error", "scope", "limitId"];
      const more = ["retryAfter", "details", "correlationId", "operation"];
      const valid = yield* Arbitrary.sampleEffect(Arbitrary.schema(Guest.GuestReply), {
        count: 60,
        seed: 1
      });
      const seen = { yes: 0, no: 0 };
      for (const value of [
        ...valid.flatMap((at) => variants(at, [...keys, ...more], odd)),
        ...odd
      ]) {
        const json: unknown = JSON.parse(JSON.stringify(value));
        const expected = isReply(json);
        seen[expected ? "yes" : "no"]++;
        expect(GuestWire.isReply(json), JSON.stringify(json)).toBe(expected);
      }
      expect(Math.min(seen.yes, seen.no)).toBeGreaterThan(500);
      for (const code of [...runtimeCodes, "nope", ""]) {
        const refusal = { ok: false, source: "patchy", error: "", code };
        expect(GuestWire.isReply(refusal), code).toBe(isReply(refusal));
      }
    })
  );

  it.effect("on callbacks, as structured clones", () =>
    Effect.gen(function* () {
      const valid = yield* Arbitrary.sampleEffect(Arbitrary.schema(Guest.Callback), {
        count: 60,
        seed: 1
      });
      const every = [...odd, ...cloned];
      const file = { bytes: new Uint8Array(2), contentType: "text/plain", name: "a/b.txt" };
      const names = [
        "a",
        "a//b",
        "../a",
        "a/.",
        "\u0000",
        "\ud800",
        "é".repeat(256),
        "é".repeat(257)
      ];
      const types = ["text/plain; charset=utf-8", "text", "a/b\n", "a/b;\u0001"];
      const values = [
        ...valid.flatMap((at) => variants(at, ["op", "args", "body"], every)),
        ...every.map((item) => ({ op: "x", args: { deep: [{ item }] } })),
        ...variants(file, ["bytes", "contentType", "name"], every).map((body) => ({
          op: "x",
          args: {},
          body
        })),
        ...names.map((name) => ({ op: "x", args: {}, body: { ...file, name } })),
        ...types.map((contentType) => ({ op: "x", args: {}, body: { ...file, contentType } })),
        ...every
      ];
      const seen = { yes: 0, no: 0 };
      for (const [index, value] of values.entries()) {
        const expected = isCallback(value);
        seen[expected ? "yes" : "no"]++;
        expect(GuestWire.isCallback(value), `case ${index}`).toBe(expected);
      }
      expect(Math.min(seen.yes, seen.no)).toBeGreaterThan(300);
    })
  );

  it.effect("on a callback's answers, files included", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownExit(Guest.CallbackReply, strict);
      const file = { ok: true, body: { bytes: new Uint8Array(2), contentType: "text/plain" } };
      const valid = yield* Arbitrary.sampleEffect(Arbitrary.schema(Guest.CallbackReply), {
        count: 60,
        seed: 1
      });
      const values = [
        ...[file, ...valid].flatMap((at) => variants(at, ["ok", "body"], [...odd, file.body])),
        ...variants(file.body, ["bytes", "contentType", "name"], [...odd, ...cloned]).map(
          (body) => ({ ok: true, body })
        )
      ];
      for (const [index, value] of values.entries())
        expect(GuestWire.isCallbackReply(value), `case ${index}`).toBe(
          Exit.isSuccess(decode(value))
        );
    })
  );

  it("on the limits it writes out", () => {
    expect(GuestWire.callbackFileLimit).toEqual(limitRefusal("tier2.callbacks.fileBytes"));
    expect(GuestWire.modelIngressLimit).toEqual(limitRefusal("models.ingress.bytes"));
  });

  it("on what JSON can hold", () => {
    const isJson = Schema.is(Schema.Json);
    class Row {
      a = 1;
    }
    for (const value of [...odd, ...cloned, new Row(), Object.create(null), () => 1, Symbol("a")])
      for (const at of [value, [value], { a: value }, { a: [{ b: value }] }])
        expect(GuestWire.isJson(at)).toBe(isJson(at));
  });
});
