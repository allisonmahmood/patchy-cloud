// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off -- Real processes exercise provider identity, execution and stop metering.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as LocalTaskProvider from "./localTaskProvider.js";
import * as Store from "./localTaskStore.js";
import * as TaskProvider from "./TaskProvider.js";
import { Deployment, NodeCryptography } from "@patchy/core";

const listener = (headers: IncomingMessage["headers"][]) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = createServer((request, response) => {
        headers.push(request.headers);
        response.setHeader("content-type", "application/json");
        response.end('{"ok":true,"value":42}');
      });
      const ready = Promise.withResolvers<void>();
      server.once("error", ready.reject);
      server.listen(0, "127.0.0.1", ready.resolve);
      await ready.promise;
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("Missing callback address");
      return { server, url: `http://127.0.0.1:${address.port}/callback` };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          })
      )
  );

it.live(
  "routes independent providers to one task after its creating host closes and retains final metering",
  () =>
    Effect.gen(function* () {
      const hostScope = yield* Scope.make();
      const firstHeaders: IncomingMessage["headers"][] = [];
      const otherHeaders: IncomingMessage["headers"][] = [];
      const firstHost = yield* listener(firstHeaders).pipe(
        Effect.provideService(Scope.Scope, hostScope)
      );
      const otherHost = yield* listener(otherHeaders);
      const options = yield* LocalTaskProvider.resource({
        callbackUrls: [firstHost.url, otherHost.url]
      });
      const provider = yield* LocalTaskProvider.make(options).pipe(
        Effect.provideService(Scope.Scope, hostScope)
      );
      const other = yield* LocalTaskProvider.make(options);
      // A local task runs at the size it was asked for, and reports it from every host.
      const input = {
        taskId: "provider-task",
        deploymentRevision: "deployment-a",
        size: TaskProvider.small
      };
      const [first, repeated] = yield* Effect.all([provider.start(input), other.start(input)], {
        concurrency: "unbounded"
      });
      assert.strictEqual(first.startedAt, repeated.startedAt);
      assert.deepStrictEqual(repeated.size, TaskProvider.small);
      yield* Scope.close(hostScope, Exit.void);
      assert.deepStrictEqual(yield* other.list, [first]);
      const source = `export default { async fetch(request, env, ctx) { const input = await request.json(); return Response.json(input.type === "describe" ? {ok:true,handlers:{}} : await ctx.props.callbacks.call({op:"read",args:{}})); } };`;
      const bound = yield* other.bind(input.taskId, {
        companyId: "company",
        bindingEpoch: 1,
        bundle: {
          companyId: "company",
          patchId: "patch",
          versionId: "version",
          bundle: source,
          sha256: createHash("sha256").update(source).digest("hex")
        }
      });
      assert.isDefined(bound.binding);
      const result = yield* other.invoke(input.taskId, {
        bindingEpoch: 1,
        request: {
          wire: 1,
          binding: bound.binding!,
          processGeneration: bound.processGeneration!,
          invocationId: "invocation",
          attemptId: "attempt",
          deadline: Date.now() + 5_000,
          handler: "demo.query",
          args: {},
          viewer: {
            user: { id: "user", name: "Viewer", email: "viewer@example.test" },
            company: { id: "company", name: "Company", handle: "company" },
            admin: false
          },
          callback: { url: otherHost.url, capability: "other-host-capability" }
        }
      });
      assert.strictEqual(result.outcome, "returned");
      if (result.outcome !== "returned") return assert.fail("The handler did not return.");
      assert.deepStrictEqual(result.reply, { ok: true, value: 42 });
      assert.deepStrictEqual(firstHeaders, []);
      assert.strictEqual(otherHeaders[0]?.authorization, "Bearer other-host-capability");
      assert.strictEqual(otherHeaders[0]?.["x-patchy-binding-epoch"], "1");
      assert.strictEqual(
        otherHeaders[0]?.["x-patchy-process-generation"],
        String(bound.processGeneration)
      );
      const stopped = yield* other.stop(input.taskId);
      assert.strictEqual(stopped.state, "stopped");
      assert.isAtLeast(stopped.stoppedAt!, first.startedAt);
      const restarted = yield* LocalTaskProvider.make(options);
      assert.deepStrictEqual(yield* restarted.stop(input.taskId), stopped);
      const reports = yield* restarted.stats(input.taskId, { bindingEpoch: 1 });
      assert.strictEqual(reports.stopped, true);
      assert.strictEqual(reports.reports[0]?.cause, "stopped");
      assert.strictEqual(reports.reports[0]?.callsServed, 1);
      assert.isAbove(reports.reports[0]!.peakRssBytes, 0);
      const ack = yield* provider.stats(input.taskId, {
        bindingEpoch: 1,
        acknowledgeReports: reports.reports.map(({ reportId }) => reportId)
      });
      assert.deepStrictEqual(ack.reports, []);
      assert.deepStrictEqual(
        (yield* restarted.stats(input.taskId, { bindingEpoch: 1 })).reports,
        []
      );
      assert.strictEqual((yield* provider.start(input)).state, "stopped");
      const refused = yield* provider
        .bind(input.taskId, { companyId: "other-company", bindingEpoch: 2 })
        .pipe(Effect.flip);
      assert.strictEqual(refused.reason, "stopped");
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 20_000 }
);

it.live(
  "sends its bundle to a retained supervisor from before binds by hash, never after a lost reply",
  () =>
    Effect.gen(function* () {
      const fetch = yield* HttpClient.HttpClient;
      const binds: Array<"hash" | "bundle"> = [];
      let loseNextHash = false;
      // An owner started from an older checkout outlives its host: that supervisor's strict
      // decoding refuses the unknown `binding` key with `invalid_request` before it acts.
      const previousWire = HttpClient.make((request) => {
        const body: { readonly binding?: unknown } =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : {};
        if (new URL(request.url).pathname !== "/bind") return fetch.execute(request);
        if (body.binding === undefined) {
          binds.push("bundle");
          return fetch.execute(request);
        }
        binds.push("hash");
        if (loseNextHash) {
          loseNextHash = false;
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "Connection lost"
              })
            })
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ ok: false, code: "invalid_request" }, { status: 400 })
          )
        );
      });
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const provider = yield* LocalTaskProvider.make(options).pipe(
        Effect.provideService(HttpClient.HttpClient, previousWire)
      );
      yield* provider.start({
        taskId: "previous-wire",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      });
      const source = `export default { async fetch() { return Response.json({ ok: true, handlers: {} }); } };`;
      const bind = provider.bind("previous-wire", {
        companyId: "company",
        bindingEpoch: 1,
        bundle: {
          companyId: "company",
          patchId: "patch",
          versionId: "version",
          bundle: source,
          sha256: createHash("sha256").update(source).digest("hex")
        }
      });
      const loaded = yield* bind;
      assert.isDefined(loaded.processGeneration);
      assert.deepStrictEqual(yield* bind, loaded);
      assert.deepStrictEqual(binds, ["hash", "bundle", "hash", "bundle"]);
      // The bind by hash may have arrived, so its bundle is never sent after it.
      loseNextHash = true;
      assert.include(yield* bind.pipe(Effect.flip), { reason: "transport" });
      assert.deepStrictEqual(binds.slice(4), ["hash"]);
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 20_000 }
);

it.live(
  "never sends a speculative bind without its flag to a supervisor that refuses it",
  () =>
    Effect.gen(function* () {
      const fetch = yield* HttpClient.HttpClient;
      const binds: Array<boolean | undefined> = [];
      // A supervisor from before speculative binds refuses the unknown key before it acts.
      const previousWire = HttpClient.make((request) => {
        if (new URL(request.url).pathname !== "/bind") return fetch.execute(request);
        const body: { readonly speculative?: boolean } =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : {};
        binds.push(body.speculative);
        return body.speculative === undefined
          ? fetch.execute(request)
          : Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: false, code: "invalid_request" }, { status: 400 })
              )
            );
      });
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const provider = yield* LocalTaskProvider.make(options).pipe(
        Effect.provideService(HttpClient.HttpClient, previousWire)
      );
      yield* provider.start({
        taskId: "previous-supervisor",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      });
      const source = `export default { async fetch() { return Response.json({ ok: true, handlers: {} }); } };`;
      const refused = yield* provider
        .bind("previous-supervisor", {
          companyId: "company",
          bindingEpoch: 1,
          speculative: true,
          bundle: {
            companyId: "company",
            patchId: "patch",
            versionId: "version",
            bundle: source,
            sha256: createHash("sha256").update(source).digest("hex")
          }
        })
        .pipe(Effect.flip);
      assert.strictEqual(refused.reason, "invalid_request");
      // By hash, then with its bundle, and both times speculative: never an ordinary bind.
      assert.deepStrictEqual(binds, [true, true]);
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 20_000 }
);

it.live(
  "keeps exact identity after interrupted start and lost stop acknowledgement on another client",
  () =>
    Effect.gen(function* () {
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const left = yield* LocalTaskProvider.make(options);
      const right = yield* LocalTaskProvider.make(options);
      const input = {
        taskId: "ambiguous-task",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      };
      const starting = yield* left.start(input).pipe(Effect.forkChild);
      const observed = yield* Effect.gen(function* () {
        while (true) {
          const [task] = yield* right.list;
          if (task !== undefined) return task;
          yield* Effect.sleep(10);
        }
      }).pipe(Effect.timeout("5 seconds"));
      yield* Fiber.interrupt(starting);
      const ready = yield* right.start(input);
      assert.strictEqual(ready.startedAt, observed.startedAt);
      assert.strictEqual(ready.taskId, observed.taskId);
      assert.deepStrictEqual(yield* left.list, [ready]);
      const stopping = yield* left
        .stop(input.taskId)
        .pipe(Effect.andThen(Effect.never), Effect.forkChild);
      const stopped = yield* right.stop(input.taskId);
      yield* Fiber.interrupt(stopping);
      assert.strictEqual(stopped.state, "stopped");
      assert.deepStrictEqual(yield* left.start(input), stopped);
      assert.deepStrictEqual(yield* right.stop(input.taskId), stopped);
      assert.deepStrictEqual(yield* left.list, [stopped]);
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 20_000 }
);

it.live(
  "applies company process limits without letting a delayed older bind restore them",
  () =>
    Effect.gen(function* () {
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const provider = yield* LocalTaskProvider.make(options);
      const task = yield* provider.start({
        taskId: "limit-task",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      });
      const source = `export default { async fetch(request) { const input = await request.json(); return Response.json(input.type === "describe" ? {ok:true,handlers:{}} : {ok:true,value:null}); } };`;
      yield* provider.bind(task.taskId, {
        companyId: "company",
        bindingEpoch: 1,
        bundle: {
          companyId: "company",
          patchId: "patch",
          versionId: "version",
          bundle: source,
          sha256: createHash("sha256").update(source).digest("hex")
        }
      });
      yield* provider.bind(task.taskId, {
        companyId: "company",
        bindingEpoch: 1,
        operatingLimits: { "execution.process.rss": 1 },
        configRevision: { deploymentRevision: "limits", overrideRevision: "9" }
      });
      yield* provider.bind(task.taskId, {
        companyId: "company",
        bindingEpoch: 1,
        operatingLimits: { "execution.process.rss": 536870912 },
        configRevision: { deploymentRevision: "limits", overrideRevision: "8" }
      });
      // A process keeps the limit it started with, so the next one shows which override won.
      yield* provider
        .bind(task.taskId, {
          companyId: "company",
          bindingEpoch: 1,
          bundle: {
            companyId: "company",
            patchId: "patch",
            versionId: "version-next",
            bundle: source,
            sha256: createHash("sha256").update(source).digest("hex")
          }
        })
        .pipe(Effect.ignore);
      const report = yield* Effect.gen(function* () {
        while (true) {
          const stats = yield* provider.stats(task.taskId, { bindingEpoch: 1 });
          const next = stats.reports.find((entry) => entry.binding.versionId === "version-next");
          if (next !== undefined) return next;
          yield* Effect.sleep("20 millis");
        }
      }).pipe(Effect.timeout("5 seconds"));
      assert.strictEqual(report.cause, "memory");
      const limit = report.event.limits?.find((entry) => entry.limitId === "execution.process.rss");
      assert.strictEqual(limit?.value, 1);
      assert.strictEqual(limit?.configRevision.overrideRevision, "9");
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 20_000 }
);

it.live(
  "expires an unfinished load at the deployment's load deadline, which no bind carries",
  () =>
    Effect.gen(function* () {
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const provider = yield* LocalTaskProvider.make(options).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              PATCHY_LIMITS_JSON: '{"execution.process.load":1000}'
            })
          )
        )
      );
      const task = yield* provider.start({
        taskId: "load-task",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      });
      // Its describe never finishes, though the process keeps answering health probes.
      const source = `export default { async fetch() { while (true) { const tick = Promise.withResolvers(); setTimeout(tick.resolve, 10); await tick.promise; } } };`;
      const started = Date.now();
      const error = yield* provider
        .bind(task.taskId, {
          companyId: "company",
          bindingEpoch: 1,
          bundle: {
            companyId: "company",
            patchId: "patch",
            versionId: "version",
            bundle: source,
            sha256: createHash("sha256").update(source).digest("hex")
          }
        })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "load_failed");
      // The registry's 60 seconds would outlast the provider's management timeout.
      assert.isBelow(Date.now() - started, 10_000);
      // The refusal answers the bind before the reap that records it finishes.
      const report = yield* Effect.gen(function* () {
        while (true) {
          const stats = yield* provider.stats(task.taskId, { bindingEpoch: 1 });
          if (stats.reports[0] !== undefined) return stats.reports[0];
          yield* Effect.sleep("20 millis");
        }
      }).pipe(Effect.timeout("5 seconds"));
      assert.strictEqual(report.cause, "load_failed");
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 20_000 }
);

it.live(
  "reaps a task that misses readiness instead of retaining a running fleet slot",
  () =>
    Effect.gen(function* () {
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const provider = yield* LocalTaskProvider.make(options).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ PATCHY_LIMITS_JSON: '{"execution.pool.wait":1}' })
          )
        )
      );
      const task = {
        taskId: "startup-timeout",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      };
      const error = yield* provider.start(task).pipe(Effect.flip);
      assert.instanceOf(error, TaskProvider.TaskProviderError);
      assert.strictEqual(error.operation, "start");
      assert.strictEqual(error.reason, "provider");
      assert.instanceOf(error.cause, Error);
      const [stopped] = yield* provider.list;
      assert.strictEqual(stopped?.state, "stopped");
      assert.isAtLeast(stopped!.stoppedAt!, stopped!.startedAt);
      assert.deepStrictEqual(yield* provider.stop(task.taskId), stopped);
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 10_000 }
);

const ownerRecord = (options: LocalTaskProvider.Options, taskId: string) =>
  Effect.promise(async () => {
    const directory = Store.taskDirectory(options.directory, taskId);
    const record = await Store.readRecord(directory);
    if (record?.child == null) throw new Error("The task has no observed supervisor.");
    return { directory, record, supervisor: record.child };
  });
// A procfs read can race a process's exit (#501); a retry observes the exit.
const procfs = <A>(read: () => Promise<A>) =>
  Effect.tryPromise(read).pipe(Effect.retry({ times: 5 }));
const groupOf = (group: Store.Process) => procfs(() => Store.groupMembers(group));
const isAlive = (process: Store.Process) => procfs(() => Store.alive(process));
/**
 * SIGKILLs recorded processes and the supervisor's group without the provider's help. A pid
 * is signalled only while its recorded start time still matches, so a reused pid is spared.
 */
const killRecorded = Effect.fn("killRecorded")(function* (
  supervisor: Store.Process,
  others: ReadonlyArray<Store.Process> = []
) {
  const members = yield* groupOf(supervisor).pipe(Effect.orElseSucceed(() => []));
  for (const recorded of [...others, supervisor, ...members])
    if (yield* isAlive(recorded).pipe(Effect.orElseSucceed(() => false)))
      yield* Effect.try(() => process.kill(recorded.pid, "SIGKILL")).pipe(Effect.ignore);
});
/** Cleans up a case's processes even when the recovery under test does not. */
const killOnExit = (supervisor: Store.Process, others: ReadonlyArray<Store.Process>) =>
  Effect.addFinalizer(() => killRecorded(supervisor, others));
/** SIGKILLs a detached owner the way a crash would, leaving its record claiming it runs. */
const killOwner = Effect.fn("killOwner")(function* (owner: Store.Process) {
  process.kill(owner.pid, "SIGKILL");
  while (yield* isAlive(owner)) yield* Effect.sleep("20 millis");
}, Effect.timeout("5 seconds"));
/** Any provider operation relaunches a dead owner; the new owner recovers under the lock. */
const reclaimedThrough = Effect.fn("reclaimedThrough")(function* (
  provider: TaskProvider.TaskProvider["Service"],
  taskId: string
) {
  while (true) {
    const task = (yield* provider.list).find((task) => task.taskId === taskId);
    if (task?.state === "stopped") return task;
    yield* Effect.sleep("20 millis");
  }
}, Effect.timeout("15 seconds"));

it.live(
  "reclaims a dead owner's slot without signalling an unrelated process that reuses its supervisor pid",
  () =>
    Effect.gen(function* () {
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const provider = yield* LocalTaskProvider.make(options);
      const task = yield* provider.start({
        taskId: "reused-pid",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      });
      const { directory, record, supervisor } = yield* ownerRecord(options, task.taskId);
      yield* killOnExit(supervisor, [record.owner]);
      yield* killOwner(record.owner);
      // The supervisor may already have exited when its owner's IPC channel closed.
      yield* killRecorded(supervisor);
      while ((yield* groupOf(supervisor)).length > 0) yield* Effect.sleep("20 millis");
      const bystander = yield* Effect.acquireRelease(
        Effect.sync(() => spawn("sleep", ["60"], { detached: true, stdio: "ignore" })),
        (child) => Effect.sync(() => child.kill("SIGKILL"))
      );
      const unrelated = (yield* Effect.promise(() => Store.processIdentity(bystander.pid!)))!;
      // The record names a live pid whose start time differs: not authority to kill its group.
      yield* Effect.promise(() =>
        Store.writeRecord(directory, {
          ...record,
          child: { pid: unrelated.pid, identity: `${unrelated.identity}-earlier` }
        })
      );
      const recovered = yield* LocalTaskProvider.make(options);
      yield* reclaimedThrough(recovered, task.taskId);
      assert.isTrue(yield* isAlive(unrelated));
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 30_000 }
);

it.live(
  "recovers a dead owner through another provider by killing its surviving supervisor group",
  () =>
    Effect.gen(function* () {
      const options = yield* LocalTaskProvider.resource({ callbackUrls: [] });
      const provider = yield* LocalTaskProvider.make(options);
      const task = yield* provider.start({
        taskId: "orphaned-group",
        deploymentRevision: "deployment",
        size: TaskProvider.full
      });
      const source = `export default { async fetch(request) { const input = await request.json(); return Response.json(input.type === "describe" ? {ok:true,handlers:{}} : {ok:true,value:null}); } };`;
      yield* provider.bind(task.taskId, {
        companyId: "company",
        bindingEpoch: 1,
        bundle: {
          companyId: "company",
          patchId: "patch",
          versionId: "version",
          bundle: source,
          sha256: createHash("sha256").update(source).digest("hex")
        }
      });
      const [resident] = (yield* provider.stats(task.taskId, { bindingEpoch: 1 })).processes;
      const workerd = (yield* procfs(() => Store.processIdentity(resident!.pid)))!;
      const { record, supervisor } = yield* ownerRecord(options, task.taskId);
      // A frozen supervisor must not outlive a regressed recovery.
      yield* killOnExit(supervisor, [record.owner, workerd]);
      // A stopped supervisor cannot exit by itself when its owner's IPC channel closes.
      process.kill(supervisor.pid, "SIGSTOP");
      yield* killOwner(record.owner);
      assert.includeMembers(
        (yield* groupOf(supervisor)).map((member) => member.pid),
        [supervisor.pid, workerd.pid]
      );
      const recovered = yield* LocalTaskProvider.make(options);
      yield* reclaimedThrough(recovered, task.taskId);
      assert.deepStrictEqual(yield* groupOf(supervisor), []);
      assert.isFalse(yield* isAlive(supervisor));
      assert.isFalse(yield* isAlive(workerd));
    }).pipe(
      Effect.scoped,
      Effect.provide([FetchHttpClient.layer, NodeCryptography.layer, Deployment.layerDevelopment])
    ),
  { timeout: 30_000 }
);
