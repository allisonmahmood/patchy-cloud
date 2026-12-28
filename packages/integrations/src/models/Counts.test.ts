import { assert, it } from "@effect/vitest";
import * as WideEvents from "@patchy/analytics/wide-events";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Counts from "./Counts.js";

/**
 * The host's count lane, with one writer, room for one count waiting and a 200 ms deadline: a
 * held write holds one writer and no more, an offer never waits, a count past the backlog is
 * dropped and said, as is one cancelled at its deadline and one the database refuses; and when
 * the host stops, at once whatever its writers hold, what still waits is dropped and said, each
 * write cut off is said as maybe landed, and no write begins beyond the writers.
 */

/** What the lane's writer does with a count: the store's own write unless a test says else. */
const writing: {
  next?: (count: Counts.Count) => Effect.Effect<void, ConnectionStore.ConnectionError>;
} = {};
/** What the suite watches: each count written, each wide event, and the writes at once. */
class Seen extends Context.Service<
  Seen,
  {
    readonly written: Queue.Queue<Counts.Count>;
    readonly events: Queue.Queue<WideEvents.WideEvent>;
    readonly writing: { now: number; most: number };
  }
>()("test/Counts/Seen") {}
const seen = Layer.effect(
  Seen,
  Effect.all({
    written: Queue.unbounded<Counts.Count>(),
    events: Queue.unbounded<WideEvents.WideEvent>(),
    writing: Effect.succeed({ now: 0, most: 0 })
  })
);
const store = Layer.effect(
  ConnectionStore.ConnectionStore,
  Effect.gen(function* () {
    const real = yield* ConnectionStore.ConnectionStore;
    const { written, writing: at } = yield* Seen;
    return ConnectionStore.ConnectionStore.of({
      ...real,
      countModelCall: (count) =>
        Effect.suspend(() => {
          at.now++;
          at.most = Math.max(at.most, at.now);
          return (writing.next ?? real.countModelCall)(count);
        }).pipe(
          Effect.andThen(Queue.offer(written, count)),
          Effect.ensuring(Effect.sync(() => void at.now--))
        )
    });
  })
);
const recording = WideEvents.layerWithSink.pipe(
  Layer.provide(
    Layer.effect(
      WideEvents.Sink,
      Seen.use(({ events }) =>
        Effect.succeed({
          write: (event: WideEvents.WideEvent) => Effect.asVoid(Queue.offer(events, event))
        })
      )
    )
  )
);
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    PATCHY_LIMITS_JSON: JSON.stringify({
      "models.counts.inFlight": 1,
      "models.counts.waiting": 1,
      "models.counts.deadline": 200
    })
  })
);
/** The lane's parts without the lane, for a test that makes its own and stops it. */
const parts = Layer.mergeAll(store, recording, config).pipe(
  Layer.provideMerge(seen),
  Layer.provideMerge(Pages.services(PidgeonSource.layer))
);

const count = (roleId: string): Counts.Count => ({
  companyId: "cmp_counts",
  roleId,
  failed: false,
  inputTokens: 1,
  outputTokens: 1
});
/** The next `model_count` events, `n` of them, as role and code, in order of role. */
const missedSorted = (n: number) =>
  Effect.gen(function* () {
    const said: Array<string> = [];
    for (let at = 0; at < n; at++) {
      const event = yield* missed;
      said.push(`${event.roleId} ${event.code}`);
    }
    return said.sort();
  });
/** The next `model_count` event, within a few seconds. */
const missed = Seen.use(({ events }) =>
  Effect.gen(function* () {
    while (true) {
      const event = yield* Queue.take(events);
      if (event.type === "model_count") return event;
    }
  })
).pipe(
  Effect.timeoutOrElse({
    duration: "5 seconds",
    orElse: () => Effect.die(new Error("No count was said to be missed."))
  })
);
/** The next count written, within a few seconds. */
const written = Seen.use(({ written }) => Queue.take(written)).pipe(
  Effect.timeoutOrElse({
    duration: "5 seconds",
    orElse: () => Effect.die(new Error("No count was written."))
  })
);
/** Writes that say each time one begins, then hold until released, or forever. */
const holding = Effect.gen(function* () {
  const entered = yield* Queue.unbounded<void>();
  const release = yield* Deferred.make<void>();
  writing.next = () =>
    Queue.offer(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
  return { entered: Queue.take(entered), release: Deferred.succeed(release, undefined) };
});
/**
 * One test's lane state from nothing: no write injected, no peak, nothing seen yet; and, however
 * the test ends, no write left injected for the next.
 */
const fresh = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const { writing: at, written, events } = yield* Seen;
    delete writing.next;
    at.most = at.now;
    yield* Queue.clear(written);
    yield* Queue.clear(events);
    return yield* test;
  }).pipe(Effect.ensuring(Effect.sync(() => void delete writing.next)));
/**
 * A lane of its own, with `limits`, which the test stops by closing `scope`. It is made in an
 * uninterruptible region, as a layer may be built: stopping it still ends its writes at once.
 */
const lane = (scope: Scope.Scope, limits: Record<string, number>) =>
  Counts.make.pipe(
    Effect.uninterruptible,
    Scope.provide(scope),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ PATCHY_LIMITS_JSON: JSON.stringify(limits) })
      )
    )
  );

it.layer(parts, { excludeTestServices: true })("the host's count lane", (it) => {
  it.effect(
    "holds one writer for a held write, drops a count past its backlog and says so, and never makes an offer wait",
    () =>
      fresh(
        Effect.scoped(
          Effect.gen(function* () {
            // A deadline far off, so a slow machine can't cancel the held write before its release.
            const counts = yield* lane(yield* Effect.scope, {
              "models.counts.inFlight": 1,
              "models.counts.waiting": 1,
              "models.counts.deadline": 60_000
            });
            const { entered, release } = yield* holding;
            yield* counts.count(count("role_first"));
            yield* entered;
            // The writer is held: one count waits, and the next has no room.
            yield* counts.count(count("role_second"));
            yield* counts.count(count("role_third"));
            assert.deepInclude(yield* missed, {
              type: "model_count",
              companyId: "cmp_counts",
              roleId: "role_third",
              outcome: "failure",
              code: "dropped"
            });
            // Released, the held count lands, then the one that waited, with the store's own write.
            delete writing.next;
            yield* release;
            assert.strictEqual((yield* written).roleId, "role_first");
            assert.strictEqual((yield* written).roleId, "role_second");
            assert.strictEqual((yield* Seen).writing.most, 1);
          })
        )
      )
  );

  it.effect(
    "cancels a write at its deadline, and says so, as it says one the database refused",
    () =>
      fresh(
        Effect.scoped(
          Effect.gen(function* () {
            const counts = yield* Counts.make;
            const { entered } = yield* holding;
            yield* counts.count(count("role_slow"));
            yield* entered;
            assert.deepInclude(yield* missed, { roleId: "role_slow", code: "timeout" });
            // Cancelled, it holds the writer no longer.
            assert.strictEqual((yield* Seen).writing.now, 0);
            writing.next = () => Effect.fail(new ConnectionStore.ModelsUnavailable({}));
            yield* counts.count(count("role_refused"));
            assert.deepInclude(yield* missed, { roleId: "role_refused", code: "failed" });
          })
        )
      )
  );

  it.effect(
    "stops at once with both writers held, saying each write cut off and each count dropped, never past two writes",
    () =>
      fresh(
        Effect.gen(function* () {
          const { writing: at, written } = yield* Seen;
          // Two writers and room for two, as production has two writers; a deadline far off,
          // so only stopping the lane can end the held writes.
          const scope = yield* Scope.make();
          const counts = yield* lane(scope, {
            "models.counts.inFlight": 2,
            "models.counts.waiting": 2,
            "models.counts.deadline": 60_000
          });
          const { entered } = yield* holding;
          yield* counts.count(count("role_held_1"));
          yield* counts.count(count("role_held_2"));
          yield* entered;
          yield* entered;
          yield* counts.count(count("role_waiting_1"));
          yield* counts.count(count("role_waiting_2"));
          const stopping = yield* Clock.currentTimeMillis;
          yield* Scope.close(scope, Exit.void);
          assert.isBelow((yield* Clock.currentTimeMillis) - stopping, 1_000);
          // Each held write is said cut off, maybe landed, and each waiting count dropped; one
          // offered after is refused and said too.
          assert.deepStrictEqual(yield* missedSorted(4), [
            "role_held_1 interrupted",
            "role_held_2 interrupted",
            "role_waiting_1 dropped",
            "role_waiting_2 dropped"
          ]);
          yield* counts.count(count("role_late"));
          assert.deepInclude(yield* missed, { roleId: "role_late", code: "dropped" });
          // No write began past the two writers, before or while stopping, and none landed.
          assert.strictEqual(at.most, 2);
          assert.strictEqual(at.now, 0);
          assert.strictEqual(yield* Queue.size(written), 0);
        })
      )
  );

  it.effect(
    "stops within one deadline while a write is held past an earlier one, saying it cut off and what waits dropped",
    () =>
      fresh(
        Effect.gen(function* () {
          const { writing: at } = yield* Seen;
          const scope = yield* Scope.make();
          const counts = yield* lane(scope, {
            "models.counts.inFlight": 1,
            "models.counts.waiting": 1,
            "models.counts.deadline": 1_000
          });
          const { entered } = yield* holding;
          // The first write is held past its deadline and cancelled; the next is held in turn.
          yield* counts.count(count("role_stalled"));
          yield* entered;
          yield* counts.count(count("role_next"));
          assert.deepInclude(yield* missed, { roleId: "role_stalled", code: "timeout" });
          yield* entered;
          yield* counts.count(count("role_queued"));
          const stopping = yield* Clock.currentTimeMillis;
          yield* Scope.close(scope, Exit.void);
          assert.isBelow((yield* Clock.currentTimeMillis) - stopping, 1_000);
          assert.deepStrictEqual(yield* missedSorted(2), [
            "role_next interrupted",
            "role_queued dropped"
          ]);
          assert.strictEqual(at.most, 1);
          assert.strictEqual(at.now, 0);
        })
      )
  );
});
