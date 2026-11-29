import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";

/**
 * An OpenAI-compatible provider on the Models page, against the fake's gateway: its connect page
 * and what it says Patchy will and won't dial; connecting by address and key, checked through the
 * pinned dial; Replace key keeping the address; Change address moving it with a key for it,
 * checked there first and reported as its own change; and a role on it answering its test call.
 */

const models = "/settings/integrations/models";
const connectPath = "/settings/integrations/connect/openai-compatible";
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;
const address = `https://${Fake.GATEWAY_HOST}/v1`;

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

/** What a provider's sealed credentials say now. */
const stored = (store: ConnectionStore.ConnectionStore["Service"], companyId: string, id: string) =>
  Effect.map(store.providerKey(companyId, id), (key) =>
    Option.getOrUndefined(Models.readOpenAiCompatibleCredentials(key.credentials))
  );

it.layer(Pages.services(PidgeonSource.layer))(
  "an OpenAI-compatible provider on the Models page",
  (it) => {
    it.effect(
      "its connect page says what Patchy will and won't dial, and connects by address and key once the address answers",
      () =>
        Effect.gen(function* () {
          const owner = yield* Pages.createCompany("compat-connect");
          const store = yield* ConnectionStore.ConnectionStore;
          const fake = yield* Fake.Instance;
          const page = (yield* Pages.read(connectPath, owner.user)).html;
          for (const words of [
            "Patchy calls it for text roles only: its model list can't show that it answers a decision.",
            "Patchy dials it only over https, on port 443, by its name, and only while that name resolves to public internet addresses",
            "Patchy never follows a redirect from it, never reaches it through a proxy, and never sends its key to another address.",
            "Calls spend on this endpoint's account, and Patchy sets no spend ceiling",
            'placeholder="https://llm.example.com/v1"'
          ])
            assert.include(page, words);
          // An address Patchy won't dial is refused under its field before anything is sent.
          const before = fake.entries.length;
          for (const typed of [
            "https://10.0.0.5/v1",
            "http://llm.example.com/v1",
            "https://llm.example.com:8443/v1"
          ]) {
            const refused = yield* post(connectPath, owner, { address: typed, key: "sk-gateway" });
            assert.strictEqual(refused.status, 400, typed);
            assert.include(
              refused.html,
              "https on port 443, by its name and never an IP address",
              typed
            );
          }
          // One that resolves to no public address is refused by its check, nothing saved.
          const unresolved = yield* post(connectPath, owner, {
            address: "https://intranet.juniperworks.example/v1",
            key: "sk-gateway"
          });
          assert.include(
            unresolved.html,
            "This address doesn't resolve to a public address, which is all Patchy dials."
          );
          assert.lengthOf(fake.entries, before);
          assert.lengthOf(yield* store.providers(owner.company.id), 0);
          // The gateway answers its key's check: connected, the address as Patchy keeps it.
          const connected = yield* post(connectPath, owner, {
            address: `${address}/`,
            key: "sk-gateway"
          });
          assert.strictEqual(connected.status, 303);
          const [provider] = yield* store.providers(owner.company.id);
          assert.strictEqual(provider?.integration, "openai-compatible");
          assert.deepStrictEqual(yield* stored(store, owner.company.id, provider!.id), {
            address,
            key: "sk-gateway"
          });
          assert.strictEqual(fake.entries.at(-1)?.path, "/v1/models");
          const landed = (yield* Pages.read(connected.location!, owner.user)).html;
          assert.include(landed, "Connected · Key accepted");
          // Offered for text roles alone.
          assert.match(
            (yield* Pages.read(`${models}?connect`, owner.user)).html,
            /OpenAI-compatible[^]*?Text roles/
          );
        })
    );

    it.effect(
      "Replace key keeps the address, and Change address moves it with its key, checked there first and reported",
      () =>
        Effect.gen(function* () {
          const owner = yield* Pages.createCompany("compat-readdress");
          const store = yield* ConnectionStore.ConnectionStore;
          const who = { companyId: owner.company.id, userId: owner.user.id };
          const provider = yield* store.connectProvider({
            ...who,
            provider: "openai-compatible",
            credentials: Models.openAiCompatibleCredentials({ address, key: "sk-one" }),
            checked: true
          });
          // Replace key shows the address it keeps, and asks for the key alone.
          const replacing = (yield* Pages.read(dialog(provider.id, "rotate"), owner.user)).html;
          assert.include(replacing, `<dt>Address</dt><dd><code>${address}</code></dd>`);
          assert.notInclude(replacing, 'name="address"');
          assert.strictEqual(
            (yield* post(record(provider.id, "rotate"), owner, { key: "sk-two" })).status,
            303
          );
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address,
            key: "sk-two"
          });
          // Its menu has Change address, whose dialog shows the address now and asks for both.
          const page = (yield* Pages.read(models, owner.user)).html;
          assert.include(page, `href="${dialog(provider.id, "readdress")}"`);
          const moving = (yield* Pages.read(dialog(provider.id, "readdress"), owner.user)).html;
          assert.include(moving, `<dt>Address now</dt><dd><code>${address}</code></dd>`);
          assert.include(moving, "New address");
          assert.include(moving, 'name="key"');
          // A new address that resolves to no public one is refused by its check, nothing changed.
          const refused = yield* post(record(provider.id, "readdress"), owner, {
            address: "https://intranet.juniperworks.example/v1",
            key: "sk-three"
          });
          assert.strictEqual(refused.status, 400);
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address,
            key: "sk-two"
          });
          // One that answers its key's check is kept with that key, a change of its own.
          const moved = yield* post(record(provider.id, "readdress"), owner, {
            address: `https://${Fake.GATEWAY_HOST}/v2`,
            key: "sk-three"
          });
          assert.strictEqual(moved.status, 303);
          assert.include((yield* Pages.read(moved.location!, owner.user)).html, "Address changed.");
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address: `https://${Fake.GATEWAY_HOST}/v2`,
            key: "sk-three"
          });
          const reported = Pages.events.findLast(
            (event) => event.name === "models.changed" && event.companyId === who.companyId
          );
          assert.deepInclude(reported?.name === "models.changed" ? reported.properties : {}, {
            recordId: provider.id,
            integration: "openai-compatible",
            change: "readdressed"
          });
          // Replace key never moves it: a key typed with another address is refused.
          const elsewhere = yield* Effect.flip(
            store.changeModels({
              ...who,
              id: provider.id,
              change: {
                kind: "replaceKey",
                credentials: Models.openAiCompatibleCredentials({ address, key: "sk-four" })
              }
            })
          );
          assert.strictEqual(elsewhere._tag, "ProviderDestinationFixed");
          // And no other provider's address is moved this way.
          const openai = yield* store.connectProvider({
            ...who,
            provider: "openai",
            credentials: Redacted.make("sk-openai"),
            checked: true
          });
          assert.notInclude(
            (yield* Pages.read(models, owner.user)).html,
            `href="${dialog(openai.id, "readdress")}"`
          );
        })
    );

    it.effect("a role on it answers its test call through the pinned dial", () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("compat-test-call");
        const store = yield* ConnectionStore.ConnectionStore;
        const fake = yield* Fake.Instance;
        const who = { companyId: owner.company.id, userId: owner.user.id };
        const provider = yield* store.connectProvider({
          ...who,
          provider: "openai-compatible",
          credentials: Models.openAiCompatibleCredentials({ address, key: "sk-gateway" }),
          checked: true
        });
        const role = yield* store.createRole({
          ...who,
          handle: "notes",
          kind: "text",
          description: "",
          providerId: provider.id,
          model: "juniper-notes"
        });
        // No decision role can be made on it.
        const decision = yield* Effect.exit(
          store.createRole({
            ...who,
            handle: "triage",
            kind: "decision",
            description: "",
            providerId: provider.id,
            model: "juniper-notes"
          })
        );
        assert.isTrue(decision._tag === "Failure");
        const shown = (yield* Pages.read(dialog(role.id, "test"), owner.user)).html;
        const ran = yield* post(record(role.id, "test"), owner, Pages.hidden(shown));
        assert.strictEqual(ran.status, 303);
        assert.include(
          (yield* Pages.read(ran.location!, owner.user)).html,
          "Test call answered: models/notes on juniper-notes"
        );
        assert.deepInclude(fake.entries.at(-1), {
          path: "/v1/chat/completions",
          model: "juniper-notes"
        });
      })
    );
  }
);
