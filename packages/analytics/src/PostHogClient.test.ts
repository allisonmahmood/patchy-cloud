// @effect-diagnostics nodeBuiltinImport:off -- a real loopback collector is what the PostHog SDK posts to.
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { vi } from "vitest";
import * as PostHogClient from "./PostHogClient.js";

/** One event as capture receives it. */
interface SentEvent {
  readonly event: string;
  readonly distinct_id: string;
  readonly options: Record<string, unknown>;
  readonly properties: Record<string, unknown>;
}

/** One request as the collector received it. */
interface Received {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly authorization: string | undefined;
  readonly events: ReadonlyArray<SentEvent>;
}

/**
 * A loopback PostHog that records every request. `accept` answers each with capture
 * v1's results map; `hold` never answers, as an unreachable PostHog behind a proxy.
 */
const collector = (answer: "accept" | "hold") =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const received: Array<Received> = [];
      const listener = createServer((request, response) => {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const body = Buffer.concat(chunks);
          const json = request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
          const sent: { readonly batch: ReadonlyArray<SentEvent> } = JSON.parse(json.toString());
          received.push({
            method: request.method,
            path: request.url,
            authorization: request.headers.authorization,
            events: sent.batch
          });
          if (answer === "accept")
            response.writeHead(200, { "content-type": "application/json" }).end('{"results":{}}');
        });
      });
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const address = listener.address();
      if (address === null || typeof address === "string") throw new Error("No collector address");
      return { listener, url: `http://127.0.0.1:${address.port}`, received };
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

/** Captures one event through the real client, then releases it, which runs the shutdown flush. */
const captureAndShutDown = (url: string) =>
  Effect.flatMap(PostHogClient.PostHogClient, (client) =>
    client.capture({
      distinctId: "usr_1",
      event: "patch.deleted",
      properties: { companyId: "cmp_1" }
    })
  ).pipe(
    Effect.provide(PostHogClient.layer),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ PATCHY_POSTHOG_API_KEY: "phc_test", PATCHY_POSTHOG_HOST: url })
      )
    )
  );

it.live(
  "sends each event to capture v1 under its distinct id, with no person profile and no location",
  () =>
    Effect.gen(function* () {
      const { url, received } = yield* collector("accept");
      yield* captureAndShutDown(url);
      assert.strictEqual(received.length, 1);
      assert.deepInclude(received[0], {
        method: "POST",
        path: "/i/v1/analytics/events",
        authorization: "Bearer phc_test"
      });
      assert.strictEqual(received[0]?.events.length, 1);
      assert.deepInclude(received[0]?.events[0], {
        event: "patch.deleted",
        distinct_id: "usr_1",
        options: { process_person_profile: false }
      });
      assert.include(received[0]?.events[0]?.properties, {
        companyId: "cmp_1",
        $geoip_disable: true
      });
    })
);

it.live(
  "says what an unreachable PostHog didn't get before the shutdown flush gives up",
  () =>
    Effect.gen(function* () {
      const { url, received } = yield* collector("hold");
      // With no listener for its errors, the SDK reports a lost batch on console.warn.
      const warn = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(console, "warn").mockImplementation(() => {})),
        (spy) => Effect.sync(() => spy.mockRestore())
      );
      yield* captureAndShutDown(url);
      assert.strictEqual(received.length, 1);
      // Read as soon as the finalizer returns: on SIGTERM the process exits right then.
      const lines = warn.mock.calls.map((call) => String(call[0]));
      assert.isTrue(
        lines.some((line) => /1 event\(s\) .* still queued when shutdown ended/.test(line)),
        `No loss report among: ${JSON.stringify(lines)}`
      );
    }),
  15_000
);
