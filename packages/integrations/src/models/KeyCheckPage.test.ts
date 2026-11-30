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
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";

/**
 * A provider's key on the Models page: Check key, Resume checking the key first, connect and
 * Replace key checking the new one, each kept as the key's last check beside the provider, in the
 * order the checks began; the viewer's authority read again after every wait; the company's two
 * buckets; and the models a provider lists, suggested in a role's dialog, never asked of when a
 * role is saved. The dev runner's fake answers every provider; a marker in a key asks it for a
 * refusal, and a hold keeps its answer open.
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
      // Pressed, its menu item says it is checking and turns away another press.
      assert.include(page.html, 'data-pending="Checking key…">Check key</button>');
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
        // Both from the same drawing of its dialog.
        const shown = Pages.hidden(
          (yield* Pages.read(dialog(openai.id, "rotate"), owner.user)).html
        );
        const first = yield* held(
          fake,
          post(record(openai.id, "rotate"), owner, { ...shown, key: "sk-first" })
        );
        const second = yield* held(
          fake,
          post(record(openai.id, "rotate"), owner, { ...shown, key: "sk-second" })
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
        // OpenRouter's Add role reads its decision models, then its text models, in the order it
        // offers the kinds: demoted while the first is held, the second is never sent, and
        // nothing is drawn.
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
        assert.include(fake.entries[before]?.path, "output_modalities=decisions");
        yield* promote;
        // Authority that can't be read again once the provider answers is neither granted nor
        // denied: a plain error, nothing of the company's, after a Check key, a connect and a
        // role's suggestions alike. `table` is the one made unreadable while the provider holds
        // its answer: `users` fails the read after the wait, `companies` only the write's own,
        // which locks the company's row first.
        const unreadable = <A extends { readonly status: number; readonly html: string }, E, R>(
          request: Effect.Effect<A, E, R>,
          table: "users" | "companies" = "users"
        ) =>
          Effect.gen(function* () {
            const waiting = yield* held(fake, request);
            yield* sql.unsafe(`ALTER TABLE ${table} RENAME TO ${table}_away`);
            yield* waiting.release();
            const answered = yield* waiting.done.pipe(
              Effect.ensuring(
                Effect.orDie(sql.unsafe(`ALTER TABLE ${table}_away RENAME TO ${table}`))
              )
            );
            assert.strictEqual(answered.status, 503, table);
            assert.include(answered.html, "Company service unavailable", table);
            assert.notInclude(answered.html, owner.company.name, table);
          });
        yield* unreadable(post(record(openai.id, "check"), owner));
        yield* unreadable(
          post("/settings/integrations/connect/anthropic", owner, { key: "sk-ant-unread" })
        );
        yield* unreadable(Pages.read(dialog(router.id, "add-role"), owner.user));
        // The read after the wait passing, the write's own failing: Check key, a connect, Replace
        // key and a paused provider's Resume answer as unavailable too, and keep nothing.
        const checkBefore = yield* lastCheck;
        yield* unreadable(post(record(openai.id, "check"), owner), "companies");
        yield* unreadable(
          post("/settings/integrations/connect/anthropic", owner, { key: "sk-ant-locked" }),
          "companies"
        );
        const replacing = Pages.hidden(
          (yield* Pages.read(dialog(openai.id, "rotate"), owner.user)).html
        );
        yield* unreadable(
          post(record(openai.id, "rotate"), owner, { ...replacing, key: "sk-locked" }),
          "companies"
        );
        yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
        yield* unreadable(post(record(openai.id, "reconnect"), owner), "companies");
        assert.deepStrictEqual(yield* lastCheck, checkBefore);
        const providers = yield* store.providers(who.companyId);
        assert.deepStrictEqual(providers.map((provider) => provider.integration).sort(), [
          "openai",
          "openrouter"
        ]);
        assert.strictEqual(
          providers.find((provider) => provider.id === openai.id)?.status,
          "disconnected"
        );
        const key = yield* store.providerKey(who.companyId, openai.id);
        assert.strictEqual(Redacted.value(key.credentials), "sk-checked");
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

  it.effect("a check counts once, in its bucket and its record, however often fetch sends it", () =>
    Effect.gen(function* () {
      const { owner, openai, lastCheck, fake } = yield* setup("key-dropped");
      const bun = process.versions.bun !== undefined;
      const limited = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(ContractLimits.overrides, { "models.checks.perMinute": 2 })
        );
      // One that answers, its connection kept for the next.
      assert.strictEqual((yield* limited(post(record(openai.id, "check"), owner))).status, 303);
      // The next is dropped before any answer: Bun's fetch reads once more, and is answered;
      // Node's doesn't.
      const before = fake.entries.length;
      const dropped = yield* held(fake, limited(post(record(openai.id, "check"), owner)));
      yield* dropped.release("drop");
      assert.strictEqual((yield* dropped.done).status, bun ? 303 : 503);
      assert.lengthOf(fake.entries.slice(before), bun ? 2 : 1);
      assert.deepInclude(yield* lastCheck, { outcome: bun ? "ok" : "unavailable" });
      // It was one check: the bucket's second, so a third is refused, sending nothing.
      assert.strictEqual((yield* limited(post(record(openai.id, "check"), owner))).status, 429);
      assert.lengthOf(fake.entries.slice(before), bun ? 2 : 1);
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
      assert.include(
        second.html,
        '<option value="gpt-6-luna" label="gpt-6-luna · Decision"></option>'
      );
      assert.notInclude(second.html, 'value="gpt-5-mini"');
      assert.notInclude(second.html, "couldn&#39;t");
      assert.notInclude(second.html, "couldn't");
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
    "a save asks no provider about its model, nor does a refused one's redraw suggest any",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, fake } = yield* setup("key-saves");
        const anthropic = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-saves")
        });
        const azure = yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          credentials: Models.azureCredentials({ resource: "juniper-ai", key: "azure-saves" })
        });
        const read = fake.entries.length;
        const add = (providerId: string, handle: string, model: string) =>
          post(record(providerId, "add-role"), owner, {
            handle,
            kind: "text",
            description: "",
            model,
            audience: "company"
          });
        // Any model in an id's form saves as it is, with the plain receipt.
        const saved = yield* add(anthropic.id, "imagined", "claude-imagined");
        assert.strictEqual(saved.status, 303);
        assert.include(saved.location, "result=add-role#");
        // One not in that form is refused under Model, its redraw suggesting nothing.
        const refused = yield* add(anthropic.id, "spaced", "claude haiku");
        assert.strictEqual(refused.status, 400);
        assert.match(refused.html, /id="role-model"[^>]*aria-invalid="true"/);
        assert.notInclude(refused.html, "<datalist");
        // Azure's dialog suggests nothing, its deployments being the admin's own names.
        assert.notInclude(
          (yield* Pages.read(dialog(azure.id, "add-role"), owner.user)).html,
          "<datalist"
        );
        assert.lengthOf(fake.entries, read);
      })
  );

  it.effect(
    "each kind is offered its own models: labelled by kind in Add role, alone in Edit",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, fake } = yield* setup("key-kinds");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: Redacted.make("sk-or-v1-kinds")
        });
        /** The suggestions a dialog drew, each with its label where it has one. */
        const offered = (html: string): ReadonlyArray<string> => {
          const list = /<datalist id="role-model-suggestions">(.*?)<\/datalist>/.exec(html)?.[1];
          // The Model input names the list it draws, wherever there is one.
          if (list !== undefined)
            assert.match(html, /id="role-model"[^>]*list="role-model-suggestions"/);
          return [
            ...(list ?? "").matchAll(/<option value="([^"]*)"(?: label="([^"]*)")?><\/option>/g)
          ].map(([, id = "", label]) => {
            // A label starts with its id, which Firefox shows and filters on in its place.
            if (label !== undefined) assert.isTrue(label.startsWith(`${id} · `), label);
            return label ?? id;
          });
        };
        // Add role, its kind not chosen yet: each model says which kind it was listed for, the
        // capability table's beside those the key's own list gave, its id kept as the value.
        const adding = (yield* Pages.read(dialog(router.id, "add-role"), owner.user)).html;
        assert.include(
          adding,
          '<option value="openai/gpt-5-mini" label="openai/gpt-5-mini · Text"></option>'
        );
        assert.deepStrictEqual(offered(adding), [
          "typesafe/jev-1.14 · Decision",
          "openai/gpt-5-mini · Text",
          "anthropic/claude-haiku-5-5 · Text"
        ]);
        assert.deepStrictEqual(
          offered((yield* Pages.read(dialog(openai.id, "add-role"), owner.user)).html),
          [
            "gpt-6-luna · Decision, Text",
            "gpt-5 · Text",
            "gpt-5-mini · Text",
            "gpt-5-nano · Text",
            "text-embedding-3-small · Text"
          ]
        );
        // Only one kind came back, the key's own list failing: the dialog still offers both kinds,
        // so what came back still says its kind.
        const failing = yield* store.connectProvider({
          ...who,
          provider: "openai",
          handle: "failing",
          credentials: Redacted.make("sk-[fake:overloaded]")
        });
        assert.deepStrictEqual(
          offered((yield* Pages.read(dialog(failing.id, "add-role"), owner.user)).html),
          ["gpt-6-luna · Decision"]
        );
        // Its redraw after a refusal asks no provider, so offers neither kind.
        const read = fake.entries.length;
        for (const provider of [router, openai]) {
          const redrawn = yield* post(record(provider.id, "add-role"), owner, {
            handle: "Not A Name",
            kind: "text",
            description: "",
            model: "gpt-5-mini",
            audience: "company"
          });
          assert.strictEqual(redrawn.status, 400, provider.integration);
          assert.deepStrictEqual(offered(redrawn.html), [], provider.integration);
        }
        assert.lengthOf(fake.entries, read);
        // A kind listing as many models as the dialog shows leaves the other its share.
        const crowded = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          handle: "crowded",
          credentials: Redacted.make("sk-or-v1-[fake:crowded]")
        });
        const shared = offered(
          (yield* Pages.read(dialog(crowded.id, "add-role"), owner.user)).html
        );
        assert.lengthOf(
          shared.filter((model) => model.endsWith(" · Decision")),
          500
        );
        assert.includeMembers(
          [...shared],
          ["openai/gpt-5-mini · Text", "anthropic/claude-haiku-5-5 · Text"]
        );
        // Edit, its kind fixed: only that kind's models, with no label.
        for (const [providerId, kind, model, models] of [
          [router.id, "decision", "typesafe/jev-1.14", ["typesafe/jev-1.14"]],
          [
            router.id,
            "text",
            "openai/gpt-5-mini",
            ["openai/gpt-5-mini", "anthropic/claude-haiku-5-5"]
          ],
          [openai.id, "decision", "gpt-6-luna", ["gpt-6-luna"]],
          [
            openai.id,
            "text",
            "gpt-5-mini",
            ["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-6-luna", "text-embedding-3-small"]
          ]
        ] as const) {
          const role = yield* store.createRole({
            ...who,
            handle: `${kind}-${model.replaceAll(/[^a-z0-9]+/g, "-")}`,
            kind,
            description: "",
            providerId,
            model
          });
          assert.deepStrictEqual(
            offered((yield* Pages.read(dialog(role.id, "edit"), owner.user)).html),
            models,
            `${kind} ${model}`
          );
        }
      })
  );
});
