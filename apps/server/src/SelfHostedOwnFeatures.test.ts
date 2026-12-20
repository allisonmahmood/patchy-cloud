// @effect-diagnostics nodeBuiltinImport:off -- the door answers only its own Host, which fetch never sends.
/**
 * Patchy Cloud's own features on a server built as the self-hosted entrypoint builds it, with
 * requests and feedback turned off: no waitlist, beta links, demo link or Clerk session script, no
 * Tell Patchy on the portal or at Patchy MCP's door, a release that says it takes no requests or
 * feedback, and a front door that names only the instance's own address. Each is configured or
 * stored as Patchy Cloud would have it, so its absence is the deployment's doing.
 * `SelfHostedFeedback.test.ts` has requests and feedback on.
 */
import { request } from "node:http";
import { assert, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { inject } from "vitest";
import { AgentConnections, BetaLinks, ClientDocumentNetwork } from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { clerkEnv } from "@patchy/auth/testing";
import { Companies, InviteMail, Teams } from "@patchy/companies";
import { Deployment, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Testing from "@patchy/sql/testing";
import { sha256 } from "../../../test/crypto.js";
import * as Server from "./Server.js";

const PUBLIC = "http://patchy.example";
const DEMO_SECRET = "the demo link's own secret";
const password = "a password nobody logs";

/** The whole self-hosted server, with Patchy Cloud's demo link and Clerk's keys in its settings. */
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const storageDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-server-" });
    return Server.layer.pipe(
      Layer.provide([ClientDocumentNetwork.layer, ImapNetwork.layer, ModelsSource.refusing]),
      Layer.provideMerge(Layer.merge(PasswordSignIn.layer, InviteMail.layerFailing)),
      Layer.provideMerge(Layer.merge(Companies.layer, AgentConnections.layer)),
      Layer.provideMerge(Deployment.layerSelfHosted({ reachesPatchysTeam: false })),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(Teams.layer),
      Layer.provideMerge(Testing.layer()),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ...clerkEnv(),
            PATCHY_DEMO_LINK: `${sha256(DEMO_SECRET)}:user_demo:2999-01-01`,
            PATCHY_STORAGE_DIR: storageDir,
            PATCHY_PUBLIC_BASE_URL: PUBLIC,
            PATCHY_SESSION_SECRET: "s".repeat(43),
            PATCHY_COMPANY_DB_ADMIN_URL: inject("postgres").adminUrl,
            PATCHY_COMPANY_DB_URL: inject("postgres").adminUrl,
            PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`
          })
        )
      )
    );
  })
).pipe(Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodeCryptography.layer)));

const send = (path: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    const response = yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: "manual", ...init })
    );
    return { status: response.status, body: yield* Effect.promise(() => response.text()) };
  });

/** A POST over Node's own client, which sends the `Host` given, as fetch never does. */
const posted = (path: string, headers: Record<string, string>, body: string) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    return yield* Effect.callback<string>((resume) => {
      const sent = request(
        { host: "127.0.0.1", port: address.port, path, method: "POST", headers },
        (response) => {
          let text = "";
          response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          response.on("end", () => resume(Effect.succeed(text)));
        }
      );
      sent.end(body);
      return Effect.sync(() => sent.destroy());
    });
  });

/**
 * Companies as the seeded template made its own, many to an instance as on Patchy Cloud, for a
 * test's people to have companies of their own; the instance under test still holds one.
 */
const seeding = Companies.make.pipe(Effect.provide(Deployment.layerDevelopment));

/** Ada, the admin of a company of her own named for `key`, signed in: her cookie and user id. */
const signedIn = Effect.fn("SelfHostedOwnFeatures.signedIn")(function* (key: string) {
  const email = `ada-${key}@example.com`;
  const sql = yield* SqlClient.SqlClient;
  const { userId } = yield* sql.withTransaction(
    (yield* PasswordSignIn.PasswordSignIn).createAccount({
      email,
      name: "Ada",
      password: Redacted.make(password)
    })
  );
  const { user } = yield* (yield* seeding).create({
    clerkUserId: userId,
    email,
    userName: "Ada",
    name: `Acme ${key}`,
    handle: `acme-${key}`
  });
  const { address } = yield* HttpServer.HttpServer;
  if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
  const response = yield* Effect.promise(() =>
    fetch(`http://127.0.0.1:${address.port}/sign-in?return=%2F`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: PUBLIC, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email, password }).toString()
    })
  );
  assert.strictEqual(response.status, 303);
  return {
    cookie: (response.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "",
    userId: user.id
  };
});

it.layer(layer)("Patchy Cloud's own features on a self-hosted server", (it) => {
  it.effect("has no waitlist, beta link, demo link or Clerk session script", () =>
    Effect.gen(function* () {
      const { secret } = yield* BetaLinks.create({ label: "Acme", days: 30 });
      for (const path of ["/auth/session.js", `/join/${secret}`, `/signin/${DEMO_SECRET}`])
        assert.strictEqual((yield* send(path)).status, 404, path);
      const door = yield* send("/");
      assert.strictEqual(door.status, 401);
      assert.notInclude(door.body, "waitlist");
      assert.notInclude(door.body, "/auth/session.js");
    })
  );

  it.effect("names only the instance's own address in /llms.txt, and no waitlist", () =>
    Effect.gen(function* () {
      const llms = yield* send("/llms.txt");
      assert.strictEqual(llms.status, 200);
      assert.notInclude(llms.body, "waitlist");
      // Each address, without the full stop of a sentence it ends.
      const named = (llms.body.match(/https?:\/\/[^\s'/]+/g) ?? []).map((url) =>
        url.replace(/\.$/, "")
      );
      assert.deepStrictEqual([...new Set(named)], [PUBLIC]);
    })
  );

  it.effect("says in its release that it takes no requests or feedback", () =>
    Effect.gen(function* () {
      const release = yield* send("/api/release");
      assert.strictEqual(release.status, 200);
      assert.include(JSON.parse(release.body), { feedback: false });
    })
  );

  it.effect("offers only configured integrations and no cross-company guest access", () =>
    Effect.gen(function* () {
      const { cookie } = yield* signedIn("catalogue");
      const headers = { cookie };
      const catalogue = yield* send("/settings/integrations/connect", { headers });
      assert.strictEqual(catalogue.status, 200);
      assert.notInclude(catalogue.body, 'href="/settings/integrations/connect/github"');
      for (const kind of ["postgres", "posthog", "pidgeon", "attio", "imap", "notion"]) {
        const path = `/settings/integrations/connect/${kind}`;
        assert.include(catalogue.body, `href="${path}"`, kind);
        const form = yield* send(path, { headers });
        assert.strictEqual(form.status, 200, kind);
        assert.notInclude(form.body, "Guests of those patches", kind);
      }
    })
  );

  it.effect("offers no Tell Patchy on the portal", () =>
    Effect.gen(function* () {
      const { cookie } = yield* signedIn("portal");
      const headers = { cookie };
      for (const path of ["/", "/settings/integrations", "/settings/integrations/connect"]) {
        const page = yield* send(path, { headers });
        assert.strictEqual(page.status, 200, path);
        // What the page draws, past the styles every page carries.
        const drawn = page.body.slice(page.body.indexOf("<body>"));
        assert.include(drawn, "Acme portal", path);
        for (const gone of ["Tell Patchy", "/feedback", "Ask for an integration"])
          assert.notInclude(drawn, gone, path);
      }
      for (const path of ["/feedback", "/feedback/new?kind=request", "/feedback/tell.js"])
        assert.strictEqual((yield* send(path, { headers })).status, 404, path);
    })
  );

  it.effect("leaves What's new's entries about what it lacks off its pages, feed and dot", () =>
    Effect.gen(function* () {
      const { cookie, userId } = yield* signedIn("whats-new");
      const headers = { cookie };
      // November's Sign in with Google is Clerk's and Tell Patchy reaches Patchy's team; the 5th's
      // one release only said what the waitlist's links are, which are Clerk's too. Spare machines
      // are Patchy's, and so is the smaller machine that, beside Sign in with Google, was all the
      // 28th had to say.
      const november = yield* send("/whats-new/2026-11", { headers });
      assert.strictEqual(november.status, 200);
      assert.include(november.body, "Connect GitHub");
      for (const gone of [
        "Sign in with Google",
        "Tell Patchy what it",
        "waitlist",
        ", 5 November<",
        "spare machines",
        ", 28 November<"
      ])
        assert.notInclude(november.body, gone);
      const feed = yield* send("/whats-new.json");
      assert.include(feed.body, "Connect GitHub");
      assert.notInclude(feed.body, "Sign in with Google");
      // Release 47's one change is Sign in with Google, so it adds nothing new to see.
      const sql = yield* SqlClient.SqlClient;
      const unseen = Effect.fn(function* (seen: number) {
        yield* sql`UPDATE users SET whats_new_seen = ${seen} WHERE id = ${userId}`;
        const home = yield* send("/", { headers });
        // Only this origin's scripts may ask for the switcher's list.
        const list = yield* send("/switcher.json", {
          headers: { ...headers, "sec-fetch-site": "same-origin" }
        });
        return [
          /What’s new: (\d+) changes? since your last visit/.exec(home.body)?.[1],
          String((JSON.parse(list.body) as { whatsNewUnseen: number }).whatsNewUnseen)
        ];
      });
      const [sidebar, switcher] = yield* unseen(46);
      assert.strictEqual(sidebar, switcher);
      assert.deepStrictEqual(yield* unseen(47), [sidebar, switcher]);
    })
  );

  it.effect("offers no tell_patchy at Patchy MCP's door, in its tools or its instructions", () =>
    Effect.gen(function* () {
      const { userId } = yield* signedIn("door");
      const { tokens } = yield* (yield* AgentConnections.AgentConnections).create({
        userId,
        clientId: "https://claude.ai/oauth/claude-code-client-metadata",
        clientName: "Claude Code"
      });
      const mcp = (id: number, method: string, params: Record<string, unknown>) =>
        posted(
          "/mcp",
          {
            host: new URL(PUBLIC).host,
            authorization: `Bearer ${tokens.accessToken}`,
            "content-type": "application/json",
            "mcp-protocol-version": "2025-06-18"
          },
          JSON.stringify({ jsonrpc: "2.0", id, method, params })
        ).pipe(Effect.map((body) => JSON.parse(body) as { result: Record<string, unknown> }));
      const initialized = yield* mcp(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "claude-code", version: "2.1.308" }
      });
      const instructions = String(initialized.result["instructions"]);
      assert.include(instructions, "You act for Ada at Acme door through Patchy");
      assert.notInclude(instructions, "tell_patchy");
      const listed = yield* mcp(2, "tools/list", {});
      const tools = listed.result["tools"] as ReadonlyArray<{ readonly name: string }>;
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ["find_patches", "open_patch", "read_patch", "change_patch"]
      );
    })
  );
});
