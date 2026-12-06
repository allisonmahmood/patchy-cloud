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
import { CompanyDatabases } from "@patchy/company-database";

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
const decodeFence = Schema.decodeUnknownSync(Schema.Struct({ writeFence: Schema.String }));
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
  yield* fs.symlink(
    new URL("../../execution/node_modules/workerd", import.meta.url).pathname,
    `${root}/node_modules/workerd`
  );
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
  const capture = (args: Record<string, Json>) =>
    Effect.gen(function* () {
      const { writeFence } = decodeFence((yield* call("status")).result);
      return yield* call("remember", { ...args, expectedFence: writeFence });
    });
  const seedSuppression = (count: number) =>
    Effect.gen(function* () {
      const databases = yield* CompanyDatabases.CompanyDatabases;
      yield* databases.withCompany(identity.company.id)(
        Effect.gen(function* () {
          const sql = yield* CompanyDatabases.CompanyConnection;
          yield* sql.unsafe(
            `INSERT INTO p_personalbrain.events (id, "keyHash", state)
        SELECT 'seed_' || n, lpad(to_hex(n), 64, '0'), 'forgotten' FROM generate_series(1, $1::integer) n`,
            [count]
          );
        })
      );
    }).pipe(Effect.provideContext(resources.context));
  return { call, capture, settlements, seedSuppression };
});

it.live(
  "corrects current guidance without letting an original capture overwrite it",
  () =>
    Effect.gen(function* () {
      const { call } = yield* brain;
      const { writeFence } = decodeFence((yield* call("status")).result);
      const first = decodeReceipt(
        (yield* call("remember", { ...correction, expectedFence: writeFence })).result
      );
      const inspected = yield* call("inspect", { lessonId: first.lessonId });
      const guard = decodeFence(inspected.result);
      const guidance = "Keep actionable rows visible on dense account triage screens.";
      const appliesWhen = "Dense account triage screens; not presentation dashboards.";
      const edited = yield* call("edit", {
        lessonId: first.lessonId,
        expectedRevision: first.revision,
        expectedFence: guard.writeFence,
        guidance,
        appliesWhen,
        basis: "stated"
      });
      assert.nestedPropertyVal(edited, "result.revision", 2);
      assert.nestedPropertyVal(
        yield* call("brief", { patchId: correction.patchId }),
        "result.knowledge.0.guidance",
        guidance
      );
      const current = decodeFence((yield* call("status")).result);
      const retried = yield* call("remember", {
        ...correction,
        expectedFence: current.writeFence
      });
      assert.nestedPropertyVal(retried, "result.outcome", "already_recorded");
      assert.nestedPropertyVal(retried, "result.revision", 2);
      const detail = yield* call("inspect", { lessonId: first.lessonId });
      assert.nestedPropertyVal(detail, "result.lesson.guidance", guidance);
      assert.nestedPropertyVal(detail, "result.lesson.appliesWhen", appliesWhen);
      assert.nestedPropertyVal(detail, "result.lesson.patchId", correction.patchId);
      assert.nestedPropertyVal(
        yield* call("readSource", { observationId: first.observationId }),
        "result.correction",
        correction.correction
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

it.live(
  "forgets retained content, suppresses its replay, and still accepts a new correction",
  () =>
    Effect.gen(function* () {
      const { call, capture, settlements } = yield* brain;
      const first = decodeReceipt((yield* capture(correction)).result);
      yield* capture({
        ...correction,
        eventKey: "manual:unrelated",
        patchId: "settingspatch",
        guidance: "Use plain links in settings."
      });
      const { writeFence } = decodeFence(
        (yield* call("inspect", { lessonId: first.lessonId })).result
      );
      const forget = {
        lessonId: first.lessonId,
        expectedRevision: first.revision,
        expectedFence: writeFence
      };
      assert.nestedPropertyVal(yield* call("forget", forget), "result.outcome", "forgotten");
      assert.nestedPropertyVal(
        yield* call("inspect", { lessonId: first.lessonId }),
        "error.code",
        "not_found"
      );
      assert.nestedPropertyVal(
        yield* call("readSource", { observationId: first.observationId }),
        "error.code",
        "not_found"
      );
      assert.nestedPropertyVal(
        yield* call("brief", { patchId: correction.patchId }),
        "result.knowledge.length",
        0
      );
      assert.nestedPropertyVal(
        yield* call("search", { patchId: correction.patchId, words: "actionable" }),
        "result.knowledge.length",
        0
      );
      assert.nestedPropertyVal(
        yield* call("brief", { patchId: "settingspatch" }),
        "result.knowledge.length",
        1
      );
      assert.nestedPropertyVal(
        yield* call("remember", { ...correction, expectedFence: writeFence }),
        "error.code",
        "stale_write"
      );
      assert.nestedPropertyVal(yield* capture(correction), "error.code", "source_forgotten");
      assert.nestedPropertyVal(yield* call("forget", forget), "result.outcome", "already_absent");
      assert.nestedPropertyVal(
        yield* capture({ ...correction, eventKey: "manual:genuinely-new-correction" }),
        "result.outcome",
        "created"
      );
      const diagnostics = JSON.stringify(settlements);
      for (const value of [correction.guidance, correction.correction, correction.sourceReference])
        assert.notInclude(diagnostics, value);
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
  "keeps fresh learning usable with thousands of suppression records and repeated forgetting",
  () =>
    Effect.gen(function* () {
      const { call, capture, seedSuppression } = yield* brain;
      yield* seedSuppression(5000);
      assert.nestedPropertyVal(yield* call("status"), "result.empty", true);
      for (let n = 0; n < 10; n++) {
        const receipt = decodeReceipt(
          (yield* capture({ ...correction, eventKey: `manual:cycle-${n}` })).result
        );
        const { writeFence } = decodeFence(
          (yield* call("inspect", { lessonId: receipt.lessonId })).result
        );
        assert.nestedPropertyVal(
          yield* call("forget", {
            lessonId: receipt.lessonId,
            expectedRevision: receipt.revision,
            expectedFence: writeFence
          }),
          "result.outcome",
          "forgotten"
        );
      }
      assert.nestedPropertyVal(yield* call("status"), "result.empty", true);
      assert.nestedPropertyVal(
        yield* capture({ ...correction, eventKey: "manual:cycle-0" }),
        "error.code",
        "source_forgotten"
      );
      assert.nestedPropertyVal(yield* capture(correction), "result.outcome", "created");
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCryptography.layer,
        FetchHttpClient.layer,
        WideEvents.layerNoop
      ])
    ),
  { timeout: 90_000 }
);

it.live(
  "rechecks the inspected removal footprint and refuses secrets and other owners on changes",
  () =>
    Effect.gen(function* () {
      const { call, capture } = yield* brain;
      const first = decodeReceipt((yield* capture(correction)).result);
      const { writeFence } = decodeFence(
        (yield* call("inspect", { lessonId: first.lessonId })).result
      );
      const edit = {
        lessonId: first.lessonId,
        expectedRevision: first.revision,
        expectedFence: writeFence,
        guidance: "Only dense account triage needs compact controls.",
        appliesWhen: "Dense triage only.",
        basis: "stated"
      };
      const other = { ...mount.person, user: { ...identity.user, id: "usr_other" } };
      assert.nestedPropertyVal(yield* call("edit", edit, other), "error.code", "private_memory");
      assert.nestedPropertyVal(
        yield* call(
          "forget",
          { lessonId: first.lessonId, expectedRevision: first.revision, expectedFence: writeFence },
          other
        ),
        "error.code",
        "private_memory"
      );
      const secret = ["gh", "p_", "a1B2".repeat(9)].join("");
      for (const field of ["guidance", "appliesWhen", "expectedFence"])
        assert.nestedPropertyVal(
          yield* call("edit", { ...edit, [field]: secret }),
          "error.code",
          "contains_secret"
        );
      assert.nestedPropertyVal(yield* call("edit", edit), "result.revision", 2);
      const current = decodeFence((yield* call("inspect", { lessonId: first.lessonId })).result);
      assert.nestedPropertyVal(
        yield* call("forget", {
          lessonId: first.lessonId,
          expectedRevision: 1,
          expectedFence: current.writeFence
        }),
        "error.code",
        "revision_changed"
      );
      assert.nestedPropertyVal(
        yield* call("forget", {
          lessonId: first.lessonId,
          expectedRevision: 2,
          expectedFence: writeFence
        }),
        "error.code",
        "stale_write"
      );
      assert.nestedPropertyVal(
        yield* call("forget", {
          lessonId: first.lessonId,
          expectedRevision: 2,
          expectedFence: secret
        }),
        "error.code",
        "contains_secret"
      );
      assert.nestedPropertyVal(
        yield* call("brief", { patchId: correction.patchId }),
        "result.knowledge.0.revision",
        2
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

it.live(
  "retains taste from an explicit correction and briefs only the patch it applies to",
  () =>
    Effect.gen(function* () {
      const { call, capture } = yield* brain;
      const learned = yield* capture(correction);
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
      const { call, capture, settlements } = yield* brain;
      const first = decodeReceipt((yield* capture(correction)).result);
      assert.deepStrictEqual(decodeReceipt((yield* capture(correction)).result), {
        ...first,
        outcome: "already_recorded"
      });
      assert.nestedPropertyVal(
        yield* capture({ ...correction, guidance: "Contradictory new wording." }),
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
      const { call, capture } = yield* brain;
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
          yield* capture({ ...correction, [field]: secret }),
          "error.code",
          "contains_secret"
        );
      assert.nestedPropertyVal(
        yield* capture({ ...correction, correction: "x".repeat(2001) }),
        "error.code",
        "invalid_input"
      );
      assert.nestedPropertyVal(yield* call("status"), "result.empty", true);
      assert.nestedPropertyVal(yield* capture(correction), "result.outcome", "created");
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
      const { call, capture } = yield* brain;
      yield* capture({ ...correction, guidance: "The distinctive oldest preference." });
      for (let n = 0; n < 10; n++) yield* capture({ ...correction, eventKey: "manual:later-" + n });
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

it.live(
  "binds a native identity to manual memory and suppresses every alias after forgetting",
  () =>
    Effect.gen(function* () {
      const { call, capture } = yield* brain;
      const first = decodeReceipt(
        (yield* capture({ ...correction, sourceHash: "a".repeat(64) })).result
      );
      const before = decodeFence((yield* call("inspect", { lessonId: first.lessonId })).result);
      const native = {
        eventKey:
          "codex:user:1:018f0300-0000-7000-8000-000000000001:018f0300-0000-7000-8000-000000000002",
        aliases: [correction.eventKey],
        sourceHash: "a".repeat(64)
      };
      const resolved = yield* call("resolveEvent", { ...native, expectedFence: before.writeFence });
      assert.nestedPropertyVal(resolved, "result.outcome", "active");
      assert.nestedPropertyVal(resolved, "result.lessonId", first.lessonId);
      const inspected = yield* call("inspect", { lessonId: first.lessonId });
      const guard = decodeFence(inspected.result);
      assert.notEqual(guard.writeFence, before.writeFence);
      assert.nestedPropertyVal(
        yield* call("forget", {
          lessonId: first.lessonId,
          expectedRevision: 1,
          expectedFence: before.writeFence
        }),
        "error.code",
        "stale_write"
      );
      const revision = Schema.decodeUnknownSync(
        Schema.Struct({ lesson: Schema.Struct({ revision: Schema.Int }) })
      )(inspected.result).lesson.revision;
      yield* call("forget", {
        lessonId: first.lessonId,
        expectedRevision: revision,
        expectedFence: guard.writeFence
      });
      const fence = decodeFence((yield* call("status")).result);
      assert.nestedPropertyVal(
        yield* call("resolveEvent", { ...native, aliases: [], expectedFence: fence.writeFence }),
        "result.outcome",
        "forgotten"
      );
      assert.nestedPropertyVal(
        yield* call("resolveEvent", {
          ...native,
          eventKey: "codex:overlapping-export",
          expectedFence: fence.writeFence
        }),
        "result.outcome",
        "forgotten"
      );
      assert.nestedPropertyVal(
        yield* capture({ ...correction, eventKey: "codex:overlapping-export" }),
        "error.code",
        "source_forgotten"
      );
      assert.nestedPropertyVal(yield* call("status"), "result.empty", true);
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
  "refuses history after an unbound manual forget while allowing fresh normal work",
  () =>
    Effect.gen(function* () {
      const { call, capture } = yield* brain;
      const saved = decodeReceipt((yield* capture(correction)).result);
      const inspected = decodeFence((yield* call("inspect", { lessonId: saved.lessonId })).result);
      yield* call("forget", {
        lessonId: saved.lessonId,
        expectedRevision: saved.revision,
        expectedFence: inspected.writeFence
      });
      const status = yield* call("status");
      assert.nestedPropertyVal(status, "result.unresolvedHistorySuppression", true);
      const fence = decodeFence(status.result);
      assert.nestedPropertyVal(
        yield* call("remember", {
          ...correction,
          eventKey:
            "codex:user:1:018f0300-0000-7000-8000-000000000001:018f0300-0000-7000-8000-000000000002",
          sourceHash: "a".repeat(64),
          historyImport: true,
          expectedFence: fence.writeFence
        }),
        "error.code",
        "identity_unresolved"
      );
      assert.nestedPropertyVal(
        yield* capture({ ...correction, eventKey: "manual:fresh" }),
        "result.outcome",
        "created"
      );
      const current = decodeFence((yield* call("status")).result);
      yield* call("resolveEvent", {
        eventKey:
          "codex:user:1:018f0300-0000-7000-8000-000000000001:018f0300-0000-7000-8000-000000000002",
        aliases: [correction.eventKey],
        sourceHash: "a".repeat(64),
        expectedFence: current.writeFence
      });
      assert.nestedPropertyVal(yield* call("status"), "result.unresolvedHistorySuppression", false);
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
  "refuses native reconciliation when the original manual source revision is unknown",
  () =>
    Effect.gen(function* () {
      const { call, capture } = yield* brain;
      const saved = decodeReceipt((yield* capture(correction)).result);
      const fence = decodeFence((yield* call("status")).result);
      assert.nestedPropertyVal(
        yield* call("resolveEvent", {
          eventKey: "codex:unverified-revision",
          aliases: [correction.eventKey],
          sourceHash: "b".repeat(64),
          expectedFence: fence.writeFence
        }),
        "error.code",
        "source_conflict"
      );
      assert.nestedPropertyVal(
        yield* call("inspect", { lessonId: saved.lessonId }),
        "result.lesson.revision",
        1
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
