/** Real PostgreSQL races exercise row locks, first-write initialization and deactivation. */
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Testing from "@patchy/sql/testing";
import { NodeCryptography } from "@patchy/core";
import { DEV_SEED } from "@patchy/auth/seed";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";

const design = {
  version: 1 as const,
  navigation: "top" as const,
  search: "main" as const,
  settings: "header" as const,
  navigationOrder: ["patches", "settings"]
};
const services = WorkspaceDesigns.layer.pipe(
  Layer.provideMerge(Testing.layer()),
  Layer.provide(NodeCryptography.layer)
);
const fresh = Effect.fn("workspaceRaceActor")(function* (name: string) {
  const sql = yield* SqlClient.SqlClient;
  const userId = `usr_workspace_race_${name}`;
  yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role) VALUES (${userId}, ${`clerk_${userId}`}, ${DEV_SEED.companyId}, ${`${name}@workspace-race.test`}, 'Workspace racer', 'member')`;
  return { companyId: DEV_SEED.companyId, userId };
});

it.layer(services)("workspace PostgreSQL concurrency", (it) => {
  it.effect(
    "serializes first-write request retries and two approvals against the absent head",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const actor = yield* fresh("first");
        const input = { requestId: "concurrent-retry", baseRevision: 0, design };
        const retries = yield* Effect.all(
          [store.propose(actor, input), store.propose(actor, input)],
          { concurrency: "unbounded" }
        );
        assert.strictEqual(retries[0].id, retries[1].id);
        const next = yield* store.propose(actor, {
          ...input,
          requestId: "competing-proposal",
          design: { ...design, navigation: "right" }
        });
        const outcomes = yield* Effect.all(
          [
            store.apply(actor, retries[0].id).pipe(Effect.result),
            store.apply(actor, next.id).pipe(Effect.result)
          ],
          { concurrency: "unbounded" }
        );
        assert.strictEqual(outcomes.filter(Result.isSuccess).length, 1);
        const failure = outcomes.find(Result.isFailure)!;
        assert.instanceOf(failure.failure, WorkspaceDesigns.WorkspaceStaleRevision);
        const context = yield* store.context(actor);
        assert.strictEqual(context.saved.revision, 1);
        assert.deepStrictEqual(
          context.saved.design,
          Result.isSuccess(outcomes[0]) ? design : { ...design, navigation: "right" }
        );
      })
  );

  it.effect("gives Apply/Discard and Apply/Restore a single coherent winner", () =>
    Effect.gen(function* () {
      const store = yield* WorkspaceDesigns.WorkspaceDesigns;
      const actor = yield* fresh("terminal");
      const selected = yield* store.propose(actor, {
        requestId: "terminal-request",
        baseRevision: 0,
        design
      });
      const outcomes = yield* Effect.all(
        [
          store.apply(actor, selected.id).pipe(Effect.result),
          store.discard(actor, selected.id).pipe(Effect.result)
        ],
        { concurrency: "unbounded" }
      );
      assert.strictEqual(outcomes.filter(Result.isSuccess).length, 1);
      const context = yield* store.context(actor, selected.id);
      assert.strictEqual(context.saved.revision, context.proposal!.status === "applied" ? 1 : 0);
      assert.instanceOf(
        outcomes.find(Result.isFailure)!.failure,
        WorkspaceDesigns.WorkspaceProposalClosed
      );
      const current = context.saved.revision;
      const second = yield* store.propose(actor, {
        requestId: "restore-request",
        baseRevision: current,
        design
      });
      const restoreChanges: ReadonlyArray<
        Effect.Effect<{ readonly revision: number }, WorkspaceDesigns.WorkspaceFailure>
      > = [store.apply(actor, second.id), store.restore(actor, current)];
      const restoreRace = yield* Effect.all(restoreChanges.map(Effect.result), {
        concurrency: "unbounded"
      });
      assert.strictEqual(restoreRace.filter(Result.isSuccess).length, 1);
      assert.instanceOf(
        restoreRace.find(Result.isFailure)!.failure,
        WorkspaceDesigns.WorkspaceStaleRevision
      );
      const final = yield* store.context(actor);
      assert.strictEqual(final.saved.revision, current + 1);
      assert.deepStrictEqual(final.saved.design, Result.isSuccess(restoreRace[0]!) ? design : null);
    })
  );

  it.effect("rechecks membership after waiting for the user lock held by deactivation", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* WorkspaceDesigns.WorkspaceDesigns;
      const actor = yield* fresh("deactivation");
      const selected = yield* store.propose(actor, {
        requestId: "deactivate-request",
        baseRevision: 0,
        design
      });
      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const deactivation = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${actor.userId}`;
            yield* Deferred.succeed(locked, undefined);
            yield* Deferred.await(release);
          })
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(locked);
      const approval = yield* store
        .apply(actor, selected.id)
        .pipe(Effect.result, Effect.forkScoped);
      // Wait for a real PostgreSQL lock waiter, not an arbitrary scheduling delay.
      yield* sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
      AND wait_event_type = 'Lock' AND query ILIKE '%FROM users%FOR UPDATE%'`.pipe(
        Effect.repeat({ until: (rows) => rows.length > 0 }),
        Effect.timeout("10 seconds"),
        TestClock.withLive
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(deactivation);
      const refused = yield* Fiber.join(approval);
      assert.isTrue(Result.isFailure(refused));
      if (Result.isFailure(refused))
        assert.instanceOf(refused.failure, WorkspaceDesigns.WorkspaceAccessDenied);
      const rows = yield* sql<{
        revision: string;
      }>`SELECT revision FROM workspace_designs WHERE user_id = ${actor.userId}`;
      assert.strictEqual(rows[0]!.revision, "0");
    }).pipe(Effect.scoped)
  );

  it.effect("recovers the same immutable proposal after interruption during COMMIT", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* WorkspaceDesigns.WorkspaceDesigns;
      const actor = yield* fresh("unknown");
      const input = { requestId: "unknown-outcome-request", baseRevision: 0, design };
      yield* Testing.interruptDuringCommit("workspace_proposals", store.propose(actor, input));
      const replay = yield* store.propose(actor, input);
      const rows = yield* sql<{
        id: string;
      }>`SELECT id FROM workspace_proposals WHERE company_id = ${actor.companyId} AND user_id = ${actor.userId}`;
      assert.deepStrictEqual(
        rows.map(({ id }) => id),
        [replay.id]
      );
    })
  );
});
