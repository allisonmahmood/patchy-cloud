// @effect-diagnostics nodeBuiltinImport:off -- a real loopback collector is what the PostHog SDK posts to.
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as PostHogClient from "./PostHogClient.js";

/** One event as capture receives it. */
interface SentEvent {
  readonly event: string;
  readonly distinct_id: string;
  readonly options: Record<string, unknown>;
  readonly properties: Record<string, unknown>;
}

/** A loopback PostHog that keeps every event it is sent and accepts them all. */
const collector = Effect.acquireRelease(
  Effect.promise(async () => {
    const events: Array<SentEvent> = [];
    const listener = createServer((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks);
        const json = request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
        const sent: { readonly batch: ReadonlyArray<SentEvent> } = JSON.parse(json.toString());
        events.push(...sent.batch);
        response.writeHead(200, { "content-type": "application/json" }).end('{"results":{}}');
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (address === null || typeof address === "string") throw new Error("No collector address");
    return { listener, url: `http://127.0.0.1:${address.port}`, events };
  }),
  ({ listener }) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          listener.closeAllConnections();
          listener.close(() => resolve());
        })
    )
);

it.live("sends each event under its distinct id, with no person profile and no location", () =>
  Effect.gen(function* () {
    const { url, events } = yield* collector;
    yield* Effect.flatMap(PostHogClient.PostHogClient, (client) =>
      client.capture({
        distinctId: "usr_1",
        event: "patch.deleted",
        properties: { companyId: "cmp_1" }
      })
    ).pipe(
      // Releasing the layer runs the shutdown flush, which sends the queued event.
      Effect.provide(PostHogClient.layer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            PATCHY_POSTHOG_API_KEY: "phc_test",
            PATCHY_POSTHOG_HOST: url
          })
        )
      )
    );
    assert.strictEqual(events.length, 1);
    assert.deepInclude(events[0], {
      event: "patch.deleted",
      distinct_id: "usr_1",
      options: { process_person_profile: false }
    });
    assert.include(events[0]?.properties, { companyId: "cmp_1", $geoip_disable: true });
  })
);
