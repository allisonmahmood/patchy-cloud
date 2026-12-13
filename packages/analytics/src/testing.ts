// @effect-diagnostics nodeBuiltinImport:off -- a real loopback receiver is what the instance posts to.
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import * as Effect from "effect/Effect";

/**
 * How the recording receiver answers a request:
 *
 * - `accept`, as PostHog does when it stores every event: a 200 with `ok` for each, by its uuid.
 * - `overQuota`, as PostHog does over a project's quota: a 200 with `drop` for each.
 * - `refuse`, with a 503.
 * - `hold`, never, as a receiver behind a proxy that stopped answering.
 * - `hangUp`, by closing the connection once it has the events, as when it took them and the
 *   answer was lost.
 * - `redirect`, with a 307 to `/elsewhere` on itself, so a client that follows posts there too.
 * - `page`, with a 200 and a web page, as a proxy's error page.
 */
export type Answer = "accept" | "overQuota" | "refuse" | "hold" | "hangUp" | "redirect" | "page";

/**
 * The headers capture v1 requires of every request. Without one, the receiver answers a 400 and
 * the events it carried are recorded as `malformed`, as PostHog refuses them.
 */
const requiredHeaders = [
  "authorization",
  "content-type",
  "user-agent",
  "posthog-sdk-info",
  "posthog-request-id",
  "posthog-attempt",
  "posthog-request-timestamp"
];

/**
 * Whether a string in a request's JSON holds half of a split character, a lone surrogate, which
 * JSON can only carry as an escape and PostHog's capture refuses as invalid. The receiver answers
 * such a request with a 400 and records its events as `malformed`.
 */
const loneSurrogate = /\p{Cs}/u;

/** One event as it reached the recording receiver. */
export interface Received {
  /** The path it was posted to: capture v1's `/i/v1/analytics/events`, from either sender. */
  readonly path: string;
  /** The project key it came with, in the `Authorization` header. */
  readonly key: string | undefined;
  readonly event: string;
  /** PostHog's event id, the same on every send of one event. */
  readonly uuid: string;
  readonly distinctId: string;
  readonly timestamp: string;
  readonly options: Record<string, unknown>;
  readonly properties: Record<string, unknown>;
  /** Every top-level key of the event as sent, to show it carries nothing else. */
  readonly keys: ReadonlyArray<string>;
  /** How the receiver answered it. */
  readonly answer: Answer | "malformed";
}

export interface RecordingReceiver {
  /** Its address, for `PATCHY_RECEIVER_HOST` or `PATCHY_POSTHOG_HOST`. */
  readonly url: string;
  /** Every event that reached it, in arrival order, whatever it answered. */
  readonly received: ReadonlyArray<Received>;
  /** Changes how it answers what arrives from now on. */
  readonly answer: (answer: Answer) => Effect.Effect<void>;
}

type Sent = {
  readonly event: string;
  readonly uuid: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly options?: Record<string, unknown>;
  readonly properties?: Record<string, unknown>;
};

/** Capture v1's answer to a request it read, with `result` for each of its events. */
const results = (batch: ReadonlyArray<Sent>, result: Record<string, string>) =>
  JSON.stringify({ results: Object.fromEntries(batch.map(({ uuid }) => [uuid, result])) });

/**
 * A loopback PostHog that records every event it is sent, for tests of what a self-hosted instance
 * tells Patchy: the events `Receiver.send` posts, and the batches PostHog's SDK posts under
 * `PATCHY_TELEMETRY=full`, both to capture v1. Closed with its scope.
 */
export const make = (initial: Answer = "accept") =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const received: Array<Received> = [];
      let answer = initial;
      const listener = createServer((request, response) => {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const body = Buffer.concat(chunks);
          const json = request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
          let split = false;
          const { batch }: { readonly batch: ReadonlyArray<Sent> } = JSON.parse(
            json.toString(),
            (_name, value: unknown) => {
              if (typeof value === "string" && loneSurrogate.test(value)) split = true;
              return value;
            }
          );
          const malformed =
            split || requiredHeaders.some((name) => request.headers[name] === undefined);
          for (const event of batch)
            received.push({
              path: request.url ?? "",
              key: request.headers.authorization?.replace(/^Bearer /, ""),
              event: event.event,
              uuid: event.uuid,
              distinctId: event.distinct_id,
              timestamp: event.timestamp,
              options: event.options ?? {},
              properties: event.properties ?? {},
              keys: Object.keys(event),
              answer: malformed ? "malformed" : answer
            });
          const asJson = { "content-type": "application/json" };
          if (split) response.writeHead(400, asJson).end('{"code":"invalid_payload"}');
          else if (malformed)
            response.writeHead(400, asJson).end('{"code":"missing_required_headers"}');
          else if (answer === "accept")
            response.writeHead(200, asJson).end(results(batch, { result: "ok" }));
          else if (answer === "overQuota")
            response
              .writeHead(200, asJson)
              .end(results(batch, { result: "drop", details: "events_over_quota" }));
          else if (answer === "refuse") response.writeHead(503).end();
          else if (answer === "hangUp") request.socket.destroy();
          else if (answer === "redirect") response.writeHead(307, { location: "/elsewhere" }).end();
          else if (answer === "page")
            response
              .writeHead(200, { "content-type": "text/html" })
              .end("<html><body>Bad gateway</body></html>");
        });
      });
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const address = listener.address();
      if (address === null || typeof address === "string") throw new Error("No receiver address");
      const receiver: RecordingReceiver = {
        url: `http://127.0.0.1:${address.port}`,
        received,
        answer: (next) =>
          Effect.sync(() => {
            answer = next;
          })
      };
      return { listener, receiver };
    }),
    ({ listener }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            listener.closeAllConnections();
            listener.close(() => resolve());
          })
      )
  ).pipe(Effect.map(({ receiver }) => receiver));
