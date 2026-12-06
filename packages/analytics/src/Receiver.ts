/**
 * Patchy's receiver, as a self-hosted instance reaches it: Patchy's analytics (PostHog), at the
 * address and with the project key the self-hosted image was built with
 * (`scripts/build-server-image.mjs --target self-hosted`). Nothing else connects a self-hosted
 * instance to Patchy, so what it tells Patchy goes here: the daily heartbeat, and what people
 * send to Patchy's team.
 *
 * `send` is not the analytics client Patchy Cloud's events go through, which names the person and
 * the company: it sends one event with exactly the fields it is given, under the instance's
 * install id. No setting turns it off; each caller has its own switch.
 *
 * A repeat is harmless rather than prevented: every send of one event carries the same `uuid`,
 * derived from the install id, the event's name and its key, and the same `timestamp`. PostHog
 * treats events that share a uuid, an event name, a distinct id and the UTC day of their timestamp
 * as one, and eventually keeps only the later (posthog.com/docs/data/events, Event deduplication);
 * until it merges them, both are counted, so Patchy's queries count by install and day as well.
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { HttpUrl } from "./PostHogClient.js";

/** What a field may hold: JSON. */
export type Field =
  string | number | boolean | null | ReadonlyArray<Field> | { readonly [name: string]: Field };

/** An event's fields, sent as they are. */
export type Fields = { readonly [name: string]: Field };

/** One event, as `send` takes it. */
export interface Event {
  /** Its name, such as `instance.heartbeat`. */
  readonly event: string;
  /**
   * What makes it this event however often it is sent, among the install's events of its name: the
   * heartbeat's UTC day, such as `2026-12-01`. With the install id and the name it gives the uuid.
   */
  readonly key: string;
  /** When it happened, its `timestamp`, the same on every send of it. */
  readonly timestamp: DateTime.Utc;
  /** Its fields, sent as they are. */
  readonly fields: Fields;
}

/** The project key the image was built with. Unset, nothing is ever sent. */
export const key = Config.Redacted("PATCHY_RECEIVER_KEY");

/** Where the receiver answers: PostHog's US cloud unless the image was built with another. */
export const host = Config.schema(HttpUrl, "PATCHY_RECEIVER_HOST").pipe(
  Config.withDefault("https://us.i.posthog.com")
);

/** How long `send` waits for the receiver's answer before it counts the event as not accepted. */
export const SEND_TIMEOUT = "5 seconds";

/**
 * PostHog's own properties on every event, after the fields so none can replace them: no person
 * profile for the install, no location looked up, and a placeholder in place of the address the
 * request came from, which PostHog otherwise keeps as `$ip`.
 */
const controls = { $process_person_profile: false, $geoip_disable: true, $ip: "0.0.0.0" };

/** The first 16 of `bytes` as an RFC 9562 UUID of `version`, its version and variant bits set. */
const formatUuid = (bytes: Uint8Array, version: number) => {
  const hex = Array.from(bytes.subarray(0, 16), (byte, index) =>
    (index === 6 ? (byte & 0x0f) | (version << 4) : index === 8 ? (byte & 0x3f) | 0x80 : byte)
      .toString(16)
      .padStart(2, "0")
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export class Receiver extends Context.Service<
  Receiver,
  {
    /** Whether the image was built with a key. Without one, `send` never leaves the instance. */
    readonly configured: boolean;
    /**
     * Sends one event with exactly its fields, under the install id, and answers whether the
     * receiver accepted it within `SEND_TIMEOUT`. Never fails: no key, a refusal, no way out and a
     * wait that ran out all answer false. Nothing retries it; a caller that sends it again sends
     * the same event.
     */
    readonly send: (event: Event) => Effect.Effect<boolean>;
  }
>()("@patchy/analytics/Receiver") {}

/**
 * The receiver for the install `installId`, a UUID: every event's sender, so Patchy can count
 * instances and read one instance's events together, and the namespace of their uuids. It is a
 * value, never a setting: a self-hosted instance passes the random one it keeps on its data volume
 * (`SelfHosted.receiver`), a test its own.
 */
export const make = Effect.fn("Receiver.make")(function* (installId: string) {
  const configured = yield* Config.option(key);
  if (Option.isNone(configured))
    return Receiver.of({ configured: false, send: () => Effect.succeed(false) });
  const projectKey = configured.value;
  // PostHog's single-event capture, under any path the address carries, as a proxy's would.
  const capture = `${(yield* host).replace(/\/+$/, "")}/i/v0/e/`;
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const digest = yield* Digest.Digest;
  const namespace = Buffer.from(installId.replaceAll("-", ""), "hex");

  /** The event's uuid: RFC 9562's name-based UUID, version 5, of `<event>/<key>` in the install's. */
  const eventId = (event: string, key: string) =>
    Effect.map(
      digest.digest(Digest.sha1, Buffer.concat([namespace, Buffer.from(`${event}/${key}`)])),
      (hash) => formatUuid(hash, 5)
    );

  const send = Effect.fn("Receiver.send")((message: Event) =>
    eventId(message.event, message.key).pipe(
      Effect.flatMap((uuid) =>
        http.execute(
          HttpClientRequest.post(capture).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              api_key: Redacted.value(projectKey),
              event: message.event,
              uuid,
              distinct_id: installId,
              timestamp: DateTime.formatIso(message.timestamp),
              properties: { ...message.fields, ...controls }
            })
          )
        )
      ),
      Effect.as(true),
      Effect.timeoutOption(SEND_TIMEOUT),
      Effect.map(Option.getOrElse(() => false)),
      Effect.catch(() => Effect.succeed(false))
    )
  );

  return Receiver.of({ configured: true, send });
});

/** The receiver for the install `installId` (`make`), sending with the platform's `fetch`. */
export const layer = (installId: string) =>
  Layer.effect(Receiver, make(installId)).pipe(Layer.provide(FetchHttpClient.layer));
