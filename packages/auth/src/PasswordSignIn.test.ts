import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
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
  Layer.provideMerge(Deployment.layerSelfHosted),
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

/** An account that signs in with `password`, the admin of a company of its own. */
const admin = Effect.fn(function* (email: string, handle: string) {
  const sql = yield* SqlClient.SqlClient;
  const passwords = yield* PasswordSignIn.PasswordSignIn;
  const { userId } = yield* sql.withTransaction(
    passwords.createAccount({ email, name: "Ada", password: Redacted.make(password) })
  );
  const { company, user } = yield* (yield* Companies.Companies).create({
    clerkUserId: userId,
    email,
    userName: "Ada",
    name: "Acme",
    handle
  });
  return { companyId: company.id, userId: user.id };
});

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

      // Committed, the same account signs in, and its email is taken whatever its case.
      yield* sql.withTransaction(
        passwords.createAccount({ email, name: "Rae", password: Redacted.make(password) })
      );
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
      const sql = yield* SqlClient.SqlClient;
      const users = yield* Users.Users;
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const session = yield* Session.Session;
      const { companyId } = yield* admin("admin@example.com", "acme-deactivation");
      const email = "member@example.com";
      const { userId: accountId } = yield* sql.withTransaction(
        passwords.createAccount({ email, name: "Mo", password: Redacted.make(password) })
      );
      yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
        VALUES ('usr_member', ${accountId}, ${companyId}, ${email}, 'Mo', 'member')`;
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
          (yield* Effect.flip(attempt("wrong", 20 + guess)))._tag,
          "SignInRefused"
        );
      // Right passwords give their attempts back: one wrong one is still left.
      yield* attempt(password, 25);
      yield* attempt(password, 26);
      const overlapping = yield* Effect.all(
        Array.from({ length: 5 }, (_, index) => Effect.flip(attempt("wrong", 30 + index))),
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

  it.effect("refuses an email past its wrong passwords, the right one too, until they lapse", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const email = "guessed@example.com";
      yield* sql.withTransaction(
        passwords.createAccount({ email, name: "Gus", password: Redacted.make(password) })
      );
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
      const sql = yield* SqlClient.SqlClient;
      const passwords = yield* PasswordSignIn.PasswordSignIn;
      const email = "from-a-busy-address@example.com";
      yield* sql.withTransaction(
        passwords.createAccount({ email, name: "Bea", password: Redacted.make(password) })
      );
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
