import { assert, it } from "@effect/vitest";
import { idFor } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Check from "./Check.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";

/**
 * A provider's key on the Models page: Check key, Resume checking the key first, connect and
 * Replace key checking the new one, each kept as the key's last check beside the provider, in the
 * order the checks began; the viewer's authority read again after every wait; the company's two
 * buckets; and the models a provider lists, suggested in a role's dialog, with the one model a
 * save names looked up as a typo guard. The dev runner's fake answers every provider; a marker in
 * a key asks it for a refusal, and a hold keeps its answer open.
 */

const models = "/settings/integrations/models";
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;

type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;

/** A posted form's answer: its status, where it went and the page it drew. */
const post = Effect.fn(function* (path: string, owner: Owner, fields: Record<string, string> = {}) {
  const response = yield* Pages.send(path, Pages.post(owner.user, fields));
  return {
    status: response.status,
    location: response.headers.get("location"),
    html: yield* Effect.promise(() => response.text())
  };
});

const setup = Effect.fn(function* (handle: string, key = "sk-checked") {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const openai = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make(key),
    checked: true
  });
  const lastCheck = Effect.map(store.keyChecks(who.companyId), (checks) => checks.get(openai.id));
  const fake = yield* Fake.Instance;
  return { owner, store, who, openai, lastCheck, fake };
});

/** Runs `post` with a GET the fake holds, until `arrived`, then `release` answers it. */
const held = Effect.fn(function* <A, E, R>(fake: Fake.Fake, request: Effect.Effect<A, E, R>) {
  const hold = fake.hold();
  const fiber = yield* Effect.forkChild(request);
  yield* Effect.promise(() => hold.arrived);
  return {
    release: (mode?: string) => Effect.sync(() => hold.release(mode)),
    done: Fiber.join(fiber)
  };
});

/** Runs `change` in a transaction of its own and holds it, uncommitted, until `release` runs. */
const inFlight = Effect.fn(function* (
  change: Effect.Effect<unknown, unknown, SqlClient.SqlClient>
) {
  const sql = yield* SqlClient.SqlClient;
  const held = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  const fiber = yield* sql
    .withTransaction(
      change.pipe(
        Effect.andThen(Deferred.succeed(held, undefined)),
        Effect.andThen(Deferred.await(released))
      )
    )
    .pipe(Effect.forkChild);
  yield* Deferred.await(held);
  return Deferred.succeed(released, undefined).pipe(Effect.andThen(Fiber.join(fiber)));
});

/** Waits until a statement like `pattern` is waiting on a lock. */
const waitsOn = (pattern: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (let attempt = 0; attempt < 10_000; attempt++) {
      const [row] = yield* sql<{ readonly waiting: number }>`SELECT count(*)::int AS waiting
        FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE ${pattern}`;
      if ((row?.waiting ?? 0) > 0) return;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`nothing like ${pattern} waited on a lock`);
  });

it.layer(Pages.services(PidgeonSource.layer))("a provider's key on the Models page", (it) => {
  it.effect("Check key says the key was accepted, or why it was refused, and keeps it", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, lastCheck } = yield* setup("key-check");
      const checked = yield* post(record(openai.id, "check"), owner);
      assert.strictEqual(checked.status, 303);
      assert.strictEqual(
        checked.location,
        `${models}?result=check#${idFor("provider", openai.id)}`
      );
      // A free read accepting a key says nothing of calls.
      const page = yield* Pages.read(checked.location!, owner.user);
      assert.include(page.html, "Key accepted.");
      assert.include(page.html, "Connected · Key accepted");
      assert.notInclude(page.html, "it works");
      assert.deepInclude(yield* lastCheck, { outcome: "ok" });
      // The row's words, with a controlled clock.
      const at = (yield* lastCheck)!.at;
      yield* TestClock.setTime(Date.parse(at) + 5 * 60_000);
      assert.include((yield* Pages.read(models, owner.user)).html, "Key accepted 5 minutes ago");
      // A key the provider refuses: the refusal takes the focus, and the row keeps it.
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-[fake:key]") }
      });
      const refused = yield* post(record(openai.id, "check"), owner);
      assert.strictEqual(refused.status, 400);
      assert.match(
        refused.html,
        /<div class="refusal" tabindex="-1" autofocus>[^]*?Its key was refused[^]*?OpenAI doesn't accept this key\./
      );
      assert.include(refused.html, "Key refused 5 minutes ago: the provider doesn't accept it");
      assert.notInclude(refused.html, "[fake:key]");
      assert.deepInclude(yield* lastCheck, { outcome: "key" });
    })
  );

  it.effect("Resume checks a paused provider's key first, and a connected one's not at all", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, lastCheck, fake } = yield* setup(
        "key-resume",
        "sk-[fake:key]"
      );
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
      const paused = yield* Pages.read(models, owner.user);
      assert.include(paused.html, 'data-pending="Checking key…"><span>Resume</span>');
      const refused = yield* post(record(openai.id, "reconnect"), owner);
      assert.strictEqual(refused.status, 400);
      assert.match(refused.html, /class="refusal" tabindex="-1" autofocus>[^]*?It stays paused/);
      const [still] = yield* store.providers(who.companyId);
      assert.strictEqual(still?.status, "disconnected");
      assert.deepInclude(yield* lastCheck, { outcome: "key" });
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-fixed") }
      });
      assert.strictEqual((yield* post(record(openai.id, "reconnect"), owner)).status, 303);
      assert.deepInclude(yield* lastCheck, { outcome: "ok" });
      // A second Resume, of a provider connected meanwhile, checks nothing and lands.
      const read = fake.entries.length;
      const again = yield* post(record(openai.id, "reconnect"), owner);
      assert.strictEqual(again.status, 303);
      assert.lengthOf(fake.entries, read);
    })
  );

  it.effect(
    "an older check landing late never overwrites a newer one, nor resumes a key it refused",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, lastCheck, fake } = yield* setup("key-order");
        // Check key A begins, held; Check key B begins after it, held; B is refused and lands
        // first; A's pass, landing late, is overtaken.
        const a = yield* held(fake, post(record(openai.id, "check"), owner));
        const b = yield* held(fake, post(record(openai.id, "check"), owner));
        yield* b.release("key");
        assert.strictEqual((yield* b.done).status, 400);
        yield* a.release();
        const late = yield* a.done;
        assert.strictEqual(late.status, 409);
        assert.include(late.html, "connection_changed");
        assert.deepInclude(yield* lastCheck, { outcome: "key" });
        // A Resume whose pass is held while a later Check key is refused doesn't resume.
        yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
        const resume = yield* held(fake, post(record(openai.id, "reconnect"), owner));
        const check = yield* held(fake, post(record(openai.id, "check"), owner));
        yield* check.release("key");
        yield* check.done;
        yield* resume.release();
        assert.strictEqual((yield* resume.done).status, 409);
        const [paused] = yield* store.providers(who.companyId);
        assert.strictEqual(paused?.status, "disconnected");
        // A Resume whose refusal is held while a later Check key passes: overtaken, its refusal
        // isn't the key's last word, and it answers that the provider changed meanwhile.
        const refusing = yield* held(fake, post(record(openai.id, "reconnect"), owner));
        const passing = yield* held(fake, post(record(openai.id, "check"), owner));
        yield* passing.release();
        assert.strictEqual((yield* passing.done).status, 303);
        yield* refusing.release("key");
        const overtaken = yield* refusing.done;
        assert.strictEqual(overtaken.status, 409);
        assert.include(overtaken.html, "connection_changed");
        assert.notInclude(overtaken.html, "It stays paused");
        assert.deepInclude(yield* lastCheck, { outcome: "ok" });
        // Two Replace keys begun from the same key: the later to land is refused.
        const first = yield* held(
          fake,
          post(record(openai.id, "rotate"), owner, { key: "sk-first" })
        );
        const second = yield* held(
          fake,
          post(record(openai.id, "rotate"), owner, { key: "sk-second" })
        );
        yield* first.release();
        assert.strictEqual((yield* first.done).status, 303);
        yield* second.release();
        assert.strictEqual((yield* second.done).status, 409);
        const kept = yield* store.providerKey(who.companyId, openai.id);
        assert.strictEqual(Redacted.value(kept.credentials), "sk-first");
      })
  );

  it.effect(
    "authority is read again after a wait: someone demoted meanwhile gets nothing of the page",
    () =>
      Effect.gen(function* () {
        const { owner, who, openai, lastCheck, fake } = yield* setup("key-demoted");
        const sql = yield* SqlClient.SqlClient;
        const demote = sql`UPDATE users SET role = 'member' WHERE id = ${who.userId}`;
        const promote = sql`UPDATE users SET role = 'admin' WHERE id = ${who.userId}`;
        // Check key: the route's own answer for anyone not an admin, and nothing kept.
        const check = yield* held(fake, post(record(openai.id, "check"), owner));
        yield* demote;
        yield* check.release("key");
        const checked = yield* check.done;
        assert.strictEqual(checked.status, 404);
        assert.strictEqual(checked.html, "This page isn't available");
        assert.deepInclude(yield* lastCheck, { outcome: "ok" });
        // A connect: a missing connection, as for a member, and nothing kept.
        yield* promote;
        const connect = yield* held(
          fake,
          post("/settings/integrations/connect/anthropic", owner, { key: "sk-ant-[fake:key]" })
        );
        yield* demote;
        yield* connect.release();
        const connected = yield* connect.done;
        assert.strictEqual(connected.status, 404);
        assert.include(connected.html, "This connection could not be found.");
        assert.notInclude(connected.html, "Anthropic doesn't accept");
        yield* promote;
        const store = yield* ConnectionStore.ConnectionStore;
        assert.lengthOf(yield* store.providers(who.companyId), 1);
        // OpenRouter's Add role reads its text models, then its decision models: demoted while
        // the first is held, the second is never sent, and nothing is drawn.
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: Redacted.make("sk-or-v1-demoted")
        });
        const before = fake.entries.length;
        const opening = yield* held(fake, Pages.read(dialog(router.id, "add-role"), owner.user));
        yield* demote;
        yield* opening.release();
        const opened = yield* opening.done;
        assert.strictEqual(opened.status, 404);
        assert.notInclude(opened.html, "<datalist");
        assert.lengthOf(fake.entries, before + 1);
      })
  );

  it.effect(
    "a Resume that found its provider connected, paused before it lands, is refused unchecked",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, fake } = yield* setup("key-resume-paused");
        // A Pause holds the company's row, its provider paused but uncommitted: the Resume reads
        // it connected, so checks nothing, and waits on the row.
        const release = yield* inFlight(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`SELECT id FROM companies WHERE id = ${who.companyId} FOR UPDATE`;
            yield* sql`UPDATE connections SET status = 'disconnected',
                credential_revision = credential_revision + 1
              WHERE id = ${openai.id}`;
          })
        );
        const read = fake.entries.length;
        const resuming = yield* post(record(openai.id, "reconnect"), owner).pipe(Effect.forkChild);
        yield* waitsOn("%FROM companies WHERE id%FOR NO KEY UPDATE%");
        yield* release;
        // Landing, it finds the provider paused with no check of its key: changed meanwhile.
        const resumed = yield* Fiber.join(resuming);
        assert.strictEqual(resumed.status, 409);
        assert.include(resumed.html, "connection_changed");
        assert.lengthOf(fake.entries, read);
        const [paused] = yield* store.providers(who.companyId);
        assert.strictEqual(paused?.status, "disconnected");
      })
  );

  it.effect("checks and suggestions spend separate buckets, and a spent one sends nothing", () =>
    Effect.gen(function* () {
      const { owner, openai, lastCheck, fake } = yield* setup("key-bound");
      const limited = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(ContractLimits.overrides, {
            "models.checks.perMinute": 2,
            "models.suggestions.perMinute": 1
          })
        );
      for (let check = 0; check < 2; check++)
        assert.strictEqual((yield* limited(post(record(openai.id, "check"), owner))).status, 303);
      let read = fake.entries.length;
      const third = yield* limited(post(record(openai.id, "check"), owner));
      assert.strictEqual(third.status, 429);
      assert.include(third.html, "checked often in the last minute");
      assert.include(third.html, "<code>rate_limited</code>");
      assert.lengthOf(fake.entries, read);
      assert.deepInclude(yield* lastCheck, { outcome: "ok" });
      // Suggestions spend their own: one dialog's, then none, with nothing sent or said.
      const first = yield* limited(Pages.read(dialog(openai.id, "add-role"), owner.user));
      assert.include(first.html, "<datalist");
      read = fake.entries.length;
      const second = yield* limited(Pages.read(dialog(openai.id, "add-role"), owner.user));
      // The capability table's decision model, read from nowhere, and nothing OpenAI lists.
      assert.include(second.html, '<option value="gpt-6-luna"></option>');
      assert.notInclude(second.html, '<option value="gpt-5-mini"></option>');
      assert.notInclude(second.html, "couldn&#39;t");
      assert.notInclude(second.html, "couldn't");
      // A save with that bucket spent, on a provider that would be asked, saves unchecked and
      // says so.
      const anthropic = yield* (yield* ConnectionStore.ConnectionStore).connectProvider({
        companyId: owner.company.id,
        userId: owner.user.id,
        provider: "anthropic",
        credentials: Redacted.make("sk-ant-bound")
      });
      const saved = yield* limited(
        post(record(anthropic.id, "add-role"), owner, {
          handle: "unchecked",
          kind: "text",
          description: "",
          model: "claude-imagined",
          audience: "company"
        })
      );
      assert.strictEqual(saved.status, 303);
      assert.include(saved.location, "result=add-role-unchecked");
      assert.lengthOf(fake.entries, read);
    })
  );

  it.effect(
    "a refusal no field owns reads above the button, in focus; one a field owns, under it",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("key-focus");
        const connect = (key: string) =>
          post("/settings/integrations/connect/openai", owner, { key });
        const outage = yield* connect("sk-[fake:overloaded]");
        assert.strictEqual(outage.status, 503);
        assert.notMatch(outage.html, /id="connection-key"[^>]*aria-invalid="true"/);
        assert.match(outage.html, /<div tabindex="-1" autofocus>[^]*?be reached/);
        const wrong = yield* connect("sk-[fake:key]");
        assert.strictEqual(wrong.status, 400);
        assert.match(wrong.html, /id="connection-key"[^>]*aria-invalid="true"[^>]*autofocus/);
        // A second key's name is refused before any key is checked.
        yield* connect("sk-first");
        const fake = yield* Fake.Instance;
        const read = fake.entries.length;
        const badName = yield* post("/settings/integrations/connect/openai", owner, {
          key: "sk-second",
          handle: "Not A Name"
        });
        assert.strictEqual(badName.status, 400);
        assert.match(badName.html, /id="connection-handle"[^>]*aria-invalid="true"/);
        // So is a name another key of its type has.
        const taken = yield* post("/settings/integrations/connect/openai", owner, {
          key: "sk-second",
          handle: "main"
        });
        assert.strictEqual(taken.status, 409);
        assert.match(taken.html, /id="connection-handle"[^>]*aria-invalid="true"/);
        assert.lengthOf(fake.entries, read);
      })
  );

  it.effect(
    "a save looks its model up once, refusing only a model its provider says it hasn't",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, fake } = yield* setup("key-models");
        const opened = yield* Pages.read(dialog(openai.id, "add-role"), owner.user);
        assert.match(opened.html, /id="role-model"[^>]*list="role-model-suggestions"/);
        for (const model of ["gpt-5-mini", "gpt-6-luna"])
          assert.include(opened.html, `<option value="${model}"></option>`);
        const anthropic = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-models")
        });
        const role = (providerId: string, fields: Record<string, string>) =>
          post(record(providerId, "add-role"), owner, {
            kind: "text",
            description: "",
            audience: "company",
            ...fields
          });
        // Anthropic's documented answer for a model it hasn't refuses, under Model.
        const missing = yield* role(anthropic.id, { handle: "imagined", model: "claude-imagined" });
        assert.strictEqual(missing.status, 400);
        assert.match(missing.html, /id="role-model"[^>]*aria-invalid="true"/);
        assert.include(
          missing.html,
          "Anthropic has no model claude-imagined for this key. Check its name. (model_not_found)"
        );
        // Its redraw asks the provider nothing more, and suggests nothing.
        assert.notInclude(missing.html, "<datalist");
        let read = fake.entries.length;
        // Refused unsent: a name taken, a description it can't keep, a model not in an id's form,
        // or one Decisions doesn't take.
        yield* store.createRole({
          ...who,
          handle: "notes",
          kind: "text",
          description: "",
          providerId: anthropic.id,
          model: "claude-haiku-5-5"
        });
        for (const [fields, code] of [
          [{ handle: "notes", model: "claude-imagined" }, "connection_handle_taken"],
          [
            { handle: "nul", model: "claude-imagined", description: "Notes\u0000here" },
            "invalid_connection_description"
          ],
          [{ handle: "spaced", model: "claude haiku" }, "invalid_model_id"]
        ] as const)
          assert.include((yield* role(anthropic.id, fields)).html, code);
        assert.include(
          (yield* role(openai.id, { handle: "sorter", kind: "decision", model: "gpt-5-mini" }))
            .html,
          "model_not_served"
        );
        assert.lengthOf(fake.entries, read);
        // An alias resolves and saves; OpenAI is never asked, so its unknown model saves too,
        // with no word of checking.
        const alias = yield* role(anthropic.id, { handle: "aliased", model: "claude-haiku-4-5" });
        assert.include(alias.location, "result=add-role#");
        read = fake.entries.length;
        const unasked = yield* role(openai.id, { handle: "unasked", model: "gpt-9-imagined" });
        assert.include(unasked.location, "result=add-role#");
        assert.lengthOf(fake.entries, read);
        // Edit asks only of a model chosen anew, and refuses unsent a description it can't keep.
        const legacy = yield* store.createRole({
          ...who,
          handle: "legacy",
          kind: "text",
          description: "",
          providerId: anthropic.id,
          model: "claude-retired"
        });
        const drawn = yield* Pages.read(dialog(legacy.id, "edit"), owner.user);
        const save = (model: string, description = "Kept on its old model") =>
          post(record(legacy.id, "edit"), owner, {
            ...Pages.hidden(drawn.html),
            providerId: anthropic.id,
            model,
            description,
            audience: "company"
          });
        read = fake.entries.length;
        assert.include(
          (yield* save("claude-imagined", "Kept\u0000here")).html,
          "invalid_connection_description"
        );
        assert.lengthOf(fake.entries, read);
        assert.include((yield* save("claude-imagined")).html, "model_not_found");
        read = fake.entries.length;
        assert.strictEqual((yield* save("claude-retired")).status, 303);
        assert.lengthOf(fake.entries, read);
      })
  );

  it.effect(
    "a 404 that isn't the provider's answer about the model saves, saying it couldn't be checked",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("key-not-definite");
        const store = yield* ConnectionStore.ConnectionStore;
        const who = { companyId: owner.company.id, userId: owner.user.id };
        // A gateway's 404 for the route, and a 404 whose body never comes: the clock moves on
        // until its deadline passes.
        for (const marker of ["route", "stall"]) {
          const provider = yield* store.connectProvider({
            ...who,
            provider: "anthropic",
            handle: marker,
            credentials: Redacted.make(`sk-ant-[fake:${marker}]`)
          });
          const saving = yield* Effect.forkChild(
            post(record(provider.id, "add-role"), owner, {
              handle: `on-${marker}`,
              kind: "text",
              description: "",
              model: "claude-imagined",
              audience: "company"
            })
          );
          while (saving.pollUnsafe() === undefined) {
            yield* TestClock.withLive(Effect.sleep("10 millis"));
            yield* TestClock.adjust(Check.SUGGEST_MS);
          }
          const saved = yield* Fiber.join(saving);
          assert.strictEqual(saved.status, 303, marker);
          assert.include(saved.location, "result=add-role-unchecked", marker);
        }
      })
  );

  it.effect(
    "a provider that can't say saves the model with a receipt; one never asked, without",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, fake } = yield* setup("key-free");
        const unreachable = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-[fake:overloaded]")
        });
        const bedrock = yield* store.connectProvider({
          ...who,
          provider: "bedrock",
          credentials: Models.bedrockCredentials({
            region: "eu-west-1",
            accessKeyId: "AKIAIOSFODNN7EXAMPLE",
            secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
          })
        });
        const azure = yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          credentials: Models.azureCredentials({ resource: "juniper-ai", key: "azure-free" })
        });
        const add = (provider: ConnectionStore.ModelProvider, model: string) =>
          post(record(provider.id, "add-role"), owner, {
            handle: `on-${provider.integration}`,
            kind: "text",
            description: "",
            model,
            audience: "company"
          });
        const unchecked = yield* add(unreachable, "claude-imagined");
        assert.strictEqual(unchecked.status, 303);
        const landed = yield* Pages.read(unchecked.location!, owner.user);
        assert.include(
          landed.html,
          "Role added. Its model couldn't be checked with its provider just now."
        );
        // Bedrock's profiles and Azure's deployments are never looked up: no receipt says so.
        const read = fake.entries.length;
        for (const [provider, model] of [
          [bedrock, "us.anthropic.claude-sonnet-5-5-v1:0"],
          [azure, "juniper-notes"]
        ] as const) {
          const saved = yield* add(provider, model);
          assert.strictEqual(saved.status, 303, provider.integration);
          assert.include(saved.location, "result=add-role#", provider.integration);
        }
        assert.lengthOf(fake.entries, read);
        // Nor does Azure's dialog say anything of checking, or suggest anything.
        const onAzure = yield* Pages.read(dialog(azure.id, "add-role"), owner.user);
        assert.notInclude(onAzure.html, "<datalist");
        assert.notInclude(onAzure.html, "be checked");
        assert.lengthOf(fake.entries, read);
      })
  );
});
