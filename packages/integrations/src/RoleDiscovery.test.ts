// Model roles where a builder finds connections: discovery's listing and detail, and the
// Integrations pages, by audience, with providers never shown.
import { assert, it } from "@effect/vitest";
import { PatchyApi, authorizationClient, feedbackSwitchOn, integrations } from "@patchy/api";
import { Authorization as BearerAuthorization, MachineTokens } from "@patchy/auth";
import { Teams, type Users } from "@patchy/companies";
import { idFor } from "@patchy/core";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionsApi from "./ConnectionsApi.js";
import * as ConnectionStore from "./ConnectionStore.js";
import * as PidgeonSource from "./pidgeon/Source.js";
import * as IntegrationsQuery from "./test/integrationsQuery.js";
import * as Pages from "./test/pages.js";
import * as Release45 from "./test/release45Connections.js";
import * as SqlConnectionStore from "./SqlConnectionStore.js";

// The page harness's store, with Models on as in every test, under the connections API.
const layer = ConnectionsApi.layer.pipe(
  Layer.provideMerge(BearerAuthorization.layer),
  Layer.provideMerge(feedbackSwitchOn),
  Layer.provideMerge(MachineTokens.layer),
  Layer.provideMerge(Pages.services(PidgeonSource.layer))
);

/** Every integration this release decodes, as its CLI names them. */
const decodable = integrations.join(",");
const modelsPage = "/settings/integrations/models";

/**
 * A company with an OpenAI key, a company-wide decision role `triage` and a text role `writer`
 * for a team its admin is on and its member isn't, and that member.
 */
const setup = Effect.fn(function* (handle: string) {
  const owner = yield* Pages.createCompany(handle);
  const member = yield* Pages.addMember(owner);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const provider = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make("sk-discovery-key")
  });
  const triage = yield* store.createRole({
    ...who,
    handle: "triage",
    kind: "decision",
    description: "Sorts requests",
    providerId: provider.id,
    model: "gpt-6-luna"
  });
  const teams = yield* Teams.Teams;
  const actor = { companyId: who.companyId, actorId: who.userId };
  const team = yield* teams.create({ ...actor, name: "Writers" });
  yield* teams.setMemberships({ ...actor, teamId: team.id, add: [who.userId] });
  const writer = yield* store.createRole({
    ...who,
    handle: "writer",
    kind: "text",
    description: "Writes replies",
    providerId: provider.id,
    model: "gpt-5",
    audience: { kind: "teams", teamIds: [team.id] }
  });
  return { owner, member, store, who, provider, triage, writer, team };
});

const connectionsClient = (token: string) =>
  HttpApiTest.groups(PatchyApi, ["connections"]).pipe(
    Effect.provide(authorizationClient(Redacted.make(token)))
  );
type Client = Effect.Success<ReturnType<typeof connectionsClient>>;
const decodeOlderDetail = Schema.decodeUnknownEffect(Release45.ConnectionDetail);

/** The connections API as `user` calls it with a machine token of theirs. */
const api = <A, E, R>(user: Users.User, use: (client: Client) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const minted = yield* (yield* MachineTokens.MachineTokens).mint({
      userId: user.id,
      name: "Discovery"
    });
    return yield* use(yield* connectionsClient(minted.token));
  });

it.layer(layer)("model roles in discovery", (it) => {
  it.effect(
    "list a role to its audience with its kind and add hint, paused when it or its provider is",
    () =>
      Effect.gen(function* () {
        const { owner, member, store, who, provider, triage } = yield* setup("roles-listed");
        const listed = (user: Users.User) =>
          api(user, (client) =>
            Effect.map(
              client.listConnections({ query: { integrations: decodable } }),
              (result) => result.connections
            )
          );

        // The member is on no team, so only the company-wide role is theirs to build with.
        assert.deepStrictEqual(yield* listed(member), [
          {
            id: triage.id,
            handle: "triage",
            integration: "models",
            description: "Sorts requests",
            status: "connected",
            kind: "decision",
            hint: "patchy add models/triage"
          }
        ]);
        assert.deepStrictEqual(
          (yield* listed(owner.user)).map((row) => [row.handle, row.kind, row.hint]),
          [
            ["triage", "decision", "patchy add models/triage"],
            ["writer", "text", "patchy add models/writer"]
          ]
        );

        yield* store.changeModels({ ...who, id: triage.id, change: { kind: "pause" } });
        const paused = (yield* listed(member))[0];
        assert.deepInclude(paused, {
          status: "disconnected",
          reason: "not_connected",
          kind: "decision",
          hint: `It's paused. Ask an administrator to resume it at ${modelsPage}.`
        });
        yield* store.changeModels({ ...who, id: triage.id, change: { kind: "resume" } });

        // A paused provider stops its roles: each reads as paused, saying so, without naming it.
        yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } });
        const stopped = yield* listed(member);
        assert.deepInclude(stopped[0], {
          status: "disconnected",
          reason: "not_connected",
          kind: "decision",
          hint: `Its model provider is paused. Ask an administrator to resume the provider at ${modelsPage}.`
        });
        const said = JSON.stringify([stopped, yield* listed(owner.user)]);
        for (const secret of [provider.id, "openai", "OpenAI", "gpt-6-luna", "gpt-5"])
          assert.notInclude(said, secret);
      })
  );

  it.effect(
    "answer a role's detail only to a caller that decodes models, so any other gets an unknown handle's 404",
    () =>
      Effect.gen(function* () {
        const { owner, member, writer } = yield* setup("roles-detail");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO connections
          (id, company_id, integration, handle, description, mode, status, display, credentials,
            key_id, credential_revision, metadata_revision, created_by)
          VALUES (${`${owner.company.handle}-warehouse`}, ${owner.company.id}, 'postgres',
            'warehouse', 'The warehouse', 'company', 'connected',
            ${JSON.stringify({ host: "db.example", port: 5432, database: "sales", role: "reader" })},
            'sealed', 'key', 1, 1, ${owner.user.id})`;
        /** A detail lookup's status and body, by `client`, naming `decodes` or nothing. */
        const detail = (client: Client, integration: string, handle: string, decodes?: string) =>
          Effect.gen(function* () {
            const response = yield* client.getIntegrationConnection({
              params: { integration, handle },
              query: decodes === undefined ? {} : { integrations: decodes },
              responseMode: "response-only"
            });
            return { status: response.status, body: yield* response.json };
          });
        // The 404 a role that isn't there gets, to a caller that decodes roles.
        const unknown = yield* api(owner.user, (client) =>
          detail(client, "models", "nobody", decodable)
        );
        assert.strictEqual(unknown.status, 404);
        yield* api(owner.user, (client) =>
          Effect.gen(function* () {
            const named = yield* detail(client, "models", "triage", decodable);
            assert.strictEqual(named.status, 200);
            assert.deepInclude(named.body, {
              integration: "models",
              handle: "triage",
              status: "connected"
            });
            // Release 45's CLI names nothing here, and decodes no role; a newer one that leaves
            // out models is the same. Each gets the 404 a role that isn't there gets.
            for (const decodes of [undefined, Release45.integrations.join(",")])
              assert.deepStrictEqual(
                yield* detail(client, "models", "triage", decodes),
                unknown,
                String(decodes)
              );
            // Every other integration answers as before, whatever the caller names.
            const warehouse = yield* detail(client, "postgres", "warehouse");
            assert.strictEqual(warehouse.status, 200);
            yield* decodeOlderDetail(warehouse.body);
          })
        );
        // A value that isn't one valid list names nothing and refuses nothing: the role is
        // unknown to it, and every other integration answers as it does when nothing is named.
        const minted = yield* (yield* MachineTokens.MachineTokens).mint({
          userId: owner.user.id,
          name: "Raw"
        });
        const plain = yield* api(owner.user, (client) => detail(client, "postgres", "warehouse"));
        for (const values of IntegrationsQuery.malformed) {
          const raw = yield* HttpApiTest.groups(PatchyApi, ["connections"]).pipe(
            Effect.provide(IntegrationsQuery.rawIntegrations(minted.token, values))
          );
          assert.deepStrictEqual(yield* detail(raw, "models", "triage"), unknown, values.join("&"));
          assert.deepStrictEqual(
            yield* detail(raw, "postgres", "warehouse"),
            plain,
            values.join("&")
          );
        }
        // To a caller who decodes roles, one outside their audience is as unknown as one that
        // isn't there.
        yield* api(member, (client) =>
          Effect.gen(function* () {
            const outside = yield* detail(client, "models", writer.handle, decodable);
            const missing = yield* detail(client, "models", "nobody", decodable);
            assert.strictEqual(outside.status, 404);
            assert.deepStrictEqual(outside, missing);
          })
        );
      })
  );

  it.effect(
    "show a role on Integrations and its catalogue to its audience, Paused when its provider is, never the provider",
    () =>
      Effect.gen(function* () {
        const { owner, member, store, who, provider, triage, writer } = yield* setup("roles-pages");
        const index = yield* Pages.read("/settings/integrations", member);
        assert.strictEqual(index.status, 200);
        // The member builds with the company-wide role only: its name, description and kind.
        assert.include(index.html, "models/triage");
        assert.include(index.html, "Sorts requests · Decision role");
        assert.notInclude(index.html, "models/writer");
        // It has no page of its own, and the Models page is an admin's, so it links nowhere.
        assert.notInclude(index.html, `/settings/integrations/${triage.id}`);
        assert.notInclude(index.html, modelsPage);
        assert.notInclude(index.html, "Paused");
        const catalogue = yield* Pages.read("/settings/integrations/connect", member);
        assert.include(catalogue.html, "own keys · 1 connected");
        assert.notInclude(catalogue.html, modelsPage);

        // An admin sees each role, linking to its row on the Models page, with no menu here.
        const admin = yield* Pages.read("/settings/integrations", owner.user);
        for (const role of [triage, writer]) {
          assert.include(admin.html, `href="${modelsPage}#${idFor("role", role.id)}"`);
          assert.notInclude(admin.html, idFor("connection", role.id));
        }
        assert.include(admin.html, "Writes replies · Text role");

        // A paused provider stops its roles, and each reads Paused without naming it; the
        // catalogue counts only connections that serve, so it counts none of them.
        yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } });
        const stopped = yield* Pages.read("/settings/integrations", member);
        assert.include(stopped.html, "Paused");
        for (const user of [member, owner.user]) {
          const counted = yield* Pages.read("/settings/integrations/connect", user);
          assert.include(counted.html, "own keys");
          assert.notInclude(counted.html, "own keys · ");
        }
        for (const page of [
          stopped.html,
          (yield* Pages.read("/settings/integrations", owner.user)).html
        ])
          for (const secret of [provider.id, "OpenAI", "openai", "gpt-6-luna", "gpt-5"])
            assert.notInclude(page, secret);
      })
  );

  it.effect(
    "show a member no role outside their audience, and a role with no description by its kind alone",
    () =>
      Effect.gen(function* () {
        const { owner, member, store, who, provider, triage, team } = yield* setup("roles-none");
        yield* store.setAudience({
          ...who,
          id: triage.id,
          audience: { kind: "teams", teamIds: [team.id] }
        });
        // With none to build with, the member's Integrations is the catalogue, which counts none.
        for (const path of ["/settings/integrations", "/settings/integrations/connect"]) {
          const page = yield* Pages.read(path, member);
          assert.strictEqual(page.status, 200, path);
          assert.notInclude(page.html, "models/", path);
          assert.include(page.html, "own keys", path);
          assert.notInclude(page.html, "own keys · ", path);
        }
        // A role with no description reads its kind, once.
        yield* store.createRole({
          ...who,
          handle: "blank",
          kind: "decision",
          description: "",
          providerId: provider.id,
          model: "gpt-6-luna"
        });
        const admin = yield* Pages.read("/settings/integrations", owner.user);
        assert.include(admin.html, "models/blank");
        assert.notInclude(admin.html, "Decision role · Decision role");
        assert.match(admin.html, /models\/blank<\/a><span class="row-desc">Decision role<\/span>/);
      })
  );

  it.effect("show nothing of Models on Integrations or its catalogue with the switch off", () =>
    Effect.gen(function* () {
      const { owner, member } = yield* setup("roles-off");
      const off = yield* SqlConnectionStore.make.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
      );
      for (const user of [member, owner.user])
        for (const path of ["/settings/integrations", "/settings/integrations/connect"]) {
          const page = yield* Pages.read(path, user).pipe(
            Effect.provideService(ConnectionStore.ConnectionStore, off)
          );
          assert.strictEqual(page.status, 200, path);
          for (const shown of ["models/", "AI model calls", "Decision role", "Text role"])
            assert.notInclude(page.html, shown, path);
        }
    })
  );
});
