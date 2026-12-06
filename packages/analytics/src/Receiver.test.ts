import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Receiver from "./Receiver.js";
import * as RecordingReceiver from "./testing.js";

const installId = "7f9c2ba4-e88f-4c3a-9d1e-2b6f0a4c8e11";

/** Runs `work` with the receiver built as an image with `key` builds it, pointed at `url`. */
const withReceiver = <A, E>(
  url: string,
  key: string | undefined,
  work: (receiver: Receiver.Receiver["Service"]) => Effect.Effect<A, E>
) =>
  Effect.flatMap(Receiver.Receiver, work).pipe(
    Effect.provide(Receiver.layer),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          PATCHY_RECEIVER_HOST: url,
          PATCHY_INSTALL_ID: installId,
          ...(key === undefined ? {} : { PATCHY_RECEIVER_KEY: key })
        })
      )
    )
  );

/** Waits, on the real clock, until the receiver has had `count` events. */
const arrived = (receiver: RecordingReceiver.RecordingReceiver, count: number) =>
  TestClock.withLive(
    Effect.sleep("10 millis").pipe(
      Effect.repeat({ until: () => receiver.received.length >= count }),
      Effect.timeout("5 seconds")
    )
  );

it.effect("sends exactly the fields it is given, under the install id, and says it was taken", () =>
  Effect.gen(function* () {
    const receiver = yield* RecordingReceiver.make("accept");
    const fields = { release: "0.51.0", patches: { tier1: 2, tier2: 0 }, words: ["a", "b"] };
    const accepted = yield* withReceiver(receiver.url, "phc_test", (sender) =>
      sender.send("instance.heartbeat", fields)
    );
    assert.isTrue(accepted);
    assert.deepStrictEqual(receiver.received, [
      {
        path: "/i/v0/e/",
        key: "phc_test",
        event: "instance.heartbeat",
        distinctId: installId,
        // PostHog's own: no person profile, no location, and not the sender's address.
        properties: {
          ...fields,
          $process_person_profile: false,
          $geoip_disable: true,
          $ip: "0.0.0.0"
        },
        keys: ["api_key", "event", "distinct_id", "properties"],
        answer: "accept"
      }
    ]);
  })
);

it.effect("says a refused event, or one unanswered for five seconds, was not taken", () =>
  Effect.gen(function* () {
    const receiver = yield* RecordingReceiver.make("refuse");
    const refused = yield* withReceiver(receiver.url, "phc_test", (sender) =>
      sender.send("instance.heartbeat", {})
    );
    assert.isFalse(refused);

    yield* receiver.answer("hold");
    const held = yield* withReceiver(receiver.url, "phc_test", (sender) =>
      Effect.gen(function* () {
        const sending = yield* Effect.forkChild(sender.send("instance.heartbeat", {}));
        yield* arrived(receiver, 2);
        yield* TestClock.adjust(Receiver.SEND_TIMEOUT);
        return yield* Fiber.join(sending);
      })
    );
    assert.isFalse(held);
    // Neither is sent again.
    assert.deepStrictEqual(
      receiver.received.map(({ answer }) => answer),
      ["refuse", "hold"]
    );
  })
);

it.effect("never leaves the instance in an image built without a key", () =>
  Effect.gen(function* () {
    const receiver = yield* RecordingReceiver.make("accept");
    const { configured, accepted } = yield* withReceiver(receiver.url, undefined, (sender) =>
      Effect.map(sender.send("instance.heartbeat", { release: "0.51.0" }), (accepted) => ({
        configured: sender.configured,
        accepted
      }))
    );
    assert.deepStrictEqual({ configured, accepted }, { configured: false, accepted: false });
    assert.deepStrictEqual(receiver.received, []);
  })
);
