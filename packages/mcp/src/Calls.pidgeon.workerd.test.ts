import * as NotionSource from "../../integrations/src/notion/Source.js";
import { readFileSync } from "node:fs";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as WideEvents from "@patchy/analytics/wide-events";
import type { GuestProtocol } from "@patchy/api";
import { sha256 } from "../../../test/crypto.js";
import * as Inspection from "@patchy/execution/inspection";
import * as Local from "@patchy/execution/local";
import { LoadedVersions } from "@patchy/patches";
import { MutationTransaction, QuerySnapshot } from "@patchy/primitives";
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
import * as ConnectionStore from "../../integrations/src/ConnectionStore.js";
import * as CredentialKeys from "../../integrations/src/CredentialKeys.js";
import * as SqlConnectionStore from "../../integrations/src/SqlConnectionStore.js";
import * as Operations from "../../integrations/src/pidgeon/Operations.js";
import * as PostgresSource from "../../integrations/src/postgres/Source.js";
import * as PostHogSource from "../../integrations/src/posthog/Source.js";
import * as AttioSource from "../../integrations/src/attio/Source.js";
import * as ImapTest from "../../integrations/src/test/imap.js";
import * as GithubTest from "../../integrations/src/test/github.js";
import * as PidgeonTest from "../../integrations/src/test/pidgeon.js";
import {
  at,
  call,
  company,
  door,
  harnessWith,
  objectAt,
  PRODUCTION,
  publish,
  type Person
} from "./test/door.js";

const support = { id: "conn_agent_frozen", handle: "support" };
const companyId = "cmp_door_frozen";
const email = "support@acme.example";
const metadata = {
  connection: {
    ...support,
    companyId,
    integration: "pidgeon" as const,
    description: "Support",
    mode: "company" as const,
    status: "connected" as const,
    blockGuests: false,
    credentialRevision: 1,
    metadataRevision: 1,
    display: { inboxId: "inbox_frozen", email, access: "send" as const, test: true },
    lastTestedAt: null,
    lastDiscoveredAt: null,
    createdBy: "usr_door_frozen_0"
  },
  snapshots: [
    {
      revision: 1,
      metadata: {
        integration: "pidgeon" as const,
        snapshot: {
          version: 2 as const,
          address: { email, displayName: null },
          access: "send" as const,
          test: true,
          labels: []
        }
      }
    }
  ]
};
const keys = CredentialKeys.layerFromKeys(
  Redacted.make(`test:${Buffer.alloc(32, 7).toString("base64")}`)
);
const sources = Layer.mergeAll(
  Layer.succeed(
    PostgresSource.Source,
    PostgresSource.Source.of({
      test: () => Effect.die("No Postgres"),
      inspect: () => Effect.die("No Postgres")
    })
  ),
  PostHogSource.layer,
  AttioSource.layer,
  NotionSource.layer,
  ImapTest.offline,
  GithubTest.unconfigured
).pipe(Layer.provideMerge(keys));
const services = Layer.mergeAll(
  InvocationLog.layer,
  RuntimeLog.layer,
  QuerySnapshot.layer,
  MutationTransaction.layer,
  LoadedVersions.layer,
  NodeServices.layer,
  FetchHttpClient.layer
).pipe(
  Layer.provideMerge(InvocationCapabilities.layer),
  Layer.provideMerge(harnessWith([metadata]))
);

it.layer(services, { excludeTestServices: true, timeout: 90_000 })(
  "released guest through MCP change_patch",
  (it) => {
    it.effect(
      "relays the frozen guest's write failures with applied and journals the provider outcome",
      () =>
        Effect.gen(function* () {
          const acme = yield* company("frozen", [
            ["Priya Shah", "admin"],
            ["Ben Okafor", "member"]
          ]);
          const [owner, viewer] = acme.people as [Person, Person];
          const pidgeon = PidgeonTest.double();
          const inbox = pidgeon.inbox(email);
          const key = pidgeon.key("send");
          const store = yield* SqlConnectionStore.make.pipe(
            Effect.provide(Layer.merge(sources, pidgeon.layer))
          );
          yield* PidgeonTest.seed({
            companyId: acme.id,
            userId: owner.id,
            ...support,
            inboxId: inbox,
            email,
            key,
            test: true
          }).pipe(Effect.provide(keys));
          const text = readFileSync(
            new URL("./test/pidgeon-agent-0.47.0.mjs", import.meta.url),
            "utf8"
          );
          const descriptors = yield* Inspection.inspect(text);
          assert.deepInclude(descriptors["agent.send"], { kind: "action", agentTool: true });
          const patch = yield* publish(acme.id, owner, "support-desk", {
            handlers: descriptors,
            uses: { support: { kind: "pidgeon", ...support, revision: 1 } }
          });
          const handlers = yield* Operations.makeHandlers.pipe(
            Effect.provide(pidgeon.layer),
            Effect.provideService(ConnectionStore.ConnectionStore, store)
          );
          const gateway = yield* CallbackGateway.make(handlers);
          const listener = yield* CallbackGatewayApi.listen().pipe(
            Effect.provideService(CallbackGateway.CallbackGateway, gateway)
          );
          const bundle: GuestProtocol.Bundle = {
            companyId: acme.id,
            patchId: patch.patchId,
            versionId: patch.versionId,
            sha256: sha256(text),
            bundle: text
          };
          const executor = yield* Local.make({
            companyId: acme.id,
            callbackUrls: [listener.url],
            environment: "test"
          }).pipe(Effect.provide(WideEvents.layerNoop));
          const invocation = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
            Effect.provideService(Executor.Executor, executor),
            Effect.provideService(ServerBundles.ServerBundles, {
              load: () => Effect.succeed(bundle)
            })
          );
          const send = yield* door(PRODUCTION, "203.0.113.51").pipe(
            Effect.provideService(Invocation.Invocation, invocation)
          );
          for (const stage of ["before", "after"] as const) {
            pidgeon.fault(
              stage === "before"
                ? PidgeonTest.route("POST", `/email/inboxes/${inbox}/drafts`)
                : PidgeonTest.route("POST", /\/send$/),
              { lost: true }
            );
            const response = yield* send(
              call(viewer.token, "change_patch", {
                patch: "support-desk",
                tool: "send",
                args: { draft: `frozen-agent-${stage}-001` },
                key: `frozen-request-${stage}-001`
              })
            );
            assert.strictEqual(response.status, 200, response.text);
            assert.strictEqual(at(response.json, "result.isError"), true, response.text);
            const failure = objectAt(response.json, "result.structuredContent.error");
            assert.deepInclude(failure, {
              from: "patchy",
              details:
                stage === "before"
                  ? { applied: false }
                  : { reason: "unconfirmed", applied: "unknown" }
            });
            assert.strictEqual(
              failure.code,
              stage === "before" ? "source_unavailable" : "idempotency_conflict"
            );
            assert.isString(failure.message);
            assert.include(
              String(failure.message),
              stage === "before"
                ? "Pidgeon could not be reached or answered unexpectedly."
                : new Operations.Unconfirmed({}).message
            );
            assert.include(String(failure.message), "Correlation id:");
            assert.strictEqual(
              pidgeon.requests.filter(PidgeonTest.route("POST", /\/send$/)).length,
              stage === "before" ? 0 : 1
            );
          }
          const rows = yield* (yield* RuntimeLog.RuntimeLog).recent({
            companyId: acme.id,
            connectionId: support.id,
            patchIds: [patch.patchId]
          });
          assert.deepStrictEqual(rows.map((row) => row.outcome).sort(), ["failure", "unknown"]);
          assert.isTrue(rows.every((row) => row.op === "pidgeon.write"));
          assert.isTrue(
            rows.every((row) => row.userId === viewer.id && row.agent?.name === "Claude Code")
          );
        }).pipe(Effect.scoped),
      90_000
    );
  }
);
