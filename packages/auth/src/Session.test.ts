// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- RSA fixtures and Clerk token expiry use Node's real clock.
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { assert, it } from "@effect/vitest";
import { constants } from "@clerk/backend/internal";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Session from "./Session.js";
import {
  clerkEnv,
  FRONTEND_API_HOST,
  publicKey,
  publishableKey,
  PUBLIC_BASE_URL,
  signedInCookies,
  signHandshake,
  signSession
} from "./testing.js";
import { Deployment, NodeCryptography } from "@patchy/core";

const configured = (env: Record<string, string> = clerkEnv()) =>
  Session.layer.pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    Layer.provideMerge(NodeCryptography.layer)
  );
const request = (cookie?: string, url = `${PUBLIC_BASE_URL}/join`, headers: HeadersInit = {}) => {
  const merged = new Headers(headers);
  if (cookie !== undefined) merged.set("cookie", cookie);
  return new Request(url, { headers: merged });
};
const signedIn = (result: Session.SessionResult) => {
  assert.strictEqual(result.status, "signed-in");
  if (result.status !== "signed-in") throw new Error("Expected a signed-in session");
  return result;
};
const handshake = (result: Session.SessionResult) => {
  assert.strictEqual(result.status, "handshake");
  if (result.status !== "handshake") throw new Error("Expected a handshake response");
  assert.strictEqual(result.response.status, 307);
  for (const name of result.response.headers.keys())
    assert.include(["location", "set-cookie"], name);
  return result.response;
};

it.layer(configured())("Session", (it) => {
  it.effect("verifies cookie claims locally and refuses bearer-only page authentication", () =>
    Effect.gen(function* () {
      const session = yield* Session.Session;
      const exp = Math.floor(Date.now() / 1_000) + 60;
      const token = signSession({ exp });
      assert.deepStrictEqual(
        signedIn(yield* session.authenticate(request(signedInCookies(token)))).claims,
        {
          sub: "user_dev",
          email: "dev@patchy.local",
          name: "Patchy Dev",
          sid: "sess_offline",
          exp
        }
      );
      const signedOut = yield* session.authenticate(request("__clerk_db_jwt=offline-browser"));
      assert.deepStrictEqual(signedOut, {
        status: "signed-out",
        reason: "session-token-and-uat-missing",
        handshakeFailed: false,
        cookies: []
      });
      assert.strictEqual(
        (yield* session.authenticate(
          request(undefined, undefined, { authorization: `Bearer ${token}` })
        )).status,
        "signed-out"
      );
    })
  );

  it.effect("refuses forged, expired and incomplete claims without remote verification", () =>
    Effect.gen(function* () {
      const session = yield* Session.Session;
      const token = signSession();
      const parts = token.split(".");
      const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString()) as Record<
        string,
        unknown
      >;
      parts[1] = Buffer.from(JSON.stringify({ ...payload, sub: "user_attacker" })).toString(
        "base64url"
      );
      assert.strictEqual(
        (yield* session.authenticate(request(signedInCookies(parts.join("."))))).status,
        "signed-out"
      );
      const now = Math.floor(Date.now() / 1_000);
      const expired = signSession({ iat: now - 120, nbf: now - 120, exp: now - 60 });
      assert.strictEqual(
        (yield* session.authenticate(request(signedInCookies(expired)))).status,
        "signed-out"
      );
      const incomplete = yield* session.authenticate(
        request(signedInCookies(signSession({ email: "" })))
      );
      assert.deepStrictEqual(incomplete, {
        status: "signed-out",
        reason: "session-claims-invalid",
        handshakeFailed: false,
        cookies: []
      });
      // Clerk signs more than session tokens with the same key: an OIDC id_token has no
      // category, a JWT template has its own. Neither signs anyone in.
      const otherKinds: ReadonlyArray<Record<string, string>> = [{}, { cat: "cl_B7d4PD222AAA" }];
      for (const header of otherKinds) {
        assert.deepStrictEqual(
          yield* session.authenticate(request(signedInCookies(signSession({}, header)))),
          {
            status: "signed-out",
            reason: "token-type-mismatch",
            handshakeFailed: false,
            cookies: []
          }
        );
      }
    })
  );

  it.effect(
    "calls a handshake a session's only when the browser holds one, and never Clerk's own hops",
    () =>
      Effect.gen(function* () {
        const session = yield* Session.Session;
        const now = Math.floor(Date.now() / 1_000);
        const fresh = signedInCookies();
        const lapsed = signedInCookies(
          signSession({ iat: now - 120, nbf: now - 120, exp: now - 60 })
        );
        const navigation = { accept: "text/html", "sec-fetch-dest": "document" };
        const sync = "?__clerk_redirect_url=https%3A%2F%2Fexample.com%2F";
        // Each request, the reason Clerk gives on its redirect (or where it goes), and its kind.
        const cases = [
          // Clerk's work on the browser itself, which a URL alone asks of anyone.
          [undefined, "", {}, "dev-browser-missing", "browser"],
          [undefined, "?__clerk_db_jwt=offline-browser", {}, "dev-browser-sync", "browser"],
          [undefined, sync, {}, "https://example.com", "browser"],
          [fresh, "?__clerk_db_jwt=offline-browser", {}, "dev-browser-sync", "browser"],
          [fresh, sync, {}, "https://example.com", "browser"],
          // A session the browser holds, which only Clerk can bring up to date.
          [
            lapsed,
            "",
            {},
            "session-token-expired-refresh-non-eligible-no-refresh-cookie",
            "session"
          ],
          [
            `__clerk_db_jwt=offline-browser; __client_uat=${now}`,
            "",
            {},
            "client-uat-but-no-session-token",
            "session"
          ],
          [
            `__session=${signSession({ iat: now - 30, nbf: now - 30 })}; __client_uat=${now}; __clerk_db_jwt=offline-browser`,
            "",
            {},
            "session-token-iat-before-client-uat",
            "session"
          ],
          [
            fresh,
            "",
            { referer: "https://elsewhere.example/" },
            "primary-domain-cross-origin-sync",
            "session"
          ]
        ] as const;
        for (const [cookie, query, headers, reason, kind] of cases) {
          const result = yield* session.authenticate(
            request(cookie, `${PUBLIC_BASE_URL}/acme/page${query}`, { ...navigation, ...headers })
          );
          if (result.status !== "handshake") return assert.fail(`${reason}: ${result.status}`);
          const to = new URL(result.response.headers.get("location")!);
          assert.deepStrictEqual(
            [to.searchParams.get("__clerk_hs_reason") ?? to.origin, result.kind],
            [reason, kind]
          );
        }
      })
  );

  it.effect("pins the handshake return origin and drives development hops by hand", () =>
    Effect.gen(function* () {
      const session = yield* Session.Session;
      const now = Math.floor(Date.now() / 1_000);
      const expired = signSession({ iat: now - 120, nbf: now - 120, exp: now - 60 });
      const first = handshake(
        yield* session.authenticate(
          request(signedInCookies(expired), "http://internal:9000/join?return=%2Fcompany", {
            accept: "text/html",
            "sec-fetch-dest": "document",
            host: "evil.invalid",
            "x-forwarded-host": "evil.invalid, proxy.invalid",
            "x-forwarded-proto": "https",
            "x-forwarded-port": "444",
            "x-forwarded-for": "203.0.113.9",
            "cloudfront-forwarded-proto": "https",
            forwarded: "host=evil.invalid;proto=https"
          })
        )
      );
      const upstream = new URL(first.headers.get("location")!);
      assert.strictEqual(upstream.origin, `https://${FRONTEND_API_HOST}`);
      assert.strictEqual(upstream.pathname, "/v1/client/handshake");
      assert.strictEqual(
        upstream.searchParams.get("redirect_url"),
        `${PUBLIC_BASE_URL}/join?return=%2Fcompany`
      );
      assert.strictEqual(upstream.searchParams.get("format"), "nonce");
      // FAPI's token return format is signed by the same key, so this leg is offline.
      const jwt = signSession();
      const directives = [
        `__session=${jwt}; Path=/; SameSite=Lax`,
        `__client_uat=${now}; Domain=127.0.0.1; Path=/; SameSite=Lax`,
        "__clerk_db_jwt=offline-browser; Path=/; SameSite=Lax"
      ];
      const returning = new URL(upstream.searchParams.get("redirect_url")!);
      returning.searchParams.set(constants.QueryParameters.Handshake, signHandshake(directives));
      const back = yield* session.authenticate(
        request(undefined, returning.href, { accept: "text/html" })
      );
      const second = handshake(back);
      assert.strictEqual(back.status === "handshake" ? back.kind : undefined, "completed");
      // Verified already, so a page that never redirects can admit it without the cleanup hop.
      assert.strictEqual(
        back.status === "handshake" ? back.claims?.sid : undefined,
        "sess_offline"
      );
      assert.strictEqual(
        second.headers.get("location"),
        `${PUBLIC_BASE_URL}/join?return=%2Fcompany`
      );
      assert.deepStrictEqual(second.headers.getSetCookie(), directives);
      const cookie = second.headers
        .getSetCookie()
        .map((directive) => directive.split(";")[0]!)
        .join("; ");
      const final = yield* session.authenticate(request(cookie, second.headers.get("location")!));
      assert.strictEqual(signedIn(final).claims.sid, "sess_offline");
    })
  );

  it.effect(
    "stops signed-out handshake returns instead of following Clerk's cleanup Location",
    () =>
      Effect.gen(function* () {
        const session = yield* Session.Session;
        const url = new URL(`${PUBLIC_BASE_URL}/join`);
        url.searchParams.set(
          constants.QueryParameters.Handshake,
          signHandshake(["__session=; Max-Age=0; Path=/"])
        );
        const result = yield* session.authenticate(
          request(undefined, url.href, { accept: "text/html" })
        );
        assert.deepStrictEqual(result, {
          status: "signed-out",
          reason: "session-token-missing",
          handshakeFailed: true,
          cookies: ["__session=; Max-Age=0; Path=/"]
        });
        const cookieReturn = yield* session.authenticate(
          request(`${constants.Cookies.Handshake}=${signHandshake([])}`, undefined, {
            accept: "text/html"
          })
        );
        assert.strictEqual(cookieReturn.status, "signed-out");
        if (cookieReturn.status === "signed-out") assert.isTrue(cookieReturn.handshakeFailed);
      })
  );

  it.effect("does not restart an invalid handshake or expose its token as a reason", () =>
    Effect.gen(function* () {
      const session = yield* Session.Session;
      const url = new URL(`${PUBLIC_BASE_URL}/join`);
      url.searchParams.set(constants.QueryParameters.Handshake, "not-a-jwt-secret");
      const result = yield* session.authenticate(
        request(undefined, url.href, { accept: "text/html" })
      );
      assert.deepStrictEqual(result, {
        status: "signed-out",
        reason: "handshake-verification-failed",
        handshakeFailed: true,
        cookies: []
      });
    })
  );

  it.effect("reports SDK revocation failures without pretending sign-out succeeded", () =>
    Effect.gen(function* () {
      const session = yield* Session.Session;
      // requireId fails inside the real Backend SDK before any fetch is attempted.
      const error = yield* session.revoke("").pipe(Effect.flip);
      assert.instanceOf(error, Session.SessionError);
      assert.strictEqual(error.operation, "revoke");
      assert.instanceOf(error.cause, Error);
    })
  );
});

// Key shape and instance are independent: each shape once, and the other instance once.
for (const [instance, shape] of [
  ["test", "spki"],
  ["test", "pkcs1"],
  ["live", "spki"]
] as const) {
  it.effect(`accepts ${shape} RSA PEM and pk_${instance} keys`, () =>
    Effect.gen(function* () {
      const session = yield* Session.Session;
      assert.strictEqual(
        signedIn(yield* session.authenticate(request(signedInCookies()))).claims.sub,
        "user_dev"
      );
      assert.strictEqual(session.clerk?.frontendApiHost, FRONTEND_API_HOST);
    }).pipe(
      Effect.provide(
        configured({
          ...clerkEnv(),
          CLERK_PUBLISHABLE_KEY: publishableKey(instance),
          CLERK_SECRET_KEY: `sk_${instance}_offline`,
          CLERK_JWT_KEY: publicKey.export({ type: shape, format: "pem" }).toString()
        })
      )
    )
  );
}

it.effect(
  "accepts padded publishable keys and locally verifies the production handshake without a cleanup hop",
  () =>
    Effect.gen(function* () {
      const session = yield* Session.Session;
      const jwt = signSession();
      const cookie = `${constants.Cookies.Handshake}=${signHandshake([`__session=${jwt}; Path=/`])}`;
      const result = signedIn(yield* session.authenticate(request(cookie)));
      assert.strictEqual(result.claims.sid, "sess_offline");
      assert.deepStrictEqual(result.cookies, [`__session=${jwt}; Path=/`]);
    }).pipe(
      Effect.provide(
        configured({
          ...clerkEnv(),
          CLERK_PUBLISHABLE_KEY: `pk_live_${Buffer.from(`${FRONTEND_API_HOST}$`).toString("base64")}`,
          CLERK_SECRET_KEY: "sk_live_offline"
        })
      )
    )
);

it.effect("enforces the configured authorized origin but accepts absent azp", () =>
  Effect.gen(function* () {
    const session = yield* Session.Session;
    assert.strictEqual(
      (yield* session.authenticate(
        request(signedInCookies(signSession({ azp: "https://foreign.invalid" })))
      )).status,
      "signed-out"
    );
    assert.strictEqual(
      signedIn(
        yield* session.authenticate(request(signedInCookies(signSession({ azp: PUBLIC_BASE_URL }))))
      ).claims.sub,
      "user_dev"
    );
    assert.strictEqual(
      signedIn(yield* session.authenticate(request(signedInCookies(signSession({ azp: null })))))
        .claims.sub,
      "user_dev"
    );
    const returned = yield* session.authenticate(
      request(
        `${constants.Cookies.Handshake}=${signHandshake([
          `__session=${signSession({ azp: "https://foreign.invalid" })}; Path=/`
        ])}`,
        undefined,
        { accept: "text/html" }
      )
    );
    assert.strictEqual(returned.status, "signed-out");
    if (returned.status === "signed-out") {
      assert.isTrue(returned.handshakeFailed);
      assert.strictEqual(returned.reason, "token-invalid-authorized-parties");
    }
  }).pipe(Effect.provide(configured({ ...clerkEnv(), CLERK_AUTHORIZED_PARTIES: PUBLIC_BASE_URL })))
);

for (const missing of ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", "PATCHY_PUBLIC_BASE_URL"]) {
  it.effect(`refuses to construct without ${missing}`, () =>
    Effect.gen(function* () {
      const env = clerkEnv();
      delete env[missing];
      const error = yield* Session.Session.pipe(Effect.provide(configured(env)), Effect.flip);
      assert.include(error.message, missing);
    })
  );
}

const ecKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .publicKey.export({ type: "spki", format: "pem" })
  .toString();
for (const [setting, value] of [
  ["CLERK_PUBLISHABLE_KEY", "pk_test_not-base64"],
  ["CLERK_PUBLISHABLE_KEY", `pk_test_${Buffer.from("evil.invalid/path$").toString("base64")}`],
  ["CLERK_SECRET_KEY", "sk_live_wrongenvironment"],
  ["CLERK_SECRET_KEY", ""],
  ["CLERK_JWT_KEY", "not a PEM"],
  ["CLERK_JWT_KEY", ecKey],
  // Both settings share one origin filter; each is checked once.
  ["PATCHY_PUBLIC_BASE_URL", "https://patchy.invalid/path"],
  ["CLERK_AUTHORIZED_PARTIES", `${PUBLIC_BASE_URL},https://other.invalid`]
]) {
  it.effect(`rejects invalid ${setting} at boot (${value === ecKey ? "EC key" : value})`, () =>
    Effect.gen(function* () {
      const error = yield* Session.Session.pipe(
        Effect.provide(configured({ ...clerkEnv(), [setting!]: value! })),
        Effect.flip
      );
      assert.include(error.message, setting!);
    })
  );
}

const live = { CLERK_PUBLISHABLE_KEY: publishableKey("live"), CLERK_SECRET_KEY: "sk_live_offline" };
for (const [setting, env] of [
  [
    "CLERK_PUBLISHABLE_KEY",
    { PATCHY_ENVIRONMENT: "production", CLERK_PUBLISHABLE_KEY: publishableKey() }
  ],
  ["CLERK_SECRET_KEY", { PATCHY_ENVIRONMENT: "production", CLERK_SECRET_KEY: "sk_test_offline" }]
] as const) {
  it.effect(`refuses ${setting} unfit for production at boot`, () =>
    Effect.gen(function* () {
      const error = yield* Session.Session.pipe(
        Effect.provide(configured({ ...clerkEnv(), ...live, ...env })),
        Effect.flip
      );
      assert.include(error.message, setting);
      assert.notInclude(error.message, "sk_test_offline");
    })
  );
}

it.effect("serves Patchy Cloud's origin over HTTPS only, and development's over either", () =>
  Effect.gen(function* () {
    const served = (deployment: typeof Deployment.layerDevelopment, origin: string) =>
      Session.servedUrl.pipe(
        Effect.provide([
          ConfigProvider.layer(ConfigProvider.fromUnknown({ PATCHY_PUBLIC_BASE_URL: origin })),
          deployment
        ])
      );
    const refused = yield* served(Deployment.layerPatchyCloud, PUBLIC_BASE_URL).pipe(Effect.flip);
    assert.include(refused.message, "PATCHY_PUBLIC_BASE_URL");
    const https = "https://patchy.example";
    assert.strictEqual((yield* served(Deployment.layerPatchyCloud, https)).origin, https);
    assert.strictEqual(
      (yield* served(Deployment.layerDevelopment, PUBLIC_BASE_URL)).origin,
      PUBLIC_BASE_URL
    );
  })
);

it.effect("boots production on HTTPS with live keys, and staging with test keys", () =>
  Effect.gen(function* () {
    const https = { PATCHY_PUBLIC_BASE_URL: "https://patchy.example" };
    for (const env of [
      { ...https, ...live, PATCHY_ENVIRONMENT: "production" },
      { ...https, PATCHY_ENVIRONMENT: "staging" }
    ]) {
      const session = yield* Session.Session.pipe(
        Effect.provide(configured({ ...clerkEnv(), ...env }))
      );
      assert.strictEqual(session.publicBaseUrl, "https://patchy.example");
    }
  })
);

it.effect("allows omitted local JWT key without fetching during boot", () =>
  Effect.gen(function* () {
    const env = clerkEnv();
    delete env["CLERK_JWT_KEY"];
    const session = yield* Session.Session.pipe(Effect.provide(configured(env)));
    assert.strictEqual(
      (yield* session.authenticate(request("__clerk_db_jwt=offline-browser"))).status,
      "signed-out"
    );
  })
);

it.effect("guards redirected fetches without changing manual hops or loopback request bodies", () =>
  Effect.tryPromise({
    try: () => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      // Isolate intentional denials: every production Session test still records zero.
      const script = `
        import assert from "node:assert/strict";
        import { createServer } from "node:http";
        import { once } from "node:events";
        import { externalRequests } from ${JSON.stringify(new URL("./testing.ts", import.meta.url).href)};
        const server = createServer(async (req, res) => {
          if (req.url === "/outside") {
            res.writeHead(302, { location: "https://offline-redirect.invalid/private?secret=omitted" }).end();
          } else if (req.url === "/preserve" || req.url === "/convert") {
            res.writeHead(req.url === "/preserve" ? 307 : 303, { location: "/echo" }).end();
          } else {
            let body = "";
            for await (const chunk of req) body += chunk;
            res.end(req.method + ":" + body);
          }
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const base = "http://127.0.0.1:" + server.address().port;
        try {
          const manual = await fetch(base + "/outside", { redirect: "manual" });
          assert.equal(manual.status, 302);
          await manual.body?.cancel();
          await assert.rejects(fetch(base + "/outside", { redirect: "error" }));
          assert.deepEqual(externalRequests, []);
          assert.equal(await (await fetch(base + "/preserve", { method: "POST", body: "payload" })).text(), "POST:payload");
          assert.equal(await (await fetch(base + "/convert", { method: "POST", body: "payload" })).text(), "GET:");
          await assert.rejects(fetch(base + "/outside"), /Offline Clerk fixture refused/);
          assert.deepEqual(externalRequests, ["GET https://offline-redirect.invalid/private"]);
        } finally {
          server.closeAllConnections();
          const closed = Promise.withResolvers();
          server.close(closed.resolve);
          await closed.promise;
        }
      `;
      execFile(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script],
        { timeout: 10_000 },
        (error, _stdout, stderr) => {
          if (error) reject(new Error(stderr, { cause: error }));
          else resolve();
        }
      );
      return promise;
    },
    catch: (cause) => cause
  })
);
