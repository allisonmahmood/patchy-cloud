import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Receiver from "./Receiver.js";
import * as RecordingReceiver from "./testing.js";

const installId = "7f9c2ba4-e88f-4c3a-9d1e-2b6f0a4c8e11";

/** A heartbeat of 1 December 2026 with `fields`. */
const heartbeat = (fields: Receiver.Fields): Receiver.Event => ({
  event: "instance.heartbeat",
  key: "2026-12-01",
  timestamp: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  fields
});

/** Runs `work` with the receiver built as an image with `key` builds it, pointed at `url`. */
const withReceiver = <A, E>(
  url: string,
  key: string | undefined,
  work: (receiver: Receiver.Receiver["Service"]) => Effect.Effect<A, E>
) =>
  Effect.flatMap(Receiver.Receiver, work).pipe(
    Effect.provide(Receiver.layer(installId)),
    Effect.provide([Digest.layerWebCrypto, SecureRandom.layerWebCrypto]),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          PATCHY_RECEIVER_HOST: url,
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

it.effect(
  "sends exactly the fields it is given, under the install id, and says PostHog stored it",
  () =>
    Effect.gen(function* () {
      const receiver = yield* RecordingReceiver.make("accept");
      const fields = { release: "0.51.0", patches: { tier1: 2, tier2: 0 }, words: ["a", "b"] };
      const accepted = yield* withReceiver(receiver.url, "phc_test", (sender) =>
        sender.send(heartbeat(fields))
      );
      assert.isTrue(accepted);
      assert.deepStrictEqual(receiver.received, [
        {
          path: "/i/v1/analytics/events",
          key: "phc_test",
          event: "instance.heartbeat",
          // As Python's `uuid.uuid5(UUID(installId), "instance.heartbeat/2026-12-01")` gives it.
          uuid: "6c30cece-d2e5-517a-83ea-b2f184e83158",
          distinctId: installId,
          timestamp: "2026-12-01T00:00:00.000Z",
          // PostHog's own: no person profile, and the timestamp as sent.
          options: { process_person_profile: false, disable_skew_correction: true },
          // And no location, nor the sender's address.
          properties: { ...fields, $geoip_disable: true, $ip: "0.0.0.0" },
          keys: ["event", "uuid", "distinct_id", "timestamp", "options", "properties"],
          answer: "accept"
        }
      ]);
    })
);

it.effect(
  "says an event was not taken unless PostHog's answer stores it, and follows no redirect",
  () =>
    Effect.gen(function* () {
      const receiver = yield* RecordingReceiver.make("accept");
      const answers = ["refuse", "overQuota", "page", "redirect", "hangUp"] as const;
      const taken = yield* Effect.forEach(answers, (answer) =>
        Effect.andThen(
          receiver.answer(answer),
          withReceiver(receiver.url, "phc_test", (sender) => sender.send(heartbeat({})))
        )
      );
      assert.deepStrictEqual(taken, [false, false, false, false, false]);

      yield* receiver.answer("hold");
      const held = yield* withReceiver(receiver.url, "phc_test", (sender) =>
        Effect.gen(function* () {
          const sending = yield* Effect.forkChild(sender.send(heartbeat({})));
          yield* arrived(receiver, answers.length + 1);
          yield* TestClock.adjust(Receiver.SEND_TIMEOUT);
          return yield* Fiber.join(sending);
        })
      );
      assert.isFalse(held);
      // Each arrived once, at capture: none is sent again, and the redirect wasn't followed.
      assert.deepStrictEqual(
        receiver.received.map(({ path, answer }) => ({ path, answer })),
        [...answers, "hold"].map((answer) => ({ path: "/i/v1/analytics/events", answer }))
      );
    })
);

it.effect("is answered as not stored when a field holds half of a split character", () =>
  Effect.gen(function* () {
    const receiver = yield* RecordingReceiver.make("accept");
    // The first half of 🙂 alone, which PostHog's capture refuses as invalid JSON.
    const taken = yield* withReceiver(receiver.url, "phc_test", (sender) =>
      sender.send(heartbeat({ text: `split ${String.fromCharCode(0xd83d)}` }))
    );
    assert.isFalse(taken);
    assert.deepStrictEqual(
      receiver.received.map(({ answer }) => answer),
      ["malformed"]
    );
  })
);

it.effect("refuses fields JSON can't hold, and sends nothing", () =>
  Effect.gen(function* () {
    const receiver = yield* RecordingReceiver.make("accept");
    const cycle: Record<string, Receiver.Field> = {};
    cycle.self = cycle;
    const unsendable: ReadonlyArray<Receiver.Fields> = [
      { people: Number.NaN },
      { patches: { tier1: Number.POSITIVE_INFINITY } },
      { counts: [1, Number.NEGATIVE_INFINITY] },
      { cycle }
    ];
    const taken = yield* withReceiver(receiver.url, "phc_test", (sender) =>
      Effect.forEach(unsendable, (fields) => sender.send(heartbeat(fields)))
    );
    assert.deepStrictEqual(taken, [false, false, false, false]);
    assert.deepStrictEqual(receiver.received, []);
  })
);

it.effect("refuses an address with credentials, a query or a fragment, and keeps a path", () =>
  Effect.gen(function* () {
    const refused = [
      "https://user:secret@relay.example",
      "https://relay.example/?x=1",
      "https://relay.example/#x"
    ];
    for (const url of refused) {
      const failure = yield* Effect.flip(withReceiver(url, "phc_test", () => Effect.void));
      // Named, never shown: the start's log would print it.
      assert.include(String(failure), "PATCHY_RECEIVER_HOST");
      assert.notInclude(String(failure), "secret");
    }
    const kept = yield* withReceiver("https://relay.example/ingest/", "phc_test", (sender) =>
      Effect.succeed(sender.configured)
    );
    assert.isTrue(kept);

    // Under a proxy's path, with the slash and the space a pasted address can end in.
    const receiver = yield* RecordingReceiver.make("accept");
    const accepted = yield* withReceiver(`${receiver.url}/ingest/ `, "phc_test", (sender) =>
      sender.send(heartbeat({ release: "0.51.0" }))
    );
    assert.isTrue(accepted);
    assert.deepStrictEqual(
      receiver.received.map(({ path }) => path),
      ["/ingest/i/v1/analytics/events"]
    );
  })
);

it.effect("never leaves the instance in an image built without a key", () =>
  Effect.gen(function* () {
    const receiver = yield* RecordingReceiver.make("accept");
    const { configured, accepted } = yield* withReceiver(receiver.url, undefined, (sender) =>
      Effect.map(sender.send(heartbeat({ release: "0.51.0" })), (accepted) => ({
        configured: sender.configured,
        accepted
      }))
    );
    assert.deepStrictEqual({ configured, accepted }, { configured: false, accepted: false });
    // A key set to nothing but spaces is no key either.
    const blank = yield* withReceiver(receiver.url, "  ", (sender) =>
      Effect.map(sender.send(heartbeat({ release: "0.51.0" })), (sent) => sender.configured || sent)
    );
    assert.isFalse(blank);
    assert.deepStrictEqual(receiver.received, []);
  })
);
