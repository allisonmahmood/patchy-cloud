// Model roles where a builder finds connections: discovery's listing and detail, and the
// Integrations pages, by audience, with providers never shown.
import { assert, it } from "@effect/vitest";
import { PatchyApi, authorizationClient, integrations } from "@patchy/api";
import { Authorization as BearerAuthorization, MachineTokens } from "@patchy/auth";
import { Teams, type Users } from "@patchy/companies";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionsApi from "./ConnectionsApi.js";
import * as ConnectionStore from "./ConnectionStore.js";
import * as PidgeonSource from "./pidgeon/Source.js";
import * as Pages from "./test/pages.js";
import * as Release45 from "./test/release45Connections.js";

// The page harness's store, with Models on as in every test, under the connections API.
const layer = ConnectionsApi.layer.pipe(
  Layer.provideMerge(BearerAuthorization.layer),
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
  return { owner, member, store, who, provider, triage, writer };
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
    "answer a role's detail only to a caller that decodes models, as a CLI from before Models gets a 404",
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
        yield* api(owner.user, (client) =>
          Effect.gen(function* () {
            const detail = (integration: string, handle: string, decodes?: string) =>
              client.getIntegrationConnection({
                params: { integration, handle },
                query: decodes === undefined ? {} : { integrations: decodes },
                responseMode: "response-only"
              });
            const named = yield* detail("models", "triage", decodable);
            assert.strictEqual(named.status, 200);
            assert.deepInclude(yield* named.json, {
              integration: "models",
              handle: "triage",
              status: "connected"
            });
            // Release 45's CLI names nothing here, and decodes no role; a newer one that leaves
            // out models is the same. Each gets the 404 an unknown handle gets.
            const unknown = yield* detail("models", "nobody");
            const unknownBody = yield* unknown.json;
            for (const decodes of [undefined, Release45.integrations.join(",")]) {
              const older = yield* detail("models", "triage", decodes);
              assert.strictEqual(older.status, 404, String(decodes));
              assert.deepStrictEqual(yield* older.json, unknownBody);
            }
            // Every other integration answers as before, whatever the caller names.
            const warehouse = yield* detail("postgres", "warehouse");
            assert.strictEqual(warehouse.status, 200);
            yield* decodeOlderDetail(yield* warehouse.json);
          })
        );
        // A role outside the caller's audience is as unknown as one that isn't there.
        yield* api(member, (client) =>
          Effect.gen(function* () {
            const outside = yield* client.getIntegrationConnection({
              params: { integration: "models", handle: writer.handle },
              query: { integrations: decodable },
              responseMode: "response-only"
            });
            assert.strictEqual(outside.status, 404);
          })
        );
      })
  );
});
