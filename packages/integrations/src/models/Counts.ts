/**
 * The host's one lane for model roles' day counts, off every call's path: a settled attempt's
 * count is offered here and never waited on. `models.counts.inFlight` writers take counts in the
 * order they came, each holding one platform database connection for at most
 * `models.counts.deadline`, from waiting for the connection to the statement's end; past
 * `models.counts.waiting` counts waiting, a count is dropped. A count dropped, past its deadline
 * or refused by the database is a `model_count` wide event with its company, role and why, and
 * nothing else, so a day that reads low says so to an operator. When the host stops, the counts
 * still waiting are written within one deadline, best effort.
 */
import * as WideEvents from "@patchy/analytics/wide-events";
import { DeploymentConfig } from "@patchy/limits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
  const missed = (count: Count, code: "dropped" | "timeout" | "failed") =>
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
  const write = (count: Count) =>
    store.countModelCall(count).pipe(
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () => missed(count, "timeout")
      }),
      Effect.exit,
      Effect.flatMap((exit) =>
        Exit.isFailure(exit) && !Exit.hasInterrupts(exit) ? missed(count, "failed") : Effect.void
      )
    );

  for (let writer = 0; writer < writers; writer++)
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(waiting), write)));
  // Runs before the writers are interrupted: what still waits is written within one deadline.
  yield* Effect.addFinalizer(() =>
    Queue.clear(waiting).pipe(
      Effect.flatMap((rest) =>
        Effect.forEach(rest, write, { concurrency: writers, discard: true })
      ),
      Effect.timeoutOrElse({ duration: deadline, orElse: () => Effect.void })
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
