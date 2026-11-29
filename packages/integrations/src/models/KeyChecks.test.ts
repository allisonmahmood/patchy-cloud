import { assert, it } from "@effect/vitest";
import { Companies, Users } from "@patchy/companies";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";

/**
 * What the store keeps of a provider key's checks: the last one's time and outcome, only for the
 * key that was checked, rechecking the admin first; and what a resume left stopped, as its own
 * transaction found it.
 */

const setup = Effect.fn(function* (handle: string) {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const openai = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make("sk-checks"),
    checked: true
  });
  const outcomes = Effect.map(store.keyChecks(who.companyId), (checks) =>
    Object.fromEntries([...checks].map(([id, check]) => [id, check.outcome]))
  );
  return { owner, store, who, openai, outcomes };
});

it.layer(Pages.services(PidgeonSource.layer))("a provider key's checks", (it) => {
  it.effect("keeps a key's last check only for the key it read, an admin's alone", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, outcomes } = yield* setup("checks-kept");
      // Connected on a passing check, which is its last.
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
      const read = yield* store.providerKey(who.companyId, openai.id);
      assert.strictEqual(Redacted.value(read.credentials), "sk-checks");
      assert.strictEqual(read.credentialRevision, openai.credentialRevision);
      // A failed check, at the revision it read, is kept as the last.
      yield* store.recordKeyCheck({
        ...who,
        id: openai.id,
        revision: read.credentialRevision,
        outcome: "key"
      });
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "key" });
      // A key replaced while it was checked is another key: the old one's outcome isn't kept.
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-replaced"), checked: true }
      });
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
      const stale = yield* Effect.flip(
        store.recordKeyCheck({
          ...who,
          id: openai.id,
          revision: read.credentialRevision,
          outcome: "key"
        })
      );
      assert.strictEqual(stale._tag, "ConnectionChanged");
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
      // A new key without a check takes the old key's check with it.
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-unchecked") }
      });
      assert.deepStrictEqual(yield* outcomes, {});
      // Someone no longer an admin keeps nothing.
      const companies = yield* Companies.Companies;
      const invite = yield* companies.createInvite({
        companyId: who.companyId,
        invitedBy: who.userId,
        email: "checks-former@example.com",
        role: "admin"
      });
      const former = yield* companies.consumeInvite({
        inviteId: invite.id,
        clerkUserId: "user_checks_former",
        email: "checks-former@example.com",
        name: "Former"
      });
      yield* (yield* Users.Users).setRole({
        companyId: who.companyId,
        userId: former.id,
        role: "member"
      });
      const now = yield* store.providerKey(who.companyId, openai.id);
      const denied = yield* Effect.flip(
        store.recordKeyCheck({
          companyId: who.companyId,
          userId: former.id,
          id: openai.id,
          revision: now.credentialRevision,
          outcome: "key"
        })
      );
      assert.strictEqual(denied._tag, "ConnectionAdministrationDenied");
      assert.deepStrictEqual(yield* outcomes, {});
      // A provider deleted takes its check with it.
      yield* store.recordKeyCheck({
        ...who,
        id: openai.id,
        revision: now.credentialRevision,
        outcome: "ok"
      });
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "delete" } });
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(
        yield* sql`SELECT 1 FROM model_key_checks WHERE company_id = ${owner.company.id}`,
        0
      );
    })
  );

  it.effect("resumes a provider on its key's check only while that key is still its own", () =>
    Effect.gen(function* () {
      const { store, who, openai, outcomes } = yield* setup("checks-resume");
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
      const checked = yield* store.providerKey(who.companyId, openai.id);
      yield* store.recordKeyCheck({
        ...who,
        id: openai.id,
        revision: checked.credentialRevision,
        outcome: "key"
      });
      // Its key replaced after the check read it: the resume is refused, and it stays paused.
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-newer"), checked: true }
      });
      const refused = yield* Effect.flip(
        store.changeModels({
          ...who,
          id: openai.id,
          change: { kind: "resume", checked: { revision: checked.credentialRevision } }
        })
      );
      assert.strictEqual(refused._tag, "ConnectionChanged");
      const [paused] = yield* store.providers(who.companyId);
      assert.strictEqual(paused?.status, "disconnected");
      // On the key it checked, it resumes, keeping the check as its last.
      yield* store.recordKeyCheck({
        ...who,
        id: openai.id,
        revision: paused!.credentialRevision,
        outcome: "unavailable"
      });
      const resumed = yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "resume", checked: { revision: paused!.credentialRevision } }
      });
      assert.strictEqual(resumed.change, "resumed");
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
    })
  );

  it.effect("says what a resume left stopped, as its transaction found it", () =>
    Effect.gen(function* () {
      const { store, who, openai } = yield* setup("checks-stopped");
      const role = (handle: string) =>
        store.createRole({
          ...who,
          handle,
          kind: "text",
          description: "",
          providerId: openai.id,
          model: "gpt-5-mini"
        });
      const resting = yield* role("resting");
      const notes = yield* role("notes");
      const change = (id: string, kind: "pause" | "resume") =>
        store.changeModels({ ...who, id, change: { kind } });
      yield* change(resting.id, "pause");
      yield* change(notes.id, "pause");
      yield* change(openai.id, "pause");
      // A role resumed while its provider is paused stays stopped.
      assert.strictEqual((yield* change(notes.id, "resume")).stopped, "provider");
      // A provider resumed leaves its roles paused on their own paused.
      assert.strictEqual((yield* change(openai.id, "resume")).stopped, "roles");
      yield* change(resting.id, "resume");
      yield* change(openai.id, "pause");
      assert.isUndefined((yield* change(openai.id, "resume")).stopped);
      // A role on a provider this release doesn't know stays stopped for that.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
          status, display, credentials, key_id, credential_revision, metadata_revision, created_by)
        VALUES ('conn_checks_future', ${who.companyId}, 'future-provider', 'main', '', 'company',
          'connected', '{}', '', '', 1, 1, ${who.userId})`;
      yield* sql`UPDATE model_roles SET provider_id = 'conn_checks_future'
        WHERE connection_id = ${resting.id}`;
      yield* change(resting.id, "pause");
      assert.strictEqual((yield* change(resting.id, "resume")).stopped, "unknown");
    })
  );
});
