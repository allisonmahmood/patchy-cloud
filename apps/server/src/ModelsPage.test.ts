import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { DEV_SEED } from "@patchy/auth/seed";
import { signedInCookies, signSession } from "@patchy/auth/testing";
import { Teams } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { send, server } from "./test/server.js";

/** The Models page on the real server: where it links from, and that a host with it off has none. */

const origin = "https://patchy.example";
const cookie = signedInCookies(
  signSession({ sub: DEV_SEED.clerkUserId, email: DEV_SEED.email, name: "Owner", azp: origin })
);
const read = (path: string) =>
  Effect.flatMap(
    send(HttpClientRequest.get(path).pipe(HttpClientRequest.setHeaders({ cookie }))),
    (response) => Effect.map(response.text, (html) => ({ status: response.status, html }))
  );
const manual = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  layer.pipe(
    Layer.provideMerge(NodeCryptography.layer),
    // Pages answer forms with a redirect, which the test reads instead of following.
    Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
  );

it.layer(manual(server()))("the Models page on the real server", (it) => {
  it.effect("is where a team's model role links from the Teams page, for an admin", () =>
    Effect.gen(function* () {
      const actor = { companyId: DEV_SEED.companyId, actorId: DEV_SEED.userId };
      const team = yield* (yield* Teams.Teams).create({ ...actor, name: "Model team" });
      // A provider and a role on it for the team, as the Models page makes them.
      const sql = yield* SqlClient.SqlClient;
      const connection = (id: string, integration: string, handle: string, audience: string) =>
        sql`INSERT INTO connections(id, company_id, integration, handle, description, mode, status,
            display, credentials, key_id, credential_revision, metadata_revision, created_by,
            audience_kind)
          VALUES (${id}, ${actor.companyId}, ${integration}, ${handle}, '', 'company', 'connected',
            '{}', '', '', 1, 1, ${actor.actorId}, ${audience})`;
      yield* connection("conn_link_key", "openai", "main", "company");
      yield* connection("conn_link_role", "models", "team-triage", "teams");
      yield* sql`INSERT INTO model_roles (connection_id, company_id, kind, provider_id, model)
        VALUES ('conn_link_role', ${actor.companyId}, 'text', 'conn_link_key', 'gpt-5-mini')`;
      yield* sql`INSERT INTO connection_team_grants(connection_id, company_id, team_id)
        VALUES ('conn_link_role', ${actor.companyId}, ${team.id})`;
      const role = { id: "conn_link_role" };
      // The team's page links the role to its row there.
      const page = yield* read(`/settings/company/teams?team=${team.id}`);
      assert.strictEqual(page.status, 200);
      assert.match(
        page.html,
        /href="\/settings\/integrations\/models#role-[^"]+">models\/team-triage</
      );
      // Asking to delete the team offers the role's Edit, where its audience changes.
      const asked = yield* read(`/settings/company/teams?team=${team.id}&view=delete`);
      assert.include(asked.html, `href="/settings/integrations/models/${role.id}/edit"`);
      assert.notInclude(asked.html, "can be changed once Models is on");
      assert.strictEqual((yield* read("/settings/integrations/models")).status, 200);
    })
  );
});

it.layer(manual(server({ PATCHY_MODELS: "" })))("the Models page with the switch off", (it) => {
  it.effect("has no route or offer, answering as a host without Models does", () =>
    Effect.gen(function* () {
      // As a provider left from while Models was on.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO connections(id, company_id, integration, handle, description, mode,
          status, display, credentials, key_id, credential_revision, metadata_revision, created_by)
        VALUES ('conn_models_off', ${DEV_SEED.companyId}, 'openai', 'main', '', 'company',
          'connected', '{}', '', '', 1, 1, ${DEV_SEED.userId})`;
      // The page reads as a connection that isn't there, and a provider's connect page as an
      // integration Patchy doesn't ship.
      const page = yield* read("/settings/integrations/models");
      const missing = yield* read("/settings/integrations/conn_never_made");
      assert.strictEqual(page.status, 404);
      assert.strictEqual(page.status, missing.status);
      assert.include(page.html, "This connection could not be found.");
      const connect = yield* read("/settings/integrations/connect/openai");
      const unknown = yield* read("/settings/integrations/connect/nonesuch");
      assert.strictEqual(connect.status, 404);
      assert.strictEqual(connect.status, unknown.status);
      for (const path of [
        "/settings/integrations/models/connect",
        "/settings/integrations/models/conn_models_off/rotate"
      ])
        assert.strictEqual((yield* read(path)).status, 404, path);
      const posted = yield* send(
        HttpClientRequest.post("/settings/integrations/models/conn_models_off/disconnect").pipe(
          HttpClientRequest.setHeaders({ cookie, origin }),
          HttpClientRequest.bodyUrlParams({})
        )
      );
      assert.strictEqual(posted.status, 404);
      const [stored] = yield* sql<{ readonly status: string }>`SELECT status FROM connections
        WHERE id = 'conn_models_off'`;
      assert.strictEqual(stored?.status, "connected");
      const catalogue = yield* read("/settings/integrations/connect");
      assert.notInclude(catalogue.html, "/settings/integrations/models");
      assert.notInclude(catalogue.html, "AI model calls");
    })
  );
});
