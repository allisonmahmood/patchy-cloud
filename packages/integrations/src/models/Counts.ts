/**
 * The host's one lane for model roles' day counts, off every call's path: a settled attempt's
 * count is offered here and never waited on. `models.counts.inFlight` writers take counts in the
 * order they came, each holding one platform database connection; `models.counts.deadline` after
 * a count began waiting for its connection, its write is cancelled, and the driver releases the
 * connection once the cancellation lands. Past `models.counts.waiting` counts waiting, a count
 * is dropped. A count dropped, cancelled or refused by the database is a `model_count` wide
 * event with its company, role and why, and nothing else, so a day that reads low says so to an
 * operator. When the host stops, the lane takes no more counts, drops those still waiting and
 * cuts off the writes it holds, which may have landed, saying each, so it never holds more than
 * its writers' connections: counts are best effort.
 */
import * as WideEvents from "@patchy/analytics/wide-events";
import { DeploymentConfig } from "@patchy/limits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as ConnectionStore from "../ConnectionStore.js";

/** One settled attempt's count: whether it answered, and the tokens its provider reported. */
export type Count = Parameters<ConnectionStore.ConnectionStore["Service"]["countModelCall"]>[0];

export class Counts extends Context.Service<
  Counts,
  {
    /** Offers a count to the lane, at once: it never fails, and never waits for the write. */
    readonly count: (count: Count) => Effect.Effect<void>;
  }
>()("@patchy/integrations/models/Counts") {}

export const make = Effect.gen(function* () {
  const store = yield* ConnectionStore.ConnectionStore;
  const wide = yield* WideEvents.WideEvents;
  const deployment = yield* DeploymentConfig.load;
  const writers = deployment.get("models.counts.inFlight");
  const deadline = deployment.get("models.counts.deadline");
  const waiting = yield* Queue.dropping<Count>(deployment.get("models.counts.waiting"));

  /** A count that didn't land, as its own event: the company, the role and why. */
  const missed = (count: Count, code: "dropped" | "timeout" | "failed" | "interrupted") =>
    wide.withEvent(
      {
        type: "model_count",
        companyId: count.companyId,
        roleId: count.roleId,
        outcome: "failure",
        code
      },
      Effect.void
    );
  // The write is interruptible where it runs, so its deadline cancels it, and stopping the
  // lane interrupts it, whatever region it was started from. A failure is said missed; an
  // interruption isn't a count's failure, so it ends the writer as it was meant to.
  const write = (count: Count) =>
    store.countModelCall(count).pipe(
      Effect.interruptible,
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () => missed(count, "timeout")
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause) ? Effect.failCause(cause) : missed(count, "failed")
      )
    );
  // A count taken is written or said: nothing can interrupt between taking it and its write,
  // and a write a stop cuts off is said `interrupted`, since whether it committed is unknown.
  const next = Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(restore(Queue.take(waiting)), (count) =>
      restore(write(count)).pipe(Effect.onInterrupt(() => missed(count, "interrupted")))
    )
  );

  const lane: Array<Fiber.Fiber<unknown, unknown>> = [];
  for (let writer = 0; writer < writers; writer++)
    lane.push(yield* Effect.forkScoped(Effect.interruptible(Effect.forever(next))));
  // Runs before the scope ends the writers: what still waits is taken and the queue shut in one
  // step, so no count lands unsaid, and each is said dropped; a later offer is refused, so
  // dropped too. Then every writer is signalled before any is awaited, so none goes on writing
  // while another stops, and each write cut off says so. Nothing new is written while the host
  // stops.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      const rest: Array<Count> = [];
      while (true) {
        const taken = Queue.takeUnsafe(waiting);
        if (taken === undefined || Exit.isFailure(taken)) break;
        rest.push(taken.value);
      }
      Queue.shutdownUnsafe(waiting);
      return rest;
    }).pipe(
      Effect.tap(() => Fiber.interruptAll(lane)),
      Effect.flatMap((rest) =>
        Effect.forEach(rest, (count) => missed(count, "dropped"), { discard: true })
      )
    )
  );

  return Counts.of({
    count: (count) =>
      Queue.offer(waiting, count).pipe(
        Effect.flatMap((offered) => (offered ? Effect.void : missed(count, "dropped")))
      )
  });
});

export const layer = Layer.effect(Counts, make);
