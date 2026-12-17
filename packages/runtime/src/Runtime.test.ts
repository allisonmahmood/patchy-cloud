import { integrationRows } from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { PostgresQuery, PostgresRows, RuntimeFailure, WIRE_VERSION } from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import { PUBLIC_BASE_URL, signedInCookies } from "@patchy/auth/testing";
import * as Binding from "./Binding.js";
import * as Runtime from "./Runtime.js";
import * as RuntimeLog from "./RuntimeLog.js";
import * as Fixtures from "./test/fixtures.js";
import { me } from "./me.js";

const decodeFailure = Schema.decodeUnknownSync(RuntimeFailure);
const envelope = (op: string, args: unknown = {}) => ({
  patchId: Fixtures.patchId,
  versionId: Fixtures.versionId,
  principal: { userId: DEV_SEED.userId },
  wire: WIRE_VERSION,
  op,
  args
});
const authenticatedHeaders = () => ({
  ...Fixtures.headers({ userId: DEV_SEED.userId }),
  cookie: signedInCookies(),
  origin: PUBLIC_BASE_URL
});

it.effect("draining refuses new operations without cancelling already admitted work", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const runtime = yield* Runtime.Runtime;
      const api = yield* Fixtures.client;
      const call = api.call({
        payload: envelope("tables.list", { table: "rows" }),
        headers: authenticatedHeaders(),
        responseMode: "response-only"
      });
      const running = yield* call.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* runtime.drain;
      const refused = yield* call;
      assert.strictEqual(refused.status, 503);
      assert.strictEqual(decodeFailure(yield* refused.json).code, "busy");
      yield* Deferred.succeed(finish, undefined);
      assert.strictEqual((yield* Fiber.join(running)).status, 200);
    }).pipe(
      Effect.provide(
        Fixtures.layer({
          "tables.list": {
            kind: "read",
            run: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({ rows: [], cursor: null })
              )
          }
        })
      )
    );
  })
);

const connectionId = (_args: unknown, binding: Binding.Binding["Service"]) => {
  const declaration = binding.manifest.uses.sales;
  return declaration?.kind === "postgres" ? declaration.id : null;
};
const queryText = (args: unknown) =>
  typeof args === "object" && args !== null && "sql" in args && typeof args.sql === "string"
    ? args.sql
    : undefined;

it.effect(
  "refuses a browser's integration call at every tier, logging trusted connection metadata",
  () =>
    Effect.gen(function* () {
      let executions = 0;
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const query = `SELECT $1 -- ${"é".repeat(5000)}`;
        const headers = authenticatedHeaders();
        const args = {
          connection: "sales",
          sql: query,
          params: ["parameter-secret"],
          shape: { result: { kind: "text" } }
        };
        for (const payload of [{ ...args, connectionId: "forged-connection" }, args]) {
          const response = yield* api.call({
            payload: envelope("postgres.query", payload),
            headers,
            responseMode: "response-only"
          });
          assert.strictEqual(response.status, 403);
          const refusal = decodeFailure(yield* response.json);
          assert.strictEqual(refusal.code, "server_required");
          const log = yield* RuntimeLog.RuntimeLog;
          const call = yield* log.find({
            companyId: DEV_SEED.companyId,
            correlationId: refusal.correlationId!
          });
          assert.strictEqual(call?.connectionId, "connection-runtime");
          assert.strictEqual(call?.userId, DEV_SEED.userId);
          assert.strictEqual(call?.versionId, Fixtures.versionId);
          assert.strictEqual(call?.outcomeCode, "server_required");
          assert.strictEqual(new TextEncoder().encode(call!.sql!).byteLength, 8191);
          assert.isTrue(query.startsWith(call!.sql!));
          assert.notInclude(JSON.stringify(call), "parameter-secret");
        }
        for (const cookie of [headers.cookie, `${headers.cookie}; extra=1`]) {
          const repeat = yield* api.call({
            payload: envelope("postgres.query", args),
            headers: { ...headers, cookie },
            responseMode: "response-only"
          });
          assert.strictEqual(repeat.status, 429);
          const early = decodeFailure(yield* repeat.json);
          assert.strictEqual(early.code, "rate_limited");
          assert.isUndefined(early.correlationId);
        }
        assert.strictEqual(executions, 0);
      }).pipe(
        Effect.provide(
          Fixtures.layer(
            {
              "postgres.query": Runtime.handler(
                {
                  kind: "integration",
                  access: "read",
                  argsLimitId: "runtime.postgres.bytes",
                  input: PostgresQuery,
                  output: PostgresRows,
                  connectionId,
                  sql: queryText
                },
                () =>
                  Effect.sync(() => {
                    executions++;
                    return { ok: true as const, rows: [] };
                  })
              )
            },
            { "runtime.calls.perMinute": 2 }
          )
        )
      );
    })
);

// The host gains operations a page must not call; until one is put on the page list on purpose,
// a forged call naming it is refused before its handler runs, whatever its kind and tier.
it.effect("refuses a page's call to a host operation that is not on the page list", () =>
  Effect.gen(function* () {
    let executions = 0;
    const added = (kind: "read" | "mutation") => ({
      kind,
      run: () =>
        Effect.sync(() => {
          executions++;
          return null;
        })
    });
    yield* Effect.gen(function* () {
      const api = yield* Fixtures.client;
      for (const versionId of [
        Fixtures.versionId,
        Fixtures.tier1VersionId,
        Fixtures.tier2VersionId,
        Fixtures.staleTier1VersionId
      ])
        // The last is in the wire contract and served by no handler here: a host that leaves an
        // operation out answers as one that serves it.
        for (const op of ["added.read", "added.write", "added.integration", "members.list"]) {
          const response = yield* api.call({
            payload: { ...envelope(op), versionId },
            headers: authenticatedHeaders(),
            responseMode: "response-only"
          });
          assert.strictEqual(response.status, 403, `${op} on ${versionId}`);
          assert.strictEqual(decodeFailure(yield* response.json).code, "server_required");
        }
      assert.strictEqual(executions, 0);
    }).pipe(
      Effect.provide(
        Fixtures.layer({
          me,
          "added.read": added("read"),
          "added.write": added("mutation"),
          "added.integration": {
            ...added("read"),
            kind: "integration",
            access: "read",
            argsLimitId: "runtime.postgres.bytes"
          }
        })
      )
    );
  })
);

// A name the host serves nowhere is no way around the call rate: it spends a call before it is
// refused, and a retained document still gets its own refusal first.
it.effect("meters a name the host serves nowhere, after the retained document's refusal", () =>
  Effect.gen(function* () {
    const api = yield* Fixtures.client;
    const call = (op: string, versionId: string) =>
      api.call({
        payload: { ...envelope(op), versionId },
        headers: authenticatedHeaders(),
        responseMode: "response-only"
      });
    const retained = yield* call("typo.call", Fixtures.staleTier1VersionId);
    assert.strictEqual(retained.status, 403);
    assert.strictEqual(decodeFailure(yield* retained.json).code, "server_required");
    // The retained version's refusal spent the first of this viewer's three calls.
    for (let attempt = 0; attempt < 2; attempt++) {
      const unknown = yield* call("typo.call", Fixtures.versionId);
      assert.strictEqual(unknown.status, 400);
      assert.strictEqual(decodeFailure(yield* unknown.json).code, "invalid_request");
    }
    const next = yield* call("me", Fixtures.versionId);
    assert.strictEqual(next.status, 429);
    assert.strictEqual(decodeFailure(yield* next.json).code, "rate_limited");
  }).pipe(Effect.provide(Fixtures.layer(undefined, { "runtime.calls.perMinute": 3 })))
);

// A made-up name is unknown whatever it resembles: an integration's or a primitive's prefix
// earns it no other answer, and neither does a key every object inherits.
it.effect("answers a made-up name as unknown on either tier, and meters it", () =>
  Effect.gen(function* () {
    const api = yield* Fixtures.client;
    const call = (op: string, versionId: string) =>
      api.call({
        payload: { ...envelope(op), versionId },
        headers: authenticatedHeaders(),
        responseMode: "response-only"
      });
    for (const [op, versionId] of [
      ["postgres.nope", Fixtures.tier1VersionId],
      ["tables.nope", Fixtures.tier2VersionId],
      ["toString", Fixtures.tier2VersionId]
    ] as const) {
      const unknown = yield* call(op, versionId);
      assert.strictEqual(unknown.status, 400, op);
      assert.strictEqual(decodeFailure(yield* unknown.json).code, "invalid_request");
    }
    // Those three were the minute's three calls.
    const next = yield* call("me", Fixtures.tier1VersionId);
    assert.strictEqual(next.status, 429);
  }).pipe(Effect.provide(Fixtures.layer(undefined, { "runtime.calls.perMinute": 3 })))
);

it.effect(
  "attributes integration origin, principal and size denials without trusting the envelope identity",
  () =>
    Effect.gen(function* () {
      let executions = 0;
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const args = {
          connection: "sales",
          sql: "SELECT $1",
          params: ["secret"],
          shape: { result: { kind: "text" } }
        };
        for (const [payload, headers, code] of [
          [
            envelope("postgres.query", args),
            { ...authenticatedHeaders(), origin: `${PUBLIC_BASE_URL}/` },
            "access_denied"
          ],
          [
            { ...envelope("postgres.query", args), principal: { userId: "forged" } },
            { ...authenticatedHeaders(), "x-patchy-principal": '{"userId":"forged"}' },
            "principal_changed"
          ],
          [
            envelope("postgres.query", { ...args, params: ["x".repeat(256 * 1024)] }),
            authenticatedHeaders(),
            "too_large"
          ]
        ] as const) {
          const response = yield* api.call({ payload, headers, responseMode: "response-only" });
          const refusal = decodeFailure(yield* response.json);
          assert.strictEqual(refusal.code, code);
          const log = yield* RuntimeLog.RuntimeLog;
          const call = yield* log.find({
            companyId: DEV_SEED.companyId,
            correlationId: refusal.correlationId!
          });
          assert.strictEqual(call?.connectionId, "connection-runtime");
          assert.strictEqual(call?.userId, DEV_SEED.userId);
          assert.strictEqual(call?.companyId, DEV_SEED.companyId);
          assert.strictEqual(call?.outcome, "failure");
          assert.strictEqual(call?.outcomeCode, code);
          assert.strictEqual(call?.sql, "SELECT $1");
        }
        assert.strictEqual(executions, 0);
      }).pipe(
        Effect.provide(
          Fixtures.layer({
            "postgres.query": Runtime.handler(
              {
                kind: "integration",
                access: "read",
                argsLimitId: "runtime.postgres.bytes",
                input: PostgresQuery,
                output: PostgresRows,
                connectionId,
                sql: queryText
              },
              () =>
                Effect.sync(() => {
                  executions++;
                  return { ok: true as const, rows: [] };
                })
            )
          })
        )
      );
    })
);
it.effect(
  "a mutation refuses wrong origins before execution and uses only the admitted binding",
  () =>
    Effect.gen(function* () {
      const api = yield* Fixtures.client;
      const payload = envelope("tables.insert", { companyId: "forged", correlationId: "forged" });
      for (const origin of [undefined, "null", "https://foreign.example", `${PUBLIC_BASE_URL}/`]) {
        const response = yield* api.call({
          payload,
          headers: {
            ...Fixtures.headers({ userId: DEV_SEED.userId }),
            cookie: signedInCookies(),
            ...(origin === undefined ? {} : { origin })
          },
          responseMode: "response-only"
        });
        assert.include(yield* response.json, { code: "access_denied" });
      }
      const runtime = yield* Runtime.Runtime;
      const result = yield* runtime.call(payload).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`${PUBLIC_BASE_URL}/api/runtime/call`, {
              method: "POST",
              headers: authenticatedHeaders()
            })
          )
        )
      );
      assert.deepInclude(result, {
        companyId: DEV_SEED.companyId,
        userId: DEV_SEED.userId,
        patchId: Fixtures.patchId,
        versionId: Fixtures.versionId
      });
    }).pipe(
      Effect.provide(
        Fixtures.layer({
          me,
          "tables.insert": {
            kind: "mutation",
            run: () =>
              Effect.map(Binding.Binding, (binding) => ({
                companyId: binding.companyId,
                userId: binding.principal?.userId,
                patchId: binding.patchId,
                versionId: binding.versionId
              }))
          }
        })
      )
    )
);

it.effect("a failing handler's HTTP correlation finds the attributed failure row", () =>
  Effect.gen(function* () {
    const api = yield* Fixtures.client;
    const response = yield* api.call({
      payload: envelope("tables.insert"),
      headers: authenticatedHeaders(),
      responseMode: "response-only"
    });
    const failure = decodeFailure(yield* response.json);
    assert.strictEqual(failure.code, "too_large");
    assert.include(failure, { scope: "viewer", limitId: "runtime.row.bytes", value: 1024 });
    assert.notProperty(failure, "retryAfter");
    assert.strictEqual(response.status, 413);
    assert.include(failure.error, "1024");
    assert.isDefined(failure.correlationId);
    const log = yield* RuntimeLog.RuntimeLog;
    const row = yield* log.find({
      companyId: DEV_SEED.companyId,
      correlationId: failure.correlationId!
    });
    assert.strictEqual(row?.outcome, "failure");
    assert.strictEqual(row?.userId, DEV_SEED.userId);
    assert.strictEqual(row?.patchId, Fixtures.patchId);
    // In-process consumers can still recover the original domain error by tag.
    const runtime = yield* Runtime.Runtime;
    const maxBytes = yield* runtime.call(envelope("tables.insert")).pipe(
      Effect.catchTags({ TooLarge: (error) => Effect.succeed(error.maxBytes) }),
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`${PUBLIC_BASE_URL}/api/runtime/call`, {
            method: "POST",
            headers: authenticatedHeaders()
          })
        )
      )
    );
    assert.strictEqual(maxBytes, 1024);
  }).pipe(
    Effect.provide(
      Fixtures.layer({
        me,
        "tables.insert": {
          kind: "mutation",
          run: () => new Runtime.TooLarge({ maxBytes: 1024, limitId: "runtime.row.bytes" })
        }
      })
    )
  )
);

for (const row of [
  {
    subject: "a mutation",
    op: "tables.insert",
    args: {},
    limitId: "runtime.mutation.deadline",
    deadlineMs: 5_000,
    connectionId: null,
    handlers: (hang: Effect.Effect<never, never, Binding.Binding>) => ({
      me,
      "tables.insert": { kind: "mutation", run: () => hang } satisfies Runtime.Handler
    }),
    limits: { "runtime.mutation.deadline": 5_000 }
  }
]) {
  it.effect(
    `times out ${row.subject} at its deadline and interrupts it before logging the correlated failure`,
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<Binding.Binding["Service"]>();
        const released = yield* Deferred.make<void>();
        const hang = Effect.gen(function* () {
          yield* Deferred.succeed(entered, yield* Binding.Binding);
          return yield* Effect.never;
        }).pipe(Effect.ensuring(Deferred.succeed(released, undefined)));
        yield* Effect.gen(function* () {
          const api = yield* Fixtures.client;
          const fiber = yield* api
            .call({
              payload: envelope(row.op, row.args),
              headers: authenticatedHeaders(),
              responseMode: "response-only"
            })
            .pipe(Effect.forkChild);
          const binding = yield* Deferred.await(entered);
          const log = yield* RuntimeLog.RuntimeLog;
          const lookup = { companyId: DEV_SEED.companyId, correlationId: binding.correlationId };
          yield* TestClock.adjust(row.deadlineMs - 1);
          assert.strictEqual((yield* log.find(lookup))?.outcome, "pending");
          assert.isFalse(yield* Deferred.isDone(released));
          yield* TestClock.adjust(1);
          const response = yield* Fiber.join(fiber);
          const failure = decodeFailure(yield* response.json);
          assert.strictEqual(response.status, 504);
          assert.strictEqual(failure.code, "timeout");
          assert.include(failure, {
            scope: "viewer",
            limitId: row.limitId,
            value: row.deadlineMs
          });
          assert.notProperty(failure, "retryAfter");
          assert.isUndefined(response.headers["retry-after"]);
          assert.strictEqual(failure.correlationId, binding.correlationId);
          assert.isTrue(yield* Deferred.isDone(released));
          const call = yield* log.find(lookup);
          assert.strictEqual(call?.outcome, "failure");
          assert.strictEqual(call?.outcomeCode, "timeout");
          assert.strictEqual(call?.connectionId, row.connectionId);
          assert.strictEqual(call?.deadlineMs, row.deadlineMs);
          assert.strictEqual(call?.durationMs, row.deadlineMs);
        }).pipe(Effect.provide(Fixtures.layer(row.handlers(hang), row.limits)));
      })
  );
}

it.effect(
  "a never-returning handler is logged pending before execution and remains unknown after interruption",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<Binding.Binding["Service"]>();
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const fiber = yield* api
          .call({
            payload: envelope("tables.insert"),
            headers: authenticatedHeaders(),
            responseMode: "response-only"
          })
          .pipe(Effect.forkChild);
        const binding = yield* Deferred.await(entered);
        const log = yield* RuntimeLog.RuntimeLog;
        const lookup = { companyId: DEV_SEED.companyId, correlationId: binding.correlationId };
        assert.strictEqual((yield* log.find(lookup))?.outcome, "pending");
        yield* Fiber.interrupt(fiber);
        assert.strictEqual((yield* log.find(lookup))?.outcome, "pending");
        yield* TestClock.adjust(30_001);
        assert.strictEqual((yield* log.find(lookup))?.outcome, "unknown");
      }).pipe(
        Effect.provide(
          Fixtures.layer({
            me,
            "tables.insert": {
              kind: "mutation",
              run: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(entered, yield* Binding.Binding);
                  return yield* Effect.never;
                })
            }
          })
        )
      );
    })
);

it.effect("operation body bounds count UTF-8 bytes and allow only the operation's own cap", () =>
  Effect.gen(function* () {
    const api = yield* Fixtures.client;
    for (const [op, length, limitId, value] of [
      ["me", 64 * 1024, "runtime.call.bytes", 64 * 1024],
      ["tables.insert", 64 * 1024, undefined, undefined],
      ["tables.insert", 1100 * 1024, "runtime.row.bytes", 1088 * 1024],
      ["tables.insertMany", 1100 * 1024, undefined, undefined],
      ["tables.insertMany", 9 * 1024 * 1024, "runtime.batch.bytes", 8256 * 1024],
      ["postgres.query", 256 * 1024, "runtime.postgres.bytes", 256 * 1024],
      ["postgres.unknown", 256 * 1024, "runtime.call.bytes", 64 * 1024]
    ] as const) {
      const response = yield* api.call({
        payload: envelope(op, { text: "é".repeat(Math.ceil(length / 2)) }),
        headers: authenticatedHeaders(),
        responseMode: "response-only"
      });
      if (limitId === undefined) {
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(yield* response.json, { ok: true, value: null });
      } else {
        assert.strictEqual(response.status, 413);
        const failure = decodeFailure(yield* response.json);
        assert.include(failure, { code: "too_large", scope: "viewer", limitId, value });
        assert.notProperty(failure, "retryAfter");
      }
    }
  }).pipe(
    Effect.provide(
      Fixtures.layer({
        me,
        "tables.insert": { kind: "mutation", run: () => Effect.succeed(null) },
        "tables.insertMany": { kind: "mutation", run: () => Effect.succeed(null) },
        "postgres.query": {
          kind: "integration",
          access: "read",
          argsLimitId: "runtime.postgres.bytes",
          run: () => Effect.succeed(null)
        }
      })
    )
  )
);

it.effect("a single-row cap above the batch and postgres caps still admits the row", () =>
  Effect.gen(function* () {
    const api = yield* Fixtures.client;
    const response = yield* api.call({
      payload: envelope("tables.insert", { text: "é".repeat(600) }),
      headers: authenticatedHeaders(),
      responseMode: "response-only"
    });
    assert.strictEqual(response.status, 200);
  }).pipe(
    Effect.provide(
      Fixtures.layer(
        { me, "tables.insert": { kind: "mutation", run: () => Effect.succeed(null) } },
        {
          "runtime.row.bytes": 2048,
          "runtime.batch.bytes": 512,
          "runtime.call.bytes": 512,
          "runtime.postgres.bytes": 512,
          "runtime.posthog.bytes": 512,
          "runtime.pidgeon.bytes": 512,
          "runtime.attio.bytes": 512
        }
      )
    )
  )
);

it.effect("public calls refuse unknown operations before even malformed principal checks", () =>
  Effect.gen(function* () {
    const api = yield* Fixtures.client;
    for (const op of ["tables.insert", "constructor", "__proto__"]) {
      const response = yield* api.call({
        payload: { ...envelope(op), versionId: Fixtures.publicVersionId, principal: "malformed" },
        headers: { ...authenticatedHeaders(), "x-patchy-principal": "malformed" },
        responseMode: "response-only"
      });
      assert.include(yield* response.json, { code: "not_available_on_public" });
      assert.notProperty(yield* response.json, "correlationId");
    }
    const response = yield* api.call({
      payload: envelope("constructor"),
      headers: authenticatedHeaders(),
      responseMode: "response-only"
    });
    assert.include(yield* response.json, { code: "invalid_request" });
  }).pipe(Effect.provide(Fixtures.layer()))
);

it.effect(
  "a failed log insert prevents execution and does not advertise a missing correlation",
  () =>
    Effect.gen(function* () {
      let executed = false;
      const rejectedLog = Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE runtime_calls ADD CONSTRAINT reject_insert CHECK (false)`;
        })
      ).pipe(
        Layer.provideMerge(
          Fixtures.layer({
            me,
            "tables.insert": {
              kind: "mutation",
              run: () => {
                executed = true;
                return Effect.succeed(true);
              }
            }
          })
        )
      );
      yield* Effect.gen(function* () {
        const api = yield* Fixtures.client;
        const response = yield* api.call({
          payload: envelope("tables.insert"),
          headers: authenticatedHeaders(),
          responseMode: "response-only"
        });
        assert.strictEqual(response.status, 503);
        assert.include(yield* response.json, { code: "source_unavailable" });
        assert.notProperty(yield* response.json, "correlationId");
        assert.isFalse(executed);
      }).pipe(Effect.provide(rejectedLog));
    })
);

it.effect(
  "capability errors and safe mutation metadata cross the central runtime log boundary",
  () =>
    Effect.gen(function* () {
      const api = yield* Fixtures.client;
      const failed = yield* api.call({
        payload: envelope("tables.update"),
        headers: authenticatedHeaders(),
        responseMode: "response-only"
      });
      const refusal = decodeFailure(yield* failed.json);
      assert.strictEqual(failed.status, 404);
      assert.strictEqual(refusal.code, "row_not_found");
      const log = yield* RuntimeLog.RuntimeLog;
      const failureRow = yield* log.find({
        companyId: DEV_SEED.companyId,
        correlationId: refusal.correlationId!
      });
      assert.strictEqual(failureRow?.outcome, "failure");
      assert.strictEqual(failureRow?.resource, "notes");
      const succeeded = yield* api.call({
        payload: envelope("tables.insertMany"),
        headers: authenticatedHeaders(),
        responseMode: "response-only"
      });
      assert.strictEqual(succeeded.status, 200);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        resource: string;
        row_count: number;
        outcome: string;
      }>`SELECT resource, row_count, outcome FROM runtime_calls WHERE op = 'tables.insertMany'`;
      assert.deepStrictEqual(rows, [{ resource: "notes", row_count: 2, outcome: "success" }]);
    }).pipe(
      Effect.provide(
        Fixtures.layer({
          me,
          "tables.update": {
            kind: "mutation",
            resource: () => "notes",
            run: () =>
              Effect.fail({
                code: "row_not_found",
                status: 404,
                message: "Row not found in notes."
              } satisfies Runtime.OperationError)
          },
          "tables.insertMany": {
            kind: "mutation",
            resource: () => "notes",
            rowCount: (value) => (Array.isArray(value) ? value.length : null),
            run: () => Effect.succeed([{ id: "a" }, { id: "b" }])
          }
        })
      )
    )
);

it.effect("raw uploads read bytes only after admission and a pending mutation log", () =>
  Effect.gen(function* () {
    const runtime = yield* Runtime.Runtime;
    const sql = yield* SqlClient.SqlClient;
    let reads = 0;
    const readBytes = Effect.gen(function* () {
      reads++;
      assert.deepStrictEqual(yield* sql`SELECT op, resource, outcome FROM runtime_calls`, [
        {
          op: "files.put",
          resource: "docs/data.bin",
          outcome: "pending"
        }
      ]);
      return new Uint8Array([0, 255]);
    }).pipe(Effect.orDie);
    const input = envelope("files.put", {
      store: "docs",
      name: "data.bin",
      contentType: "application/octet-stream"
    });
    const denied = yield* runtime.putFile(input, readBytes).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`${PUBLIC_BASE_URL}/api/runtime/files`, {
            method: "PUT",
            headers: { ...authenticatedHeaders(), origin: "https://foreign.invalid" }
          })
        )
      ),
      Effect.flip
    );
    assert.strictEqual(denied.code, "access_denied");
    assert.strictEqual(reads, 0);
    yield* runtime.putFile(input, readBytes).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`${PUBLIC_BASE_URL}/api/runtime/files`, {
            method: "PUT",
            headers: authenticatedHeaders()
          })
        )
      )
    );
    assert.strictEqual(reads, 1);
    assert.deepStrictEqual(yield* sql`SELECT op, resource, outcome FROM runtime_calls`, [
      {
        op: "files.put",
        resource: "docs/data.bin",
        outcome: "success"
      }
    ]);
  }).pipe(
    Effect.provide(
      Fixtures.layer({
        "files.put": {
          kind: "mutation",
          transport: "bytes-put",
          resource: () => "docs/data.bin",
          run: (_args, bytes) =>
            Effect.sync(() => {
              assert.deepStrictEqual(bytes, new Uint8Array([0, 255]));
              return null;
            })
        }
      })
    )
  )
);

it.effect("every integration's host size refusal names its wire row's limit", () => {
  const rows = [...new Map(integrationRows.map((row) => [row.argsLimitId, row])).values()];
  return Effect.gen(function* () {
    const api = yield* Fixtures.client;
    for (const row of rows) {
      const response = yield* api.call({
        payload: envelope(row.op, { padding: "x".repeat(registry[row.argsLimitId].default + 1) }),
        headers: authenticatedHeaders(),
        responseMode: "response-only"
      });
      assert.strictEqual(response.status, 413);
      assert.include(decodeFailure(yield* response.json), {
        code: "too_large",
        limitId: row.argsLimitId
      });
    }
  }).pipe(
    Effect.provide(
      Fixtures.layer(
        Object.fromEntries(
          rows.map((row) => [
            row.op,
            {
              kind: "integration" as const,
              access: row.access,
              argsLimitId: row.argsLimitId,
              run: () => Effect.die("An oversized operation must never run")
            }
          ])
        )
      )
    )
  );
});
