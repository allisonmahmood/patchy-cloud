import { assert, it } from "@effect/vitest";
import { idFor } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Models from "./Models.js";

/**
 * A provider's key on the Models page: Check key, Resume checking the key first, Replace key
 * checking the new one, each kept as the key's last check beside the provider; and the models a
 * provider lists, suggested in a role's dialog and checked when it is saved where the list binds.
 * The dev runner's fake answers every provider; a marker in a key asks it for a refusal.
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
    credentials: Redacted.make(key)
  });
  const lastCheck = Effect.map(store.keyChecks(who.companyId), (checks) => checks.get(openai.id));
  return { owner, store, who, openai, lastCheck };
});

it.layer(Pages.services(PidgeonSource.layer))("a provider's key on the Models page", (it) => {
  it.effect("Check key checks the stored key and keeps how it went beside the provider", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, lastCheck } = yield* setup("key-check");
      const before = yield* Pages.read(models, owner.user);
      assert.include(before.html, `action="${record(openai.id, "check")}"`);
      assert.notInclude(before.html, "Key checked");
      const checked = yield* post(record(openai.id, "check"), owner);
      assert.strictEqual(checked.status, 303);
      assert.strictEqual(checked.location, `${models}?result=check#${idFor("provider", openai.id)}`);
      const page = yield* Pages.read(checked.location!, owner.user);
      assert.include(page.html, "Key checked: it works.");
      assert.include(page.html, "Connected · Key checked just now");
      assert.deepInclude(yield* lastCheck, { outcome: "ok" });
      // A key the provider refuses: the page says why, and the provider's row keeps it.
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-[fake:key]") }
      });
      const refused = yield* post(record(openai.id, "check"), owner);
      assert.strictEqual(refused.status, 400);
      assert.include(refused.html, "Its key failed its check");
      assert.include(refused.html, "OpenAI doesn't accept this key.");
      assert.include(refused.html, "Key check failed just now: the key was refused");
      assert.notInclude(refused.html, "[fake:key]");
      assert.deepInclude(yield* lastCheck, { outcome: "key" });
    })
  );

  it.effect("Resume checks the key first: one that fails stays paused, and says why", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, lastCheck } = yield* setup("key-resume", "sk-[fake:key]");
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
      const refused = yield* post(record(openai.id, "reconnect"), owner);
      assert.strictEqual(refused.status, 400);
      assert.include(refused.html, "It stays paused");
      assert.include(refused.html, "OpenAI doesn't accept this key.");
      const [paused] = yield* store.providers(who.companyId);
      assert.strictEqual(paused?.status, "disconnected");
      assert.deepInclude(yield* lastCheck, { outcome: "key" });
      // A key that passes resumes it, its check kept.
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: { kind: "replaceKey", credentials: Redacted.make("sk-fixed") }
      });
      const resumed = yield* post(record(openai.id, "reconnect"), owner);
      assert.strictEqual(resumed.status, 303);
      const [now] = yield* store.providers(who.companyId);
      assert.strictEqual(now?.status, "connected");
      assert.deepInclude(yield* lastCheck, { outcome: "ok" });
    })
  );

  it.effect("Replace key checks the new key before keeping it, as connect does", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, lastCheck } = yield* setup("key-replace");
      const refused = yield* post(record(openai.id, "rotate"), owner, { key: "sk-new-[fake:key]" });
      assert.strictEqual(refused.status, 400);
      assert.match(refused.html, /id="connection-key"[^>]*aria-invalid="true"/);
      assert.include(refused.html, "OpenAI doesn't accept this key.");
      assert.notInclude(refused.html, "sk-new-");
      const [kept] = yield* store.providers(who.companyId);
      assert.strictEqual(kept?.credentialRevision, openai.credentialRevision);
      const replaced = yield* post(record(openai.id, "rotate"), owner, { key: "sk-new" });
      assert.strictEqual(replaced.status, 303);
      assert.deepInclude(yield* lastCheck, { outcome: "ok" });
    })
  );

  it.effect("no admin can make the host read a provider more than the company's bound allows", () =>
    Effect.gen(function* () {
      const { owner, openai, lastCheck } = yield* setup("key-bound");
      const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(ContractLimits.overrides, { "models.checks.perMinute": 2 })
        );
      for (let check = 0; check < 2; check++)
        assert.strictEqual((yield* bounded(post(record(openai.id, "check"), owner))).status, 303);
      const third = yield* bounded(post(record(openai.id, "check"), owner));
      assert.strictEqual(third.status, 429);
      assert.include(third.html, "read often in the last minute");
      assert.include(third.html, "<code>rate_limited</code>");
      // Refused before anything was sent, so nothing new is kept.
      assert.deepInclude(yield* lastCheck, { outcome: "ok" });
      // A dialog's list, refused by the bound, leaves its model free and says so.
      const adding = yield* bounded(Pages.read(dialog(openai.id, "add-role"), owner.user));
      assert.include(adding.html, "Its model list couldn't be read, so this isn't checked.");
      assert.notInclude(adding.html, "<datalist");
    })
  );

  it.effect(
    "a role's dialog suggests what its provider lists, and refuses on save a model a binding list doesn't hold",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai } = yield* setup("key-models");
        const adding = yield* Pages.read(dialog(openai.id, "add-role"), owner.user);
        assert.match(adding.html, /id="role-model"[^>]*list="role-model-suggestions"/);
        for (const model of ["gpt-5-mini", "gpt-6-luna"])
          assert.include(adding.html, `<option value="${model}"></option>`);
        const role = (fields: Record<string, string>) =>
          post(record(openai.id, "add-role"), owner, {
            kind: "text",
            description: "",
            audience: "company",
            ...fields
          });
        const unlisted = yield* role({ handle: "imagined", model: "gpt-9-imagined" });
        assert.strictEqual(unlisted.status, 400);
        assert.match(unlisted.html, /id="role-model"[^>]*aria-invalid="true"/);
        assert.include(
          unlisted.html,
          "OpenAI doesn't list gpt-9-imagined for this key. Choose a model it lists. (model_not_listed)"
        );
        assert.strictEqual((yield* role({ handle: "notes", model: "gpt-5-mini" })).status, 303);
        // A decision role keeps the store's own refusal for a model Decisions doesn't take.
        const deciding = yield* role({ handle: "sorter", kind: "decision", model: "gpt-5-mini" });
        assert.strictEqual(deciding.status, 400);
        assert.include(deciding.html, "model_not_served");
        // Edit asks only of a model chosen anew: one kept, even one no longer listed, saves.
        const legacy = yield* store.createRole({
          ...who,
          handle: "legacy",
          kind: "text",
          description: "",
          providerId: openai.id,
          model: "gpt-retired"
        });
        const drawn = yield* Pages.read(dialog(legacy.id, "edit"), owner.user);
        const save = (model: string) =>
          post(record(legacy.id, "edit"), owner, {
            ...Pages.hidden(drawn.html),
            providerId: openai.id,
            model,
            description: "Kept on its old model",
            audience: "company"
          });
        const renamed = yield* save("gpt-9-imagined");
        assert.strictEqual(renamed.status, 400);
        assert.include(renamed.html, "model_not_listed");
        assert.strictEqual((yield* save("gpt-retired")).status, 303);
      })
  );

  it.effect(
    "a list of suggestions alone, none at all, or one unread leaves the model free",
    () =>
      Effect.gen(function* () {
        const { owner, store, who } = yield* setup("key-free");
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
        const unreadable = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-[fake:overloaded]")
        });
        // Bedrock suggests its foundation models with text output, and takes a profile id too.
        const onBedrock = yield* Pages.read(dialog(bedrock.id, "add-role"), owner.user);
        assert.include(
          onBedrock.html,
          `<option value="anthropic.claude-3-sonnet-20240229-v1:0"></option>`
        );
        // Azure's deployments are the admin's own names: nothing is suggested.
        const onAzure = yield* Pages.read(dialog(azure.id, "add-role"), owner.user);
        assert.notInclude(onAzure.html, "<datalist");
        assert.notInclude(onAzure.html, "couldn't be read");
        const onAnthropic = yield* Pages.read(dialog(unreadable.id, "add-role"), owner.user);
        assert.include(onAnthropic.html, "Its model list couldn't be read, so this isn't checked.");
        for (const [provider, model] of [
          [bedrock, "us.anthropic.claude-sonnet-5-5-v1:0"],
          [azure, "juniper-notes"],
          [unreadable, "claude-imagined"]
        ] as const) {
          const saved = yield* post(record(provider.id, "add-role"), owner, {
            handle: `on-${provider.integration}`,
            kind: "text",
            description: "",
            model,
            audience: "company"
          });
          assert.strictEqual(saved.status, 303, provider.integration);
        }
      })
  );
});
