import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";

/**
 * What the store keeps of a role's calls for the Models page: one row per role per UTC day by the
 * database's clock, every call counted, those with no answer as failures, the tokens providers
 * reported and how many calls they reported none for; nothing for an id that isn't the company's
 * role; a day's first call dropping the company's days older than the week, the week read over
 * today and the six days before, two sessions' counts of one new day both kept, and a role's rows
 * gone with it.
 */

const setup = Effect.fn(function* (handle: string) {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const openai = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make("sk-week"),
    checked: true
  });
  const role = (name: string) =>
    store.createRole({
      ...who,
      handle: name,
      kind: "text",
      model: "gpt-5-mini",
      description: "",
      providerId: openai.id
    });
  const count = (
    roleId: string,
    failed: boolean,
    inputTokens: number | null,
    outputTokens: number | null
  ) =>
    store.countModelCall({ companyId: who.companyId, roleId, failed, inputTokens, outputTokens });
  return { store, who, openai, role, count };
});

/** A role's day `ago` days before the database's UTC today, written as an earlier count left it. */
const dayAgo = (companyId: string, roleId: string, ago: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO model_role_days
      (company_id, role_id, day, calls, failures, input_tokens, output_tokens, input_unreported,
        output_unreported)
      VALUES (${companyId}, ${roleId}, (now() AT TIME ZONE 'UTC')::date - ${ago}::int,
        1, 0, 100, 10, 0, 0)`
  );

const days = (roleId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly ago: number }>`SELECT
        ((now() AT TIME ZONE 'UTC')::date - day)::int AS ago
      FROM model_role_days WHERE role_id = ${roleId} ORDER BY day`
  ).pipe(Effect.map((rows) => rows.map((row) => row.ago)));

/**
 * Until `count` of this database's statements wait on a lock, asking again at once: the suite's
 * clock is a test clock, so a wait between looks would never end.
 */
const lockWaiters = (count: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`.pipe(
      Effect.repeat({ until: (rows) => rows.length >= count })
    )
  );

it.layer(Pages.services(PidgeonSource.layer))("a role's week of calls", (it) => {
  it.effect(
    "counts every call on today's UTC day, failures, and tokens as providers reported them",
    () =>
      Effect.gen(function* () {
        const { store, who, role, count } = yield* setup("week-counts");
        const writer = yield* role("writer");
        const quiet = yield* role("quiet");
        const unknown = yield* role("unknown");
        yield* count(writer.id, false, 10, 5);
        yield* count(writer.id, true, null, null);
        yield* count(writer.id, false, 3, null);
        yield* count(unknown.id, true, null, null);
        const week = yield* store.modelRoleWeek(who.companyId);
        // What was reported on each side, and for how many calls that side wasn't.
        assert.deepStrictEqual(week.get(writer.id), {
          calls: 3,
          failures: 1,
          inputTokens: 13,
          outputTokens: 5,
          inputUnreported: 1,
          outputUnreported: 2
        });
        // No provider reported a count: every call is unreported, which reads as unknown.
        assert.deepStrictEqual(week.get(unknown.id), {
          calls: 1,
          failures: 1,
          inputTokens: 0,
          outputTokens: 0,
          inputUnreported: 1,
          outputUnreported: 1
        });
        // A role no call reached has no week at all.
        assert.isFalse(week.has(quiet.id));
        assert.deepStrictEqual(yield* days(writer.id), [0]);
      })
  );

  it.effect("counts nothing for an id that isn't one of the company's roles", () =>
    Effect.gen(function* () {
      const { store, who, openai, role, count } = yield* setup("week-roles-only");
      const other = yield* setup("week-roles-elsewhere");
      const theirs = yield* other.role("writer");
      yield* role("writer");
      // The company's provider, another company's role, and an id nothing has.
      for (const id of [openai.id, theirs.id, "conn_never_made"])
        yield* count(id, true, null, null);
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(
        yield* sql`SELECT 1 FROM model_role_days
          WHERE company_id IN (${who.companyId}, ${other.who.companyId})`,
        0
      );
      assert.strictEqual((yield* store.modelRoleWeek(who.companyId)).size, 0);
    })
  );

  it.effect(
    "drops the company's days older than the week as a new day opens, and reads only the week",
    () =>
      Effect.gen(function* () {
        const { store, who, role, count } = yield* setup("week-drops");
        const writer = yield* role("writer");
        const quiet = yield* role("quiet");
        const elsewhere = yield* setup("week-drops-elsewhere");
        const theirs = yield* elsewhere.role("writer");
        for (const ago of [10, 7, 6]) yield* dayAgo(who.companyId, writer.id, ago);
        yield* dayAgo(who.companyId, quiet.id, 9);
        yield* dayAgo(who.companyId, quiet.id, 3);
        yield* dayAgo(elsewhere.who.companyId, theirs.id, 9);
        // Today's first call for the writer opens its day and drops the company's days past the
        // week, a role no one has called since among them.
        yield* count(writer.id, false, 1, 1);
        assert.deepStrictEqual(yield* days(writer.id), [6, 0]);
        assert.deepStrictEqual(yield* days(quiet.id), [3]);
        // Another call the same day opens nothing; another company's days are its own.
        yield* count(writer.id, false, 1, 1);
        assert.deepStrictEqual(yield* days(writer.id), [6, 0]);
        assert.deepStrictEqual(yield* days(theirs.id), [9]);
        // The week is today and the six days before it.
        const week = yield* store.modelRoleWeek(who.companyId);
        assert.deepStrictEqual(week.get(writer.id), {
          calls: 3,
          failures: 0,
          inputTokens: 102,
          outputTokens: 12,
          inputUnreported: 0,
          outputUnreported: 0
        });
        assert.strictEqual(week.get(quiet.id)?.calls, 1);
        assert.isFalse((yield* store.modelRoleWeek(elsewhere.who.companyId)).has(theirs.id));
      })
  );

  it.effect(
    "keeps both of two sessions' counts of a role's new day, the second waiting on the first",
    () =>
      Effect.gen(function* () {
        const { store, who, role, count } = yield* setup("week-contention");
        const writer = yield* role("writer");
        const sql = yield* SqlClient.SqlClient;
        // The first session opens the day in a transaction it holds open until told to commit.
        const opened = yield* Deferred.make<void>();
        const commit = yield* Deferred.make<void>();
        const first = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* count(writer.id, false, 10, 5);
              yield* Deferred.succeed(opened, undefined);
              yield* Deferred.await(commit);
            })
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(opened);
        // The second session's count waits on the row the first opened, until it commits.
        const second = yield* Effect.forkChild(count(writer.id, true, null, null));
        yield* lockWaiters(1);
        yield* Deferred.succeed(commit, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        assert.deepStrictEqual((yield* store.modelRoleWeek(who.companyId)).get(writer.id), {
          calls: 2,
          failures: 1,
          inputTokens: 10,
          outputTokens: 5,
          inputUnreported: 1,
          outputUnreported: 1
        });
        assert.deepStrictEqual(yield* days(writer.id), [0]);
      })
  );

  it.effect("loses a role's days with the role", () =>
    Effect.gen(function* () {
      const { store, who, role, count } = yield* setup("week-deleted");
      const writer = yield* role("writer");
      yield* count(writer.id, false, 1, 1);
      yield* store.changeModels({ ...who, id: writer.id, change: { kind: "delete" } });
      assert.deepStrictEqual(yield* days(writer.id), []);
      assert.isFalse((yield* store.modelRoleWeek(who.companyId)).has(writer.id));
    })
  );
});
