import { assert, it } from "@effect/vitest";
import {
  HandlerDescriptors,
  Manifest,
  handlerArgsSchema,
  handlerValueSchema,
  HandlerDescriptor
} from "@patchy/api";
import { build } from "esbuild";
import * as Schema from "effect/Schema";
import { defineConfig, files, t, table } from "./config.js";
import {
  decodeHandlerDescriptor,
  extractHandlerDescriptors,
  foldAgentArea
} from "./handlerDescriptors.js";
import { InvalidManifestError } from "./invalidManifestError.js";
import { bindServer, HandlerError, isHandlerError, query } from "./server.js";
import type * as Server from "./server.js";
import { MANIFEST_VERSION, RELEASE } from "./release.js";

const config = defineConfig({
  name: "handlers",
  tier: 2,
  tables: {
    leads: table("Leads keyed by id.", {
      name: t.text(),
      note: t.text().optional(),
      active: t.boolean().default(true)
    })
  },
  files: { documents: files("Lead documents keyed by filename.") }
});
const server = bindServer<typeof config>();
const decodeDescriptors = Schema.decodeUnknownSync(HandlerDescriptors);
const decodeManifest = Schema.decodeUnknownSync(Manifest);
const descriptor: HandlerDescriptor = {
  kind: "query",
  args: {
    search: { kind: "text", optional: true },
    stage: { kind: "nullable", value: { kind: "enum", values: ["open", "closed"] } }
  },
  result: { kind: "array", element: { kind: "row", table: "leads" } },
  errors: ["not_allowed"]
};

it("extracts serializable descriptors without executing handlers", () => {
  const list = server.query({
    args: { search: t.text().optional(), stage: t.nullable(t.enum(["open", "closed"])) },
    result: t.array(t.row("leads")),
    errors: ["not_allowed"],
    handler: () => {
      throw new Error("Inspection must not execute this callback");
    }
  });
  const upload = server.action({
    args: { file: t.upload() },
    result: t.object({ file: t.nullable(t.fileHandle()) }),
    handler: () => {
      throw new Error("Inspection must not execute this callback");
    }
  });
  const extracted = extractHandlerDescriptors({ leads: { list, upload } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(list)), descriptor);
  assert.deepStrictEqual(extracted["leads.list"], descriptor);
  assert.deepStrictEqual(decodeDescriptors(JSON.parse(JSON.stringify(extracted))), extracted);
  const manifest = decodeManifest({
    manifestVersion: MANIFEST_VERSION,
    release: RELEASE,
    tier: 2,
    tables: JSON.parse(JSON.stringify(config.tables)),
    files: config.files,
    uses: {},
    handlers: extracted,
    sdkImports: ["patchy/server"]
  });
  assert.deepStrictEqual(manifest.handlers, extracted);
});

it("writes descriptions and the read-only flag, omitting them when absent", () => {
  const peek = server.action({
    readOnly: true,
    description: "Counts leads without changing any.",
    args: {
      since: t.timestamp().optional().describe("Oldest lead to include."),
      names: t.array(t.text().describe("One name.")).describe("Leads to count.").optional(),
      stage: t.nullable(t.enum(["open"]).describe("Inner.")).describe("Outer.")
    },
    result: t.object({ count: t.integer().describe("Matching leads.") }),
    handler: () => ({ count: 0 })
  });
  assert.deepStrictEqual(extractHandlerDescriptors({ leads: { peek } })["leads.peek"], {
    kind: "action",
    description: "Counts leads without changing any.",
    readOnly: true,
    args: {
      since: { kind: "timestamp", description: "Oldest lead to include.", optional: true },
      names: {
        kind: "array",
        element: { kind: "text", description: "One name." },
        description: "Leads to count.",
        optional: true
      },
      // Both are kept; whoever shows the value to an agent shows the outer one.
      stage: {
        kind: "nullable",
        value: { kind: "enum", values: ["open"], description: "Inner." },
        description: "Outer."
      }
    },
    result: {
      kind: "object",
      fields: { count: { kind: "integer", description: "Matching leads." } }
    }
  });
  const plain = server.action({ args: {}, result: t.boolean(), handler: () => true });
  assert.deepStrictEqual(Object.keys(plain.descriptor), ["kind", "args", "result"]);
});

it("refuses the read-only flag on a query or mutation, past the types", () => {
  for (const builder of [server.query, server.mutation])
    assert.throws(
      () =>
        (builder as unknown as (definition: object) => unknown)({
          readOnly: true,
          args: {},
          result: t.boolean(),
          handler: () => true
        }),
      InvalidManifestError
    );
});

it("extracts handlers constructed by an independently bundled server module", async () => {
  const bundle = await build({
    entryPoints: [new URL("./server.ts", import.meta.url).pathname],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    conditions: ["development"],
    logLevel: "silent"
  });
  const url = `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.text).toString("base64")}`;
  // A static import would reuse this process's module instead of the independent bundle.
  const copy = (await import(url)) as typeof Server;
  let calls = 0;
  const list = copy.query({
    args: { search: copy.t.text().optional() },
    result: copy.t.boolean(),
    handler: () => {
      calls++;
      return true;
    }
  });
  assert.deepStrictEqual(extractHandlerDescriptors({ leads: { list } }), {
    "leads.list": {
      kind: "query",
      args: { search: { kind: "text", optional: true } },
      result: { kind: "boolean" }
    }
  });
  assert.strictEqual(calls, 0);
});

it("keeps argument omission distinct from null and validates complete row results", () => {
  const handlers = decodeDescriptors({ "leads.list": descriptor });
  const list = handlers["leads.list"]!;
  const manifest = decodeManifest({
    manifestVersion: MANIFEST_VERSION,
    release: RELEASE,
    tier: 2,
    tables: JSON.parse(JSON.stringify(config.tables)),
    files: config.files,
    uses: {},
    handlers
  });
  const decodeArgs = Schema.decodeUnknownSync(handlerArgsSchema(list.args, manifest.tables));
  const decodeResult = Schema.decodeUnknownSync(handlerValueSchema(list.result, manifest.tables));
  assert.deepStrictEqual(decodeArgs({ stage: null }), { stage: null });
  assert.throws(() => decodeArgs({ stage: null, search: null }));
  assert.throws(() => decodeArgs({ search: "name" }));
  const row = {
    id: "lead-id",
    name: "A lead",
    note: null,
    active: true,
    createdAt: "2026-09-28T12:00:00Z",
    updatedAt: "2026-09-28T12:00:00Z"
  };
  assert.deepStrictEqual(decodeResult([row]), [row]);
  assert.throws(() => decodeResult([{ id: "lead-id" }]));
  assert.throws(() => decodeResult([{ ...row, name: 7 }]));
  assert.throws(() => decodeResult([{ ...row, active: undefined }]));
  assert.throws(() => decodeResult([{ ...row, note: undefined }]));
});

it("rejects non-handlers and nested names as invalid_manifest", () => {
  const list = query({ args: {}, result: t.boolean(), handler: () => true });
  for (const modules of [
    { leads: { constant: 1 } },
    { leads: null },
    { leads: [] },
    { leads: { helper: () => true } },
    { leads: { nested: { list } } },
    { "nested/leads": { list } },
    { "nested.leads": { list } },
    { leads: { "nested.list": list } },
    { leads: { fake: { kind: "query", descriptor } } },
    { leads: { fake: { ...list, handler: undefined } } },
    { leads: { fake: { ...list, toJSON: undefined } } }
  ]) {
    const error = assert.throws(() => extractHandlerDescriptors(modules), InvalidManifestError);
    assert.propertyVal(error, "code", "invalid_manifest");
    assert.propertyVal(error, "exitCode", 1);
  }
  assert.deepStrictEqual(extractHandlerDescriptors({ empty: {} }), {});
});

it("folds agent files into agent tools, keeping a re-exported handler's page name and guest mark", () => {
  const list = server.query({
    description: "Lists leads.",
    guest: true,
    args: {},
    result: t.boolean(),
    handler: () => true
  });
  const add = server.mutation({
    description: "Adds a lead.",
    args: { name: t.text() },
    result: t.boolean(),
    handler: () => true
  });
  // agent/leads.ts re-exports the page's handler; agent/intake.ts has a tool of its own.
  const agentArea = foldAgentArea({ intake: { add }, leads: { list } });
  assert.deepStrictEqual(extractHandlerDescriptors({ leads: { list } }, agentArea), {
    "leads.list": {
      kind: "query",
      description: "Lists leads.",
      guest: true,
      args: {},
      result: { kind: "boolean" }
    },
    // An agent tool is for agents only, so the guest mark stays with the page's handler.
    "agent.list": {
      kind: "query",
      description: "Lists leads.",
      args: {},
      result: { kind: "boolean" },
      agentTool: true
    },
    "agent.add": {
      kind: "mutation",
      description: "Adds a lead.",
      args: { name: { kind: "text" } },
      result: { kind: "boolean" },
      agentTool: true
    }
  });
});

it("refuses a tool name two agent files export, naming both, and server/agent.ts beside agent/", () => {
  const list = server.query({ args: {}, result: t.boolean(), handler: () => true });
  assert.throws(
    () => foldAgentArea({ crm: { list }, deals: { list } }),
    InvalidManifestError,
    "list is exported by agent/crm.ts and agent/deals.ts; each tool needs its own name."
  );
  assert.throws(
    () => extractHandlerDescriptors({ agent: { list } }, foldAgentArea({ deals: { list } })),
    InvalidManifestError,
    "server/agent.ts: Agent tools live in agent/; move these exports there."
  );
  // Alone, an older version's agent module stays page handlers.
  assert.deepStrictEqual(Object.keys(extractHandlerDescriptors({ agent: { list } })), [
    "agent.list"
  ]);
  for (const area of [{ helper: 1 }, { nested: { list } }])
    assert.throws(() => extractHandlerDescriptors({}, area), InvalidManifestError);
});

it("keeps an agent tool named __proto__ as a tool, not the fold's prototype", () => {
  const list = server.query({ args: {}, result: t.boolean(), handler: () => true });
  const file = Object.defineProperty({}, "__proto__", { value: list, enumerable: true });
  assert.deepStrictEqual(Object.keys(extractHandlerDescriptors({}, foldAgentArea({ file }))), [
    "agent.__proto__"
  ]);
});

it("validates structural handler descriptors without invoking callbacks or serializers", () => {
  const list = {
    kind: "query",
    descriptor,
    handler: () => {
      throw new Error("Extraction must not execute a handler.");
    },
    toJSON: () => {
      throw new Error("Extraction must not execute a serializer.");
    }
  };
  assert.deepStrictEqual(extractHandlerDescriptors({ leads: { list } }), {
    "leads.list": descriptor
  });
  // The HandlerDescriptor schema's own refusals are packages/api's; these are extraction's
  // kind check and its strict decode.
  for (const malformed of [
    { ...descriptor, kind: "action" },
    { ...descriptor, unexpected: true }
  ]) {
    const error = assert.throws(
      () => extractHandlerDescriptors({ leads: { list: { ...list, descriptor: malformed } } }),
      InvalidManifestError
    );
    assert.propertyVal(error, "code", "invalid_manifest");
    assert.propertyVal(error, "exitCode", 1);
  }
});

it("keeps the contract a handler was defined with when its lists change afterwards", () => {
  const errors = ["not_found"];
  const values: [string, ...string[]] = ["lead", "won"];
  const fields = { stage: t.enum(values) };
  const find = query({
    args: fields,
    result: t.object(fields),
    errors,
    handler: () => ({ stage: "lead" })
  });
  const defined = JSON.stringify(find);
  errors.push("too_late");
  values.push("lost");
  assert.strictEqual(JSON.stringify(find), defined);
});

it("keeps what a contract holds, as its schema does, whatever its parts would write themselves as", () => {
  const modes = Object.assign(["mail", "pickup"], {
    toJSON: () => ["post"],
    [Symbol.iterator]: () => ["box"].values()
  });
  const text = { kind: "text" };
  const base = { kind: "query", args: {}, result: text };
  const schema = Schema.decodeUnknownSync(HandlerDescriptor, { onExcessProperty: "error" });
  for (const value of [
    { ...base, args: { method: { kind: "enum", values: modes } }, errors: modes },
    { ...base, args: { toJSON: text, ["__proto__"]: text } },
    { ...base, args: JSON.parse('{"__proto__":{"kind":"text"}}') as unknown },
    { ...base, args: new Date(0) },
    { ...base, result: { kind: "object", fields: Object(1) as unknown } },
    { ...base, result: Object.create({ kind: "row", table: "leads" }) as unknown },
    { ...base, args: { note: Object.assign(Object.create({ optional: true }), text) } }
  ])
    assert.deepStrictEqual(decodeHandlerDescriptor(value), schema(value));
});

it("refuses a value schema that refers to itself, naming the problem", () => {
  const node: { kind: "object"; fields: Record<string, unknown> } = { kind: "object", fields: {} };
  node.fields.self = node;
  const handler = {
    kind: "query",
    descriptor: { ...descriptor, kind: "query", result: node },
    handler: () => null,
    toJSON: () => null
  };
  const error = assert.throws(
    () => extractHandlerDescriptors({ leads: { list: handler } }),
    InvalidManifestError
  );
  assert.include(String(error), "refers to itself");
});

it("refuses table modifiers and misplaced handler schemas at builder time", () => {
  for (const field of [
    t.ref("leads"),
    t.member(),
    t.object({ nested: t.member() }),
    t.text().default("default"),
    t.fileHandle(),
    t.upload(),
    t.object({ nested: t.ref("leads") })
  ]) {
    assert.throws(
      () => query({ args: { field } as never, result: t.boolean(), handler: () => true }),
      InvalidManifestError
    );
  }
  for (const result of [
    t.upload(),
    t.member(),
    t.array(t.member()),
    t.text().optional(),
    t.array(t.text().optional()),
    t.nullable(t.text().optional())
  ]) {
    assert.throws(
      () =>
        query({
          args: {},
          result: result as never,
          handler: () => {
            throw new Error("not invoked");
          }
        }),
      InvalidManifestError
    );
  }
  assert.throws(() => t.enum(["duplicate", "duplicate"]));
});

it("distinguishes handler errors from platform errors and preserves JSON details", () => {
  const error = new HandlerError("duplicate", { name: "Lead", candidates: ["one", "two"] });
  assert.strictEqual(isHandlerError(error, "duplicate"), true);
  assert.strictEqual(isHandlerError(error, "missing"), false);
  assert.strictEqual(
    isHandlerError(
      Object.assign(new Error("duplicate"), { source: "patchy", code: "duplicate" }),
      "duplicate"
    ),
    false
  );
  assert.strictEqual(isHandlerError(new Error("duplicate"), "duplicate"), false);
  assert.deepStrictEqual(error.details, { name: "Lead", candidates: ["one", "two"] });
});
