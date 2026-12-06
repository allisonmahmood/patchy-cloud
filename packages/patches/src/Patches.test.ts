import { assert, it } from "@effect/vitest";
import { Analytics } from "@patchy/analytics";
import { type HandlerDescriptors, type Manifest, sharedTableId, sharedStoreId } from "@patchy/api";
import { CompanyDatabases, Inventory } from "@patchy/company-database";
import { Wakes } from "@patchy/runtime/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import * as Patches from "./Patches.js";
import * as Fixtures from "./test/fixtures.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const { admin, quota, sibling, uploader, reader } = Fixtures.identities;
const owner = { userId: uploader.user.id, admin: false };
const administrator = { userId: admin.user.id, admin: true };
let counter = 0;
const events: Analytics.AnalyticsEvent[] = [];
const recordingAnalytics = Layer.succeed(
  Analytics.Analytics,
  Analytics.Analytics.of({ track: (event) => Effect.sync(() => void events.push(event)) })
);
/** The lifecycle events reported about one patch, in order, without its publishes. */
const reported = (patchId: string) =>
  events.filter(
    (event) =>
      event.name !== "patch.created" &&
      event.name !== "patch.updated" &&
      "patchId" in event.properties &&
      event.properties.patchId === patchId
  );

const input = (overrides: Partial<Patches.RecordInput> = {}): Patches.RecordInput => {
  const ordinal = ++counter;
  const patchId = overrides.patchId ?? `p${String(ordinal).padStart(11, "0")}`;
  return Fixtures.recordInput(uploader, {
    patchId,
    versionId: `ver_${patchId}_${ordinal}`,
    title: `Lifecycle ${ordinal}`,
    ...overrides
  });
};
const create = Effect.fn("PatchesTest.create")(function* (
  overrides: Partial<Patches.RecordInput> = {}
) {
  const request = input(overrides);
  yield* (yield* Patches.Patches).preflight(request);
  return yield* Fixtures.record(request);
});
const update = (patchId: string, overrides: Partial<Patches.RecordInput> = {}) =>
  Fixtures.record(input({ intent: "update", patchId, ...overrides }));
const stored = Effect.fn("PatchesTest.stored")(function* (patchId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT * FROM patches WHERE id = ${patchId}`;
  return rows[0]!;
});
const tableManifest = (name: string, shared = true): typeof Manifest.Type => ({
  ...Fixtures.manifest,
  name,
  tier: 1,
  tables: {
    notes: {
      description: "Notes keyed by id.",
      columns: { body: { kind: "text" } },
      indexes: {},
      shared
    }
  }
});
const declaration = (patchId: string, revision = 1) => ({
  kind: "sharedTable" as const,
  patchId,
  table: "notes",
  id: sharedTableId(patchId, "notes"),
  revision
});

it.layer(
  Patches.layer.pipe(Layer.provideMerge(recordingAnalytics), Layer.provideMerge(Fixtures.database))
)("Patches", (it) => {
  const moves: ReadonlyArray<{
    name: string;
    allowed: readonly Patches.PatchState[];
    run: (
      service: Patches.Patches["Service"],
      patchId: string,
      actor: Patches.Actor
    ) => Effect.Effect<
      unknown,
      | import("./Audiences.js").InvalidAudience
      | import("./Audiences.js").UpgradeRequired
      | Patches.LifecycleError
      | Patches.AdminRequired
      | Patches.Tier2NotPublic
      | SqlError
    >;
  }> = [
    { name: "retire", allowed: ["live"], run: (service, id, actor) => service.retire(id, actor) },
    {
      name: "delete",
      allowed: ["live", "retired"],
      run: (service, id, actor) => service.delete(id, actor)
    },
    {
      name: "restore",
      allowed: ["retired", "deleted"],
      run: (service, id, actor) => service.restore(id, actor)
    },
    {
      name: "rollback",
      allowed: ["live"],
      run: (service, id, actor) => service.rollback(id, actor, 1)
    },
    {
      name: "scope",
      allowed: ["live", "retired", "deleted"],
      run: (service, id, actor) =>
        service.setSharing({ patchId: id, actor: actor, audience: { kind: "public" } })
    },
    {
      name: "description",
      allowed: ["live", "retired"],
      run: (service, id, actor) => service.setDescription(id, actor, "New description")
    },
    {
      name: "reassign",
      allowed: ["live", "retired", "deleted"],
      run: (service, id, actor) => service.reassign(id, actor, reader.user.id)
    }
  ];

  it.effect("wakes source consumers after each committed sharing and lifecycle change", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const wakes = yield* Wakes.Wakes;
      const sql = yield* SqlClient.SqlClient;
      const databases = yield* CompanyDatabases.CompanyDatabases;
      yield* databases.ensureReady(uploader.company.id);
      const manifest = tableManifest("lifecycle-wakes");
      const request = input({ manifest });
      const key = `patch:${request.patchId}`;
      const revisions: string[] = [];
      yield* wakes.subscribe((keys) =>
        Effect.gen(function* () {
          if (!keys.includes(key)) return;
          assert.isTrue(Option.isNone(yield* Effect.serviceOption(sql.transactionService)));
          const rows = yield* sql<{ revision: string }>`
            SELECT lifecycle_revision::text AS revision FROM patches WHERE id = ${request.patchId}`;
          revisions.push(rows[0]?.revision ?? "-1");
        }).pipe(Effect.orDie)
      );
      yield* Fixtures.record(request);
      yield* update(request.patchId, { manifest: tableManifest(manifest.name!, false) });
      yield* update(request.patchId, { manifest });
      yield* service.setSharing({
        patchId: request.patchId,
        actor: owner,
        audience: { kind: "public" }
      });
      yield* service.rollback(request.patchId, owner, 1);
      const retired = yield* service.retire(request.patchId, owner);
      assert.strictEqual(retired.lifecycleRevision, "6");
      assert.isTrue(Option.isNone(yield* service.find(request.patchId)));
      yield* service.restore(request.patchId, owner);
      const deleted = yield* service.delete(request.patchId, owner);
      assert.strictEqual(deleted.lifecycleRevision, "8");
      yield* service.restore(request.patchId, owner);
      const restored = Option.getOrThrow(yield* service.find(request.patchId));
      assert.strictEqual(restored.version.id, request.versionId);
      assert.strictEqual(restored.patch.lifecycleRevision, "9");
      yield* service.recordOpen(reader.user.id, request.patchId, request.versionId);
      yield* service.delete(request.patchId, owner);
      yield* TestClock.adjust(30 * DAY);
      yield* service.purgeDeleted(request.patchId);
      assert.deepStrictEqual(revisions, ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "-1"]);
      // Reclaiming a patch forgets who opened it.
      assert.notInclude(
        (yield* service.opens(reader.user.id)).map((open) => open.patchId),
        request.patchId
      );
    }).pipe(Effect.scoped)
  );

  it.effect("keeps lifecycle counters exact beyond JavaScript's safe integer range", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const patch = yield* create();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE patches SET lifecycle_revision = 9007199254740992 WHERE id = ${patch.patchId}`;
      assert.strictEqual(
        (yield* service.retire(patch.patchId, owner)).lifecycleRevision,
        "9007199254740993"
      );
      assert.strictEqual(
        (yield* service.restore(patch.patchId, owner)).lifecycleRevision,
        "9007199254740994"
      );
    })
  );

  it.effect("reports each lifecycle change once, and nothing for a no-op or refusal", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const patch = yield* create();
      const { patchId } = patch;
      yield* service.setSharing({ patchId: patchId, actor: owner, audience: { kind: "company" } });
      yield* service.rollback(patchId, owner, 1);
      yield* service.setSharing({
        patchId: patchId,
        actor: administrator,
        audience: { kind: "public" }
      });
      yield* update(patchId);
      yield* service.rollback(patchId, owner, 1);
      yield* service.retire(patchId, administrator);
      yield* service.restore(patchId, owner);
      yield* service.reassign(patchId, administrator, uploader.user.id);
      yield* service.reassign(patchId, administrator, reader.user.id);
      yield* service.delete(patchId, administrator);
      assert.instanceOf(
        yield* service.retire(patchId, administrator).pipe(Effect.flip),
        Patches.WrongState
      );
      const by = (actor: Patches.Actor, ownerUserId = uploader.user.id) => ({
        principalId: actor.userId,
        companyId: uploader.company.id,
        properties: { patchId, ownerUserId, byAdmin: actor.admin }
      });
      const shared = by(administrator);
      const rolledBack = by(owner);
      const restored = by(owner);
      assert.deepStrictEqual(reported(patchId), [
        {
          name: "patch.shared",
          ...shared,
          properties: { ...shared.properties, scope: "public", previousScope: "company" }
        },
        {
          name: "patch.rolled_back",
          ...rolledBack,
          properties: { ...rolledBack.properties, versionNumber: 1, fromVersionNumber: 2 }
        },
        { name: "patch.retired", ...by(administrator) },
        {
          name: "patch.restored",
          ...restored,
          properties: { ...restored.properties, from: "retired" }
        },
        {
          name: "patch.reassigned",
          principalId: administrator.userId,
          companyId: uploader.company.id,
          properties: { patchId, ownerUserId: reader.user.id, fromUserId: uploader.user.id }
        },
        { name: "patch.deleted", ...by(administrator, reader.user.id) }
      ]);
    })
  );

  it.effect(
    "announces and reports only committed changes when a nested portal action rolls back",
    () =>
      Effect.gen(function* () {
        const service = yield* Patches.Patches;
        const first = yield* create();
        const second = yield* create();
        const batches: string[][] = [];
        yield* (yield* Wakes.Wakes).subscribe((keys) =>
          Effect.sync(() => {
            batches.push([...keys]);
          })
        );
        yield* service.withDependencyLock(owner.userId)(
          Effect.gen(function* () {
            yield* service.retire(first.patchId, owner);
            assert.strictEqual(
              yield* service
                .withDependencyLock(owner.userId)(
                  service.retire(second.patchId, owner).pipe(Effect.andThen(Effect.fail("cancel")))
                )
                .pipe(Effect.flip),
              "cancel"
            );
            assert.deepStrictEqual(batches, []);
            // Nothing reports before the outer transaction commits.
            assert.deepStrictEqual(reported(first.patchId), []);
          })
        );
        assert.deepStrictEqual(batches, [[`patch:${first.patchId}`]]);
        assert.deepStrictEqual(
          reported(first.patchId).map((event) => event.name),
          ["patch.retired"]
        );
        // A failed outermost action announces nothing either.
        yield* service
          .withDependencyLock(owner.userId)(
            service.retire(second.patchId, owner).pipe(Effect.andThen(Effect.fail("cancel")))
          )
          .pipe(Effect.flip);
        assert.deepStrictEqual(batches, [[`patch:${first.patchId}`]]);
        assert.deepStrictEqual(reported(second.patchId), []);
        assert.strictEqual((yield* stored(first.patchId)).lifecycle_revision, "2");
        assert.strictEqual((yield* stored(second.patchId)).lifecycle_revision, "1");
        assert.isTrue(Option.isSome(yield* service.find(second.patchId)));
      }).pipe(Effect.scoped)
  );

  it.effect("reports a caller's queued event only when the dependency lock commits", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const userEvents = (userId: string) =>
        events.filter(
          (event) => "userId" in event.properties && event.properties.userId === userId
        );
      const event = (userId: string): Analytics.AnalyticsEvent => ({
        name: "user.deactivated",
        principalId: administrator.userId,
        companyId: uploader.company.id,
        properties: { userId }
      });
      const rolledBack = yield* service
        .withDependencyLock(owner.userId)(
          service
            .reportOnCommit(event("usr_rolled_back"))
            .pipe(Effect.andThen(Effect.fail("cancel")))
        )
        .pipe(Effect.flip);
      assert.strictEqual(rolledBack, "cancel");
      assert.deepStrictEqual(userEvents("usr_rolled_back"), []);
      yield* service.withDependencyLock(owner.userId)(
        Effect.gen(function* () {
          yield* service.reportOnCommit(event("usr_committed"));
          assert.deepStrictEqual(userEvents("usr_committed"), []);
        })
      );
      assert.deepStrictEqual(userEvents("usr_committed"), [event("usr_committed")]);
      // Outside the lock there is no commit to wait for.
      const outside = yield* service.reportOnCommit(event("usr_outside")).pipe(Effect.exit);
      assert.isTrue(Exit.hasDies(outside));
    })
  );

  for (const actor of [owner, administrator]) {
    for (const state of ["live", "retired", "deleted"] as const) {
      it.effect(
        `applies every ${actor.admin ? "admin" : "owner"} move from ${state} atomically`,
        () =>
          Effect.gen(function* () {
            const service = yield* Patches.Patches;
            for (const move of moves) {
              const patch = yield* create();
              if (state === "retired") yield* service.retire(patch.patchId, owner);
              if (state === "deleted") yield* service.delete(patch.patchId, owner);
              const before = yield* stored(patch.patchId);
              yield* TestClock.adjust(1_000);
              if (move.name === "reassign" && !actor.admin) {
                const refused = yield* move.run(service, patch.patchId, actor).pipe(Effect.flip);
                assert.strictEqual(refused._tag, "AdminRequired");
                assert.deepStrictEqual(yield* stored(patch.patchId), before);
                continue;
              }
              if (!move.allowed.includes(state)) {
                const refused = yield* move.run(service, patch.patchId, actor).pipe(Effect.flip);
                assert.instanceOf(refused, Patches.WrongState);
                assert.strictEqual(refused.state, state);
                assert.deepStrictEqual(yield* stored(patch.patchId), before, move.name);
                continue;
              }
              yield* move.run(service, patch.patchId, actor);
              const after = yield* stored(patch.patchId);
              assert.strictEqual(after.last_changed_by, actor.userId, move.name);
              assert.deepStrictEqual(
                after.last_changed_at,
                DateTime.toDateUtc(yield* DateTime.now),
                move.name
              );
              if (move.name === "retire") assert.strictEqual(after.retired_by, actor.userId);
              if (move.name === "delete") {
                assert.strictEqual(after.deleted_by, actor.userId);
                assert.deepStrictEqual(after.retired_at, before.retired_at);
              }
              if (move.name === "restore") {
                assert.isNull(after.retired_at);
                assert.isNull(after.retired_by);
                assert.isNull(after.deleted_at);
                assert.isNull(after.deleted_by);
                assert.isTrue(Option.isSome(yield* service.find(patch.patchId)));
              }
              if (move.name === "description")
                assert.strictEqual(after.description_updated_by, actor.userId);
              if (move.name === "reassign") {
                assert.strictEqual(after.owner_user_id, reader.user.id);
                assert.strictEqual(after.reassigned_by, actor.userId);
              }
            }
          })
      );
    }
  }

  it.effect("checks company and ownership before every verb's state and validation", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO companies (id, handle, name) VALUES ('cmp_lifecycle_foreign', 'lifecycle-foreign', 'Foreign')`;
      yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
        VALUES ('usr_lifecycle_foreign', 'clerk_lifecycle_foreign', 'cmp_lifecycle_foreign', 'foreign@patchy.local', 'Foreign', 'admin')`;
      const outsider = { userId: "usr_lifecycle_foreign", admin: true };
      for (const state of ["live", "retired", "deleted"] as const) {
        const patch = yield* create();
        if (state === "retired") yield* service.retire(patch.patchId, owner);
        if (state === "deleted") yield* service.delete(patch.patchId, owner);
        const before = yield* stored(patch.patchId);
        for (const move of moves) {
          const refused = yield* move
            .run(service, patch.patchId, { userId: reader.user.id, admin: false })
            .pipe(Effect.flip);
          assert.instanceOf(refused, Patches.NotOwner);
          assert.deepStrictEqual(refused.owner, { id: uploader.user.id, name: uploader.user.name });
          assert.instanceOf(
            yield* move.run(service, patch.patchId, outsider).pipe(Effect.flip),
            Patches.PatchUnavailable
          );
        }
        assert.instanceOf(
          yield* service
            .setDescription(patch.patchId, { userId: reader.user.id, admin: false }, "\u0000")
            .pipe(Effect.flip),
          Patches.NotOwner
        );
        assert.instanceOf(
          yield* update(patch.patchId, {
            ownerUserId: reader.user.id,
            machineTokenId: reader.machine.id
          }).pipe(Effect.flip),
          Patches.NotOwner
        );
        assert.instanceOf(
          yield* service
            .authorizePublish({
              intent: "update",
              patchId: patch.patchId,
              ownerUserId: outsider.userId
            })
            .pipe(Effect.flip),
          Patches.PatchUnavailable
        );
        assert.deepStrictEqual(yield* stored(patch.patchId), before);
        yield* service.inventory(patch.patchId, reader.user.id);
        assert.instanceOf(
          yield* service.inventory(patch.patchId, outsider.userId).pipe(Effect.flip),
          Patches.PatchUnavailable
        );
      }
      const disabled = yield* create();
      yield* sql`UPDATE patches SET disabled_at = now() WHERE id = ${disabled.patchId}`;
      for (const move of moves) {
        assert.instanceOf(
          yield* move.run(service, disabled.patchId, administrator).pipe(Effect.flip),
          Patches.PatchUnavailable
        );
        assert.instanceOf(
          yield* move.run(service, "unknown", owner).pipe(Effect.flip),
          Patches.PatchUnavailable
        );
      }
      assert.instanceOf(
        yield* service.inventory(disabled.patchId, uploader.user.id).pipe(Effect.flip),
        Patches.PatchUnavailable
      );
      assert.isTrue(Option.isNone(yield* service.find(disabled.patchId)));
    })
  );

  it.effect("rechecks ownership and state when an authorized publish commits", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      for (const change of ["reassign", "retire", "delete"] as const) {
        const patch = yield* create();
        const request = input({ intent: "update", patchId: patch.patchId });
        yield* service.authorizePublish(request);
        yield* service.preflight(request);
        if (change === "reassign") {
          yield* service.reassign(patch.patchId, administrator, reader.user.id);
          yield* service.retire(patch.patchId, administrator);
        } else if (change === "retire") yield* service.retire(patch.patchId, owner);
        else yield* service.delete(patch.patchId, owner);
        const expected =
          change === "reassign"
            ? "NotOwner"
            : change === "retire"
              ? "PatchRetired"
              : "PatchDeleted";
        assert.strictEqual((yield* Fixtures.record(request).pipe(Effect.flip))._tag, expected);
        assert.strictEqual((yield* service.preflight(request).pipe(Effect.flip))._tag, expected);
        const sql = yield* SqlClient.SqlClient;
        const versions =
          yield* sql`SELECT id FROM patch_versions WHERE patch_id = ${patch.patchId}`;
        assert.deepStrictEqual(versions, [{ id: patch.versionId }]);
      }
      const owned = yield* create();
      assert.instanceOf(
        yield* update(owned.patchId, {
          ownerUserId: admin.user.id,
          machineTokenId: admin.machine.id
        }).pipe(Effect.flip),
        Patches.NotOwner
      );
    })
  );

  it.effect("validates active reassignment targets and leaves a no-op unstamped", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const patch = yield* create();
      const before = yield* stored(patch.patchId);
      yield* TestClock.adjust(DAY);
      yield* service.reassign(patch.patchId, administrator, uploader.user.id);
      assert.deepStrictEqual(yield* stored(patch.patchId), before);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role, deactivated_at)
        VALUES ('usr_lifecycle_inactive', 'clerk_lifecycle_inactive', ${uploader.company.id}, 'inactive@patchy.local', 'Inactive', 'member', now())`;
      for (const userId of ["usr_lifecycle_inactive", "usr_lifecycle_foreign", "unknown"]) {
        assert.instanceOf(
          yield* service.reassign(patch.patchId, administrator, userId).pipe(Effect.flip),
          Patches.InvalidOwner
        );
        assert.deepStrictEqual(yield* stored(patch.patchId), before);
      }
      const reassigned = yield* service.reassign(patch.patchId, administrator, admin.user.id);
      assert.strictEqual(reassigned.ownerUserId, admin.user.id);
      assert.strictEqual(reassigned.reassignedBy, admin.user.id);
      assert.strictEqual(
        (yield* update(patch.patchId, {
          ownerUserId: admin.user.id,
          machineTokenId: admin.machine.id
        })).versionNumber,
        2
      );
      assert.strictEqual(
        Option.getOrThrow(yield* service.find(patch.patchId, 1)).version.createdByMachineTokenId,
        uploader.machine.id
      );
    })
  );

  it.effect("normalizes descriptions by code point and stamps only changed text", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const patch = yield* create({ description: "  First\nparagraph \t here  " });
      assert.strictEqual(patch.description, "First paragraph here");
      yield* TestClock.adjust(DAY);
      const before = yield* stored(patch.patchId);
      yield* service.setDescription(patch.patchId, owner, " First\tparagraph\n here ");
      assert.deepStrictEqual(yield* stored(patch.patchId), before);
      const same = yield* update(patch.patchId, { description: "First paragraph here" });
      assert.strictEqual(same.descriptionUpdatedAt, patch.descriptionUpdatedAt);
      const astral = "\u{10400}".repeat(500);
      assert.strictEqual(
        (yield* service.setDescription(patch.patchId, administrator, astral)).description,
        astral
      );
      for (const text of [astral + "\u{10400}", "\u0000", "\u007f", "\u0085", " \n\t "]) {
        assert.instanceOf(
          yield* service.setDescription(patch.patchId, owner, text).pipe(Effect.flip),
          Patches.InvalidDescription
        );
      }
      yield* service.setDescription(patch.patchId, owner, "<script>literal</script>");
      const unchanged = yield* update(patch.patchId);
      assert.strictEqual(unchanged.description, "<script>literal</script>");
      const cleared = yield* service.setDescription(patch.patchId, owner, "");
      assert.strictEqual(cleared.description, "");
      const emptyBefore = yield* stored(patch.patchId);
      yield* TestClock.adjust(DAY);
      yield* service.setDescription(patch.patchId, administrator, "");
      assert.deepStrictEqual(yield* stored(patch.patchId), emptyBefore);
      const fromManifest = yield* create({
        manifest: { ...Fixtures.manifest, description: " Manifest description " }
      });
      assert.strictEqual(fromManifest.description, "Manifest description");
    })
  );

  it.effect("refuses reserved names before bytes and at commit", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      for (const name of ["patches", "connections"]) {
        const request = input({ manifest: { ...Fixtures.manifest, name } });
        assert.instanceOf(
          yield* service.preflight(request).pipe(Effect.flip),
          Patches.ReservedName
        );
        assert.instanceOf(yield* Fixtures.record(request).pipe(Effect.flip), Patches.ReservedName);
        assert.isTrue(Option.isNone(yield* service.find(request.patchId)));
      }
    })
  );

  it.effect("counts visits only while a patch is live", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const patch = yield* create();
      yield* service.recordVisit(patch.patchId);
      yield* service.recordVisit(patch.patchId);
      const sql = yield* SqlClient.SqlClient;
      const visits =
        yield* sql`SELECT visit_count::int AS count FROM patches WHERE id = ${patch.patchId}`;
      assert.deepStrictEqual(visits, [{ count: 2 }]);
      yield* service.retire(patch.patchId, administrator);
      yield* service.recordVisit(patch.patchId);
      assert.deepStrictEqual(
        yield* sql`SELECT visit_count::int AS count FROM patches WHERE id = ${patch.patchId}`,
        [{ count: 2 }]
      );
    })
  );

  it.effect("remembers each member's opens of live patches, halving every week", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 9, 1));
      const service = yield* Patches.Patches;
      const patch = yield* create();
      const open = (userId: string) =>
        Effect.map(service.opens(userId), (opens) =>
          opens.find((entry) => entry.patchId === patch.patchId)
        );
      // Only the member's first open of the patch says so; reopening it at once adds nothing.
      assert.isTrue(yield* service.recordOpen(reader.user.id, patch.patchId, patch.versionId));
      assert.isFalse(yield* service.recordOpen(reader.user.id, patch.patchId, patch.versionId));
      assert.closeTo((yield* open(reader.user.id))!.score, 1, 1e-9);
      assert.isUndefined(yield* open(quota.user.id));

      yield* TestClock.adjust(7 * DAY);
      assert.closeTo((yield* open(reader.user.id))!.score, 0.5, 1e-9);
      yield* service.recordOpen(reader.user.id, patch.patchId, patch.versionId);
      assert.closeTo((yield* open(reader.user.id))!.score, 1.5, 1e-9);

      // An open stamped earlier than the last one, from a clock behind or a slow request,
      // counts at its age and never moves the last open back.
      yield* TestClock.setTime(Date.UTC(2026, 9, 1));
      yield* service.recordOpen(reader.user.id, patch.patchId, patch.versionId);
      yield* TestClock.setTime(Date.UTC(2026, 9, 8));
      const late = (yield* open(reader.user.id))!;
      assert.closeTo(late.score, 2, 1e-9);
      assert.strictEqual(late.lastOpenedAt, new Date(Date.UTC(2026, 9, 8)).toISOString());

      // Reading v1 while v2 is current records nothing, so it isn't a first open either.
      const next = yield* update(patch.patchId);
      assert.isFalse(yield* service.recordOpen(quota.user.id, patch.patchId, patch.versionId));
      assert.isUndefined(yield* open(quota.user.id));
      assert.isTrue(yield* service.recordOpen(quota.user.id, patch.patchId, next.versionId));
      assert.closeTo((yield* open(quota.user.id))!.score, 1, 1e-9);

      yield* service.retire(patch.patchId, administrator);
      assert.isFalse(yield* service.recordOpen(admin.user.id, patch.patchId, next.versionId));
      assert.isUndefined(yield* open(admin.user.id));
      yield* service.recordOpen(reader.user.id, patch.patchId, next.versionId);
      assert.closeTo((yield* open(reader.user.id))!.score, 2, 1e-9);
    })
  );

  it.effect("counts reopens within 10 minutes of the last open once", () =>
    Effect.gen(function* () {
      const start = Date.UTC(2026, 9, 1);
      yield* TestClock.setTime(start);
      const service = yield* Patches.Patches;
      const patch = yield* create();
      const recorded = Effect.map(service.opens(reader.user.id), (opens) =>
        opens.find((entry) => entry.patchId === patch.patchId)!
      );
      const reopen = (after: number) =>
        Effect.andThen(
          TestClock.adjust(after),
          service.recordOpen(reader.user.id, patch.patchId, patch.versionId)
        );
      const halved = (millis: number) => 0.5 ** (millis / (7 * DAY));
      const almost = 10 * MINUTE - 1_000;
      yield* service.recordOpen(reader.user.id, patch.patchId, patch.versionId);

      // 9:59 after the last open adds nothing but still moves it, so the next is measured from
      // there: a patch reopened every few minutes counts once.
      yield* reopen(almost);
      const suppressed = yield* recorded;
      assert.closeTo(suppressed.score, halved(almost), 1e-9);
      assert.strictEqual(suppressed.lastOpenedAt, new Date(start + almost).toISOString());
      yield* reopen(almost);
      assert.closeTo((yield* recorded).score, halved(2 * almost), 1e-9);

      // Exactly 10:00 after the last counts.
      yield* reopen(10 * MINUTE);
      const last = start + 2 * almost + 10 * MINUTE;
      assert.closeTo((yield* recorded).score, 1 + halved(last - start), 1e-9);

      // An earlier open arriving late inside the window adds nothing and leaves the last open.
      yield* TestClock.setTime(last - 5 * MINUTE);
      yield* service.recordOpen(reader.user.id, patch.patchId, patch.versionId);
      yield* TestClock.setTime(last);
      const late = yield* recorded;
      assert.closeTo(late.score, 1 + halved(last - start), 1e-9);
      assert.strictEqual(late.lastOpenedAt, new Date(last).toISOString());
    })
  );

  it.effect("reads a decade-old open as nearly nothing and still counts the next one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 9, 1));
      const service = yield* Patches.Patches;
      const patch = yield* create();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO patch_opens (user_id, patch_id, last_opened_at, score)
        VALUES (${reader.user.id}, ${patch.patchId}, '2000-01-01T00:00:00Z', 50)`;
      const scoreOf = Effect.map(
        service.opens(reader.user.id),
        (opens) => opens.find((entry) => entry.patchId === patch.patchId)!.score
      );
      assert.isBelow(yield* scoreOf, 1e-6);
      yield* service.recordOpen(reader.user.id, patch.patchId, patch.versionId);
      assert.closeTo(yield* scoreOf, 1, 1e-9);
    })
  );

  it.effect("lets exactly one of a member's racing opens be their first", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const sql = yield* SqlClient.SqlClient;
      const patch = yield* create();
      // An unsettled insert of the same row holds every open on the primary key until it rolls back.
      const inserted = yield* Deferred.make<void>();
      const rollBack = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO patch_opens (user_id, patch_id, last_opened_at, score)
              VALUES (${reader.user.id}, ${patch.patchId}, now(), 1)`;
            yield* Deferred.succeed(inserted, undefined);
            yield* Deferred.await(rollBack);
            return yield* Effect.fail("rolled back" as const);
          })
        )
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(inserted);
      const opens = yield* Effect.all(
        Array.from({ length: 3 }, () =>
          service.recordOpen(reader.user.id, patch.patchId, patch.versionId)
        ),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkScoped);
      yield* sql`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`.pipe(
        Effect.repeat({ until: (rows) => rows.length === 3 })
      );
      yield* Deferred.succeed(rollBack, undefined);
      yield* Fiber.join(holder);
      assert.deepStrictEqual((yield* Fiber.join(opens)).filter(Boolean).length, 1);
      // They share one instant, so the two that follow the first add nothing.
      const recorded = (yield* service.opens(reader.user.id)).find(
        (entry) => entry.patchId === patch.patchId
      );
      assert.closeTo(recorded!.score, 1, 1e-9);
    })
  );

  it.effect("counts visits for the company's patch reads", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const patch = yield* create();
      yield* service.recordVisit(patch.patchId);
      const rows = yield* service.read({
        companyId: uploader.company.id,
        userId: uploader.user.id,
        canOpen: () => true,
        state: "all",
        patchRef: patch.patchId
      });
      assert.strictEqual(rows[0]?.visits, 1);
    })
  );

  it.effect(
    "defaults scope, preserves explicit scope across machines and serializes version numbers",
    () =>
      Effect.gen(function* () {
        const service = yield* Patches.Patches;
        const patch = yield* create();
        assert.strictEqual(patch.scope, "company");
        yield* service.setSharing({
          patchId: patch.patchId,
          actor: administrator,
          audience: { kind: "public" }
        });
        const before = Option.getOrThrow(yield* service.find(patch.patchId));
        yield* service.setSharing({
          patchId: patch.patchId,
          actor: owner,
          audience: { kind: "company" }
        });
        assert.deepStrictEqual(
          Option.getOrThrow(yield* service.find(patch.patchId)).version,
          before.version
        );
        assert.strictEqual(
          (yield* update(patch.patchId, { audience: { kind: "public" } })).scope,
          "public"
        );
        assert.strictEqual(
          (yield* update(patch.patchId, { machineTokenId: sibling.machine.id })).scope,
          "public"
        );
        const numbers = yield* Effect.all(
          [update(patch.patchId), update(patch.patchId), update(patch.patchId)],
          { concurrency: "unbounded" }
        );
        assert.deepStrictEqual(numbers.map((entry) => entry.versionNumber).sort(), [4, 5, 6]);
      })
  );

  it.effect("counts retained non-deleted patches for the owner quota", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const before = yield* service.countQuotaPatches(uploader.user.id);
      const kept = yield* create();
      const retired = yield* create();
      const deleted = yield* create();
      const disabled = yield* create();
      yield* update(kept.patchId);
      assert.strictEqual(yield* service.countQuotaPatches(uploader.user.id), before + 4);
      yield* service.retire(retired.patchId, owner);
      yield* service.delete(deleted.patchId, owner);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE patches SET disabled_at = now() WHERE id = ${disabled.patchId}`;
      assert.strictEqual(yield* service.countQuotaPatches(uploader.user.id), before + 2);
    })
  );

  it.effect("gates only creation on the owner quota, so restore and reassign may exceed it", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const actor = { userId: quota.user.id, admin: false };
      const asQuotaOwner = {
        ownerUserId: quota.user.id,
        machineTokenId: quota.machine.id,
        livePatchQuota: 1
      };
      const first = yield* create(asQuotaOwner);
      yield* service.delete(first.patchId, actor);
      const second = yield* create(asQuotaOwner);
      yield* service.restore(first.patchId, actor);
      const handedOver = yield* create();
      yield* service.reassign(handedOver.patchId, administrator, quota.user.id);
      assert.strictEqual(yield* service.countQuotaPatches(quota.user.id), 3);
      // Creation stays refused until the owner is back under the quota.
      for (const patch of [first, second, handedOver]) {
        assert.instanceOf(yield* create(asQuotaOwner).pipe(Effect.flip), Patches.PatchQuotaReached);
        yield* service.delete(patch.patchId, actor);
      }
      yield* create(asQuotaOwner);
    })
  );

  it.effect(
    "retains declarations across versions, excluding off dependants, and refuses unshare before DDL",
    () =>
      Effect.gen(function* () {
        const service = yield* Patches.Patches;
        const source = yield* create({ manifest: tableManifest("lifecycle-source") });
        const consumerManifest = {
          ...Fixtures.manifest,
          tier: 2 as const,
          uses: { notes: declaration(source.patchId) }
        };
        const consumer = yield* create({
          manifest: consumerManifest,
          ownerUserId: reader.user.id,
          machineTokenId: reader.machine.id
        });
        yield* update(consumer.patchId, {
          manifest: consumerManifest,
          ownerUserId: reader.user.id,
          machineTokenId: reader.machine.id
        });
        yield* update(consumer.patchId, {
          ownerUserId: reader.user.id,
          machineTokenId: reader.machine.id
        });
        for (const state of ["retired", "deleted", "disabled"] as const) {
          const off = yield* create({ manifest: consumerManifest });
          if (state === "retired") yield* service.retire(off.patchId, owner);
          else if (state === "deleted") yield* service.delete(off.patchId, owner);
          else {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE patches SET disabled_at = now() WHERE id = ${off.patchId}`;
          }
        }
        const expected = [
          {
            patchId: consumer.patchId,
            name: consumer.name,
            owner: { id: reader.user.id, name: reader.user.name }
          }
        ];
        for (const move of [service.retire, service.delete]) {
          const refused = yield* move(source.patchId, owner).pipe(Effect.flip);
          assert.instanceOf(refused, Patches.HasDependants);
          assert.deepStrictEqual(refused.dependants, expected);
        }
        const before = yield* service.inventory(source.patchId, reader.user.id);
        const unshared: typeof Manifest.Type = {
          ...tableManifest(source.name, false),
          tables: {
            notes: {
              description: "Notes keyed by id.",
              columns: { body: { kind: "text" }, extra: { kind: "text", optional: true } },
              indexes: {},
              shared: false
            }
          }
        };
        const request = input({ intent: "update", patchId: source.patchId, manifest: unshared });
        assert.instanceOf(
          yield* service.preflight(request).pipe(Effect.flip),
          Patches.HasDependants
        );
        const refused = yield* Fixtures.record(request).pipe(Effect.flip);
        assert.instanceOf(refused, Patches.HasDependants);
        assert.deepStrictEqual(refused.dependants, expected);
        assert.deepStrictEqual(yield* service.inventory(source.patchId, uploader.user.id), before);
        yield* update(source.patchId, { manifest: unshared, force: true });
        const afterUnshare = yield* service.inventory(source.patchId, reader.user.id);
        assert.isFalse(afterUnshare.tables.notes!.shared);
        assert.isDefined(afterUnshare.tables.notes!.columns.extra);
        // Republishing without `shared` reshares without needing `force`, even with live dependants.
        const reshared = yield* update(source.patchId, {
          manifest: {
            ...unshared,
            tables: {
              notes: {
                description: unshared.tables.notes!.description,
                columns: unshared.tables.notes!.columns,
                indexes: {}
              }
            }
          }
        });
        assert.include(reshared.warnings, "`notes` is now shared.");
        assert.isTrue(
          (yield* service.inventory(source.patchId, reader.user.id)).tables.notes!.shared
        );
        yield* update(source.patchId, { manifest: unshared, force: true });
        const inventory = yield* service.inventory(source.patchId, reader.user.id);
        assert.isFalse(inventory.tables.notes!.shared);
        yield* service.retire(source.patchId, owner, true);
        assert.instanceOf(
          yield* service
            .sharedTable(source.patchId, "notes", uploader.company.id, uploader.user.id)
            .pipe(Effect.flip),
          Patches.PatchNotOpenable
        );
        yield* service.delete(source.patchId, owner);
        assert.deepStrictEqual(yield* service.inventory(source.patchId, reader.user.id), inventory);
      })
  );

  it.effect("preserves shared stores through omission and rollback and gates reverse states", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const manifest = {
        ...Fixtures.manifest,
        name: "store-lifecycle-source",
        files: { photos: { description: "Photos keyed by file name.", shared: true } }
      };
      const source = yield* create({ manifest });
      const use = {
        kind: "sharedStore" as const,
        patchId: source.patchId,
        store: "photos",
        id: sharedStoreId(source.patchId, "photos"),
        revision: source.schemaRevision
      };
      assert.instanceOf(
        yield* service
          .sharedStore(source.patchId, "photos", "another-company", uploader.user.id)
          .pipe(Effect.flip),
        Patches.PatchNotOpenable
      );
      for (const invalid of [
        { ...use, id: `${source.patchId}/anotherStore` },
        { ...use, store: "missing", id: sharedStoreId(source.patchId, "missing") }
      ]) {
        const refused = yield* create({
          manifest: { ...Fixtures.manifest, tier: 2, uses: { photos: invalid } }
        }).pipe(Effect.flip);
        assert.instanceOf(refused, Patches.PatchNotOpenable);
      }
      const consumer = yield* create({
        manifest: { ...Fixtures.manifest, tier: 2, uses: { photos: use } },
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id
      });
      const expected = [
        {
          patchId: consumer.patchId,
          name: consumer.name,
          owner: { id: reader.user.id, name: reader.user.name }
        }
      ];
      yield* update(source.patchId, { manifest: { ...Fixtures.manifest, name: source.name } });
      yield* update(consumer.patchId, {
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id
      });
      yield* service.rollback(consumer.patchId, { userId: reader.user.id, admin: false }, 1);
      assert.isTrue(
        (yield* service.sharedStore(
          source.patchId,
          "photos",
          uploader.company.id,
          uploader.user.id
        )).definition.shared
      );
      const before = yield* stored(source.patchId);
      const unshared = {
        ...manifest,
        files: { photos: { description: manifest.files.photos.description, shared: false } }
      };
      const attempt = input({ intent: "update", patchId: source.patchId, manifest: unshared });
      for (const operation of [
        service.preflight(attempt),
        Fixtures.record(attempt),
        service.retire(source.patchId, owner),
        service.delete(source.patchId, owner)
      ]) {
        const refusal = yield* operation.pipe(Effect.flip);
        assert.instanceOf(refusal, Patches.HasDependants);
        assert.deepStrictEqual((refusal as Patches.HasDependants).dependants, expected);
      }
      yield* update(source.patchId, { manifest: unshared, force: true });
      const inventory = yield* service.inventory(source.patchId, reader.user.id);
      assert.strictEqual(inventory.schemaRevision, source.schemaRevision + 1);
      assert.isFalse(inventory.files.photos!.shared);
      assert.strictEqual(
        (yield* stored(source.patchId)).lifecycle_revision,
        (BigInt(String(before.lifecycle_revision)) + 1n).toString()
      );
      const denied = yield* service
        .sharedStore(source.patchId, "photos", uploader.company.id, uploader.user.id)
        .pipe(Effect.flip);
      assert.instanceOf(denied, Patches.PatchNotOpenable);
      assert.strictEqual(denied.store, "photos");
      assert.isUndefined(denied.table);
      yield* service.rollback(source.patchId, owner, 1);
      assert.instanceOf(
        yield* service
          .sharedStore(source.patchId, "photos", uploader.company.id, uploader.user.id)
          .pipe(Effect.flip),
        Patches.PatchNotOpenable
      );
      yield* update(source.patchId, { manifest });
      assert.isTrue(
        (yield* service.sharedStore(
          source.patchId,
          "photos",
          uploader.company.id,
          uploader.user.id
        )).definition.shared
      );
      const stale = yield* update(consumer.patchId, {
        manifest: { ...Fixtures.manifest, tier: 2, uses: { photos: use } },
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id
      });
      assert.isTrue(
        stale.warnings.some(
          (warning) => warning.includes("Shared store") && warning.includes("behind")
        )
      );
      const access = {
        companyId: uploader.company.id,
        userId: uploader.user.id,
        canOpen: () => true
      };
      const card = yield* service.portalCard(source.patchId, access);
      assert.deepStrictEqual(card.dependants, [{ ...expected[0]!, store: "photos" }]);
      // `list` answers the same patches by the same rule, without the edges `read` scans for.
      const all = { ...access, state: "all" as const };
      const read = yield* service.read(all);
      assert.isTrue(read.some((row) => row.dependants.length > 0 || row.reads.length > 0));
      assert.deepStrictEqual(
        yield* service.list(all),
        read.map(
          ({ patch, access, audience, owner, currentVersion, tier, publishedAt, visits }) => ({
            patch,
            access,
            audience,
            owner,
            currentVersion,
            tier,
            publishedAt,
            visits
          })
        )
      );
      yield* service.retire(source.patchId, owner, true);
      yield* service.retire(consumer.patchId, { userId: reader.user.id, admin: false });
      const off = yield* service.restore(consumer.patchId, administrator).pipe(Effect.flip);
      assert.instanceOf(off, Patches.SourcesOff);
      assert.deepStrictEqual((off as Patches.SourcesOff).sources, [
        {
          patchId: source.patchId,
          name: source.name,
          store: "photos",
          state: "retired"
        }
      ]);
      yield* service.restore(source.patchId, owner);
      yield* service.restore(consumer.patchId, administrator);
      assert.isTrue(
        (yield* service.sharedStore(
          source.patchId,
          "photos",
          uploader.company.id,
          uploader.user.id
        )).definition.shared
      );
      yield* service.delete(source.patchId, owner, true);
      assert.instanceOf(
        yield* service
          .sharedStore(source.patchId, "photos", uploader.company.id, uploader.user.id)
          .pipe(Effect.flip),
        Patches.PatchNotOpenable
      );
      yield* service.restore(source.patchId, owner);
      assert.isTrue(
        (yield* service.sharedStore(
          source.patchId,
          "photos",
          uploader.company.id,
          uploader.user.id
        )).definition.shared
      );
      yield* service.delete(source.patchId, owner, true);
      yield* TestClock.adjust(30 * DAY);
      yield* service.purgeDeleted(source.patchId);
      const replacement = yield* create({ manifest });
      assert.notStrictEqual(replacement.patchId, source.patchId);
      assert.instanceOf(
        yield* service
          .sharedStore(source.patchId, "photos", uploader.company.id, uploader.user.id)
          .pipe(Effect.flip),
        Patches.PatchNotOpenable
      );
    })
  );

  it.effect("restore reports current-version sources as retired, deleted and gone", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const sources = [];
      for (const state of ["retired", "deleted", "gone", "older"])
        sources.push(yield* create({ manifest: tableManifest(`lifecycle-${state}`) }));
      const [retired, deleted, gone, older] = sources;
      const consumer = yield* create({
        manifest: { ...Fixtures.manifest, tier: 2, uses: { old: declaration(older!.patchId) } }
      });
      yield* update(consumer.patchId, {
        manifest: {
          ...Fixtures.manifest,
          tier: 2,
          uses: {
            retired: declaration(retired!.patchId),
            deleted: declaration(deleted!.patchId),
            gone: declaration(gone!.patchId)
          }
        }
      });
      yield* service.retire(consumer.patchId, owner);
      yield* service.retire(retired!.patchId, owner);
      yield* service.retire(older!.patchId, owner);
      yield* service.delete(deleted!.patchId, owner);
      yield* service.delete(gone!.patchId, owner);
      yield* TestClock.adjust(30 * DAY);
      yield* service.purgeDeleted(gone!.patchId);
      const refused = yield* service.restore(consumer.patchId, owner).pipe(Effect.flip);
      assert.instanceOf(refused, Patches.SourcesOff);
      assert.deepStrictEqual(refused.sources, [
        { patchId: retired!.patchId, name: retired!.name, table: "notes", state: "retired" },
        { patchId: deleted!.patchId, name: deleted!.name, table: "notes", state: "deleted" },
        { patchId: gone!.patchId, table: "notes", state: "gone" }
      ]);
      assert.strictEqual(
        (yield* service.restore(consumer.patchId, administrator, true)).state,
        "live"
      );
      yield* service.restore(retired!.patchId, owner);
      assert.strictEqual(
        (yield* service.sharedTable(
          retired!.patchId,
          "notes",
          uploader.company.id,
          uploader.user.id
        )).patchId,
        retired!.patchId
      );
    })
  );

  it.effect(
    "rolls back only the pointer, keeping cumulative inventory, sharing, name and description",
    () =>
      Effect.gen(function* () {
        const service = yield* Patches.Patches;
        const first = yield* create({
          manifest: tableManifest("lifecycle-rollback"),
          description: "First"
        });
        const secondManifest: typeof Manifest.Type = {
          ...tableManifest("lifecycle-renamed", false),
          tables: {
            notes: {
              description: "Notes keyed by id.",
              columns: { body: { kind: "text" }, extra: { kind: "text", optional: true } },
              indexes: {},
              shared: false
            }
          }
        };
        const second = yield* update(first.patchId, {
          manifest: secondManifest,
          description: "Second",
          machineTokenId: sibling.machine.id
        });
        const before = yield* service.inventory(first.patchId, reader.user.id);
        const rolled = yield* service.rollback(first.patchId, administrator, 1);
        assert.strictEqual(rolled.currentVersion, 1);
        assert.strictEqual(rolled.patch.currentVersionId, first.versionId);
        assert.strictEqual(rolled.patch.name, second.name);
        assert.strictEqual(rolled.patch.description, "Second");
        assert.strictEqual(rolled.patch.descriptionUpdatedAt, second.descriptionUpdatedAt);
        assert.deepStrictEqual(yield* service.inventory(first.patchId, reader.user.id), before);
        assert.strictEqual(
          Option.getOrThrow(yield* service.find(first.patchId)).version.createdByMachineTokenId,
          uploader.machine.id
        );
        assert.instanceOf(
          yield* service.rollback(first.patchId, owner, 999).pipe(Effect.flip),
          Patches.VersionUnavailable
        );
        const third = yield* update(first.patchId, { manifest: secondManifest });
        assert.strictEqual(third.versionNumber, 3);
        assert.strictEqual(
          Option.getOrThrow(yield* service.find(first.patchId)).version.id,
          third.versionId
        );
        assert.deepStrictEqual(
          { ...Option.getOrThrow(yield* service.resolveName(uploader.company.handle, first.name)) },
          { patchId: first.patchId, name: second.name, current: false }
        );
      })
  );

  it.effect(
    "restores the original inventory and address but refuses the exact recovery deadline",
    () =>
      Effect.gen(function* () {
        const service = yield* Patches.Patches;
        const patch = yield* create({ manifest: tableManifest("lifecycle-recovery") });
        const companies = yield* CompanyDatabases.CompanyDatabases;
        const inventory = yield* Inventory.Inventory;
        const before = yield* companies.withCompany(uploader.company.id)(
          inventory.read(patch.patchId)
        );
        yield* service.retire(patch.patchId, administrator);
        const deleted = yield* service.delete(patch.patchId, owner);
        assert.isNotNull(deleted.retiredAt);
        assert.strictEqual(Date.parse(deleted.purgeAt!) - Date.parse(deleted.deletedAt!), 30 * DAY);
        assert.strictEqual(
          Option.getOrThrow(yield* service.resolveName(uploader.company.handle, patch.name))
            .patchId,
          patch.patchId
        );
        yield* TestClock.adjust(30 * DAY - 1);
        const restored = yield* service.restore(patch.patchId, owner);
        assert.strictEqual(restored.name, patch.name);
        assert.isNull(restored.purgeAt);
        assert.deepStrictEqual(
          yield* companies.withCompany(uploader.company.id)(inventory.read(patch.patchId)),
          before
        );
        const deletedAgain = yield* service.delete(patch.patchId, owner);
        yield* TestClock.adjust(30 * DAY);
        const refused = yield* service
          .restore(patch.patchId, administrator, true)
          .pipe(Effect.flip);
        assert.instanceOf(refused, Patches.PatchDeleted);
        assert.strictEqual(refused.purgeAt, deletedAgain.purgeAt);
      })
  );

  it.effect("reserves an off patch's former names until reclamation", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      for (const state of ["retired", "deleted"] as const) {
        const formerName = `former-${state}`;
        const original = yield* create({ manifest: { ...Fixtures.manifest, name: formerName } });
        yield* update(original.patchId, {
          manifest: { ...Fixtures.manifest, name: `renamed-${state}` }
        });
        if (state === "retired") yield* service.retire(original.patchId, owner);
        else yield* service.delete(original.patchId, owner);
        const taker = input({ manifest: { ...Fixtures.manifest, name: formerName } });
        for (const attempt of [service.preflight(taker), Fixtures.record(taker)]) {
          const exit = yield* Effect.exit(attempt);
          assert.isTrue(Exit.isFailure(exit), `${state} former name was reusable`);
          if (Exit.isFailure(exit)) assert.instanceOf(Cause.squash(exit.cause), Patches.NameTaken);
        }
        yield* service.restore(original.patchId, owner);
        assert.strictEqual(
          Option.getOrThrow(yield* service.resolveName(uploader.company.handle, formerName))
            .patchId,
          original.patchId
        );
        if (state === "deleted") {
          yield* service.delete(original.patchId, owner);
          yield* TestClock.adjust(30 * DAY);
          yield* service.purgeDeleted(original.patchId);
        }
        // A live patch's former name, or a reclaimed one, is free to take.
        const taken = yield* create({ manifest: { ...Fixtures.manifest, name: formerName } });
        assert.strictEqual(taken.name, formerName);
      }
    })
  );

  it.effect("backfills missing names in creation order without changing existing names", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const named = yield* create({ title: "Backfill Report" });
      const later = yield* create({ title: "Bäckfill Réport" });
      const earlier = yield* create({ title: "BACKFILL___REPORT!" });
      const deleted = yield* create({ title: "Backfill Report" });
      yield* service.delete(deleted.patchId, owner);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM patch_names WHERE patch_id IN (${earlier.patchId}, ${later.patchId})`;
      yield* sql`UPDATE patches SET created_at = '2020-01-02'::timestamptz WHERE id = ${earlier.patchId}`;
      yield* sql`UPDATE patches SET created_at = '2020-01-03'::timestamptz WHERE id = ${later.patchId}`;
      yield* sql`UPDATE patches SET title = 'Already named title' WHERE id = ${named.patchId}`;
      for (let run = 0; run < 2; run++) {
        yield* Patches.backfillNames();
        for (const [patchId, name] of [
          [named.patchId, "backfill-report"],
          [earlier.patchId, "backfill-report-2"],
          [later.patchId, "backfill-report-3"]
        ] as const) {
          assert.strictEqual(Option.getOrThrow(yield* service.find(patchId)).patch.name, name);
          assert.deepStrictEqual(
            { ...Option.getOrThrow(yield* service.resolveName(uploader.company.handle, name)) },
            { patchId, name, current: true }
          );
        }
        assert.strictEqual(
          Option.getOrThrow(
            yield* service.resolveName(uploader.company.handle, "backfill-report-4")
          ).patchId,
          deleted.patchId
        );
      }
    })
  );

  for (const [admission, change] of [
    ["publish", "retire"],
    ["publish", "delete"],
    ["publish", "unshare"],
    ["restore", "retire"]
  ] as const) {
    it.effect(`fences ${change} against an uncommitted consumer ${admission}`, () =>
      Effect.gen(function* () {
        const service = yield* Patches.Patches;
        const sql = yield* SqlClient.SqlClient;
        const sourceManifest = tableManifest(`fence-${admission}-${change}`);
        const source = yield* create({ manifest: sourceManifest });
        const request = input({
          manifest: { ...Fixtures.manifest, tier: 2, uses: { notes: declaration(source.patchId) } }
        });
        yield* service.preflight(request);
        if (admission === "restore") {
          yield* Fixtures.record(request);
          yield* service.retire(request.patchId, owner);
        }
        const admitted = yield* Deferred.make<void>();
        const commit = yield* Deferred.make<void>();
        const admitting = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (admission === "restore") yield* service.restore(request.patchId, owner);
              else yield* Fixtures.record(request);
              yield* Deferred.succeed(admitted, undefined);
              yield* Deferred.await(commit);
            })
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(admitted);
        const changingPid = yield* Deferred.make<number>();
        const changing = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [row] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
              yield* Deferred.succeed(changingPid, row!.pid);
              if (change === "retire") yield* service.retire(source.patchId, owner);
              else if (change === "delete") yield* service.delete(source.patchId, owner);
              else
                yield* update(source.patchId, {
                  manifest: tableManifest(sourceManifest.name!, false)
                });
            })
          )
          .pipe(Effect.catchTags({ HasDependants: Effect.succeed }), Effect.forkScoped);
        const pid = yield* Deferred.await(changingPid);
        const waiting = yield* Effect.raceFirst(
          sql<{ waiting: boolean }>`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE pid = ${pid} AND wait_event_type = 'Lock'
          ) AS waiting`.pipe(Effect.repeat({ until: (rows) => rows[0]!.waiting }), Effect.as(true)),
          Fiber.await(changing).pipe(Effect.as(false))
        );
        yield* Deferred.succeed(commit, undefined);
        yield* Fiber.join(admitting);
        const refusal = yield* Fiber.join(changing);
        assert.isTrue(waiting, "the source change must wait for the consumer's commit");
        assert.instanceOf(refusal, Patches.HasDependants);
        assert.deepStrictEqual(
          refusal.dependants.map(({ patchId }) => patchId),
          [request.patchId]
        );
        assert.isTrue(Option.isSome(yield* service.find(source.patchId)));
        assert.strictEqual(
          (yield* service.inventory(source.patchId, owner.userId)).tables.notes?.shared,
          true
        );
      }).pipe(Effect.scoped)
    );
  }
});

it.layer(
  Patches.layer.pipe(Layer.provideMerge(Analytics.layerNoop), Layer.provideMerge(Fixtures.database))
)("Patches reads", (it) => {
  const access: Patches.ReadAccess = {
    companyId: uploader.company.id,
    userId: reader.user.id,
    canOpen: () => true
  };

  it.effect("distinguishes an unavailable company database from confirmed empty inventory", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const databases = yield* CompanyDatabases.CompanyDatabases;
      const empty = yield* create({ manifest: { ...Fixtures.manifest, name: "read-empty" } });
      assert.isNull(yield* service.companyInventory(empty.patchId, access));
      yield* databases.claim(uploader.company.id);
      assert.isNull(yield* service.companyInventory(empty.patchId, access));
      yield* databases.ensureReady(uploader.company.id);
      const confirmed = yield* service.companyInventory(empty.patchId, access);
      assert.isNotNull(confirmed);
      assert.deepStrictEqual(confirmed!.tables, {});
      assert.deepStrictEqual(confirmed!.files, {});

      const source = yield* create({ manifest: tableManifest("read-cumulative") });
      const before = yield* service.companyInventory(source.patchId, access);
      yield* update(source.patchId, {
        manifest: { ...Fixtures.manifest, name: source.name }
      });
      assert.deepStrictEqual(yield* service.companyInventory(source.patchId, access), before);
      assert.strictEqual(before!.tables.notes!.description, "Notes keyed by id.");
      assert.strictEqual(before!.tables.notes!.columns.body!.kind, "text");
      assert.isTrue(before!.tables.notes!.shared);
      const [detail] = yield* service.read({ ...access, state: "live", patchRef: source.name });
      assert.strictEqual(detail!.currentVersion, 2);
      assert.strictEqual(detail!.tier, 1);
    })
  );

  it.effect("resolves current names and canonical ids before enforcing the requested state", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const first = yield* create({
        manifest: { ...Fixtures.manifest, name: "read-former-name" }
      });
      const live = yield* update(first.patchId, {
        manifest: { ...Fixtures.manifest, name: "read-current-name" }
      });
      const retired = yield* create({
        manifest: { ...Fixtures.manifest, name: "read-ref-retired" }
      });
      const deleted = yield* create({
        manifest: { ...Fixtures.manifest, name: "read-ref-deleted" }
      });
      yield* service.retire(retired.patchId, owner);
      const deletedPatch = yield* service.delete(deleted.patchId, owner);
      for (const [patchRef, state, actual] of [
        [retired.name, "live", "retired"],
        [deleted.patchId, "live", "deleted"],
        [live.name, "retired", "live"]
      ] as const) {
        const refused = yield* service.read({ ...access, state, patchRef }).pipe(Effect.flip);
        assert.instanceOf(refused, Patches.WrongState);
        assert.strictEqual(refused.state, actual);
      }
      for (const patchRef of [first.name, deleted.name, "unknown"]) {
        assert.instanceOf(
          yield* service.read({ ...access, state: "all", patchRef }).pipe(Effect.flip),
          Patches.PatchUnavailable
        );
      }
      const [detail] = yield* service.read({
        ...access,
        state: "all",
        patchRef: deleted.patchId
      });
      assert.strictEqual(detail!.patch.state, "deleted");
      assert.strictEqual(detail!.patch.purgeAt, deletedPatch.purgeAt);
      assert.strictEqual(
        Date.parse(detail!.patch.purgeAt!) - Date.parse(detail!.patch.deletedAt!),
        30 * DAY
      );
      yield* TestClock.adjust(30 * DAY);
      yield* service.purgeDeleted(deleted.patchId);
      assert.instanceOf(
        yield* service
          .read({
            ...access,
            state: "all",
            patchRef: deleted.patchId
          })
          .pipe(Effect.flip),
        Patches.PatchUnavailable
      );
    })
  );

  it.effect("summarises each version's agent tools without their schemas, by version", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const area = (handlers: HandlerDescriptors, name: string, versionId: string) => ({
        versionId,
        manifest: { ...Fixtures.manifest, name, tier: 2 as const, handlers },
        server: { objectKey: `patches/${versionId}/server.js`, sha256: "0".repeat(64), bytes: 0 }
      });
      const tool = (kind: "query" | "mutation" | "action", description: string) => ({
        kind,
        description,
        agentTool: true as const,
        args: { deal: { kind: "text" as const, description: "Which deal." } },
        result: { kind: "json" as const }
      });
      const first = yield* create(
        area(
          {
            "agent.moveDeal": tool("mutation", "Move a deal."),
            "agent.findDeals": tool("query", "Find deals."),
            "deals.list": { kind: "query", args: {}, result: { kind: "json" } }
          },
          "summaries-deals",
          "ver_summaries_1"
        )
      );
      yield* update(
        first.patchId,
        area(
          { "agent.export": { ...tool("action", "Export the board."), readOnly: true } },
          first.name,
          "ver_summaries_2"
        )
      );
      yield* create({
        versionId: "ver_summaries_page",
        manifest: { ...Fixtures.manifest, name: "summaries-page" }
      });

      const summaries = yield* service.agentToolSummaries([
        "ver_summaries_1",
        "ver_summaries_2",
        "ver_summaries_page",
        "ver_unknown"
      ]);
      // A version without tools, or no version at all, is absent.
      assert.deepStrictEqual(Object.fromEntries(summaries), {
        ver_summaries_1: [
          { name: "findDeals", kind: "read", description: "Find deals." },
          { name: "moveDeal", kind: "change", description: "Move a deal." }
        ],
        ver_summaries_2: [{ name: "export", kind: "read", description: "Export the board." }]
      });
      assert.strictEqual((yield* service.agentToolSummaries([])).size, 0);
    })
  );

  it.effect("orders mine first and joins the current version and deactivated owner", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const colleague = yield* create({
        manifest: { ...Fixtures.manifest, name: "aaa-read-colleague" }
      });
      const mine = yield* create({
        manifest: { ...Fixtures.manifest, name: "zzz-read-mine" },
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id
      });
      const firstVersion = Option.getOrThrow(yield* service.find(mine.patchId)).version;
      yield* TestClock.adjust(1_000);
      yield* update(mine.patchId, {
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id,
        manifest: { ...Fixtures.manifest, name: mine.name, tier: 1 }
      });
      yield* service.rollback(mine.patchId, { userId: reader.user.id, admin: false }, 1);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${reader.user.id}`;
      const selected = new Set([colleague.patchId, mine.patchId]);
      assert.deepStrictEqual(yield* service.read({ ...access, state: "live" }), []);
      yield* sql`UPDATE users SET deactivated_at = NULL WHERE id = ${reader.user.id}`;
      yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${uploader.user.id}`;
      const rows = yield* service.read({
        ...access,
        state: "live",
        canOpen: (patch) => selected.has(patch.id)
      });
      assert.deepStrictEqual(
        rows.map(({ patch }) => patch.id),
        [mine.patchId, colleague.patchId]
      );
      assert.deepStrictEqual(rows[1]!.owner, {
        id: uploader.user.id,
        name: uploader.user.name,
        deactivated: true
      });
      assert.strictEqual(rows[0]!.currentVersion, 1);
      assert.strictEqual(rows[0]!.tier, firstVersion.tier);
      assert.strictEqual(rows[0]!.publishedAt, firstVersion.createdAt);
      assert.deepStrictEqual(
        (yield* service.read({
          ...access,
          state: "live",
          mine: true,
          canOpen: (patch) => selected.has(patch.id)
        })).map(({ patch }) => patch.id),
        [mine.patchId]
      );
      yield* sql`UPDATE users SET deactivated_at = NULL WHERE id = ${uploader.user.id}`;
    })
  );

  it.effect("redacts both names and lifecycle states of inaccessible sources", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const sources: Record<string, Patches.Recorded> = {};
      for (const state of ["live", "retired", "deleted", "gone", "disabled", "hidden", "foreign"])
        sources[state] = yield* create({ manifest: tableManifest(`read-source-${state}`) });
      const uses = Object.fromEntries(
        Object.entries(sources).map(([alias, source]) => [alias, declaration(source.patchId)])
      );
      const consumer = yield* create({ manifest: { ...Fixtures.manifest, uses } });
      yield* update(consumer.patchId, { manifest: { ...Fixtures.manifest, uses } });
      yield* update(consumer.patchId);
      yield* service.retire(sources.retired!.patchId, owner, true);
      yield* service.retire(sources.hidden!.patchId, owner, true);
      yield* service.delete(sources.deleted!.patchId, owner, true);
      yield* service.delete(sources.gone!.patchId, owner, true);
      yield* TestClock.adjust(30 * DAY);
      yield* service.purgeDeleted(sources.gone!.patchId);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE patches SET disabled_at = now() WHERE id = ${sources.disabled!.patchId}`;
      yield* sql`INSERT INTO companies (id, handle, name)
        VALUES ('cmp_read_foreign', 'read-foreign', 'Foreign read company')`;
      yield* sql`UPDATE patches SET company_id = 'cmp_read_foreign'
        WHERE id = ${sources.foreign!.patchId}`;
      const [detail] = yield* service.read({
        ...access,
        state: "live",
        patchRef: consumer.patchId,
        canOpen: (patch) => patch.id !== sources.hidden!.patchId
      });
      const expected = Object.entries(sources).map(
        ([alias, source]): Patches.ReadPatch["reads"][number] => ({
          alias,
          patchId: source.patchId,
          table: "notes",
          ...(alias === "live" || alias === "retired" || alias === "deleted"
            ? { name: source.name, state: alias }
            : { state: "gone" })
        })
      );
      assert.deepStrictEqual(
        detail!.reads,
        expected.sort((a, b) => a.alias.localeCompare(b.alias))
      );
      for (const patchRef of [sources.foreign!.name, sources.foreign!.patchId]) {
        assert.instanceOf(
          yield* service.read({ ...access, state: "all", patchRef }).pipe(Effect.flip),
          Patches.PatchUnavailable
        );
      }
      const listed = (yield* service.read({ ...access, state: "all" })).map(
        ({ patch }) => patch.id
      );
      assert.include(listed, sources.live!.patchId);
      assert.notInclude(listed, sources.disabled!.patchId);
      assert.notInclude(listed, sources.foreign!.patchId);
      for (const unavailable of [sources.disabled!, sources.foreign!]) {
        assert.instanceOf(
          yield* service.companyInventory(unavailable.patchId, access).pipe(Effect.flip),
          Patches.PatchUnavailable
        );
      }
    })
  );

  it.effect("reports distinct live dependant table edges from all retained versions", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const source = yield* create({ manifest: tableManifest("read-dependant-source") });
      const manifest = {
        ...Fixtures.manifest,
        tier: 2 as const,
        uses: { notes: declaration(source.patchId), another: declaration(source.patchId) }
      };
      const consumer = yield* create({
        manifest,
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id
      });
      yield* update(consumer.patchId, {
        manifest,
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id
      });
      yield* update(consumer.patchId, {
        ownerUserId: reader.user.id,
        machineTokenId: reader.machine.id
      });
      const hidden = yield* create({ manifest });
      for (const state of ["retired", "deleted", "disabled"] as const) {
        const off = yield* create({ manifest });
        if (state === "retired") yield* service.retire(off.patchId, owner);
        else if (state === "deleted") yield* service.delete(off.patchId, owner);
        else {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE patches SET disabled_at = now() WHERE id = ${off.patchId}`;
        }
      }
      yield* service.retire(source.patchId, owner, true);
      const [detail] = yield* service.read({
        ...access,
        state: "retired",
        patchRef: source.patchId,
        canOpen: (patch) => patch.id !== hidden.patchId
      });
      assert.deepStrictEqual(detail!.dependants, [
        {
          patchId: consumer.patchId,
          name: consumer.name,
          owner: { id: reader.user.id, name: reader.user.name },
          table: "notes"
        }
      ]);
    })
  );

  it.effect(
    "recovers company operational errors without hiding identity defects or platform errors",
    () =>
      Effect.gen(function* () {
        const patch = yield* create();
        const databases = yield* CompanyDatabases.CompanyDatabases;
        const inventory = yield* Inventory.Inventory;
        const failure = new SqlError({
          reason: new ConnectionError({ cause: new Error("company database offline") })
        });
        for (const error of [
          new CompanyDatabases.Busy({
            resource: "pool",
            limitId: "company.connections",
            scope: "company",
            value: 1,
            retryAfterSeconds: 1
          }),
          new CompanyDatabases.CompanyDatabaseNotReady({
            companyId: access.companyId,
            status: "claimed"
          }),
          new CompanyDatabases.CompanyDatabaseError({
            companyId: access.companyId,
            operation: "connect",
            cause: failure
          })
        ]) {
          const service = yield* Patches.make.pipe(
            Effect.provide(
              Layer.succeed(CompanyDatabases.CompanyDatabases, {
                ...databases,
                withCompany: () => () => Effect.fail(error)
              })
            )
          );
          assert.isNull(yield* service.companyInventory(patch.patchId, access));
          const [detail] = yield* service.read({
            ...access,
            state: "live",
            patchRef: patch.patchId
          });
          assert.strictEqual(detail!.patch.id, patch.patchId);
        }
        const unavailable = yield* Patches.make.pipe(
          Effect.provide(
            Layer.succeed(Inventory.Inventory, {
              ...inventory,
              read: () => Effect.fail(failure)
            })
          )
        );
        assert.isNull(yield* unavailable.companyInventory(patch.patchId, access));
        const mismatch = new CompanyDatabases.CompanyIdentityMismatch({
          expectedCompanyId: access.companyId,
          actualCompanyId: "other-company"
        });
        const broken = yield* Patches.make.pipe(
          Effect.provide(
            Layer.succeed(CompanyDatabases.CompanyDatabases, {
              ...databases,
              withCompany: () => () => Effect.fail(mismatch)
            })
          )
        );
        const exit = yield* broken.companyInventory(patch.patchId, access).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) assert.deepStrictEqual(Cause.squash(exit.cause), mismatch);
        const sql = yield* SqlClient.SqlClient;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`ALTER TABLE patches RENAME COLUMN title TO inaccessible_title`;
              const service = yield* Patches.Patches;
              assert.instanceOf(
                yield* service.read({ ...access, state: "all" }).pipe(Effect.flip),
                SqlError
              );
              return yield* Effect.fail("rollback-platform-fault" as const);
            })
          )
          .pipe(
            Effect.catch((error) =>
              error === "rollback-platform-fault" ? Effect.void : Effect.fail(error)
            )
          );
      })
  );
});

it.layer(
  Layer.fresh(
    Patches.layer.pipe(
      Layer.provideMerge(recordingAnalytics),
      Layer.provideMerge(Fixtures.database)
    )
  )
)("Personal Brain protection", (it) => {
  it.effect("accepts the correction template provenance without widening personal access", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const request = Fixtures.recordInput(reader, {
        personalBrain: { initialTemplateVersion: 3 },
        manifest: { ...Fixtures.manifest, tier: 2 }
      });
      const created = yield* create(request);
      assert.deepEqual(created.audience, { kind: "personal" });
      assert.equal(
        (yield* service.personalBrain(
          request.companyId,
          request.ownerUserId,
          "https://patchy.example"
        )).brain!.initialTemplateVersion,
        3
      );
      assert.isFalse(
        yield* service.admitsMember(request.patchId, uploader.company.id, uploader.user.id)
      );
    })
  );
  it.effect("keeps a Personal Brain private from members and admin management", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const request = input({
        personalBrain: { initialTemplateVersion: 1 },
        manifest: { ...Fixtures.manifest, tier: 2 }
      });
      const created = yield* create(request);
      assert.equal(created.scope, "personal");
      assert.deepEqual(created.audience, { kind: "personal" });
      assert.isTrue(
        yield* service.admitsMember(request.patchId, uploader.company.id, uploader.user.id)
      );
      assert.isFalse(
        yield* service.admitsMember(request.patchId, uploader.company.id, reader.user.id)
      );
      assert.isFalse(
        yield* service.admitsMember(request.patchId, uploader.company.id, admin.user.id)
      );
      assert.equal(
        (yield* service.manage(request.patchId, administrator).pipe(Effect.flip))._tag,
        "PatchUnavailable"
      );
      const list = yield* service.list({
        companyId: admin.company.id,
        userId: admin.user.id,
        state: "all",
        managed: true,
        canOpen: () => true
      });
      assert.isFalse(list.some((row) => row.patch.id === request.patchId));
      assert.equal(
        (yield* service
          .setSharing({ patchId: request.patchId, actor: owner, audience: { kind: "company" } })
          .pipe(Effect.flip))._tag,
        "PersonalBrainProtected"
      );
      assert.equal(
        (yield* service.reassign(request.patchId, owner, reader.user.id).pipe(Effect.flip))._tag,
        "PersonalBrainProtected"
      );
      assert.equal(
        (yield* service
          .setSharing({ patchId: request.patchId, actor: owner, audience: { kind: "personal" } })
          .pipe(Effect.flip))._tag,
        "PersonalBrainProtected"
      );
      const updated = yield* update(request.patchId, {
        manifest: { ...Fixtures.manifest, tier: 2 }
      });
      assert.equal(updated.scope, "personal");
      assert.equal(updated.versionNumber, 2);
      const brain = (yield* service.personalBrain(
        uploader.company.id,
        uploader.user.id,
        "https://patchy.example"
      )).brain!;
      assert.equal(brain.patchId, request.patchId);
      assert.equal(brain.initialTemplateVersion, 1);
      assert.equal(brain.versionNumber, 2);
      yield* service.retire(request.patchId, owner);
      assert.equal(
        (yield* service.personalBrain(
          uploader.company.id,
          uploader.user.id,
          "https://patchy.example"
        )).brain!.state,
        "retired"
      );
      const replacement = input({
        personalBrain: { initialTemplateVersion: 1 },
        manifest: { ...Fixtures.manifest, tier: 2 }
      });
      assert.equal((yield* create(replacement).pipe(Effect.flip))._tag, "PersonalBrainExists");
      yield* service.delete(request.patchId, owner);
      assert.equal(
        (yield* service.personalBrain(
          uploader.company.id,
          uploader.user.id,
          "https://patchy.example"
        )).brain!.state,
        "deleted"
      );
      yield* service.restore(request.patchId, owner);
      assert.isTrue(
        yield* service.admitsMember(request.patchId, uploader.company.id, uploader.user.id)
      );
    })
  );
  it.effect("concurrent Personal Brain creates converge without updating the winner", () =>
    Effect.gen(function* () {
      const service = yield* Patches.Patches;
      const a = Fixtures.recordInput(quota, {
        personalBrain: { initialTemplateVersion: 1 },
        manifest: { ...Fixtures.manifest, tier: 2 },
        livePatchQuota: 1
      });
      const b = Fixtures.recordInput(quota, {
        personalBrain: { initialTemplateVersion: 1 },
        manifest: { ...Fixtures.manifest, tier: 2 },
        livePatchQuota: 1
      });
      const results = yield* Effect.all(
        [Fixtures.record(a).pipe(Effect.result), Fixtures.record(b).pipe(Effect.result)],
        { concurrency: 2 }
      );
      const successes = results.filter(Result.isSuccess);
      const failures = results.filter(Result.isFailure);
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
      assert.equal(failures[0]!.failure._tag, "PersonalBrainExists");
      const brain = (yield* service.personalBrain(
        quota.company.id,
        quota.user.id,
        "https://patchy.example"
      )).brain!;
      assert.equal(brain.patchId, successes[0]!.success.patchId);
      assert.equal(brain.versionNumber, 1);
    })
  );
});
