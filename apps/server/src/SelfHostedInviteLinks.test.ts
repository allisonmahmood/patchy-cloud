/**
 * Invite links on a server built as the self-hosted entrypoint builds it, over a new database the
 * server migrates and sets up itself: making a link and accepting it, each way a link stops
 * working, New link ending the earlier one, repeated forms, the one transaction, the limit on
 * wrong tokens, People's wording, and that neither the database nor any line written holds a
 * token.
 */
import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock, TestConsole } from "effect/testing";
import { inject } from "vitest";
import { MachineTokens } from "@patchy/auth";
import { clientDocumentFixtures, layerClientDocumentNetwork } from "@patchy/auth/testing";
import { InviteMail } from "@patchy/companies";
import { Deployment, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Testing from "@patchy/sql/testing";
import { sha256 } from "../../../test/crypto.js";
import * as InvitePage from "./InvitePage.js";
import { migrations } from "./migrations.js";
import * as Server from "./Server.js";
import * as SetupPage from "./SetupPage.js";

const PUBLIC = "http://patchy.example";
const password = "a password nobody logs";

/**
 * A new self-hosted instance: the whole server on a new database, its data directory, and setup's
 * start-up line, writing to the test's console with the server's logs and wide events.
 */
const instance = (settings: Record<string, string> = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const storageDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-server-" });
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-data-" });
      const server = Server.layer.pipe(
        Layer.provide([
          layerClientDocumentNetwork([clientDocumentFixtures.claudeCode]),
          ImapNetwork.layer,
          ModelsSource.refusing
        ]),
        Layer.provideMerge(Layer.merge(InvitePage.layer, InviteMail.layerFailing)),
        Layer.provideMerge(MachineTokens.layer),
        Layer.provideMerge(Deployment.layerSelfHosted({ reachesPatchysTeam: false })),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Testing.emptyLayer(migrations))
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

/** The routes whose requests carry a token or answer with one. */
const tokenRoutes = new Set([
  "/invite",
  "/settings/people/invites",
  "/settings/people/invites/:id/link"
]);

/** Each request sent to a token's routes, as `METHOD route status`, whose event must arrive. */
const answered: Array<string> = [];

const send = (path: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    const response = yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: "manual", ...init })
    );
    const setCookies = response.headers.getSetCookie();
    const route = new URL(path, PUBLIC).pathname.replace(/\/inv_[a-z0-9]{24}\//, "/:id/");
    if (tokenRoutes.has(route))
      answered.push(`${init.method ?? "GET"} ${route} ${response.status}`);
    return {
      status: response.status,
      location: response.headers.get("location"),
      retryAfter: response.headers.get("retry-after"),
      referrerPolicy: response.headers.get("referrer-policy"),
      setCookies,
      /** Every cookie set, as one `Cookie` header. */
      cookie: setCookies.map((each) => each.split(";")[0] ?? "").join("; "),
      body: yield* Effect.promise(() => response.text())
    };
  });
/** A form posted from the instance's own pages. */
const post = (path: string, form: Record<string, string>, cookie?: string) =>
  Effect.flatMap(Config.String("PATCHY_PUBLIC_BASE_URL"), (origin) =>
    send(path, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/x-www-form-urlencoded",
        ...(cookie === undefined ? {} : { cookie })
      },
      body: new URLSearchParams(form).toString()
    })
  );
const load = (path: string, cookie: string) =>
  send(path, { headers: { cookie, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });

/** Every token a link in this file carried, to look for wherever it must not be. */
const tokens: Array<string> = [];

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

/**
 * Every line written, once each request `answered` holds has its wide event among them: events are
 * written after their response, so this waits up to three seconds, and fails naming any missing.
 */
const linesWithEvents = Effect.gen(function* () {
  const missing = (written: ReadonlyArray<string>) => {
    const events = written.flatMap((line) => {
      try {
        const event: unknown = JSON.parse(line);
        return typeof event === "object" &&
          event !== null &&
          "type" in event &&
          event.type === "request" &&
          "method" in event &&
          "route" in event &&
          "status" in event
          ? [`${String(event.method)} ${String(event.route)} ${String(event.status)}`]
          : [];
      } catch {
        return [];
      }
    });
    const left = [...answered];
    for (const event of events) {
      const at = left.indexOf(event);
      if (at !== -1) left.splice(at, 1);
    }
    return left;
  };
  let written = yield* lines;
  for (let tries = 0; tries < 150 && missing(written).length > 0; tries += 1) {
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
    written = yield* lines;
  }
  assert.deepStrictEqual(missing(written), [], "every request's wide event arrived");
  return written;
});

/** The tables, any schema, whose rows hold `text` anywhere. */
const holding = (text: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly schema: string; readonly name: string }>`
      SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
      WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`;
    const found: Array<string> = [];
    for (const { schema, name } of tables) {
      const [row] = yield* sql<{ readonly rows: number }>`
        SELECT count(*)::int AS rows FROM ${sql(schema)}.${sql(name)} t
        WHERE strpos(t::text, ${text}) > 0`;
      if ((row?.rows ?? 0) > 0) found.push(`${schema}.${name}`);
    }
    return found;
  });

/** The admin signed in, after first-run setup makes Acme Tools and them the first time. */
const admin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [{ companies = 0 } = {}] = yield* sql<{ readonly companies: number }>`
    SELECT count(*)::int AS companies FROM companies`;
  if (companies === 0) {
    const [printed = ""] = (yield* lines).flatMap(
      (line) => /^Set up Patchy at (\S+)$/.exec(line)?.[1] ?? []
    );
    const opened = yield* send(`/setup?code=${new URL(printed).searchParams.get("code") ?? ""}`);
    const setUp = yield* post(
      "/setup",
      { company: "Acme Tools", name: "Ada Lovelace", email: "ada@example.com", password },
      opened.cookie
    );
    assert.strictEqual(setUp.status, 303);
  }
  const signedIn = yield* post("/sign-in?return=%2F", { email: "ada@example.com", password });
  assert.strictEqual(signedIn.status, 303);
  return signedIn.cookie;
});

/** A link made from Create invite link over People narrowed by `filter`, by whoever holds `cookie`. */
const makeLink = (
  cookie: string,
  email: string,
  role: "member" | "admin" = "member",
  filter = { show: "all", q: "" }
) =>
  Effect.gen(function* () {
    const made = yield* post("/settings/people/invites", { email, role, ...filter }, cookie);
    assert.strictEqual(made.status, 200, made.body);
    const link = /data-copy="([^"]+)"/.exec(made.body)?.[1] ?? assert.fail("No link was shown");
    const token = new URL(link).searchParams.get("token") ?? "";
    tokens.push(token);
    return { made, link, token, path: `${new URL(link).pathname}${new URL(link).search}` };
  });

/**
 * The address a reload asks for after a form's answer, in a browser running the page's script:
 * a redirect's, or the one the answer's dialog stands at, which a dialog answering a form must
 * name. Undefined for a page without a dialog, whose history entry keeps the form, so a reload
 * posts it again.
 */
const reloadAddress = (answer: {
  readonly status: number;
  readonly location: string | null;
  readonly body: string;
}) => {
  if (answer.status === 303) return answer.location ?? assert.fail("A redirect to nowhere");
  if (!answer.body.includes(" data-dialog")) return undefined;
  const address = /<section [^>]*data-dialog[^>]* data-address="([^"]+)"/.exec(answer.body)?.[1];
  return address?.replaceAll("&amp;", "&") ?? assert.fail("The answer's dialog names no address");
};

/**
 * A link opened as a browser follows it: the token's own answer is never a page but a 303 to an
 * address without it, and this is the page there.
 */
const follow = (path: string) =>
  Effect.gen(function* () {
    const opened = yield* send(path);
    assert.strictEqual(opened.status, 303, path);
    const location = opened.location ?? assert.fail("No address to follow");
    assert.notInclude(location, "token");
    return yield* send(location, { headers: { cookie: opened.cookie } });
  });

/** The ticket opening a link exchanges its token for, as a `Cookie` header. */
const ticket = (path: string) =>
  Effect.gen(function* () {
    const opened = yield* send(path);
    assert.deepStrictEqual([opened.status, opened.location], [303, "/invite"]);
    return opened.cookie;
  });

/** The invite a ticket is for, which the join form it opens carries. */
const inviteOf = (cookie: string) => /\.(inv_[a-z0-9]{24})\./.exec(cookie)?.[1] ?? "";

/** The join form posted with `fields`, from the page the ticket in `cookie` opened. */
const join = (cookie: string, fields: Record<string, string>) =>
  post("/invite", { ...fields, invite: inviteOf(cookie) }, cookie);

/** The invite to `email`, as its row holds it. */
const inviteRow = (email: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      readonly id: string;
      readonly hash: string | null;
      readonly consumed: boolean;
      readonly revoked: boolean;
      readonly expires: number;
    }>`SELECT id, link_token_hash AS hash, consumed_at IS NOT NULL AS consumed,
        revoked_at IS NOT NULL AS revoked,
        (extract(epoch FROM expires_at) * 1000)::float8 AS expires
      FROM invites WHERE email = ${email} ORDER BY created_at DESC LIMIT 1`;
    return row ?? assert.fail(`No invite to ${email}`);
  });

/** The page for a link that doesn't work, however it stopped. */
const deadPage = (answer: { readonly status: number; readonly body: string }) => {
  assert.strictEqual(answer.status, 404);
  assert.include(answer.body, "This invite link doesn’t work");
  assert.include(
    answer.body,
    "It was used, replaced, revoked or has expired. Ask an admin of Acme Tools for a new one."
  );
  assert.notInclude(answer.body, 'name="password"');
};

/** The page sending someone back to their link, with why when the server knows. */
const reopenPage = (answer: { readonly status: number; readonly body: string }, why?: string) => {
  assert.strictEqual(answer.status, 403);
  assert.include(answer.body, "Open your invite link again");
  if (why !== undefined) assert.include(answer.body, why);
  assert.notInclude(answer.body, "This invite link doesn’t work");
  assert.notInclude(answer.body, 'name="password"');
};

/** Words that say an email was or will be sent. */
const mailWords = /\b(send|sent|resend|emailed|email didn|by email|didn’t send)\b/i;

/** What an app page's main column and dialog say, without their markup. */
const pageText = (body: string) =>
  body
    .slice(body.indexOf('<main class="app-page">'))
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

it.layer(instance())("invite links on a self-hosted instance", (it) => {
  it.effect("makes a link once, from which the invited person joins with their role", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cookie = yield* admin;
      const people = yield* load("/settings/people", cookie);
      assert.include(people.body, "Create invite link…");
      const dialog = yield* load("/settings/people?invite=1", cookie);
      assert.include(dialog.body, '<h2 id="invite-title">Create invite link</h2>');
      assert.include(dialog.body, 'type="email"');
      const { made, link, token, path } = yield* makeLink(cookie, "Bo@Example.com", "admin");
      // Shown once, selectable and with Copy, at the instance's address.
      assert.include(made.body, "Invite link for bo@example.com");
      assert.include(made.body, `<code aria-label="Invite link">${link}</code>`);
      assert.match(link, new RegExp(`^${PUBLIC}/invite\\?token=[A-Za-z0-9_-]{43}$`));
      assert.include(made.body, "<dt>Joins as</dt><dd>Admin</dd>");
      // The invite keeps the token's hash and nothing else of it.
      const row = yield* inviteRow("bo@example.com");
      assert.strictEqual(row.hash, sha256(token));
      // Opening it exchanges the token at once for a ticket, sent only to /invite.
      const opened = yield* send(path);
      assert.deepStrictEqual([opened.status, opened.location], [303, "/invite"]);
      assert.strictEqual(opened.body, "");
      assert.strictEqual(opened.referrerPolicy, "strict-origin");
      const [value = "", ...attributes] = (opened.setCookies[0] ?? "").split("; ");
      assert.match(value, /^patchy_invite=\d+\.inv_[a-z0-9]{24}\.[A-Za-z0-9_-]{43}$/);
      assert.notInclude(value, token);
      assert.sameMembers(attributes, ["Max-Age=1800", "Path=/invite", "HttpOnly", "SameSite=Lax"]);
      // The form, which holds no token, names the company, who invited them, the email and role.
      const form = yield* send("/invite", { headers: { cookie: opened.cookie } });
      assert.strictEqual(form.status, 200);
      assert.include(form.body, '<p class="kicker">Ada Lovelace invited you</p>');
      assert.include(form.body, '<h1 class="page-heading">Join Acme Tools</h1>');
      assert.include(form.body, "<dt>Email</dt><dd>bo@example.com</dd><dt>Role</dt><dd>Admin</dd>");
      assert.include(form.body, `<input type="hidden" name="invite" value="${row.id}">`);
      assert.notInclude(form.body, 'name="email"');
      assert.notInclude(form.body, token);
      assert.strictEqual(form.referrerPolicy, "strict-origin");
      // Joining makes the account and the admin, signs them in and lands on Home.
      const joined = yield* join(opened.cookie, { name: "Bo Diddley", password });
      assert.deepStrictEqual([joined.status, joined.location], [303, "/"]);
      assert.isTrue(joined.setCookies.some((each) => each.startsWith("patchy_invite=;")));
      const [user] = yield* sql<{ readonly name: string; readonly role: string }>`
        SELECT name, role FROM users WHERE email = 'bo@example.com'`;
      assert.deepStrictEqual(user, { name: "Bo Diddley", role: "admin" });
      assert.isTrue((yield* inviteRow("bo@example.com")).consumed);
      const home = yield* load("/", joined.cookie);
      assert.strictEqual(home.status, 200);
      assert.include(home.body, "Acme Tools");
      // Their own password signs them in again.
      const again = yield* post("/sign-in?return=%2F", { email: "bo@example.com", password });
      assert.strictEqual(again.status, 303);
    })
  );

  it.effect("makes no link for an address no account can have", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cookie = yield* admin;
      for (const email of [
        "sam@intranet",
        "jane!smith@example.com",
        "a@example.com, b@example.com"
      ]) {
        const refused = yield* post("/settings/people/invites", { email, role: "member" }, cookie);
        assert.strictEqual(refused.status, 422, email);
        assert.include(refused.body, "Enter a full email address, such as name@example.com.");
        assert.include(refused.body, 'aria-invalid="true"');
        assert.notInclude(refused.body, "/invite?token=");
      }
      const [{ invites = -1 } = {}] = yield* sql<{ readonly invites: number }>`
        SELECT count(*)::int AS invites FROM invites WHERE email LIKE '%intranet%'
          OR email LIKE '%!%' OR email LIKE '%,%'`;
      assert.strictEqual(invites, 0);
    })
  );

  it.effect("accepts only the invite a form showed, after another opened in the same browser", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cookie = yield* admin;
      const first = yield* makeLink(cookie, "mo@example.com");
      const second = yield* makeLink(cookie, "ned@example.com", "admin");
      // The first tab shows its form; the second tab's link then replaces the browser's ticket.
      const firstTab = yield* send("/invite", { headers: { cookie: yield* ticket(first.path) } });
      const shown = /name="invite" value="([^"]+)"/.exec(firstTab.body)?.[1] ?? "";
      assert.strictEqual(shown, (yield* inviteRow("mo@example.com")).id);
      const secondTicket = yield* ticket(second.path);
      const form = { invite: shown, name: "Mo Farah", password };
      reopenPage(
        yield* post("/invite", form, secondTicket),
        "Another invite link was opened in this browser."
      );
      const [{ accounts = -1 } = {}] = yield* sql<{ readonly accounts: number }>`
        SELECT count(*)::int AS accounts FROM auth_users
        WHERE email IN ('mo@example.com', 'ned@example.com')`;
      assert.strictEqual(accounts, 0);
      assert.isFalse((yield* inviteRow("ned@example.com")).consumed);
      // Opened again, the first link lets its form through, as the member it invited.
      const joined = yield* post("/invite", form, yield* ticket(first.path));
      assert.deepStrictEqual([joined.status, joined.location], [303, "/"]);
      const [user] = yield* sql<{ readonly role: string }>`
        SELECT role FROM users WHERE email = 'mo@example.com'`;
      assert.strictEqual(user?.role, "member");
    })
  );

  it.effect("refuses what account rules refuse on the invite page, keeping the name", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cookie = yield* admin;
      const { path } = yield* makeLink(cookie, "cy@example.com");
      const invited = yield* ticket(path);
      for (const [form, message] of [
        [{ name: "Cy Twombly", password: "short" }, "Use a password of 8 to 128 characters."],
        [{ name: " ", password }, "Enter your name."],
        [{ name: "x".repeat(201), password }, "Use at most 200 characters."]
      ] as const) {
        const refused = yield* join(invited, form);
        assert.strictEqual(refused.status, 422, message);
        assert.include(refused.body, message);
        assert.include(refused.body, 'aria-invalid="true"');
        assert.notInclude(refused.body, password);
      }
      assert.include(
        (yield* join(invited, { name: "Cy Twombly", password: "short" })).body,
        'value="Cy Twombly"'
      );
      const [{ accounts = -1 } = {}] = yield* sql<{ readonly accounts: number }>`
        SELECT count(*)::int AS accounts FROM auth_users WHERE email = 'cy@example.com'`;
      assert.strictEqual(accounts, 0);
      assert.isFalse((yield* inviteRow("cy@example.com")).consumed);
    })
  );

  it.effect("opens the join page while accepting holds the invite's lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { path } = yield* makeLink(yield* admin, "kit@example.com");
      const invited = yield* ticket(path);
      const { id } = yield* inviteRow("kit@example.com");
      const page = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT id FROM invites WHERE id = ${id} FOR UPDATE`;
          return yield* send("/invite", { headers: { cookie: invited } }).pipe(
            Effect.timeout("2 seconds"),
            TestClock.withLive
          );
        })
      );
      assert.strictEqual(page.status, 200);
    })
  );

  it.effect("leaves no account or person, and the link working, when joining fails midway", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cookie = yield* admin;
      const { path } = yield* makeLink(cookie, "dee@example.com");
      const invited = yield* ticket(path);
      // The person's row is the transaction's last write, after the account.
      yield* sql`CREATE FUNCTION refuse_user() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'the server stopped'; END $$`;
      yield* sql`CREATE TRIGGER refuse_user BEFORE INSERT ON users
        FOR EACH ROW EXECUTE FUNCTION refuse_user()`;
      const failed = yield* join(invited, { name: "Dee Dee", password });
      yield* sql`DROP TRIGGER refuse_user ON users`;
      yield* sql`DROP FUNCTION refuse_user()`;
      assert.strictEqual(failed.status, 503);
      const [counts] = yield* sql<{ readonly accounts: number; readonly users: number }>`
        SELECT (SELECT count(*)::int FROM auth_users WHERE email = 'dee@example.com') AS accounts,
          (SELECT count(*)::int FROM users WHERE email = 'dee@example.com') AS users`;
      assert.deepStrictEqual(counts, { accounts: 0, users: 0 });
      assert.isFalse((yield* inviteRow("dee@example.com")).consumed);
      // Nothing was made, so the link and its ticket still work.
      assert.strictEqual((yield* send("/invite", { headers: { cookie: invited } })).status, 200);
      yield* ticket(path);
    })
  );

  it.effect("refuses a used link, and its ticket, with the dead link's page", () =>
    Effect.gen(function* () {
      const used = yield* makeLink(yield* admin, "eve@example.com");
      const usedTicket = yield* ticket(used.path);
      assert.strictEqual((yield* join(usedTicket, { name: "Eve", password })).status, 303);
      deadPage(yield* follow(used.path));
      deadPage(yield* send("/invite", { headers: { cookie: usedTicket } }));
      deadPage(yield* join(usedTicket, { name: "Eve", password }));
    })
  );

  it.effect("refuses a link revoked after its ticket was issued, checked as it is used", () =>
    Effect.gen(function* () {
      const cookie = yield* admin;
      const revoked = yield* makeLink(cookie, "fay@example.com");
      const revokedTicket = yield* ticket(revoked.path);
      const { id } = yield* inviteRow("fay@example.com");
      const revoke = yield* post(`/settings/people/invites/${id}/revoke`, {}, cookie);
      assert.strictEqual(revoke.status, 303);
      deadPage(yield* follow(revoked.path));
      deadPage(yield* join(revokedTicket, { name: "Fay", password }));
      // So does a token that never was one.
      deadPage(yield* follow(`/invite?token=${"A".repeat(43)}`));
    })
  );

  it.effect("says to open the link again once its ticket is gone, or ended while it waited", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { path } = yield* makeLink(yield* admin, "lee@example.com");
      // No ticket at all, as once the browser drops it.
      reopenPage(yield* send("/invite"));
      reopenPage(yield* post("/invite", { name: "Lee", password }));
      // A form that waited for the invite's lock until its ticket ended.
      const invited = yield* ticket(path);
      const { id } = yield* inviteRow("lee@example.com");
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT id FROM invites WHERE id = ${id} FOR UPDATE`;
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(release);
          })
        )
      );
      yield* Deferred.await(held);
      const joining = yield* Effect.forkChild(join(invited, { name: "Lee", password }));
      yield* sql<{ readonly waiting: number }>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`.pipe(
        Effect.repeat({
          until: ([row]) => row?.waiting === 1,
          schedule: Schedule.spaced("20 millis")
        }),
        Effect.timeout("10 seconds"),
        TestClock.withLive
      );
      yield* TestClock.adjust("30 minutes");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      reopenPage(yield* Fiber.join(joining), "This page was open too long.");
      const [{ accounts = -1 } = {}] = yield* sql<{ readonly accounts: number }>`
        SELECT count(*)::int AS accounts FROM auth_users WHERE email = 'lee@example.com'`;
      assert.strictEqual(accounts, 0);
      assert.isFalse((yield* inviteRow("lee@example.com")).consumed);
    })
  );

  it.effect("sends a link off its token's address when the database fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { path } = yield* makeLink(yield* admin, "max@example.com");
      const opened = yield* Effect.acquireUseRelease(
        sql`ALTER TABLE invites RENAME TO invites_away`,
        () => send(path),
        () => sql`ALTER TABLE invites_away RENAME TO invites`.pipe(Effect.orDie)
      );
      // To a page of its own, with any earlier ticket ended, so it never lands on another's form.
      assert.deepStrictEqual([opened.status, opened.location], [303, "/invite?unavailable"]);
      assert.isTrue(opened.setCookies.every((each) => each.startsWith("patchy_invite=;")));
      assert.strictEqual((yield* send("/invite?unavailable")).status, 503);
    })
  );

  it.effect("refuses an expired invite's link, which People shows as expired", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cookie = yield* admin;
      const expired = yield* makeLink(cookie, "gus@example.com");
      const expiredTicket = yield* ticket(expired.path);
      yield* TestClock.adjust("30 minutes");
      // A ticket that ran out on a link that still works says to open the link again.
      reopenPage(
        yield* send("/invite", { headers: { cookie: expiredTicket } }),
        "This page was open too long."
      );
      const live = yield* ticket(expired.path);
      // Its invite runs out now, which the link and the ticket it just gave find as they're used.
      const now = yield* Clock.currentTimeMillis;
      yield* sql`UPDATE invites SET expires_at = to_timestamp(${now / 1_000})
        WHERE email = 'gus@example.com'`;
      deadPage(yield* follow(expired.path));
      deadPage(yield* join(live, { name: "Gus", password }));
      const people = yield* load("/settings/people?show=invited", cookie);
      assert.match(
        people.body,
        /gus@example\.com <span class="badge badge-warning">Expired<\/span>/
      );
    })
  );

  it.effect("New link ends the earlier link, and works again on an expired invite", () =>
    Effect.gen(function* () {
      const cookie = yield* admin;
      // gus@example.com's invite expired in the test before.
      const before = yield* inviteRow("gus@example.com");
      const confirm = yield* load(`/settings/people/invites/${before.id}/link`, cookie);
      assert.strictEqual(confirm.status, 200);
      assert.include(confirm.body, "New link for gus@example.com?");
      assert.include(confirm.body, "The earlier link stops working.");
      assert.include(confirm.body, `name="expires" value="${before.expires}"`);
      const renewed = yield* post(
        `/settings/people/invites/${before.id}/link`,
        { expires: String(before.expires), show: "all", q: "" },
        cookie
      );
      assert.strictEqual(renewed.status, 200);
      const link = /data-copy="([^"]+)"/.exec(renewed.body)?.[1] ?? assert.fail("No new link");
      const token = new URL(link).searchParams.get("token") ?? "";
      tokens.push(token);
      const after = yield* inviteRow("gus@example.com");
      assert.strictEqual(after.hash, sha256(token));
      assert.isAbove(after.expires, before.expires);
      // A ticket from the new link stops working once another New link replaces it.
      const path = `${new URL(link).pathname}${new URL(link).search}`;
      const replacedTicket = yield* ticket(path);
      const again = yield* post(
        `/settings/people/invites/${after.id}/link`,
        { expires: String(after.expires) },
        cookie
      );
      assert.strictEqual(again.status, 200);
      const newest = /data-copy="([^"]+)"/.exec(again.body)?.[1] ?? assert.fail("No new link");
      tokens.push(new URL(newest).searchParams.get("token") ?? "");
      for (const answer of [
        yield* follow(path),
        yield* send("/invite", { headers: { cookie: replacedTicket } }),
        yield* join(replacedTicket, { name: "Gus", password })
      ])
        assert.strictEqual(answer.status, 404);
      // The newest one works.
      yield* ticket(`${new URL(newest).pathname}${new URL(newest).search}`);
    })
  );

  it.effect("a repeated form leaves the link it showed working", () =>
    Effect.gen(function* () {
      const cookie = yield* admin;
      // Create invite link sent twice, as a reload without script sends it.
      const first = yield* makeLink(cookie, "hal@example.com");
      const repeated = yield* post(
        "/settings/people/invites",
        { email: "hal@example.com", role: "member" },
        cookie
      );
      assert.strictEqual(repeated.status, 422);
      assert.include(
        repeated.body,
        "hal@example.com already has an invite. Make a new link from the list instead."
      );
      assert.notInclude(repeated.body, "/invite?token=");
      yield* ticket(first.path);
      // New link sent twice with the expiry its confirmation showed.
      const row = yield* inviteRow("hal@example.com");
      const form = { expires: String(row.expires), show: "invited", q: "" };
      const renewed = yield* post(`/settings/people/invites/${row.id}/link`, form, cookie);
      const link = /data-copy="([^"]+)"/.exec(renewed.body)?.[1] ?? assert.fail("No new link");
      tokens.push(new URL(link).searchParams.get("token") ?? "");
      const twice = yield* post(`/settings/people/invites/${row.id}/link`, form, cookie);
      assert.deepStrictEqual(
        [twice.status, twice.location],
        [303, "/settings/people?show=invited"]
      );
      const receipt = yield* load("/settings/people?show=invited", `${cookie}; ${twice.cookie}`);
      assert.include(receipt.body, "A new link was already made for hal@example.com");
      yield* ticket(`${new URL(link).pathname}${new URL(link).search}`);
    })
  );

  it.effect("makes no new link from a form without the expiry it showed", () =>
    Effect.gen(function* () {
      const cookie = yield* admin;
      const { path } = yield* makeLink(cookie, "nia@example.com");
      const before = yield* inviteRow("nia@example.com");
      for (const expires of [undefined, "", "soon", `${before.expires}0x`]) {
        const refused = yield* post(
          `/settings/people/invites/${before.id}/link`,
          { ...(expires === undefined ? {} : { expires }), show: "invited", q: "" },
          cookie
        );
        assert.strictEqual(refused.status, 400, expires);
        assert.include(refused.body, "Choose New link from the list again.");
        assert.notInclude(refused.body, "/invite?token=");
      }
      assert.deepStrictEqual(yield* inviteRow("nia@example.com"), before);
      yield* ticket(path);
    })
  );

  it.effect("a reload after each People form loads a page, and never shows a link again", () =>
    Effect.gen(function* () {
      const cookie = yield* admin;
      /** The page a reload after `answer` loads, which shows no link. */
      const reload = (answer: Parameters<typeof reloadAddress>[0]) =>
        Effect.gen(function* () {
          const address = reloadAddress(answer) ?? assert.fail("A reload posts the form again");
          const page = yield* load(address, cookie);
          assert.strictEqual(page.status, 200, address);
          assert.notInclude(page.body, "/invite?token=");
          return { address, body: page.body };
        });
      // A made link: People with its invite, the link still working.
      const { made, path } = yield* makeLink(cookie, "ray@example.com");
      const listed = yield* reload(made);
      assert.strictEqual(listed.address, "/settings/people");
      assert.include(pageText(listed.body), "ray@example.com Invited");
      assert.notInclude(listed.body, " data-dialog");
      yield* ticket(path);
      // Over a narrowed list, that list.
      const narrowed = yield* makeLink(cookie, "rex@example.com", "member", {
        show: "invited",
        q: "rex"
      });
      assert.strictEqual(
        (yield* reload(narrowed.made)).address,
        "/settings/people?show=invited&q=rex"
      );
      // Each refusal: the form afresh, at its own address.
      for (const [email, role] of [
        ["ray@example.com", "member"],
        ["not-an-address", "member"],
        ["ada@example.com", "member"],
        ["sue@example.com", "x"]
      ] as const) {
        const refused = yield* post(
          "/settings/people/invites",
          { email, role, show: "all", q: "" },
          cookie
        );
        assert.strictEqual(refused.status, 422, email);
        const form = yield* reload(refused);
        assert.strictEqual(form.address, "/settings/people?invite=1", email);
        assert.include(form.body, '<h2 id="invite-title">Create invite link</h2>');
        // Nothing typed or refused comes back.
        assert.notMatch(form.body, /<[a-z]+ [^>]*aria-invalid="true"/);
        assert.notMatch(form.body, /name="email"[^>]* value=/);
      }
      // New link: its confirmation is a page of its own; the new link stands at People.
      const row = yield* inviteRow("ray@example.com");
      const confirm = yield* load(`/settings/people/invites/${row.id}/link`, cookie);
      assert.include(confirm.body, "New link for ray@example.com?");
      const form = { expires: String(row.expires), show: "all", q: "" };
      const renewed = yield* post(`/settings/people/invites/${row.id}/link`, form, cookie);
      assert.strictEqual(renewed.status, 200);
      const link = /data-copy="([^"]+)"/.exec(renewed.body)?.[1] ?? assert.fail("No new link");
      const token = new URL(link).searchParams.get("token") ?? "";
      tokens.push(token);
      const afterNew = yield* reload(renewed);
      assert.strictEqual(afterNew.address, "/settings/people");
      assert.notInclude(afterNew.body, " data-dialog");
      assert.strictEqual((yield* inviteRow("ray@example.com")).hash, sha256(token));
      // Its repeat goes to People; a form without its expiry keeps the form.
      const repeated = yield* post(`/settings/people/invites/${row.id}/link`, form, cookie);
      assert.strictEqual((yield* reload(repeated)).address, "/settings/people");
      const stale = yield* post(
        `/settings/people/invites/${row.id}/link`,
        { show: "all", q: "" },
        cookie
      );
      assert.strictEqual(stale.status, 400);
      assert.isUndefined(reloadAddress(stale));
      // Revoke goes to People, the invite gone from it.
      const revoked = yield* post(`/settings/people/invites/${row.id}/revoke`, {}, cookie);
      const afterRevoke = yield* reload(revoked);
      assert.strictEqual(afterRevoke.address, "/settings/people");
      assert.notInclude(afterRevoke.body, "ray@example.com");
    })
  );

  it.effect("says nothing on People of an email sent, to admins or members", () =>
    Effect.gen(function* () {
      const cookie = yield* admin;
      const { id } = yield* inviteRow("hal@example.com");
      const member = (yield* post("/sign-in?return=%2F", { email: "eve@example.com", password }))
        .cookie;
      const pages = [
        yield* load("/settings/people", cookie),
        yield* load("/settings/people?show=invited", cookie),
        yield* load("/settings/people?invite=1", cookie),
        yield* load(`/settings/people/invites/${id}/link`, cookie),
        yield* post("/settings/people/invites", { email: "sam@intranet", role: "member" }, cookie),
        yield* post("/settings/people/invites", { email: "hal@example.com", role: "x" }, cookie),
        (yield* makeLink(cookie, "ivy@example.com")).made,
        yield* load("/settings/people", member)
      ];
      for (const page of pages) {
        const text = pageText(page.body);
        assert.include(text, "People");
        assert.notMatch(text, mailWords);
        assert.notInclude(text, "Invite people");
      }
      // Nothing resends an invite here.
      assert.strictEqual(
        (yield* post(`/settings/people/invites/${id}/resend`, {}, cookie)).status,
        404
      );
    })
  );

  it.effect("holds no token in the database, and writes none in any line", () =>
    Effect.gen(function* () {
      assert.isAtLeast(tokens.length, 8);
      assert.isAbove(answered.length, 50);
      const written = yield* linesWithEvents;
      // The scan finds what is there: the newest link's hash, in its invite.
      assert.deepInclude(yield* holding(sha256(tokens.at(-1) ?? "")), "public.invites");
      for (const token of tokens) {
        assert.deepStrictEqual(yield* holding(token), [], token);
        assert.deepStrictEqual(
          written.filter((line) => line.includes(token)),
          [],
          token
        );
      }
    })
  );
});

it.layer(
  instance({
    PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
    PATCHY_LIMITS_JSON: JSON.stringify({ "auth.signIn.failures.perAddress": 2 })
  })
)("invite links on an HTTPS origin, with a limit of two wrong tokens", (it) => {
  it.effect("counts only tokens that open nothing; a working link always passes", () =>
    Effect.gen(function* () {
      const cookie = yield* admin;
      const { path, link } = yield* makeLink(cookie, "jo@example.com");
      assert.isTrue(link.startsWith("https://patchy.example/invite?token="));
      // A working link spends nothing, and its ticket is Secure on HTTPS.
      for (let opened = 0; opened < 3; opened++) {
        const answer = yield* send(path);
        assert.strictEqual(answer.status, 303);
        assert.include((answer.setCookies[0] ?? "").split("; "), "Secure");
      }
      for (const wrong of ["one", "two"]) {
        const refused = yield* send(`/invite?token=${wrong}`);
        assert.deepStrictEqual([refused.status, refused.location], [303, "/invite?refused"]);
        // A refused link ends any ticket the browser held, so it lands on no earlier invite's form.
        assert.isTrue(refused.setCookies.some((each) => each.startsWith("patchy_invite=;")));
        deadPage(yield* send("/invite?refused"));
      }
      // Past the limit, a wrong token goes to a page saying to try again after the window.
      const limited = yield* send(`/invite?token=${"B".repeat(43)}`);
      assert.deepStrictEqual([limited.status, limited.location], [303, "/invite?limited"]);
      const page = yield* send("/invite?limited");
      assert.strictEqual(page.status, 429);
      assert.include(page.body, "Too many attempts. Try again in 15 minutes.");
      assert.strictEqual(page.retryAfter, "900");
      // While the limit lasts, the working link is still exchanged for a ticket.
      const worked = yield* send(path);
      assert.deepStrictEqual([worked.status, worked.location], [303, "/invite"]);
      assert.isTrue(worked.setCookies.some((each) => each.startsWith("patchy_invite=")));
    })
  );
});
