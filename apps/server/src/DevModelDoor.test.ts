/**
 * With the Models switch off, `patchy dev`'s model door reads as a host from before Models: through
 * the whole server, its router and the API guard, it answers exactly what a path with no route
 * answers, status, headers and bytes, with a machine token, a bad one and none.
 */
import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { send, server } from "./test/server.js";

/** One POST of a well-formed dev model call to `path`, as the socket answers it, but its date. */
const exchange = (path: string, token: string | undefined) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.post(path).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        op: "models.generate",
        connection: { id: "conn_none", handle: "writer" },
        args: { input: "Hello", maxOutputTokens: 64 },
        expiresAt: 0
      })
    );
    const response = yield* send(
      token === undefined ? request : request.pipe(HttpClientRequest.bearerToken(token))
    );
    return {
      status: response.status,
      headers: Object.fromEntries(
        Object.entries(response.headers).filter(([name]) => name !== "date")
      ),
      body: yield* response.text
    };
  });

it.layer(server({ PATCHY_MODELS: "" }))("the dev model door with the Models switch off", (it) => {
  it.effect("answers as a host without the route does, byte for byte", () =>
    Effect.gen(function* () {
      for (const token of [DEV_SEED.token, "not-a-token", undefined]) {
        const door = yield* exchange("/api/connections/dev-model", token);
        const none = yield* exchange("/api/connections/dev-gone", token);
        assert.deepStrictEqual(door, none, String(token));
      }
      const withToken = yield* exchange("/api/connections/dev-model", DEV_SEED.token);
      assert.deepStrictEqual(
        [withToken.status, withToken.body],
        [404, JSON.stringify({ ok: false, error: "Not found." })]
      );
    })
  );
});
