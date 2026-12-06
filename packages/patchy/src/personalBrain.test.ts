import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { build } from "esbuild";
import { Identity, Manifest } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { NodeCryptography } from "@patchy/core";
import * as Inspection from "@patchy/execution/inspection";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as DevAgent from "./devAgent.js";
import * as DevResources from "./devResources.js";
import { executeConfig } from "./executeConfig.js";
import { personalBrainFiles } from "./personalBrainTemplate.js";
import type { Invocation } from "@patchy/runtime/dev";
import type { Json } from "./config.js";

const identity = new Identity({
  user: { id: "usr_brain_owner", name: "Builder", email: "builder@example.test" },
  company: { id: "cmp_brain", name: "Example", handle: "example" },
  role: "admin",
  machine: { id: "machine_brain", name: "Test machine" }
});
const mount = {
  person: { user: identity.user, company: identity.company, admin: true },
  address: "http://127.0.0.1:4000/brain"
};
const decodeManifest = Schema.decodeUnknownSync(Manifest);
const decodeReceipt = Schema.decodeUnknownSync(
  Schema.Struct({
    lessonId: Schema.String,
    observationId: Schema.String,
    revision: Schema.Int,
    outcome: Schema.Literals(["created", "already_recorded"])
  })
);
const decodeCursor = Schema.decodeUnknownSync(Schema.Struct({ cursor: Schema.String }));
const correction = {
  eventKey: "manual:invented-correction-1",
  patchId: "salesdashboard",
  correction:
    "These cards look nice, but I need to see which accounts need attention without clicking around.",
  context: "Revising the operational sales dashboard.",
  sourceReference: "manual:invented-session#correction-1",
  guidance: "Prioritize visible, actionable information over decorative summaries.",
  appliesWhen: "Choosing layouts and navigation for account triage.",
  basis: "inferred"
};

// Build the maintained files, then call them through the real workerd/table runtime.
const brain = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-personal-brain-" });
  for (const [file, contents] of Object.entries(
    personalBrainFiles(
      "http://instance.test",
      { userId: identity.user.id, companyId: identity.company.id },
      "personal-brain"
    )
  )) {
    yield* fs.makeDirectory(
      file.includes("/") ? `${root}/${file.slice(0, file.lastIndexOf("/"))}` : root,
      { recursive: true }
    );
    yield* fs.writeFileString(`${root}/${file}`, contents);
  }
  yield* fs.makeDirectory(`${root}/node_modules`, { recursive: true });
  yield* fs.symlink(new URL("..", import.meta.url).pathname, `${root}/node_modules/patchy`);
  yield* fs.makeDirectory(`${root}/patchy/_generated`, { recursive: true });
  yield* fs.writeFileString(
    `${root}/patchy/_generated/server.ts`,
    'export * from "patchy/server";'
  );
  const manifest = yield* Effect.promise(() =>
    executeConfig(`${root}/patchy.config.ts`, { resolve: false })
  );
  const source = (yield* Effect.promise(() =>
    build({
      stdin: {
        resolveDir: root,
        sourcefile: "brain-entry.ts",
        contents:
          'import * as brain from "./server/brain.ts"; import * as tools from "./agent/brain.ts"; import { createGuest } from "patchy/server"; export default createGuest({brain}, [], {brain: tools});'
      },
      alias: { "patchy/server": new URL("./server.ts", import.meta.url).pathname },
      external: ["./executeConfig.js"],
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      target: "es2022",
      conditions: ["development"]
    })
  )).outputFiles[0]!.text;
  const settlements: Invocation.DevSettlement[] = [];
  const resources = yield* DevResources.prepare(
    {
      patchId: "personalbrain",
      identity,
      manifest: decodeManifest(manifest),
      metadata: {
        postgres: {},
        posthog: {},
        pidgeon: {},
        attio: {},
        imap: {},
        github: {},
        models: {},
        notion: {},
        shared: {}
      }
    },
    root,
    `${root}/.patchy/dev`,
    {
      instance: { apiUrl: "http://127.0.0.1:1", token: Option.none() },
      server: {
        bytes: new TextEncoder().encode(source),
        handlers: yield* Inspection.inspect(source)
      },
      observe: (settlement) =>
        Effect.sync(() => {
          settlements.push(settlement);
        })
    }
  );
  const dev: DevAgent.Dev = {
    binding: () => ({ version: resources.version, build: resources.build, rebuildFailed: false }),
    patch: { name: "personal-brain", description: "Private personal lessons.", owner: "Builder" }
  };
  const call = (tool: string, args: Record<string, Json> = {}, person = mount.person) =>
    DevAgent.answer(dev, { ...mount, person }, { call: { tool, args } }).pipe(
      Effect.provideContext(resources.context),
      Effect.map((reply) => {
        assert.isTrue(reply.ok);
        if (!reply.ok) throw new Error("The dev agent door failed.");
        return reply.answer.structuredContent;
      })
    );
  return { call, settlements };
});

it.live(
  "retains taste from an explicit correction and briefs only the patch it applies to",
  () =>
    Effect.gen(function* () {
      const { call } = yield* brain;
      const learned = yield* call("remember", correction);
      assert.property(learned, "result");
      const brief = yield* call("brief", { patchId: "salesdashboard" });
      assert.nestedPropertyVal(
        brief,
        "result.knowledge.0.guidance",
        "Prioritize visible, actionable information over decorative summaries."
      );
      assert.nestedPropertyVal(brief, "result.knowledge.0.basis", "inferred");
      assert.nestedPropertyVal(brief, "result.origin", "personal");
      assert.nestedPropertyVal(
        yield* call("brief", { patchId: "unrelatedtool" }),
        "result.knowledge.length",
        0
      );
      assert.nestedPropertyVal(yield* call("brief"), "result.knowledge.length", 0);
      const receipt = decodeReceipt(learned.result);
      assert.deepStrictEqual(learned.result, receipt);
      assert.nestedPropertyVal(
        yield* call("inspect", { lessonId: receipt.lessonId }),
        "result.observationIds.0",
        receipt.observationId
      );
      const source = yield* call("readSource", { observationId: receipt.observationId });
      assert.nestedPropertyVal(source, "result.correction", correction.correction);
      assert.nestedPropertyVal(source, "result.recordedBy", identity.user.id);
      assert.nestedPropertyVal(source, "result.recordedVia", "patchy dev");
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCryptography.layer,
        FetchHttpClient.layer,
        WideEvents.layerNoop
      ])
    ),
  { timeout: 60_000 }
);

it.live(
  "deduplicates a correction across fresh calls and refuses conflicting reuse without changing the lesson",
  () =>
    Effect.gen(function* () {
      const { call, settlements } = yield* brain;
      const first = decodeReceipt((yield* call("remember", correction)).result);
      assert.deepStrictEqual(decodeReceipt((yield* call("remember", correction)).result), {
        ...first,
        outcome: "already_recorded"
      });
      assert.nestedPropertyVal(
        yield* call("remember", { ...correction, guidance: "Contradictory new wording." }),
        "error.code",
        "source_conflict"
      );
      assert.nestedPropertyVal(
        yield* call("brief", { patchId: correction.patchId }),
        "result.knowledge.length",
        1
      );
      assert.nestedPropertyVal(
        yield* call("inspect", { lessonId: first.lessonId }),
        "result.lesson.guidance",
        correction.guidance
      );
      const diagnostics = JSON.stringify(settlements);
      assert.notInclude(diagnostics, correction.guidance);
      assert.notInclude(diagnostics, correction.correction);
      assert.notInclude(diagnostics, correction.sourceReference);
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCryptography.layer,
        FetchHttpClient.layer,
        WideEvents.layerNoop
      ])
    ),
  { timeout: 60_000 }
);

it.live(
  "refuses recognized secrets at every durable field and leaves fresh valid work able to proceed",
  () =>
    Effect.gen(function* () {
      const { call } = yield* brain;
      const secret = ["gh", "p_", "a1B2".repeat(9)].join("");
      for (const field of [
        "eventKey",
        "patchId",
        "correction",
        "context",
        "sourceReference",
        "guidance",
        "appliesWhen"
      ])
        assert.nestedPropertyVal(
          yield* call("remember", { ...correction, [field]: secret }),
          "error.code",
          "contains_secret"
        );
      assert.nestedPropertyVal(
        yield* call("remember", { ...correction, correction: "x".repeat(2001) }),
        "error.code",
        "invalid_input"
      );
      assert.nestedPropertyVal(yield* call("status"), "result.empty", true);
      assert.nestedPropertyVal(yield* call("remember", correction), "result.outcome", "created");
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCryptography.layer,
        FetchHttpClient.layer,
        WideEvents.layerNoop
      ])
    ),
  { timeout: 60_000 }
);

it.live(
  "continues a scoped search after an empty matching page and refuses a different recorder",
  () =>
    Effect.gen(function* () {
      const { call } = yield* brain;
      yield* call("remember", { ...correction, guidance: "The distinctive oldest preference." });
      for (let n = 0; n < 10; n++)
        yield* call("remember", { ...correction, eventKey: "manual:later-" + n });
      const first = yield* call("search", { patchId: correction.patchId, words: "distinctive" });
      assert.nestedPropertyVal(first, "result.knowledge.length", 0);
      const page = decodeCursor(first.result);
      assert.nestedPropertyVal(
        yield* call("search", {
          patchId: correction.patchId,
          words: "distinctive",
          cursor: page.cursor
        }),
        "result.knowledge.0.guidance",
        "The distinctive oldest preference."
      );
      assert.nestedPropertyVal(
        yield* call("search", { patchId: "unrelatedtool", words: "distinctive" }),
        "result.knowledge.length",
        0
      );
      assert.nestedPropertyVal(
        yield* call("brief", {}, { ...mount.person, user: { ...identity.user, id: "usr_other" } }),
        "error.code",
        "private_memory"
      );
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCryptography.layer,
        FetchHttpClient.layer,
        WideEvents.layerNoop
      ])
    ),
  { timeout: 60_000 }
);
