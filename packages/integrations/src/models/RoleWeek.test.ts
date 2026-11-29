import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";

/**
 * What the store keeps of a role's calls for the Models page: one row per role per UTC day by the
 * database's clock, every call counted, those with no answer as failures, tokens added only where
 * a provider gave them; a day's first call dropping the role's days older than the week, the week
 * read over today and the six days before, and a role's rows gone with it.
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
  return { store, who, role, count };
});

/** A role's day `ago` days before the database's UTC today, written as an older release left it. */
const dayAgo = (companyId: string, roleId: string, ago: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO model_role_days
      (company_id, role_id, day, calls, failures, input_tokens, output_tokens)
      VALUES (${companyId}, ${roleId}, (now() AT TIME ZONE 'UTC')::date - ${ago}::int, 1, 0, 100, 10)`
  );

const days = (roleId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly ago: number }>`SELECT
        ((now() AT TIME ZONE 'UTC')::date - day)::int AS ago
      FROM model_role_days WHERE role_id = ${roleId} ORDER BY day`
  ).pipe(Effect.map((rows) => rows.map((row) => row.ago)));

it.layer(Pages.services(PidgeonSource.layer))("a role's week of calls", (it) => {
  it.effect(
    "counts every call on today's UTC day, failures and tokens as providers gave them",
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
        assert.deepStrictEqual(week.get(writer.id), {
          calls: 3,
          failures: 1,
          inputTokens: 13,
          outputTokens: 5
        });
        // No provider said a count, so the week says none, never zero.
        assert.deepStrictEqual(week.get(unknown.id), {
          calls: 1,
          failures: 1,
          inputTokens: null,
          outputTokens: null
        });
        // A role no call reached has no week at all.
        assert.isFalse(week.has(quiet.id));
        assert.deepStrictEqual(yield* days(writer.id), [0]);
      })
  );

  it.effect(
    "drops a role's days older than the week as a new day opens, and reads only the week",
    () =>
      Effect.gen(function* () {
        const { store, who, role, count } = yield* setup("week-drops");
        const writer = yield* role("writer");
        const other = yield* role("other");
        for (const ago of [10, 7, 6]) yield* dayAgo(who.companyId, writer.id, ago);
        yield* dayAgo(who.companyId, other.id, 9);
        // Today's first call for the writer opens its day and drops its days past the week.
        yield* count(writer.id, false, 1, 1);
        assert.deepStrictEqual(yield* days(writer.id), [6, 0]);
        // Another call the same day opens nothing.
        yield* count(writer.id, false, 1, 1);
        assert.deepStrictEqual(yield* days(writer.id), [6, 0]);
        // Each role's own days only: the other role's old day stays until its own next call...
        assert.deepStrictEqual(yield* days(other.id), [9]);
        const week = yield* store.modelRoleWeek(who.companyId);
        // ...and is never read: the week is today and the six days before it.
        assert.isFalse(week.has(other.id));
        assert.deepStrictEqual(week.get(writer.id), {
          calls: 3,
          failures: 0,
          inputTokens: 102,
          outputTokens: 12
        });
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
