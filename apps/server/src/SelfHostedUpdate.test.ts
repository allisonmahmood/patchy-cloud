// @effect-diagnostics nodeBuiltinImport:off -- the stand-in for GitHub is a loopback Node server.
/**
 * Update available on a server built as the self-hosted entrypoint builds it, its update check
 * asking a loopback stand-in for GitHub's latest release (`PATCHY_UPDATE_CHECK_URL`). An admin's
 * pages offer the release the stand-in names, with the changes the instance is missing; a member's
 * pages offer nothing. `UpdateCheck.test.ts` holds what the check answers when it is off or the
 * instance is current, and core's `html.test.ts` what a page with no update draws.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { inject } from "vitest";
import { CURRENT_RELEASE } from "@patchy/api";
import { ClientDocumentNetwork } from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { Companies, InviteMail, Teams } from "@patchy/companies";
import { Deployment, escapeHtml, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Testing from "@patchy/sql/testing";
import { body } from "../../../scripts/self-hosted-release-notes.mjs";
import * as SelfHosted from "./SelfHosted.js";
import * as Server from "./Server.js";
import * as UpdateCheck from "./UpdateCheck.js";

const PUBLIC = "http://patchy.example";
const password = "a password nobody logs";
const id = Number(/^0\.(\d+)\.0$/.exec(CURRENT_RELEASE)?.[1]);
/** The release `n` after this instance's, or before it when negative. */
const after = (n: number) => `0.${id + n}.0`;
/** A title with markup in it, as the internet may send. */
const marked = '<img src=x onerror="alert(1)">Faster pages';

/** How many releases the stand-in's latest is ahead of this instance's. */
const newest = 2;

/** What scripts/whats-new-json.mjs prints up to `newest`: four changes in it, two in each before. */
const whatsNew = [newest, newest - 1, newest - 2].map((n) => ({
  release: after(n),
  date: "2026-12-07",
  changes: (n === newest
    ? [marked, "Connect Notion", "Pins", "Search"]
    : [`First of ${after(n)}`, `Second of ${after(n)}`]
  ).map((title) => ({ kind: "New", title, detail: `${title}, in detail.`, needs: [] }))
}));

/** Where the instance's check keeps what the stand-in for GitHub answered. */
class Kept extends Context.Service<Kept, string>()("@patchy/server/test/Kept") {}

/**
 * The whole self-hosted server, as `selfhost.ts` builds it, its update check answered by a
 * loopback stand-in naming the release `newest` after this instance's as the latest.
 */
const instance = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-update-" });
    const release = JSON.stringify({
      tag_name: `v${after(newest)}`,
      draft: false,
      prerelease: false,
      body: body({
        release: after(newest),
        image: "ghcr.io/example/patchy-self-hosted",
        releases: whatsNew
      })
    });
    const github = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const server = createServer((_, response) => {
          response.writeHead(200, { "content-type": "application/json" }).end(release);
        });
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.callback<void>((resume) => {
          server.closeAllConnections();
          server.close(() => resume(Effect.void));
        })
    );
    const settings = SelfHosted.settings({ root: "/nonexistent", self: "/nonexistent" }).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            PATCHY_UPDATE_CHECK_URL: `http://127.0.0.1:${(github.address() as AddressInfo).port}/repos/example/patchy/releases/latest`,
            PATCHY_DATA_DIR: dataDir,
            PATCHY_PUBLIC_BASE_URL: PUBLIC,
            PATCHY_SESSION_SECRET: "s".repeat(43),
            PATCHY_COMPANY_DB_ADMIN_URL: inject("postgres").adminUrl,
            PATCHY_COMPANY_DB_URL: inject("postgres").adminUrl,
            PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`
          })
        )
      )
    );
    return Server.layer.pipe(
      // As `launch.ts` provides the entrypoint's update check: around the whole server.
      Layer.provide(UpdateCheck.shown.pipe(Layer.provide(UpdateCheck.layer))),
      Layer.provide([ClientDocumentNetwork.layer, ImapNetwork.layer, ModelsSource.refusing]),
      Layer.provideMerge(Layer.merge(PasswordSignIn.layer, InviteMail.layerFailing)),
      Layer.provideMerge(Companies.layer),
      Layer.provideMerge(SelfHosted.deployment),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(Teams.layer),
      Layer.provideMerge(Testing.layer()),
      Layer.provideMerge(Layer.succeed(Kept, `${dataDir}/update-check.json`)),
      Layer.provide(settings)
    );
  })
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptography.layer)));

/** Waits for the check's first answer to be kept, as it is once the check has learned it. */
const learned = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const kept = yield* Kept;
  for (let tries = 0; tries < 250 && !(yield* fs.exists(kept)); tries++)
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.isTrue(yield* fs.exists(kept), "The update check never kept an answer");
});

/** Companies as the seeded template made its own, for the test's company. */
const seeding = Companies.make.pipe(Effect.provide(Deployment.layerDevelopment));

/** Signs `email` in with the password, answering with the session's cookie. */
const signIn = (email: string) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    const signedIn = yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}/sign-in?return=%2F`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: PUBLIC, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email, password }).toString()
      })
    );
    assert.strictEqual(signedIn.status, 303);
    return (signedIn.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
  });

/** Ada, the admin of Acme Tools, and Ben, a member there: each one's Home, from its `<body>`. */
const homes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const accounts = yield* PasswordSignIn.PasswordSignIn;
  const account = (email: string, name: string) =>
    sql.withTransaction(accounts.createAccount({ email, name, password: Redacted.make(password) }));
  const ada = yield* account("ada@acme.example", "Ada Admin");
  const { company } = yield* (yield* seeding).create({
    clerkUserId: ada.userId,
    email: "ada@acme.example",
    userName: "Ada Admin",
    name: "Acme Tools",
    handle: "acme-tools"
  });
  const ben = yield* account("ben@acme.example", "Ben Member");
  yield* sql`INSERT INTO users (id, company_id, clerk_user_id, email, name, role)
    VALUES ('usr_ben', ${company.id}, ${ben.userId}, 'ben@acme.example', 'Ben Member', 'member')`;
  const { address } = yield* HttpServer.HttpServer;
  if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
  const home = (cookie: string) =>
    Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}/`, { headers: { cookie } })
        .then((response) => response.text())
        // The stylesheet's comments name it; the page is what a person sees.
        .then((page) => page.slice(page.indexOf("<body>")))
    );
  return {
    admin: yield* home(yield* signIn("ada@acme.example")),
    member: yield* home(yield* signIn("ben@acme.example"))
  };
});

/** Update available's panel on `page`, or none. */
const panel = (page: string) =>
  /<div id="update-available"[^>]*>([\s\S]*?)<\/div><\/div>/.exec(page)?.[1];

it.layer(instance)("an instance two releases behind the newest", (it) => {
  it.effect(
    "offers its admin the update, with what it brings and the command, and never a member",
    () =>
      Effect.gen(function* () {
        yield* learned;
        const { admin, member } = yield* homes;
        assert.include(admin, 'popovertarget="update-available">');
        const shown = panel(admin) ?? assert.fail("Ada's Home has no Update available panel");
        assert.include(shown, `Update available</strong>${CURRENT_RELEASE} → ${after(newest)}</p>`);
        // The newest release's changes first, five in all, its markup shown as text.
        const titles = [
          ...shown.matchAll(/<span class="app-headline-kind">New<\/span><span>([^<]*)</g)
        ].map(([, title]) => title);
        assert.deepStrictEqual(titles, [
          escapeHtml(marked),
          "Connect Notion",
          "Pins",
          "Search",
          `First of ${after(1)}`
        ]);
        assert.notInclude(admin, "<img");
        assert.include(shown, '<p class="app-update-more">And 1 more change</p>');
        assert.include(shown, `<code aria-label="Update command">${UpdateCheck.command}</code>`);
        assert.notInclude(member, "update-available");
        assert.notInclude(member, "Update available");
      })
  );
});
