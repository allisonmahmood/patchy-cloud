import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Testing from "@patchy/sql/testing";
import { NodeCryptography } from "@patchy/core";
import { DEV_SEED } from "@patchy/auth/seed";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";

export const design = {
  version: 1 as const,
  navigation: "right" as const,
  search: "main" as const,
  settings: "header" as const,
  navigationOrder: ["settings", "patches"]
};
export const actor = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
const services = WorkspaceDesigns.layer.pipe(
  Layer.provideMerge(Testing.layer()),
  Layer.provide(NodeCryptography.layer)
);

it.layer(services)("personal workspace storage", (it) => {
  it.effect("keeps detached exact snapshots, scoped retries and historical Apply receipts", () =>
    Effect.gen(function* () {
      const store = yield* WorkspaceDesigns.WorkspaceDesigns;
      const initial = yield* store.context(actor);
      assert.deepStrictEqual(initial.saved, { revision: 0, design: null });
      assert.strictEqual(initial.interface.version, 1);
      assert.includeMembers(
        initial.interface.destinations.map(({ id }) => id),
        ["home", "patches", "agents", "settings"]
      );
      const input = { requestId: "retry-exact-1", baseRevision: 0, design };
      const first = yield* store.propose(actor, input);
      assert.deepStrictEqual((yield* store.context(actor)).saved, initial.saved);
      assert.deepStrictEqual(
        yield* store.propose(actor, { ...input, design: { ...design } }),
        first
      );
      assert.instanceOf(
        yield* store
          .propose(actor, { ...input, design: { ...design, navigation: "top" } })
          .pipe(Effect.flip),
        WorkspaceDesigns.WorkspaceRequestConflict
      );
      assert.deepStrictEqual(yield* store.apply(actor, first.id), { revision: 1 });
      assert.deepStrictEqual((yield* store.context(actor)).saved, { revision: 1, design });
      assert.deepStrictEqual(yield* store.restore(actor, 1), { revision: 2 });
      assert.deepStrictEqual(yield* store.apply(actor, first.id), { revision: 1 });
      assert.deepStrictEqual((yield* store.context(actor)).saved, { revision: 2, design: null });
      assert.strictEqual((yield* store.propose(actor, input)).id, first.id);
      assert.strictEqual((yield* store.propose(actor, input)).status, "applied");
      assert.deepStrictEqual(yield* store.restore(actor, 2), { revision: 3 });
      assert.instanceOf(
        yield* store.restore(actor, 2).pipe(Effect.flip),
        WorkspaceDesigns.WorkspaceStaleRevision
      );
    })
  );

  it.effect(
    "rejects invalid and stale proposals, idempotently discards, and preserves raw incompatible bytes",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const sql = yield* SqlClient.SqlClient;
        const saved = (yield* store.context(actor)).saved;
        assert.instanceOf(
          yield* store
            .propose(actor, {
              requestId: "invalid-extra",
              baseRevision: saved.revision,
              design: { ...design, code: "bad" }
            })
            .pipe(Effect.flip),
          WorkspaceDesigns.WorkspaceInvalidDesign
        );
        const first = yield* store.propose(actor, {
          requestId: "discard-first",
          baseRevision: saved.revision,
          design
        });
        yield* store.discard(actor, first.id);
        yield* store.discard(actor, first.id);
        assert.instanceOf(
          yield* store.apply(actor, first.id).pipe(Effect.flip),
          WorkspaceDesigns.WorkspaceProposalClosed
        );
        const second = yield* store.propose(actor, {
          requestId: "stale-second",
          baseRevision: saved.revision,
          design
        });
        yield* store.restore(actor, saved.revision);
        assert.instanceOf(
          yield* store.apply(actor, second.id).pipe(Effect.flip),
          WorkspaceDesigns.WorkspaceStaleRevision
        );
        assert.instanceOf(
          yield* store
            .propose(actor, { requestId: "stale-submit", baseRevision: saved.revision, design })
            .pipe(Effect.flip),
          WorkspaceDesigns.WorkspaceStaleRevision
        );
        yield* sql`UPDATE workspace_designs SET design = '{"version":99,"future":{"keep":[1,true]}}'::jsonb WHERE user_id = ${actor.userId}`;
        yield* sql`UPDATE workspace_proposals SET design = '{"version":99,"proposal":"keep"}'::jsonb WHERE id = ${second.id}`;
        const broken = yield* store.context(actor, second.id);
        assert.deepStrictEqual(broken.saved.design, { version: 99, future: { keep: [1, true] } });
        assert.deepStrictEqual(broken.proposal!.design, { version: 99, proposal: "keep" });
        assert.includeMembers(
          broken.problems.map(({ source }) => source),
          ["saved", "proposal"]
        );
        assert.instanceOf(
          yield* store.apply(actor, second.id).pipe(Effect.flip),
          WorkspaceDesigns.WorkspaceInvalidDesign
        );
        assert.deepStrictEqual((yield* store.context(actor)).saved, broken.saved);
        yield* store.restore(actor, broken.saved.revision);
        assert.isNull((yield* store.context(actor)).saved.design);
      })
  );

  it.effect(
    "checks current person/company ownership and deactivation for reads and every mutation",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const sql = yield* SqlClient.SqlClient;
        const revision = (yield* store.context(actor)).saved.revision;
        const selected = yield* store.propose(actor, {
          requestId: "ownership-proposal",
          baseRevision: revision,
          design
        });
        yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role) VALUES ('usr_workspace_other', 'clerk_workspace_other', ${actor.companyId}, 'workspace-other@example.test', 'Other', 'member')`;
        const other = { ...actor, userId: "usr_workspace_other" };
        assert.instanceOf(
          yield* store.context(other, selected.id).pipe(Effect.flip),
          WorkspaceDesigns.WorkspaceProposalNotFound
        );
        for (const change of [store.apply(other, selected.id), store.discard(other, selected.id)])
          assert.instanceOf(
            yield* change.pipe(Effect.flip),
            WorkspaceDesigns.WorkspaceProposalNotFound
          );
        assert.instanceOf(
          yield* store.context({ ...actor, companyId: "cmp_wrong" }, selected.id).pipe(Effect.flip),
          WorkspaceDesigns.WorkspaceAccessDenied
        );
        yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${actor.userId}`;
        for (const operation of [
          store.context(actor).pipe(Effect.asVoid),
          store
            .propose(actor, { requestId: "inactive-retry", baseRevision: revision, design })
            .pipe(Effect.asVoid),
          store.apply(actor, selected.id).pipe(Effect.asVoid),
          store.discard(actor, selected.id).pipe(Effect.asVoid),
          store.restore(actor, revision).pipe(Effect.asVoid)
        ] as ReadonlyArray<Effect.Effect<void, WorkspaceDesigns.WorkspaceFailure>>)
          assert.instanceOf(
            yield* operation.pipe(Effect.flip),
            WorkspaceDesigns.WorkspaceAccessDenied
          );
        yield* sql`UPDATE users SET deactivated_at = NULL WHERE id = ${actor.userId}`;
        assert.deepStrictEqual((yield* store.context(actor)).saved.revision, revision);
      })
  );

  it.effect("keeps large revisions exact and refuses overflow without changing state", () =>
    Effect.gen(function* () {
      const store = yield* WorkspaceDesigns.WorkspaceDesigns;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workspace_designs SET revision = 9007199254740990, design = NULL
        WHERE company_id = ${actor.companyId} AND user_id = ${actor.userId}`;
      assert.strictEqual((yield* store.context(actor)).saved.revision, Number.MAX_SAFE_INTEGER - 1);
      const final = yield* store.propose(actor, {
        requestId: "safe-integer-final",
        baseRevision: Number.MAX_SAFE_INTEGER - 1,
        design
      });
      assert.deepStrictEqual(yield* store.apply(actor, final.id), {
        revision: Number.MAX_SAFE_INTEGER
      });
      assert.instanceOf(
        yield* store.restore(actor, Number.MAX_SAFE_INTEGER).pipe(Effect.flip),
        WorkspaceDesigns.WorkspaceRevisionExhausted
      );
      assert.deepStrictEqual((yield* store.context(actor)).saved, {
        revision: Number.MAX_SAFE_INTEGER,
        design
      });
    })
  );
});
