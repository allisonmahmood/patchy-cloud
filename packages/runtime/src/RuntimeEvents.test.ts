import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as WideEvents from "@patchy/analytics/wide-events";
import { runtimeOperations, WIRE_VERSION } from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import { PUBLIC_BASE_URL, signedInCookies, signSession } from "@patchy/auth/testing";
import * as Binding from "./Binding.js";
import * as Fixtures from "./test/fixtures.js";
import { me } from "./me.js";
import * as Runtime from "./Runtime.js";

const recordEvents = Effect.gen(function* () {
  const queue = yield* Queue.unbounded<WideEvents.WideEvent>();
  const records: WideEvents.WideEvent[] = [];
  const layer = WideEvents.layerWithSink.pipe(
    Layer.provide(
      Layer.succeed(WideEvents.Sink, {
        write: (event) =>
          Effect.gen(function* () {
            records.push(event);
            yield* Queue.offer(queue, event);
          })
      })
    ),
    Layer.provide(
      WideEvents.layerMetadata.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              PATCHY_REPLICA: "runtime-test-replica",
              PATCHY_DEPLOYMENT_REVISION: "runtime-test-deployment"
            })
          )
        )
      )
    ),
    Layer.orDie
  );
  const next = Queue.take(queue).pipe(
    Effect.map((event) => {
      if (event.type !== "request") assert.fail(`Unexpected event type: ${event.type}`);
      assert.notProperty(event, "handler");
      assert.notProperty(event, "kind");
      return event;
    })
  );
  const count = Effect.fnUntraced(function* (expected: number) {
    yield* Effect.yieldNow;
    assert.strictEqual(records.length, expected);
    assert.strictEqual(yield* Queue.size(queue), 0);
    assert.strictEqual(new Set(records.map((event) => event.eventId)).size, expected);
  });
  return { layer, next, count };
});

const payload = (op = "me", args: unknown = {}) => ({
  patchId: Fixtures.patchId,
  versionId: Fixtures.tier1VersionId,
  principal: { userId: DEV_SEED.userId },
  wire: WIRE_VERSION,
  op,
  args
});
const authenticated = () => ({
  ...Fixtures.headers({ userId: DEV_SEED.userId }),
  cookie: signedInCookies(),
  origin: PUBLIC_BASE_URL,
  "sec-fetch-site": "same-origin"
});
const attribution = {
  companyId: DEV_SEED.companyId,
  patchId: Fixtures.patchId,
  versionId: Fixtures.tier1VersionId,
  viewerId: DEV_SEED.userId,
  tier: 1
} as const;

it.effect(
  "records one tier-1 request with loaded version and authenticated viewer attribution",
  () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const response = yield* api.call({
          payload: payload(),
          headers: { ...authenticated(), "x-trace-id": "untrusted-trace" },
          responseMode: "response-only"
        });
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(yield* response.json, {
          ok: true,
          value: {
            user: { id: DEV_SEED.userId, name: "Patchy Dev", email: "dev@patchy.local" },
            company: {
              id: DEV_SEED.companyId,
              handle: DEV_SEED.companyHandle,
              name: DEV_SEED.companyName
            },
            admin: true
          }
        });
        const event = yield* events.next;
        assert.include(event, {
          ...attribution,
          type: "request",
          replica: "runtime-test-replica",
          deploymentRevision: "runtime-test-deployment",
          outcome: "success",
          sampleProbability: 1
        });
        assert.deepStrictEqual(event.operations, ["me"]);
        assert.match(event.eventId, /^[0-9a-f]{32}$/);
        assert.strictEqual(event.traceId, event.eventId);
        assert.notProperty(event, "parentId");
        assert.notInclude(JSON.stringify(event), "untrusted-trace");
        assert.notInclude(JSON.stringify(event), "dev@patchy.local");
        assert.notProperty(event, "code");
        yield* events.count(1);
      }).pipe(Effect.provide(Fixtures.layer(undefined, {}, events.layer)));
    })
);

it.effect(
  "records refusals before invocation without trusting missing or hostile request identity",
  () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const missingSession = yield* api.call({
          payload: payload(),
          headers: Fixtures.headers({ userId: "forged-viewer" }),
          responseMode: "response-only"
        });
        assert.strictEqual(missingSession.status, 401);
        assert.include(yield* missingSession.json, { code: "session_expired" });
        const sessionEvent = yield* events.next;
        assert.include(sessionEvent, {
          companyId: DEV_SEED.companyId,
          patchId: Fixtures.patchId,
          versionId: Fixtures.tier1VersionId,
          tier: 1,
          outcome: "refused",
          code: "session_expired"
        });
        assert.notProperty(sessionEvent, "viewerId");

        const invalid = yield* api.call({
          payload: { ...payload(), companyId: "forged-company" },
          headers: authenticated(),
          responseMode: "response-only"
        });
        assert.strictEqual(invalid.status, 400);
        assert.include(yield* invalid.json, { code: "invalid_request" });
        const invalidEvent = yield* events.next;
        assert.include(invalidEvent, { outcome: "refused", code: "invalid_request" });
        for (const field of ["companyId", "patchId", "versionId", "viewerId", "handler", "tier"])
          assert.notProperty(invalidEvent, field);

        const secretOperation = "unknown-operation-with-private-input";
        const unknown = yield* api.call({
          payload: payload(secretOperation, { sql: "private-sql" }),
          headers: authenticated(),
          responseMode: "response-only"
        });
        assert.strictEqual(unknown.status, 400);
        const unknownEvent = yield* events.next;
        assert.include(unknownEvent, {
          ...attribution,
          outcome: "refused",
          code: "invalid_request"
        });
        assert.notProperty(unknownEvent, "operations");
        assert.notProperty(unknownEvent, "handler");
        assert.notInclude(JSON.stringify(unknownEvent), secretOperation);
        assert.notInclude(JSON.stringify(unknownEvent), "private-sql");

        const tooLarge = yield* api.call({
          payload: payload("me", { secret: "private-body".repeat(100) }),
          headers: authenticated(),
          responseMode: "response-only"
        });
        assert.strictEqual(tooLarge.status, 413);
        assert.include(yield* tooLarge.json, { code: "too_large", limitId: "runtime.batch.bytes" });
        const largeEvent = yield* events.next;
        assert.include(largeEvent, {
          outcome: "refused",
          code: "too_large",
          limitId: "runtime.batch.bytes"
        });
        assert.notProperty(largeEvent, "viewerId");
        assert.notProperty(largeEvent, "patchId");
        assert.notInclude(JSON.stringify(largeEvent), "private-body");
        yield* events.count(4);
      }).pipe(
        Effect.provide(
          Fixtures.layer(
            undefined,
            {
              "runtime.calls.perMinute": 20,
              "runtime.call.bytes": 512,
              "runtime.row.bytes": 64,
              "tier2.args.bytes": 64,
              "runtime.batch.bytes": 128,
              "runtime.postgres.bytes": 128,
              "runtime.posthog.bytes": 128,
              "runtime.pidgeon.bytes": 128,
              "runtime.attio.bytes": 128,
              "runtime.imap.bytes": 128,
              "runtime.github.bytes": 128,
              "runtime.notion.bytes": 128
            },
            events.layer
          )
        )
      );
    })
);

it.effect(
  "a refused loop spends the actual viewer's minute and then skips version and session attribution",
  () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const principal = { userId: "usr_member" };
        const send = (cookie: string) =>
          api.call({
            payload: { ...payload(), principal },
            headers: { ...Fixtures.headers(principal), cookie },
            responseMode: "response-only"
          });
        const cookie = signedInCookies();
        for (let peak = 1; peak <= 2; peak++) {
          const refused = yield* send(cookie);
          assert.include(yield* refused.json, { code: "principal_changed" });
          const event = yield* events.next;
          assert.include(event, { ...attribution, code: "principal_changed" });
          assert.include(
            event.limits?.find((limit) => limit.limitId === "runtime.calls.perMinute"),
            { peak }
          );
          yield* TestClock.adjust("500 millis");
        }
        // Another browser behind the same address owns the id the first one claimed.
        const member = signedInCookies(
          signSession({ sub: "user_member", email: "member@patchy.local" })
        );
        assert.strictEqual((yield* send(member)).status, 200);
        assert.include(yield* events.next, { viewerId: principal.userId });
        const changed = yield* send(`${cookie}; extra=1`);
        assert.strictEqual(changed.status, 429);
        assert.include(yield* events.next, { ...attribution, code: "rate_limited" });
        for (const wait of [59, 1]) {
          const blocked = yield* send(`${cookie}; AWSALB=rotated-${wait}`);
          assert.strictEqual(blocked.status, 429);
          assert.strictEqual(blocked.headers["retry-after"], String(wait));
          assert.include(yield* blocked.json, { code: "rate_limited", retryAfter: wait });
          const event = yield* events.next;
          assert.include(event, { outcome: "refused", limitId: "runtime.calls.perMinute" });
          for (const field of ["companyId", "patchId", "versionId", "viewerId", "tier"])
            assert.notProperty(event, field);
          assert.notInclude(JSON.stringify(event), cookie);
          yield* TestClock.adjust(wait === 59 ? "58 seconds" : "1 second");
        }
        assert.include(yield* (yield* send(cookie)).json, { code: "principal_changed" });
        assert.include(yield* events.next, attribution);
      }).pipe(
        Effect.provide(Fixtures.layer(undefined, { "runtime.calls.perMinute": 2 }, events.layer))
      );
    })
);

it.effect(
  "records handler failures and their duration even after the route converts them to responses",
  () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      const entered = yield* Deferred.make<void>();
      const handlers = {
        "tables.get": Runtime.handler(
          {
            kind: "read",
            input: runtimeOperations["tables.get"].request.fields.args,
            output: runtimeOperations["tables.get"].response
          },
          () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Effect.sleep(25);
              return yield* new Runtime.SourceUnavailable({
                cause: new Error("private-source-error")
              });
            })
        )
      };
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const pending = yield* api
          .call({
            payload: payload("tables.get", { table: "notes", id: "private-row" }),
            headers: authenticated(),
            responseMode: "response-only"
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* TestClock.adjust(25);
        const response = yield* Fiber.join(pending);
        assert.strictEqual(response.status, 503);
        assert.include(yield* response.json, { code: "source_unavailable" });
        const event = yield* events.next;
        assert.include(event, {
          ...attribution,
          outcome: "failure",
          code: "source_unavailable",
          durationMs: 25
        });
        assert.deepStrictEqual(event.operations, ["tables.get"]);
        assert.notInclude(JSON.stringify(event), "private-row");
        assert.notInclude(JSON.stringify(event), "private-source-error");
        yield* events.count(1);
      }).pipe(Effect.provide(Fixtures.layer(handlers, {}, events.layer)));
    })
);

it.effect("distinguishes capacity refusals, timeouts, and unknown outcomes by runtime code", () =>
  Effect.gen(function* () {
    const events = yield* recordEvents;
    const busy: Runtime.OperationError = {
      code: "busy",
      status: 503,
      message: "Company database capacity (4) is exhausted. Try again shortly.",
      limitId: "company.connections",
      scope: "company",
      value: 4,
      retryAfterSeconds: 1
    };
    const cases = [
      {
        error: busy,
        outcome: "refused",
        responseFields: {
          limitId: "company.connections",
          scope: "company",
          value: 4,
          retryAfter: 1
        },
        eventFields: { limitId: "company.connections" }
      },
      {
        error: new Runtime.Timeout({ deadlineMs: 25, limitId: "integration.deadline" }),
        outcome: "failure",
        responseFields: { limitId: "integration.deadline", scope: "viewer", value: 25 },
        eventFields: { limitId: "integration.deadline" }
      },
      {
        error: new Runtime.UnknownOutcome({
          cause: new Error("private-unknown-outcome"),
          correlationId: "call_unknown"
        }),
        outcome: "unknown_outcome",
        responseFields: { correlationId: "call_unknown" },
        eventFields: {}
      }
    ] as const;
    for (const { error, outcome, responseFields, eventFields } of cases) {
      const handlers = {
        "tables.get": Runtime.handler(
          {
            kind: "read",
            input: runtimeOperations["tables.get"].request.fields.args,
            output: runtimeOperations["tables.get"].response
          },
          () => Effect.fail(error)
        )
      };
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const response = yield* api.call({
          payload: payload("tables.get", { table: "notes", id: "private-row" }),
          headers: authenticated(),
          responseMode: "response-only"
        });
        assert.strictEqual(response.status, error.status);
        assert.deepStrictEqual(yield* response.json, {
          ok: false,
          source: "patchy",
          code: error.code,
          error: error.message,
          ...responseFields
        });
        if (error.code === "busy") assert.strictEqual(response.headers["retry-after"], "1");
        else assert.notProperty(response.headers, "retry-after");
        const event = yield* events.next;
        assert.include(event, { ...attribution, outcome, code: error.code, ...eventFields });
        assert.deepStrictEqual(event.operations, ["tables.get"]);
        assert.notInclude(JSON.stringify(event), "private-unknown-outcome");
        assert.notInclude(JSON.stringify(event), "private-row");
      }).pipe(Effect.provide(Fixtures.layer(handlers, {}, events.layer)));
    }
    yield* events.count(cases.length);
  })
);

it.effect(
  "records PUT and GET bytes and their early refusals without retaining filenames or bodies",
  () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      let stored: Uint8Array = new Uint8Array();
      const received: unknown[] = [];
      const handlers: Readonly<Record<string, Runtime.Handler>> = {
        "files.put": {
          transport: "bytes-put",
          kind: "mutation",
          run: (args, bytes) =>
            Effect.sync(() => {
              received.push(args);
              assert.isDefined(bytes);
              stored = bytes!;
              return null;
            })
        },
        "files.get": {
          transport: "bytes-get",
          kind: "read",
          run: (args) =>
            Effect.sync(() => {
              received.push(args);
              return { bytes: stored, contentType: "application/octet-stream" };
            })
        }
      };
      const refusals: WideEvents.RequestEvent[] = [];
      yield* Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const url = Fixtures.fileUrl({
          patchId: Fixtures.patchId,
          versionId: Fixtures.tier1VersionId,
          store: "private-store",
          name: "private-filename"
        });
        const bytes = new Uint8Array([1, 2, 3]);
        const put = yield* http.put(url, {
          body: HttpBody.uint8Array(bytes),
          headers: authenticated()
        });
        assert.strictEqual(put.status, 200);
        assert.deepStrictEqual(yield* put.json, { ok: true, value: null });
        const putEvent = yield* events.next;
        assert.include(putEvent, {
          ...attribution,
          outcome: "success"
        });
        assert.deepStrictEqual(putEvent.operations, ["files.put"]);

        const oversized = yield* http.put(url, {
          body: HttpBody.uint8Array(new Uint8Array([1, 2, 3, 4, 5])),
          headers: authenticated()
        });
        assert.strictEqual(oversized.status, 413);
        assert.include(yield* oversized.json, { code: "too_large", limitId: "runtime.file.bytes" });
        const oversizedEvent = yield* events.next;
        assert.include(oversizedEvent, {
          ...attribution,
          outcome: "refused",
          code: "too_large",
          limitId: "runtime.file.bytes"
        });
        assert.deepStrictEqual(oversizedEvent.operations, ["files.put"]);

        const get = yield* http.get(url, { headers: authenticated() });
        assert.strictEqual(get.status, 200);
        assert.deepStrictEqual(new Uint8Array(yield* get.arrayBuffer), bytes);
        assert.strictEqual(get.headers["cache-control"], "no-store");
        assert.strictEqual(get.headers["content-disposition"], "attachment");
        const getEvent = yield* events.next;
        assert.include(getEvent, {
          ...attribution,
          outcome: "success"
        });
        assert.deepStrictEqual(getEvent.operations, ["files.get"]);
        assert.isDefined(getEvent.limits);
        assert.deepInclude(getEvent.limits, {
          limitId: "runtime.file.bytes",
          value: 4,
          peak: 3,
          configRevision: { deploymentRevision: "contract", overrideRevision: "0" }
        });
        assert.strictEqual(getEvent.closestLimitId, "runtime.file.bytes");
        // The handlers saw the real name, so its absence from every event below means something.
        assert.deepStrictEqual(received, [
          {
            store: "private-store",
            name: "private-filename",
            contentType: "application/octet-stream"
          },
          { store: "private-store", name: "private-filename" }
        ]);

        for (const method of ["PUT", "GET"] as const) {
          const headers = { ...authenticated(), "x-patchy-wire": "invalid" };
          const refused = yield* method === "PUT"
            ? http.put(url, { body: HttpBody.uint8Array(bytes), headers })
            : http.get(url, { headers });
          assert.strictEqual(refused.status, 400);
          assert.include(yield* refused.json, { code: "invalid_request" });
          const event = yield* events.next;
          const operation = method === "PUT" ? "files.put" : "files.get";
          assert.include(event, {
            outcome: "refused",
            code: "invalid_request"
          });
          assert.deepStrictEqual(event.operations, [operation]);
          for (const field of ["companyId", "patchId", "versionId", "viewerId", "tier"])
            assert.notProperty(event, field);
          refusals.push(event);
        }
        for (const event of [putEvent, oversizedEvent, getEvent, ...refusals]) {
          assert.notInclude(JSON.stringify(event), "private-store");
          assert.notInclude(JSON.stringify(event), "private-filename");
          assert.notProperty(event, "bytes");
        }
        yield* events.count(5);
      }).pipe(
        Effect.provide(Fixtures.socket),
        Effect.provide(
          Fixtures.layer(
            handlers,
            { "runtime.file.bytes": 4, "runtime.calls.perMinute": 20 },
            events.layer
          )
        )
      );
    })
);

it.effect("keeps concurrently active company and public request attribution separate", () =>
  Effect.gen(function* () {
    const events = yield* recordEvents;
    const companyEntered = yield* Deferred.make<void>();
    const publicEntered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const handlers = {
      me: {
        ...me,
        run: (args: unknown) =>
          Effect.gen(function* () {
            const binding = yield* Binding.Binding;
            yield* Deferred.succeed(
              binding.scope === "public" ? publicEntered : companyEntered,
              undefined
            );
            yield* Deferred.await(release);
            return yield* me.run(args);
          })
      }
    };
    yield* Effect.gen(function* () {
      const api = yield* Fixtures.client;
      const company = yield* api
        .call({
          payload: payload(),
          headers: authenticated(),
          responseMode: "response-only"
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(companyEntered);
      const publicRequest = yield* api
        .call({
          payload: {
            ...payload(),
            versionId: Fixtures.publicVersionId,
            principal: { userId: "forged-viewer" }
          },
          headers: { ...authenticated(), ...Fixtures.headers({ userId: "forged-viewer" }) },
          responseMode: "response-only"
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(publicEntered);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(company)).status, 200);
      const publicResponse = yield* Fiber.join(publicRequest);
      assert.deepStrictEqual(yield* publicResponse.json, { ok: true, value: null });
      const received = [yield* events.next, yield* events.next];
      const companyEvent = received.find((event) => event.versionId === Fixtures.tier1VersionId)!;
      const publicEvent = received.find((event) => event.versionId === Fixtures.publicVersionId)!;
      assert.include(companyEvent, { ...attribution, outcome: "success" });
      assert.include(publicEvent, {
        companyId: DEV_SEED.companyId,
        patchId: Fixtures.patchId,
        versionId: Fixtures.publicVersionId,
        tier: 1,
        outcome: "success"
      });
      assert.notProperty(publicEvent, "viewerId");
      assert.notStrictEqual(companyEvent.traceId, publicEvent.traceId);
      assert.deepStrictEqual(companyEvent.operations, ["me"]);
      assert.deepStrictEqual(publicEvent.operations, ["me"]);
      yield* events.count(2);
    }).pipe(Effect.provide(Fixtures.layer(handlers, {}, events.layer)));
  })
);

it.effect("records staged-byte peaks for advertised and streamed overflow", () =>
  Effect.gen(function* () {
    const events = yield* recordEvents;
    yield* Effect.gen(function* () {
      const api = yield* Fixtures.client;
      for (const length of ["5", "1"]) {
        const response = yield* api.stageFile({
          params: { patchId: Fixtures.patchId, versionId: Fixtures.tier2VersionId },
          payload: new Uint8Array(5),
          headers: { ...authenticated(), "content-length": length },
          responseMode: "response-only"
        });
        assert.strictEqual(response.status, 413);
        const event = yield* events.next;
        assert.include(event, { outcome: "refused", limitId: "files.stage.bytes" });
        assert.isDefined(event.limits);
        assert.deepInclude(event.limits, {
          limitId: "files.stage.bytes",
          value: 4,
          peak: 5,
          configRevision: { deploymentRevision: "contract", overrideRevision: "0" }
        });
      }
    }).pipe(
      Effect.provide(
        Fixtures.layer(
          {
            "files.stage": {
              kind: "read",
              transport: "bytes-put",
              run: () => Effect.die("Oversized staging must never reach the file handler.")
            }
          },
          { "files.stage.bytes": 4 },
          events.layer
        )
      )
    );
  })
);
