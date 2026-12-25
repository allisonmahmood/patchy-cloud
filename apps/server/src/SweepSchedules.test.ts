import { assert, it } from "@effect/vitest";
import { AgentConnections } from "@patchy/auth";
import { Brain } from "@patchy/brain";
import { OrphanSweep } from "@patchy/company-database";
import { GithubFlows } from "@patchy/integrations";
import { ChangeKeys } from "@patchy/mcp";
import { DeletionSweep } from "@patchy/patches";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import * as Server from "./Server.js";

it.effect(
  "retries a defective orphan pass without stopping deletion, and cancels both on shutdown",
  () =>
    Effect.gen(function* () {
      const deletionRuns = yield* Queue.unbounded<number>();
      const orphanRuns = yield* Queue.unbounded<number>();
      const orphanInterrupted = yield* Deferred.make<void>();
      const secret = "postgres://private-user:private-password@database/internal";
      const logs: Array<{ message: unknown; cause: Cause.Cause<unknown> }> = [];
      let deletionPasses = 0;
      let orphanPasses = 0;
      let retryPasses = 0;
      let changeKeyPasses = 0;
      const deletion = Layer.succeed(DeletionSweep.DeletionSweep, {
        sweep: Effect.gen(function* () {
          yield* Queue.offer(deletionRuns, ++deletionPasses);
          return { deleted: 0, skipped: 0, failed: 0, orphanedObjects: 0 };
        })
      });
      const orphan = Layer.succeed(OrphanSweep.OrphanSweep, {
        sweep: Effect.gen(function* () {
          yield* Queue.offer(orphanRuns, ++orphanPasses);
          if (orphanPasses === 1) return yield* Effect.die(new Error(secret));
          // A later hung pass must not delay deletion's next tick either.
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => Deferred.succeed(orphanInterrupted, undefined))
          );
        })
      });
      const connections = Layer.succeed(
        AgentConnections.AgentConnections,
        AgentConnections.AgentConnections.of({
          create: () => Effect.die("not swept"),
          authenticate: () => Effect.die("not swept"),
          current: () => Effect.die("not swept"),
          chainOf: () => Effect.die("not swept"),
          refresh: () => Effect.die("not swept"),
          list: () => Effect.die("not swept"),
          ended: () => Effect.die("not swept"),
          disconnect: () => Effect.die("not swept"),
          sweepRetries: Effect.sync(() => void retryPasses++)
        })
      );
      const changeKeys = Layer.succeed(
        ChangeKeys.ChangeKeys,
        ChangeKeys.ChangeKeys.of({
          claim: () => Effect.die("not swept"),
          sweep: Effect.sync(() => void changeKeyPasses++)
        })
      );
      let brainPasses = 0;
      const brain = Layer.succeed(
        Brain.Brain,
        Brain.Brain.of({
          search: () => Effect.die("not swept"),
          count: () => Effect.die("not swept"),
          all: () => Effect.die("not swept"),
          mine: () => Effect.die("not swept"),
          add: () => Effect.die("not swept"),
          change: () => Effect.die("not swept"),
          remove: () => Effect.die("not swept"),
          bringBack: () => Effect.die("not swept"),
          team: {
            clearExpired: () => Effect.die("not swept"),
            hasNotes: () => Effect.die("not swept"),
            moveNotes: () => Effect.die("not swept"),
            deleteNotes: () => Effect.die("not swept")
          },
          sweep: Effect.sync(() => void brainPasses++)
        })
      );
      let signInPasses = 0;
      const githubFlows = Layer.succeed(
        GithubFlows.Flows,
        GithubFlows.Flows.of({
          start: () => Effect.die("not swept"),
          restart: () => Effect.die("not swept"),
          callback: () => Effect.die("not swept"),
          current: () => Effect.die("not swept"),
          listing: () => Effect.die("not swept"),
          verify: () => Effect.die("not swept"),
          installationOn: () => Effect.die("not swept"),
          revoke: () => Effect.die("not swept"),
          sweep: Effect.sync(() => void signInPasses++)
        })
      );
      const scope = yield* Scope.make();
      yield* Effect.gen(function* () {
        yield* Layer.buildWithScope(
          Server.sweeper.pipe(
            Layer.provide([deletion, orphan, connections, changeKeys, brain, githubFlows]),
            Layer.provide(
              Logger.layer([
                Logger.make((event) => {
                  logs.push({ message: event.message, cause: event.cause });
                })
              ])
            )
          ),
          scope
        );
        assert.strictEqual(yield* Queue.take(deletionRuns), 1);
        assert.strictEqual(yield* Queue.take(orphanRuns), 1);
        assert.strictEqual(changeKeyPasses, 1);
        // Retry copies are swept every 15 seconds, whatever the hourly sweeps are doing.
        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(retryPasses, 2);
        // Expired GitHub sign-ins are swept every minute.
        assert.strictEqual(signInPasses, 1);
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(signInPasses, 2);
        yield* TestClock.adjust("1 hour");
        assert.strictEqual(yield* Queue.take(deletionRuns), 2);
        assert.strictEqual(yield* Queue.take(orphanRuns), 2);
        // Change keys past their 24 hours are swept hourly.
        assert.strictEqual(changeKeyPasses, 2);
        yield* TestClock.adjust("1 hour");
        assert.strictEqual(yield* Queue.take(deletionRuns), 3);
        assert.strictEqual(orphanPasses, 2);
        assert.strictEqual(logs.length, 1);
        assert.notInclude(JSON.stringify(logs), secret);
      }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)));
      yield* Deferred.await(orphanInterrupted);
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(deletionPasses, 3);
      assert.strictEqual(orphanPasses, 2);
    })
);
