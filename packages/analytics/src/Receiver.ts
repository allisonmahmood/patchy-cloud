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
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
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

export class Receiver extends Context.Service<
  Receiver,
  {
    /** Whether the image was built with a key. Without one, `send` never leaves the instance. */
    readonly configured: boolean;
    /**
     * Sends one event, `event`, with exactly `fields`, under the install id, and answers whether
     * the receiver accepted it within `SEND_TIMEOUT`. Never fails: no key, a refusal, no way out
     * and a wait that ran out all answer false. Nothing retries it.
     */
    readonly send: (event: string, fields: Fields) => Effect.Effect<boolean>;
  }
>()("@patchy/analytics/Receiver") {}

/**
 * The receiver for the install `installId`, every event's sender, so Patchy can count instances
 * and read one instance's events together. It is a value, never a setting: a self-hosted instance
 * passes the random one it keeps on its data volume (`SelfHosted.receiver`), a test its own.
 */
export const make = Effect.fn("Receiver.make")(function* (installId: string) {
  const configured = yield* Config.option(key);
  if (Option.isNone(configured))
    return Receiver.of({ configured: false, send: () => Effect.succeed(false) });
  const projectKey = configured.value;
  // PostHog's single-event capture, under any path the address carries, as a proxy's would.
  const capture = `${(yield* host).replace(/\/+$/, "")}/i/v0/e/`;
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

  const send = Effect.fn("Receiver.send")((event: string, fields: Fields) =>
    http
      .execute(
        HttpClientRequest.post(capture).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            api_key: Redacted.value(projectKey),
            event,
            distinct_id: installId,
            properties: { ...fields, ...controls }
          })
        )
      )
      .pipe(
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
