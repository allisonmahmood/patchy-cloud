/**
 * PROTOTYPE(self-hosted) — throwaway code from the self-hosted image prototype. Not reviewed,
 * not tested, not for production. It exists to find what a one-company, Clerk-free instance needs.
 *
 * A self-hosted instance (`PATCHY_SELF_HOSTED=true`, which `apps/server/src/selfhost.ts` sets)
 * signs people in with email and password through better-auth, used as a library: Patchy's own
 * server-rendered pages call `auth.api.*`, and better-auth's HTTP handler is never mounted, so it
 * exposes no endpoint of its own (no public sign-up, no reset, no OAuth). Its four tables live in
 * the platform database (migration 0052) and it reaches them through its own small `pg` pool.
 *
 * - `/setup`: the first run, while no company exists, creates the one company and its first
 *   admin. Afterwards it only says the instance is set up.
 * - `/sign-in`: email and password.
 * - `/invite/<token>`: an invitation is a link the admin copies from People. `inviteLinks` is the
 *   `InviteMail` implementation: it mails nothing and returns `link_<token>`, which Invitations
 *   stores as the invite's external id (the `clerk_invitation_id` column).
 *
 * A person's Patchy user row carries `ba_<better-auth user id>` as its `clerk_user_id`.
 */
import { betterAuth } from "better-auth";
import { isAPIError } from "better-auth/api";
import Pg from "pg";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as SqlClient from "effect/sql/SqlClient";
import { capBody } from "@patchy/api";
import { Companies, InviteMail } from "@patchy/companies";
import {
  button,
  Cryptography,
  escapeAttribute,
  escapeHtml,
  field,
  input,
  linkButton,
  refusalNotice,
  secretInput
} from "@patchy/core";
import * as RequireSession from "./RequireSession.js";
import * as Session from "./Session.js";
import { doorResponse, returnPath, withCookies } from "./page.js";

export class SelfHostedAuthError extends Schema.TaggedError<SelfHostedAuthError>()(
  "SelfHostedAuthError",
  {
    operation: Schema.Literals(["start", "sign-in", "sign-up"]),
    status: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect())
  }
) {
  override get message() {
    return `Self-hosted ${this.operation} failed${this.reason === undefined ? "" : `: ${this.reason}`}.`;
  }
}

/** Set by the self-hosted entrypoint; selects this sign-in over Clerk and personas. */
export const enabled = Config.Boolean("PATCHY_SELF_HOSTED").pipe(Config.withDefault(false));

/** What the entrypoint checks before Postgres; it generates the secret when none is given. */
export const config = Config.all({
  publicUrl: Session.publicUrlConfig,
  secret: Config.Redacted("PATCHY_AUTH_SECRET"),
  databaseUrl: Config.Redacted("DATABASE_URL")
});

const COOKIE_PREFIX = "patchy";
export const INVITE_PREFIX = "link_";
const EXTERNAL_PREFIX = "ba_";

const makeAuth = (settings: {
  readonly publicUrl: URL;
  readonly secret: string;
  readonly pool: Pg.Pool;
}) =>
  betterAuth({
    database: settings.pool,
    secret: settings.secret,
    baseURL: settings.publicUrl.origin,
    trustedOrigins: [settings.publicUrl.origin],
    telemetry: { enabled: false },
    emailAndPassword: { enabled: true, minPasswordLength: 8, autoSignIn: true },
    user: { modelName: "auth_users" },
    session: {
      modelName: "auth_sessions",
      expiresIn: 30 * 24 * 60 * 60,
      cookieCache: { enabled: false }
    },
    account: { modelName: "auth_accounts" },
    verification: { modelName: "auth_verifications" },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      useSecureCookies: settings.publicUrl.protocol === "https:"
    }
  });

type Auth = ReturnType<typeof makeAuth>;

export class BetterAuth extends Context.Service<
  BetterAuth,
  { readonly auth: Auth; readonly pool: Pg.Pool; readonly publicUrl: URL }
>()("@patchy/auth/SelfHosted/BetterAuth") {}

/** One better-auth over one pool; shared by the Session and the pages within one server build. */
export const betterAuthLayer = Layer.effect(
  BetterAuth,
  Effect.gen(function* () {
    const settings = yield* config;
    const pool = yield* Effect.acquireRelease(
      Effect.sync(
        () => new Pg.Pool({ connectionString: Redacted.value(settings.databaseUrl), max: 4 })
      ),
      (pool) => Effect.promise(() => pool.end())
    );
    const auth = makeAuth({
      publicUrl: settings.publicUrl,
      secret: Redacted.value(settings.secret),
      pool
    });
    yield* Effect.tryPromise({
      try: () => auth.$context,
      catch: (cause) => new SelfHostedAuthError({ operation: "start", cause })
    });
    return BetterAuth.of({ auth, pool, publicUrl: settings.publicUrl });
  })
);

const failure = (operation: "sign-in" | "sign-up") => (cause: unknown) =>
  new SelfHostedAuthError({
    operation,
    ...(isAPIError(cause)
      ? { status: String(cause.status), reason: cause.body?.message ?? cause.message }
      : {}),
    cause
  });

/** The `Session` a self-hosted instance runs on: better-auth's session cookie. */
export const make = Effect.gen(function* () {
  const { auth, pool, publicUrl } = yield* BetterAuth;
  const secure = publicUrl.protocol === "https:";
  const attributes = `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  const cleared = ["session_token", "session_data", "dont_remember"].map(
    (name) => `${secure ? "__Secure-" : ""}${COOKIE_PREFIX}.${name}=; ${attributes}; Max-Age=0`
  );
  const authenticate = Effect.fn("SelfHosted.authenticate")(function* (request: Request) {
    const result = yield* Effect.tryPromise({
      try: () =>
        auth.api.getSession({
          headers: request.headers,
          query: { disableCookieCache: true },
          returnHeaders: true
        }),
      catch: (cause) => new Session.SessionError({ operation: "authenticate", cause })
    });
    const found = result.response;
    if (found === null)
      return {
        status: "signed-out",
        reason: "self-hosted-session-missing",
        handshakeFailed: false,
        cookies: []
      } as const;
    return {
      status: "signed-in",
      claims: {
        sub: `${EXTERNAL_PREFIX}${found.user.id}`,
        email: found.user.email,
        name: found.user.name,
        sid: found.session.id,
        exp: Math.floor(found.session.expiresAt.getTime() / 1_000)
      },
      cookies: result.headers.getSetCookie()
    } as const;
  });
  const isActive = Effect.fn("SelfHosted.isActive")(function* (identity: {
    readonly sid: string;
    readonly sub: string;
  }) {
    const rows = yield* Effect.tryPromise({
      try: () =>
        pool.query(
          `SELECT 1 FROM auth_sessions WHERE id = $1 AND "userId" = $2 AND "expiresAt" > now()`,
          [identity.sid, identity.sub.slice(EXTERNAL_PREFIX.length)]
        ),
      catch: (cause) => new Session.SessionError({ operation: "recheck", cause })
    });
    return rows.rowCount === 1;
  });
  const revoke = Effect.fn("SelfHosted.revoke")(function* (sid: string) {
    yield* Effect.tryPromise({
      try: () => pool.query(`DELETE FROM auth_sessions WHERE id = $1`, [sid]),
      catch: (cause) => new Session.SessionError({ operation: "revoke", cause })
    });
  });
  return Session.Session.of({
    publicBaseUrl: publicUrl.origin,
    clerk: undefined,
    signInUrl: (path) => new URL(`/sign-in?return=${encodeURIComponent(path)}`, publicUrl).href,
    waitlistUrl: undefined,
    authenticate,
    isActive,
    revoke,
    signOutCookies: () => cleared
  });
});

export const layer = Layer.effect(Session.Session, make).pipe(Layer.provide(betterAuthLayer));

/** Invitations are links an admin copies; nothing is mailed. */
export const inviteLinks = Layer.effect(
  InviteMail.InviteMail,
  Effect.gen(function* () {
    const cryptography = yield* Cryptography.Cryptography;
    return InviteMail.InviteMail.of({
      create: () => Effect.map(cryptography.token(24), (token) => `${INVITE_PREFIX}${token}`),
      revoke: () => Effect.void
    });
  })
);

/** Where a copied invitation link points, for People to show. */
export const inviteUrl = (publicBaseUrl: string, externalId: string) =>
  new URL(`/invite/${encodeURIComponent(externalId)}`, publicBaseUrl).href;

const MAX_FORM_BYTES = 8_192;

const formOf = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
  return (name: string) => Option.getOrElse(UrlParams.getFirst(form, name), () => "").trim();
});

/** The one company, when setup has run. */
const theCompany = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly id: string;
    readonly name: string;
  }>`SELECT id, name FROM companies ORDER BY created_at LIMIT 1`;
  return rows[0];
});

const redirect = (to: string, cookies: ReadonlyArray<string> = []) =>
  withCookies(
    HttpServerResponse.redirect(to, {
      status: 303,
      headers: { "cache-control": "private, no-store" }
    }),
    cookies
  );

const emailField = (value: string, readonly = false) =>
  field({
    id: "email",
    label: "Email",
    control: (aria) =>
      readonly
        ? `<input class="field" type="email" id="${escapeAttribute(aria.id)}" name="email" value="${escapeAttribute(value)}" readonly>`
        : input(aria, {
            name: "email",
            type: "email",
            value,
            required: true,
            autocomplete: "email"
          })
  });

const passwordField = (autocomplete: "current-password" | "new-password") =>
  field({
    id: "password",
    label: "Password",
    ...(autocomplete === "new-password" ? { hint: "At least 8 characters." } : {}),
    control: (aria) => secretInput(aria, { name: "password", required: true, autocomplete })
  });

const nameField = (value: string) =>
  field({
    id: "name",
    label: "Your name",
    control: (aria) => input(aria, { name: "name", value, required: true, autocomplete: "name" })
  });

const signInPage = (target: string, email = "", refusal?: string) =>
  doorResponse({
    title: "Sign in to Patchy",
    status: refusal === undefined ? 200 : 401,
    body: `<form id="sign-in" method="post" action="/sign-in?return=${escapeAttribute(encodeURIComponent(target))}"><div class="fields">${emailField(email)}${passwordField("current-password")}</div></form>${refusal === undefined ? "" : refusalNotice(refusal)}`,
    actions: button("Sign in", { kind: "primary", block: true, form: "sign-in" }),
    foot: "<p>New here? Ask an admin of this instance for an invitation link.</p>"
  });

const setupPage = (
  fields: {
    readonly company: string;
    readonly handle: string;
    readonly name: string;
    readonly email: string;
  },
  refusal?: string
) =>
  doorResponse({
    title: "Set up Patchy",
    status: refusal === undefined ? 200 : 422,
    body: `<p>This instance runs one company. Name it and make its first admin.</p><form id="setup" method="post" action="/setup"><div class="fields">${field(
      {
        id: "company",
        label: "Company name",
        control: (aria) =>
          input(aria, {
            name: "company",
            value: fields.company,
            required: true,
            autocomplete: "organization"
          })
      }
    )}${field({
      id: "handle",
      label: "Address",
      hint: "Lowercase letters, digits and hyphens, 3–32 characters. Left empty, it comes from the name.",
      control: (aria) => input(aria, { name: "handle", value: fields.handle, exact: true })
    })}${nameField(fields.name)}${emailField(fields.email)}${passwordField("new-password")}</div></form>${refusal === undefined ? "" : refusalNotice(refusal)}`,
    actions: button("Create company", { kind: "primary", block: true, form: "setup" })
  });

const handleFrom = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");

/** The pending, unexpired invite a copied link names. */
const inviteFor = Effect.fn("SelfHosted.inviteFor")(function* (token: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly id: string;
    readonly email: string;
    readonly companyName: string;
  }>`SELECT i.id, i.email, c.name AS "companyName" FROM invites i JOIN companies c ON c.id = i.company_id
    WHERE i.clerk_invitation_id = ${token} AND i.revoked_at IS NULL AND i.consumed_at IS NULL
      AND i.expires_at > now()`;
  return rows[0];
});

const goneInvite = () =>
  doorResponse({
    title: "This invitation link doesn’t work",
    status: 404,
    body: "<p>It was revoked, already used or has expired. Ask an admin for a new link.</p>",
    actions: linkButton("Sign in", "/sign-in", { block: true })
  });

const invitePage = (
  token: string,
  invite: { readonly email: string; readonly companyName: string },
  name: string,
  refusal?: string
) =>
  doorResponse({
    title: `Join ${invite.companyName}`,
    status: refusal === undefined ? 200 : 422,
    body: `<p>Set a password to join ${escapeHtml(invite.companyName)}.</p><form id="accept" method="post" action="/invite/${escapeAttribute(encodeURIComponent(token))}"><div class="fields">${emailField(invite.email, true)}${nameField(name)}${passwordField("new-password")}</div></form>${refusal === undefined ? "" : refusalNotice(refusal)}`,
    actions: button(`Join ${invite.companyName}`, { kind: "primary", block: true, form: "accept" })
  });

/** Any failure a page didn't handle, logged and shown as a door; prototype-grade. */
const guarded = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  app.pipe(
    Effect.catch((error) =>
      Effect.logError("Self-hosted page failed", error).pipe(
        Effect.as(
          doorResponse({
            title: "Something went wrong",
            status: 500,
            body: "<p>Patchy couldn’t finish that. Try again; the server log says why.</p>"
          })
        )
      )
    )
  );

/**
 * `/sign-in`, `/setup` and `/invite/:token`. Registered only on a self-hosted instance, beside
 * `layer`. Forms answer only from this origin (`RequireSession.sameOrigin`).
 */
export const routes: Layer.Layer<
  never,
  Config.ConfigError | SelfHostedAuthError,
  | HttpRouter.HttpRouter
  | HttpRouter.Request.From<"Requires", Session.Session | Companies.Companies | SqlClient.SqlClient>
> = Layer.unwrap(
  Effect.map(Effect.service(BetterAuth), ({ auth, pool, publicUrl }) =>
    HttpRouter.use((router) =>
      Effect.gen(function* () {
        const targetOf = Effect.map(
          Effect.service(HttpServerRequest.HttpServerRequest),
          (request) =>
            returnPath(
              new URL(request.url, publicUrl).searchParams.get("return"),
              publicUrl.origin
            ) ?? "/"
        );

        yield* router.add(
          "GET",
          "/sign-in",
          guarded(
            Effect.gen(function* () {
              if ((yield* theCompany) === undefined) return redirect("/setup");
              return signInPage(yield* targetOf);
            })
          )
        );
        yield* router.add(
          "POST",
          "/sign-in",
          guarded(
            RequireSession.sameOrigin(
              Effect.gen(function* () {
                const target = yield* targetOf;
                const field = yield* formOf;
                const email = field("email").toLowerCase();
                const signedIn = yield* Effect.tryPromise({
                  try: () =>
                    auth.api.signInEmail({
                      body: { email, password: field("password") },
                      returnHeaders: true
                    }),
                  catch: failure("sign-in")
                }).pipe(Effect.result);
                if (signedIn._tag === "Failure")
                  return signInPage(target, email, "That email and password don’t match.");
                return redirect(target, signedIn.success.headers.getSetCookie());
              })
            )
          )
        );

        yield* router.add(
          "GET",
          "/setup",
          guarded(
            Effect.gen(function* () {
              const company = yield* theCompany;
              if (company !== undefined)
                return doorResponse({
                  title: "Patchy is set up",
                  body: `<p>This instance is for ${escapeHtml(company.name)}, and only for it. To join, ask one of its admins for an invitation link.</p>`,
                  actions: linkButton("Sign in", "/sign-in", { kind: "primary", block: true })
                });
              return setupPage({ company: "", handle: "", name: "", email: "" });
            })
          )
        );
        yield* router.add(
          "POST",
          "/setup",
          guarded(
            RequireSession.sameOrigin(
              Effect.gen(function* () {
                const field = yield* formOf;
                const fields = {
                  company: field("company"),
                  handle: field("handle"),
                  name: field("name"),
                  email: field("email").toLowerCase()
                };
                const handle = fields.handle === "" ? handleFrom(fields.company) : fields.handle;
                const password = field("password");
                if (
                  fields.company === "" ||
                  fields.name === "" ||
                  !/^[^@\s]+@[^@\s]+$/.test(fields.email)
                )
                  return setupPage(fields, "Enter a company name, your name and your email.");
                if (password.length < 8)
                  return setupPage(fields, "Use a password of at least 8 characters.");
                if (!Companies.isHandle(handle) || Companies.RESERVED_HANDLES.includes(handle))
                  return setupPage(
                    fields,
                    `${handle || "That address"} can’t be the company’s address. Choose another.`
                  );
                const sql = yield* SqlClient.SqlClient;
                const companies = yield* Companies.Companies;
                // One setup at a time: the lock holds while the company is checked and created.
                return yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      yield* sql`SELECT pg_advisory_xact_lock(7243100)`;
                      if ((yield* theCompany) !== undefined) return redirect("/setup");
                      const signedUp = yield* Effect.tryPromise({
                        try: () =>
                          auth.api.signUpEmail({
                            body: { email: fields.email, password, name: fields.name },
                            returnHeaders: true
                          }),
                        catch: failure("sign-up")
                      });
                      const created = yield* companies
                        .create({
                          clerkUserId: `${EXTERNAL_PREFIX}${signedUp.response.user.id}`,
                          email: fields.email,
                          userName: fields.name,
                          name: fields.company,
                          handle
                        })
                        .pipe(Effect.result);
                      if (created._tag === "Failure") {
                        // The account stays unusable without its user row; take it back.
                        yield* Effect.promise(() =>
                          pool.query(`DELETE FROM auth_users WHERE id = $1`, [
                            signedUp.response.user.id
                          ])
                        );
                        return setupPage(
                          fields,
                          `Couldn’t create the company: ${created.failure.message}`
                        );
                      }
                      return redirect("/", signedUp.headers.getSetCookie());
                    })
                  )
                  .pipe(
                    Effect.catchTags({
                      SelfHostedAuthError: (error) =>
                        Effect.succeed(
                          setupPage(fields, error.reason ?? "Couldn’t create the account.")
                        )
                    })
                  );
              })
            )
          )
        );

        yield* router.add(
          "GET",
          "/invite/:token",
          guarded(
            Effect.gen(function* () {
              const token = (yield* HttpRouter.params).token ?? "";
              const invite = yield* inviteFor(token);
              if (invite === undefined) return goneInvite();
              return invitePage(token, invite, "");
            })
          )
        );
        yield* router.add(
          "POST",
          "/invite/:token",
          guarded(
            RequireSession.sameOrigin(
              Effect.gen(function* () {
                const token = (yield* HttpRouter.params).token ?? "";
                const invite = yield* inviteFor(token);
                if (invite === undefined) return goneInvite();
                const field = yield* formOf;
                const name = field("name");
                const password = field("password");
                if (name === "") return invitePage(token, invite, name, "Enter your name.");
                if (password.length < 8)
                  return invitePage(
                    token,
                    invite,
                    name,
                    "Use a password of at least 8 characters."
                  );
                const signedUp = yield* Effect.tryPromise({
                  try: () =>
                    auth.api.signUpEmail({
                      body: { email: invite.email, password, name },
                      returnHeaders: true
                    }),
                  catch: failure("sign-up")
                }).pipe(Effect.result);
                if (signedUp._tag === "Failure")
                  return invitePage(
                    token,
                    invite,
                    name,
                    signedUp.failure.status === "UNPROCESSABLE_ENTITY"
                      ? `${invite.email} already has an account here. Sign in, then open this link again.`
                      : (signedUp.failure.reason ?? "Couldn’t create the account.")
                  );
                const companies = yield* Companies.Companies;
                yield* companies.consumeInvite({
                  clerkUserId: `${EXTERNAL_PREFIX}${signedUp.success.response.user.id}`,
                  email: invite.email,
                  name,
                  inviteId: invite.id
                });
                return redirect("/", signedUp.success.headers.getSetCookie());
              })
            )
          )
        );
      })
    )
  )
).pipe(Layer.provide(betterAuthLayer));
