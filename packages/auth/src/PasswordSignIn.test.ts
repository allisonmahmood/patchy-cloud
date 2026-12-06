import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { Analytics } from "@patchy/analytics";
import { Companies, InviteMail, Teams, Users } from "@patchy/companies";
import { Deployment, NodeCryptography } from "@patchy/core";
import { Limits } from "@patchy/limits";
import { ddl } from "@patchy/sql";
import * as Testing from "@patchy/sql/testing";
import * as AgentConnections from "./AgentConnections.js";
import * as AuthPages from "./AuthPages.js";
import * as DeviceLogins from "./DeviceLogins.js";
import * as MachineTokens from "./MachineTokens.js";
import * as PasswordSignIn from "./PasswordSignIn.js";
import * as RequireSession from "./RequireSession.js";
import * as Session from "./Session.js";

const PUBLIC = "http://patchy.example";
const password = "correct horse battery staple";

/** Who a request's cookie signs in, as a page sees them. */
const probe = HttpRouter.use((router) =>
  router.add(
    "GET",
    "/probe",
    RequireSession.withViewer(
      Effect.map(RequireSession.Viewer, (viewer) => HttpServerResponse.text(viewer.user.email))
    )
  )
);
/** The session's own pages, as the server adds them. */
const pages = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const add = yield* Session.Pages;
    yield* add(router);
  })
);

const layer = HttpRouter.serve(Layer.mergeAll(AuthPages.layer, probe, pages), {
  disableLogger: true,
  disableListenLog: true
}).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(
    Layer.mergeAll(
      PasswordSignIn.layer,
      Companies.layer,
      Users.layer,
      Teams.layer,
      InviteMail.layerRecording
    )
  ),
  Layer.provideMerge(DeviceLogins.layer),
  Layer.provideMerge(MachineTokens.layer),
  Layer.provideMerge(AgentConnections.layer),
  Layer.provide(Analytics.layerNoop),
  Layer.provide(Limits.layer),
  Layer.provideMerge(Testing.layer()),
  Layer.provideMerge(Deployment.layerSelfHosted({ reachesPatchysTeam: false })),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        PATCHY_PUBLIC_BASE_URL: PUBLIC,
        PATCHY_SESSION_SECRET: "s".repeat(43)
      })
    )
  ),
  Layer.provideMerge(NodeCryptography.layer)
);

/**
 * Companies as the seeded template made its own, many to an instance as on Patchy Cloud, for a
 * test's people to have companies of their own; the instance under test still holds one.
 */
const seeding = Companies.make.pipe(Effect.provide(Deployment.layerDevelopment));

/** An account that signs in with `password`, the admin of a company of its own named Acme. */
const admin = Effect.fn(function* (email: string, handle: string) {
  const sql = yield* SqlClient.SqlClient;
  const passwords = yield* PasswordSignIn.PasswordSignIn;
  const { userId } = yield* sql.withTransaction(
    passwords.createAccount({ email, name: "Ada", password: Redacted.make(password) })
  );
  const { company, user } = yield* (yield* seeding).create({
    clerkUserId: userId,
    email,
    userName: "Ada",
    name: "Acme",
    handle
  });
  return { companyId: company.id, userId: user.id, accountId: userId };
});

/** An account that signs in with `password`, a member of `companyId` as `userId`; its id. */
const member = Effect.fn(function* (companyId: string, email: string, userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const passwords = yield* PasswordSignIn.PasswordSignIn;
  const { userId: accountId } = yield* sql.withTransaction(
    passwords.createAccount({ email, name: "Mo", password: Redacted.make(password) })
  );
  yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
    VALUES (${userId}, ${accountId}, ${companyId}, ${email}, 'Mo', 'member')`;
  return accountId;
});

/** How many sessions an account has. */
const sessionsOf = (accountId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ readonly count: number }>`SELECT count(*)::int AS count FROM auth_sessions
        WHERE user_id = ${accountId}`,
      ([row]) => row?.count
    )
  );

const send = (path: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    return yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: "manual", ...init })
    );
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
/** The cookies a response sets, as the browser sends them back; cleared ones drop out. */
const cookieOf = (setCookies: ReadonlyArray<string>) =>
  setCookies
    .map((setCookie) => setCookie.split(";")[0] ?? "")
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
const signedIn = (cookie: string) =>
  Effect.flatMap(Session.Session, (session) =>
    session.authenticate(new Request(PUBLIC, { headers: { cookie } }))
  );

it.layer(layer)("password sign-in", (it) => {
  it.effect("makes an account inside the caller's transaction, and a rollback leaves none", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const email = "rolled-back@example.com";
      const rolledBack = yield* sql
        .withTransaction(
          Effect.andThen(
            passwords.createAccount({ email, name: "Rae", password: Redacted.make(password) }),
            Effect.fail("the company rows failed")
          )
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(rolledBack));
      const left = yield* sql<{ readonly users: number; readonly accounts: number }>`SELECT
        (SELECT count(*)::int FROM auth_users WHERE email = ${email}) AS users,
        (SELECT count(*)::int FROM auth_accounts a JOIN auth_users u ON u.id = a.user_id
          WHERE u.email = ${email}) AS accounts`;
      assert.deepStrictEqual(left, [{ users: 0, accounts: 0 }]);

      // Committed beside its person, the same account signs in, and its email is taken whatever
      // its case.
      yield* admin(email, "acme-rolled-back");
      const cookies = yield* passwords.signIn({
        email,
        password: Redacted.make(password),
        address: "192.0.2.1"
      });
      assert.isAbove(cookies.length, 0);
      const again = yield* passwords
        .createAccount({
          email: "Rolled-Back@Example.com",
          name: "Rae",
          password: Redacted.make(password)
        })
        .pipe(Effect.flip);
      assert.strictEqual(again._tag, "AccountExists");
    })
  );

  it.effect("signs in and out over a socket, with HttpOnly, SameSite=Lax cookies", () =>
    Effect.gen(function* () {
      const email = "ada@example.com";
      yield* admin(email, "acme-socket");

      const form = yield* send("/sign-in?return=%2Fprobe");
      assert.strictEqual(form.status, 200);
      const html = yield* Effect.promise(() => form.text());
      assert.include(html, 'name="email"');
      assert.include(html, 'type="password"');
      // Pressed, the button waits for the slow check without sending the form twice.
      assert.include(html, 'data-pending="Signing in…"');

      // A wrong password and an unknown email get the same answer, and no cookie.
      const wrongPassword = yield* post("/sign-in", { email, password: "not the password" });
      const unknownEmail = yield* post("/sign-in", {
        email: "nobody@example.com",
        password: "not the password"
      });
      assert.strictEqual(wrongPassword.status, 401);
      assert.strictEqual(unknownEmail.status, 401);
      const refusals = yield* Effect.promise(() =>
        Promise.all([wrongPassword.text(), unknownEmail.text()])
      );
      assert.include(refusals[0], "That email and password don’t match.");
      assert.strictEqual(
        refusals[0].replace(email, "<email>"),
        refusals[1].replace("nobody@example.com", "<email>")
      );
      assert.deepStrictEqual(wrongPassword.headers.getSetCookie(), []);

      const signIn = yield* post("/sign-in?return=%2Fprobe", { email, password });
      assert.strictEqual(signIn.status, 303);
      assert.strictEqual(signIn.headers.get("location"), "/probe");
      const [session] = signIn.headers.getSetCookie();
      assert.match(session ?? "", /^patchy\.session_token=[^;]+;/);
      assert.include(session ?? "", "HttpOnly");
      assert.include(session ?? "", "SameSite=Lax");
      // The public address is plain HTTP, so the cookie can't be Secure.
      assert.notInclude(session ?? "", "Secure");
      const cookie = cookieOf(signIn.headers.getSetCookie());

      const page = yield* send("/probe", { headers: { cookie } });
      assert.strictEqual(page.status, 200);
      assert.strictEqual(yield* Effect.promise(() => page.text()), email);

      const signOut = yield* post("/logout", {}, cookie);
      assert.strictEqual(signOut.status, 303);
      assert.strictEqual(signOut.headers.get("location"), "/login");
      assert.isTrue(
        signOut.headers
          .getSetCookie()
          .some((cleared) => /^patchy\.session_token=;.*Max-Age=0/.test(cleared))
      );
      // The session itself is gone, so its old cookie signs nobody in.
      const after = yield* send("/probe", { headers: { cookie } });
      assert.strictEqual(after.status, 401);
      assert.strictEqual(
        after.headers.get("x-patchy-sign-in-url"),
        `${PUBLIC}/sign-in?return=%2Fprobe`
      );
    })
  );

  it.effect("deactivation ends a person's sessions at once, and reactivation revives none", () =>
    Effect.gen(function* () {
      const users = yield* Users.Users;
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const session = yield* Session.Session;
      const { companyId } = yield* admin("admin@example.com", "acme-deactivation");
      const email = "member@example.com";
      const accountId = yield* member(companyId, email, "usr_member");
      const sign = passwords.signIn({
        email,
        password: Redacted.make(password),
        address: "192.0.2.2"
      });
      const first = cookieOf(yield* sign);
      const second = cookieOf(yield* sign);
      const before = yield* signedIn(first);
      assert.strictEqual(before.status, "signed-in");
      const sid = before.status === "signed-in" ? before.claims.sid : "";
      assert.isTrue(yield* session.isActive({ sid, sub: accountId }));

      yield* users.deactivate({ companyId, userId: "usr_member" });
      for (const cookie of [first, second])
        assert.strictEqual((yield* signedIn(cookie)).status, "signed-out");
      assert.isFalse(yield* session.isActive({ sid, sub: accountId }));

      yield* users.reactivate({ companyId, userId: "usr_member" });
      for (const cookie of [first, second])
        assert.strictEqual((yield* signedIn(cookie)).status, "signed-out");
      assert.isFalse(yield* session.isActive({ sid, sub: accountId }));
    })
  );

  it.effect("a deactivated person's right password makes no session, nor does reactivation", () =>
    Effect.gen(function* () {
      const users = yield* Users.Users;
      const { companyId } = yield* admin("deactivating@example.com", "acme-deactivated");
      const email = "deactivated@example.com";
      const accountId = yield* member(companyId, email, "usr_deactivated");
      yield* users.deactivate({ companyId, userId: "usr_deactivated" });

      const refused = yield* post("/sign-in", { email, password });
      assert.strictEqual(refused.status, 403);
      assert.include(
        yield* Effect.promise(() => refused.text()),
        "Your account at Acme is deactivated. Ask an admin to reactivate it."
      );
      assert.deepStrictEqual(refused.headers.getSetCookie(), []);
      assert.strictEqual(yield* sessionsOf(accountId), 0);

      yield* users.reactivate({ companyId, userId: "usr_deactivated" });
      assert.strictEqual(yield* sessionsOf(accountId), 0);
      assert.strictEqual((yield* post("/sign-in", { email, password })).status, 303);
    })
  );

  it.effect("a sign-in racing a deactivation keeps no session, made after its sessions went", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const users = yield* Users.Users;
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const { companyId } = yield* admin("racing@example.com", "acme-race");
      const email = "raced@example.com";
      const accountId = yield* member(companyId, email, "usr_raced");
      // A deactivation's commit waits on an advisory lock the test holds, after it has deleted
      // the person's sessions and while it still holds their row.
      yield* Effect.acquireRelease(
        ddl(
          `CREATE FUNCTION hold_deactivation() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN PERFORM pg_advisory_xact_lock(1739); RETURN NULL; END $$`,
          `CREATE CONSTRAINT TRIGGER hold_deactivation AFTER UPDATE ON users
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
            WHEN (OLD.deactivated_at IS NULL AND NEW.deactivated_at IS NOT NULL)
            EXECUTE FUNCTION hold_deactivation()`
        ),
        () =>
          Effect.orDie(
            ddl("DROP TRIGGER hold_deactivation ON users", "DROP FUNCTION hold_deactivation()")
          )
      );
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          sql`SELECT pg_advisory_xact_lock(1739)`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release))
          )
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const until = <A, E, R>(found: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
        found.pipe(
          Effect.repeat({ until: done }),
          Effect.timeout("10 seconds"),
          TestClock.withLive
        );

      const deactivation = yield* users
        .deactivate({ companyId, userId: "usr_raced" })
        .pipe(Effect.forkChild);
      yield* until(
        sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 1739 AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        (waiting) => waiting.length === 1
      );
      const signIn = yield* passwords
        .signIn({ email, password: Redacted.make(password), address: "192.0.2.30" })
        .pipe(Effect.exit, Effect.forkChild);
      // The sign-in's session is in, after the deactivation deleted the person's sessions.
      yield* until(sessionsOf(accountId), (count) => count === 1);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(deactivation);

      const signedIn = yield* Fiber.join(signIn);
      assert.strictEqual(
        Option.getOrUndefined(Exit.findErrorOption(signedIn))?._tag,
        "SignInDeactivated"
      );
      assert.strictEqual(yield* sessionsOf(accountId), 0);
      yield* users.reactivate({ companyId, userId: "usr_raced" });
      assert.strictEqual(yield* sessionsOf(accountId), 0);
    })
  );

  it.effect("holds the limit when attempts overlap, and right passwords spend nothing", () =>
    Effect.gen(function* () {
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const email = "overlapped@example.com";
      yield* admin(email, "acme-overlap");
      // Each from an address of its own, so only the email's count can stop them.
      const attempt = (guess: string, address: number) =>
        passwords.signIn({
          email,
          password: Redacted.make(guess),
          address: `198.51.100.${address}`
        });
      for (let guess = 1; guess <= 4; guess += 1)
        assert.strictEqual(
          (yield* Effect.flip(attempt("not the password", 20 + guess)))._tag,
          "SignInRefused"
        );
      // Right passwords give their attempts back: one wrong one is still left.
      yield* attempt(password, 25);
      yield* attempt(password, 26);
      const overlapping = yield* Effect.all(
        // Long enough to be a password, so each is checked against the hash, not refused at once.
        Array.from({ length: 5 }, (_, index) =>
          Effect.flip(attempt("not the password", 30 + index))
        ),
        { concurrency: "unbounded" }
      );
      assert.deepStrictEqual(overlapping.map((refused) => refused._tag).sort(), [
        "SignInLimited",
        "SignInLimited",
        "SignInLimited",
        "SignInLimited",
        "SignInRefused"
      ]);
      assert.strictEqual((yield* Effect.flip(attempt(password, 40)))._tag, "SignInLimited");
    })
  );

  it.effect("makes no account sign-in would refuse, and signs in an unusual one it makes", () =>
    Effect.gen(function* () {
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const refusal = (email: string, chosen: string) =>
        passwords
          .createAccount({ email, name: "Sam", password: Redacted.make(chosen) })
          .pipe(Effect.flip);
      // A domain without a dot is no email better-auth signs in.
      const email = yield* refusal("sam@intranet", password);
      assert.strictEqual(email._tag, "InvalidEmail");
      for (const chosen of ["seven77", "x".repeat(129)]) {
        const length = yield* refusal("sam@example.com", chosen);
        assert.strictEqual(length._tag, "InvalidPasswordLength");
        if (length._tag === "InvalidPasswordLength")
          assert.deepStrictEqual([length.minimum, length.maximum], [8, 128]);
      }

      yield* admin("O'Brien+patchy@Mail.Example.com", "acme-unusual");
      const cookies = yield* passwords.signIn({
        email: " o'brien+PATCHY@mail.example.COM ",
        password: Redacted.make(password),
        address: "192.0.2.50"
      });
      assert.isAbove(cookies.length, 0);
    })
  );

  it.effect("logs a failure inside better-auth as its error, without the row Postgres quotes", () =>
    Effect.gen(function* () {
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const email = "refused-row@example.com";
      const { accountId } = yield* admin(email, "acme-refused-row");
      // Postgres refuses every new session, and quotes the row in its error: the session's
      // token beside its account's id, which stands for the token the test never sees.
      yield* Effect.acquireRelease(
        ddl("ALTER TABLE auth_sessions ADD CONSTRAINT refuse_sessions CHECK (false) NOT VALID"),
        () => Effect.orDie(ddl("ALTER TABLE auth_sessions DROP CONSTRAINT refuse_sessions"))
      );
      const logged: Array<{ readonly level: string; readonly cause: Cause.Cause<unknown> }> = [];
      const failed = yield* passwords
        .signIn({ email, password: Redacted.make(password), address: "192.0.2.40" })
        .pipe(
          Effect.flip,
          Effect.provide(
            Logger.layer([
              Logger.make((log) => {
                logged.push({ level: log.logLevel, cause: log.cause });
              })
            ])
          )
        );
      assert.strictEqual(failed._tag, "PasswordSignInFailed");

      const errors = logged.filter((log) => log.level === "Error");
      assert.strictEqual(errors.length, 1);
      const [{ cause }] = errors as [(typeof errors)[number]];
      const error = Cause.squash(cause);
      assert.instanceOf(error, PasswordSignIn.PasswordSignInFailed);
      if (error instanceof PasswordSignIn.PasswordSignInFailed)
        assert.strictEqual((error.cause as { readonly _tag?: string })._tag, "SqlError");
      const written = `${Cause.pretty(cause)}\n${JSON.stringify(error)}`;
      assert.include(written, "refuse_sessions");
      assert.notInclude(written, accountId);
      assert.notInclude(written, password);
    })
  );

  it.effect("refuses an email past its wrong passwords, the right one too, until they lapse", () =>
    Effect.gen(function* () {
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const email = "guessed@example.com";
      yield* admin(email, "acme-guessed");
      // Each guess from an address of its own, so only the email's count can stop them.
      const attempt = (guess: string, address: number) =>
        passwords
          .signIn({ email, password: Redacted.make(guess), address: `198.51.100.${address}` })
          .pipe(Effect.flip);
      for (let guess = 1; guess <= 5; guess += 1)
        assert.strictEqual((yield* attempt("wrong", guess))._tag, "SignInRefused");
      const limited = yield* attempt(password, 6);
      assert.strictEqual(limited._tag, "SignInLimited");
      if (limited._tag === "SignInLimited") {
        assert.strictEqual(limited.limitId, "auth.signIn.failures.perAccount");
        assert.strictEqual(limited.retryAfterSeconds, 15 * 60);
      }
      // Another email from the same addresses is unaffected.
      assert.strictEqual(
        (yield* passwords
          .signIn({
            email: "someone-else@example.com",
            password: Redacted.make("wrong"),
            address: "198.51.100.7"
          })
          .pipe(Effect.flip))._tag,
        "SignInRefused"
      );

      yield* TestClock.adjust("15 minutes");
      const cookies = yield* passwords.signIn({
        email,
        password: Redacted.make(password),
        address: "198.51.100.8"
      });
      assert.isAbove(cookies.length, 0);
    })
  );

  it.effect("refuses an address past its wrong passwords, whichever emails it tries", () =>
    Effect.gen(function* () {
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const email = "from-a-busy-address@example.com";
      yield* admin(email, "acme-busy");
      const address = "203.0.113.9";
      // Twenty emails, four guesses each: no email reaches its own limit.
      for (let guess = 0; guess < 20; guess += 1) {
        const refused = yield* passwords
          .signIn({
            email: `target-${guess % 5}@example.com`,
            password: Redacted.make("wrong"),
            address
          })
          .pipe(Effect.flip);
        assert.strictEqual(refused._tag, "SignInRefused");
      }
      const limited = yield* passwords
        .signIn({ email, password: Redacted.make(password), address })
        .pipe(Effect.flip);
      assert.strictEqual(limited._tag, "SignInLimited");
      if (limited._tag === "SignInLimited")
        assert.strictEqual(limited.limitId, "auth.signIn.failures.perAddress");
      // The same person from another address signs in.
      const cookies = yield* passwords.signIn({
        email,
        password: Redacted.make(password),
        address: "203.0.113.10"
      });
      assert.isAbove(cookies.length, 0);
    })
  );
});
