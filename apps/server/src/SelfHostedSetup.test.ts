/**
 * First-run setup on a server built as the self-hosted entrypoint builds it, over a new database
 * the server migrates itself, with the start-up line built after it as `launch.ts` builds it: the
 * link and its kept code, the code's exchange for a ticket, what answers before setup, the code's
 * refusals and limit, the one transaction, setup itself, and afterwards one company and no terms
 * prompt or acceptance anywhere.
 */
import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock, TestConsole } from "effect/testing";
import { inject } from "vitest";
import { MachineTokens } from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { clientDocumentFixtures, layerClientDocumentNetwork } from "@patchy/auth/testing";
import { InviteMail } from "@patchy/companies";
import { Deployment, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Testing from "@patchy/sql/testing";
import { sha256 } from "../../../test/crypto.js";
import { migrations } from "./migrations.js";
import * as SelfHosted from "./SelfHosted.js";
import * as Server from "./Server.js";
import * as ResetPage from "./ResetPage.js";
import * as SetupPage from "./SetupPage.js";
import { html, publishBody, raw } from "./test/server.js";

const PUBLIC = "http://patchy.example";
const CLAUDE_CODE = clientDocumentFixtures.claudeCode;
const password = "a password nobody logs";
/** What a browser says when it loads a page in a tab, which is all the terms prompt answers. */
const pageLoad = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

/**
 * A new self-hosted instance: the whole server on a new database, its data directory, and the
 * start-up line built once the server is, writing to the test's console with the server's logs
 * and wide events. `settings` go over the instance's own, and `database` are its database's.
 */
const instance = (settings: Record<string, string> = {}, database: Record<string, string> = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const storageDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-server-" });
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-data-" });
      const server = Server.layer.pipe(
        Layer.provide([
          layerClientDocumentNetwork([CLAUDE_CODE]),
          ImapNetwork.layer,
          ModelsSource.refusing
        ]),
        Layer.provideMerge(Layer.merge(ResetPage.layer, InviteMail.layerFailing)),
        Layer.provideMerge(MachineTokens.layer),
        Layer.provideMerge(Deployment.layerSelfHosted({ reachesPatchysTeam: false })),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Testing.emptyLayer(migrations, database))
      );
      return SetupPage.link.pipe(
        Layer.provideMerge(server),
        Layer.provideMerge(TestConsole.layer),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              PATCHY_DATA_DIR: dataDir,
              PATCHY_STORAGE_DIR: storageDir,
              PATCHY_PUBLIC_BASE_URL: PUBLIC,
              PATCHY_SESSION_SECRET: "s".repeat(43),
              PATCHY_COMPANY_DB_ADMIN_URL: inject("postgres").adminUrl,
              PATCHY_COMPANY_DB_URL: inject("postgres").adminUrl,
              PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`,
              ...settings
            })
          )
        )
      );
    })
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCryptography.layer)));

const send = (path: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    const response = yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: "manual", ...init })
    );
    const setCookies = response.headers.getSetCookie();
    const setCookie = setCookies[0] ?? "";
    return {
      status: response.status,
      location: response.headers.get("location"),
      setup: response.headers.get("patchy-setup"),
      retryAfter: response.headers.get("retry-after"),
      referrerPolicy: response.headers.get("referrer-policy"),
      setCookies,
      setCookie,
      cookie: setCookie.split(";")[0] ?? "",
      body: yield* Effect.promise(() => response.text())
    };
  });
const post = (path: string, form: Record<string, string>, cookie?: string) =>
  send(path, {
    method: "POST",
    headers: {
      origin: PUBLIC,
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie === undefined ? {} : { cookie })
    },
    body: new URLSearchParams(form).toString()
  });
/** A page loaded in a tab by whoever holds `cookie`. */
const load = (path: string, cookie: string) => send(path, { headers: { cookie, ...pageLoad } });

/** Every line the server and the start-up line wrote, wide events and logs alike. */
const lines = Effect.map(
  Effect.all([
    TestConsole.logLines,
    TestConsole.infoLines,
    TestConsole.warnLines,
    TestConsole.errorLines,
    TestConsole.debugLines
  ]),
  (all) => all.flat().map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
);

/** The link the start-up lines printed, each of them. */
const printedLinks = Effect.map(lines, (written) =>
  written.flatMap((line) => /^Set up Patchy at (\S+)$/.exec(line)?.[1] ?? [])
);

/** The code the first start-up line's link carries. */
const printedCode = Effect.map(
  printedLinks,
  ([printed = ""]) => new URL(printed).searchParams.get("code") ?? ""
);

/** The ticket cookie opening the link with `code` exchanges it for, as a `Cookie` header. */
const ticket = (code: string) =>
  Effect.gen(function* () {
    const opened = yield* send(`/setup?code=${code}`);
    assert.deepStrictEqual([opened.status, opened.location], [303, "/setup"]);
    return opened.cookie;
  });

/**
 * The start-up line again, as the server starting over the same database and data directory
 * builds it, not the instance's memoized one: what it wrote, to a console of its own.
 */
const restart = Effect.scoped(
  Effect.andThen(Layer.build(Layer.fresh(SetupPage.link)), TestConsole.logLines)
).pipe(Effect.provide(Layer.fresh(TestConsole.layer)));

const codeFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join(yield* SelfHosted.dataDir, "secrets", SelfHosted.kept.firstRunCode.file);
});

/** How many rows each table that setup writes holds. */
const counts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly accounts: number;
    readonly credentials: number;
    readonly companies: number;
    readonly users: number;
    readonly terms: number;
  }>`SELECT (SELECT count(*)::int FROM auth_users) AS accounts,
      (SELECT count(*)::int FROM auth_accounts) AS credentials,
      (SELECT count(*)::int FROM companies) AS companies,
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM terms_acceptances) AS terms`;
  return row ?? assert.fail("The counts came back empty");
});
const nothing = { accounts: 0, credentials: 0, companies: 0, users: 0, terms: 0 };

/** The form filled in, with `changes` over it. */
const filled = (changes: Record<string, string> = {}) => ({
  company: "Acme Tools",
  name: "Ada Lovelace",
  email: "ada@example.com",
  password,
  ...changes
});

it.layer(instance())("first-run setup on a new self-hosted instance", (it) => {
  it.effect("prints a link at start with a code it keeps, the same after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const [printed] = yield* printedLinks;
      assert.isDefined(printed);
      const url = new URL(printed);
      assert.strictEqual(`${url.origin}${url.pathname}`, `${PUBLIC}/setup`);
      const code = url.searchParams.get("code") ?? "";
      assert.match(code, /^[A-Za-z0-9_-]{43}$/);
      const file = yield* codeFile;
      assert.strictEqual((yield* fs.readFileString(file)).trim(), code);
      assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600);
      // A restart prints the same link.
      assert.deepStrictEqual(yield* restart, [`Set up Patchy at ${printed}`]);
    })
  );

  it.effect("before setup answers only setup and what is public, and refuses the rest", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const path of ["/healthz", "/healthz/deep", "/install.mjs", "/api/release"])
        assert.strictEqual((yield* send(path)).status, 200, path);
      const setup = yield* send("/setup");
      assert.strictEqual(setup.status, 200);
      assert.include(setup.body, "Setup needs its link");
      assert.include(setup.body, "docker compose logs patchy");
      // Every other page leads to setup, whatever its method.
      for (const [path, init] of [
        ["/", {}],
        ["/sign-in", {}],
        ["/llms.txt", {}],
        ["/settings/people", {}],
        ["/acme/notes/", {}],
        ["/sign-in", { method: "POST", headers: { origin: PUBLIC }, body: "email=a&password=b" }]
      ] as const) {
        const page = yield* send(path, init);
        assert.deepStrictEqual([page.status, page.location], [303, "/setup"], path);
      }
      // The API, Patchy MCP's door and OAuth each refuse in their own shape, writing nothing.
      const json = { "content-type": "application/json" };
      for (const [path, init, body] of [
        [
          "/api/login/device",
          { method: "POST", headers: json, body: "{}" },
          { ok: false, error: "This Patchy isn't set up yet." }
        ],
        ["/api/me", {}, { ok: false, error: "This Patchy isn't set up yet." }],
        [
          "/mcp",
          { method: "POST", headers: json, body: "{}" },
          { error: "not_set_up", error_description: "This Patchy isn't set up yet." }
        ],
        [
          "/oauth/token",
          { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token" }) },
          { error: "not_set_up", error_description: "This Patchy isn't set up yet." }
        ],
        [
          "/.well-known/oauth-authorization-server",
          {},
          { error: "not_set_up", error_description: "This Patchy isn't set up yet." }
        ]
      ] as const) {
        const refused = yield* send(path, init);
        assert.strictEqual(refused.status, 503, path);
        if (path.startsWith("/api/")) assert.strictEqual(refused.setup, "required");
        assert.deepStrictEqual(JSON.parse(refused.body), body, path);
      }
      const [{ logins = -1 } = {}] = yield* sql<{ readonly logins: number }>`
        SELECT count(*)::int AS logins FROM device_logins`;
      assert.strictEqual(logins, 0);
      assert.deepStrictEqual(yield* counts, nothing);
    })
  );

  it.effect("before setup decides a request by the route Effect's router finds for it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const notSetUp = { ok: false, error: "This Patchy isn't set up yet." };
      // A device login's body, which would make one if the request reached it.
      const login = { machineNameHint: "a laptop" };
      // The router reads a path up to its first `;`, whatever its letter case, and never resolves a
      // dot segment, so each of these is the route before its `;` to the router, whatever it
      // spells once resolved.
      for (const [method, target] of [
        ["POST", "/api/login/device;/../../../healthz"],
        ["POST", "/api/login/device;/../../../setup"],
        ["GET", "/api/me;/../../install.mjs"],
        ["POST", "/API/login/device"]
      ] as const) {
        const refused = yield* raw(method, target, method === "POST" ? login : undefined);
        assert.strictEqual(refused.status, 503, target);
        assert.deepStrictEqual(JSON.parse(refused.body), notSetUp, target);
      }
      for (const [method, target] of [
        ["POST", "/healthz"],
        ["POST", "/sign-in;/../setup"],
        ["GET", "/sign-in;/../../assets/ui.js"],
        ["GET", "/sign-in;/../../api/release"],
        ["GET", "/sign-in;/../../sdk/patchy-0.1.0-abc.tgz"]
      ] as const) {
        const refused = yield* raw(method, target, method === "POST" ? login : undefined);
        assert.deepStrictEqual([refused.status, refused.location], [303, "/setup"], target);
      }
      // Paths the router reads as a health route are one.
      for (const target of ["/healthz/", "/HEALTHZ", "//healthz/deep", "/healthz;x"])
        assert.strictEqual((yield* raw("GET", target)).status, 200, target);
      const [{ logins = -1 } = {}] = yield* sql<{ readonly logins: number }>`
        SELECT count(*)::int AS logins FROM device_logins`;
      assert.strictEqual(logins, 0);
      assert.deepStrictEqual(yield* counts, nothing);
    })
  );

  it.effect("answers 503 to all but the health routes while it can't tell if it is set up", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The database gone from under the gate and from under each link's page.
      const hidden = Effect.forEach(["companies", "invites", "reset_links"], (table) =>
        Effect.acquireRelease(
          sql`ALTER TABLE ${sql(table)} RENAME TO ${sql(`${table}_hidden`)}`,
          () =>
            sql`ALTER TABLE ${sql(`${table}_hidden`)} RENAME TO ${sql(table)}`.pipe(Effect.orDie)
        )
      );
      const token = "t".repeat(43);
      // A browser that opened an earlier link still holds its ticket.
      const holding = (cookie: string) => ({ headers: { cookie: `${cookie}=an-earlier-ticket` } });
      const answers = yield* Effect.scoped(
        Effect.andThen(
          hidden,
          Effect.all([
            send("/healthz"),
            send("/setup"),
            send("/install.mjs"),
            send("/api/release"),
            send("/mcp", { method: "POST", body: "{}" }),
            // A link opened then is its own page's to answer: off its secret's address, with any
            // earlier ticket ended, before the 503 is drawn.
            send("/setup?code=a-code", holding("patchy_setup")),
            send(`/invite?token=${token}`, holding("patchy_invite")),
            send(`/RESET/?token=${token}`, holding("patchy_reset")),
            // The query is all that follows the first `?`, as the page reads it.
            send(`/reset?from=a?b&token=${token}`, holding("patchy_reset")),
            send("/setup?unavailable"),
            send("/invite?unavailable"),
            send(`/sign-in?token=${token}`),
            send(`/invite?token=${token}`, { method: "POST" }),
            // A code that is empty, or empty before another, is a code all the same.
            send("/setup?code=", holding("patchy_setup")),
            send("/setup?code=&code=a-code", holding("patchy_setup")),
            // After a second `?` the name is `?token`, to the gate as to the page.
            send(`/invite??token=${token}`, holding("patchy_invite")),
            send(`/reset??token=${token}`, holding("patchy_reset")),
            send("/setup??code=a-code", holding("patchy_setup")),
            // Another link's secret opens nothing here, so the gate answers.
            send("/invite?code=a-code"),
            send("/reset?code=a-code"),
            send(`/setup?token=${token}`)
          ])
        )
      );
      assert.deepStrictEqual(
        answers.map((answer) => [
          answer.status,
          answer.location,
          answer.setCookies.map((each) => each.split(";")[0])
        ]),
        [
          [200, null, []],
          [503, null, []],
          [503, null, []],
          [503, null, []],
          [503, null, []],
          [303, "/setup?unavailable", ["patchy_setup="]],
          [303, "/invite?unavailable", ["patchy_invite="]],
          [303, "/reset?unavailable", ["patchy_reset="]],
          [303, "/reset?unavailable", ["patchy_reset="]],
          [503, null, []],
          [503, null, []],
          [503, null, []],
          [503, null, []],
          [303, "/setup?unavailable", ["patchy_setup="]],
          [303, "/setup?unavailable", ["patchy_setup="]],
          [503, null, []],
          [503, null, []],
          [503, null, []],
          [503, null, []],
          [503, null, []],
          [503, null, []]
        ]
      );
      const [, setup, , release, door] = answers;
      assert.include(setup?.body, "Patchy is unavailable");
      // Each page's 503 is the gate's own, under its referrer policy, not a link page's.
      const gates = answers.filter(
        ({ status }, index) => status === 503 && ![2, 3, 4].includes(index)
      );
      assert.lengthOf(gates, 11);
      for (const answer of gates) assert.strictEqual(answer.referrerPolicy, setup?.referrerPolicy);
      assert.notStrictEqual(setup?.referrerPolicy, answers[5]?.referrerPolicy);
      assert.strictEqual(release?.setup, null);
      assert.deepStrictEqual(JSON.parse(release?.body ?? ""), {
        ok: false,
        error: "Patchy is unavailable. Try again shortly."
      });
      assert.deepStrictEqual(JSON.parse(door?.body ?? ""), {
        error: "temporarily_unavailable",
        error_description: "Try again shortly."
      });
      // Told again, it answers as before setup.
      assert.strictEqual((yield* send("/setup")).status, 200);
    })
  );

  it.effect("makes nothing without the code or with a wrong one, and says to read the logs", () =>
    Effect.gen(function* () {
      const code = yield* printedCode;
      const wrong = `${code.slice(0, -1)}${code.endsWith("A") ? "B" : "A"}`;
      // A ticket made for another code is no ticket.
      const forged = `patchy_setup=4102444800.${"A".repeat(43)}`;
      // A real ticket opens the form until it ends, half an hour after it was issued, and then is
      // no ticket either.
      const issued = yield* ticket(code);
      const opened = (cookie: string) => send("/setup", { headers: { cookie } });
      assert.include((yield* opened(issued)).body, 'name="password"');
      yield* TestClock.adjust("30 minutes");
      for (const answer of [
        yield* send(`/setup?code=${wrong}`),
        yield* post("/setup", filled()),
        yield* post("/setup", filled(), forged),
        yield* post("/setup", filled(), issued)
      ]) {
        assert.strictEqual(answer.status, 403);
        assert.include(answer.body, "Setup needs its link");
        assert.notInclude(answer.body, 'name="password"');
      }
      for (const cookie of [forged, issued])
        assert.include((yield* opened(cookie)).body, "Setup needs its link");
      assert.deepStrictEqual(yield* counts, nothing);
    })
  );

  it.effect("exchanges the link's code for a ticket at once, so no page carries it", () =>
    Effect.gen(function* () {
      const code = yield* printedCode;
      const opened = yield* send(`/setup?code=${code}`);
      assert.deepStrictEqual([opened.status, opened.location], [303, "/setup"]);
      assert.strictEqual(opened.body, "");
      assert.strictEqual(opened.referrerPolicy, "strict-origin");
      // HttpOnly, sent only to /setup, never on another site's POST, for half an hour; Secure on
      // HTTPS. Lax, so a link opened from another site's page still reaches the form.
      const [cookie = "", ...attributes] = opened.setCookie.split("; ");
      assert.match(cookie, /^patchy_setup=\d+\.[A-Za-z0-9_-]{43}$/);
      assert.notInclude(cookie, code);
      assert.sameMembers(attributes, ["Max-Age=1800", "Path=/setup", "HttpOnly", "SameSite=Lax"]);
      // The ticket opens the form, which holds no code, under a referrer policy with no path.
      const form = yield* send("/setup", { headers: { cookie: opened.cookie } });
      assert.strictEqual(form.status, 200);
      assert.include(form.body, "Set up Patchy");
      assert.notInclude(form.body, code);
      assert.notInclude(form.body, 'name="code"');
      assert.strictEqual(form.referrerPolicy, "strict-origin");
    })
  );

  it.effect("refuses what account rules refuse, keeping what was typed, and makes nothing", () =>
    Effect.gen(function* () {
      const cookie = yield* ticket(yield* printedCode);
      const refusals = [
        [{ email: "ada@intranet" }, 422, "Enter a full email address, such as name@example.com."],
        [{ password: "short" }, 422, "Use a password of 8 to 128 characters."],
        [{ company: " " }, 422, "Enter a company name."],
        [{ name: "" }, 422, "Enter your name."],
        [{ company: "x".repeat(201) }, 422, "Use at most 200 characters."]
      ] as const;
      for (const [change, status, message] of refusals) {
        const refused = yield* post("/setup", filled(change), cookie);
        assert.strictEqual(refused.status, status, message);
        assert.include(refused.body, message);
        assert.include(refused.body, 'aria-invalid="true"');
        assert.notInclude(refused.body, password);
      }
      assert.include(
        (yield* post("/setup", filled({ password: "short" }), cookie)).body,
        "ada@example.com"
      );
      assert.deepStrictEqual(yield* counts, nothing);
    })
  );

  it.effect("leaves no account, company or person when it fails midway", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const code = yield* printedCode;
      const cookie = yield* ticket(code);
      // The admin's row is the transaction's last write, after the account and the company.
      yield* sql`CREATE FUNCTION refuse_user() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'the server stopped'; END $$`;
      yield* sql`CREATE TRIGGER refuse_user BEFORE INSERT ON users
        FOR EACH ROW EXECUTE FUNCTION refuse_user()`;
      const failed = yield* post("/setup", filled(), cookie);
      yield* sql`DROP TRIGGER refuse_user ON users`;
      yield* sql`DROP FUNCTION refuse_user()`;
      assert.strictEqual(failed.status, 503);
      assert.deepStrictEqual(yield* counts, nothing);
      // Nothing was made, so the link still works.
      assert.isTrue(yield* fs.exists(yield* codeFile));
      yield* ticket(code);
    })
  );

  it.effect("makes one company and its admin, signs them in and lands on Home", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const made = yield* post("/setup", filled(), yield* ticket(yield* printedCode));
      assert.deepStrictEqual([made.status, made.location], [303, "/"]);
      const [company] = yield* sql<{ readonly name: string; readonly handle: string }>`
        SELECT name, handle FROM companies`;
      assert.deepStrictEqual(company, { name: "Acme Tools", handle: "acme-tools" });
      assert.deepStrictEqual(yield* counts, {
        accounts: 1,
        credentials: 1,
        companies: 1,
        users: 1,
        terms: 0
      });
      const [admin] = yield* sql<{ readonly role: string }>`SELECT role FROM users`;
      assert.strictEqual(admin?.role, "admin");
      assert.isFalse(yield* fs.exists(yield* codeFile));
      // The ticket ends with setup, beside the admin's session.
      assert.isTrue(made.setCookies.some((each) => each.startsWith("patchy_setup=;")));
      const home = yield* load("/", made.cookie);
      assert.strictEqual(home.status, 200);
      assert.include(home.body, "Acme Tools");
      assert.notInclude(home.body, "updated our terms");
    })
  );

  it.effect("afterwards refuses setup, names the company and makes no other", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const code = yield* printedCode;
      const [{ name = "", email = "" } = {}] = yield* sql<{
        readonly name: string;
        readonly email: string;
      }>`SELECT c.name, u.email FROM companies c JOIN users u ON u.company_id = c.id`;
      for (const answer of [
        yield* send("/setup"),
        yield* send(`/setup?code=${code}`),
        yield* post("/setup", filled({ company: "Second Co", email: "cy@example.com" }))
      ]) {
        assert.include(answer.body, `${name} is set up`);
        assert.include(answer.body, 'href="/sign-in"');
      }
      const signInPage = yield* send("/sign-in");
      assert.strictEqual(signInPage.status, 200);
      assert.include(signInPage.body, `<h1 class="page-heading">Sign in to ${name}</h1>`);
      const signedIn = yield* post("/sign-in?return=%2F", { email, password });
      assert.strictEqual(signedIn.status, 303);
      const cookie = signedIn.cookie;
      // Someone signed in without a company: an account that signed in as a person, whose person
      // is then gone. Create-or-join offers them nothing, makes nothing and says who to ask.
      const { userId } = yield* sql.withTransaction(
        (yield* PasswordSignIn.PasswordSignIn).createAccount({
          email: "dee@example.com",
          name: "Dee",
          password: Redacted.make(password)
        })
      );
      yield* sql`INSERT INTO users (id, company_id, clerk_user_id, email, name, role)
        SELECT 'usr_dee', id, ${userId}, 'dee@example.com', 'Dee', 'member' FROM companies`;
      const companyless = (yield* post("/sign-in?return=%2F", {
        email: "dee@example.com",
        password
      })).cookie;
      yield* sql`DELETE FROM users WHERE id = 'usr_dee'`;
      for (const answer of [
        yield* load("/join", companyless),
        yield* post("/join", { action: "create", name: "Third Co", handle: "third" }, companyless)
      ]) {
        assert.strictEqual(answer.status, 403);
        assert.include(answer.body, "You need an invite link");
        assert.include(answer.body, `<p>Ask an admin of ${name} for one.</p>`);
        assert.notInclude(answer.body, "Create company");
      }
      // People names the company, and has no guests.
      const people = yield* load("/settings/people", cookie);
      assert.strictEqual(people.status, 200);
      assert.match(people.body, new RegExp(`<p class="ph-meta">${name}`));
      assert.notInclude(people.body, "Guests");
      assert.notInclude((yield* load("/settings/people?show=guests", cookie)).body, "Guests");
      assert.strictEqual((yield* counts).companies, 1);
    })
  );

  it.effect("shows no terms prompt on the portal, a patch, CLI confirmation or agent consent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [{ id = "", email = "" } = {}] = yield* sql<{
        readonly id: string;
        readonly email: string;
      }>`SELECT id, email FROM users`;
      yield* sql`UPDATE companies SET agent_access_on = true`;
      const cookie = (yield* post("/sign-in?return=%2F", { email, password })).cookie;
      const { token } = yield* (yield* MachineTokens.MachineTokens).mint({
        userId: id,
        name: "Ada's laptop"
      });
      const published = yield* send("/api/publish", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(publishBody({ html: html("Team notes") }))
      });
      assert.strictEqual(published.status, 201);
      const patch = new URL((JSON.parse(published.body) as { address: string }).address).pathname;
      const device = yield* send("/api/login/device", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ machineNameHint: "Ada's desktop" })
      });
      const { verificationUrl } = JSON.parse(device.body) as { verificationUrl: string };
      const consent = `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: CLAUDE_CODE.url,
        redirect_uri: "http://127.0.0.1:53682/callback",
        code_challenge: Buffer.from(sha256("a verifier"), "hex").toString("base64url"),
        code_challenge_method: "S256",
        state: "state",
        resource: `${PUBLIC}/mcp`,
        scope: "patches"
      })}`;
      const verification = new URL(verificationUrl);
      for (const path of ["/", patch, `${verification.pathname}${verification.search}`, consent]) {
        const page = yield* load(path, cookie);
        assert.strictEqual(page.status, 200, path);
        assert.notInclude(page.body, "updated our terms", path);
      }
      // Nothing records an acceptance: the prompt's answer isn't there.
      assert.strictEqual((yield* post("/auth/terms", { userId: id }, cookie)).status, 404);
      assert.strictEqual((yield* counts).terms, 0);
    })
  );

  it.effect("takes a page's principal where its browser sends no fetch metadata", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [{ id = "", email = "" } = {}] = yield* sql<{
        readonly id: string;
        readonly email: string;
      }>`SELECT id, email FROM users`;
      const cookie = (yield* post("/sign-in?return=%2F", { email, password })).cookie;
      const principal = JSON.stringify({ userId: id });
      // A browser at this plain-HTTP address says nothing of where the switcher's request came from.
      const listed = yield* send("/switcher.json", {
        headers: { cookie, "x-patchy-principal": principal }
      });
      assert.strictEqual(listed.status, 200);
      assert.include(listed.body, '"handle":"acme-tools"');
      const otherSite = yield* send("/switcher.json", {
        headers: { cookie, "x-patchy-principal": principal, "sec-fetch-site": "same-site" }
      });
      assert.strictEqual(otherSite.status, 403);
      // The runtime was built with the same rule: its stream reads on past where the request came
      // from, and refuses this one for the wire version it lacks.
      const stream = `/api/runtime/stream?patchId=${"a".repeat(12)}&versionId=ver_${"a".repeat(24)}&documentId=${"d".repeat(16)}`;
      const opened = yield* send(stream, {
        headers: { cookie, "x-patchy-principal": principal }
      });
      assert.deepStrictEqual(
        [opened.status, JSON.parse(opened.body).code],
        [400, "invalid_request"]
      );
      const fromElsewhere = yield* send(stream, {
        headers: { cookie, "x-patchy-principal": principal, "sec-fetch-site": "same-site" }
      });
      assert.deepStrictEqual(
        [fromElsewhere.status, JSON.parse(fromElsewhere.body).code],
        [403, "access_denied"]
      );
    })
  );

  it.effect(
    "writes its code in the start-up line and nowhere else, and a start deletes a stray",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const [printed = ""] = yield* printedLinks;
        const code = new URL(printed).searchParams.get("code") ?? "";
        // Wide events are written after their response; the last setup's has arrived by now.
        const written = yield* lines;
        assert.isAbove(
          written.filter((line) => line.includes('"route":"/setup"')).length,
          5,
          "setup's requests have their events"
        );
        assert.deepStrictEqual(
          written.filter((line) => line.includes(code)),
          [`Set up Patchy at ${printed}`]
        );
        // A code left by a crash between commit and delete goes at the next start, which prints none.
        const file = yield* codeFile;
        yield* fs.writeFileString(file, `${code}\n`);
        assert.deepStrictEqual(yield* restart, []);
        assert.isFalse(yield* fs.exists(file));
      })
  );
});

it.layer(
  instance({
    PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
    PATCHY_LIMITS_JSON: JSON.stringify({ "auth.signIn.failures.perAddress": 2 })
  })
)("first-run setup on an HTTPS origin, with a limit of two wrong codes", (it) => {
  it.effect("makes the ticket a Secure cookie", () =>
    Effect.gen(function* () {
      const opened = yield* send(`/setup?code=${yield* printedCode}`);
      assert.strictEqual(opened.status, 303);
      assert.include(opened.setCookie.split("; "), "Secure");
    })
  );

  it.effect("counts only wrong codes against the address; the right one always passes", () =>
    Effect.gen(function* () {
      const code = yield* printedCode;
      // The right code spends nothing: the address still has both its wrong guesses after it.
      for (let opened = 0; opened < 3; opened++) yield* ticket(code);
      for (const wrong of ["one", "two"])
        assert.strictEqual((yield* send(`/setup?code=${wrong}`)).status, 403);
      const limited = yield* send("/setup?code=three");
      assert.strictEqual(limited.status, 429);
      assert.include(limited.body, "Too many attempts. Try again in 15 minutes.");
      assert.isNotNull(limited.retryAfter);
      // Past the limit, the right code is still exchanged for a ticket.
      yield* ticket(code);
      assert.deepStrictEqual(yield* counts, nothing);
    })
  );

  it.effect("signs the first admin in with a Secure session cookie a browser sends back", () =>
    Effect.gen(function* () {
      const made = yield* send("/setup", {
        method: "POST",
        headers: {
          origin: "https://patchy.example",
          "content-type": "application/x-www-form-urlencoded",
          cookie: yield* ticket(yield* printedCode)
        },
        body: new URLSearchParams(filled()).toString()
      });
      assert.deepStrictEqual([made.status, made.location], [303, "/"]);
      // Over HTTPS the session cookie carries `__Secure-`, which a browser keeps only when Secure.
      const session =
        made.setCookies.find((each) => each.startsWith("__Secure-patchy.session_token=")) ??
        assert.fail("No session cookie");
      const [cookie = "", ...attributes] = session.split("; ");
      assert.includeMembers(attributes, ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"]);
      const home = yield* load("/", cookie);
      assert.strictEqual(home.status, 200);
      assert.include(home.body, "Acme Tools");
      // Over HTTPS browsers send fetch metadata, and nothing stands in for it.
      const [{ id = "" } = {}] = yield* (yield* SqlClient.SqlClient)<{
        readonly id: string;
      }>`SELECT id FROM users`;
      const principal = JSON.stringify({ userId: id });
      const unnamed = yield* send("/switcher.json", {
        headers: { cookie, "x-patchy-principal": principal }
      });
      assert.strictEqual(unnamed.status, 403);
      const stream = yield* send(
        `/api/runtime/stream?patchId=${"a".repeat(12)}&versionId=ver_${"a".repeat(24)}&documentId=${"d".repeat(16)}`,
        {
          headers: { cookie, "x-patchy-principal": principal }
        }
      );
      assert.deepStrictEqual([stream.status, JSON.parse(stream.body).code], [403, "access_denied"]);
      const listed = yield* send("/switcher.json", {
        headers: { cookie, "x-patchy-principal": principal, "sec-fetch-site": "same-origin" }
      });
      assert.strictEqual(listed.status, 200);
    })
  );
});

/**
 * Two setups at once with one ticket, the second sending `second` over the form, each inside its
 * transaction before either commits: one company is made, and the other is told it is set up.
 */
const overlapping = (second: Record<string, string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cookie = yield* ticket(yield* printedCode);
    // Until this lets go nobody inserts a person, the last thing a setup writes, so neither
    // setup can commit before the other's transaction has started.
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holder = yield* Effect.forkChild(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`LOCK TABLE users IN SHARE MODE`;
          yield* Deferred.succeed(held, undefined);
          yield* Deferred.await(release);
        })
      )
    );
    yield* Deferred.await(held);
    const setups = yield* Effect.forkChild(
      Effect.all([post("/setup", filled(), cookie), post("/setup", filled(second), cookie)], {
        concurrency: "unbounded"
      })
    );
    // Both are inside their transactions, each waiting on a lock: the first to insert its
    // person, the second for the companies table, or, without that lock, for the people too.
    yield* sql<{ readonly waiting: number }>`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE NOT granted AND relation IN ('users'::regclass, 'companies'::regclass)`.pipe(
      Effect.repeat({
        until: ([row]) => row?.waiting === 2,
        schedule: Schedule.spaced("20 millis")
      }),
      Effect.timeout("10 seconds"),
      TestClock.withLive
    );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    const answers = yield* Fiber.join(setups);
    assert.sameMembers(
      answers.map((answer) => answer.status),
      [303, 409]
    );
    const made = answers.find((answer) => answer.status === 303);
    const other = answers.find((answer) => answer.status === 409);
    const [company] = yield* sql<{ readonly name: string }>`SELECT name FROM companies`;
    assert.include(other?.body, `${company?.name ?? ""} is set up`);
    assert.strictEqual(made?.location, "/");
    assert.deepStrictEqual(yield* counts, {
      accounts: 1,
      credentials: 1,
      companies: 1,
      users: 1,
      terms: 0
    });
  });

for (const [who, second] of [
  ["two people", { company: "Other Co", email: "bo@example.com" }],
  ["one person in two tabs", {}]
] as const)
  it.layer(instance({}, { default_transaction_isolation: "repeatable read" }))(
    `first-run setup by ${who} at once, on a Postgres whose transactions default to repeatable read`,
    (it) => {
      it.effect("makes one company, and tells the other setup it is set up", () =>
        overlapping(second)
      );
    }
  );
