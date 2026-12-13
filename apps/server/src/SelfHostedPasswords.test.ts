/**
 * Passwords on a server built as the self-hosted entrypoint builds it, over a new database the
 * server migrates and sets up itself: changing your own and what it does to your sessions, reset
 * links made, seen, revoked and replaced on People, using one once and each way one stops working,
 * the one transaction, who can be reset, the limits, `reset-password`, sign-in's Forgot password?,
 * and that neither the database nor any line written holds a token or a password.
 */
import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Tracer from "effect/Tracer";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock, TestConsole } from "effect/testing";
import { inject } from "vitest";
import { AgentConnections, MachineTokens, Session } from "@patchy/auth";
import { clientDocumentFixtures, layerClientDocumentNetwork } from "@patchy/auth/testing";
import { InviteMail, ResetLinks, Users } from "@patchy/companies";
import { Deployment, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Testing from "@patchy/sql/testing";
import { sha256 } from "../../../test/crypto.js";
import { migrations } from "./migrations.js";
import * as ResetPage from "./ResetPage.js";
import * as ResetPassword from "./ResetPassword.js";
import * as Server from "./Server.js";
import * as SetupPage from "./SetupPage.js";

const PUBLIC = "http://patchy.example";
const password = "a password nobody logs";
const changed = "a changed password nobody logs";
const reset = "a reset password nobody logs";

/** Every password a form in this file carried, to look for wherever it must not be. */
const passwords = [password, changed, reset];

/** Every span the tracer of an instance that has one recorded. */
const spans: Array<Tracer.NativeSpan> = [];
/** A tracer that keeps every span, as one exporting them would see them. */
const recording = Tracer.make({
  span: (options) => {
    const span = new Tracer.NativeSpan(options);
    spans.push(span);
    return span;
  }
});

/**
 * A new self-hosted instance: the whole server on a new database, its data directory, and setup's
 * start-up line, writing to the test's console with the server's logs and wide events; with
 * `traced`, under the tracer that records `spans`.
 */
const instance = (settings: Record<string, string> = {}, traced = false) =>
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
        Layer.provideMerge(Layer.merge(ResetPage.layer, InviteMail.layerFailing)),
        Layer.provideMerge([MachineTokens.layer, AgentConnections.layer]),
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
  ).pipe(
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCryptography.layer)),
    Layer.provide(traced ? Layer.succeed(Tracer.Tracer, recording) : Layer.empty)
  );

/** The routes whose requests carry a token or a password, or answer with a token. */
const secretRoutes = new Set([
  "/reset",
  "/password",
  "/sign-in",
  "/invite",
  "/settings/people/users/:id/reset-links"
]);

/** Each request sent to those routes, as `METHOD route status`, whose event must arrive. */
const answered: Array<string> = [];

const send = (path: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    const response = yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: "manual", ...init })
    );
    const setCookies = response.headers.getSetCookie();
    const route = new URL(path, PUBLIC).pathname.replace(/\/usr_[a-z0-9]{24}\//, "/:id/");
    if (secretRoutes.has(route))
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
/** The lines `reset-password` printed, to the terminal that ran it, on purpose. */
const printedOnPurpose = new Set<string>();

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

/** Signed in as `email` with `secret`: the session's cookie, or undefined when refused. */
const signIn = (email: string, secret = password) =>
  Effect.map(post("/sign-in?return=%2F", { email, password: secret }), (answer) =>
    answer.status === 303 ? answer.cookie : undefined
  );

/** Whether `cookie` still holds a session: Home opens, rather than the sign-in door. */
const signedIn = (cookie: string) => Effect.map(load("/", cookie), (home) => home.status === 200);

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
  return (yield* signIn("ada@example.com")) ?? assert.fail("The admin can't sign in");
});

/** Someone the admin invited by link, who joined with `password`: their user id and session. */
const person = (email: string, name: string, role: "member" | "admin" = "member") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const made = yield* post(
      "/settings/people/invites",
      { email, role, show: "all", q: "" },
      yield* admin
    );
    const link = new URL(/data-copy="([^"]+)"/.exec(made.body)?.[1] ?? assert.fail("No link"));
    const opened = yield* send(`${link.pathname}${link.search}`);
    const invite = /\.(inv_[a-z0-9]{24})\./.exec(opened.cookie)?.[1] ?? "";
    const joined = yield* post("/invite", { invite, name, password }, opened.cookie);
    assert.strictEqual(joined.status, 303);
    const [{ id = "" } = {}] = yield* sql<{ readonly id: string }>`
      SELECT id FROM users WHERE email = ${email}`;
    return { id, cookie: joined.cookie };
  });

/** Make reset link pressed on `userId`'s menu, with the link its row showed, or none. */
const makeReset = (cookie: string, userId: string, shown = "") =>
  Effect.gen(function* () {
    const answer = yield* post(
      `/settings/people/users/${userId}/reset-links`,
      { shown, show: "all", q: "" },
      cookie
    );
    const link = /data-copy="([^"]+)"/.exec(answer.body)?.[1];
    if (link === undefined) return { answer, link: undefined, path: "" };
    const token = new URL(link).searchParams.get("token") ?? "";
    tokens.push(token);
    return { answer, link, token, path: `${new URL(link).pathname}${new URL(link).search}` };
  });

/** A reset link that was made. */
const madeReset = (cookie: string, userId: string, shown = "") =>
  Effect.gen(function* () {
    const made = yield* makeReset(cookie, userId, shown);
    assert.strictEqual(made.answer.status, 200, made.answer.body);
    return {
      ...made,
      link: made.link ?? assert.fail("No reset link was shown"),
      token: made.token ?? ""
    };
  });

/** `userId`'s stored reset link, as its row holds it. */
const resetRow = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly hash: string; readonly expires: number }>`
      SELECT token_hash AS hash, (extract(epoch FROM expires_at) * 1000)::float8 AS expires
      FROM reset_links WHERE user_id = ${userId}`;
    return row;
  });

/**
 * What `userId`'s Make reset link form, or with `revoke` their Revoke reset link form, carries on
 * People: the link its row was drawn with.
 */
const shownOn = (people: string, userId: string, revoke = false) => {
  const form = new RegExp(
    `action="/settings/people/users/${userId}/reset-links${revoke ? "/revoke" : ""}">([\\s\\S]*?)</form>`
  ).exec(people)?.[1];
  return /name="shown" value="([^"]*)"/.exec(form ?? "")?.[1];
};

/** Revoke reset link pressed on `userId`'s menu, with the link its row showed. */
const revokeReset = (cookie: string, userId: string, shown?: string) =>
  post(
    `/settings/people/users/${userId}/reset-links/revoke`,
    { ...(shown === undefined ? {} : { shown }), show: "all", q: "" },
    cookie
  );

/** The ticket opening a reset link exchanges its token for, as a `Cookie` header. */
const ticket = (path: string) =>
  Effect.gen(function* () {
    const opened = yield* send(path);
    assert.deepStrictEqual([opened.status, opened.location], [303, "/reset"]);
    return opened.cookie;
  });

/** What a reset form shown with the ticket in `cookie` carries to name it. */
const formOf = (cookie: string) => sha256(/patchy_reset=([^;]+)/.exec(cookie)?.[1] ?? "");

/** The reset form posted with `secret`, from the page the ticket in `cookie` opened. */
const setPassword = (cookie: string, secret: string) =>
  post("/reset", { ticket: formOf(cookie), password: secret }, cookie);

/** A link opened as a browser follows it: the page at the address its token's 303 leads to. */
const follow = (path: string) =>
  Effect.gen(function* () {
    const opened = yield* send(path);
    assert.strictEqual(opened.status, 303, path);
    const location = opened.location ?? assert.fail("No address to follow");
    assert.notInclude(location, "token");
    return yield* send(location, { headers: { cookie: opened.cookie } });
  });

/** The page for a reset link that doesn't work, however it stopped. */
const deadPage = (answer: { readonly status: number; readonly body: string }) => {
  assert.strictEqual(answer.status, 404);
  assert.include(answer.body, "This reset link doesn’t work");
  assert.include(
    answer.body,
    "It was used, replaced, revoked or has expired. Ask an admin of Acme Tools for a new one."
  );
  assert.notInclude(answer.body, 'name="password"');
};

/** The page sending someone back to their reset link, with why when the server knows. */
const reopenPage = (answer: { readonly status: number; readonly body: string }, why?: string) => {
  assert.strictEqual(answer.status, 403);
  assert.include(answer.body, "Open your reset link again");
  if (why !== undefined) assert.include(answer.body, why);
  assert.notInclude(answer.body, 'name="password"');
};

/** Both ways a person's agents can act for them, independent of their browser. */
const connected = Effect.fnUntraced(function* (userId: string) {
  const machines = yield* MachineTokens.MachineTokens;
  const agents = yield* AgentConnections.AgentConnections;
  yield* machines.mint({ userId, name: "Laptop" });
  yield* agents.create({
    userId,
    clientName: "Agent",
    clientId: "https://agent.example/client.json"
  });
  return Effect.all([machines.list(userId), agents.list(userId)]).pipe(
    Effect.map(([logins, clients]) => [logins.length, clients.length])
  );
});

/** How many sessions the account of the person with `email` holds. */
const sessionsOf = (email: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [{ sessions = -1 } = {}] = yield* sql<{ readonly sessions: number }>`
      SELECT count(*)::int AS sessions FROM auth_sessions s
      JOIN auth_users a ON a.id = s.user_id WHERE a.email = ${email}`;
    return sessions;
  });

/** The stored hash of the password of the person with `email`. */
const passwordHashOf = (email: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [{ hash = "" } = {}] = yield* sql<{ readonly hash: string }>`
      SELECT c.password AS hash FROM auth_accounts c JOIN auth_users a ON a.id = c.user_id
      WHERE a.email = ${email} AND c.provider_id = 'credential'`;
    return hash;
  });

/**
 * `during` run inside a transaction this holds open, once it has run: its value, and what commits
 * the transaction. A form sent meanwhile that needs a lock it took waits for it.
 */
const hold = <A, E, R>(during: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ran = yield* Deferred.make<A>();
    const release = yield* Deferred.make<void>();
    const holder = yield* Effect.forkChild(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* Deferred.succeed(ran, yield* during);
          yield* Deferred.await(release);
        })
      )
    );
    const value = yield* Effect.raceFirst(
      Deferred.await(ran),
      Effect.andThen(Fiber.join(holder), Effect.die(new Error("The held transaction ended")))
    );
    return {
      value,
      release: Effect.andThen(Deferred.succeed(release, undefined), Fiber.join(holder))
    };
  });

/**
 * Until a statement waits on a lock, or `fiber` ends without one having waited: a form that doesn't
 * take the lock a held transaction holds is answered without waiting.
 */
const waitsOrEnds = (fiber: Fiber.Fiber<unknown, unknown>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ readonly waiting: number }>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`.pipe(
      Effect.repeat({
        until: ([row]) => row?.waiting === 1 || fiber.pollUnsafe() !== undefined,
        schedule: Schedule.spaced("20 millis")
      }),
      Effect.timeout("10 seconds"),
      TestClock.withLive
    )
  );

/** `answer` sent beside a held transaction, answered once `release` commits it. */
const sentWhileHeld = <A, E, R, E2, R2>(
  answer: Effect.Effect<A, E, R>,
  release: Effect.Effect<unknown, E2, R2>
) =>
  Effect.gen(function* () {
    const sending = yield* Effect.forkChild(answer);
    yield* waitsOrEnds(sending);
    yield* release;
    return yield* Fiber.join(sending);
  });

/** Words that say an email was or will be sent. */
const mailWords = /\b(send|sent|resend|emailed|email didn|by email|check your (email|inbox))\b/i;

/** What a page says, without its markup. */
const text = (body: string) =>
  body
    .slice(body.indexOf("<body"))
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

/**
 * Each case hashes and checks several passwords, which better-auth's scrypt makes deliberately
 * slow, and a loaded machine slower: more than the default five seconds a case.
 */
const timeout = 30_000;

it.layer(instance())("passwords on a self-hosted instance", (it) => {
  it.effect(
    "changes your own password with your current one, keeping only this session",
    () =>
      Effect.gen(function* () {
        const { cookie, id } = yield* person("cy@example.com", "Cy Twombly");
        const access = yield* connected(id);
        const elsewhere = (yield* signIn("cy@example.com")) ?? assert.fail("No second session");
        // The account menu leads to the change page, a door of its own.
        const home = yield* load("/", cookie);
        assert.include(home.body, '<a class="menu-item" href="/password"><svg viewBox="0 0 24 24"');
        assert.include(home.body, "Change password</a>");
        const page = yield* load("/password", cookie);
        assert.strictEqual(page.status, 200);
        assert.include(page.body, '<h1 class="page-heading">Change your password</h1>');
        for (const name of ["current", "password", "confirm"])
          assert.include(page.body, `name="${name}"`);
        assert.include(page.body, 'autocomplete="current-password"');
        assert.include(page.body, "Signed in as <span");
        assert.include(page.body, "cy@example.com");
        const done = yield* post(
          "/password",
          { current: password, password: changed, confirm: changed },
          cookie
        );
        assert.deepStrictEqual([done.status, done.location], [303, "/"]);
        // This session stays, and Home says what changed; the other one ended in the same step.
        const after = yield* load("/", `${cookie}; ${done.cookie}`);
        assert.strictEqual(after.status, 200);
        assert.include(after.body, "Changed your password and signed you out of other browsers");
        assert.isFalse(yield* signedIn(elsewhere));
        assert.strictEqual(yield* sessionsOf("cy@example.com"), 1);
        assert.deepStrictEqual(yield* access, [1, 1]);
        // The new password signs in, and the old one doesn't.
        assert.isUndefined(yield* signIn("cy@example.com"));
        assert.isDefined(yield* signIn("cy@example.com", changed));
      }),
    timeout
  );

  it.effect(
    "refuses a mismatch, a short password and a wrong current one, changing nothing",
    () =>
      Effect.gen(function* () {
        const cookie = (yield* signIn("cy@example.com", changed)) ?? assert.fail("No session");
        const elsewhere = (yield* signIn("cy@example.com", changed)) ?? assert.fail("No session");
        for (const [form, message] of [
          [
            { current: changed, password: reset, confirm: `${reset}!` },
            "The new passwords don’t match."
          ],
          [
            { current: changed, password: "short", confirm: "short" },
            "Use a password of 8 to 128 characters."
          ],
          [
            { current: password, password: reset, confirm: reset },
            "That isn’t your current password."
          ]
        ] as const) {
          const refused = yield* post("/password", form, cookie);
          assert.strictEqual(refused.status, 422, message);
          assert.include(refused.body, message);
          assert.include(refused.body, 'aria-invalid="true"');
          for (const secret of passwords) assert.notInclude(refused.body, secret);
        }
        assert.isTrue(yield* signedIn(elsewhere));
        assert.isDefined(yield* signIn("cy@example.com", changed));
        assert.isUndefined(yield* signIn("cy@example.com", reset));
      }),
    timeout
  );

  it.effect(
    "keeps no session for a sign-in whose password a change or a reset replaced meanwhile",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const pat = yield* person("pat@example.com", "Pat");
        /**
         * A sign-in with `secret`, checked by better-auth and held before its session is made
         * until `during` is answered: inserting a session checks its account under a key-share
         * lock, which this holds off.
         */
        const signInAround = <A, E, R>(secret: string, during: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const { release } = yield* hold(
              sql`SELECT id FROM auth_users WHERE email = 'pat@example.com' FOR UPDATE`
            );
            const signingIn = yield* Effect.forkChild(signIn("pat@example.com", secret));
            yield* waitsOrEnds(signingIn);
            assert.isUndefined(signingIn.pollUnsafe(), "the sign-in waits to make its session");
            const answered = yield* during;
            yield* release;
            return { signedIn: yield* Fiber.join(signingIn), answered };
          });
        // A change commits, ending the other sessions, before the old password's session is made.
        const change = yield* signInAround(
          password,
          post("/password", { current: password, password: changed, confirm: changed }, pat.cookie)
        );
        assert.strictEqual(change.answered.status, 303);
        assert.isUndefined(change.signedIn);
        assert.strictEqual(yield* sessionsOf("pat@example.com"), 1);
        // So does a reset, which ends every session.
        const { path } = yield* madeReset(yield* admin, pat.id);
        const used = yield* signInAround(changed, setPassword(yield* ticket(path), reset));
        assert.strictEqual(used.answered.location, "/sign-in");
        assert.isUndefined(used.signedIn);
        assert.strictEqual(yield* sessionsOf("pat@example.com"), 0);
        assert.isDefined(yield* signIn("pat@example.com", reset));
      }),
    timeout
  );

  it.effect(
    "changes no password once its session was signed out or its person deactivated",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const session = yield* Session.Session;
        const change = (cookie: string) =>
          post("/password", { current: password, password: changed, confirm: changed }, cookie);
        // Signed out, as the session's own Sign out does, while the change waited.
        const quinn = yield* person("quinn@example.com", "Quinn");
        const [{ sid = "" } = {}] = yield* sql<{ readonly sid: string }>`
          SELECT s.id AS sid FROM auth_sessions s JOIN auth_users a ON a.id = s.user_id
          WHERE a.email = 'quinn@example.com'`;
        const signedOut = yield* hold(session.revoke(sid));
        const refused = yield* sentWhileHeld(change(quinn.cookie), signedOut.release);
        assert.strictEqual(refused.status, 401);
        assert.include(refused.body, "Sign in to Patchy");
        assert.isDefined(yield* signIn("quinn@example.com"));
        // Deactivated while the change waited.
        const rae = yield* person("rae@example.com", "Rae");
        const before = yield* passwordHashOf("rae@example.com");
        const [{ companyId = "" } = {}] = yield* sql<{ readonly companyId: string }>`
          SELECT company_id AS "companyId" FROM users WHERE id = ${rae.id}`;
        const users = yield* Users.make;
        const deactivated = yield* hold(users.deactivate({ companyId, userId: rae.id }));
        const door = yield* sentWhileHeld(change(rae.cookie), deactivated.release);
        assert.strictEqual(door.status, 403);
        assert.include(door.body, "Your account at Acme Tools is deactivated.");
        assert.strictEqual(yield* passwordHashOf("rae@example.com"), before);
      }),
    timeout
  );

  it.effect(
    "makes a reset link once from a person's menu, which their row shows until revoked",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const bo = yield* person("bo@example.com", "Bo Diddley");
        const people = yield* load("/settings/people", cookie);
        // The menu makes one for others, never for the admin themselves.
        assert.strictEqual(shownOn(people.body, bo.id), "");
        const [{ id: own = "" } = {}] = yield* (yield* SqlClient.SqlClient)<{
          readonly id: string;
        }>`SELECT id FROM users WHERE email = 'ada@example.com'`;
        assert.isUndefined(shownOn(people.body, own));
        assert.include(people.body, ">Make reset link…</button>");
        assert.notInclude(people.body, "Reset link out until");
        const { answer, link, token, path } = yield* madeReset(cookie, bo.id);
        // Shown once, selectable and with Copy, at the instance's address.
        assert.include(answer.body, '<h2 id="reset-link-title">Reset link for Bo Diddley</h2>');
        assert.include(answer.body, `<code aria-label="Reset link">${link}</code>`);
        assert.match(link, new RegExp(`^${PUBLIC}/reset\\?token=[A-Za-z0-9_-]{43}$`));
        assert.match(
          answer.body,
          /<dt>Works<\/dt><dd>Once, until <time datetime="[^"]+">[^<]+ UTC<\/time><\/dd>/
        );
        assert.notInclude(answer.body, "The earlier reset link no longer works.");
        // The link keeps the token's hash and nothing else of it, for 24 hours.
        const row = yield* resetRow(bo.id);
        assert.strictEqual(row?.hash, sha256(token));
        // The dialog stands at the list under it, where a reload in a browser running the page's
        // script goes: People, with no dialog and no link.
        assert.match(
          answer.body,
          /<section [^>]*data-dialog[^>]* data-address="\/settings\/people"/
        );
        // People says one is out and until when, and the menu revokes it.
        const listed = yield* load("/settings/people", cookie);
        assert.strictEqual(listed.status, 200);
        assert.notInclude(listed.body, " data-dialog");
        assert.notInclude(listed.body, "/reset?token=");
        assert.match(
          listed.body,
          /bo@example\.com · Reset link out until <time datetime="[^"]+">[^<]+ UTC<\/time>/
        );
        assert.include(listed.body, `action="/settings/people/users/${bo.id}/reset-links/revoke"`);
        assert.include(listed.body, ">Revoke reset link</button>");
        assert.strictEqual(shownOn(listed.body, bo.id), String(row?.expires));
        const shown = shownOn(listed.body, bo.id, true);
        assert.strictEqual(shown, String(row?.expires));
        const revoked = yield* revokeReset(cookie, bo.id, shown);
        assert.deepStrictEqual([revoked.status, revoked.location], [303, "/settings/people"]);
        const receipt = yield* load("/settings/people", `${cookie}; ${revoked.cookie}`);
        assert.include(receipt.body, "Revoked the reset link for Bo Diddley");
        assert.notInclude(receipt.body, "Reset link out until");
        assert.isUndefined(yield* resetRow(bo.id));
        deadPage(yield* follow(path));
        // Revoked again, there's nothing out.
        const again = yield* revokeReset(cookie, bo.id, shown);
        const none = yield* load("/settings/people", `${cookie}; ${again.cookie}`);
        assert.include(none.body, "Bo Diddley has no reset link out");
      }),
    timeout
  );

  it.effect(
    "making another ends the earlier one, says so, and a repeat of its form makes none",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const [{ id = "" } = {}] = yield* (yield* SqlClient.SqlClient)<{
          readonly id: string;
        }>`SELECT id FROM users WHERE email = 'bo@example.com'`;
        const first = yield* madeReset(cookie, id);
        const earlierTicket = yield* ticket(first.path);
        const shown = shownOn((yield* load("/settings/people", cookie)).body, id) ?? "";
        const second = yield* madeReset(cookie, id, shown);
        assert.include(second.answer.body, "The earlier reset link no longer works.");
        deadPage(yield* follow(first.path));
        deadPage(yield* setPassword(earlierTicket, reset));
        // The same form again, as a reload of the page showing the link sends it, makes no other.
        const repeated = yield* makeReset(cookie, id, shown);
        assert.deepStrictEqual(
          [repeated.answer.status, repeated.answer.location],
          [303, "/settings/people"]
        );
        const receipt = yield* load("/settings/people", `${cookie}; ${repeated.answer.cookie}`);
        assert.include(receipt.body, "A new reset link was already made for Bo Diddley");
        // So does a form that didn't know of any link.
        const unaware = yield* makeReset(cookie, id, "");
        assert.strictEqual(unaware.answer.status, 303);
        assert.strictEqual((yield* resetRow(id))?.hash, sha256(second.token));
        // A form without the link its row showed makes nothing.
        const forms: ReadonlyArray<Record<string, string>> = [{}, { shown: "soon" }];
        for (const form of forms) {
          const refused = yield* post(`/settings/people/users/${id}/reset-links`, form, cookie);
          assert.strictEqual(refused.status, 400);
          assert.include(refused.body, "Choose Make reset link from the list again.");
          assert.notInclude(refused.body, "/reset?token=");
        }
        assert.strictEqual((yield* resetRow(id))?.hash, sha256(second.token));
        yield* ticket(second.path);
      }),
    timeout
  );

  it.effect(
    "acts on the link its row showed: Make and Revoke each waiting on reset-password's link",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const resets = yield* ResetLinks.ResetLinks;
        const sky = yield* person("sky@example.com", "Sky");
        const tokenOf = (made: ResetLinks.Made) => {
          const token = new URL(Redacted.value(made.link)).searchParams.get("token") ?? "";
          tokens.push(token);
          return token;
        };
        // The command makes a link while Make, from a row that showed none, waits for the person.
        const printed = yield* hold(resets.createFor("sky@example.com"));
        const made = yield* sentWhileHeld(makeReset(cookie, sky.id), printed.release);
        assert.deepStrictEqual(
          [made.answer.status, made.answer.location],
          [303, "/settings/people"]
        );
        assert.strictEqual((yield* resetRow(sky.id))?.hash, sha256(tokenOf(printed.value)));
        // Revoke from a row drawn before the command made another waits for the person while the
        // command makes it, then leaves the newer one working.
        const shown = shownOn((yield* load("/settings/people", cookie)).body, sky.id, true);
        assert.strictEqual(shown, String((yield* resetRow(sky.id))?.expires));
        const replacing = yield* hold(resets.createFor("sky@example.com"));
        const stale = yield* sentWhileHeld(revokeReset(cookie, sky.id, shown), replacing.release);
        const newer = tokenOf(replacing.value);
        assert.deepStrictEqual([stale.status, stale.location], [303, "/settings/people"]);
        const receipt = yield* load("/settings/people", `${cookie}; ${stale.cookie}`);
        assert.include(receipt.body, "A new reset link was already made for Sky");
        assert.strictEqual((yield* resetRow(sky.id))?.hash, sha256(newer));
        // A form without the link its row showed revokes nothing.
        for (const form of [undefined, "soon"]) {
          const refused = yield* revokeReset(cookie, sky.id, form);
          assert.strictEqual(refused.status, 400);
          assert.include(refused.body, "Choose Revoke reset link from the list again.");
        }
        assert.strictEqual((yield* resetRow(sky.id))?.hash, sha256(newer));
      }),
    timeout
  );

  it.effect(
    "sets a new password with a link once, ending every session, then sends to sign-in",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const dee = yield* person("dee@example.com", "Dee Dee");
        const access = yield* connected(dee.id);
        const elsewhere = (yield* signIn("dee@example.com")) ?? assert.fail("No second session");
        const { path, token } = yield* madeReset(cookie, dee.id);
        // Opening it exchanges the token at once for a ticket, sent only to /reset.
        const opened = yield* send(path);
        assert.deepStrictEqual([opened.status, opened.location], [303, "/reset"]);
        assert.strictEqual(opened.body, "");
        assert.strictEqual(opened.referrerPolicy, "strict-origin");
        const [value = "", ...attributes] = (opened.setCookies[0] ?? "").split("; ");
        assert.match(value, /^patchy_reset=\d+\.usr_[a-z0-9]{24}\.[A-Za-z0-9_-]{43}$/);
        assert.notInclude(value, token);
        assert.sameMembers(attributes, ["Max-Age=900", "Path=/reset", "HttpOnly", "SameSite=Lax"]);
        // The form holds no token: the email, one new password and the ticket's digest.
        const form = yield* send("/reset", { headers: { cookie: opened.cookie } });
        assert.strictEqual(form.status, 200);
        assert.include(form.body, '<h1 class="page-heading">Set a new password</h1>');
        assert.include(form.body, "<dt>Email</dt><dd>dee@example.com</dd>");
        assert.include(
          form.body,
          `<input type="hidden" name="ticket" value="${formOf(opened.cookie)}">`
        );
        assert.strictEqual(form.body.match(/type="password"/g)?.length, 1);
        assert.notInclude(form.body, token);
        assert.strictEqual(form.referrerPolicy, "strict-origin");
        // A password sign-in refuses is refused here too, and changes nothing.
        const short = yield* setPassword(opened.cookie, "short");
        assert.strictEqual(short.status, 422);
        assert.include(short.body, "Use a password of 8 to 128 characters.");
        assert.isTrue(yield* signedIn(elsewhere));
        assert.deepStrictEqual(yield* access, [1, 1]);
        // Setting it ends every session the person has and signs nobody in.
        const set = yield* setPassword(opened.cookie, reset);
        assert.deepStrictEqual([set.status, set.location], [303, "/sign-in"]);
        // The ticket ends, and no session's cookie is set.
        assert.deepStrictEqual(
          set.setCookies.map((each) => each.split("=")[0]),
          ["patchy_reset"]
        );
        assert.isTrue((set.setCookies[0] ?? "").startsWith("patchy_reset=;"));
        assert.isFalse(yield* signedIn(dee.cookie));
        assert.isFalse(yield* signedIn(elsewhere));
        assert.strictEqual(yield* sessionsOf("dee@example.com"), 0);
        assert.isUndefined(yield* resetRow(dee.id));
        assert.deepStrictEqual(yield* access, [0, 0]);
        assert.isUndefined(yield* signIn("dee@example.com"));
        assert.isDefined(yield* signIn("dee@example.com", reset));
        // It worked once.
        deadPage(yield* follow(path));
        deadPage(yield* send("/reset", { headers: { cookie: opened.cookie } }));
        deadPage(yield* setPassword(opened.cookie, changed));
        assert.isDefined(yield* signIn("dee@example.com", reset));
      }),
    timeout
  );

  it.effect(
    "refuses a link once its 24 hours are up, and a ticket that outlived it",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const eve = yield* person("eve@example.com", "Eve");
        const { path } = yield* madeReset(cookie, eve.id);
        const early = yield* ticket(path);
        // A ticket that ran out on a link that still works says to open the link again.
        yield* TestClock.adjust("15 minutes");
        reopenPage(
          yield* send("/reset", { headers: { cookie: early } }),
          "This page was open too long."
        );
        reopenPage(yield* setPassword(early, reset), "This page was open too long.");
        const late = yield* ticket(path);
        yield* TestClock.adjust("1430 minutes");
        deadPage(yield* follow(path));
        deadPage(yield* setPassword(late, reset));
        assert.notInclude((yield* load("/settings/people", cookie)).body, "Reset link out until");
        assert.isDefined(yield* signIn("eve@example.com"));
        // No ticket at all, as once the browser drops it.
        reopenPage(yield* send("/reset"));
        reopenPage(yield* post("/reset", { password: reset }));
      }),
    timeout
  );

  it.effect(
    "ends a link when its person is deactivated, and reactivating them revives none",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const sql = yield* SqlClient.SqlClient;
        const fay = yield* person("fay@example.com", "Fay");
        const { path } = yield* madeReset(cookie, fay.id);
        const opened = yield* ticket(path);
        const [{ companyId = "" } = {}] = yield* sql<{ readonly companyId: string }>`
        SELECT company_id AS "companyId" FROM users WHERE id = ${fay.id}`;
        const users = yield* Users.make;
        yield* users.deactivate({ companyId, userId: fay.id });
        assert.isUndefined(yield* resetRow(fay.id));
        deadPage(yield* follow(path));
        deadPage(yield* setPassword(opened, reset));
        // Their row offers none while they're deactivated, and a form for one is refused.
        const people = yield* load("/settings/people?show=deactivated", cookie);
        assert.isUndefined(shownOn(people.body, fay.id));
        const refused = yield* makeReset(cookie, fay.id);
        assert.strictEqual(refused.answer.status, 409);
        assert.include(
          refused.answer.body,
          "fay@example.com is deactivated. Reactivate them first."
        );
        yield* users.reactivate({ companyId, userId: fay.id });
        deadPage(yield* follow(path));
        assert.strictEqual(shownOn((yield* load("/settings/people", cookie)).body, fay.id), "");
      }),
    timeout
  );

  it.effect(
    "makes one for another admin, none for the admin themselves, and none by a member",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const gus = yield* person("gus@example.com", "Gus", "admin");
        // Another admin is reset as anyone else is, and sees their own row with no Make.
        yield* madeReset(cookie, gus.id);
        const [{ id: ada = "" } = {}] = yield* (yield* SqlClient.SqlClient)<{
          readonly id: string;
        }>`SELECT id FROM users WHERE email = 'ada@example.com'`;
        const theirs = yield* load("/settings/people", gus.cookie);
        assert.strictEqual(shownOn(theirs.body, ada), "");
        assert.isUndefined(shownOn(theirs.body, gus.id));
        // Their own row still revokes the link out for them.
        assert.include(theirs.body, `action="/settings/people/users/${gus.id}/reset-links/revoke"`);
        const own = yield* makeReset(cookie, ada);
        assert.strictEqual(own.answer.status, 409);
        assert.include(own.answer.body, "Change your own password from your account menu.");
        assert.isUndefined(yield* resetRow(ada));
        // A member reads People with no menus, and can't make one.
        const member = (yield* signIn("eve@example.com")) ?? assert.fail("No member session");
        assert.notInclude((yield* load("/settings/people", member)).body, "Make reset link");
        const refused = yield* makeReset(member, ada);
        assert.strictEqual(refused.answer.status, 403);
        assert.isUndefined(yield* resetRow(ada));
      }),
    timeout
  );

  it.effect(
    "sets only the password of the person a form showed, after another link opened",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const hal = yield* person("hal@example.com", "Hal");
        const ivy = yield* person("ivy@example.com", "Ivy");
        const first = yield* madeReset(cookie, hal.id);
        const second = yield* madeReset(cookie, ivy.id);
        const firstTicket = yield* ticket(first.path);
        const secondTicket = yield* ticket(second.path);
        const refused = yield* post(
          "/reset",
          { ticket: formOf(firstTicket), password: reset },
          secondTicket
        );
        reopenPage(refused, "Another reset link was opened in this browser.");
        // A form that names nobody just says to open the link again.
        const unnamed = yield* post("/reset", { password: reset }, secondTicket);
        reopenPage(unnamed);
        assert.notInclude(unnamed.body, "Another reset link was opened in this browser.");
        assert.isDefined(yield* signIn("hal@example.com"));
        assert.isDefined(yield* signIn("ivy@example.com"));
        assert.isDefined(yield* resetRow(hal.id));
      }),
    timeout
  );

  it.effect(
    "refuses a form shown for a link the same person's next link replaced in this browser",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const max = yield* person("max@example.com", "Max");
        const first = yield* madeReset(cookie, max.id);
        const firstTicket = yield* ticket(first.path);
        const shown = shownOn((yield* load("/settings/people", cookie)).body, max.id) ?? "";
        const second = yield* madeReset(cookie, max.id, shown);
        const secondTicket = yield* ticket(second.path);
        // The first link's form, sent with the ticket the second link put in its place.
        const refused = yield* post(
          "/reset",
          { ticket: formOf(firstTicket), password: reset },
          secondTicket
        );
        reopenPage(refused, "Another reset link was opened in this browser.");
        assert.isDefined(yield* signIn("max@example.com"));
        assert.strictEqual((yield* resetRow(max.id))?.hash, sha256(second.token));
        assert.strictEqual((yield* setPassword(secondTicket, reset)).location, "/sign-in");
      }),
    timeout
  );

  it.effect(
    "leaves the password, the sessions and the link as they were when setting fails",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const kit = yield* person("kit@example.com", "Kit");
        const { path } = yield* madeReset(yield* admin, kit.id);
        const opened = yield* ticket(path);
        // Deleting the link is the transaction's last write, after the password and the sessions.
        yield* sql`CREATE FUNCTION refuse_reset() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'the server stopped'; END $$`;
        yield* sql`CREATE TRIGGER refuse_reset BEFORE DELETE ON reset_links
        FOR EACH ROW EXECUTE FUNCTION refuse_reset()`;
        const failed = yield* setPassword(opened, reset);
        yield* sql`DROP TRIGGER refuse_reset ON reset_links`;
        yield* sql`DROP FUNCTION refuse_reset()`;
        assert.strictEqual(failed.status, 503);
        assert.isTrue(yield* signedIn(kit.cookie));
        assert.isDefined(yield* signIn("kit@example.com"));
        assert.isUndefined(yield* signIn("kit@example.com", reset));
        // Nothing was set, so the link and its ticket still work.
        assert.strictEqual((yield* send("/reset", { headers: { cookie: opened } })).status, 200);
        assert.deepStrictEqual(
          [(yield* setPassword(opened, reset)).location, yield* sessionsOf("kit@example.com")],
          ["/sign-in", 0]
        );
      }),
    timeout
  );

  it.effect(
    "sends a link off its token's address, ending the earlier ticket, when the database fails",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const lou = yield* person("lou@example.com", "Lou");
        const { path } = yield* madeReset(yield* admin, lou.id);
        const earlier = { headers: { cookie: yield* ticket(path) } };
        const opened = yield* Effect.acquireUseRelease(
          sql`ALTER TABLE reset_links RENAME TO reset_links_away`,
          () => send(path, earlier),
          () => sql`ALTER TABLE reset_links_away RENAME TO reset_links`.pipe(Effect.orDie)
        );
        // To a page of its own, with the ticket ended, so it never lands on an earlier form.
        assert.deepStrictEqual([opened.status, opened.location], [303, "/reset?unavailable"]);
        assert.deepStrictEqual(
          opened.setCookies.map((each) => each.split(";")[0]),
          ["patchy_reset="]
        );
        const page = yield* send("/reset?unavailable", earlier);
        assert.strictEqual(page.status, 503);
        assert.include(page.body, "Patchy is unavailable");
      }),
    timeout
  );

  it.effect(
    "reset-password prints a link for an account, an admin's included",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* admin;
        // What the command printed, without the server's own lines written meanwhile.
        const printed = (since: number) =>
          Effect.map(TestConsole.logLines, (all) =>
            all
              .slice(since)
              .flatMap((line) => (typeof line === "string" && !line.startsWith("{") ? [line] : []))
          );
        const pathOf = (link: string) => `${new URL(link).pathname}${new URL(link).search}`;
        const before = (yield* TestConsole.logLines).length;
        yield* ResetPassword.run("ADA@example.com");
        const [said = "", link = "", ...rest] = yield* printed(before);
        printedOnPurpose.add(link);
        assert.match(
          said,
          /^Reset link for ada@example\.com, working once until \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC:$/
        );
        assert.match(link, new RegExp(`^${PUBLIC}/reset\\?token=[A-Za-z0-9_-]{43}$`));
        assert.deepStrictEqual(rest, []);
        const token = new URL(link).searchParams.get("token") ?? "";
        tokens.push(token);
        // It is the kind of link People makes.
        const [{ id = "" } = {}] = yield* sql<{ readonly id: string }>`
        SELECT id FROM users WHERE email = 'ada@example.com'`;
        assert.strictEqual((yield* resetRow(id))?.hash, sha256(token));
        const opened = yield* ticket(pathOf(link));
        // Made again, it ends that one and says so.
        const middle = (yield* TestConsole.logLines).length;
        yield* ResetPassword.run("ada@example.com");
        const [, newest = "", note] = yield* printed(middle);
        printedOnPurpose.add(newest);
        assert.strictEqual(note, "The earlier reset link no longer works.");
        tokens.push(new URL(newest).searchParams.get("token") ?? "");
        deadPage(yield* setPassword(opened, password));
        assert.strictEqual(
          (yield* setPassword(yield* ticket(pathOf(newest)), password)).location,
          "/sign-in"
        );
        assert.isDefined(yield* signIn("ada@example.com"));
        // It makes none for an email no one has, for a deactivated person, or for an account
        // with no password here, saying why.
        const [fay] = yield* sql<{ readonly companyId: string; readonly userId: string }>`
        SELECT company_id AS "companyId", id AS "userId" FROM users WHERE email = 'fay@example.com'`;
        yield* (yield* Users.make).deactivate(fay ?? assert.fail("No Fay"));
        const ned = yield* person("ned@example.com", "Ned");
        yield* sql`DELETE FROM auth_accounts WHERE user_id = (
          SELECT clerk_user_id FROM users WHERE id = ${ned.id})`;
        for (const [email, why] of [
          ["nobody@example.com", "No one here has the email nobody@example.com."],
          ["fay@example.com", "fay@example.com is deactivated. Reactivate them first."],
          ["ned@example.com", "ned@example.com has no password here."]
        ] as const) {
          const exit = yield* Effect.exit(ResetPassword.run(email));
          assert.strictEqual(Exit.isFailure(exit) ? ResetPassword.stopped(exit.cause) : "", why);
        }
        assert.isUndefined(yield* resetRow(fay?.userId ?? ""));
        assert.isUndefined(yield* resetRow(ned.id));
      }),
    timeout
  );

  it.effect(
    "says to ask an admin from sign-in's Forgot password?, and no page says mail was sent",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const signInPage = yield* send("/sign-in");
        assert.include(
          signInPage.body,
          '<a class="btn btn-quiet btn-block" href="/forgot-password">Forgot password?</a>'
        );
        const forgot = yield* send("/forgot-password");
        assert.strictEqual(forgot.status, 200);
        assert.include(
          forgot.body,
          '<h1 class="page-heading">Ask an admin of Acme Tools for a reset link</h1>'
        );
        assert.include(forgot.body, 'href="/sign-in">Back to sign in</a>');
        const [{ id = "" } = {}] = yield* (yield* SqlClient.SqlClient)<{
          readonly id: string;
        }>`SELECT id FROM users WHERE email = 'hal@example.com'`;
        const made = yield* madeReset(
          cookie,
          id,
          shownOn((yield* load("/settings/people", cookie)).body, id) ?? ""
        );
        const pages = [
          signInPage,
          forgot,
          yield* load("/password", cookie),
          yield* load("/settings/people", cookie),
          made.answer,
          yield* send("/reset", { headers: { cookie: yield* ticket(made.path) } }),
          yield* follow(`/reset?token=${"A".repeat(43)}`)
        ];
        for (const page of pages) assert.notMatch(text(page.body), mailWords);
      }),
    timeout
  );

  it.effect(
    "holds no token or password in the database, and writes none in any line",
    () =>
      Effect.gen(function* () {
        assert.isAtLeast(tokens.length, 10);
        assert.isAbove(answered.length, 40);
        const written = yield* linesWithEvents;
        // The scan finds what is there: the newest link's hash, in its row.
        assert.deepInclude(yield* holding(sha256(tokens.at(-1) ?? "")), "public.reset_links");
        for (const secret of [...tokens, ...passwords]) {
          assert.deepStrictEqual(yield* holding(secret), [], secret);
          assert.deepStrictEqual(
            written.filter((line) => line.includes(secret) && !printedOnPurpose.has(line)),
            [],
            secret
          );
        }
      }),
    timeout
  );
});

it.layer(
  instance(
    {
      PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
      PATCHY_LIMITS_JSON: JSON.stringify({
        "auth.signIn.failures.perAccount": 2,
        "auth.signIn.failures.perAddress": 2
      })
    },
    true
  )
)("passwords on an HTTPS origin, with limits of two wrong passwords and tokens", (it) => {
  it.effect(
    "counts wrong current passwords apart from sign-in's, and a right one gives its count back",
    () =>
      Effect.gen(function* () {
        const { cookie } = yield* person("jo@example.com", "Jo");
        const change = (from: string, to: string) =>
          post("/password", { current: from, password: to, confirm: to }, cookie);
        const signInStatus = (secret: string) =>
          Effect.map(
            post("/sign-in", { email: "jo@example.com", password: secret }),
            (answer) => answer.status
          );
        // Right ones spend nothing.
        for (const [from, to] of [
          [password, changed],
          [changed, password],
          [password, changed]
        ] as const)
          assert.strictEqual((yield* change(from, to)).status, 303);
        for (let wrong = 0; wrong < 2; wrong++)
          assert.strictEqual((yield* change(reset, reset)).status, 422);
        // Past the limit even the right one is refused, while sign-in still takes it.
        const limited = yield* change(changed, reset);
        assert.strictEqual(limited.status, 429);
        assert.include(limited.body, "Too many attempts. Try again in 15 minutes.");
        assert.strictEqual(limited.retryAfter, "900");
        assert.strictEqual(yield* signInStatus(changed), 303);
        yield* TestClock.adjust("15 minutes");
        assert.strictEqual((yield* change(changed, reset)).status, 303);
        // Wrong sign-ins for the email, from anyone, never stop its owner changing it.
        for (let wrong = 0; wrong < 2; wrong++)
          assert.strictEqual(yield* signInStatus(password), 401);
        assert.strictEqual(yield* signInStatus(reset), 429);
        assert.strictEqual((yield* change(reset, changed)).status, 303);
        yield* TestClock.adjust("15 minutes");
      }),
    timeout
  );

  it.effect(
    "counts only tokens that open nothing; a working link always passes",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const kim = yield* person("kim@example.com", "Kim");
        const { path, link } = yield* madeReset(cookie, kim.id);
        assert.isTrue(link.startsWith("https://patchy.example/reset?token="));
        for (let opened = 0; opened < 3; opened++) {
          const answer = yield* send(path);
          assert.strictEqual(answer.status, 303);
          assert.include((answer.setCookies[0] ?? "").split("; "), "Secure");
        }
        // The browser sends the ticket the working link gave it with each wrong token.
        const earlier = { headers: { cookie: yield* ticket(path) } };
        const ended = (answer: { readonly setCookies: ReadonlyArray<string> }) =>
          assert.deepStrictEqual(
            answer.setCookies.map((each) => each.split(";")[0]),
            ["patchy_reset="]
          );
        for (const wrong of ["one", "two"]) {
          const refused = yield* send(`/reset?token=${wrong}`, earlier);
          assert.deepStrictEqual([refused.status, refused.location], [303, "/reset?refused"]);
          // A refused link ends that ticket, so it lands on no earlier link's form.
          ended(refused);
          deadPage(yield* send("/reset?refused", earlier));
        }
        // Past the limit, a wrong token goes to a page saying to try again after the window.
        const limited = yield* send(`/reset?token=${"B".repeat(43)}`, earlier);
        assert.deepStrictEqual([limited.status, limited.location], [303, "/reset?limited"]);
        ended(limited);
        const page = yield* send("/reset?limited", earlier);
        assert.strictEqual(page.status, 429);
        assert.include(page.body, "Too many attempts. Try again in 15 minutes.");
        assert.strictEqual(page.retryAfter, "900");
        // While the limit lasts, the working link is still exchanged for a ticket.
        const worked = yield* send(path);
        assert.deepStrictEqual([worked.status, worked.location], [303, "/reset"]);
        assert.match(worked.cookie, /^patchy_reset=\d+\./);
      }),
    timeout
  );
  it.effect(
    "records a link's token and setup's code redacted in the URL of a request's span",
    () =>
      Effect.gen(function* () {
        const cookie = yield* admin;
        const { path, token } = yield* madeReset(
          cookie,
          (yield* person("lin@example.com", "Lin")).id
        );
        const code = "a setup code nobody logs";
        yield* send(path);
        yield* send(`/setup?code=${encodeURIComponent(code)}`);
        const urls = spans.flatMap((span) =>
          span.kind === "server" ? [String(span.attributes.get("url.full"))] : []
        );
        assert.isTrue(
          urls.some((url) => url.endsWith("/reset?token=REDACTED")),
          urls.join()
        );
        assert.isTrue(
          urls.some((url) => url.endsWith("/setup?code=REDACTED")),
          urls.join()
        );
        // No span holds either, in its name, its attributes or its events.
        const spanned = spans.map((span) =>
          JSON.stringify({
            name: span.name,
            attributes: [...span.attributes].map(([key, value]) => [key, String(value)]),
            events: span.events.map(([name, , attributes]) => [name, attributes])
          })
        );
        for (const secret of [token, code, encodeURIComponent(code)])
          assert.deepStrictEqual(
            spanned.filter((each) => each.includes(secret)),
            [],
            secret
          );
      }),
    timeout
  );
});
