import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { DEV_SEED } from "@patchy/auth/seed";
import { signedInCookies, signSession } from "@patchy/auth/testing";
import { Companies, Teams } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { Models } from "@patchy/integrations";
import { send, server } from "./test/server.js";

/**
 * The Models page on the real server: where it links from, who reaches it, and that anyone who
 * can't use it, and a host with the switch off, gets exactly what a host without Models gives.
 */

const origin = "https://patchy.example";
const cookieFor = (person: {
  readonly sub: string;
  readonly email: string;
  readonly name: string;
}) => signedInCookies(signSession({ ...person, azp: origin }));
const owner = cookieFor({ sub: DEV_SEED.clerkUserId, email: DEV_SEED.email, name: "Owner" });

/**
 * Who asks: a person's cookie, or no one signed in; whether the post is this site's; and whether
 * it is a browser's page load, which Clerk's development instance sets up with a handshake.
 */
interface Asker {
  readonly cookie?: string;
  readonly crossSite?: boolean;
  readonly navigation?: boolean;
}
/** What came back, by what kind of page it is. */
type Answer =
  | "public 404"
  /** The same page, from the patch address fallback, which may set Clerk's own cookies. */
  | "address 404"
  | "missing connection"
  | "sign-in door"
  | "cross-site refusal"
  | "browser handshake"
  | "page";
const kindOf = (status: number, html: string): Answer =>
  status === 307
    ? "browser handshake"
    : html.includes("This page isn't available")
      ? "public 404"
      : html.includes("This connection could not be found.")
        ? "missing connection"
        : html.includes("Sign in to Patchy")
          ? "sign-in door"
          : html.includes("Submit this form from this Patchy instance.")
            ? "cross-site refusal"
            : "page";
const ask = Effect.fn(function* (asker: Asker, method: "GET" | "POST", path: string) {
  const headers: Record<string, string> = {
    ...(asker.cookie === undefined ? {} : { cookie: asker.cookie }),
    ...(method === "POST"
      ? { origin: asker.crossSite === true ? "https://elsewhere.example" : origin }
      : {}),
    ...(asker.navigation === true ? { accept: "text/html", "sec-fetch-dest": "document" } : {})
  };
  const request =
    method === "GET"
      ? HttpClientRequest.get(path)
      : HttpClientRequest.post(path).pipe(HttpClientRequest.bodyUrlParams({}));
  const response = yield* send(request.pipe(HttpClientRequest.setHeaders(headers)));
  const html = yield* response.text;
  return {
    status: response.status,
    answer: kindOf(response.status, html),
    html,
    location: response.headers.location,
    cookies: response.headers["set-cookie"]
  };
});
const read = (path: string) => ask({ cookie: owner }, "GET", path);

/** The server with its company service beside it, for the people the test signs in as. */
const manual = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Companies.layer.pipe(
    Layer.provideMerge(layer),
    Layer.provideMerge(NodeCryptography.layer),
    // Pages answer forms with a redirect, which the test reads instead of following.
    Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
  );

/** A provider and a role on it, as the Models page makes them, kept whatever the switch says. */
const seed = Effect.fn(function* (prefix: string) {
  const sql = yield* SqlClient.SqlClient;
  const actor = { companyId: DEV_SEED.companyId, actorId: DEV_SEED.userId };
  const team = yield* (yield* Teams.Teams).create({ ...actor, name: `${prefix} team` });
  const connection = (id: string, integration: string, handle: string, audience: string) =>
    sql`INSERT INTO connections(id, company_id, integration, handle, description, mode, status,
        display, credentials, key_id, credential_revision, metadata_revision, created_by,
        audience_kind)
      VALUES (${id}, ${actor.companyId}, ${integration}, ${handle}, '', 'company', 'connected',
        '{}', '', '', 1, 1, ${actor.actorId}, ${audience})`;
  const provider = `conn_${prefix}_key`;
  const role = `conn_${prefix}_role`;
  yield* connection(provider, "openai", `${prefix}-main`, "company");
  yield* connection(role, "models", `${prefix}-triage`, "teams");
  yield* sql`INSERT INTO model_roles (connection_id, company_id, kind, provider_id, model)
    VALUES (${role}, ${actor.companyId}, 'text', ${provider}, 'gpt-5-mini')`;
  yield* sql`INSERT INTO connection_team_grants(connection_id, company_id, team_id)
    VALUES (${role}, ${actor.companyId}, ${team.id})`;
  const statuses = Effect.map(
    sql<{ readonly id: string; readonly status: string }>`SELECT id, status FROM connections
      WHERE id IN (${provider}, ${role}) ORDER BY id`,
    (rows) => rows.map((row) => `${row.id} ${row.status}`)
  );
  return { team, provider, role, statuses };
});

/** A member of the seed's company, signed in. */
const member = Effect.fn(function* (label: string) {
  const companies = yield* Companies.Companies;
  const email = `${label}@member.example`;
  const invite = yield* companies.createInvite({
    companyId: DEV_SEED.companyId,
    invitedBy: DEV_SEED.userId,
    email,
    role: "member"
  });
  yield* companies.consumeInvite({
    inviteId: invite.id,
    clerkUserId: `user_${label}`,
    email,
    name: label
  });
  return cookieFor({ sub: `user_${label}`, email, name: label });
});

/**
 * Every address the Models page adds, each method, for a known and an unknown record, and what
 * someone who can't use it gets there: what a host without Models gives at the same address.
 */
const unauthorized = Effect.fn(function* (prefix: string) {
  const records = yield* seed(prefix);
  const asMember = { cookie: yield* member(`${prefix}-member`) };
  const signedOut = {};
  const browser = { navigation: true };
  const crossSite = { cookie: owner, crossSite: true };
  const nested = [
    "add-role",
    "rotate",
    "readdress",
    "disconnect",
    "delete",
    "edit",
    "test",
    "calls"
  ] as const;
  // The page and its dialogs, which are queries on it, answer as the `:id` route there does.
  const asPage = (path: string) =>
    [
      [asMember, "GET", path, "missing connection"],
      [signedOut, "GET", path, "sign-in door"],
      [browser, "GET", path, "browser handshake"]
    ] as const;
  const rows: Array<readonly [Asker, "GET" | "POST", string, Answer]> = [
    ...asPage("/settings/integrations/models"),
    ...asPage("/settings/integrations/models?connect"),
    // The addresses dialogs had before they were queries: nothing here answers them on either.
    ...[asMember, signedOut, browser].map(
      (asker) => [asker, "GET", "/settings/integrations/models/connect", "address 404"] as const
    ),
    ...[records.provider, records.role, "conn_never_made"].flatMap((id) => [
      ...nested.flatMap((action) => [
        ...asPage(`/settings/integrations/models?${action}=${id}`),
        ...[asMember, signedOut, browser].map(
          (asker) =>
            [asker, "GET", `/settings/integrations/models/${id}/${action}`, "address 404"] as const
        ),
        ...[asMember, signedOut, crossSite].map(
          (asker) =>
            [asker, "POST", `/settings/integrations/models/${id}/${action}`, "public 404"] as const
        )
      ]),
      ...(["reconnect", "check"] as const).flatMap((action) =>
        [asMember, signedOut, crossSite].map(
          (asker) =>
            [asker, "POST", `/settings/integrations/models/${id}/${action}`, "public 404"] as const
        )
      )
    ]),
    // Every provider there is, so the next one added is covered too.
    ...Models.providers.flatMap((provider) => {
      const path = `/settings/integrations/connect/${provider}`;
      return [
        [asMember, "GET", path, "missing connection"] as const,
        [asMember, "POST", path, "missing connection"] as const,
        [signedOut, "GET", path, "sign-in door"] as const,
        [signedOut, "POST", path, "sign-in door"] as const,
        [browser, "GET", path, "browser handshake"] as const,
        [crossSite, "POST", path, "cross-site refusal"] as const
      ];
    })
  ];
  const statuses: Record<Answer, number> = {
    "public 404": 404,
    "address 404": 404,
    "missing connection": 404,
    "sign-in door": 401,
    "cross-site refusal": 403,
    "browser handshake": 307,
    page: 200
  };
  for (const [asker, method, path, expected] of rows) {
    const got = yield* ask(asker, method, path);
    const who =
      asker === asMember
        ? "member"
        : asker === signedOut
          ? "signed out"
          : asker === browser
            ? "browser"
            : "cross-site";
    const label = `${who} ${method} ${path}`;
    assert.strictEqual(got.answer, expected === "address 404" ? "public 404" : expected, label);
    assert.strictEqual(got.status, statuses[expected], label);
    // The public 404 is one fixed page: no redirect and no cookie, as the fallback answers. Clerk
    // never sets a browser up on a post, so `withViewerOr`'s own test holds its handshakes.
    if (expected === "public 404") {
      assert.isUndefined(got.location, label);
      assert.isUndefined(got.cookies, label);
    }
    if (expected === "browser handshake")
      assert.match(got.location ?? "", /^https:\/\/clerk\./, label);
  }
  // None of it changed anything.
  assert.deepStrictEqual(yield* records.statuses, [
    `${records.provider} connected`,
    `${records.role} connected`
  ]);
  return records;
});

it.layer(manual(server()))("the Models page on the real server", (it) => {
  it.effect("is where a team's model role links from the Teams page, for an admin", () =>
    Effect.gen(function* () {
      const { team, role } = yield* seed("link");
      // The team's page links the role to its row there.
      const page = yield* read(`/settings/company/teams?team=${team.id}`);
      assert.strictEqual(page.status, 200);
      assert.match(
        page.html,
        /href="\/settings\/integrations\/models#role-[^"]+">models\/link-triage</
      );
      // Asking to delete the team offers the role's Edit, where its audience changes.
      const asked = yield* read(`/settings/company/teams?team=${team.id}&view=delete`);
      assert.include(asked.html, `href="/settings/integrations/models?edit=${role}"`);
      assert.notInclude(asked.html, "can be changed once Models is on");
      assert.strictEqual((yield* read("/settings/integrations/models")).status, 200);
    })
  );

  it.effect(
    "answers anyone who can't use it, at every address it adds, as a host without Models does",
    () => Effect.asVoid(unauthorized("on"))
  );

  it.effect(
    "shows another company's admin none of this company's records, and lets them change none",
    () =>
      Effect.gen(function* () {
        const records = yield* seed("theirs");
        const other = yield* (yield* Companies.Companies).create({
          handle: "models-outsider",
          name: "Outsider",
          clerkUserId: "user_models_outsider",
          email: "admin@outsider.example",
          userName: "Outsider"
        });
        const outsider = {
          cookie: cookieFor({
            sub: "user_models_outsider",
            email: other.user.email,
            name: "Outsider"
          })
        };
        const own = yield* ask(outsider, "GET", "/settings/integrations/models");
        assert.strictEqual(own.status, 200);
        assert.notInclude(own.html, "theirs-triage");
        for (const action of ["edit", "disconnect", "delete", "test", "readdress"] as const) {
          assert.strictEqual(
            (yield* ask(outsider, "GET", `/settings/integrations/models?${action}=${records.role}`))
              .status,
            404
          );
          // A test call names a role; the rest are posted at the provider.
          const target = action === "test" ? records.role : records.provider;
          assert.strictEqual(
            (yield* ask(outsider, "POST", `/settings/integrations/models/${target}/${action}`))
              .status,
            404
          );
        }
        assert.deepStrictEqual(yield* records.statuses, [
          `${records.provider} connected`,
          `${records.role} connected`
        ]);
      })
  );
});

it.layer(manual(server({ PATCHY_MODELS: "" })))("the Models page with the switch off", (it) => {
  it.effect(
    "answers at every address the page would add exactly as for anyone who can't use it",
    () => Effect.asVoid(unauthorized("off"))
  );

  it.effect(
    "shows nothing of Models with its records kept, and an admin's post makes nothing",
    () =>
      Effect.gen(function* () {
        const { team, provider, role, statuses } = yield* seed("kept");
        const asMember = { cookie: yield* member("kept-member") };
        for (const asker of [{ cookie: owner }, asMember])
          for (const path of [
            "/settings/integrations",
            "/settings/integrations/connect",
            `/settings/company/teams?team=${team.id}`
          ]) {
            const page = yield* ask(asker, "GET", path);
            assert.strictEqual(page.status, 200, path);
            for (const trace of [
              "/settings/integrations/models",
              "kept-triage",
              "kept-main",
              "AI model calls"
            ])
              assert.notInclude(page.html, trace, path);
          }
        // As an admin, the page and a provider's connect page are what any missing ones are.
        assert.strictEqual(
          (yield* read("/settings/integrations/models")).answer,
          "missing connection"
        );
        assert.strictEqual(
          (yield* read("/settings/integrations/connect/openai")).answer,
          (yield* read("/settings/integrations/connect/nonesuch")).answer
        );
        const posted = yield* send(
          HttpClientRequest.post("/settings/integrations/connect/openai").pipe(
            HttpClientRequest.setHeaders({ cookie: owner, origin }),
            HttpClientRequest.bodyUrlParams({ key: "sk-made-while-off" })
          )
        );
        assert.strictEqual(posted.status, 404);
        // The post would have made OpenAI's first key, `main`; the seeded ones have other handles.
        const sql = yield* SqlClient.SqlClient;
        const made = yield* sql`SELECT id FROM connections WHERE company_id = ${DEV_SEED.companyId}
        AND integration = 'openai' AND handle = 'main'`;
        assert.lengthOf(made, 0);
        assert.deepStrictEqual(yield* statuses, [`${provider} connected`, `${role} connected`]);
      })
  );
});
