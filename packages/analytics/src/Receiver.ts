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
 * It posts to PostHog's capture v1, `<address>/i/v1/analytics/events`
 * (posthog.com/docs/api/capture-v1), which answers for each event, by its uuid, whether it was
 * stored. `send` answers true only for a 200 whose result for the event is `ok` or `warning`, the
 * two PostHog documents as stored. Anything else is false: another status, a redirect, which is
 * never followed, a body that isn't capture's, an event dropped over a project's quota (`drop`, or
 * a 402 for the whole request) and `retry`. What no answer tells: a well-formed key that matches no
 * project is answered `ok` and nothing is stored. (PostHog's legacy single-event endpoint, which
 * this replaced, answered success even for an event a project's quota discarded.)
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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** What a field may hold: JSON, whose numbers are finite. */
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

/** The key the instance has, if any: one set to nothing but spaces is no key. */
export const configuredKey = Config.option(key).pipe(
  Config.map(Option.filter((value) => Redacted.value(value).trim() !== ""))
);

/**
 * An address the receiver can be at: an http(s) URL, under a path if a proxy's has one, with no
 * credentials, query or fragment, which would be shown wherever the address is, or carry the
 * capture path inside them. `scripts/build-server-image.mjs` and `scripts/self-hosted-publish.mjs`
 * refuse the same.
 */
const Address = Schema.String.check(
  Schema.makeFilter(
    (value: string) => {
      if (!URL.canParse(value)) return "Must be an http or https URL.";
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:")
        return "Must be an http or https URL.";
      if (url.username !== "" || url.password !== "") return "Must carry no credentials.";
      if (/[?#]/.test(value)) return "Must carry no query or fragment.";
      return true;
    },
    { title: "ReceiverAddress" }
  )
);

/**
 * Where the receiver answers: PostHog's US cloud unless the image was built with another. It is the
 * address as its parsed URL gives it, origin and path with no trailing slash, so `send` and Patchy
 * Cloud's reporting client under `full` build their paths on the same base.
 */
export const host = Config.schema(Address, "PATCHY_RECEIVER_HOST").pipe(
  Config.withDefault("https://us.i.posthog.com"),
  Config.map((value) => {
    const url = new URL(value);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  })
);

/** How long `send` waits for the receiver's answer before it counts the event as not accepted. */
export const SEND_TIMEOUT = "5 seconds";

/** Capture v1's analytics events, under any path the address carries, as a proxy's would. */
const CAPTURE_PATH = "/i/v1/analytics/events";

/**
 * Who sends, as capture v1 asks every request to say, in `PostHog-Sdk-Info` and `User-Agent`.
 * PostHog keeps it as the event's `$lib` and `$lib_version`.
 */
const CLIENT = "patchy-self-hosted/1";

/**
 * Capture v1's options on every event: no person profile for the install, and the timestamp kept
 * as sent, never corrected by the instance's clock, so every send of an event keeps its day.
 */
const options = { process_person_profile: false, disable_skew_correction: true };

/**
 * PostHog's own properties on every event, after the fields so none can replace them: no location
 * looked up, and a placeholder where PostHog would otherwise keep the address the request came
 * from as `$ip`. PostHog's servers see that address, as any server does; this asks that it not be
 * kept, and Patchy's receiving project is set to discard it.
 */
const controls = { $geoip_disable: true, $ip: "0.0.0.0" };

/** What capture v1 answers a request it read: a result for each event, by its uuid. */
const Answered = Schema.Struct({
  results: Schema.Record(Schema.String, Schema.Struct({ result: Schema.String }))
});
const decodeAnswered = Schema.decodeUnknownEffect(Answered);

/** The results PostHog documents as stored: `ok`, and `warning`, stored with a change it names. */
const stored: ReadonlyArray<string> = ["ok", "warning"];

/** The first 16 of `bytes` as an RFC 9562 UUID of `version`, its version and variant bits set. */
const formatUuid = (bytes: Uint8Array, version: number) => {
  const hex = Array.from(bytes.subarray(0, 16), (byte, index) =>
    (index === 6 ? (byte & 0x0f) | (version << 4) : index === 8 ? (byte & 0x3f) | 0x80 : byte)
      .toString(16)
      .padStart(2, "0")
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * A request body as JSON, failing on what JSON can't hold rather than sending something else: a
 * cycle, or a number that isn't finite, which JSON would otherwise carry as `null`.
 */
const encodeJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown, {
    replacer: (_name, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value))
        throw new RangeError("JSON holds only finite numbers.");
      return value;
    }
  })
);

export class Receiver extends Context.Service<
  Receiver,
  {
    /** Whether the instance has a key. Without one, `send` never leaves the instance. */
    readonly configured: boolean;
    /**
     * Sends one event with exactly its fields, under the install id, and answers whether the
     * receiver stored it within `SEND_TIMEOUT`. Never fails: no key, fields JSON can't hold, a
     * refusal, no way out and a wait that ran out all answer false. Nothing retries it; a caller
     * that sends it again sends the same event.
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
  const configured = yield* configuredKey;
  if (Option.isNone(configured))
    return Receiver.of({ configured: false, send: () => Effect.succeed(false) });
  const authorization = `Bearer ${Redacted.value(configured.value)}`;
  const capture = `${yield* host}${CAPTURE_PATH}`;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const namespace = Buffer.from(installId.replaceAll("-", ""), "hex");

  /** The event's uuid: RFC 9562's name-based UUID, version 5, of `<event>/<key>` in the install's. */
  const eventId = (event: string, key: string) =>
    Effect.map(
      digest.digest(Digest.sha1, Buffer.concat([namespace, Buffer.from(`${event}/${key}`)])),
      (hash) => formatUuid(hash, 5)
    );

  const send = Effect.fn("Receiver.send")(
    function* (message: Event) {
      const uuid = yield* eventId(message.event, message.key);
      const sentAt = DateTime.formatIso(yield* DateTime.now);
      const body = yield* encodeJson({
        created_at: sentAt,
        batch: [
          {
            event: message.event,
            uuid,
            distinct_id: installId,
            timestamp: DateTime.formatIso(message.timestamp),
            options,
            properties: { ...message.fields, ...controls }
          }
        ]
      });
      const response = yield* http.execute(
        HttpClientRequest.post(capture).pipe(
          HttpClientRequest.setHeaders({
            authorization,
            "user-agent": CLIENT,
            "posthog-sdk-info": CLIENT,
            // Every send is a request of its own and its first attempt; the event in it is what
            // repeats.
            "posthog-request-id": formatUuid(yield* random.randomBytes(16), 4),
            "posthog-attempt": "1",
            "posthog-request-timestamp": sentAt
          }),
          HttpClientRequest.bodyText(body, "application/json")
        )
      );
      if (response.status !== 200) return false;
      const answered = yield* Effect.flatMap(response.json, decodeAnswered);
      return stored.includes(answered.results[uuid]?.result ?? "");
    },
    (sending) =>
      sending.pipe(
        // A redirect fails the request, so the event never goes on to another host.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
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
