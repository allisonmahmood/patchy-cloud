import { assert, it } from "@effect/vitest";
import { ContractLimits } from "@patchy/limits";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Admission from "./Admission.js";
import * as Fake from "./Fake.js";

/**
 * A role's test call on the Models page: what its dialog says it sends, a receipt that shows the
 * model, time and tokens and nothing of the answer, a refusal with its code and Edit, a role that
 * can't run told why without spending, the company's minute, and the admin and the target read
 * again in the final check as any call's are, through the host's one admission queue, against the
 * dev runner's fake provider.
 */

// One provider request at a time and one waiter, so a test can hold one call while another waits.
const admission = Admission.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        PATCHY_LIMITS_JSON: JSON.stringify({
          "models.outbound.provider": 1,
          "models.queue.waiting": 1
        })
      })
    )
  )
);

const models = "/settings/integrations/models";
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;
type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;

/** A posted form's answer: its status, where it went and the page it drew. */
const post = Effect.fn(function* (path: string, owner: Owner) {
  const response = yield* Pages.send(path, Pages.post(owner.user));
  return {
    status: response.status,
    location: response.headers.get("location"),
    html: yield* Effect.promise(() => response.text())
  };
});

/** A company with OpenAI on `key`, a text role and a decision role on it. */
const setup = Effect.fn(function* (handle: string, key = "sk-test-call") {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const openai = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make(key),
    checked: true
  });
  const role = (name: string, kind: "text" | "decision", model: string) =>
    store.createRole({ ...who, handle: name, kind, description: "", providerId: openai.id, model });
  const notes = yield* role("notes", "text", "gpt-5-mini");
  const triage = yield* role("triage", "decision", "gpt-6-luna");
  return { owner, store, who, openai, notes, triage, fake: yield* Fake.Instance };
});

/** The test-door attempts recorded for a role. */
const attempts = (roleId: string) =>
  Pages.wideEvents.filter((event) => event.type === "model" && event.roleId === roleId);

/** Waits, in real time, until the fake has received `count` requests. */
const received = Effect.fn(function* (fake: Fake.Fake, count: number) {
  while (fake.entries.length < count) yield* TestClock.withLive(Effect.sleep("10 millis"));
});

it.layer(admission.pipe(Layer.provideMerge(Pages.services(PidgeonSource.layer))))(
  "a role's test call",
  (it) => {
    it.effect(
      "says exactly what it sends, to which model on which provider, and that it spends",
      () =>
        Effect.gen(function* () {
          const { owner, notes, triage } = yield* setup("test-dialog");
          const page = yield* Pages.read(models, owner.user);
          assert.include(page.html, `href="${dialog(notes.id, "test")}"`);
          const text = (yield* Pages.read(dialog(notes.id, "test"), owner.user)).html;
          assert.include(text, "Test call on models/notes");
          assert.include(
            text,
            "A real call to its model, which spends a little on the company's OpenAI key. Check key is the free one."
          );
          for (const fact of [
            "<dt>Model</dt><dd><code>gpt-5-mini</code></dd>",
            "<dt>Provider</dt><dd>OpenAI</dd>",
            "<dt>Instructions</dt><dd>Reply with the single word: ready.</dd>",
            "<dt>Input</dt><dd>&quot;This is a test message from Patchy.&quot;</dd>",
            "<dt>Answer</dt><dd>At most 256 tokens</dd>"
          ])
            assert.include(text, fact);
          assert.match(text, /data-pending="Calling…"[^>]*><span>Run test call<\/span>/);
          // Nothing of the company goes in it.
          assert.notMatch(text.slice(text.indexOf("<dl")), new RegExp(owner.company.name));
          const decision = (yield* Pages.read(dialog(triage.id, "test"), owner.user)).html;
          assert.include(decision, "<dt>Model</dt><dd><code>gpt-6-luna</code></dd>");
          assert.include(decision, "<dt>Question</dt><dd>Is this a test message? (yes or no)</dd>");
        })
    );

    it.effect(
      "lands on a receipt: the model, the time and the tokens, and nothing of the answer",
      () =>
        Effect.gen(function* () {
          const { owner, notes, triage, fake } = yield* setup("test-receipt");
          const sql = yield* SqlClient.SqlClient;
          for (const [role, path] of [
            [notes, "/v1/responses"],
            [triage, "/v1/decisions"]
          ] as const) {
            const before = fake.entries.length;
            const ran = yield* post(record(role.id, "test"), owner);
            assert.strictEqual(ran.status, 303, role.handle);
            // One request, to the role's model at its path.
            assert.deepStrictEqual(
              fake.entries.slice(before).map((entry) => `${entry.path} ${entry.model}`),
              [`${path} ${role.role.model}`]
            );
            const landed = yield* Pages.read(ran.location!, owner.user);
            assert.match(
              landed.html,
              new RegExp(
                `Test call answered: models/${role.handle} on ${role.role.model} \\(OpenAI\\) in 0 ms, \\d+ tokens in and \\d+ out\\.`
              )
            );
            assert.notInclude(landed.html, "Read 7 words");
            // Recorded as the admin's test attempt, and in recent calls as an admin's call.
            assert.deepInclude(attempts(role.id).at(-1), {
              door: "test",
              outcome: "success",
              viewerId: owner.user.id,
              provider: "openai",
              model: role.role.model,
              modelKind: role.role.kind,
              sent: true
            });
            const [row] = yield* sql<{
              readonly credentialKind: string;
              readonly op: string;
              readonly outcome: string;
              readonly patchId: string | null;
            }>`SELECT credential_kind AS "credentialKind", op, outcome, patch_id AS "patchId"
            FROM runtime_calls WHERE connection_id = ${role.id} ORDER BY at DESC LIMIT 1`;
            assert.deepStrictEqual(row, {
              credentialKind: "admin",
              op: role.role.kind === "text" ? "models.generate" : "models.decide",
              outcome: "success",
              patchId: null
            });
          }
          // A receipt made up for another model shows nothing.
          const forged = yield* Pages.read(
            `${models}?result=test&role=${notes.id}&model=gpt-9&ms=1&in=1&out=1`,
            owner.user
          );
          assert.notInclude(forged.html, "Test call answered");
        })
    );

    it.effect(
      "a refusal shows its code with Edit, and says when the call may have been charged",
      () =>
        Effect.gen(function* () {
          const { owner, notes } = yield* setup("test-refused", "sk-[fake:refuse]");
          const refused = yield* post(record(notes.id, "test"), owner);
          assert.strictEqual(refused.status, 422);
          assert.include(refused.html, "The test call failed");
          assert.include(
            refused.html,
            "The model declined to answer this request. It may have been charged."
          );
          assert.include(refused.html, "<code>model_refused</code>");
          assert.include(refused.html, `href="${dialog(notes.id, "edit")}"`);
          assert.include(refused.html, "Edit role");
          assert.deepInclude(attempts(notes.id).at(-1), {
            door: "test",
            sent: true,
            code: "model_refused"
          });
        })
    );

    it.effect("a role that can't run says why, sending and spending nothing", () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, notes, triage, fake } = yield* setup("test-blocked");
        const sql = yield* SqlClient.SqlClient;
        const anthropic = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-blocked"),
          checked: true
        });
        const limited = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 1 })
          );
        const blocked = (id: string, words: string) =>
          Effect.gen(function* () {
            const drawn = (yield* Pages.read(dialog(id, "test"), owner.user)).html;
            assert.include(drawn, words);
            assert.notInclude(drawn, "Run test call");
            const ran = yield* limited(post(record(id, "test"), owner));
            assert.strictEqual(ran.status, 409);
            assert.include(ran.html, words);
          });
        const read = fake.entries.length;
        yield* store.changeModels({ ...who, id: notes.id, change: { kind: "pause" } });
        yield* blocked(notes.id, "It's paused. Resume it to test it.");
        yield* store.changeModels({ ...who, id: notes.id, change: { kind: "resume" } });
        // On Anthropic, which serves no decision role.
        yield* sql`UPDATE model_roles SET provider_id = ${anthropic.id}, model = 'claude-haiku-5-5'
          WHERE connection_id = ${triage.id}`;
        yield* blocked(
          triage.id,
          "Anthropic doesn't serve decision roles. Edit moves it to a provider that does."
        );
        // On a provider this release doesn't know.
        yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
            status, display, credentials, key_id, credential_revision, metadata_revision, created_by)
          VALUES ('conn_test_future', ${who.companyId}, 'future-provider', 'main', '', 'company',
            'connected', '{}', '', '', 1, 1, ${who.userId})`;
        yield* sql`UPDATE model_roles SET provider_id = 'conn_test_future'
          WHERE connection_id = ${triage.id}`;
        yield* blocked(
          triage.id,
          "Its provider isn't one this server knows. Edit moves it to one that is."
        );
        yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
        yield* blocked(
          notes.id,
          "Its provider, OpenAI, is paused. Resume the provider to test it."
        );
        assert.lengthOf(fake.entries, read);
        // None of them spent the minute's one test call.
        const key = yield* store.providerKey(who.companyId, openai.id);
        yield* store.changeModels({
          ...who,
          id: openai.id,
          change: {
            kind: "resume",
            checked: { revision: key.credentialRevision, startedAt: key.startedAt }
          }
        });
        assert.strictEqual((yield* limited(post(record(notes.id, "test"), owner))).status, 303);
      })
    );

    it.effect("the company's minute refuses a test call past it, before anything is sent", () =>
      Effect.gen(function* () {
        const { owner, notes, fake } = yield* setup("test-minute");
        const limited = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 1 })
          );
        assert.strictEqual((yield* limited(post(record(notes.id, "test"), owner))).status, 303);
        const read = fake.entries.length;
        const second = yield* limited(post(record(notes.id, "test"), owner));
        assert.strictEqual(second.status, 429);
        assert.include(
          second.html,
          "This company made the 1 test calls it may in a minute, so nothing was sent."
        );
        assert.include(second.html, "<code>rate_limited</code>");
        assert.lengthOf(fake.entries, read);
      })
    );

    it.effect(
      "a change while it waits in the queue ends it in the final check, sending nothing",
      () =>
        Effect.gen(function* () {
          // Each provider's calls are held two seconds, so a second one waits in the queue.
          const { owner, store, who, openai, notes, triage, fake } = yield* setup(
            "test-race",
            "sk-[fake:delay=1500]"
          );
          const sql = yield* SqlClient.SqlClient;
          /** A test call on `held` first, then one on `waiting`, changed by `change` as it waits. */
          const race = (change: Effect.Effect<unknown, unknown>) =>
            Effect.gen(function* () {
              const sent = fake.entries.length;
              const first = yield* Effect.forkChild(post(record(triage.id, "test"), owner));
              yield* received(fake, sent + 1);
              const second = yield* Effect.forkChild(post(record(notes.id, "test"), owner));
              yield* TestClock.withLive(Effect.sleep("200 millis"));
              yield* change;
              const answered = {
                first: yield* Fiber.join(first),
                second: yield* Fiber.join(second)
              };
              // Only the first was sent.
              assert.lengthOf(fake.entries, sent + 1);
              return answered;
            });
          // Its key replaced: the provider changed, and it says so.
          const replaced = yield* race(
            store.changeModels({
              ...who,
              id: openai.id,
              change: {
                kind: "replaceKey",
                credentials: Redacted.make("sk-[fake:delay=1500]-new"),
                checked: true
              }
            })
          );
          assert.strictEqual(replaced.second.status, 503);
          assert.include(replaced.second.html, "<code>source_unavailable</code>");
          // Paused: what that means, nothing sent.
          const paused = yield* race(
            store.changeModels({ ...who, id: notes.id, change: { kind: "pause" } })
          );
          assert.include(
            paused.second.html,
            "The role or its provider was paused while the call waited, so nothing was sent."
          );
          assert.include(paused.second.html, "<code>access_denied</code>");
          yield* store.changeModels({ ...who, id: notes.id, change: { kind: "resume" } });
          // Its admin demoted: the call sends nothing and the page draws nothing.
          const demoted = yield* race(
            sql`UPDATE users SET role = 'member' WHERE id = ${who.userId}`
          );
          assert.strictEqual(demoted.second.status, 404);
          assert.strictEqual(demoted.second.html, "This page isn't available");
          assert.deepInclude(attempts(notes.id).at(-1), {
            door: "test",
            sent: false,
            code: "access_denied"
          });
        }).pipe(
          // Six test calls in the company's minute.
          Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 20 })
        )
    );
  }
);
