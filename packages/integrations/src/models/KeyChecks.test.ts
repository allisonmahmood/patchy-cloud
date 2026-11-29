import { assert, it } from "@effect/vitest";
import { Companies, Users } from "@patchy/companies";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as SqlConnectionStore from "../SqlConnectionStore.js";
import * as Pages from "../test/pages.js";

/**
 * What the store keeps of a provider key's checks: the last one's time and outcome, for the key it
 * read and only while that is the provider's key, an older check never overwriting a newer one,
 * and nothing from someone no longer an admin; a resume that a later check refused, or a key
 * replaced from a stale revision, refused; and what a resume left stopped.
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
  it.effect("keeps a key's last check for the key it read, a later one never overwritten", () =>
    Effect.gen(function* () {
      const { store, who, openai, outcomes } = yield* setup("checks-kept");
      // Connected on a passing check, which is its last.
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
      const older = yield* store.providerKey(who.companyId, openai.id);
      assert.strictEqual(Redacted.value(older.credentials), "sk-checks");
      const newer = yield* store.providerKey(who.companyId, openai.id);
      assert.isTrue(Date.parse(newer.startedAt) >= Date.parse(older.startedAt));
      const record = (
        read: ConnectionStore.ProviderKey,
        outcome: ConnectionStore.KeyCheckOutcome
      ) =>
        store.recordKeyCheck({
          ...who,
          id: openai.id,
          revision: read.credentialRevision,
          startedAt: read.startedAt,
          outcome
        });
      // The check begun later lands first; the older one, landing late, is overtaken.
      assert.strictEqual(yield* record(newer, "key"), "kept");
      assert.strictEqual(yield* record(older, "ok"), "overtaken");
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "key" });
      // A key replaced while it was checked is another key: the old one's outcome isn't kept.
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-replaced"), checked: true }
      });
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
      const stale = yield* Effect.flip(record(newer, "key"));
      assert.strictEqual(stale._tag, "ConnectionChanged");
      // A pause carries the key's check with it; a resume as well.
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
      yield* Effect.flatMap(store.providerKey(who.companyId, openai.id), (key) =>
        store.changeModels({
          ...who,
          id: openai.id,
          change: {
            kind: "resume",
            checked: { revision: key.credentialRevision, startedAt: key.startedAt }
          }
        })
      );
      assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
      // A key a release before this one replaced, during a rollback, leaves the check unread.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE connections SET credential_revision = credential_revision + 1
        WHERE id = ${openai.id}`;
      assert.deepStrictEqual(yield* outcomes, {});
    })
  );

  it.effect(
    "keeps nothing from someone no longer an admin, and nothing of a deleted provider",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, outcomes } = yield* setup("checks-admin");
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
        yield* store.stillAdmin(who.companyId, former.id);
        yield* (yield* Users.Users).setRole({
          companyId: who.companyId,
          userId: former.id,
          role: "member"
        });
        assert.strictEqual(
          (yield* Effect.flip(store.stillAdmin(who.companyId, former.id)))._tag,
          "ConnectionAdministrationDenied"
        );
        const read = yield* store.providerKey(who.companyId, openai.id);
        const denied = yield* Effect.flip(
          store.recordKeyCheck({
            companyId: who.companyId,
            userId: former.id,
            id: openai.id,
            revision: read.credentialRevision,
            startedAt: read.startedAt,
            outcome: "key"
          })
        );
        assert.strictEqual(denied._tag, "ConnectionAdministrationDenied");
        assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
        yield* store.changeModels({ ...who, id: openai.id, change: { kind: "delete" } });
        const sql = yield* SqlClient.SqlClient;
        assert.lengthOf(
          yield* sql`SELECT 1 FROM model_key_checks WHERE company_id = ${owner.company.id}`,
          0
        );
      })
  );

  it.effect(
    "resumes on a key's check only while that key is its own and no later check refused it",
    () =>
      Effect.gen(function* () {
        const { store, who, openai, outcomes } = yield* setup("checks-resume");
        // Connected, a Resume without a check returns it as it is; paused, it is refused.
        assert.strictEqual(
          (yield* store.changeModels({ ...who, id: openai.id, change: { kind: "resume" } }))
            .affected.length,
          0
        );
        yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
        const unchecked = yield* Effect.flip(
          store.changeModels({ ...who, id: openai.id, change: { kind: "resume" } })
        );
        assert.strictEqual(unchecked._tag, "ConnectionChanged");
        const resume = (read: ConnectionStore.ProviderKey) =>
          store.changeModels({
            ...who,
            id: openai.id,
            change: {
              kind: "resume",
              checked: { revision: read.credentialRevision, startedAt: read.startedAt }
            }
          });
        // A check begun later failed meanwhile: the earlier pass can't resume it.
        const passing = yield* store.providerKey(who.companyId, openai.id);
        const failing = yield* store.providerKey(who.companyId, openai.id);
        yield* store.recordKeyCheck({
          ...who,
          id: openai.id,
          revision: failing.credentialRevision,
          startedAt: failing.startedAt,
          outcome: "key"
        });
        assert.strictEqual((yield* Effect.flip(resume(passing)))._tag, "ConnectionChanged");
        // Its key replaced after the check read it: refused too.
        yield* store.changeModels({
          ...who,
          id: openai.id,
          change: { kind: "replaceKey", credentials: Redacted.make("sk-newer"), checked: true }
        });
        assert.strictEqual((yield* Effect.flip(resume(failing)))._tag, "ConnectionChanged");
        const [paused] = yield* store.providers(who.companyId);
        assert.strictEqual(paused?.status, "disconnected");
        // On a check begun after any refusal, it resumes, keeping the check as its last.
        const fresh = yield* store.providerKey(who.companyId, openai.id);
        assert.strictEqual((yield* resume(fresh)).change, "resumed");
        assert.deepStrictEqual(yield* outcomes, { [openai.id]: "ok" });
      })
  );

  it.effect("refuses a Replace key begun from a key another replaced meanwhile", () =>
    Effect.gen(function* () {
      const { store, who, openai } = yield* setup("checks-replace");
      const replace = (key: string) =>
        store.changeModels({
          ...who,
          id: openai.id,
          change: {
            kind: "replaceKey",
            credentials: Redacted.make(key),
            checked: true,
            revision: openai.credentialRevision
          }
        });
      yield* replace("sk-first");
      assert.strictEqual((yield* Effect.flip(replace("sk-second")))._tag, "ConnectionChanged");
      const kept = yield* store.providerKey(who.companyId, openai.id);
      assert.strictEqual(Redacted.value(kept.credentials), "sk-first");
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
      // A provider resumes on a passing check of its key; a role as it is.
      const change = (id: string, kind: "pause" | "resume") =>
        Effect.gen(function* () {
          const key =
            kind === "resume"
              ? yield* Effect.option(store.providerKey(who.companyId, id))
              : Option.none();
          return yield* store.changeModels({
            ...who,
            id,
            change: Option.isSome(key)
              ? {
                  kind: "resume",
                  checked: {
                    revision: key.value.credentialRevision,
                    startedAt: key.value.startedAt
                  }
                }
              : { kind }
          });
        });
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

  it.effect("refuses every key-check method while the switch is off", () =>
    Effect.gen(function* () {
      const { who, openai } = yield* setup("checks-off");
      const off = yield* SqlConnectionStore.make.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
      );
      const refusals = yield* Effect.all([
        Effect.flip(off.keyChecks(who.companyId)),
        Effect.flip(off.providerKey(who.companyId, openai.id)),
        Effect.flip(
          off.recordKeyCheck({
            ...who,
            id: openai.id,
            revision: openai.credentialRevision,
            startedAt: new Date().toISOString(),
            outcome: "ok"
          })
        )
      ]);
      assert.deepStrictEqual(
        refusals.map((refused) => refused._tag),
        ["ModelsUnavailable", "ModelsUnavailable", "ModelsUnavailable"]
      );
    })
  );
});
