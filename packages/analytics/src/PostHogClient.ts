/**
 * The upstream client the reporting analytics layer writes to, narrowed to
 * the two calls this capability makes so the PostHog SDK stays behind one
 * adapter. A test that needs a broken backend provides another layer of it.
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { PostHog } from "posthog-node";

export class PostHogError extends Schema.TaggedError<PostHogError>()("PostHogError", {
  operation: Schema.Literals(["capture", "shutdown"]),
  cause: Schema.Defect()
}) {
  override get message() {
    return `PostHog ${this.operation} failed.`;
  }
}

export interface CaptureMessage {
  readonly distinctId: string;
  readonly event: string;
  readonly properties: Record<string, unknown>;
}

/** Unset means no PostHog delivery. Wide events still emit to stdout. */
export const apiKey = Config.Redacted("PATCHY_POSTHOG_API_KEY");

/** An http(s) URL, so a typo in an address fails startup rather than discarding every event. */
export const HttpUrl = Schema.String.check(
  Schema.makeFilter(
    (value: string) => /^https?:\/\/\S+$/.test(value) || "Must be an http or https URL.",
    { title: "HttpUrl" }
  )
);

/** Where capture goes: PostHog's US cloud unless pointed elsewhere. */
export const host = Config.schema(HttpUrl, "PATCHY_POSTHOG_HOST").pipe(
  Config.withDefault("https://us.i.posthog.com")
);

/**
 * How long a capture request may take before it is abandoned. Short by design:
 * the client batches in the background, so this only bounds how long a flush
 * can sit on a socket, and nothing waits on the answer either way.
 */
const CAPTURE_REQUEST_TIMEOUT_MS = 3_000;

/** How many events collect before a batch goes out, and how long that wait may run. */
const CAPTURE_FLUSH_AT = 20;
const CAPTURE_FLUSH_INTERVAL_MS = 10_000;

/** How long the shutdown flush may hold the instance open. */
export const SHUTDOWN_FLUSH_TIMEOUT = Duration.seconds(3);

/**
 * The SDK's own shutdown deadline, a little inside the finalizer's: it stops sending
 * and reports the events it couldn't deliver before the finalizer gives up and the
 * process exits. Without one it drains for its default thirty seconds.
 */
const SDK_SHUTDOWN_DEADLINE = Duration.subtract(SHUTDOWN_FLUSH_TIMEOUT, Duration.millis(500));

export class PostHogClient extends Context.Service<
  PostHogClient,
  {
    /** Queues one message, with no person profile; the SDK batches and sends in the background. */
    readonly capture: (message: CaptureMessage) => Effect.Effect<void, PostHogError>;
    /** Sends whatever is queued and closes the client. */
    readonly shutdown: Effect.Effect<void, PostHogError>;
  }
>()("@patchy/analytics/PostHogClient") {}

export const make = Effect.gen(function* () {
  const configuredKey = yield* Config.option(apiKey);
  if (Option.isNone(configuredKey)) {
    return PostHogClient.of({ capture: () => Effect.void, shutdown: Effect.void });
  }
  const key = configuredKey.value;
  const client = new PostHog(Redacted.value(key), {
    host: yield* host,
    flushAt: CAPTURE_FLUSH_AT,
    flushInterval: CAPTURE_FLUSH_INTERVAL_MS,
    requestTimeout: CAPTURE_REQUEST_TIMEOUT_MS,
    // The server is the only caller, so the address on the wire is the
    // instance's own. Resolving it to a location would describe the
    // datacenter and nothing else.
    disableGeoip: true
  });

  return PostHogClient.of({
    capture: (message) =>
      Effect.try({
        // A distinct id attributes the event; reporting never creates or updates a person profile.
        try: () => client.capture({ ...message, options: { process_person_profile: false } }),
        catch: (cause) => new PostHogError({ operation: "capture", cause })
      }),
    shutdown: Effect.tryPromise({
      try: () => client.shutdown(Duration.toMillis(SDK_SHUTDOWN_DEADLINE)),
      catch: (cause) => new PostHogError({ operation: "shutdown", cause })
    })
  });
});

/** One finalizer belongs to the shared client, not to either event producer. */
export const layerShutdown = Layer.effectDiscard(
  Effect.gen(function* () {
    const client = yield* PostHogClient;
    yield* Effect.addFinalizer(() =>
      client.shutdown.pipe(
        Effect.interruptible,
        Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT),
        Effect.catchCause((cause) => Effect.logWarning("Analytics shutdown flush failed.", cause))
      )
    );
  })
);

export const layer = layerShutdown.pipe(Layer.provideMerge(Layer.effect(PostHogClient, make)));
