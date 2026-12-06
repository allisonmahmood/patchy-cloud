// @effect-diagnostics nodeBuiltinImport:off -- a real loopback receiver is what the instance posts to.
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import * as Effect from "effect/Effect";

/**
 * How the recording receiver answers: `accept` as PostHog does, `refuse` with a 503, `hold` never,
 * as a receiver behind a proxy that stopped answering, and `hangUp` by closing the connection once
 * it has the event, as when the receiver took it and its answer was lost.
 */
export type Answer = "accept" | "refuse" | "hold" | "hangUp";

/** One event as it reached the recording receiver. */
export interface Received {
  /** The path it was posted to: `/i/v0/e/` from `Receiver.send`, capture v1 from PostHog's SDK. */
  readonly path: string;
  /** The project key it came with, from the body or the `Authorization` header. */
  readonly key: string | undefined;
  readonly event: string;
  /** PostHog's event id, the same on every send of one event. */
  readonly uuid: string | undefined;
  readonly distinctId: string;
  readonly timestamp: string | undefined;
  readonly properties: Record<string, unknown>;
  /** Every top-level key of the event as sent, to show it carries nothing else. */
  readonly keys: ReadonlyArray<string>;
  /** How the receiver answered it. */
  readonly answer: Answer;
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
  readonly api_key?: string;
  readonly event: string;
  readonly uuid?: string;
  readonly distinct_id: string;
  readonly timestamp?: string;
  readonly properties?: Record<string, unknown>;
};

/**
 * A loopback PostHog that records every event it is sent, for tests of what a self-hosted instance
 * tells Patchy: the single events `Receiver.send` posts, and the batches PostHog's SDK posts under
 * `PATCHY_TELEMETRY=full`. Closed with its scope.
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
          const sent: Sent & { readonly batch?: ReadonlyArray<Sent> } = JSON.parse(json.toString());
          const bearer = request.headers.authorization?.replace(/^Bearer /, "");
          for (const event of sent.batch ?? [sent])
            received.push({
              path: request.url ?? "",
              key: sent.api_key ?? bearer,
              event: event.event,
              uuid: event.uuid,
              distinctId: event.distinct_id,
              timestamp: event.timestamp,
              properties: event.properties ?? {},
              keys: Object.keys(event),
              answer
            });
          if (answer === "accept")
            // `status` answers single capture; `results` is what capture v1's batches need.
            response
              .writeHead(200, { "content-type": "application/json" })
              .end('{"status":"Ok","results":{}}');
          else if (answer === "refuse") response.writeHead(503).end();
          else if (answer === "hangUp") request.socket.destroy();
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
