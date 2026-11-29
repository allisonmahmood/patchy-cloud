import { assert, it } from "@effect/vitest";
import * as WideEvents from "@patchy/analytics/wide-events";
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
 * dropped and said, as are one past its deadline and one the database refuses, and what still
 * waits when the host stops is written.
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
/** A write that says it began, then holds until released. */
const held = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  writing.next = () =>
    Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
  return { entered, release };
});

it.layer(parts, { excludeTestServices: true })("the host's count lane", (it) => {
  it.effect(
    "holds one writer for a held write, drops a count past its backlog and says so, and never makes an offer wait",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const counts = yield* Counts.make;
          const { entered, release } = yield* held;
          yield* counts.count(count("role_first"));
          yield* Deferred.await(entered);
          // The writer is held: one count waits, and the next has no room.
          yield* counts.count(count("role_second"));
          yield* counts.count(count("role_third"));
          const event = yield* missed;
          assert.deepInclude(event, {
            type: "model_count",
            companyId: "cmp_counts",
            roleId: "role_third",
            outcome: "failure",
            code: "dropped"
          });
          // Released, the held count lands, then the one that waited, with the store's own write.
          delete writing.next;
          yield* Deferred.succeed(release, undefined);
          assert.strictEqual((yield* written).roleId, "role_first");
          assert.strictEqual((yield* written).roleId, "role_second");
          assert.strictEqual((yield* Seen).writing.most, 1);
        })
      )
  );

  it.effect("says a count was missed past its deadline, and when the database refused it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const counts = yield* Counts.make;
        yield* held;
        yield* counts.count(count("role_slow"));
        assert.deepInclude(yield* missed, { roleId: "role_slow", code: "timeout" });
        writing.next = () => Effect.fail(new ConnectionStore.ModelsUnavailable({}));
        yield* counts.count(count("role_refused"));
        assert.deepInclude(yield* missed, { roleId: "role_refused", code: "failed" });
        delete writing.next;
      })
    )
  );

  it.effect("writes what still waits when the host stops", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const counts = yield* Counts.make.pipe(Scope.provide(scope));
      const { entered } = yield* held;
      yield* counts.count(count("role_held"));
      yield* Deferred.await(entered);
      yield* counts.count(count("role_waiting"));
      writing.next = () => Effect.void;
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual((yield* written).roleId, "role_waiting");
      delete writing.next;
    })
  );
});
