import { assert, it } from "@effect/vitest";
import { isPublicAddress } from "@patchy/core";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Admission from "./Admission.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Network from "./Network.js";
import * as Source from "./Source.js";

/**
 * An OpenAI-compatible provider on the Models page, against the fake's gateway: its connect page
 * and what it says Patchy will and won't dial; connecting by address and key, checked through the
 * pinned dial; Replace key keeping the address; Change address moving it with a key for it,
 * checked there first and reported as its own change; a role on it answering its test call; and
 * every way a key could reach an address its admin never saw, or be said back: a form drawn
 * before a change, a change landing while a check or a name's resolving waits, an address that
 * resolves to a private one, and a gateway that echoes the key.
 */

const models = "/settings/integrations/models";
const connectPath = "/settings/integrations/connect/openai-compatible";
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;
const address = `https://${Fake.GATEWAY_HOST}/v1`;
const moved = `https://${Fake.GATEWAY_HOST}/v2`;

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

/** A dialog's form posted as a browser sends it: its hidden fields as drawn, and `fields`. */
const submit = Effect.fn(function* (
  owner: Owner,
  id: string,
  action: string,
  fields: Record<string, string> = {}
) {
  const drawn = (yield* Pages.read(dialog(id, action), owner.user)).html;
  return yield* post(record(id, action), owner, { ...Pages.hidden(drawn), ...fields });
});

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** What a provider's sealed credentials say now. */
const stored = (store: ConnectionStore.ConnectionStore["Service"], companyId: string, id: string) =>
  Effect.map(store.providerKey(companyId, id), (key) =>
    Option.getOrUndefined(Models.readOpenAiCompatibleCredentials(key.credentials))
  );

/** A company with an OpenAI-compatible provider at the gateway, under `key`, and a text role. */
const setup = Effect.fn(function* (handle: string, key = "sk-one") {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const fake = yield* Fake.Instance;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const provider = yield* store.connectProvider({
    ...who,
    provider: "openai-compatible",
    credentials: Models.openAiCompatibleCredentials({ address, key }),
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
  return { owner, store, fake, who, provider, role };
});

/** Runs `request` with a request the fake holds, until `arrived`, then `release` answers it. */
const held = Effect.fn(function* <A, E, R>(fake: Fake.Fake, request: Effect.Effect<A, E, R>) {
  const hold = fake.hold();
  const fiber = yield* Effect.forkChild(request);
  yield* Effect.promise(() => hold.arrived);
  return { release: Effect.sync(() => hold.release()), done: Fiber.join(fiber) };
});

/**
 * The model source the page uses, over a network of the test's own for the gateway's name: it
 * answers `addresses` once `open` completes, telling `asked` when the name is asked, so a call can
 * be held where its name resolves; loopback is dialled at the gateway, public addresses admitted.
 */
const sourceOver = Effect.fn(function* (
  fake: Fake.Fake,
  addresses: ReadonlyArray<string> = ["127.0.0.1"]
) {
  const gateway = fake.gateway!;
  const asked = yield* Deferred.make<void>();
  const open = yield* Deferred.make<void>();
  const source = yield* Source.makeOn(fake.url).pipe(
    Effect.provide([
      FetchHttpClient.layer,
      Layer.succeed(
        Network.Network,
        Network.Network.of({
          resolve: (host) =>
            host === gateway.host
              ? Deferred.succeed(asked, undefined).pipe(
                  Effect.andThen(Deferred.await(open)),
                  Effect.as(addresses)
                )
              : Effect.fail(new Network.LookupFailed({ host, reason: "ENOTFOUND" })),
          admits: (host, found) =>
            isPublicAddress(found) || (host === gateway.host && found === "127.0.0.1"),
          destination: ({ address: found, port }) =>
            found === "127.0.0.1"
              ? { address: found, port: gateway.port }
              : { address: found, port },
          ca: () => [gateway.ca]
        })
      )
    ])
  );
  return { source, asked, open };
});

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
            "Patchy dials it only over https, on port 443, by its name, and only while that name resolves to addresses this Patchy allows",
            "Patchy never follows a redirect from it, never reaches it through a proxy, and never sends its key to another address.",
            "Calls spend on this endpoint's account, and Patchy sets no spend ceiling",
            'placeholder="https://llm.example.com/v1"'
          ])
            assert.include(page, words);
          // An address Patchy won't dial is refused under its field before anything is sent, as
          // typed: a trailing dot or an empty query is no address Patchy keeps either.
          const before = fake.entries.length;
          for (const typed of [
            "https://10.0.0.5/v1",
            "http://llm.example.com/v1",
            "https://llm.example.com:8443/v1",
            "https://llm.example.com./v1",
            "https://llm.example.com/v1?"
          ]) {
            const refused = yield* post(connectPath, owner, { address: typed, key: "sk-gateway" });
            assert.strictEqual(refused.status, 400, typed);
            assert.include(
              refused.html,
              "https on port 443, by its name and never an IP address",
              typed
            );
          }
          // One whose name doesn't resolve is refused by its check, nothing saved.
          const unresolved = yield* post(connectPath, owner, {
            address: "https://intranet.juniperworks.example/v1",
            key: "sk-gateway"
          });
          assert.include(
            unresolved.html,
            "This address doesn't resolve to a public address, which is all Patchy dials."
          );
          // And so is one whose name resolves to a private network's address.
          const { source, open } = yield* sourceOver(fake, ["10.0.0.5"]);
          yield* Deferred.succeed(open, undefined);
          const intranet = yield* post(connectPath, owner, {
            address,
            key: "sk-gateway"
          }).pipe(Effect.provideService(Source.Source, source));
          assert.strictEqual(intranet.status, 400);
          assert.include(
            intranet.html,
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
      "Replace key keeps the address, and Change address moves it with its key, checked there first and reported; only the key connected reaches the gateway",
      () =>
        Effect.gen(function* () {
          const { owner, store, fake, who, provider, role } = yield* setup("compat-readdress");
          /** A test call on the role, answered only for `key`. */
          const testCallWith = (key: string) =>
            Effect.gen(function* () {
              fake.acceptGatewayKeys([key]);
              const ran = yield* submit(owner, role.id, "test");
              fake.acceptGatewayKeys();
              return (yield* Pages.read(ran.location!, owner.user)).html;
            });
          // Replace key shows the address it keeps, and asks for the key alone.
          const replacing = (yield* Pages.read(dialog(provider.id, "rotate"), owner.user)).html;
          assert.include(replacing, `<dt>Address</dt><dd><code>${address}</code></dd>`);
          assert.notInclude(replacing, 'name="address"');
          assert.strictEqual(
            (yield* submit(owner, provider.id, "rotate", { key: "sk-two" })).status,
            303
          );
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address,
            key: "sk-two"
          });
          // The gateway takes only the new key now, and the role's call sends it.
          assert.include(yield* testCallWith("sk-two"), "Test call answered");
          // Its menu has Change address, whose dialog shows the address now and asks for both.
          const page = (yield* Pages.read(models, owner.user)).html;
          assert.include(page, `href="${dialog(provider.id, "readdress")}"`);
          const moving = (yield* Pages.read(dialog(provider.id, "readdress"), owner.user)).html;
          assert.include(moving, `<dt>Address now</dt><dd><code>${address}</code></dd>`);
          assert.include(moving, "New address");
          assert.include(moving, 'name="key"');
          // A new address that doesn't resolve is refused by its check, nothing changed or
          // reported.
          const reports = () =>
            Pages.events.filter(
              (event) => event.name === "models.changed" && event.companyId === who.companyId
            ).length;
          const reportedBefore = reports();
          const refused = yield* submit(owner, provider.id, "readdress", {
            address: "https://intranet.juniperworks.example/v1",
            key: "sk-three"
          });
          assert.strictEqual(refused.status, 400);
          assert.strictEqual(reports(), reportedBefore);
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address,
            key: "sk-two"
          });
          // One that answers its key's check is kept with that key, a change of its own.
          const changed = yield* submit(owner, provider.id, "readdress", {
            address: moved,
            key: "sk-three"
          });
          assert.strictEqual(changed.status, 303);
          assert.include(
            (yield* Pages.read(changed.location!, owner.user)).html,
            "Address changed."
          );
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address: moved,
            key: "sk-three"
          });
          assert.strictEqual(fake.entries.at(-1)?.path, "/v2/models");
          const reported = Pages.events.findLast(
            (event) => event.name === "models.changed" && event.companyId === who.companyId
          );
          assert.deepInclude(reported?.name === "models.changed" ? reported.properties : {}, {
            recordId: provider.id,
            integration: "openai-compatible",
            change: "readdressed"
          });
          // The role's call goes to the new address with the new key, and no other key passes.
          assert.include(yield* testCallWith("sk-three"), "Test call answered");
          assert.strictEqual(fake.entries.at(-1)?.path, "/v2/chat/completions");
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
          // A paused provider moves and stays paused.
          yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } });
          assert.strictEqual(
            (yield* submit(owner, provider.id, "readdress", { address, key: "sk-five" })).status,
            303
          );
          const [paused] = yield* store.providers(who.companyId);
          assert.strictEqual(paused?.status, "disconnected");
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address,
            key: "sk-five"
          });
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

    it.effect(
      "a key's dialog drawn before its key or address changed sends nothing, and is drawn again as it stands",
      () =>
        Effect.gen(function* () {
          const { owner, store, fake, who, provider } = yield* setup("compat-stale");
          const drawn = (action: string) =>
            Effect.map(Pages.read(dialog(provider.id, action), owner.user), (page) =>
              Pages.hidden(page.html)
            );
          const rotating = yield* drawn("rotate");
          // The revision and the address it was drawn at, both compared with one read of them.
          assert.deepInclude(rotating, { destination: address });
          assert.property(rotating, "credentialRevision");
          const moving = yield* drawn("readdress");
          // Another admin moves it meanwhile.
          yield* store.changeModels({
            ...who,
            id: provider.id,
            change: {
              kind: "readdress",
              credentials: Models.openAiCompatibleCredentials({ address: moved, key: "sk-moved" })
            }
          });
          const sent = fake.entries.length;
          for (const [action, fields] of [
            ["rotate", { ...rotating, key: "sk-two" }],
            ["readdress", { ...moving, address, key: "sk-three" }],
            // A form without what it was drawn with confirms nothing either.
            ["rotate", { key: "sk-two" }],
            ["readdress", { address, key: "sk-three" }]
          ] as const) {
            const stale = yield* post(record(provider.id, action), owner, fields);
            assert.strictEqual(stale.status, 409, action);
            assert.include(stale.html, "It changed since it was shown", action);
            // Drawn again as it stands: the address it has now.
            assert.include(stale.html, `<code>${moved}</code>`, action);
          }
          assert.lengthOf(fake.entries, sent);
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address: moved,
            key: "sk-moved"
          });
          // A key replaced since, its address the same, is a change too.
          const again = yield* drawn("rotate");
          yield* store.changeModels({
            ...who,
            id: provider.id,
            change: {
              kind: "replaceKey",
              credentials: Models.openAiCompatibleCredentials({ address: moved, key: "sk-new" })
            }
          });
          const replaced = yield* post(record(provider.id, "rotate"), owner, {
            ...again,
            key: "sk-two"
          });
          assert.strictEqual(replaced.status, 409);
          assert.lengthOf(fake.entries, sent);
          // A form at the current revision for another address, as one drawn before a restore
          // that handed the revision out again would be: the revision alone can't tell, the
          // address does, and nothing is sent.
          for (const action of ["rotate", "readdress"] as const) {
            const current = yield* drawn(action);
            const restored = yield* post(record(provider.id, action), owner, {
              ...current,
              destination: address,
              ...(action === "readdress" ? { address } : {}),
              key: "sk-restored"
            });
            assert.strictEqual(restored.status, 409, action);
            assert.include(restored.html, "It changed since it was shown", action);
          }
          assert.lengthOf(fake.entries, sent);
          assert.deepInclude(yield* stored(store, who.companyId, provider.id), { key: "sk-new" });
        })
    );

    it.effect(
      "a change that lands while Replace key's or Change address's check waits keeps the other's key from its address",
      () =>
        Effect.gen(function* () {
          const { owner, store, fake, who, provider } = yield* setup("compat-held");
          // Replace key's check of the key at the address it showed, held while the address moves.
          const rotateFields = Pages.hidden(
            (yield* Pages.read(dialog(provider.id, "rotate"), owner.user)).html
          );
          const rotating = yield* held(
            fake,
            post(record(provider.id, "rotate"), owner, { ...rotateFields, key: "sk-two" })
          );
          yield* store.changeModels({
            ...who,
            id: provider.id,
            change: {
              kind: "readdress",
              credentials: Models.openAiCompatibleCredentials({ address: moved, key: "sk-moved" })
            }
          });
          yield* rotating.release;
          const overtaken = yield* rotating.done;
          assert.strictEqual(overtaken.status, 409);
          assert.include(overtaken.html, "connection_changed");
          // The new address keeps the key it was moved with; Replace key's went nowhere new.
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address: moved,
            key: "sk-moved"
          });
          // Change address and Replace key from the same drawing: the first to land wins, and the
          // later is refused, its key sealed with nothing.
          const moveFields = Pages.hidden(
            (yield* Pages.read(dialog(provider.id, "readdress"), owner.user)).html
          );
          const replaceFields = Pages.hidden(
            (yield* Pages.read(dialog(provider.id, "rotate"), owner.user)).html
          );
          const moving = yield* held(
            fake,
            post(record(provider.id, "readdress"), owner, {
              ...moveFields,
              address,
              key: "sk-back"
            })
          );
          const replacing = yield* held(
            fake,
            post(record(provider.id, "rotate"), owner, { ...replaceFields, key: "sk-kept" })
          );
          yield* replacing.release;
          assert.strictEqual((yield* replacing.done).status, 303);
          yield* moving.release;
          assert.strictEqual((yield* moving.done).status, 409);
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address: moved,
            key: "sk-kept"
          });
          // Demoted while Change address's check waits: nothing changes, and nothing is drawn.
          const sql = yield* SqlClient.SqlClient;
          const demoted = yield* held(
            fake,
            submit(owner, provider.id, "readdress", { address, key: "sk-demoted" })
          );
          yield* sql`UPDATE users SET role = 'member' WHERE id = ${who.userId}`;
          yield* demoted.release;
          const refused = yield* demoted.done;
          yield* sql`UPDATE users SET role = 'admin' WHERE id = ${who.userId}`;
          assert.strictEqual(refused.status, 404);
          assert.notInclude(refused.html, "sk-demoted");
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address: moved,
            key: "sk-kept"
          });
        })
    );

    it.effect(
      "a test call whose provider moves or pauses while its name resolves sends nothing: the final check comes last",
      () =>
        Effect.gen(function* () {
          const { owner, store, fake, who, provider, role } = yield* setup("compat-final");
          const sent = () =>
            fake.entries.filter((entry) => entry.path.endsWith("/chat/completions")).length;
          for (const [name, change, words] of [
            [
              "moved",
              store.changeModels({
                ...who,
                id: provider.id,
                change: {
                  kind: "readdress",
                  credentials: Models.openAiCompatibleCredentials({
                    address: moved,
                    key: "sk-moved"
                  })
                }
              }),
              "It changed since it was shown"
            ],
            [
              "paused",
              store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } }),
              "was paused while the call waited, so nothing was sent."
            ]
          ] as const) {
            const { source, asked, open } = yield* sourceOver(fake);
            const before = sent();
            const drawn = (yield* Pages.read(dialog(role.id, "test"), owner.user)).html;
            const calling = yield* Effect.forkChild(
              post(record(role.id, "test"), owner, Pages.hidden(drawn)).pipe(
                Effect.provideService(Source.Source, source)
              )
            );
            yield* Deferred.await(asked);
            yield* change;
            yield* Deferred.succeed(open, undefined);
            const ended = yield* Fiber.join(calling);
            assert.include(ended.html, words, name);
            assert.strictEqual(sent(), before, name);
          }
        })
    );

    it.effect(
      "a test call whose provider is deleted, moved or paused while it waits in the queue answers as the final check does",
      () =>
        Effect.gen(function* () {
          const fake = yield* Fake.Instance;
          const gateway = fake.gateway!;
          // A network for the gateway's name that records every name asked, and can stop
          // resolving even that one.
          const lookups = { asked: [] as Array<string>, refuse: false };
          const source = yield* Source.makeOn(fake.url).pipe(
            Effect.provide([
              FetchHttpClient.layer,
              Layer.succeed(
                Network.Network,
                Network.Network.of({
                  resolve: (host) =>
                    Effect.suspend(() => {
                      lookups.asked.push(host);
                      return host === gateway.host && !lookups.refuse
                        ? Effect.succeed(["127.0.0.1"])
                        : Effect.fail(new Network.LookupFailed({ host, reason: "ENOTFOUND" }));
                    }),
                  admits: (host, found) => host === gateway.host && found === "127.0.0.1",
                  destination: ({ address: found }) => ({ address: found, port: gateway.port }),
                  ca: () => [gateway.ca]
                })
              )
            ])
          );
          for (const [name, change, words] of [
            [
              "deleted, its role remapped",
              (scene: Effect.Success<ReturnType<typeof setup>>) =>
                Effect.gen(function* () {
                  const openai = yield* scene.store.connectProvider({
                    ...scene.who,
                    provider: "openai",
                    credentials: Redacted.make("sk-openai"),
                    checked: true
                  });
                  yield* scene.store.changeModels({
                    ...scene.who,
                    id: scene.role.id,
                    change: { kind: "remap", providerId: openai.id, model: "gpt-5-mini" }
                  });
                  yield* scene.store.changeModels({
                    ...scene.who,
                    id: scene.provider.id,
                    change: { kind: "delete" }
                  });
                }),
              "It changed since it was shown"
            ],
            [
              "moved",
              (scene: Effect.Success<ReturnType<typeof setup>>) =>
                scene.store.changeModels({
                  ...scene.who,
                  id: scene.provider.id,
                  change: {
                    kind: "readdress",
                    credentials: Models.openAiCompatibleCredentials({
                      address: "https://moved.juniperworks.example/v1",
                      key: "sk-moved"
                    })
                  }
                }),
              "It changed since it was shown"
            ],
            [
              "paused, its name no longer resolving",
              (scene: Effect.Success<ReturnType<typeof setup>>) =>
                scene.store
                  .changeModels({ ...scene.who, id: scene.provider.id, change: { kind: "pause" } })
                  .pipe(Effect.andThen(Effect.sync(() => void (lookups.refuse = true)))),
              "was paused while the call waited, so nothing was sent."
            ]
          ] as const) {
            const scene = yield* setup(`compat-queued-${name.split(",")[0]!.replace(" ", "-")}`);
            lookups.asked.length = 0;
            lookups.refuse = false;
            // The host's queue, held: the call waits in it, past its first check, until opened.
            const entered = yield* Deferred.make<void>();
            const open = yield* Deferred.make<void>();
            const queue = Admission.Admission.of({
              acquire: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(open)),
                  Effect.as({ waitedMs: 0, running: 1, waiting: 0 })
                )
            });
            const sent = fake.entries.length;
            const drawn = (yield* Pages.read(dialog(scene.role.id, "test"), scene.owner.user)).html;
            const calling = yield* Effect.forkChild(
              post(record(scene.role.id, "test"), scene.owner, Pages.hidden(drawn)).pipe(
                Effect.provideService(Source.Source, source),
                Effect.provideService(Admission.Admission, queue)
              )
            );
            yield* Deferred.await(entered);
            yield* change(scene);
            yield* Deferred.succeed(open, undefined);
            const ended = yield* Fiber.join(calling);
            assert.include(ended.html, words, name);
            assert.notInclude(ended.html, "couldn't be reached", name);
            assert.lengthOf(fake.entries, sent, name);
            assert.notInclude(lookups.asked, "moved.juniperworks.example", name);
          }
        })
    );

    it.effect(
      "a test call to an address that resolves to a private one sends nothing, and points to Change address",
      () =>
        Effect.gen(function* () {
          const { owner, fake, provider, role } = yield* setup("compat-private");
          const { source, open } = yield* sourceOver(fake, ["10.0.0.5"]);
          yield* Deferred.succeed(open, undefined);
          const sent = fake.entries.length;
          const drawn = (yield* Pages.read(dialog(role.id, "test"), owner.user)).html;
          const refused = yield* post(record(role.id, "test"), owner, Pages.hidden(drawn)).pipe(
            Effect.provideService(Source.Source, source)
          );
          assert.include(
            refused.html,
            "resolves to an address that isn't public, which Patchy never dials, so nothing was sent."
          );
          assert.include(refused.html, "Change it to an address that resolves to public ones.");
          assert.include(refused.html, `href="${dialog(provider.id, "readdress")}"`);
          assert.include(refused.html, "Change address");
          assert.lengthOf(fake.entries, sent);
        })
    );

    it.effect(
      "a stored address Patchy can't read leads to Change address from Replace key, a test call and Check key, sending nothing",
      () =>
        Effect.gen(function* () {
          const { owner, store, fake, who, provider, role } = yield* setup("compat-unread");
          const keys = yield* CredentialKeys.CredentialKeys;
          const sql = yield* SqlClient.SqlClient;
          // As an older form might have stored it: an address Patchy keeps none like.
          const sealed = yield* keys.encrypt(
            { companyId: who.companyId, id: provider.id, integration: provider.integration },
            Redacted.make('{"address":"http://10.0.0.5","key":"sk-old"}')
          );
          yield* sql`UPDATE connections SET credentials = ${sealed.credentials},
            key_id = ${sealed.keyId} WHERE id = ${provider.id}`;
          const sent = fake.entries.length;
          const changeAddress = `href="${dialog(provider.id, "readdress")}"`;
          const replacing = (yield* Pages.read(dialog(provider.id, "rotate"), owner.user)).html;
          assert.include(replacing, "Use Change address to give it one");
          assert.include(replacing, changeAddress);
          assert.notInclude(replacing, 'name="key"');
          const drawn = (yield* Pages.read(dialog(role.id, "test"), owner.user)).html;
          const called = yield* post(record(role.id, "test"), owner, Pages.hidden(drawn));
          assert.include(called.html, "Change address gives it one, with a key for it.");
          assert.include(called.html, changeAddress);
          // Check key's banner says what its row says: it's the address, not the key.
          const checking = yield* post(record(provider.id, "check"), owner);
          assert.include(checking.html, "Patchy can't dial its address");
          assert.include(checking.html, "so its key wasn't sent");
          assert.include(checking.html, changeAddress);
          assert.notInclude(checking.html, "Its key was refused");
          assert.deepInclude((yield* store.keyChecks(who.companyId)).get(provider.id), {
            outcome: "address"
          });
          // Its row says no key was sent, never that one was refused.
          const row = (yield* Pages.read(models, owner.user)).html;
          assert.include(row, "Key not sent just now: Patchy can't dial its address");
          assert.notInclude(row, "Key refused");
          // Resume answers as Check key does, and it stays paused.
          yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } });
          const resuming = yield* post(record(provider.id, "reconnect"), owner);
          assert.include(resuming.html, "It stays paused");
          assert.include(resuming.html, "so its key wasn't sent");
          assert.include(resuming.html, changeAddress);
          assert.notInclude(resuming.html, "resolve to a public address, which is all");
          assert.strictEqual((yield* store.providers(who.companyId))[0]?.status, "disconnected");
          assert.lengthOf(fake.entries, sent);
          // Change address gives it one, and it answers again.
          assert.strictEqual(
            (yield* submit(owner, provider.id, "readdress", { address, key: "sk-new" })).status,
            303
          );
          assert.deepStrictEqual(yield* stored(store, who.companyId, provider.id), {
            address,
            key: "sk-new"
          });
        })
    );

    it.effect(
      "a gateway that says the key back gets it into nothing Patchy shows, records, logs or traces",
      () =>
        Effect.gen(function* () {
          // A marker of this case's own in the key; a test call's input is Patchy's own fixed
          // sentence, so the published and dev doors' cases plant one in the input too.
          const marker = "LEAKMARK7731";
          const key = `sk-[fake:echo]-${marker}`;
          const { owner, store, fake, who, provider, role } = yield* setup("compat-echo");
          const sent = fake.entries.length;
          const logs: Array<string> = [];
          const spans: Array<Tracer.NativeSpan> = [];
          const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.withTracer(
                Tracer.make({
                  span: (options) => {
                    const span = new Tracer.NativeSpan(options);
                    spans.push(span);
                    return span;
                  }
                })
              ),
              Effect.provide(
                Logger.layer(
                  [
                    Logger.make(
                      (options) => void logs.push(json(Logger.formatStructured.log(options)))
                    )
                  ],
                  { mergeWithExisting: true }
                )
              )
            );
          // The gateway echoes it, with the request it was sent, on the connect page's check, on
          // Replace key's and on a test call.
          const connect = yield* observed(
            post(connectPath, yield* Pages.createCompany("compat-echo-connect"), {
              address,
              key
            })
          );
          const rotate = yield* observed(submit(owner, provider.id, "rotate", { key }));
          yield* store.changeModels({
            ...who,
            id: provider.id,
            change: {
              kind: "replaceKey",
              credentials: Models.openAiCompatibleCredentials({ address, key })
            }
          });
          const drawn = (yield* Pages.read(dialog(role.id, "test"), owner.user)).html;
          const called = yield* observed(post(record(role.id, "test"), owner, Pages.hidden(drawn)));
          // Check key on the key that is echoed, so its outcome is kept beside the provider.
          const checking = yield* observed(post(record(provider.id, "check"), owner));
          assert.deepStrictEqual(
            fake.entries.slice(sent).map((entry) => [entry.path, entry.status]),
            [
              ["/v1/models", 401],
              ["/v1/models", 401],
              ["/v1/chat/completions", 401],
              ["/v1/models", 401]
            ]
          );
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql`SELECT * FROM runtime_calls WHERE user_id = ${who.userId}`;
          const checks = yield* store.keyChecks(who.companyId);
          assert.deepInclude(checks.get(provider.id), { outcome: "key" });
          for (const [name, kept] of [
            ["connect", connect.html],
            ["rotate", rotate.html],
            ["test call", called.html],
            ["check key", checking.html],
            ["wide events", json(Pages.wideEvents)],
            ["events", json(Pages.events)],
            ["call rows", json(rows)],
            ["key checks", json([...checks.values()])],
            ["logs", logs.join("\n")],
            [
              "spans",
              json(
                spans.map((span) => ({
                  name: span.name,
                  attributes: Object.fromEntries(span.attributes),
                  events: span.events.map(([name, , attributes]) => ({ name, attributes })),
                  status: span.status._tag === "Ended" ? String(span.status.exit) : "open"
                }))
              )
            ]
          ] as const) {
            // Neither the key nor the provider's words, which carry the request it was sent.
            assert.notInclude(kept, marker, name);
            assert.notInclude(kept, "You sent:", name);
          }
          assert.isAbove(rows.length, 0);
          assert.isAbove(spans.length, 0);
        })
    );

    it.effect(
      "a role on it answers its test call through the pinned dial, and no decision role is made on it",
      () =>
        Effect.gen(function* () {
          const { owner, store, fake, who, provider, role } = yield* setup("compat-test-call");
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
          assert.isTrue(Exit.isFailure(decision));
          if (Exit.isFailure(decision))
            assert.deepInclude(Option.getOrUndefined(Exit.findErrorOption(decision)), {
              _tag: "RoleKindUnsupported",
              kind: "decision"
            });
          const ran = yield* submit(owner, role.id, "test");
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
