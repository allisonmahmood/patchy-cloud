// @effect-diagnostics nodeBuiltinImport:off -- loopback checks read IP literals with node:net.
import { isIP } from "node:net";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type * as HttpRouter from "effect/http/HttpRouter";
import { Cryptography, Deployment } from "@patchy/core";

export class SessionError extends Schema.TaggedError<SessionError>()("SessionError", {
  operation: Schema.Literals([
    "configuration",
    "authenticate",
    "recheck",
    "revoke",
    "browser-sign-in"
  ]),
  setting: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  override get message() {
    return this.setting === undefined
      ? `Clerk session ${this.operation} failed.`
      : `Invalid ${this.setting} configuration.`;
  }
}

export const SessionClaims = Schema.Struct({
  sub: Schema.NonEmptyString,
  email: Schema.NonEmptyString,
  // Email-only Clerk accounts have no display name; identity is still sub/email.
  name: Schema.NullOr(Schema.String).pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transform((name) => name ?? ""),
      encode: SchemaGetter.passthrough()
    })
  ),
  sid: Schema.NonEmptyString,
  exp: Schema.Int
});

/**
 * Why Clerk sends a page through a handshake. `completed` is a development instance's verified
 * return, whose cleanup hop sets its cookies; production verifies a return without one, as a
 * plain sign-in. `session` renews or confirms a session the browser holds: one that carries a
 * session token or a client that signed in, as Clerk reads them. `browser` is everything else:
 * Clerk's work on the browser itself, setting up a development browser or syncing it across
 * domains, which a URL alone can ask of anyone, and any handshake for a browser without a session.
 */
export type Handshake = "completed" | "session" | "browser";

/**
 * Handshake reasons that are Clerk's work on the browser rather than a session it holds, whatever
 * cookies it carries. All but the last are a development instance's; a satellite domain syncs.
 */
const browserHandshakes: ReadonlySet<string> = new Set([
  "dev-browser-missing",
  "dev-browser-sync",
  "primary-responds-to-syncing",
  "satellite-needs-syncing"
]);

export type SessionResult =
  | {
      readonly status: "signed-in";
      readonly claims: typeof SessionClaims.Type;
      readonly cookies: ReadonlyArray<string>;
    }
  | {
      readonly status: "signed-out";
      readonly reason: string | null;
      readonly handshakeFailed: boolean;
      readonly cookies: ReadonlyArray<string>;
    }
  | {
      readonly status: "handshake";
      readonly response: Response;
      readonly kind: Handshake;
      /**
       * A verified return's session, which its response's cookies set: a page that never
       * redirects, such as a notice, admits it without Clerk's cleanup hop.
       */
      readonly claims?: typeof SessionClaims.Type;
    };

/**
 * Whether a script's request with this result should refresh the session and ask again, rather
 * than count as signed out: Clerk wants a handshake, or the short-lived token expired, by Clerk
 * or by `now`. A page would redirect for the handshake; a script can't follow one.
 */
export const refreshable = (result: SessionResult, now: number) =>
  result.status === "handshake" ||
  (result.status === "signed-in"
    ? result.claims.exp * 1_000 <= now
    : result.reason === "token-expired" ||
      result.reason === "session-token-expired" ||
      result.reason?.startsWith("session-token-expired-refresh-") === true);

const decodeClaims = Schema.decodeUnknownOption(SessionClaims);
/** A verified signed-in state's session, when it names a user and session and has our claims. */
const claimsOf = (auth: {
  readonly userId: string | null;
  readonly sessionId: string | null;
  readonly sessionClaims: unknown;
}) =>
  auth.userId === null || auth.sessionId === null
    ? Option.none()
    : decodeClaims(auth.sessionClaims);
const FrontendHost = Schema.String.check(
  Schema.isPattern(
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  )
);
const decodeFrontendHost = Schema.decodeUnknownSync(FrontendHost);
const PublishableKey = Schema.String.check(
  Schema.isPattern(/^pk_(test|live)_[A-Za-z0-9+/]+={0,2}$/)
);
const SecretKey = Schema.String.check(Schema.isPattern(/^sk_(test|live)_[A-Za-z0-9]+$/));
const decodeSecretKey = Schema.decodeUnknownSync(SecretKey);
const live = { expected: "a live Clerk key with PATCHY_ENVIRONMENT=production" };
const LivePublishableKey = PublishableKey.check(Schema.isPattern(/^pk_live_/, live));
const LiveSecretKey = SecretKey.check(Schema.isPattern(/^sk_live_/, live));
const Origin = Schema.URLFromString.check(
  Schema.makeFilter(
    (url) =>
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
  )
);
const HttpsOrigin = Origin.check(
  Schema.makeFilter((url) => url.protocol === "https:", { expected: "an https: origin" })
);
const SafeReason = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,127}$/));
const isSafeReason = Schema.is(SafeReason);

/** The origin readers use; shared with the dev personas Session. */
export const publicUrlConfig = Config.schema(Origin, "PATCHY_PUBLIC_BASE_URL");
const httpsUrlConfig = Config.schema(HttpsOrigin, "PATCHY_PUBLIC_BASE_URL");

/**
 * Whether the origin is this computer's, as only a dev instance is served: dev personas run
 * only there, and the door and OAuth endpoints answer no CORS there.
 */
export const isLoopback = (url: URL) =>
  url.hostname === "localhost" ||
  url.hostname.endsWith(".localhost") ||
  url.hostname === "127.0.0.1" ||
  url.hostname === "[::1]";

/**
 * The origin as the deployment serves it: over HTTPS only, unless the deployment allows plain
 * HTTP. The entrypoint checks it before acquiring Postgres, whoever signs people in.
 */
export const servedUrl = Effect.gen(function* () {
  const deployment = yield* Deployment.Deployment;
  return yield* deployment.allowsPlainHttp ? publicUrlConfig : httpsUrlConfig;
});

/** The production deployment takes live Clerk keys only; staging and the spike keep test keys. */
const liveKeys = Config.String("PATCHY_ENVIRONMENT").pipe(
  Config.withDefault("development"),
  Config.map((environment) => environment === "production")
);

/** Clerk's settings, which Auth owns; the entrypoint builds this layer before Postgres. */
const config = Config.all({
  publicUrl: publicUrlConfig,
  publishableKey: Config.flatMap(liveKeys, (required) =>
    Config.schema(required ? LivePublishableKey : PublishableKey, "CLERK_PUBLISHABLE_KEY")
  ),
  // Redacted, so a refusal never prints the key.
  secretKey: Config.flatMap(liveKeys, (required) =>
    required
      ? Config.schema(Schema.Redacted(LiveSecretKey), "CLERK_SECRET_KEY")
      : Config.Redacted("CLERK_SECRET_KEY")
  ),
  jwtKey: Config.option(Config.String("CLERK_JWT_KEY")),
  authorizedParty: Config.option(Config.schema(Origin, "CLERK_AUTHORIZED_PARTIES"))
});

/** How long a browser sign-in's address works: long enough to open it, and it works once. */
export const BROWSER_SIGN_IN_SECONDS = 60;

/** Backend transport override for offline tests; browser input never selects this URL. */
export const backendApiUrl = Context.Reference<string>("@patchy/auth/Session/backendApiUrl", {
  defaultValue: () => "https://api.clerk.com"
});

export class Session extends Context.Service<
  Session,
  {
    readonly publicBaseUrl: string;
    /** Clerk's browser client; absent when the dev runner's people sign in instead. */
    readonly clerk:
      { readonly publishableKey: string; readonly frontendApiHost: string } | undefined;
    /** Where a signed-out reader goes to sign in and come back to `path`. */
    readonly signInUrl: (path: string) => string;
    /** Clerk's waitlist for a person without an invitation; absent with the dev runner's people. */
    readonly waitlistUrl: string | undefined;
    /**
     * Where a signed-in person changes their own password, where this sign-in holds passwords,
     * and the account menu offers it; absent with Clerk's and the dev runner's people.
     */
    readonly changePasswordPath: string | undefined;
    readonly authenticate: (request: Request) => Effect.Effect<SessionResult, SessionError>;
    readonly isActive: (identity: {
      readonly sid: string;
      readonly sub: string;
    }) => Effect.Effect<boolean, SessionError>;
    readonly revoke: (sid: string) => Effect.Effect<void, SessionError>;
    readonly signOutCookies: () => ReadonlyArray<string>;
    /**
     * A browser sign-in: an address that signs whichever browser opens it in as the person whose
     * session subject is `sub`, then lands on Home. It works once, for
     * `BROWSER_SIGN_IN_SECONDS`, and is a credential: never log it. Absent where the sign-in
     * behind this instance doesn't offer one.
     */
    readonly browserSignIn?: (sub: string) => Effect.Effect<string, SessionError>;
  }
>()("@patchy/auth/Session") {}

/**
 * The routes who signs people in serves itself, which the server adds beside its own: a
 * self-hosted instance's `/sign-in`. Clerk's are on its own site and the personas' come with the
 * app, so by default there are none. Their requests have the `Session`.
 */
export const Pages = Context.Reference<
  (
    router: HttpRouter.HttpRouter
  ) => Effect.Effect<void, never, HttpRouter.Request.From<"Requires", Session>>
>("@patchy/auth/Session/Pages", { defaultValue: () => () => Effect.void });

export const make = Effect.gen(function* () {
  const settings = yield* config;
  const cryptography = yield* Cryptography.Cryptography;
  // Clerk's SDK loads only where Clerk signs people in: a self-hosted instance never evaluates it.
  const [{ createClerkClient }, { isClerkAPIResponseError }, { constants, createClerkRequest }] =
    yield* Effect.promise(() =>
      Promise.all([
        import("@clerk/backend"),
        import("@clerk/backend/errors"),
        import("@clerk/backend/internal")
      ])
    );
  const { publishableKey, publicUrl } = settings;
  // Clerk keys encode exactly `<frontend-api-host>$`, with optional base64 padding.
  const decoded = yield* Effect.try({
    try: () => atob(publishableKey.slice(8)),
    catch: (cause) =>
      new SessionError({ operation: "configuration", setting: "CLERK_PUBLISHABLE_KEY", cause })
  });
  if (!decoded.endsWith("$"))
    return yield* new SessionError({
      operation: "configuration",
      setting: "CLERK_PUBLISHABLE_KEY"
    });
  const frontendApiHost = yield* Effect.try({
    try: () => decodeFrontendHost(decoded.slice(0, -1)),
    catch: (cause) =>
      new SessionError({ operation: "configuration", setting: "CLERK_PUBLISHABLE_KEY", cause })
  });
  const secretKey = yield* Effect.try({
    try: () => decodeSecretKey(Redacted.value(settings.secretKey)),
    catch: (cause) =>
      new SessionError({ operation: "configuration", setting: "CLERK_SECRET_KEY", cause })
  });
  if (secretKey.slice(3, 7) !== publishableKey.slice(3, 7))
    return yield* new SessionError({ operation: "configuration", setting: "CLERK_SECRET_KEY" });
  let jwtKey: string | undefined;
  if (Option.isSome(settings.jwtKey)) {
    const pem = settings.jwtKey.value;
    if (!/^-----BEGIN (RSA )?PUBLIC KEY-----/.test(pem.trim()))
      return yield* new SessionError({ operation: "configuration", setting: "CLERK_JWT_KEY" });
    const key = yield* cryptography.rsaPublicKey(pem).pipe(
      Effect.catchTags({
        InvalidPublicKey: (cause) =>
          Effect.fail(
            new SessionError({ operation: "configuration", setting: "CLERK_JWT_KEY", cause })
          )
      })
    );
    // backend@3.17.0 strips a fixed RSA-2048/SPKI prefix and assumes e=65537.
    // Normalize PKCS#1 too, and reject other valid-but-unsupported keys at boot.
    if (key.modulusLength !== 2048 || key.publicExponent !== 65537n)
      return yield* new SessionError({ operation: "configuration", setting: "CLERK_JWT_KEY" });
    jwtKey = key.spki;
  }
  const authorizedParties = Option.match(settings.authorizedParty, {
    onNone: () => undefined,
    onSome: (url) => [url.origin]
  });
  const client = createClerkClient({
    apiUrl: yield* backendApiUrl,
    publishableKey,
    secretKey,
    jwtKey,
    telemetry: { disabled: true }
  });
  const suffix = Buffer.from(yield* cryptography.digest("SHA-1", publishableKey))
    .toString("base64url")
    .slice(0, 8);
  const clearedCookies: Array<string> = [];
  const expire = (name: string, domain?: string, path = "/") => {
    clearedCookies.push(
      `${name}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${domain === undefined ? "" : `; Domain=${domain}`}; SameSite=Lax${publicUrl.protocol === "https:" ? "; Secure" : ""}`
    );
  };
  for (const name of Object.values(constants.Cookies)) {
    expire(name);
    expire(`${name}_${suffix}`);
  }
  // clerk-js@5's core/auth/cookies/activeContext.ts: host-only, shared cookie handler Path=/.
  expire("clerk_active_context");
  // Backend's RedirectCount omits Path: /login/device therefore sets it at /login.
  expire(constants.Cookies.RedirectCount, undefined, "/login");
  // Session/dev-browser/refresh directives are host-only, Path=/; ClientUat
  // and production Handshake/HandshakeNonce are eTLD+1-scoped (SDK request.ts,
  // clerk-js getCookieDomain, and #119's raw-header evidence), also Path=/.
  // getCookieDomain probes these suffixes (not simply the last two labels).
  // Expire each candidate: the browser rejects public suffixes, and the real
  // eTLD+1 is covered without guessing a public-suffix list on the server.
  const hostname = publicUrl.hostname;
  const labels = hostname.split(".");
  const domains =
    isIP(hostname) !== 0 || labels.length === 1 || hostname.startsWith("[")
      ? [hostname]
      : labels.slice(0, -1).map((_, index) => labels.slice(index).join("."));
  for (const domain of domains) {
    for (const name of [
      constants.Cookies.ClientUat,
      constants.Cookies.Handshake,
      constants.Cookies.HandshakeNonce
    ]) {
      expire(name, domain);
      expire(`${name}_${suffix}`, domain);
    }
  }

  const authenticate = Effect.fn("Session.authenticate")(function* (
    request: Request
  ): Effect.fn.Return<SessionResult, SessionError> {
    const incoming = new URL(request.url);
    const url = new URL(publicUrl);
    url.pathname = incoming.pathname;
    url.search = incoming.search;
    const headers = new Headers(request.headers);
    // Session is a browser-cookie boundary, never a second bearer entrypoint.
    headers.delete("authorization");
    headers.delete("forwarded");
    for (const name of [...headers.keys()]) {
      if (name.startsWith("x-forwarded-")) headers.delete(name);
    }
    headers.set("host", publicUrl.host);
    headers.set("x-forwarded-host", publicUrl.host);
    headers.set("x-forwarded-proto", publicUrl.protocol.slice(0, -1));
    headers.set(
      "x-forwarded-port",
      publicUrl.port || (publicUrl.protocol === "https:" ? "443" : "80")
    );
    headers.set("cloudfront-forwarded-proto", publicUrl.protocol.slice(0, -1));
    const canonical = createClerkRequest(new Request(url, { method: request.method, headers }));
    const returning = [constants.Cookies.Handshake, constants.Cookies.HandshakeNonce].some(
      (name) => url.searchParams.has(name) || canonical.cookies.has(name)
    );
    const result = yield* Effect.tryPromise({
      // Clerk 3.17 rejects null azp when authorizedParties is passed. Verify
      // first, then apply Patchy's null-or-matching-origin rule to signed claims.
      try: () => client.authenticateRequest(canonical, { acceptsToken: "session_token" }),
      catch: (cause) => new SessionError({ operation: "authenticate", cause })
    }).pipe(Effect.result);
    if (result._tag === "Failure") {
      if (!returning) return yield* result.failure;
      return {
        status: "signed-out",
        reason: "handshake-verification-failed",
        handshakeFailed: true,
        cookies: []
      };
    }
    const state = result.success;
    const cookies = state.headers.getSetCookie();
    const reason =
      state.reason === null
        ? null
        : isSafeReason(state.reason)
          ? state.reason
          : "clerk-authentication-failed";
    // In development a resolved handshake may be signed-out AND carry Location.
    // Never follow that location (or a second handshake) back into a loop.
    if (state.status !== "signed-in" && returning) {
      return { status: "signed-out", reason, handshakeFailed: true, cookies };
    }
    if (state.status === "signed-in" && authorizedParties !== undefined) {
      const azp = state.toAuth().sessionClaims?.azp;
      if (azp != null && (typeof azp !== "string" || !authorizedParties.includes(azp))) {
        return {
          status: "signed-out",
          reason: "token-invalid-authorized-parties",
          handshakeFailed: returning,
          cookies
        };
      }
    }
    const location = state.headers.get("location");
    if (
      state.status === "handshake" ||
      (state.status === "signed-in" && returning && location !== null)
    ) {
      if (location === null) {
        return {
          status: "signed-out",
          reason: "handshake-location-missing",
          handshakeFailed: true,
          cookies
        };
      }
      const responseHeaders = new Headers({ location });
      for (const cookie of cookies) responseHeaders.append("set-cookie", cookie);
      // Clerk's own evidence of a session, under this instance's suffixed names or the plain ones:
      // a session token, or a client that says it signed in.
      const named = (name: string) => [
        canonical.cookies.get(`${name}_${suffix}`),
        canonical.cookies.get(name)
      ];
      const holdsSession =
        named(constants.Cookies.Session).some((token) => !!token) ||
        named(constants.Cookies.ClientUat).some((uat) => Number.parseInt(uat ?? "", 10) > 0);
      const verified = state.status === "signed-in" ? claimsOf(state.toAuth()) : Option.none();
      return {
        status: "handshake",
        response: new Response(null, { status: 307, headers: responseHeaders }),
        kind:
          state.status === "signed-in"
            ? "completed"
            : holdsSession && !browserHandshakes.has(state.reason ?? "")
              ? "session"
              : "browser",
        ...(Option.isSome(verified) ? { claims: verified.value } : {})
      };
    }
    if (state.status === "signed-out") {
      return { status: "signed-out", reason, handshakeFailed: false, cookies };
    }
    const claims = claimsOf(state.toAuth());
    if (Option.isNone(claims)) {
      return {
        status: "signed-out",
        reason: "session-claims-invalid",
        handshakeFailed: returning,
        cookies
      };
    }
    return { status: "signed-in", claims: claims.value, cookies };
  });

  const isActive = Effect.fn("Session.isActive")(function* (identity: {
    readonly sid: string;
    readonly sub: string;
  }) {
    const live = yield* Effect.tryPromise({
      try: () => client.sessions.getSession(identity.sid),
      catch: (cause) => new SessionError({ operation: "recheck", cause })
    }).pipe(
      Effect.catchTags({
        SessionError: (error) =>
          isClerkAPIResponseError(error.cause) && error.cause.status === 404
            ? Effect.succeed(null)
            : Effect.fail(error)
      })
    );
    const now = yield* Clock.currentTimeMillis;
    return (
      live !== null &&
      live.id === identity.sid &&
      live.userId === identity.sub &&
      live.status === "active" &&
      live.expireAt > now &&
      live.abandonAt > now
    );
  });

  const revoke = Effect.fn("Session.revoke")(function* (sid: string) {
    yield* Effect.tryPromise({
      try: () => client.sessions.revokeSession(sid),
      catch: (cause) => new SessionError({ operation: "revoke", cause })
    });
  });

  // A Clerk sign-in token, which Clerk accepts once; its sign-in page returns to Home.
  const browserSignIn = Effect.fn("Session.browserSignIn")(function* (sub: string) {
    const token = yield* Effect.tryPromise({
      try: () =>
        client.signInTokens.createSignInToken({
          userId: sub,
          expiresInSeconds: BROWSER_SIGN_IN_SECONDS
        }),
      catch: (cause) => new SessionError({ operation: "browser-sign-in", cause })
    });
    const target = new URL(token.url);
    target.searchParams.set("redirect_url", publicUrl.href);
    return target.href;
  });
  // Account Portal has a different hostname in development and on a custom Clerk domain.
  const portalHost = frontendApiHost.endsWith(".clerk.accounts.dev")
    ? frontendApiHost.replace(/\.clerk\.accounts\.dev$/, ".accounts.dev")
    : frontendApiHost.replace(/^clerk\./, "accounts.");
  const signInUrl = (path: string) => {
    const url = new URL(`https://${portalHost}/sign-in`);
    const target = new URL(path, publicUrl);
    // A new sign-in must not replay the signed-out handshake that showed the door.
    target.searchParams.delete("__clerk_handshake");
    target.searchParams.delete("__clerk_handshake_nonce");
    url.searchParams.set("redirect_url", target.href);
    return url.href;
  };
  return Session.of({
    publicBaseUrl: publicUrl.origin,
    clerk: { publishableKey, frontendApiHost },
    signInUrl,
    waitlistUrl: `https://${portalHost}/waitlist`,
    changePasswordPath: undefined,
    authenticate,
    isActive,
    revoke,
    signOutCookies: () => clearedCookies,
    browserSignIn
  });
});

export const layer = Layer.effect(Session, make);
