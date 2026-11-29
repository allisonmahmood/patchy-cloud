import { assert, it } from "@effect/vitest";
import { RuntimeFailure, canonicalArgs, runtimeOperations, type GuestProtocol } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { ContractLimits } from "@patchy/limits";
import * as Testing from "@patchy/sql/testing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Binding from "./Binding.js";
import * as CallbackGateway from "./CallbackGateway.js";
import * as FileStaging from "./FileStaging.js";
import * as InvocationCapabilities from "./InvocationCapabilities.js";
import * as Runtime from "./Runtime.js";
import * as RuntimeLog from "./RuntimeLog.js";
import * as WriteDispatch from "./WriteDispatch.js";
import * as Fixtures from "./test/callbacks.js";
import { NodeCryptography } from "@patchy/core";

it.layer(
  RuntimeLog.layer.pipe(Layer.provide(Testing.layer()), Layer.provideMerge(NodeCryptography.layer))
)("CallbackGateway", (it) => {
  it.effect(
    "kind checks refuse query writes, mutation file/shared access, and unknown nested calls",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        let writes = 0;
        const gateway = yield* CallbackGateway.make({
          "tables.insert": { kind: "mutation", run: () => Effect.sync(() => ++writes) },
          "shared.list": { kind: "read", run: () => Effect.succeed([]) },
          "files.list": { kind: "read", run: () => Effect.succeed([]) },
          "files.redeem": {
            kind: "read",
            transport: "bytes-get",
            run: () => Effect.die(new Error("Guests must not reach handle redemption."))
          },
          "files.stage": {
            kind: "read",
            transport: "bytes-put",
            run: () => Effect.die("Guests must not stage uploads.")
          },
          "files.discard": {
            kind: "read",
            run: () => Effect.die("Guests must not discard uploads.")
          },
          "files.inspectUpload": {
            kind: "read",
            run: () => Effect.die("Only actions may inspect uploads.")
          },
          "files.put": {
            kind: "mutation",
            transport: "bytes-put",
            run: () => Effect.die("Only actions may adopt uploads.")
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        for (const [kind, op] of [
          ["query", "tables.insert"],
          ["mutation", "files.list"],
          ["mutation", "shared.list"],
          ["query", "shared.files.get"],
          ["mutation", "shared.files.list"],
          ["mutation", "shared.files.stat"],
          ["mutation", "shared.files.get"],
          // Browser-only file operations: no kind may call them, not even an action.
          ["action", "files.redeem"],
          ["action", "files.stage"],
          ["action", "files.discard"],
          ["query", "files.inspectUpload"],
          ["mutation", "files.inspectUpload"],
          ["query", "files.put"],
          ["mutation", "files.put"],
          ["action", "server.call"],
          ["action", "not.an.operation"]
        ] as const) {
          const capability = yield* Fixtures.issue(capabilities, { kind });
          assert.include(
            yield* gateway.callback(capability.token, capability.attempt, { op, args: {} }),
            { ok: false, code: "access_denied" }
          );
        }
        assert.strictEqual(writes, 0);
        const action = yield* Fixtures.issue(capabilities, { kind: "action" });
        assert.deepStrictEqual(
          yield* gateway.callback(action.token, action.attempt, { op: "tables.insert", args: {} }),
          { ok: true, value: 1 }
        );
      }).pipe(Effect.scoped)
  );

  it.effect("keeps exact replies for unknown, unavailable and disallowed operations", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const gateway = yield* CallbackGateway.make({
        "example.read": {
          kind: "integration",
          access: "read",
          argsLimitId: "runtime.postgres.bytes",
          run: () => Effect.die("Disallowed integration must not execute.")
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const denied = {
        ok: false,
        source: "patchy",
        code: "access_denied",
        error: "The handler kind cannot use this callback operation."
      } as const;
      for (const [kind, op] of [
        ["action", "not.an.operation"],
        ["mutation", "example.read"],
        ["query", "example.read"]
      ] as const) {
        const { token, attempt } = yield* Fixtures.issue(capabilities, { kind });
        assert.deepStrictEqual(yield* gateway.callback(token, attempt, { op, args: {} }), denied);
      }
      const { token, attempt } = yield* Fixtures.issue(capabilities, { kind: "action" });
      assert.deepStrictEqual(
        yield* gateway.callback(token, attempt, { op: "models.generate", args: {} }),
        {
          ok: false,
          source: "patchy",
          code: "invalid_request",
          error: "Unknown callback operation.",
          details: { sent: false }
        }
      );
    }).pipe(Effect.scoped)
  );

  it.effect("a read-only action can read and is refused writes", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const ran: Array<string> = [];
      const record =
        (op: string): Runtime.JsonHandler["run"] =>
        () =>
          Effect.sync(() => {
            ran.push(op);
            return null;
          });
      const reads = [
        "tables.get",
        "tables.getMany",
        "tables.list",
        "members.list",
        "shared.list",
        "files.list",
        "files.stat",
        "example.read"
      ];
      const writes = [
        "tables.insert",
        "tables.insertMany",
        "tables.update",
        "tables.delete",
        "files.delete"
      ];
      const gateway = yield* CallbackGateway.make({
        ...Object.fromEntries(
          reads
            .filter((op) => op !== "example.read")
            .map((op) => [op, { kind: "read", run: record(op) }])
        ),
        ...Object.fromEntries(writes.map((op) => [op, { kind: "mutation", run: record(op) }])),
        "example.read": {
          kind: "integration",
          access: "read",
          argsLimitId: "runtime.postgres.bytes",
          run: record("example.read")
        },
        "example.write": {
          kind: "integration",
          access: "write",
          argsLimitId: "runtime.postgres.bytes",
          run: record("example.write")
        },
        "files.get": {
          kind: "read",
          transport: "bytes-get",
          run: () =>
            Effect.sync(() => {
              ran.push("files.get");
              return { bytes: new Uint8Array([1]), contentType: "text/plain" };
            })
        },
        "files.put": {
          kind: "mutation",
          transport: "bytes-put",
          run: () => Effect.die("A read-only action must not reach a file put.")
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const readOnly = yield* Fixtures.issue(capabilities, { kind: "action", readOnly: true });
      assert.isTrue(readOnly.readOnly);
      for (const op of [...writes, "files.put", "example.write"])
        assert.deepInclude(
          yield* gateway.callback(readOnly.token, readOnly.attempt, {
            op,
            args: { store: "docs", name: "a.txt", contentType: "text/plain" },
            ...(op === "files.put"
              ? { body: { bytes: new Uint8Array([1]), contentType: "text/plain" } }
              : {})
          }),
          {
            ok: false,
            code: "access_denied",
            error:
              "This action only reads, so it can't change anything. The patch's builder can make it a write action."
          }
        );
      assert.deepStrictEqual(ran, []);
      for (const op of [...reads, "example.read", "files.get"])
        assert.isTrue(
          (yield* gateway.callback(readOnly.token, readOnly.attempt, { op, args: {} })).ok,
          op
        );
      assert.deepStrictEqual(ran, [...reads, "example.read", "files.get"]);
      // The same writes stay open to an ordinary action.
      const action = yield* Fixtures.issue(capabilities, { kind: "action" });
      assert.isFalse(action.readOnly);
      assert.deepStrictEqual(
        yield* gateway.callback(action.token, action.attempt, { op: "tables.insert", args: {} }),
        { ok: true, value: null }
      );
    }).pipe(Effect.scoped)
  );

  it.effect(
    "action inspection stays unlogged and JSON adoption uses the files.put mutation log",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const log = yield* RuntimeLog.RuntimeLog;
        let inspectionCorrelation = "";
        const upload = { token: "opaque-stage-token", size: 10, contentType: "image/png" };
        let adopted = false;
        let correlationId = "";
        const gateway = yield* CallbackGateway.make({
          "files.inspectUpload": Runtime.handler(
            {
              kind: "read",
              input: runtimeOperations["files.inspectUpload"].request.fields.args,
              output: runtimeOperations["files.inspectUpload"].response
            },
            () =>
              Effect.gen(function* () {
                inspectionCorrelation = (yield* Binding.Binding).correlationId;
                return upload;
              })
          ),
          "files.put": {
            kind: "mutation",
            transport: "bytes-put",
            resource: () => "docs/photo.png",
            run: (args, bytes) =>
              Effect.gen(function* () {
                assert.isUndefined(bytes);
                assert.deepStrictEqual(args, { store: "docs", name: "photo.png", upload });
                const binding = yield* Binding.Binding;
                correlationId = binding.correlationId;
                assert.strictEqual(binding.identity?.user.id, Fixtures.identity.user.id);
                assert.strictEqual(binding.versionId, Fixtures.binding.versionId);
                const pending = yield* log
                  .find({ companyId: binding.companyId, correlationId })
                  .pipe(Effect.orDie);
                assert.include(pending, {
                  op: "files.put",
                  resource: "docs/photo.png",
                  outcome: "pending",
                  effectivePrincipal: "patch"
                });
                adopted = true;
                return null;
              })
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
        assert.deepStrictEqual(
          yield* gateway.callback(capability.token, capability.attempt, {
            op: "files.inspectUpload",
            args: { upload: { ...upload, size: 0, contentType: "text/plain" } }
          }),
          { ok: true, value: upload }
        );
        assert.isNull(
          yield* log.find({
            companyId: Fixtures.identity.company.id,
            correlationId: inspectionCorrelation
          })
        );
        const refusedPuts: ReadonlyArray<GuestProtocol.Callback["args"]> = [
          { store: "docs", name: "photo.png", contentType: "image/png" },
          { store: "docs", name: "photo.png", upload, contentType: "text/plain" },
          { store: "docs", name: "photo.png", upload: upload.token }
        ];
        for (const args of refusedPuts) {
          assert.include(
            yield* gateway.callback(capability.token, capability.attempt, {
              op: "files.put",
              args
            }),
            { ok: false, code: "invalid_request" }
          );
          assert.isFalse(adopted);
        }
        assert.deepStrictEqual(
          yield* gateway.callback(capability.token, capability.attempt, {
            op: "files.put",
            args: { store: "docs", name: "photo.png", upload }
          }),
          { ok: true, value: null }
        );
        assert.isTrue(adopted);
        assert.include(
          yield* log.find({ companyId: Fixtures.identity.company.id, correlationId }),
          {
            op: "files.put",
            outcome: "success",
            invocationId: capability.attempt.invocationId
          }
        );
      }).pipe(Effect.scoped)
  );

  it.effect("fencing an in-flight adoption preserves an unknown side-effect outcome", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      const started = yield* Deferred.make<string>();
      const gateway = yield* CallbackGateway.make({
        "files.put": {
          kind: "mutation",
          transport: "bytes-put",
          run: () =>
            Effect.gen(function* () {
              const binding = yield* Binding.Binding;
              yield* Deferred.succeed(started, binding.correlationId);
              return yield* Effect.never;
            })
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
      const callback = yield* gateway
        .callback(capability.token, capability.attempt, {
          op: "files.put",
          args: {
            store: "docs",
            name: "photo.png",
            upload: { token: "opaque-stage-token", size: 10, contentType: "image/png" }
          }
        })
        .pipe(Effect.forkChild);
      const correlationId = yield* Deferred.await(started);
      assert.isFalse(yield* capabilities.settle(capability.token, "deadline"));
      assert.include(yield* Fiber.join(callback), { ok: false, code: "access_denied" });
      assert.include(yield* log.find({ companyId: Fixtures.identity.company.id, correlationId }), {
        op: "files.put",
        outcome: "unknown",
        outcomeCode: "unknown_outcome"
      });
    }).pipe(Effect.scoped)
  );

  it.effect(
    "own callbacks inherit admission while company callbacks require the same live viewer and fresh authority",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        let live = Fixtures.identity;
        let sessionValid = true;
        let authorizations = 0;
        const reauthorize = Effect.suspend(() => {
          authorizations++;
          return sessionValid ? Effect.succeed(live) : Effect.fail(new Runtime.SessionExpired({}));
        });
        const handler: Runtime.JsonHandler = {
          kind: "read",
          run: () =>
            Effect.gen(function* () {
              const binding = yield* Binding.Binding;
              return binding.effectivePrincipal === "patch"
                ? "own"
                : binding.identity!.admin
                  ? "admin"
                  : "member";
            })
        };
        const gateway = yield* CallbackGateway.make({
          "tables.get": handler,
          "shared.get": handler
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const capability = yield* Fixtures.issue(capabilities, { reauthorize });
        sessionValid = false;
        assert.deepStrictEqual(
          yield* gateway.callback(capability.token, capability.attempt, {
            op: "tables.get",
            args: {}
          }),
          { ok: true, value: "own" }
        );
        assert.strictEqual(authorizations, 0);
        assert.include(
          yield* gateway.callback(capability.token, capability.attempt, {
            op: "shared.get",
            args: {}
          }),
          { ok: false, code: "session_expired" }
        );
        sessionValid = true;
        live = { ...Fixtures.identity, admin: true };
        assert.deepStrictEqual(
          yield* gateway.callback(capability.token, capability.attempt, {
            op: "shared.get",
            args: {}
          }),
          { ok: true, value: "admin" }
        );
        for (const identity of [
          { ...live, user: { ...live.user, id: "usr_other" } },
          { ...live, company: { ...live.company, id: "cmp_other" } }
        ]) {
          live = identity;
          assert.include(
            yield* gateway.callback(capability.token, capability.attempt, {
              op: "shared.get",
              args: {}
            }),
            { ok: false, code: "access_denied" }
          );
        }
      }).pipe(Effect.scoped)
  );

  it.effect("traces refused shared-store reads and reauthorizes metadata and action bytes", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      let live = false;
      const dependencies = new Set<string>();
      const body = {
        bytes: new Uint8Array([0, 128, 255]),
        contentType: "application/octet-stream"
      };
      const gateway = yield* CallbackGateway.make({
        "shared.files.list": {
          kind: "read",
          run: () => Effect.succeed({ files: [], cursor: null })
        },
        "shared.files.stat": { kind: "read", run: () => Effect.succeed(null) },
        "shared.files.get": {
          kind: "read",
          transport: "bytes-get",
          run: () => Effect.succeed(body)
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      for (const kind of ["query", "action"] as const) {
        const capability = yield* Fixtures.issue(capabilities, {
          kind,
          binding: {
            ...Fixtures.binding,
            manifest: {
              ...Fixtures.binding.manifest,
              uses: {
                documents: {
                  kind: "sharedStore",
                  patchId: "sourceshared",
                  store: "docs",
                  id: "sourceshared/docs",
                  revision: 1
                }
              }
            }
          },
          onDependency: (key) => dependencies.add(key),
          reauthorize: Effect.suspend(() =>
            live ? Effect.succeed(Fixtures.identity) : Effect.fail(new Runtime.AccessDenied({}))
          )
        });
        const ops =
          kind === "query"
            ? ["shared.files.list", "shared.files.stat"]
            : ["shared.files.list", "shared.files.stat", "shared.files.get"];
        for (const op of ops) {
          live = false;
          assert.include(
            yield* gateway.callback(capability.token, capability.attempt, {
              op,
              args: { alias: "documents", name: "one.bin" }
            }),
            { ok: false, code: "access_denied" }
          );
          assert.deepStrictEqual([...dependencies].sort(), [
            `members:${Fixtures.identity.company.id}`,
            "patch:sourceshared",
            "store:sourceshared:docs"
          ]);
          live = true;
          assert.deepStrictEqual(
            yield* gateway.callback(capability.token, capability.attempt, {
              op,
              args: { alias: "documents", name: "one.bin" }
            }),
            op === "shared.files.get"
              ? { ok: true, body }
              : { ok: true, value: op === "shared.files.list" ? { files: [], cursor: null } : null }
          );
        }
      }
    }).pipe(Effect.scoped)
  );

  it.effect(
    "traces refused member reads only for queries and rechecks every callback's viewer",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        let live = false;
        let reads = 0;
        const gateway = yield* CallbackGateway.make({
          "members.list": {
            kind: "read",
            run: () =>
              Effect.sync(() => {
                reads++;
                return { rows: [], cursor: null };
              })
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        for (const kind of ["query", "mutation", "action"] as const) {
          const dependencies: string[] = [];
          const capability = yield* Fixtures.issue(capabilities, {
            kind,
            binding: {
              ...Fixtures.binding,
              manifest: { ...Fixtures.binding.manifest, uses: { members: { kind: "members" } } }
            },
            onDependency: (key) => dependencies.push(key),
            reauthorize: Effect.suspend(() =>
              live ? Effect.succeed(Fixtures.identity) : Effect.fail(new Runtime.AccessDenied({}))
            )
          });
          live = false;
          assert.include(
            yield* gateway.callback(capability.token, capability.attempt, {
              op: "members.list",
              args: {}
            }),
            { ok: false, code: "access_denied" }
          );
          assert.deepStrictEqual(
            dependencies,
            kind === "query" ? [`members:${Fixtures.binding.companyId}`] : []
          );
          live = true;
          assert.deepStrictEqual(
            yield* gateway.callback(capability.token, capability.attempt, {
              op: "members.list",
              args: {}
            }),
            { ok: true, value: { rows: [], cursor: null } }
          );
          yield* capabilities.settle(capability.token, "returned");
        }
        assert.strictEqual(reads, 3);
      }).pipe(Effect.scoped)
  );

  it.effect(
    "eight callbacks execute concurrently and queued callbacks complete instead of being refused",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const starts = yield* Queue.unbounded<number>();
        const release = yield* Deferred.make<void>();
        let active = 0;
        let peak = 0;
        const gateway = yield* CallbackGateway.make({
          "tables.get": {
            kind: "read",
            run: (args) =>
              Effect.gen(function* () {
                active++;
                peak = Math.max(peak, active);
                const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Number }))(args);
                yield* Queue.offer(starts, id);
                yield* Deferred.await(release);
                return id;
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    active--;
                  })
                )
              )
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const capability = yield* Fixtures.issue(capabilities);
        const pending = yield* Effect.all(
          Array.from({ length: 12 }, (_, id) =>
            gateway.callback(capability.token, capability.attempt, {
              op: "tables.get",
              args: { id }
            })
          ),
          { concurrency: "unbounded" }
        ).pipe(Effect.forkChild);
        for (let index = 0; index < 8; index++) yield* Queue.take(starts);
        assert.strictEqual(active, 8);
        yield* Deferred.succeed(release, undefined);
        const replies = yield* Fiber.join(pending);
        assert.deepStrictEqual(
          replies,
          Array.from({ length: 12 }, (_, value) => ({ ok: true, value }))
        );
        assert.strictEqual(peak, 8);
      }).pipe(Effect.scoped)
  );

  it.effect(
    "ending an attempt refuses queued work and interrupts active work before settlement",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const starts = yield* Queue.unbounded<void>();
        let started = 0;
        let active = 0;
        const gateway = yield* CallbackGateway.make({
          "tables.get": {
            kind: "read",
            run: () =>
              Effect.gen(function* () {
                started++;
                active++;
                yield* Queue.offer(starts, undefined);
                return yield* Effect.never;
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    active--;
                  })
                )
              )
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const capability = yield* Fixtures.issue(capabilities);
        const pending = yield* Effect.all(
          Array.from({ length: 9 }, () =>
            gateway.callback(capability.token, capability.attempt, { op: "tables.get", args: {} })
          ),
          { concurrency: "unbounded" }
        ).pipe(Effect.forkChild);
        for (let index = 0; index < 8; index++) yield* Queue.take(starts);
        assert.isTrue(yield* capabilities.settle(capability.token, "returned"));
        const replies = yield* Fiber.join(pending);
        for (const reply of replies) {
          assert.include(reply, { ok: false, code: "access_denied" });
          assert.include(Schema.decodeUnknownSync(RuntimeFailure)(reply).error, "returned");
        }
        assert.strictEqual(started, 8);
        assert.strictEqual(active, 0);
        assert.include(
          yield* gateway.callback(capability.token, capability.attempt, {
            op: "tables.get",
            args: {}
          }),
          { ok: false, code: "access_denied" }
        );
      }).pipe(Effect.scoped)
  );

  it.effect(
    "callback count, callback bytes, file bytes, and UTF-8 log bytes are host-enforced",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const gateway = yield* CallbackGateway.make({
          "tables.get": { kind: "read", run: () => Effect.succeed("x".repeat(100)) },
          "files.get": {
            kind: "read",
            transport: "bytes-get",
            run: () => Effect.succeed({ bytes: new Uint8Array(11), contentType: "text/plain" })
          },
          "files.put": { kind: "mutation", transport: "bytes-put", run: () => Effect.succeed(null) }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const count = yield* Fixtures.issue(capabilities);
        for (let index = 0; index < 2; index++)
          assert.deepStrictEqual(
            yield* gateway.callback(count.token, count.attempt, {
              op: "log",
              args: { message: "a" }
            }),
            { ok: true, value: null }
          );
        assert.include(
          yield* gateway.callback(count.token, count.attempt, {
            op: "log",
            args: { message: "a" }
          }),
          { ok: false, limitId: "tier2.callbacks.count", value: 2 }
        );
        const first = yield* Fixtures.issue(capabilities);
        assert.deepStrictEqual(
          yield* gateway.callback(first.token, first.attempt, { op: "tables.get", args: {} }),
          { ok: true, value: "x".repeat(100) }
        );
        assert.include(
          yield* gateway.callback(first.token, first.attempt, { op: "tables.get", args: {} }),
          { ok: false, limitId: "tier2.callbacks.bytes", value: 250 }
        );
        const file = yield* Fixtures.issue(capabilities, { kind: "action" });
        assert.include(
          yield* gateway.callback(file.token, file.attempt, { op: "files.get", args: {} }),
          { ok: false, limitId: "tier2.callbacks.fileBytes", value: 10 }
        );
        assert.include(
          yield* gateway.callback(file.token, file.attempt, {
            op: "files.put",
            args: {},
            body: { bytes: new Uint8Array(11), contentType: "text/plain" }
          }),
          { ok: false, limitId: "tier2.callbacks.fileBytes" }
        );
        const logs = yield* Fixtures.issue(capabilities);
        assert.include(
          yield* gateway.callback(logs.token, logs.attempt, {
            op: "log",
            args: { message: "é".repeat(20) }
          }),
          { ok: false, limitId: "tier2.log.bytes", value: 32 }
        );
        assert.deepStrictEqual(logs.logs, []);
      }).pipe(
        Effect.scoped,
        Effect.provideService(ContractLimits.overrides, {
          "tier2.callbacks.count": 2,
          "tier2.callbacks.bytes": 250,
          "tier2.callbacks.fileBytes": 10,
          "tier2.log.bytes": 32
        })
      )
  );

  it.effect(
    "a fenced integration read records failure; fenced staging stays tracked and records unknown",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const log = yield* RuntimeLog.RuntimeLog;
        const uploads: Array<string> = [];
        // Host staging as Files does it, reduced to the uploads it created.
        const staging = FileStaging.FileStaging.of({
          admits: () => Effect.void,
          stage: (binding, bytes, contentType) =>
            Effect.sync(() => {
              uploads.push(binding.correlationId);
              return {
                upload: { token: `upload-${uploads.length}`, size: bytes.byteLength, contentType },
                sha256: "0".repeat(64)
              };
            })
        });
        for (const [op, argsLimitId, tracksEffect] of [
          ["postgres.query", "runtime.postgres.bytes", false],
          ["imap.stageAttachment", "runtime.imap.bytes", true]
        ] as const) {
          const started = yield* Deferred.make<string>();
          const journaled = yield* Deferred.make<void>();
          const gateway = yield* CallbackGateway.make({
            [op]: {
              kind: "integration",
              access: "read",
              argsLimitId,
              ...(tracksEffect ? { tracksEffect: true } : {}),
              run: () =>
                Effect.gen(function* () {
                  const binding = yield* Binding.Binding;
                  // Staging's effect has really started: its upload exists before the fence.
                  if (tracksEffect) yield* staging.stage(binding, new Uint8Array(3), "text/plain");
                  yield* Deferred.succeed(started, binding.correlationId);
                  return yield* Effect.never;
                })
            }
          }).pipe(
            Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
            Effect.provideService(RuntimeLog.RuntimeLog, {
              ...log,
              finish: (input) =>
                log.finish(input).pipe(Effect.ensuring(Deferred.succeed(journaled, undefined)))
            })
          );
          const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
          const callback = yield* gateway
            .callback(capability.token, capability.attempt, {
              op,
              args: {}
            })
            .pipe(Effect.forkChild);
          const correlationId = yield* Deferred.await(started);
          assert.deepStrictEqual(uploads, tracksEffect ? [correlationId] : []);
          assert.strictEqual(
            yield* capabilities.settle(capability.token, "deadline"),
            !tracksEffect
          );
          assert.include(yield* Fiber.join(callback), { ok: false, code: "access_denied" });
          // Settling awaits only the tracked staging call, so wait for the read's journal.
          yield* Deferred.await(journaled);
          // Staging cut off after it started may have created its upload.
          assert.include(
            yield* log.find({ companyId: Fixtures.identity.company.id, correlationId }),
            tracksEffect
              ? { outcome: "unknown", outcomeCode: "unknown_outcome" }
              : { outcome: "failure", outcomeCode: "source_unavailable" },
            op
          );
        }
      }).pipe(Effect.scoped)
  );

  it.effect("write dispatch facts determine applied and the settled journal outcome", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      for (const scenario of ["before", "lost", "decided", "recovery"] as const) {
        let correlationId = "";
        const failure = new Runtime.SourceUnavailable({ cause: "test failure" });
        const gateway = yield* CallbackGateway.make({
          "example.write": {
            kind: "integration",
            access: "write",
            argsLimitId: "runtime.pidgeon.bytes",
            run: () =>
              Effect.gen(function* () {
                correlationId = (yield* Binding.Binding).correlationId;
                if (scenario === "before") return yield* failure;
                if (scenario === "recovery") yield* WriteDispatch.uncertain;
                return yield* WriteDispatch.once(Effect.fail(failure), {
                  decided: () => scenario === "decided" || scenario === "recovery"
                });
              })
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
        const reply = yield* gateway.callback(capability.token, capability.attempt, {
          op: "example.write",
          args: {}
        });
        const applied = scenario === "before" || scenario === "decided" ? false : "unknown";
        assert.deepInclude(reply, { ok: false, code: "source_unavailable", details: { applied } });
        assert.deepInclude(
          yield* log.find({ companyId: Fixtures.identity.company.id, correlationId }),
          {
            outcome: applied === false ? "failure" : "unknown"
          }
        );
        assert.strictEqual(capability.refusals.length, 1);
        assert.strictEqual(capability.refusals[0]?.failure, reply);
        assert.strictEqual(capability.refusals[0]?.operation, "example.write");
      }
    }).pipe(Effect.scoped)
  );

  it.effect("a confirmed write whose output codec rejects its value is unknown, sent once", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      let sends = 0;
      let correlationId = "";
      const gateway = yield* CallbackGateway.make({
        "example.write": Runtime.handler(
          {
            kind: "integration",
            access: "write",
            argsLimitId: "runtime.pidgeon.bytes",
            input: Schema.Unknown,
            output: Schema.Number.check(Schema.isGreaterThan(0))
          },
          () =>
            Effect.gen(function* () {
              correlationId = (yield* Binding.Binding).correlationId;
              // The provider said yes; the answer it gave can't be put on the wire.
              return yield* WriteDispatch.once(
                Effect.sync(() => {
                  sends++;
                  return -1;
                }),
                { decided: () => true }
              );
            })
        )
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
      const reply = yield* gateway.callback(capability.token, capability.attempt, {
        op: "example.write",
        args: {}
      });
      assert.deepInclude(reply, {
        ok: false,
        code: "source_unavailable",
        details: { applied: "unknown" }
      });
      assert.deepInclude(
        yield* log.find({ companyId: Fixtures.identity.company.id, correlationId }),
        { outcome: "unknown" }
      );
      assert.strictEqual(sends, 1);
    }).pipe(Effect.scoped)
  );

  it.effect("a write fenced before it sent anything is told its action ended", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      const waiting = yield* Deferred.make<string>();
      const gateway = yield* CallbackGateway.make({
        "example.write": {
          kind: "integration",
          access: "write",
          argsLimitId: "runtime.pidgeon.bytes",
          // Waits for a place, as a write does before its request goes out.
          run: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(waiting, (yield* Binding.Binding).correlationId);
              return yield* Effect.never;
            })
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
      const callback = yield* gateway
        .callback(capability.token, capability.attempt, { op: "example.write", args: {} })
        .pipe(Effect.forkChild);
      const correlationId = yield* Deferred.await(waiting);
      yield* capabilities.settle(capability.token, "deadline");
      assert.deepInclude(yield* Fiber.join(callback), {
        ok: false,
        code: "access_denied",
        error: "Invocation capability refused: deadline.",
        details: { applied: false }
      });
      assert.deepInclude(
        yield* log.find({ companyId: Fixtures.identity.company.id, correlationId }),
        { outcome: "failure", outcomeCode: "access_denied" }
      );
    }).pipe(Effect.scoped)
  );

  it.effect("a call's own fiber records its event after its caller stops waiting", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const emitted = yield* Deferred.make<void>();
      const events: WideEvents.EventSeed[] = [];
      const gateway = yield* CallbackGateway.make({
        "example.read": {
          kind: "integration",
          access: "read",
          argsLimitId: "runtime.postgres.bytes",
          run: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as("answered")
            )
        }
      }).pipe(
        Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
        Effect.provideService(WideEvents.WideEvents, {
          withEvent: (seed, work) =>
            Effect.sync(() => {
              events.push(seed);
            }).pipe(Effect.andThen(Deferred.succeed(emitted, undefined)), Effect.andThen(work)),
          emit: () => Effect.void
        })
      );
      const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
      const waiter = yield* gateway
        .callback(capability.token, capability.attempt, { op: "example.read", args: {} })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      // The listener goes away; the call it handed off carries on and is answered.
      yield* Fiber.interrupt(waiter);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(emitted);
      assert.deepStrictEqual(
        events.filter((event) => event.type === "integration").map((event) => event.outcome),
        ["success"]
      );
    }).pipe(Effect.scoped)
  );

  it.effect("a read whose reply is past the action's bytes emits the refusal it answers", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const events: WideEvents.EventSeed[] = [];
      const gateway = yield* CallbackGateway.make({
        "example.read": {
          kind: "integration",
          access: "read",
          argsLimitId: "runtime.postgres.bytes",
          run: () => Effect.succeed("x".repeat(300))
        }
      }).pipe(
        Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
        Effect.provideService(WideEvents.WideEvents, {
          withEvent: (seed, work) =>
            Effect.sync(() => {
              events.push(seed);
            }).pipe(Effect.andThen(work)),
          emit: () => Effect.void
        })
      );
      const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
      const reply = yield* gateway.callback(capability.token, capability.attempt, {
        op: "example.read",
        args: {}
      });
      assert.include(reply, { ok: false, limitId: "tier2.callbacks.bytes" });
      const recorded = events.filter((event) => event.type === "integration");
      assert.lengthOf(recorded, 1);
      assert.deepInclude(recorded[0], {
        outcome: "failure",
        code: Schema.decodeUnknownSync(RuntimeFailure)(reply).code
      });
    }).pipe(
      Effect.scoped,
      Effect.provideService(ContractLimits.overrides, { "tier2.callbacks.bytes": 250 })
    )
  );

  it.effect("an early write refusal emits once when its journal is interrupted", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      const started = yield* Deferred.make<void>();
      const events: WideEvents.EventSeed[] = [];
      const gateway = yield* CallbackGateway.make({
        "example.write": {
          kind: "integration",
          access: "write",
          argsLimitId: "runtime.pidgeon.bytes",
          connectionId: () => "conn_early",
          run: () => Effect.die("A read-only action must not run a write.")
        }
      }).pipe(
        Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
        Effect.provideService(RuntimeLog.RuntimeLog, {
          ...log,
          begin: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
        }),
        Effect.provideService(WideEvents.WideEvents, {
          withEvent: (seed, work) =>
            Effect.sync(() => {
              events.push(seed);
            }).pipe(Effect.andThen(work)),
          emit: () => Effect.void
        })
      );
      const capability = yield* Fixtures.issue(capabilities, { kind: "action", readOnly: true });
      const fiber = yield* gateway
        .callback(capability.token, capability.attempt, { op: "example.write", args: {} })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      assert.strictEqual(events.length, 1);
      assert.deepInclude(events[0], { type: "integration", access: "write", applied: false });
    })
  );

  it.effect("a prepared write reply survives journal failure and response byte accounting", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      const gateway = yield* CallbackGateway.make({
        "example.write": {
          kind: "integration",
          access: "write",
          argsLimitId: "runtime.pidgeon.bytes",
          run: () => WriteDispatch.once(Effect.succeed("x".repeat(300)), { decided: () => true })
        }
      }).pipe(
        Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
        Effect.provideService(RuntimeLog.RuntimeLog, {
          ...log,
          finish: () => Effect.die("journal failed")
        })
      );
      const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
      assert.deepStrictEqual(
        yield* gateway.callback(capability.token, capability.attempt, {
          op: "example.write",
          args: {}
        }),
        {
          ok: true,
          value: "x".repeat(300)
        }
      );
      assert.isAbove(capability.tree.bytes, 200);
    }).pipe(
      Effect.scoped,
      Effect.provideService(ContractLimits.overrides, { "tier2.callbacks.bytes": 200 })
    )
  );

  it.effect(
    "a failed integration read keeps its reply and records failure, however it failed",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const log = yield* RuntimeLog.RuntimeLog;
        const timeout = new Runtime.Timeout({ deadlineMs: 1, limitId: "integration.deadline" });
        for (const [failure, outcomeCode] of [
          [Effect.fail(timeout), "timeout"],
          [
            Effect.fail(new Runtime.UnknownOutcome({ cause: "lost", correlationId: "read" })),
            "unknown_outcome"
          ],
          [Effect.die("The read broke."), "source_unavailable"]
        ] as const) {
          let correlationId = "";
          const gateway = yield* CallbackGateway.make({
            "example.read": {
              kind: "integration",
              access: "read",
              argsLimitId: "runtime.postgres.bytes",
              run: () =>
                Effect.gen(function* () {
                  correlationId = (yield* Binding.Binding).correlationId;
                  return yield* failure;
                })
            }
          }).pipe(
            Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities)
          );
          const { token, attempt } = yield* Fixtures.issue(capabilities, { kind: "action" });
          const reply = yield* gateway.callback(token, attempt, { op: "example.read", args: {} });
          if (outcomeCode === "timeout") assert.deepInclude(reply, Runtime.toFailure(timeout));
          assert.deepInclude(
            yield* log.find({ companyId: Fixtures.identity.company.id, correlationId }),
            { outcome: "failure", outcomeCode },
            outcomeCode
          );
        }
      }).pipe(Effect.scoped)
  );

  it.effect("a stalled read journal leaves its action settled; a write's does not", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      for (const access of ["read", "write"] as const) {
        const ran = yield* Deferred.make<void>();
        const gateway = yield* CallbackGateway.make({
          "example.call": {
            kind: "integration",
            access,
            argsLimitId: "runtime.postgres.bytes",
            run: () => Deferred.succeed(ran, undefined)
          }
        }).pipe(
          Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
          Effect.provideService(RuntimeLog.RuntimeLog, { ...log, finish: () => Effect.never })
        );
        const { token, attempt } = yield* Fixtures.issue(capabilities, { kind: "action" });
        const callback = yield* gateway
          .callback(token, attempt, { op: "example.call", args: {} })
          .pipe(Effect.forkChild);
        yield* Deferred.await(ran);
        const settling = yield* capabilities.settle(token, "returned", 5).pipe(Effect.forkChild);
        yield* TestClock.adjust(5);
        assert.strictEqual(yield* Fiber.join(settling), access === "read", access);
        yield* Fiber.join(callback);
        // The callback's own cleanup bound ends its wait for the journal.
        yield* TestClock.adjust(60_000);
      }
    }).pipe(Effect.scoped)
  );

  it.effect("operation attribution precedes effects and integration reauthorization refusals", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const log = yield* RuntimeLog.RuntimeLog;
      let writeCorrelation = "";
      const gateway = yield* CallbackGateway.make({
        "tables.insert": {
          kind: "mutation",
          run: () =>
            Effect.gen(function* () {
              const binding = yield* Binding.Binding;
              writeCorrelation = binding.correlationId;
              const pending = yield* log
                .find({ companyId: binding.companyId, correlationId: writeCorrelation })
                .pipe(Effect.orDie);
              assert.include(pending, {
                outcome: "pending",
                userId: null,
                effectivePrincipal: "patch"
              });
              return null;
            })
        },
        "postgres.query": {
          kind: "integration",
          access: "read",
          argsLimitId: "runtime.postgres.bytes",
          connectionId: () => "integration-order",
          run: () => Effect.die("A refused viewer must not execute an integration")
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const capability = yield* Fixtures.issue(capabilities, {
        kind: "action",
        reauthorize: Effect.gen(function* () {
          const [pending] = yield* log
            .recent({
              companyId: Fixtures.identity.company.id,
              connectionId: "integration-order",
              patchIds: [Fixtures.binding.patchId]
            })
            .pipe(Effect.orDie);
          assert.strictEqual(pending?.outcome, "pending");
          return yield* new Runtime.SessionExpired({});
        })
      });
      assert.deepStrictEqual(
        yield* gateway.callback(capability.token, capability.attempt, {
          op: "tables.insert",
          args: {}
        }),
        { ok: true, value: null }
      );
      const refusal = yield* gateway.callback(capability.token, capability.attempt, {
        op: "postgres.query",
        args: {}
      });
      const write = yield* log.find({
        companyId: Fixtures.identity.company.id,
        correlationId: writeCorrelation
      });
      assert.include(write, {
        outcome: "success",
        userId: null,
        effectivePrincipal: "patch",
        invocationId: capability.attempt.invocationId
      });
      const [denied] = yield* log.recent({
        companyId: Fixtures.identity.company.id,
        connectionId: "integration-order",
        patchIds: [Fixtures.binding.patchId]
      });
      assert.include(denied, {
        outcome: "failure",
        outcomeCode: "session_expired",
        userId: Fixtures.identity.user.id,
        effectivePrincipal: Fixtures.identity.user.id,
        invocationId: capability.attempt.invocationId
      });
      assert.include(refusal, {
        ok: false,
        code: "session_expired",
        correlationId: denied!.correlationId
      });
      // The host keeps the integration operation with its record; published guests decode
      // replies strictly, so the reply never carries it.
      assert.notProperty(refusal, "operation");
      assert.strictEqual(capability.refusals.length, 1);
      assert.strictEqual(capability.refusals[0]!.failure, refusal);
      assert.include(capability.refusals[0], { status: 401, operation: "postgres.query" });
    }).pipe(Effect.scoped)
  );

  it.effect("Postgres arguments keep their tier 1 cap: past it, nothing runs", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const maxBytes = yield* ContractLimits.get("runtime.postgres.bytes");
      let runs = 0;
      const gateway = yield* CallbackGateway.make({
        "postgres.query": {
          kind: "integration",
          access: "read",
          argsLimitId: "runtime.postgres.bytes",
          run: () =>
            Effect.sync(() => {
              runs++;
              return { ok: true, rows: [] };
            })
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      // The cap counts the encoded `{ op, args }`; the SQL fills it to the byte.
      const call = (sqlBytes: number) => ({
        op: "postgres.query",
        args: { connection: "warehouse", sql: "x".repeat(sqlBytes), params: [] }
      });
      const atCap = maxBytes - JSON.stringify(call(0)).length;
      const capability = yield* Fixtures.issue(capabilities, { kind: "action" });
      assert.deepStrictEqual(
        yield* gateway.callback(capability.token, capability.attempt, call(atCap)),
        { ok: true, value: { ok: true, rows: [] } }
      );
      assert.include(
        yield* gateway.callback(capability.token, capability.attempt, call(atCap + 1)),
        {
          ok: false,
          code: "too_large",
          scope: "viewer",
          limitId: "runtime.postgres.bytes",
          value: maxBytes
        }
      );
      assert.strictEqual(runs, 1);
      assert.include(capability.refusals[0], { status: 413, operation: "postgres.query" });
    }).pipe(Effect.scoped)
  );
  it.effect(
    "PostHog queries run only in actions, as the live viewer, within the action's remaining time",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const seen: Array<Binding.Binding["Service"]> = [];
        const gateway = yield* CallbackGateway.make({
          "posthog.query": {
            kind: "integration",
            access: "read",
            argsLimitId: "runtime.posthog.bytes",
            connectionId: () => "posthog-connection",
            resource: () => "dailyVisits",
            run: () =>
              Effect.gen(function* () {
                seen.push(yield* Binding.Binding);
                return { ok: true, rows: [] };
              })
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const call = { op: "posthog.query", args: { connection: "analytics" } };
        for (const kind of ["query", "mutation"] as const) {
          const capability = yield* Fixtures.issue(capabilities, { kind });
          assert.include(yield* gateway.callback(capability.token, capability.attempt, call), {
            ok: false,
            code: "access_denied"
          });
        }
        assert.strictEqual(seen.length, 0);
        const renamed = {
          ...Fixtures.identity,
          user: { ...Fixtures.identity.user, name: "Renamed" }
        };
        const action = yield* Fixtures.issue(capabilities, {
          kind: "action",
          reauthorize: Effect.succeed(renamed)
        });
        assert.deepStrictEqual(yield* gateway.callback(action.token, action.attempt, call), {
          ok: true,
          value: { ok: true, rows: [] }
        });
        // Reauthorised on this callback, bounded by the integration deadline inside the action's.
        assert.strictEqual(seen[0]!.identity?.user.name, "Renamed");
        assert.strictEqual(seen[0]!.effectivePrincipal, Fixtures.identity.user.id);
        assert.isAtMost(seen[0]!.deadline!, action.attempt.deadline);
        // A viewer deactivated mid-action loses access on the next call.
        const deactivated = yield* Fixtures.issue(capabilities, {
          kind: "action",
          reauthorize: Effect.fail(new Runtime.AccessDenied({}))
        });
        assert.include(yield* gateway.callback(deactivated.token, deactivated.attempt, call), {
          ok: false,
          code: "access_denied"
        });
        assert.strictEqual(seen.length, 1);
        // PostHog's arguments keep their tier 1 cap: past it, nothing runs.
        const oversized = yield* Fixtures.issue(capabilities, { kind: "action" });
        assert.include(
          yield* gateway.callback(oversized.token, oversized.attempt, {
            op: "posthog.query",
            args: { connection: "analytics", query: "x".repeat(300_000) }
          }),
          { ok: false, code: "too_large", limitId: "runtime.posthog.bytes" }
        );
        assert.strictEqual(seen.length, 1);
      }).pipe(Effect.scoped)
  );
  it.effect(
    "Pidgeon runs only in actions, a read-only action reads but never writes, and its cap fits a 100,000-character body",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const maxBytes = yield* ContractLimits.get("runtime.pidgeon.bytes");
        const ran: Array<string> = [];
        const handler = (op: string): Runtime.JsonHandler => ({
          kind: "integration",
          access: op === "pidgeon.write" ? "write" : "read",
          argsLimitId: "runtime.pidgeon.bytes",
          connectionId: () => "pidgeon-connection",
          run: () =>
            Effect.sync(() => {
              ran.push(op);
              return { ok: true };
            })
        });
        const gateway = yield* CallbackGateway.make({
          "pidgeon.read": handler("pidgeon.read"),
          "pidgeon.write": handler("pidgeon.write")
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const read = {
          op: "pidgeon.read",
          args: { connection: "inbox", operation: "labels.list" }
        };
        const reply = (text: string) => ({
          op: "pidgeon.write",
          args: {
            connection: "inbox",
            operation: "messages.reply",
            input: { id: "msg_1", text, idempotencyKey: "draft-gateway-1" }
          }
        });
        for (const kind of ["query", "mutation"] as const)
          for (const call of [read, reply("Hi")]) {
            const capability = yield* Fixtures.issue(capabilities, { kind });
            assert.include(yield* gateway.callback(capability.token, capability.attempt, call), {
              ok: false,
              code: "access_denied"
            });
          }
        assert.deepStrictEqual(ran, []);
        const readOnly = yield* Fixtures.issue(capabilities, { kind: "action", readOnly: true });
        assert.isTrue((yield* gateway.callback(readOnly.token, readOnly.attempt, read)).ok);
        assert.include(yield* gateway.callback(readOnly.token, readOnly.attempt, reply("Hi")), {
          ok: false,
          code: "access_denied",
          error:
            "This action only reads, so it can't change anything. The patch's builder can make it a write action."
        });
        assert.deepStrictEqual(ran, ["pidgeon.read"]);
        // 100,000 characters that JSON escapes to six bytes each, and as many four-byte ones.
        const action = yield* Fixtures.issue(capabilities, { kind: "action" });
        for (const text of ["\u0001".repeat(100_000), "😀".repeat(50_000)]) {
          assert.isBelow(Buffer.byteLength(JSON.stringify(reply(text))), maxBytes);
          assert.isTrue((yield* gateway.callback(action.token, action.attempt, reply(text))).ok);
        }
        // Past the cap, nothing runs.
        assert.include(
          yield* gateway.callback(action.token, action.attempt, reply("\u0001".repeat(200_000))),
          { ok: false, code: "too_large", limitId: "runtime.pidgeon.bytes", value: maxBytes }
        );
        assert.deepStrictEqual(ran, ["pidgeon.read", "pidgeon.write", "pidgeon.write"]);
      }).pipe(Effect.scoped)
  );
  it.effect("Attio runs only in actions, read-only ones included, and caps its arguments", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const maxBytes = yield* ContractLimits.get("runtime.attio.bytes");
      const ran: Array<string> = [];
      const ops = [
        "attio.listRecords",
        "attio.getRecord",
        "attio.getManyRecords",
        "attio.listEntries",
        "attio.getEntry",
        "attio.listMembers"
      ] as const;
      const gateway = yield* CallbackGateway.make(
        Object.fromEntries(
          ops.map((op): [string, Runtime.JsonHandler] => [
            op,
            {
              kind: "integration",
              access: "read",
              argsLimitId: "runtime.attio.bytes",
              connectionId: () => "attio-connection",
              run: () =>
                Effect.sync(() => {
                  ran.push(op);
                  return { ok: true, rows: [] };
                })
            }
          ])
        )
      ).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const call = (op: (typeof ops)[number]) => ({ op, args: { connection: "crm" } });
      for (const kind of ["query", "mutation"] as const)
        for (const op of ops) {
          const capability = yield* Fixtures.issue(capabilities, { kind });
          assert.include(yield* gateway.callback(capability.token, capability.attempt, call(op)), {
            ok: false,
            code: "access_denied"
          });
        }
      assert.deepStrictEqual(ran, []);
      // Every Attio operation reads, so a read-only action may make each.
      for (const op of ops) {
        const readOnly = yield* Fixtures.issue(capabilities, { kind: "action", readOnly: true });
        assert.isTrue((yield* gateway.callback(readOnly.token, readOnly.attempt, call(op))).ok);
      }
      assert.deepStrictEqual(ran, [...ops]);
      const action = yield* Fixtures.issue(capabilities, { kind: "action" });
      assert.include(
        yield* gateway.callback(action.token, action.attempt, {
          op: "attio.listRecords",
          args: { connection: "crm", object: "deals", eq: { name: "x".repeat(maxBytes) } }
        }),
        { ok: false, code: "too_large", limitId: "runtime.attio.bytes", value: maxBytes }
      );
      assert.strictEqual(ran.length, ops.length);
    }).pipe(Effect.scoped)
  );
  it.effect(
    "model calls run only in actions, read-only ones included, on the action's own deadline and bounds",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const ingress = yield* ContractLimits.get("models.ingress.bytes");
        const inFlight = yield* ContractLimits.get("models.calls.inFlight");
        const perAction = yield* ContractLimits.get("models.calls.perAction");
        const seen: Array<{
          readonly op: string;
          readonly deadline?: number;
          readonly pool: boolean;
        }> = [];
        const release = yield* Deferred.make<void>();
        const allRunning = yield* Deferred.make<void>();
        let hold = false;
        let held = 0;
        const handler = (op: string): Runtime.JsonHandler => ({
          kind: "integration",
          access: "read",
          argsLimitId: "models.ingress.bytes",
          fence: "action",
          connectionId: () => "role",
          run: () =>
            Effect.gen(function* () {
              const binding = yield* Binding.Binding;
              seen.push({
                op,
                ...(binding.deadline === undefined ? {} : { deadline: binding.deadline }),
                pool: binding.modelPool !== undefined
              });
              if (hold) {
                if (++held === inFlight) yield* Deferred.succeed(allRunning, undefined);
                yield* Deferred.await(release);
              }
              return { text: "ok", usage: { inputTokens: null, outputTokens: null } };
            })
        });
        const gateway = yield* CallbackGateway.make({
          "models.decide": handler("models.decide"),
          "models.generate": handler("models.generate")
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const call = (op: string, args: Record<string, string> = { connection: "writer" }) => ({
          op,
          args
        });
        // A query and a mutation are refused before anything runs.
        for (const kind of ["query", "mutation"] as const)
          for (const op of ["models.decide", "models.generate"]) {
            const capability = yield* Fixtures.issue(capabilities, { kind });
            assert.include(
              yield* gateway.callback(capability.token, capability.attempt, call(op)),
              { ok: false, code: "access_denied" }
            );
          }
        assert.deepStrictEqual(seen, []);
        // A read-only action may call a model: it writes nothing. The call gets the action's
        // remaining time, not integration.deadline, and the action's move into the pool.
        const pooled = yield* Fixtures.issue(capabilities, {
          kind: "action",
          readOnly: true,
          modelPool: Effect.void
        });
        assert.isTrue(
          (yield* gateway.callback(pooled.token, pooled.attempt, call("models.generate"))).ok
        );
        assert.strictEqual(seen[0]?.deadline, pooled.attempt.deadline);
        assert.isTrue(seen[0]?.pool);
        // Past models.ingress.bytes nothing runs, and nothing was sent.
        const action = yield* Fixtures.issue(capabilities, { kind: "action" });
        assert.deepInclude(
          yield* gateway.callback(
            action.token,
            action.attempt,
            call("models.generate", { connection: "writer", input: "x".repeat(ingress) })
          ),
          {
            ok: false,
            code: "too_large",
            limitId: "models.ingress.bytes",
            details: { sent: false }
          }
        );
        // Four may run at once across every alias; a fifth is refused busy.
        hold = true;
        const running = yield* Effect.forEach(
          Array.from({ length: inFlight }, (_, index) =>
            index % 2 === 0 ? "models.decide" : "models.generate"
          ),
          (op) => Effect.forkChild(gateway.callback(action.token, action.attempt, call(op)))
        );
        yield* Deferred.await(allRunning);
        assert.deepInclude(
          yield* gateway.callback(action.token, action.attempt, call("models.generate")),
          { ok: false, code: "busy", limitId: "models.calls.inFlight", details: { sent: false } }
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.joinAll(running);
        hold = false;
        // The action's attempts are counted, the busy one included, up to models.calls.perAction.
        const used = inFlight + 1;
        for (let attempt = used; attempt < perAction; attempt++)
          assert.isTrue(
            (yield* gateway.callback(action.token, action.attempt, call("models.generate"))).ok
          );
        assert.deepInclude(
          yield* gateway.callback(action.token, action.attempt, call("models.decide")),
          { ok: false, code: "limit_exceeded", limitId: "models.calls.perAction" }
        );
      }).pipe(Effect.scoped),
    // Each of the action's 200 calls is journaled, so this one runs longer than most.
    { timeout: 60_000 }
  );
  it.effect(
    "a model call counts as running until its owned job settles, whatever its waiter does",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const inFlight = yield* ContractLimits.get("models.calls.inFlight");
        const release = yield* Deferred.make<void>();
        const allRunning = yield* Deferred.make<void>();
        let held = 0;
        const gateway = yield* CallbackGateway.make({
          "models.generate": {
            kind: "integration",
            access: "read",
            argsLimitId: "models.ingress.bytes",
            fence: "action",
            connectionId: () => "role",
            run: () =>
              Effect.gen(function* () {
                if (++held === inFlight) yield* Deferred.succeed(allRunning, undefined);
                yield* Deferred.await(release);
                return { text: "ok", usage: { inputTokens: null, outputTokens: null } };
              })
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const action = yield* Fixtures.issue(capabilities, { kind: "action" });
        const call = { op: "models.generate", args: { connection: "writer" } };
        const waiters = yield* Effect.forEach(Array.from({ length: inFlight }), () =>
          Effect.forkChild(gateway.callback(action.token, action.attempt, call))
        );
        yield* Deferred.await(allRunning);
        // The page's request goes away; its call keeps running and keeps its place.
        yield* Fiber.interrupt(waiters[0]!);
        assert.deepInclude(yield* gateway.callback(action.token, action.attempt, call), {
          ok: false,
          code: "busy",
          limitId: "models.calls.inFlight"
        });
        assert.strictEqual(action.counters.modelsInFlight, inFlight);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.joinAll(waiters.slice(1));
        while (action.counters.modelsInFlight > 0) yield* Effect.yieldNow;
        assert.isTrue((yield* gateway.callback(action.token, action.attempt, call)).ok);
        assert.strictEqual(action.counters.modelsInFlight, 0);
      }).pipe(Effect.scoped)
  );
  it.effect(
    "a model call whose action ends at its last check says nothing was sent, with its record",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const recorded: WideEvents.WideEvent[] = [];
        const ran: string[] = [];
        const gateway = yield* CallbackGateway.make({
          "models.generate": {
            kind: "integration",
            access: "read",
            argsLimitId: "models.ingress.bytes",
            fence: "action",
            connectionId: () => "role",
            run: () =>
              Effect.sync(() => {
                ran.push("handler");
                return { text: "ok", usage: { inputTokens: null, outputTokens: null } };
              })
          }
        }).pipe(
          Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
          Effect.provide(
            WideEvents.layerWithSink.pipe(
              Layer.provide(
                Layer.succeed(WideEvents.Sink, {
                  write: (event) => Effect.sync(() => void recorded.push(event))
                })
              )
            )
          )
        );
        // The action ends exactly as the door answers; the gateway's own check of the capability,
        // the last before the handler's work, refuses the call.
        let token = "";
        const action = yield* Fixtures.issue(capabilities, {
          kind: "action",
          reauthorize: Effect.suspend(() => capabilities.end(token, "returned")).pipe(
            Effect.as(Fixtures.identity)
          )
        });
        token = action.token;
        const reply = yield* gateway.callback(action.token, action.attempt, {
          op: "models.generate",
          args: { connection: "writer" }
        });
        assert.deepInclude(reply, { ok: false, details: { sent: false } });
        assert.deepStrictEqual(ran, []);
        yield* Effect.yieldNow;
        assert.strictEqual(recorded.filter((event) => event.type === "model").length, 1);
      }).pipe(Effect.scoped)
  );
  it.effect(
    "a model call whose attempt ends once the listener has read it says nothing was sent",
    () =>
      Effect.gen(function* () {
        const capabilities = yield* InvocationCapabilities.make;
        const gateway = yield* CallbackGateway.make({
          "models.generate": {
            kind: "integration",
            access: "read",
            argsLimitId: "models.ingress.bytes",
            fence: "action",
            connectionId: () => "role",
            run: () => Effect.die("A fenced model call must not reach its handler.")
          }
        }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
        const action = yield* Fixtures.issue(capabilities, { kind: "action" });
        // The listener read the marked call; the attempt ended before the gateway resolved it.
        yield* capabilities.end(action.token, "returned");
        const reply = yield* gateway.callback(
          action.token,
          action.attempt,
          { op: "models.generate", args: { connection: "writer" } },
          { modelCall: "models.generate" }
        );
        assert.deepInclude(reply, { ok: false, details: { sent: false } });
      }).pipe(Effect.scoped)
  );
  it.effect("a model call's refusal is stored once, marked, even in the last refusal slot", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const limit = yield* ContractLimits.get("tier2.callbacks.bytes");
      const count = yield* ContractLimits.get("tier2.callbacks.count");
      const gateway = yield* CallbackGateway.make({
        "models.generate": {
          kind: "integration",
          access: "read",
          argsLimitId: "models.ingress.bytes",
          fence: "action",
          connectionId: () => "role",
          run: () =>
            Effect.succeed({ text: "ok", usage: { inputTokens: null, outputTokens: null } })
        }
      }).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const call = { op: "models.generate", args: { connection: "writer" } };
      const requestBytes = new TextEncoder().encode(JSON.stringify(call)).byteLength;
      // The door refuses, and its refusal doesn't fit what is left of the call tree's bytes.
      const action = yield* Fixtures.issue(capabilities, {
        kind: "action",
        tree: { bytes: limit - requestBytes - 20 },
        reauthorize: Effect.fail(new Runtime.SessionExpired({}))
      });
      // Storage keeps refusals while it holds at most `count`, so this leaves exactly one slot.
      while (action.refusals.length < count)
        action.refusals.push({
          failure: { ok: false, source: "patchy", code: "busy", error: "filler" },
          status: 429
        });
      const reply = yield* gateway.callback(action.token, action.attempt, call);
      // The door's refusal didn't fit, so the guest is told the call tree's bytes ran out.
      assert.deepInclude(reply, {
        ok: false,
        code: "limit_exceeded",
        limitId: "tier2.callbacks.bytes",
        details: { sent: false }
      });
      // One refusal is stored for the call, and it is what the guest got, so a handler that
      // relays it is matched with its status and operation.
      const stored = action.refusals.slice(count);
      assert.strictEqual(stored.length, 1, "exactly one refusal stored");
      assert.strictEqual(canonicalArgs(stored[0]!.failure), canonicalArgs(reply));
      assert.strictEqual(stored[0]!.status, 429);
      assert.strictEqual(stored[0]!.operation, "models.generate");
    }).pipe(Effect.scoped)
  );
  it.effect("IMAP runs only in actions, read-only ones included, and caps its arguments", () =>
    Effect.gen(function* () {
      const capabilities = yield* InvocationCapabilities.make;
      const maxBytes = yield* ContractLimits.get("runtime.imap.bytes");
      const ran: Array<string> = [];
      const ops = [
        "imap.listFolders",
        "imap.folderStatus",
        "imap.scanMessages",
        "imap.listMessages",
        "imap.searchMessages",
        "imap.getMessages"
      ] as const;
      const gateway = yield* CallbackGateway.make(
        Object.fromEntries(
          ops.map((op): [string, Runtime.JsonHandler] => [
            op,
            {
              kind: "integration",
              access: "read",
              argsLimitId: "runtime.imap.bytes",
              connectionId: () => "imap-connection",
              run: () =>
                Effect.sync(() => {
                  ran.push(op);
                  return { ok: true, messages: [] };
                })
            }
          ])
        )
      ).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities));
      const call = (op: (typeof ops)[number]) => ({ op, args: { connection: "mail" } });
      for (const kind of ["query", "mutation"] as const)
        for (const op of ops) {
          const capability = yield* Fixtures.issue(capabilities, { kind });
          assert.include(yield* gateway.callback(capability.token, capability.attempt, call(op)), {
            ok: false,
            code: "access_denied"
          });
        }
      assert.deepStrictEqual(ran, []);
      // Every IMAP operation reads, so a read-only action may make each.
      for (const op of ops) {
        const readOnly = yield* Fixtures.issue(capabilities, { kind: "action", readOnly: true });
        assert.isTrue((yield* gateway.callback(readOnly.token, readOnly.attempt, call(op))).ok);
      }
      assert.deepStrictEqual(ran, [...ops]);
      const action = yield* Fixtures.issue(capabilities, { kind: "action" });
      assert.include(
        yield* gateway.callback(action.token, action.attempt, {
          op: "imap.searchMessages",
          args: { connection: "mail", folder: "INBOX", text: "x".repeat(maxBytes) }
        }),
        { ok: false, code: "too_large", limitId: "runtime.imap.bytes", value: maxBytes }
      );
      assert.strictEqual(ran.length, ops.length);
    }).pipe(Effect.scoped)
  );
});
