import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { RuntimeGroup, runtimeOperations, WIRE_VERSION } from "@patchy/api";
import {
  PUBLIC_BASE_URL,
  plainHttpPageRequests,
  signedInCookies,
  signSession
} from "@patchy/auth/testing";
import { DEV_SEED } from "@patchy/auth/seed";
import { Limits } from "@patchy/limits";
import { client, headers, patchId, versionId, publicVersionId } from "./test/fixtures.js";
import * as Fixtures from "./test/fixtures.js";
import { me } from "./me.js";
import { stalledUpload } from "../../../test/socket.js";
import * as Runtime from "./Runtime.js";

it.layer(Fixtures.layer())("runtime HTTP admission", (it) => {
  it.effect(
    "public me returns null without a session and never acts as a signed-in principal",
    () =>
      Effect.gen(function* () {
        const api = yield* client;
        for (const cookie of [undefined, signedInCookies()]) {
          const response = yield* api.call({
            payload: {
              patchId,
              versionId: publicVersionId,
              principal: { userId: "another-user" },
              wire: WIRE_VERSION,
              op: "me",
              args: {}
            },
            headers: {
              ...headers({ userId: "another-user" }),
              ...(cookie === undefined ? {} : { cookie })
            },
            responseMode: "response-only"
          });
          assert.strictEqual(response.status, 200);
          assert.deepStrictEqual(yield* response.json, { ok: true, value: null });
          assert.strictEqual(response.headers["cache-control"], "no-store");
        }
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(yield* sql`SELECT id FROM runtime_calls`, []);
      })
  );

  it.effect(
    "company me requires a session and binds the active viewer rather than the patch owner",
    () =>
      Effect.gen(function* () {
        const api = yield* client;
        const payload = {
          patchId,
          versionId,
          principal: null,
          wire: WIRE_VERSION,
          op: "me" as const,
          args: {}
        };
        const absent = yield* api.call({
          payload,
          headers: headers(),
          responseMode: "response-only"
        });
        assert.include(yield* absent.json, { code: "session_expired" });
        assert.strictEqual(absent.status, 401);
        const expired = yield* api.call({
          payload,
          headers: { ...headers(), cookie: signedInCookies(signSession({ exp: 1 })) },
          responseMode: "response-only"
        });
        assert.include(yield* expired.json, { code: "session_expired" });
        assert.strictEqual(expired.status, 401);
        const response = yield* api.call({
          payload,
          headers: { ...headers(), cookie: signedInCookies() },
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
        const changed = yield* api.call({
          payload: { ...payload, principal: { userId: "changed" } },
          headers: { ...headers({ userId: "changed" }), cookie: signedInCookies() },
          responseMode: "response-only"
        });
        assert.include(yield* changed.json, { code: "principal_changed" });
        assert.strictEqual(changed.status, 409);
        const mismatched = yield* api.call({
          payload,
          headers: { ...headers({ userId: DEV_SEED.userId }), cookie: signedInCookies() },
          responseMode: "response-only"
        });
        assert.include(yield* mismatched.json, { code: "invalid_request" });
        assert.strictEqual(mismatched.status, 400);
        const nullMutation = yield* api.call({
          payload: { ...payload, op: "tables.insert" },
          headers: { ...headers(), cookie: signedInCookies() },
          responseMode: "response-only"
        });
        assert.strictEqual(nullMutation.status, 409);
        assert.include(yield* nullMutation.json, { code: "principal_changed" });
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(yield* sql`SELECT id FROM runtime_calls`, []);
      })
  );

  it.effect(
    "requires both custom headers, matching envelope values, a supported wire and no bearer",
    () =>
      Effect.gen(function* () {
        const api = yield* client;
        const payload = {
          patchId,
          versionId: publicVersionId,
          principal: null,
          wire: WIRE_VERSION,
          op: "me" as const,
          args: {}
        };
        for (const [extra, code] of [
          [{ "x-patchy-principal": "null" }, "invalid_request"],
          [{ "x-patchy-wire": "1" }, "invalid_request"],
          [{ ...headers(), authorization: "Bearer patchy-dev-token" }, "access_denied"]
        ] as const) {
          const response = yield* api.call({
            payload,
            headers: extra,
            responseMode: "response-only"
          });
          assert.include(yield* response.json, { code });
          assert.strictEqual(response.status, code === "access_denied" ? 403 : 400);
        }
        const wire = yield* api.call({
          payload: { ...payload, wire: 2 },
          headers: { ...headers(), "x-patchy-wire": "2" },
          responseMode: "response-only"
        });
        assert.include(yield* wire.json, { code: "shell_outdated" });
        assert.strictEqual(wire.status, 409);
      })
  );

  it.effect(
    "file reads require same-origin fetch metadata and public refusals precede principal checks",
    () =>
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const params = {
          patchId,
          versionId: publicVersionId,
          store: "images",
          name: "folder/photo.png"
        };
        // Without fetch metadata the request's principal doesn't stand in for it here.
        for (const site of [undefined, "cross-site", "same-origin"]) {
          const response = yield* http.get(Fixtures.fileUrl(params), {
            headers: {
              ...headers({ userId: "changed" }),
              cookie: signedInCookies(),
              ...(site === undefined ? {} : { "sec-fetch-site": site })
            }
          });
          assert.include(yield* response.json, {
            code: site === "same-origin" ? "not_available_on_public" : "access_denied"
          });
          assert.strictEqual(response.status, 403);
          assert.strictEqual(response.headers["cache-control"], "no-store");
        }
        const nullPrincipal = yield* http.get(Fixtures.fileUrl({ ...params, versionId }), {
          headers: { ...headers(), cookie: signedInCookies(), "sec-fetch-site": "same-origin" }
        });
        assert.include(yield* nullPrincipal.json, { code: "principal_changed" });
        assert.strictEqual(nullPrincipal.status, 409);
        const admitted = yield* http.get(Fixtures.fileUrl({ ...params, versionId }), {
          headers: {
            ...headers({ userId: DEV_SEED.userId }),
            cookie: signedInCookies(),
            "sec-fetch-site": "same-origin"
          }
        });
        assert.include(yield* admitted.json, { code: "invalid_request" });
        assert.strictEqual(admitted.status, 400);
      }).pipe(Effect.provide(Fixtures.socket))
  );

  it.effect("PUT requires the exact shell Origin, never a fetch-metadata fallback", () =>
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const url = Fixtures.fileUrl({
        patchId,
        versionId: publicVersionId,
        store: "images",
        name: "a.png"
      });
      for (const origin of [undefined, "null", "https://evil.example", PUBLIC_BASE_URL]) {
        const response = yield* http.put(url, {
          body: HttpBody.uint8Array(new Uint8Array([1])),
          headers: {
            ...headers(),
            "sec-fetch-site": "same-origin",
            ...(origin === undefined ? {} : { origin })
          }
        });
        assert.include(yield* response.json, {
          code: origin === PUBLIC_BASE_URL ? "not_available_on_public" : "access_denied"
        });
        assert.strictEqual(response.status, 403);
      }
    }).pipe(Effect.provide(Fixtures.socket))
  );

  it.effect(
    "refuses unavailable patches, foreign or unregistered viewers and oversized me calls",
    () =>
      Effect.gen(function* () {
        const api = yield* client;
        const payload = {
          patchId,
          versionId,
          principal: null,
          wire: WIRE_VERSION,
          op: "me" as const,
          args: {}
        };
        const missing = yield* api.call({
          payload: { ...payload, patchId: "unknownpatch" },
          headers: headers(),
          responseMode: "response-only"
        });
        assert.include(yield* missing.json, { code: "access_denied" });
        assert.strictEqual(missing.status, 403);
        const missingVersion = yield* api.call({
          payload: { ...payload, versionId: "ver_cccccccccccccccccccccccc" },
          headers: { ...headers(), cookie: signedInCookies() },
          responseMode: "response-only"
        });
        assert.strictEqual(missingVersion.status, 403);
        assert.include(yield* missingVersion.json, { code: "access_denied" });
        const unregistered = yield* api.call({
          payload,
          headers: { ...headers(), cookie: signedInCookies(signSession({ sub: "unknown-user" })) },
          responseMode: "response-only"
        });
        assert.include(yield* unregistered.json, { code: "access_denied" });
        assert.strictEqual(unregistered.status, 403);
        const large = yield* api.call({
          payload,
          headers: { ...headers(), "content-length": String(9 * 1024 * 1024) },
          responseMode: "response-only"
        });
        assert.include(yield* large.json, {
          code: "too_large",
          scope: "viewer",
          limitId: "runtime.batch.bytes",
          value: 8256 * 1024
        });
        assert.strictEqual(large.status, 413);
      })
  );
});

it.effect("host tracked-key saturation does not masquerade as a viewer call-rate refusal", () =>
  Effect.gen(function* () {
    const api = yield* client;
    const send = (patch: string) =>
      api.call({
        payload: {
          patchId: patch,
          versionId,
          principal: null,
          wire: WIRE_VERSION,
          op: "me",
          args: {}
        },
        headers: { ...headers(), cookie: signedInCookies() },
        responseMode: "response-only"
      });
    assert.strictEqual((yield* send(patchId)).status, 200);
    const limits = yield* Limits.Limits;
    for (let i = 1; i < Limits.MAX_TRACKED_KEYS; i++) {
      yield* limits.consume({ key: `capacity-${i}`, limit: 1, window: "1 minute" });
    }
    const response = yield* send("secondpatch1");
    assert.strictEqual(response.status, 429);
    assert.include(yield* response.json, {
      code: "rate_limited",
      scope: "host",
      limitId: "rate.trackedKeys",
      value: 10_000,
      retryAfter: Number(response.headers["retry-after"])
    });
    assert.isAbove(Number(response.headers["retry-after"]), 0);
    assert.strictEqual((yield* send(patchId)).status, 200);
    yield* TestClock.adjust("1 minute");
    assert.strictEqual((yield* send("secondpatch1")).status, 200);
  }).pipe(Effect.provide(Fixtures.layer(undefined, { "runtime.calls.perMinute": 300 })))
);

it.effect("unsafe capability timeouts and unknown outcomes never advertise retry timing", () =>
  Effect.gen(function* () {
    const api = yield* client;
    for (const [op, code] of [
      ["tables.insert", "timeout"],
      ["tables.delete", "unknown_outcome"]
    ] as const) {
      const response = yield* api.call({
        payload: {
          patchId,
          versionId,
          principal: { userId: DEV_SEED.userId },
          wire: WIRE_VERSION,
          op,
          args: {}
        },
        headers: {
          ...headers({ userId: DEV_SEED.userId }),
          cookie: signedInCookies(),
          origin: PUBLIC_BASE_URL
        },
        responseMode: "response-only"
      });
      assert.strictEqual(response.status, code === "timeout" ? 504 : 503);
      const body = yield* response.json;
      assert.include(body, { code });
      assert.notProperty(body, "retryAfter");
      assert.isUndefined(response.headers["retry-after"]);
      if (code === "timeout")
        assert.include(body, {
          scope: "viewer",
          limitId: "runtime.mutation.deadline",
          value: 30_000
        });
    }
  }).pipe(
    Effect.provide(
      Fixtures.layer({
        "tables.insert": {
          kind: "mutation",
          run: () =>
            Effect.fail(
              Object.assign(
                new Runtime.Timeout({ deadlineMs: 30_000, limitId: "runtime.mutation.deadline" }),
                { retryAfterSeconds: 12 }
              )
            )
        },
        "tables.delete": {
          kind: "mutation",
          run: () =>
            Effect.fail({
              code: "unknown_outcome",
              status: 503,
              message: "The source outcome is unknown.",
              retryAfterSeconds: 12
            } satisfies Runtime.OperationError)
        }
      })
    )
  )
);

it.effect(
  "company admission refuses foreign and deactivated viewers but admits an active member",
  () =>
    Effect.gen(function* () {
      const api = yield* client;
      for (const sub of ["user_other", "user_inactive"]) {
        const response = yield* api.call({
          payload: { patchId, versionId, principal: null, wire: WIRE_VERSION, op: "me", args: {} },
          headers: {
            ...headers(),
            cookie: signedInCookies(signSession({ sub, email: `${sub.slice(5)}@patchy.local` }))
          },
          responseMode: "response-only"
        });
        assert.include(yield* response.json, { code: "access_denied" });
        assert.strictEqual(response.status, 403);
      }
      const response = yield* api.call({
        payload: {
          patchId,
          versionId,
          principal: { userId: "usr_member" },
          wire: WIRE_VERSION,
          op: "me",
          args: {}
        },
        headers: {
          ...headers({ userId: "usr_member" }),
          cookie: signedInCookies(
            signSession({ sub: "user_member", name: "Member", email: "member@patchy.local" })
          )
        },
        responseMode: "response-only"
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(yield* response.json, {
        ok: true,
        value: {
          user: { id: "usr_member", name: "Member", email: "member@patchy.local" },
          company: {
            id: DEV_SEED.companyId,
            handle: DEV_SEED.companyHandle,
            name: DEV_SEED.companyName
          },
          admin: false
        }
      });
    }).pipe(Effect.provide(Fixtures.layer()))
);

it.effect("reserved PUT enforces browser headers and its viewer limit before refusal", () =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const url = Fixtures.fileUrl({ patchId, versionId, store: "images", name: "a.png" });
    const required = headers({ userId: DEV_SEED.userId });
    const authenticated = { cookie: signedInCookies(), origin: PUBLIC_BASE_URL };
    for (const [custom, status, code] of [
      [{ "x-patchy-wire": required["x-patchy-wire"] }, 400, "invalid_request"],
      [{ "x-patchy-principal": required["x-patchy-principal"] }, 400, "invalid_request"],
      [{ ...required, "x-patchy-wire": "1.5" }, 400, "invalid_request"],
      [{ ...required, authorization: "Bearer patchy-dev-token" }, 403, "access_denied"]
    ] as const) {
      const response = yield* http.put(url, {
        body: HttpBody.uint8Array(new Uint8Array([1])),
        headers: { ...authenticated, ...custom }
      });
      assert.strictEqual(response.status, status);
      assert.include(yield* response.json, { code });
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = yield* http.put(url, {
        body: HttpBody.uint8Array(new Uint8Array([1])),
        headers: { ...authenticated, ...required }
      });
      assert.strictEqual(response.status, attempt < 3 ? 400 : 429);
      assert.include(yield* response.json, {
        code: attempt < 3 ? "invalid_request" : "rate_limited"
      });
      assert.notProperty(yield* response.json, "correlationId");
      if (attempt === 3) assert.isAbove(Number(response.headers["retry-after"]), 0);
    }
  }).pipe(Effect.provide(Fixtures.socket), Effect.provide(Fixtures.layer()))
);

it.effect("a size refusal answers 413, then closes a connection whose body never finishes", () =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    if (server.address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    const { port } = server.address;
    const runtime = yield* Runtime.Runtime;
    const fields = (values: Readonly<Record<string, string>>) =>
      Object.entries(values)
        .map(([name, value]) => `${name}: ${value}`)
        .join("\n");
    const call = `POST /api/runtime/call HTTP/1.1\nhost: 127.0.0.1\ncontent-type: application/json`;
    const stage = `PUT /api/runtime/staged-files/${patchId}/${Fixtures.tier2VersionId} HTTP/1.1\n${fields(
      {
        host: "127.0.0.1",
        ...headers({ userId: DEV_SEED.userId }),
        cookie: signedInCookies(),
        origin: PUBLIC_BASE_URL,
        "content-type": "image/png"
      }
    )}`;
    // Past each cap by less than the 256 KiB Effect's server would read on its own before closing.
    for (const [head, body] of [
      [call, { chunked: runtime.maxCallBytes + 1_024 }],
      [stage, { chunked: 64 }],
      [stage, { declared: 64 }]
    ] as const) {
      const answer = yield* Effect.promise(() => stalledUpload(port, head, body));
      assert.strictEqual(answer.status, 413, `${head.split("\n")[0]} ${JSON.stringify(body)}`);
      assert.isDefined(answer.closedAfterMs, `${head.split("\n")[0]} ${JSON.stringify(body)}`);
    }
  }).pipe(
    Effect.provide(Fixtures.socket),
    Effect.provide(
      Fixtures.layer(
        {
          me,
          "files.stage": {
            kind: "read",
            transport: "bytes-put",
            run: () => Effect.die("An oversized stage must not reach its handler.")
          }
        },
        { "files.stage.bytes": 4 }
      )
    )
  )
);

it.effect("the HTTP success boundary refuses a handler value that is not JSON", () =>
  Effect.gen(function* () {
    const api = yield* client;
    const response = yield* api.call({
      payload: {
        patchId,
        versionId,
        principal: null,
        wire: WIRE_VERSION,
        op: "me",
        args: {}
      },
      headers: { ...headers(), cookie: signedInCookies() },
      responseMode: "response-only"
    });
    assert.strictEqual(response.status, 503);
    assert.include(yield* response.json, { code: "source_unavailable" });
    assert.notProperty(yield* response.json, "correlationId");
  }).pipe(Effect.provide(Fixtures.layer({ me: { ...me, run: () => Effect.succeed(1n) } })))
);

const row = {
  id: "row-1",
  createdAt: "2026-09-21T00:00:00.000Z",
  updatedAt: "2026-09-21T00:00:00.000Z",
  ok: true,
  rows: [{ label: "ordinary nested value" }],
  title: "Snapshot label"
};
const rowEnvelope = {
  patchId,
  versionId,
  principal: { userId: DEV_SEED.userId },
  wire: WIRE_VERSION
};
// Whole requests: the client types each operation as its own request, so a payload union fails.
const rowRequests = [
  {
    payload: {
      ...rowEnvelope,
      op: "tables.insert",
      args: { table: "notes", row: { title: row.title } }
    }
  },
  { payload: { ...rowEnvelope, op: "tables.get", args: { table: "notes", id: row.id } } },
  {
    payload: {
      ...rowEnvelope,
      op: "tables.update",
      args: { table: "notes", id: row.id, patch: { title: row.title } }
    }
  }
] as const;
// Real per-operation codecs whose result collides with the Postgres `{ ok, rows }` shape.
const rowHandlers = Object.fromEntries(
  rowRequests.map(({ payload: { op } }) => [
    op,
    Runtime.handler(
      {
        kind: runtimeOperations[op].kind,
        input: runtimeOperations[op].request.fields.args,
        output: runtimeOperations[op].response
      },
      () => Effect.succeed(row)
    )
  ])
);

// The real runtime group, so `call` decodes through the same RuntimeSuccess as makeClient.
const RuntimeClientApi = HttpApi.make("patchy").add(RuntimeGroup);

it.effect("the API client decodes a row shaped like a Postgres result with every column", () =>
  Effect.gen(function* () {
    const api = yield* HttpApiTest.groups(RuntimeClientApi, ["runtime"], {
      baseUrl: PUBLIC_BASE_URL
    });
    for (const request of rowRequests) {
      const result = yield* api.call({
        ...request,
        headers: {
          ...headers({ userId: DEV_SEED.userId }),
          cookie: signedInCookies(),
          origin: PUBLIC_BASE_URL
        }
      });
      assert.deepStrictEqual(result, { ok: true, value: row }, request.payload.op);
    }
  }).pipe(Effect.provide(Fixtures.layer({ me, ...rowHandlers })))
);

it.effect("staging returns measured metadata, enforces raw byte bounds and stays unlogged", () =>
  Effect.gen(function* () {
    let staged: Uint8Array | undefined;
    let discarded = false;
    const upload = { token: "opaque-stage-token", size: 4, contentType: "image/png" };
    const decodeStage = Schema.decodeUnknownEffect(
      runtimeOperations["files.stage"].request.fields.args,
      { onExcessProperty: "error" }
    );
    yield* Effect.gen(function* () {
      const api = yield* client;
      const sql = yield* SqlClient.SqlClient;
      const params = { patchId, versionId: Fixtures.tier2VersionId };
      const authenticated = {
        ...headers({ userId: DEV_SEED.userId }),
        cookie: signedInCookies(),
        origin: PUBLIC_BASE_URL,
        "content-type": upload.contentType
      };
      const bytes = new Uint8Array([0, 128, 255, 1]);
      const response = yield* api.stageFile({
        params,
        headers: authenticated,
        payload: bytes,
        responseMode: "response-only"
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers["cache-control"], "no-store");
      assert.deepStrictEqual(yield* response.json, { ok: true, value: upload });
      assert.deepStrictEqual(staged, bytes);
      for (const length of ["1", "5"]) {
        const oversized = yield* api.stageFile({
          params,
          headers: { ...authenticated, "content-length": length },
          payload: new Uint8Array(5),
          responseMode: "response-only"
        });
        assert.strictEqual(oversized.status, 413);
        assert.include(yield* oversized.json, {
          code: "too_large",
          limitId: "files.stage.bytes",
          value: 4
        });
        assert.deepStrictEqual(staged, bytes);
      }
      const discard = yield* api.call({
        payload: {
          ...params,
          principal: { userId: DEV_SEED.userId },
          wire: WIRE_VERSION,
          op: "files.discard",
          args: { upload }
        },
        headers: authenticated,
        responseMode: "response-only"
      });
      assert.strictEqual(discard.status, 200);
      assert.deepStrictEqual(yield* discard.json, { ok: true, value: null });
      assert.isTrue(discarded);
      assert.deepStrictEqual(yield* sql`SELECT op FROM runtime_calls`, []);
    }).pipe(
      Effect.provide(
        Fixtures.layer(
          {
            "files.stage": {
              kind: "read",
              transport: "bytes-put",
              run: (input, bytes) =>
                Effect.gen(function* () {
                  const args = yield* decodeStage(input).pipe(
                    Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
                  );
                  assert.isDefined(bytes);
                  staged = bytes!;
                  return { ...upload, size: bytes!.byteLength, contentType: args.contentType };
                })
            },
            "files.discard": Runtime.handler(
              {
                kind: "read",
                input: runtimeOperations["files.discard"].request.fields.args,
                output: runtimeOperations["files.discard"].response
              },
              (args) =>
                Effect.sync(() => {
                  assert.deepStrictEqual(args.upload, upload);
                  discarded = true;
                  return null;
                })
            )
          },
          { "files.stage.bytes": 4, "runtime.calls.perMinute": 100 }
        )
      )
    );
  })
);

it.effect("staging preserves browser admission, tier gates and private adoption", () =>
  Effect.gen(function* () {
    const api = yield* client;
    const upload = { token: "opaque-stage-token", size: 1, contentType: "text/plain" };
    const authenticated = {
      ...headers({ userId: DEV_SEED.userId }),
      cookie: signedInCookies(),
      origin: PUBLIC_BASE_URL
    };
    const params = { patchId, versionId: Fixtures.tier2VersionId };
    for (const [extra, code] of [
      [{ origin: "" }, "access_denied"],
      [{ origin: "null" }, "access_denied"],
      [{ origin: "https://foreign.invalid" }, "access_denied"],
      [{ authorization: "Bearer unrelated-authority" }, "access_denied"],
      [{ "x-patchy-wire": "2" }, "shell_outdated"],
      [{ "x-patchy-principal": JSON.stringify({ userId: "other" }) }, "principal_changed"],
      [{ cookie: "" }, "session_expired"]
    ] as const) {
      const response = yield* api.stageFile({
        params,
        headers: { ...authenticated, ...extra },
        payload: new Uint8Array([1]),
        responseMode: "response-only"
      });
      assert.include(yield* response.json, { code });
    }
    for (const loadedVersion of [
      Fixtures.versionId,
      Fixtures.tier1VersionId,
      Fixtures.staleTier1VersionId,
      Fixtures.publicVersionId
    ]) {
      const code =
        loadedVersion === Fixtures.publicVersionId ? "not_available_on_public" : "server_required";
      const stage = yield* api.stageFile({
        params: { patchId, versionId: loadedVersion },
        headers: authenticated,
        payload: new Uint8Array([1]),
        responseMode: "response-only"
      });
      assert.include(yield* stage.json, { code });
      const discard = yield* api.call({
        payload: {
          patchId,
          versionId: loadedVersion,
          principal: { userId: DEV_SEED.userId },
          wire: WIRE_VERSION,
          op: "files.discard",
          args: { upload }
        },
        headers: authenticated,
        responseMode: "response-only"
      });
      assert.include(yield* discard.json, { code });
    }
    for (const [op, args, extra, code] of [
      ["files.discard", { upload }, { origin: "" }, "access_denied"],
      ["files.stage", { contentType: "text/plain" }, {}, "invalid_request"],
      ["files.put", { store: "docs", name: "a", upload }, {}, "server_required"],
      ["files.inspectUpload", { upload }, {}, "server_required"]
    ] as const) {
      const response = yield* api.call({
        payload: {
          ...params,
          principal: { userId: DEV_SEED.userId },
          wire: WIRE_VERSION,
          op,
          args
        },
        headers: { ...authenticated, ...extra },
        responseMode: "response-only"
      });
      assert.include(yield* response.json, { code });
    }
    for (const [op, args, code] of [
      ["files.put", { store: "docs", name: "a", upload }, "invalid_request"],
      ["files.inspectUpload", { upload }, "server_required"]
    ] as const) {
      const response = yield* api.call({
        payload: {
          patchId,
          versionId: Fixtures.tier1VersionId,
          principal: { userId: DEV_SEED.userId },
          wire: WIRE_VERSION,
          op,
          args
        },
        headers: authenticated,
        responseMode: "response-only"
      });
      assert.include(yield* response.json, { code });
    }
  }).pipe(
    Effect.provide(
      Fixtures.layer(
        {
          "files.stage": {
            kind: "read",
            transport: "bytes-put",
            run: () => Effect.die("Refused staging must not execute")
          },
          "files.discard": {
            kind: "read",
            run: () => Effect.die("Refused discard must not execute")
          },
          "files.inspectUpload": {
            kind: "read",
            run: () => Effect.die("Private inspection must not execute from the browser")
          },
          "files.put": {
            kind: "mutation",
            transport: "bytes-put",
            run: () => Effect.die("JSON adoption must not execute from the browser")
          }
        },
        { "runtime.calls.perMinute": 100 }
      )
    )
  )
);

it.layer(Fixtures.layer().pipe(Layer.provide(plainHttpPageRequests)))(
  "runtime HTTP admission at a plain-HTTP address away from loopback",
  (it) => {
    it.effect("file reads take a principal without fetch metadata, never another site's", () =>
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const params = {
          patchId,
          versionId: publicVersionId,
          store: "images",
          name: "folder/photo.png"
        };
        const read = (sent: Record<string, string>, version = publicVersionId) =>
          http.get(Fixtures.fileUrl({ ...params, versionId: version }), {
            headers: { cookie: signedInCookies(), ...sent }
          });
        // Past admission, a public version's file is refused for being public, and the viewer's
        // own read gets as far as a same-origin one does.
        const publicRead = yield* read(headers({ userId: "changed" }));
        assert.include(yield* publicRead.json, { code: "not_available_on_public" });
        const admitted = yield* read(headers({ userId: DEV_SEED.userId }), versionId);
        assert.include(yield* admitted.json, { code: "invalid_request" });
        assert.strictEqual(admitted.status, 400);
        for (const site of ["cross-site", "same-site", "none"]) {
          const response = yield* read({
            ...headers({ userId: "changed" }),
            "sec-fetch-site": site
          });
          assert.include(yield* response.json, { code: "access_denied" }, site);
          assert.strictEqual(response.status, 403);
        }
        // With no principal either, it is refused before fetch metadata is asked.
        const unnamed = yield* read({ "x-patchy-wire": String(WIRE_VERSION) });
        assert.include(yield* unnamed.json, { code: "invalid_request" });
        assert.strictEqual(unnamed.status, 400);
      }).pipe(Effect.provide(Fixtures.socket))
    );
  }
);
