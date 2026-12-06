import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { build } from "esbuild";
import { Manifest, type GuestProtocol } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { Cryptography } from "@patchy/core";
import * as Inspection from "@patchy/execution/inspection";
import * as Local from "@patchy/execution/local";
import * as LoadedVersions from "../../patches/src/LoadedVersions.js";
import { MutationTransaction, QuerySnapshot, TableOperations } from "@patchy/primitives";
import {
  CallbackGateway,
  CallbackGatewayApi,
  Executor,
  Invocation,
  InvocationCapabilities,
  InvocationLog,
  RuntimeLog,
  ServerBundles
} from "@patchy/runtime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  at,
  call,
  company,
  door,
  harness,
  objectAt,
  PRODUCTION,
  publish
} from "../../mcp/src/test/door.js";
import { executeConfig } from "./executeConfig.js";
import { personalBrainFiles } from "./personalBrainTemplate.js";
import * as TestMemberDirectory from "../../primitives/src/test/memberDirectory.js";

const decodeManifest = Schema.decodeUnknownSync(Manifest);
const decodeStatus = Schema.decodeUnknownSync(Schema.Struct({ writeFence: Schema.String }));
const decodeReceipt = Schema.decodeUnknownSync(
  Schema.Struct({ lessonId: Schema.String, revision: Schema.Int })
);
const controlsList = Schema.is(Schema.Struct({ table: Schema.Literal("controls") }));
const services = Layer.mergeAll(
  InvocationLog.layer,
  RuntimeLog.layer,
  QuerySnapshot.layer,
  MutationTransaction.layer,
  LoadedVersions.layer,
  NodeServices.layer,
  FetchHttpClient.layer,
  TestMemberDirectory.layer
).pipe(Layer.provideMerge(InvocationCapabilities.layer), Layer.provideMerge(harness));

it.layer(services, { excludeTestServices: true, timeout: 90_000 })(
  "Personal Brain concurrent writes",
  (it) => {
    it.effect(
      "an edit already in flight cannot restore a lesson after forgetting commits",
      () =>
        Effect.gen(function* () {
          const acme = yield* company("brainrace", [["Owner", "admin"]]);
          const owner = acme.people[0]!;
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-brain-race-" });
          const files = personalBrainFiles(
            PRODUCTION,
            { userId: owner.id, companyId: acme.id },
            "brain-race"
          );
          for (const [file, contents] of Object.entries(files)) {
            if (file.includes("/"))
              yield* fs.makeDirectory(`${root}/${file.slice(0, file.lastIndexOf("/"))}`, {
                recursive: true
              });
            yield* fs.writeFileString(`${root}/${file}`, contents);
          }
          yield* fs.makeDirectory(`${root}/node_modules`, { recursive: true });
          yield* fs.symlink(new URL("..", import.meta.url).pathname, `${root}/node_modules/patchy`);
          yield* fs.makeDirectory(`${root}/patchy/_generated`, { recursive: true });
          yield* fs.writeFileString(
            `${root}/patchy/_generated/server.ts`,
            'export * from "patchy/server";'
          );
          const manifest = decodeManifest(
            yield* Effect.promise(() =>
              executeConfig(`${root}/patchy.config.ts`, { resolve: false })
            )
          );
          const text = (yield* Effect.promise(() =>
            build({
              stdin: {
                resolveDir: root,
                sourcefile: "brain-race.ts",
                contents:
                  'import * as brain from "./server/brain.ts"; import * as tools from "./agent/brain.ts"; import {createGuest} from "patchy/server"; export default createGuest({brain},[],{brain:tools});'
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
          const published = yield* publish(acme.id, owner, "brain-race", {
            handlers: yield* Inspection.inspect(text),
            tables: manifest.tables
          });
          const operations = yield* TableOperations.make;
          const paused = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let pauseNext = false;
          const gateway = yield* CallbackGateway.make({
            ...operations,
            "tables.list": {
              ...operations["tables.list"],
              run: (args: Parameters<(typeof operations)["tables.list"]["run"]>[0]) =>
                operations["tables.list"].run(args).pipe(
                  Effect.tap(() => {
                    if (!controlsList(args) || !pauseNext) return Effect.void;
                    pauseNext = false;
                    return Deferred.succeed(paused, undefined).pipe(
                      Effect.andThen(Deferred.await(release))
                    );
                  })
                )
            }
          });
          const listener = yield* CallbackGatewayApi.listen().pipe(
            Effect.provideService(CallbackGateway.CallbackGateway, gateway)
          );
          const crypto = yield* Cryptography.Cryptography;
          const bundle: GuestProtocol.Bundle = {
            companyId: acme.id,
            patchId: published.patchId,
            versionId: published.versionId,
            sha256: yield* crypto.sha256(text),
            bundle: text
          };
          const executor = yield* Local.make({
            companyId: acme.id,
            callbackUrls: [listener.url],
            environment: "test"
          }).pipe(Effect.provide(WideEvents.layerNoop));
          yield* executor.bind(bundle);
          const invocation = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
            Effect.provideService(Executor.Executor, executor),
            Effect.provideService(ServerBundles.ServerBundles, {
              load: () => Effect.succeed(bundle)
            })
          );
          const send = yield* door(PRODUCTION, "203.0.113.70").pipe(
            Effect.provideService(Invocation.Invocation, invocation)
          );
          const read = (tool: string, args: object = {}) =>
            send(call(owner.token, "read_patch", { patch: "brain-race", tool, args }));
          const change = (tool: string, args: object, key: string) =>
            send(call(owner.token, "change_patch", { patch: "brain-race", tool, args, key }));
          const result = (reply: { json: unknown }) =>
            at(reply.json, "result.structuredContent.result");
          const { writeFence } = decodeStatus(result(yield* read("status")));
          const receipt = decodeReceipt(
            result(
              yield* change(
                "remember",
                {
                  eventKey: "manual:invented-race",
                  patchId: "workingpatch",
                  correction: "Make triage compact.",
                  context: "Invented triage revision.",
                  guidance: "Compact triage controls.",
                  appliesWhen: "Dense triage screens.",
                  basis: "stated",
                  expectedFence: writeFence
                },
                "capture"
              )
            )
          );
          pauseNext = true;
          const editing = yield* change(
            "edit",
            {
              lessonId: receipt.lessonId,
              expectedRevision: receipt.revision,
              expectedFence: writeFence,
              guidance: "An obsolete prepared edit.",
              appliesWhen: "Dense screens.",
              basis: "stated"
            },
            "stale-edit"
          ).pipe(Effect.forkChild);
          yield* Deferred.await(paused);
          const forgotten = yield* change(
            "forget",
            {
              lessonId: receipt.lessonId,
              expectedRevision: receipt.revision,
              expectedFence: writeFence
            },
            "forget"
          );
          assert.strictEqual(
            objectAt(forgotten.json, "result.structuredContent.result")["outcome"],
            "forgotten"
          );
          yield* Deferred.succeed(release, undefined);
          const edited = yield* Fiber.join(editing);
          assert.strictEqual(
            objectAt(edited.json, "result.structuredContent.error")["code"],
            "stale_write"
          );
          const after = yield* read("inspect", { lessonId: receipt.lessonId });
          assert.strictEqual(
            objectAt(after.json, "result.structuredContent.error")["code"],
            "not_found"
          );
          const retry = yield* change(
            "edit",
            {
              lessonId: receipt.lessonId,
              expectedRevision: receipt.revision,
              expectedFence: writeFence,
              guidance: "An obsolete prepared edit.",
              appliesWhen: "Dense screens.",
              basis: "stated"
            },
            "stale-edit"
          );
          assert.strictEqual(
            objectAt(retry.json, "result.structuredContent.error")["code"],
            "stale_write"
          );
        }).pipe(Effect.scoped),
      90_000
    );
  }
);
