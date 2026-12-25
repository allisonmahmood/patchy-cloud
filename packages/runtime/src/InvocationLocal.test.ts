import { assert, it } from "@effect/vitest";
import { build } from "esbuild";
import { CURRENT_RELEASE, TablePage, WIRE_VERSION, type GuestProtocol } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { newInternalId, sha256 } from "../../../test/crypto.js";
import { ContractLimits, Limits, OperatingLimits } from "@patchy/limits";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as CompanyDatabases from "../../company-database/src/CompanyDatabases.js";
import * as Testing from "../../company-database/src/testing.js";
import * as Tables from "../../primitives/src/Tables.js";
import * as TableOperations from "../../primitives/src/TableOperations.js";
import * as QuerySnapshot from "../../primitives/src/QuerySnapshot.js";
import * as MutationTransaction from "../../primitives/src/MutationTransaction.js";
import * as TestWakes from "../../primitives/src/test/wakes.js";
import * as TestMemberDirectory from "../../primitives/src/test/memberDirectory.js";
import * as Local from "../../execution/src/local.js";
import * as Binding from "./Binding.js";
import * as CallbackGateway from "./CallbackGateway.js";
import * as CallbackGatewayApi from "./CallbackGatewayApi.js";
import * as Executor from "./Executor.js";
import * as Invocation from "./Invocation.js";
import * as InvocationCapabilities from "./InvocationCapabilities.js";
import * as InvocationLog from "./InvocationLog.js";
import * as LoadedVersions from "./LoadedVersions.js";
import { mint } from "./MutationTransaction.js";
import * as Runtime from "./Runtime.js";
import * as RuntimeLog from "./RuntimeLog.js";
import * as ServerBundles from "./ServerBundles.js";

const viewer = {
  user: { id: "usr_dev", name: "Dev", email: "dev@patchy.local" },
  company: { id: "cmp_dev", name: "Patchy Dev", handle: "patchy-dev" },
  admin: true
};
const binding: Binding.Binding["Service"] = {
  patchId: "local3970001",
  versionId: "ver_aaaaaaaaaaaaaaaaaaaaaaaa",
  companyId: "cmp_dev",
  wireVersion: WIRE_VERSION,
  scope: "company",
  identity: viewer,
  reauthorize: Effect.succeed(viewer),
  principal: { userId: "usr_dev" },
  correlationId: "setup",
  manifest: {
    manifestVersion: 1,
    release: CURRENT_RELEASE,
    tier: 2,
    tables: { notes: { description: "Notes", columns: { title: { kind: "text" } }, indexes: {} } },
    files: {},
    uses: {},
    handlers: {
      "demo.quiet": { kind: "query", args: {}, result: { kind: "json" } },
      "demo.read": { kind: "query", args: {}, result: { kind: "json" } },
      "demo.fail": { kind: "query", args: {}, result: { kind: "json" } },
      "demo.queryTimeout": { kind: "query", args: {}, result: { kind: "json" } },
      "demo.write": { kind: "action", args: {}, result: { kind: "json" } },
      "demo.nested": { kind: "action", args: {}, result: { kind: "json" } },
      "demo.forbidden": { kind: "action", args: {}, result: { kind: "json" } },
      "demo.writeThenTimeout": { kind: "action", args: {}, result: { kind: "json" } }
    }
  }
};
const services = Layer.mergeAll(
  Tables.layer,
  InvocationLog.layer,
  RuntimeLog.layer,
  OperatingLimits.layer,
  Limits.layer,
  QuerySnapshot.layer,
  MutationTransaction.layer
).pipe(
  Layer.provideMerge(InvocationCapabilities.layer),
  Layer.provideMerge(Testing.layer()),
  Layer.provideMerge(TestWakes.layer),
  Layer.provideMerge(TestMemberDirectory.layer),
  Layer.provideMerge(FetchHttpClient.layer),
  // Short deadlines keep the timeout cases quick; each test binds its bundle
  // before the first call, so workerd's cold start never counts against them.
  Layer.provideMerge(
    Layer.succeed(ContractLimits.overrides, {
      "tier2.query.deadline": 500,
      "tier2.action.deadline": 500,
      "tier2.settlement.cleanup": 250
    })
  ),
  Layer.provideMerge(
    Layer.succeed(LoadedVersions.LoadedVersions, {
      findForViewer(this: LoadedVersions.LoadedVersions["Service"], patchId) {
        return this.find(patchId);
      },
      find: () => Effect.succeed(Option.some({ ...binding, patchTier: binding.manifest.tier }))
    })
  )
);

it.live(
  "keeps handler diagnostics private and partial-write outcomes truthful on supervised workerd",
  () =>
    Effect.gen(function* () {
      const platform = yield* SqlClient.SqlClient;
      const databases = yield* CompanyDatabases.CompanyDatabases;
      const tables = yield* Tables.Tables;
      yield* platform`INSERT INTO patches (id, company_id, owner_user_id, title, name) VALUES (${binding.patchId}, 'cmp_dev', 'usr_dev', 'Invocation', 'invocation-local')`;
      yield* databases.ensureReady(binding.companyId);
      yield* platform.withTransaction(
        Effect.gen(function* () {
          yield* platform`SELECT id FROM patches WHERE id = ${binding.patchId} FOR UPDATE`;
          yield* databases.withCompany(binding.companyId)(
            databases.withPatchLock(binding.patchId)(
              tables.provision(binding.patchId, binding.manifest)
            )
          );
        })
      );
      const handlers = yield* TableOperations.make;
      yield* handlers["tables.insert"]
        .run({ table: "notes", row: { title: "Gateway proof" } })
        .pipe(Effect.provideService(Binding.Binding, binding));
      const gateway = yield* CallbackGateway.make(handlers);
      const listener = yield* CallbackGatewayApi.listen().pipe(
        Effect.provideService(CallbackGateway.CallbackGateway, gateway)
      );
      const source = yield* Effect.promise(
        async () =>
          (
            await build({
              stdin: {
                contents: `import { query, action, createGuest, t } from "patchy/server";
      const quiet = query({args:{},result:t.json(),handler:async ctx => await ctx.tables.notes.list()});
      const read = query({args:{},result:t.json(),handler:async ctx => { ctx.log("Reading own notes"); return {viewer:ctx.viewer.user.id, page:await ctx.tables.notes.list()}; }});
      const fail = query({args:{},result:t.json(),handler:async () => { throw new Error("private diagnostic 397"); }});
      const write = action({args:{},result:t.json(),handler:async ctx => await ctx.tables.notes.insert({title:"Attributed write"})});
      const nested = action({args:{},result:t.json(),handler:async ctx => ctx.run.demo.read({})});
      const forbidden = action({args:{},result:t.json(),handler:async ctx => ctx.run.demo.write({})});
      const queryTimeout = query({args:{},result:t.json(),handler:async ctx => {
        await ctx.tables.notes.list();
        // The separate workerd process does not share the host's TestClock.
        const waiting = Promise.withResolvers();
        setTimeout(waiting.resolve, 60_000);
        await waiting.promise;
        return null;
      }});
      const writeThenTimeout = action({args:{},result:t.json(),handler:async ctx => {
        await ctx.tables.notes.insert({title:"Committed before deadline"});
        // This guest runs in a separate workerd process, outside the host TestClock.
        const waiting = Promise.withResolvers();
        setTimeout(waiting.resolve, 60_000);
        await waiting.promise;
        return null;
      }});
      export default createGuest({demo:{read,quiet,fail,write,nested,forbidden,queryTimeout,writeThenTimeout}});`,
                resolveDir: new URL("../../patchy", import.meta.url).pathname,
                sourcefile: "invocation-fixture.ts"
              },
              bundle: true,
              write: false,
              platform: "browser",
              format: "esm",
              target: "es2022",
              conditions: ["development"]
            })
          ).outputFiles[0]!.text
      );
      const bundle: GuestProtocol.Bundle = {
        companyId: binding.companyId,
        patchId: binding.patchId,
        versionId: binding.versionId,
        sha256: sha256(source),
        bundle: source
      };
      const executor = yield* Local.make({
        companyId: binding.companyId,
        callbackUrls: [listener.url],
        environment: "test"
      }).pipe(Effect.provide(WideEvents.layerNoop));
      yield* executor.bind(bundle);
      const invocations = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
        Effect.provideService(Executor.Executor, executor),
        Effect.provideService(ServerBundles.ServerBundles, { load: () => Effect.succeed(bundle) })
      );
      const runtime = yield* Runtime.make(handlers, {
        origin: "http://localhost",
        identity: () => Effect.succeed({ viewer, reauthorize: Effect.succeed(viewer) })
      }).pipe(Effect.provideService(Invocation.Invocation, invocations));
      const request = HttpServerRequest.fromWeb(
        new Request("http://localhost/api/runtime/call", {
          method: "POST",
          headers: {
            origin: "http://localhost",
            "x-patchy-wire": "1",
            "x-patchy-principal": JSON.stringify(binding.principal)
          }
        })
      );
      const call = (handler: string) =>
        runtime
          .call({
            patchId: binding.patchId,
            versionId: binding.versionId,
            wire: 1,
            principal: binding.principal,
            op: "server.call",
            args: { handler, args: {} }
          })
          .pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));
      const read = yield* call("demo.read").pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              ok: Schema.Literal(true),
              value: Schema.Struct({ viewer: Schema.String, page: TablePage })
            })
          )
        )
      );
      assert.strictEqual(read.value.viewer, "usr_dev");
      assert.deepStrictEqual(
        read.value.page.rows.map((row) => row.title),
        ["Gateway proof"]
      );
      assert.isNull(read.value.page.cursor);
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const persistence = yield* platform
        .withTransaction(
          Effect.gen(function* () {
            yield* platform`LOCK TABLE runtime_query_rollups IN ACCESS EXCLUSIVE MODE`;
            yield* Deferred.succeed(locked, undefined);
            yield* Deferred.await(unlock);
          })
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(locked);
      // Successful guest replies do not wait for platform metering persistence.
      yield* Effect.forEach([1, 2, 3], () => call("demo.quiet"), { concurrency: 3 });
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(persistence);
      const quiet = yield* platform<{ runs: string; callbacks: string }>`
        SELECT runs::text, callbacks::text FROM runtime_query_rollups
        WHERE patch_id = ${binding.patchId} AND handler = 'demo.quiet'`.pipe(
        Effect.repeat({
          until: (rows) => rows.reduce((sum, row) => sum + Number(row.runs), 0) === 3
        })
      );
      assert.strictEqual(
        quiet.reduce((sum, row) => sum + Number(row.runs), 0),
        3
      );
      assert.strictEqual(
        quiet.reduce((sum, row) => sum + Number(row.callbacks), 0),
        3
      );
      assert.deepStrictEqual(
        yield* platform`
        SELECT id FROM runtime_invocations WHERE patch_id = ${binding.patchId} AND handler = 'demo.quiet'`,
        []
      );
      assert.deepStrictEqual(
        yield* platform`
        SELECT handler FROM runtime_query_rollups WHERE patch_id = ${binding.patchId} AND handler = 'demo.read'`,
        []
      );
      assert.deepStrictEqual(yield* call("demo.nested"), read);
      const tree = yield* platform<{
        parent_handler: string;
        child_handler: string;
        child_outcome: string;
      }>`SELECT parent.handler AS parent_handler, child.handler AS child_handler,
          child.outcome AS child_outcome
        FROM runtime_invocations child JOIN runtime_invocations parent ON child.parent_id = parent.id
        WHERE parent.patch_id = ${binding.patchId}`;
      assert.deepStrictEqual(tree, [
        {
          parent_handler: "demo.nested",
          child_handler: "demo.read",
          child_outcome: "success"
        }
      ]);
      const held = yield* platform<{ parent_ms: number; child_ms: number }>`
        SELECT parent.db_ms AS parent_ms, child.db_ms AS child_ms
        FROM runtime_invocations child JOIN runtime_invocations parent ON child.parent_id = parent.id
        WHERE parent.patch_id = ${binding.patchId} AND parent.handler = 'demo.nested'`;
      assert.isAbove(held[0]!.child_ms, 0);
      assert.isAtLeast(held[0]!.parent_ms, held[0]!.child_ms);
      assert.strictEqual((yield* call("demo.forbidden").pipe(Effect.flip)).code, "access_denied");
      const eventQueue = yield* Queue.unbounded<WideEvents.WideEvent>();
      const events = yield* WideEvents.make.pipe(
        Effect.provideService(WideEvents.Sink, {
          write: (event) => Queue.offer(eventQueue, event).pipe(Effect.asVoid)
        })
      );
      const written = yield* events.withEvent({ type: "request" }, call("demo.write"));
      const event = yield* Queue.take(eventQueue);
      if (event.type !== "request") return assert.fail("Expected request event");
      assert.include(event, {
        handler: "demo.write",
        kind: "action",
        attempts: 1,
        callbacks: 1,
        commitOutcome: "committed"
      });
      assert.includeMembers([...event.operations!], ["server.call", "tables.insert"]);
      assert.isAbove(event.dbMs!, 0);
      assert.isDefined(event.closestLimitId);
      assert.isTrue(
        event.limits!.some(
          (limit) =>
            limit.limitId === "company.connections" &&
            limit.peak >= 1 &&
            limit.configRevision.deploymentRevision !== ""
        )
      );
      assert.deepInclude(written, { ok: true });
      const rows = yield* platform<{
        user_id: string | null;
        effective_principal: string;
        invocation_id: string;
      }>`SELECT user_id, effective_principal, invocation_id FROM runtime_calls WHERE patch_id = ${binding.patchId} AND op = 'tables.insert'`;
      assert.strictEqual(rows[0]?.user_id, null);
      assert.strictEqual(rows[0]?.effective_principal, "patch");
      const log = yield* InvocationLog.InvocationLog;
      assert.strictEqual(
        (yield* log.find({ companyId: binding.companyId, invocationId: rows[0]!.invocation_id }))
          ?.outcome,
        "success"
      );
      const failure = Runtime.toFailure(yield* call("demo.fail").pipe(Effect.flip));
      assert.strictEqual(failure.code, "handler_failed");
      assert.notInclude(JSON.stringify(failure), "private diagnostic 397");
      const diagnostics = yield* platform<{
        log_lines: unknown;
      }>`SELECT log_lines FROM runtime_invocations WHERE correlation_id = ${failure.correlationId!}`;
      assert.include(JSON.stringify(diagnostics[0]?.log_lines), "private diagnostic 397");
      assert.include(JSON.stringify(diagnostics[0]?.log_lines), "stack");
      const queryTimeout = yield* call("demo.queryTimeout").pipe(Effect.flip);
      assert.strictEqual(queryTimeout.code, "handler_timeout");
      assert.include(JSON.stringify(yield* call("demo.read")), "Attributed write");
      const uncertain = Runtime.toFailure(yield* call("demo.writeThenTimeout").pipe(Effect.flip));
      assert.strictEqual(uncertain.code, "unknown_outcome");
      const page = yield* handlers["tables.list"]
        .run({ table: "notes" })
        .pipe(
          Effect.provideService(Binding.Binding, binding),
          Effect.flatMap(Schema.decodeUnknownEffect(TablePage))
        );
      assert.include(
        page.rows.map((row) => row.title),
        "Committed before deadline"
      );
      const outcomes = yield* platform<{ outcome: string }>`
        SELECT outcome FROM runtime_invocations WHERE correlation_id = ${uncertain.correlationId!}
      `;
      assert.strictEqual(outcomes[0]?.outcome, "unknown_outcome");
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "runs resource-free viewer queries and nested queries before and after storage exists",
  () =>
    Effect.gen(function* () {
      const platform = yield* SqlClient.SqlClient;
      const databases = yield* CompanyDatabases.CompanyDatabases;
      const resourceFree: Binding.Binding["Service"] = {
        ...binding,
        patchId: "localfree001",
        manifest: {
          ...binding.manifest,
          tables: {},
          handlers: {
            "demo.viewer": { kind: "query", args: {}, result: { kind: "json" } },
            "demo.nested": { kind: "action", args: {}, result: { kind: "json" } }
          }
        }
      };
      yield* platform`INSERT INTO patches (id, company_id, owner_user_id, title, name)
        VALUES (${resourceFree.patchId}, ${resourceFree.companyId}, 'usr_dev', 'Viewer', 'viewer-local')`;
      const gateway = yield* CallbackGateway.make(yield* TableOperations.make);
      const listener = yield* CallbackGatewayApi.listen().pipe(
        Effect.provideService(CallbackGateway.CallbackGateway, gateway)
      );
      const source = yield* Effect.promise(
        async () =>
          (
            await build({
              stdin: {
                contents: `import { query, action, createGuest, t } from "patchy/server";
      const viewer = query({args:{},result:t.json(),handler:async ctx => ctx.viewer.user.id});
      const nested = action({args:{},result:t.json(),handler:async ctx => ctx.run.demo.viewer({})});
      export default createGuest({demo:{viewer,nested}});`,
                resolveDir: new URL("../../patchy", import.meta.url).pathname,
                sourcefile: "resource-free-invocation-fixture.ts"
              },
              bundle: true,
              write: false,
              platform: "browser",
              format: "esm",
              target: "es2022",
              conditions: ["development"]
            })
          ).outputFiles[0]!.text
      );
      const bundle: GuestProtocol.Bundle = {
        companyId: resourceFree.companyId,
        patchId: resourceFree.patchId,
        versionId: resourceFree.versionId,
        sha256: sha256(source),
        bundle: source
      };
      const executor = yield* Local.make({
        companyId: resourceFree.companyId,
        callbackUrls: [listener.url],
        environment: "test"
      }).pipe(Effect.provide(WideEvents.layerNoop));
      yield* executor.bind(bundle);
      const invocations = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
        Effect.provideService(Executor.Executor, executor),
        Effect.provideService(ServerBundles.ServerBundles, { load: () => Effect.succeed(bundle) })
      );
      for (const provisioned of [false, true]) {
        if (provisioned) yield* databases.ensureReady(resourceFree.companyId);
        for (const handler of ["demo.viewer", "demo.nested"])
          assert.deepStrictEqual(
            yield* invocations.call(
              { handler, args: {} },
              { ...resourceFree, correlationId: newInternalId("call") }
            ),
            { ok: true, value: "usr_dev" }
          );
        if (!provisioned)
          assert.deepStrictEqual(
            yield* platform`SELECT company_id FROM company_databases WHERE company_id = ${resourceFree.companyId}`,
            []
          );
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "runs the actions sent right after one that timed out, on a process of their own",
  () =>
    Effect.gen(function* () {
      const platform = yield* SqlClient.SqlClient;
      const timed: Binding.Binding["Service"] = {
        ...binding,
        patchId: "localtimed01",
        manifest: {
          ...binding.manifest,
          tables: {},
          handlers: {
            "demo.nap": {
              kind: "action",
              args: { ms: { kind: "integer" } },
              result: { kind: "json" }
            }
          }
        }
      };
      yield* platform`INSERT INTO patches (id, company_id, owner_user_id, title, name)
        VALUES (${timed.patchId}, ${timed.companyId}, 'usr_dev', 'Timed', 'timed-local')`;
      const gateway = yield* CallbackGateway.make(yield* TableOperations.make);
      const listener = yield* CallbackGatewayApi.listen().pipe(
        Effect.provideService(CallbackGateway.CallbackGateway, gateway)
      );
      const source = yield* Effect.promise(
        async () =>
          (
            await build({
              stdin: {
                contents: `import { action, createGuest, t } from "patchy/server";
      const nap = action({args:{ms:t.integer()},result:t.json(),handler:async (ctx, {ms}) => {
        // The separate workerd process does not share the host's TestClock.
        const waiting = Promise.withResolvers();
        setTimeout(waiting.resolve, ms);
        await waiting.promise;
        return ms;
      }});
      export default createGuest({demo:{nap}});`,
                resolveDir: new URL("../../patchy", import.meta.url).pathname,
                sourcefile: "timed-invocation-fixture.ts"
              },
              bundle: true,
              write: false,
              platform: "browser",
              format: "esm",
              target: "es2022",
              conditions: ["development"]
            })
          ).outputFiles[0]!.text
      );
      const bundle: GuestProtocol.Bundle = {
        companyId: timed.companyId,
        patchId: timed.patchId,
        versionId: timed.versionId,
        sha256: sha256(source),
        bundle: source
      };
      const executor = yield* Local.make({
        companyId: timed.companyId,
        callbackUrls: [listener.url],
        environment: "test"
      }).pipe(Effect.provide(WideEvents.layerNoop));
      yield* executor.bind(bundle);
      const invocations = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
        Effect.provideService(Executor.Executor, executor),
        Effect.provideService(ServerBundles.ServerBundles, { load: () => Effect.succeed(bundle) }),
        Effect.provideService(ContractLimits.overrides, { "tier2.action.deadline": 2_500 })
      );
      const nap = (ms: number) =>
        invocations
          .call(
            { handler: "demo.nap", args: { ms } },
            { ...timed, correlationId: newInternalId("call") }
          )
          .pipe(Effect.result);
      const timedOut = yield* nap(60_000);
      assert.include(timedOut, { _tag: "Failure" });
      if (timedOut._tag === "Failure") assert.strictEqual(timedOut.failure.code, "handler_timeout");
      // Both outlast the second the supervisor gives the timed-out call before it ends its process.
      assert.deepStrictEqual(
        (yield* Effect.all([nap(1_500), nap(1_600)], { concurrency: 2 })).map((reply) =>
          reply._tag === "Success" ? reply.success : reply.failure.code
        ),
        [
          { ok: true, value: 1_500 },
          { ok: true, value: 1_600 }
        ]
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "loads an SDK-built bundle with descriptions, holds its read-only action to reads and keeps its agent tool from pages",
  () =>
    Effect.gen(function* () {
      const platform = yield* SqlClient.SqlClient;
      const marked: Binding.Binding["Service"] = {
        ...binding,
        patchId: "localagent01",
        manifest: {
          ...binding.manifest,
          tables: {},
          handlers: {
            "demo.viewer": {
              kind: "query",
              description: "Who is looking.",
              args: {},
              result: { kind: "json", description: "Their user id." }
            },
            "demo.save": { kind: "mutation", args: {}, result: { kind: "json" } },
            "demo.peek": { kind: "action", readOnly: true, args: {}, result: { kind: "json" } },
            "demo.peekSave": { kind: "action", readOnly: true, args: {}, result: { kind: "json" } },
            "demo.peekRead": { kind: "action", readOnly: true, args: {}, result: { kind: "json" } },
            "demo.reach": { kind: "action", args: {}, result: { kind: "json" } },
            "agent.lookup": {
              kind: "query",
              description: "Looks the viewer up, for agents.",
              agentTool: true,
              args: {},
              result: { kind: "json" }
            },
            "agent.legacy": { kind: "query", args: {}, result: { kind: "json" } }
          }
        }
      };
      yield* platform`INSERT INTO patches (id, company_id, owner_user_id, title, name)
        VALUES (${marked.patchId}, ${marked.companyId}, 'usr_dev', 'Agent area', 'agent-area-local')`;
      const gateway = yield* CallbackGateway.make(yield* TableOperations.make);
      const listener = yield* CallbackGatewayApi.listen().pipe(
        Effect.provideService(CallbackGateway.CallbackGateway, gateway)
      );
      // The SDK writes descriptions and the read-only flag; the agent tool mark comes only from
      // a build of agent/, so it is added by hand.
      const source = yield* Effect.promise(
        async () =>
          (
            await build({
              stdin: {
                contents: `import { query, mutation, action, createGuest, t } from "patchy/server";
      const tool = (handler) => ({ ...handler, descriptor: { ...handler.descriptor, agentTool: true } });
      const viewer = (description) => query({...description,args:{},result:t.json(),handler:async ctx => ctx.viewer.user.id});
      export default createGuest({
        demo: {
          viewer: query({description:"Who is looking.",args:{},result:t.json().describe("Their user id."),handler:async ctx => ctx.viewer.user.id}),
          save: mutation({args:{},result:t.json(),handler:async () => "saved"}),
          peek: action({readOnly:true,args:{},result:t.json(),handler:async ctx => ctx.tables.notes.insert({title:"forced"})}),
          peekSave: action({readOnly:true,args:{},result:t.json(),handler:async ctx => ctx.run.demo.save({})}),
          peekRead: action({readOnly:true,args:{},result:t.json(),handler:async ctx => ctx.run.demo.viewer({})}),
          reach: action({args:{},result:t.json(),handler:async ctx => ctx.run.agent.lookup({})})
        },
        agent: { lookup: tool(viewer({description:"Looks the viewer up, for agents."})), legacy: viewer({}) }
      });`,
                resolveDir: new URL("../../patchy", import.meta.url).pathname,
                sourcefile: "agent-area-invocation-fixture.ts"
              },
              bundle: true,
              write: false,
              platform: "browser",
              format: "esm",
              target: "es2022",
              conditions: ["development"]
            })
          ).outputFiles[0]!.text
      );
      const bundle: GuestProtocol.Bundle = {
        companyId: marked.companyId,
        patchId: marked.patchId,
        versionId: marked.versionId,
        sha256: sha256(source),
        bundle: source
      };
      const executor = yield* Local.make({
        companyId: marked.companyId,
        callbackUrls: [listener.url],
        environment: "test"
      }).pipe(Effect.provide(WideEvents.layerNoop));
      // The loader decodes the bundle's own description of its handlers.
      yield* executor.bind(bundle);
      const invocations = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
        Effect.provideService(Executor.Executor, executor),
        Effect.provideService(ServerBundles.ServerBundles, { load: () => Effect.succeed(bundle) })
      );
      const call = (handler: string) =>
        invocations.call(
          { handler, args: {} },
          { ...marked, correlationId: newInternalId("call") }
        );
      const refusal = (handler: string) =>
        call(handler).pipe(
          Effect.flip,
          Effect.map((error) => Runtime.toFailure(error))
        );
      for (const handler of ["demo.viewer", "demo.peekRead", "agent.legacy"])
        assert.deepStrictEqual(yield* call(handler), { ok: true, value: "usr_dev" });
      assert.include(yield* refusal("demo.peek"), {
        code: "access_denied",
        error:
          "This action only reads, so it can't change anything. The patch's builder can make it a write action."
      });
      for (const handler of ["demo.peekSave", "agent.lookup", "demo.reach"])
        assert.strictEqual((yield* refusal(handler)).code, "access_denied", handler);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "an agent's call runs its tool as the person, with its agent at every depth, rechecks company callbacks and names it in the log",
  () =>
    Effect.gen(function* () {
      const platform = yield* SqlClient.SqlClient;
      const databases = yield* CompanyDatabases.CompanyDatabases;
      const tables = yield* Tables.Tables;
      const area: Binding.Binding["Service"] = {
        ...binding,
        patchId: "localagent02",
        manifest: {
          ...binding.manifest,
          uses: { members: { kind: "members" } },
          handlers: {
            "deals.who": { kind: "query", args: {}, result: { kind: "json" } },
            ...Object.fromEntries(
              (
                [
                  ["who", "query"],
                  ["nested", "action"],
                  ["save", "mutation"],
                  ["member", "action"]
                ] as const
              ).map(([tool, kind]) => [
                `agent.${tool}`,
                {
                  kind,
                  description: `The ${tool} tool.`,
                  agentTool: true,
                  args: {},
                  result: { kind: "json" }
                }
              ])
            )
          }
        }
      };
      yield* platform`INSERT INTO patches (id, company_id, owner_user_id, title, name)
        VALUES (${area.patchId}, ${area.companyId}, 'usr_dev', 'Agent calls', 'agent-calls-local')`;
      yield* databases.ensureReady(area.companyId);
      yield* platform.withTransaction(
        Effect.gen(function* () {
          yield* platform`SELECT id FROM patches WHERE id = ${area.patchId} FOR UPDATE`;
          yield* databases.withCompany(area.companyId)(
            databases.withPatchLock(area.patchId)(tables.provision(area.patchId, area.manifest))
          );
        })
      );
      let memberReads = 0;
      const gateway = yield* CallbackGateway.make({
        ...(yield* TableOperations.make),
        "members.get": {
          kind: "read",
          run: () =>
            Effect.sync(() => {
              memberReads++;
              return null;
            })
        }
      });
      const listener = yield* CallbackGatewayApi.listen().pipe(
        Effect.provideService(CallbackGateway.CallbackGateway, gateway)
      );
      // The build passes agent/ files by name; they fold into the marked `agent` module, and
      // `who` is the page's handler re-exported as a tool.
      const source = yield* Effect.promise(
        async () =>
          (
            await build({
              stdin: {
                contents: `import { query, mutation, action, createGuest, t } from "patchy/server";
      const who = query({description:"The who tool.",args:{},result:t.json(),handler:async ctx => ({viewer:ctx.viewer.user.id, agent:ctx.agent})});
      const nested = action({description:"The nested tool.",args:{},result:t.json(),handler:async ctx => ({agent:ctx.agent, nested:await ctx.run.deals.who({})})});
      const save = mutation({description:"The save tool.",args:{},result:t.json(),handler:async ctx => { await ctx.tables.notes.insert({title:"From an agent"}); return ctx.agent; }});
      const member = action({description:"The member tool.",args:{},result:t.json(),handler:async ctx => { await ctx.members.get(ctx.viewer.user.id); return ctx.members.get(ctx.viewer.user.id); }});
      export default createGuest({ deals: { who } }, [], { tools: { who, nested, save, member } });`,
                resolveDir: new URL("../../patchy", import.meta.url).pathname,
                sourcefile: "agent-call-invocation-fixture.ts"
              },
              bundle: true,
              write: false,
              platform: "browser",
              format: "esm",
              target: "es2022",
              conditions: ["development"]
            })
          ).outputFiles[0]!.text
      );
      const bundle: GuestProtocol.Bundle = {
        companyId: area.companyId,
        patchId: area.patchId,
        versionId: area.versionId,
        sha256: sha256(source),
        bundle: source
      };
      const executor = yield* Local.make({
        companyId: area.companyId,
        callbackUrls: [listener.url],
        environment: "test"
      }).pipe(Effect.provide(WideEvents.layerNoop));
      yield* executor.bind(bundle);
      const invocations = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
        Effect.provideService(Executor.Executor, executor),
        Effect.provideService(ServerBundles.ServerBundles, { load: () => Effect.succeed(bundle) })
      );
      const agentCall = (
        tool: string,
        options: {
          readonly recheck?: Invocation.AgentCall["recheck"];
          readonly key?: string;
          readonly onReplay?: Invocation.AgentCall["onReplay"];
        } = {}
      ) =>
        Invocation.callAgent({
          version: area,
          person: viewer,
          agent: { name: "Claude" },
          tool,
          args: {},
          ...(options.key === undefined ? {} : { mutationKey: options.key }),
          ...(options.onReplay === undefined ? {} : { onReplay: options.onReplay }),
          recheck: options.recheck ?? Effect.succeed(viewer)
        }).pipe(Effect.provideService(Invocation.Invocation, invocations));
      const claude = { name: "Claude" };
      assert.deepStrictEqual(yield* agentCall("who"), {
        ok: true,
        value: { viewer: "usr_dev", agent: claude }
      });
      // The page's own call of the handler the tool re-exports has no agent.
      assert.deepStrictEqual(
        yield* invocations.call(
          { handler: "deals.who", args: {} },
          { ...area, correlationId: newInternalId("call") }
        ),
        { ok: true, value: { viewer: "usr_dev", agent: null } }
      );
      assert.deepStrictEqual(yield* agentCall("nested"), {
        ok: true,
        value: { agent: claude, nested: { viewer: "usr_dev", agent: claude } }
      });
      const key = yield* mint;
      let replays = 0;
      const onReplay = Effect.sync(() => void replays++);
      const saved = yield* agentCall("save", { key, onReplay });
      assert.strictEqual(replays, 0);
      assert.isTrue(saved.ok);
      if (saved.ok) assert.deepStrictEqual(saved.value, claude);
      // A failing recheck stops the call at its next company callback.
      let rechecks = 0;
      const refused = yield* agentCall("member", {
        recheck: Effect.suspend(() =>
          ++rechecks === 1 ? Effect.succeed(viewer) : Effect.fail(new Runtime.AccessDenied({}))
        )
      }).pipe(Effect.flip);
      assert.strictEqual(refused.code, "access_denied");
      assert.deepStrictEqual([rechecks, memberReads], [2, 1]);
      // Every logged invocation of the agent's calls, nested ones included, names the agent
      // beside its person; its write names the agent connection as its credential.
      const log = yield* InvocationLog.InvocationLog;
      const { entries } = yield* log.page({
        companyId: area.companyId,
        patchId: area.patchId,
        limit: 10
      });
      assert.deepStrictEqual(
        entries.map(({ invocation }) => [
          invocation.handler,
          invocation.initiatingViewerId,
          invocation.agent
        ]),
        [
          ["agent.member", "usr_dev", claude],
          ["agent.save", "usr_dev", claude],
          ["agent.nested", "usr_dev", claude]
        ]
      );
      const child = entries[2]!.tree.find((step) => step.type === "invocation")!;
      assert.deepStrictEqual(
        (yield* log.find({ companyId: area.companyId, invocationId: child.id }))?.agent,
        claude
      );
      const write = entries[1]!.tree.find((step) => step.name === "tables.insert")!;
      const [row] = yield* platform<{
        correlationId: string;
      }>`SELECT correlation_id AS "correlationId" FROM runtime_calls WHERE id = ${write.id}`;
      const call = yield* (yield* RuntimeLog.RuntimeLog).find({
        companyId: area.companyId,
        correlationId: row!.correlationId
      });
      assert.include(call, {
        credentialKind: "agent",
        effectivePrincipal: "patch",
        outcome: "success"
      });
      assert.deepStrictEqual(call?.agent, claude);
      // Retried under its key, the change answers with its first outcome and says so.
      assert.deepStrictEqual(yield* agentCall("save", { key, onReplay }), saved);
      assert.strictEqual(replays, 1);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);
