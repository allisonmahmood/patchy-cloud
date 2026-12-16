import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as OAuthMetadata from "./OAuthMetadata.js";
import * as Session from "./Session.js";

const RESOURCE = [
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource"
] as const;
const SERVER = "/.well-known/oauth-authorization-server";

// The server's own fallback answers whatever the metadata routes don't.
const routes = Layer.mergeAll(
  OAuthMetadata.layer,
  HttpRouter.use((router) =>
    router.add("*", "/*", Effect.succeed(HttpServerResponse.empty({ status: 404 })))
  )
);

const DESKTOP = "https://desktop.example/client.json";

/** A session that only says whether it offers browser sign-ins; nothing here signs anyone in. */
const session = (offers: boolean) =>
  Session.Session.of({
    publicBaseUrl: "https://cloud.example",
    clerk: undefined,
    signInUrl: (path) => path,
    waitlistUrl: undefined,
    authenticate: () => Effect.die("unused"),
    isActive: () => Effect.succeed(true),
    revoke: () => Effect.void,
    signOutCookies: () => [],
    ...(offers ? { browserSignIn: () => Effect.die("unused") } : {})
  });

interface Options {
  readonly desktop?: string;
  readonly offers?: boolean;
}

/**
 * `path` answered by the metadata routes of an instance served at `base`, whose session offers
 * browser sign-ins and whose desktop client is `desktop`, unless told otherwise.
 */
const send = (base: string, path: string, init: RequestInit = {}, options: Options = {}) =>
  Effect.gen(function* () {
    const app = yield* HttpRouter.toHttpEffect(routes);
    const response = yield* app.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(new URL(path, base), init))
      )
    );
    return HttpServerResponse.toWeb(response);
  }).pipe(
    Effect.provideService(Session.Session, session(options.offers ?? true)),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          PATCHY_PUBLIC_BASE_URL: base,
          ...(options.desktop === undefined ? {} : { PATCHY_DESKTOP_CLIENT_ID: options.desktop })
        })
      )
    )
  );

it.effect("tells clients where the door's authorization lives, cacheably, to any origin", () =>
  Effect.gen(function* () {
    const base = "https://cloud.example";
    for (const path of RESOURCE) {
      const response = yield* send(base, path, { headers: { origin: "https://claude.ai" } });
      assert.strictEqual(response.status, 200, path);
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
        resource: "https://cloud.example/mcp",
        authorization_servers: ["https://cloud.example"],
        scopes_supported: ["patches"],
        bearer_methods_supported: ["header"],
        resource_name: "Patchy"
      });
      assert.strictEqual(response.headers.get("cache-control"), "public, max-age=3600");
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*");
      assert.isNull(response.headers.get("access-control-allow-credentials"));
    }
  })
);

it.effect("advertises metadata documents, auth method none, PKCE S256, one scope and iss", () =>
  Effect.gen(function* () {
    const response = yield* send("https://cloud.example", SERVER);
    assert.strictEqual(response.status, 200);
    const metadata = yield* Effect.promise(() => response.json());
    assert.deepStrictEqual(metadata, {
      issuer: "https://cloud.example",
      authorization_endpoint: "https://cloud.example/oauth/authorize",
      token_endpoint: "https://cloud.example/oauth/token",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["patches"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true
    });
    // Clients name themselves only through metadata documents.
    assert.notProperty(metadata, "registration_endpoint");
    assert.strictEqual(response.headers.get("cache-control"), "public, max-age=3600");
    assert.strictEqual(response.headers.get("access-control-allow-origin"), "*");
  })
);

it.effect("names the desktop client only where its exchange hands out a browser sign-in", () =>
  Effect.gen(function* () {
    const advertised = (options: Options) =>
      Effect.flatMap(send("https://cloud.example", SERVER, {}, options), (response) =>
        Effect.promise(() => response.json() as Promise<Record<string, unknown>>)
      ).pipe(
        Effect.map((metadata) => {
          assert.strictEqual(
            metadata.patchy_desktop_directory_supported,
            metadata.patchy_browser_sign_in_client_id === undefined ? undefined : true
          );
          return metadata.patchy_browser_sign_in_client_id;
        })
      );
    assert.strictEqual(yield* advertised({ desktop: DESKTOP }), DESKTOP);
    // A session that can't sign a browser in, an unset client and an empty one advertise nothing.
    assert.isUndefined(yield* advertised({ desktop: DESKTOP, offers: false }));
    assert.isUndefined(yield* advertised({}));
    assert.isUndefined(yield* advertised({ desktop: "" }));
    // A client id is a document's https URL, as a parser writes it; anything else stops the start.
    // Not https, not as a parser writes it, or no path: none is a client Patchy would ever load.
    for (const desktop of [
      "http://desktop.example/client.json",
      "https://Desktop.example/c",
      "https://desktop.example/"
    ]) {
      const exit = yield* Effect.exit(advertised({ desktop }));
      assert.isTrue(Exit.isFailure(exit), desktop);
    }
  })
);

it.effect("answers a preflight without credentials or auth", () =>
  Effect.gen(function* () {
    for (const path of [...RESOURCE, SERVER]) {
      const response = yield* send("https://cloud.example", path, {
        method: "OPTIONS",
        headers: {
          origin: "https://claude.ai",
          "access-control-request-method": "GET",
          "access-control-request-headers": "mcp-protocol-version"
        }
      });
      assert.strictEqual(response.status, 204, path);
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*");
      assert.strictEqual(
        response.headers.get("access-control-allow-headers"),
        "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name"
      );
      assert.strictEqual(
        response.headers.get("access-control-expose-headers"),
        "WWW-Authenticate, Retry-After"
      );
      assert.isNull(response.headers.get("access-control-allow-credentials"));
    }
  })
);

it.effect("on a dev instance, has no CORS and sends tokens to 127.0.0.1", () =>
  Effect.gen(function* () {
    for (const [base, tokenEndpoint] of [
      ["http://patchy-abc.localhost:29276", "http://127.0.0.1:29276/oauth/token"],
      ["http://localhost:29276", "http://127.0.0.1:29276/oauth/token"],
      ["http://127.0.0.1:29276", "http://127.0.0.1:29276/oauth/token"],
      ["http://[::1]:29276", "http://127.0.0.1:29276/oauth/token"]
    ] as const) {
      const server = yield* send(base, SERVER, { headers: { origin: "https://claude.ai" } });
      const metadata = yield* Effect.promise(() => server.json());
      assert.strictEqual(metadata.issuer, base);
      assert.strictEqual(metadata.authorization_endpoint, `${base}/oauth/authorize`);
      assert.strictEqual(metadata.token_endpoint, tokenEndpoint);
      assert.isNull(server.headers.get("access-control-allow-origin"));
      const resource = yield* send(base, RESOURCE[0]);
      assert.isNull(resource.headers.get("access-control-allow-origin"));
      const preflight = yield* send(base, SERVER, {
        method: "OPTIONS",
        headers: { origin: "https://claude.ai", "access-control-request-method": "GET" }
      });
      assert.isNull(preflight.headers.get("access-control-allow-origin"));
    }
  })
);
