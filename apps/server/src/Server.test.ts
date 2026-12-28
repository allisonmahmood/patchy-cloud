/**
 * The server booted whole, as `start.ts` boots it: one publish goes in through
 * the API and comes out as a served page, with the headers a socket sees.
 * What each route does is its package's test; this proves the wiring.
 */
import { readFile } from "node:fs/promises";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { PublishCreated, PublishUpdated, RuntimeStreamFrame, WIRE_VERSION } from "@patchy/api";
import { RuntimeStream } from "@patchy/runtime";
import * as Cookies from "effect/http/Cookies";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { DEV_SEED } from "@patchy/auth/seed";
import {
  copyAsset,
  fontFile,
  fonts,
  fontUrl,
  galleryPages,
  galleryPath,
  stylesAsset,
  uiAsset
} from "@patchy/core";
import {
  FRONTEND_API_HOST,
  signedInCookies,
  signHandshake,
  signSession
} from "@patchy/auth/testing";
import { withSwitcherRelay } from "@patchy/serving/shell";
import { answer, html, send, server, publish, publishBody } from "./test/server.js";

const publicBaseUrl = "https://patchy.example";
const sessionCookie = (sub: string = DEV_SEED.clerkUserId, email: string = DEV_SEED.email) =>
  signedInCookies(signSession({ sub, email, azp: publicBaseUrl }));
const signedRequest = (path: string, cookie = sessionCookie()) =>
  HttpClientRequest.get(path).pipe(HttpClientRequest.setHeader("cookie", cookie));
const attributes = (tag: string): Record<string, string> =>
  Object.fromEntries(
    [...tag.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [
      name!,
      (value ?? "")
        .replaceAll("&quot;", '"')
        .replaceAll("&#39;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&")
    ])
  );

it.effect("refuses startup without an explicit public base URL", () =>
  Effect.gen(function* () {
    const error = yield* server({ PATCHY_PUBLIC_BASE_URL: undefined }).pipe(
      Layer.build,
      Effect.scoped,
      Effect.flip
    );
    assert.strictEqual(error._tag, "ConfigError");
    assert.include(error.message, "PATCHY_PUBLIC_BASE_URL");
  })
);

it.layer(
  server({ PATCHY_PUBLIC_BASE_URL: publicBaseUrl }).pipe(
    Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
  )
)("address notice restore contract", (it) => {
  it.effect("restores retired and deleted patches through their address notice forms", () =>
    Effect.gen(function* () {
      const document = html("Restored through the address notice");
      const created = yield* publish(DEV_SEED.token, { html: document });
      assert.strictEqual(created.status, 201);
      const { patchId, address } = (yield* created.json) as { patchId: string; address: string };
      const patchPath = new URL(address).pathname;
      const cookie = sessionCookie();

      for (const state of ["retired", "deleted"] as const) {
        const request =
          state === "retired"
            ? HttpClientRequest.post(`/api/patches/${patchId}/retire`).pipe(
                HttpClientRequest.bodyJsonUnsafe({})
              )
            : HttpClientRequest.delete(`/api/patches/${patchId}`);
        const changed = yield* send(request.pipe(HttpClientRequest.bearerToken(DEV_SEED.token)));
        assert.strictEqual(changed.status, 200, state);

        const notice = yield* send(signedRequest(patchPath, cookie));
        assert.strictEqual(notice.status, 200);
        const noticeHtml = yield* notice.text;
        assert.notInclude(noticeHtml, "<iframe");
        const form = [...noticeHtml.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)].find((match) =>
          /<button\b[^>]*>\s*Restore\s*<\/button>/.test(match[2]!)
        );
        assert.isDefined(form, `${state} notice offers Restore`);
        const formAttributes = attributes(form![1]!);
        assert.strictEqual(formAttributes.method?.toLowerCase(), "post");
        assert.isString(formAttributes.action);
        const fields = new URLSearchParams();
        for (const [tag] of form![2]!.matchAll(/<input\b[^>]*>/g)) {
          const input = attributes(tag);
          if (
            input.type?.toLowerCase() === "hidden" &&
            input.name &&
            !Object.hasOwn(input, "disabled")
          ) {
            fields.append(input.name, input.value ?? "");
          }
        }

        const restored = yield* send(
          HttpClientRequest.post(formAttributes.action!).pipe(
            HttpClientRequest.setHeaders({ cookie, origin: publicBaseUrl }),
            HttpClientRequest.bodyText(fields.toString(), "application/x-www-form-urlencoded")
          )
        );
        assert.strictEqual(restored.status, 303, `${state} notice form restores the patch`);
        assert.isString(restored.headers.location);
        const card = yield* send(signedRequest(restored.headers.location!, cookie));
        assert.strictEqual(card.status, 200);
        const open = [...(yield* card.text).matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].find(
          (match) => match[2]?.replace(/<[^>]*>/g, "").trim() === "Open"
        );
        assert.isDefined(open, "the restored patch card offers Open");
        const href = attributes(open![1]!).href;
        assert.isString(href);
        const page = yield* send(signedRequest(href!, cookie));
        assert.strictEqual(page.status, 200);
        const frame = (yield* page.text).match(/<iframe\b[^>]*>/)?.[0];
        assert.isDefined(frame, "the restored patch opens its document");
        const src = attributes(frame!)["data-content-src"];
        assert.isString(src);
        assert.strictEqual(
          yield* (yield* send(signedRequest(src!, cookie))).text,
          withSwitcherRelay(document)
        );
      }
    })
  );
});

it.layer(
  server({
    PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
    PATCHY_TRUST_PROXY: "127.0.0.1"
  }).pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" })))
)("the server, booted whole", (it) => {
  it.effect("answers health and the API, uncached", () =>
    Effect.gen(function* () {
      const health = yield* send(HttpClientRequest.get("/healthz"));
      assert.deepStrictEqual(yield* answer(health), { status: 200, body: { ok: true } });
      assert.strictEqual(health.headers["cache-control"], "no-store");
      assert.strictEqual(health.headers["x-content-type-options"], "nosniff");

      const me = yield* send(
        HttpClientRequest.get("/api/me").pipe(HttpClientRequest.bearerToken(DEV_SEED.token))
      );
      assert.deepStrictEqual(yield* answer(me), {
        status: 200,
        body: {
          user: { id: DEV_SEED.userId, email: DEV_SEED.email, name: DEV_SEED.userName },
          company: {
            id: DEV_SEED.companyId,
            handle: DEV_SEED.companyHandle,
            name: DEV_SEED.companyName
          },
          role: DEV_SEED.role,
          machine: { id: DEV_SEED.tokenId, name: DEV_SEED.tokenName }
        }
      });
      assert.strictEqual(me.headers["cache-control"], "no-store");
      assert.deepStrictEqual(yield* answer(yield* send(HttpClientRequest.get("/api/me"))), {
        status: 401,
        body: { ok: false, error: "Missing or invalid API token." }
      });
    })
  );

  it.effect(
    "lets a browser keep the stylesheet and scripts a page names, and rechecks any other",
    () =>
      Effect.gen(function* () {
        for (const file of [stylesAsset, uiAsset, copyAsset]) {
          const kept = yield* send(HttpClientRequest.get(file.src));
          assert.strictEqual(kept.status, 200);
          assert.strictEqual(kept.headers["cache-control"], "public, max-age=31536000, immutable");
          assert.strictEqual(yield* kept.text, file.text);
          // A page from another release, or none, names other bytes or no bytes at all.
          for (const url of [file.path, `${file.path}?v=${"0".repeat(64)}`])
            assert.strictEqual(
              (yield* send(HttpClientRequest.get(url))).headers["cache-control"],
              "no-cache"
            );
        }
        const unchanged = yield* send(
          HttpClientRequest.get(uiAsset.path).pipe(
            HttpClientRequest.setHeader("if-none-match", `W/"${uiAsset.digest}"`)
          )
        );
        assert.strictEqual(unchanged.status, 304);
        // One tag for every coding, so a cache is still told to keep them apart.
        assert.strictEqual(unchanged.headers.vary, "Accept-Encoding");
        assert.strictEqual(yield* unchanged.text, "");
      })
  );

  it.effect("serves the enhancer to anyone, and no /~ui gallery without dev personas", () =>
    Effect.gen(function* () {
      const script = yield* send(HttpClientRequest.get(uiAsset.path));
      assert.strictEqual(script.status, 200);
      assert.strictEqual(script.headers["content-type"], "text/javascript");
      assert.isUndefined(script.headers["set-cookie"]);
      assert.strictEqual(yield* script.text, uiAsset.text);
      // A production server has no personas, so it has no gallery either: its paths are the 404.
      for (const page of galleryPages) {
        const path = page === "" ? galleryPath : `${galleryPath}/${page}`;
        assert.strictEqual((yield* send(HttpClientRequest.get(path))).status, 404, path);
      }
    })
  );

  it.effect("serves the app's fonts to anyone, for good, without a cookie", () =>
    Effect.gen(function* () {
      // A signed-out page names the text face and may load it.
      const door = yield* send(HttpClientRequest.get("/nothing-here"));
      assert.strictEqual(door.status, 404);
      assert.include(door.headers["content-security-policy"]!, "font-src 'self'");
      assert.include(
        yield* door.text,
        `<link rel="preload" href="${fontUrl(fonts[0])}" as="font" type="font/woff2" crossorigin>`
      );
      for (const font of fonts) {
        const bytes = new Uint8Array(yield* Effect.promise(() => readFile(fontFile(font))));
        const get = yield* send(HttpClientRequest.get(fontUrl(font)));
        assert.strictEqual(get.status, 200, font.file);
        assert.strictEqual(get.headers["content-type"], "font/woff2");
        assert.strictEqual(get.headers["cache-control"], "public, max-age=31536000, immutable");
        assert.strictEqual(get.headers["x-content-type-options"], "nosniff");
        assert.isUndefined(get.headers["set-cookie"]);
        assert.deepStrictEqual(new Uint8Array(yield* get.arrayBuffer), bytes);
        const head = yield* send(HttpClientRequest.head(fontUrl(font)));
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers["content-type"], "font/woff2");
        assert.strictEqual(head.headers["cache-control"], get.headers["cache-control"]);
        assert.isUndefined(head.headers["set-cookie"]);
        assert.strictEqual(yield* head.text, "");
      }
      // Only the release's own bytes have a URL.
      const stale = fontUrl(fonts[0]).replace(/-[0-9a-f]{16}\.woff2$/, "-0000000000000000.woff2");
      assert.strictEqual((yield* send(HttpClientRequest.get(stale))).status, 404);
    })
  );

  it.effect("serves the authorization metadata ahead of patch addresses, cacheable and open", () =>
    Effect.gen(function* () {
      for (const [path, field] of [
        ["/.well-known/oauth-protected-resource/mcp", "resource"],
        ["/.well-known/oauth-authorization-server", "issuer"]
      ] as const) {
        const response = yield* send(HttpClientRequest.get(path));
        const { status, body } = yield* answer(response);
        assert.strictEqual(status, 200, path);
        assert.property(body, field, path);
        assert.strictEqual(response.headers["cache-control"], "public, max-age=3600", path);
        assert.strictEqual(response.headers["access-control-allow-origin"], "*", path);
      }
    })
  );

  it.effect(
    "opens the portal at the root and keeps its signed-out door separate from the fallback",
    () =>
      Effect.gen(function* () {
        const created = yield* publish(DEV_SEED.token, { html: html("Landing document") });
        const { name } = (yield* created.json) as { name: string };
        for (const request of [
          HttpClientRequest.get("/"),
          HttpClientRequest.get("/").pipe(HttpClientRequest.bearerToken(DEV_SEED.token))
        ]) {
          const door = yield* send(request);
          assert.strictEqual(door.status, 401);
          assert.strictEqual(door.headers["cache-control"], "private, no-store");
          assert.strictEqual(door.headers["content-type"], "text/html");
          assert.isUndefined(door.headers.location);
          assert.isUndefined(door.headers["www-authenticate"]);
          assert.strictEqual(
            new URL(door.headers["x-patchy-sign-in-url"]!).searchParams.get("redirect_url"),
            `${publicBaseUrl}/`
          );
          const body = yield* door.text;
          assert.strictEqual(body.match(/<a\b/g)?.length, 2, "only Sign in and Join the waitlist");
          assert.notInclude(body, `/patches/${name}`);
        }
        const portal = yield* send(signedRequest("/"));
        assert.strictEqual(portal.status, 200);
        assert.strictEqual(portal.headers["cache-control"], "private, no-store");
        assert.isUndefined(portal.headers["x-patchy-sign-in-url"]);
        const body = yield* portal.text;
        assert.include(body, `href="/patches/${name}"`);
        assert.include(body, 'href="/settings/people"');
        assert.include(body, 'action="/logout"');
        assert.notInclude(body, "<iframe");

        // People counts the patch just published among its owner's live ones.
        const sql = yield* SqlClient.SqlClient;
        const [live] = yield* sql<{ count: number }>`
          SELECT count(*)::int AS count FROM patches WHERE owner_user_id = ${DEV_SEED.userId}
            AND retired_at IS NULL AND deleted_at IS NULL AND disabled_at IS NULL`;
        assert.isAbove(live?.count ?? 0, 0);
        const company = yield* send(signedRequest("/settings/people"));
        assert.strictEqual(company.status, 200);
        const owned = (yield* company.text).match(
          new RegExp(
            `${DEV_SEED.email}[\\s\\S]*?</td><td class="hide-sm">(?:Admin|Member)</td><td class="r hide-sm">(\\d+)</td>`
          )
        )?.[1];
        assert.strictEqual(Number(owned), live?.count);

        for (const headers of [{}, { cookie: sessionCookie() }]) {
          const head = yield* send(
            HttpClientRequest.head("/").pipe(HttpClientRequest.setHeaders(headers))
          );
          assert.strictEqual(head.status, "cookie" in headers ? 200 : 401);
          assert.strictEqual(head.headers["cache-control"], "private, no-store");
          assert.strictEqual(yield* head.text, "");
          for (const request of [
            HttpClientRequest.get("/not-a-route"),
            HttpClientRequest.post("/"),
            HttpClientRequest.post("/not/a/route")
          ]) {
            const missing = yield* send(request.pipe(HttpClientRequest.setHeaders(headers)));
            assert.strictEqual(missing.status, 404, `${request.method} ${request.url}`);
            assert.strictEqual(missing.headers["content-type"], "text/html");
            assert.isUndefined(missing.headers["x-patchy-sign-in-url"]);
            assert.notInclude(yield* missing.text, `/patches/${name}`);
          }
        }
      })
  );

  it.effect("publishes through the API and serves the page, attributed through the proxy", () =>
    Effect.gen(function* () {
      const created = yield* send(
        HttpClientRequest.post("/api/publish").pipe(
          HttpClientRequest.bearerToken(DEV_SEED.token),
          HttpClientRequest.setHeader("x-forwarded-for", "203.0.113.9, 198.51.100.7"),
          HttpClientRequest.bodyJsonUnsafe(publishBody({ html: html("Booted"), scope: "public" }))
        )
      );
      const body = (yield* created.json) as {
        patchId: string;
        name: string;
        address: string;
        publicUrl: string;
      };
      assert.strictEqual(created.status, 201);
      assert.strictEqual(body.address, `${publicBaseUrl}/${DEV_SEED.companyHandle}/${body.name}`);
      assert.strictEqual(body.publicUrl, body.address);
      const patchPath = new URL(body.address).pathname;
      const sql = yield* SqlClient.SqlClient;

      for (const path of [patchPath, `${patchPath}/~v/1`]) {
        const page = yield* send(HttpClientRequest.get(path));
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.headers["x-robots-tag"], "noindex");
        assert.strictEqual(page.headers["cache-control"], "public, max-age=60");
        const content = yield* page.text;
        assert.include(content, "Booted");
        // A public shell loads the broker and nothing else.
        assert.deepStrictEqual(
          [...content.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(
            ([, src]) => src!.split("?")[0]
          ),
          ["/~shell/broker.js"]
        );
        assert.notInclude(page.headers["content-security-policy"]!, FRONTEND_API_HOST);

        const head = yield* send(HttpClientRequest.head(path));
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers["cache-control"], page.headers["cache-control"]);
        assert.strictEqual(
          head.headers["content-security-policy"],
          page.headers["content-security-policy"]
        );
        assert.strictEqual(yield* head.text, "");
      }

      // The socket is the trusted proxy, so the rightmost address it did not
      // add is the client's — and that is what the version records.
      const rows = yield* sql<{ source_ip: string }>`
        SELECT source_ip FROM patch_versions WHERE patch_id = ${body.patchId}`;
      assert.deepStrictEqual(rows, [{ source_ip: "198.51.100.7" }]);

      // A direct request records the socket's own address, whatever it claims.
      const direct = yield* publish(DEV_SEED.token, { html: html("Direct") });
      assert.strictEqual(direct.status, 201);
      const directBody = (yield* direct.json) as { patchId: string };
      const [second] = yield* sql<{ source_ip: string }>`
          SELECT source_ip FROM patch_versions WHERE patch_id = ${directBody.patchId}`;
      // Dual-stack in the test; the address family is the socket's business.
      assert.match(second?.source_ip ?? "", /(^|:)127\.0\.0\.1$/);
    })
  );

  it.effect("bounds sharing bodies before changing a company patch's scope", () =>
    Effect.gen(function* () {
      const created = yield* publish(DEV_SEED.token, { html: html("Bounded sharing secret") });
      const { patchId, address } = (yield* created.json) as { patchId: string; address: string };
      const patchPath = new URL(address).pathname;
      const share = HttpClientRequest.post(`/api/patches/${patchId}/share`).pipe(
        HttpClientRequest.bearerToken(DEV_SEED.token)
      );
      const padded = JSON.stringify({ scope: "public", padding: "x".repeat(2 * 1024 * 1024) });

      for (const [request, status] of [
        [share.pipe(HttpClientRequest.bodyText(padded, "application/json")), 413],
        // An undeclared body that crosses the cap stops being read and answers as malformed.
        [
          share.pipe(
            HttpClientRequest.bodyStream(Stream.succeed(new TextEncoder().encode(padded)), {
              contentType: "application/json"
            })
          ),
          400
        ]
      ] as const) {
        const response = yield* send(request);
        assert.strictEqual(response.status, status);
        expect(yield* response.json).toEqual({ ok: false, error: expect.any(String) });
        for (const path of [patchPath, `${patchPath}/~v/1`]) {
          const page = yield* send(HttpClientRequest.get(path));
          assert.strictEqual(page.status, 401);
          assert.notInclude(yield* page.text, "Bounded sharing secret");
        }
      }

      const shared = yield* send(share.pipe(HttpClientRequest.bodyJsonUnsafe({ scope: "public" })));
      assert.deepStrictEqual(yield* answer(shared), {
        status: 200,
        body: {
          ok: true,
          patchId,
          scope: "public",
          audience: { kind: "public" },
          publicUrl: address
        }
      });
      const page = yield* send(HttpClientRequest.get(patchPath));
      assert.strictEqual(page.status, 200);
      assert.include(yield* page.text, "Bounded sharing secret");
    })
  );

  it.effect("keeps company pages behind the same door and returns from the sign-in handshake", () =>
    Effect.gen(function* () {
      const created = yield* publish(DEV_SEED.token, { html: html("Company secret") });
      const { address } = (yield* created.json) as { address: string };
      const patchPath = new URL(address).pathname;
      for (const path of [patchPath, `${patchPath}/~v/1`]) {
        const door = yield* send(HttpClientRequest.get(path));
        assert.strictEqual(door.status, 401);
        assert.strictEqual(door.headers["cache-control"], "private, no-store");
        assert.strictEqual(door.headers["content-type"], "text/html");
        assert.isUndefined(door.headers.location);
        assert.isUndefined(door.headers["www-authenticate"]);
        const signInUrl = new URL(door.headers["x-patchy-sign-in-url"]!);
        assert.strictEqual(signInUrl.searchParams.get("redirect_url"), `${publicBaseUrl}${path}`);
        const body = yield* door.text;
        assert.strictEqual(body.match(/<a\b/g)?.length, 2, "only Sign in and Join the waitlist");
        assert.notInclude(body, "Company secret");
        assert.notInclude(body, "<iframe");
        const login = yield* send(
          HttpClientRequest.get(`/login?return=${encodeURIComponent(path)}`)
        );
        assert.strictEqual(yield* login.text, body, "the door and /login share one renderer");

        const bearer = yield* send(
          HttpClientRequest.get(path).pipe(HttpClientRequest.bearerToken(DEV_SEED.token))
        );
        assert.strictEqual(bearer.status, 401);
        assert.strictEqual(yield* bearer.text, body, "a machine token cannot open a company page");
        const head = yield* send(HttpClientRequest.head(path));
        assert.strictEqual(head.status, 401);
        assert.strictEqual(head.headers["cache-control"], "private, no-store");
        assert.strictEqual(
          head.headers["x-patchy-sign-in-url"],
          door.headers["x-patchy-sign-in-url"]
        );
        assert.strictEqual(yield* head.text, "");
      }

      const directives = sessionCookie()
        .split("; ")
        .map((value) => `${value}; Path=/; SameSite=Lax`);
      const handshake = yield* send(
        HttpClientRequest.get(
          `${patchPath}?__clerk_handshake=${encodeURIComponent(signHandshake(directives))}`
        )
      );
      assert.strictEqual(handshake.status, 307);
      assert.strictEqual(handshake.headers["cache-control"], "private, no-store");
      const target = new URL(handshake.headers.location!, publicBaseUrl);
      assert.strictEqual(`${target.pathname}${target.search}`, patchPath);
      const cookie = Cookies.toCookieHeader(handshake.cookies);
      for (const path of [patchPath, `${patchPath}/~v/1`]) {
        const page = yield* send(signedRequest(path, cookie));
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.headers["cache-control"], "private, no-store");
        const body = yield* page.text;
        assert.include(body, "Company secret");
        assert.include(body, 'sandbox="allow-scripts allow-modals"');
        assert.include(
          body,
          `https://${FRONTEND_API_HOST}/npm/@clerk/clerk-js@5/dist/clerk.headless.browser.js`
        );
        assert.include(body, 'src="/auth/session.js"');
        const csp = page.headers["content-security-policy"]!;
        assert.include(csp, `https://${FRONTEND_API_HOST}`);
        assert.notInclude(
          csp.split("; ").find((directive) => directive.startsWith("script-src"))!,
          "'unsafe-inline'"
        );

        const head = yield* send(
          HttpClientRequest.head(path).pipe(HttpClientRequest.setHeader("cookie", cookie))
        );
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers["cache-control"], "private, no-store");
        assert.strictEqual(yield* head.text, "");
      }
      // The same browser session opens another company patch without visiting sign-in again.
      const second = yield* publish(DEV_SEED.token, { html: html("Colleague link") });
      const secondPatch = (yield* second.json) as { address: string };
      assert.strictEqual(
        (yield* send(signedRequest(new URL(secondPatch.address).pathname, cookie))).status,
        200
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
        VALUES ('usr_socket_colleague', 'user_socket_colleague', ${DEV_SEED.companyId},
          'colleague@example.com', 'Colleague', 'member')`;
      const colleague = yield* send(
        signedRequest(patchPath, sessionCookie("user_socket_colleague", "colleague@example.com"))
      );
      assert.strictEqual(colleague.status, 200);
      assert.include(yield* colleague.text, "Company secret");
    })
  );

  it.effect("conceals company patches at PostgreSQL version boundaries", () =>
    Effect.gen(function* () {
      const created = yield* publish(DEV_SEED.token, { html: html("Version boundary secret") });
      const { patchId, address } = (yield* created.json) as { patchId: string; address: string };
      const patchPath = new URL(address).pathname;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO companies (id, handle, name)
        VALUES ('cmp_version_foreign', 'version-foreign', 'Foreign')`;
      yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
        VALUES ('usr_version_foreign', 'user_version_foreign', 'cmp_version_foreign',
          'version-foreign@example.com', 'Foreign', 'member')`;
      yield* sql`UPDATE patch_versions SET version_number = 2147483647 WHERE patch_id = ${patchId}`;
      const foreignCookie = sessionCookie("user_version_foreign", "version-foreign@example.com");
      for (const version of ["2147483647", "2147483648", "9007199254740993"]) {
        const path = `${patchPath}/~v/${version}`;
        const missingPath = `/${DEV_SEED.companyHandle}/missing12345/~v/${version}`;
        const door = yield* send(HttpClientRequest.get(path));
        const missingDoor = yield* send(HttpClientRequest.get(missingPath));
        assert.strictEqual(door.status, version === "2147483647" ? 401 : 404);
        assert.strictEqual(missingDoor.status, 404);
        assert.strictEqual(door.headers["cache-control"], "private, no-store");
        assert.strictEqual(missingDoor.headers["cache-control"], "private, no-store");
        assert.notInclude(yield* door.text, "Version boundary secret");
        assert.notInclude(yield* missingDoor.text, "Version boundary secret");
        const foreign = yield* send(signedRequest(path, foreignCookie));
        const missing = yield* send(signedRequest(missingPath, foreignCookie));
        assert.strictEqual(foreign.status, 404);
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(foreign.headers["cache-control"], "private, no-store");
        assert.strictEqual(yield* foreign.text, yield* missing.text);
        assert.deepStrictEqual(
          Object.fromEntries(Object.entries(foreign.headers).filter(([name]) => name !== "date")),
          Object.fromEntries(Object.entries(missing.headers).filter(([name]) => name !== "date"))
        );
      }
      const lastValid = yield* send(signedRequest(`${patchPath}/~v/2147483647`));
      assert.strictEqual(lastValid.status, 200);
      assert.include(yield* lastValid.text, "Version boundary secret");
      assert.strictEqual((yield* send(signedRequest(`${patchPath}/~v/2147483648`))).status, 404);
    })
  );

  it.effect(
    "completes a public patch's handshake into the page with its member's switcher, cached for no one",
    () =>
      Effect.gen(function* () {
        const created = yield* publish(DEV_SEED.token, {
          html: html("Public handshake"),
          scope: "public"
        });
        const { address } = (yield* created.json) as { address: string };
        const patchPath = new URL(address).pathname;
        const privatePublish = yield* publish(DEV_SEED.token, {
          html: html("Signed-in destination")
        });
        const privatePatch = (yield* privatePublish.json) as { address: string };
        const scripts = (body: string) =>
          [...body.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(([, src]) => src!.split("?")[0]);
        for (const path of [patchPath, `${patchPath}/~v/1`]) {
          const target = `${path}?view=chart`;
          const directives = sessionCookie()
            .split("; ")
            .map((value) => `${value}; Path=/; SameSite=Lax`);
          const response = yield* send(
            HttpClientRequest.get(
              `${target}&__clerk_handshake=${encodeURIComponent(signHandshake(directives))}`
            )
          );
          assert.strictEqual(response.status, 307);
          assert.strictEqual(response.headers["cache-control"], "private, no-store");
          assert.strictEqual(response.headers.location, `${publicBaseUrl}${target}`);
          const cookie = Cookies.toCookieHeader(response.cookies);
          // The patch's own member gets the public page with their switcher, then the session,
          // on top; its frame stays public.
          const page = yield* send(signedRequest(target, cookie));
          assert.strictEqual(page.status, 200);
          assert.strictEqual(page.headers["cache-control"], "private, no-store");
          const body = yield* page.text;
          assert.include(body, 'data-scope="public"');
          assert.deepStrictEqual(scripts(body), [
            "/~shell/switcher.js",
            `https://${FRONTEND_API_HOST}/npm/@clerk/clerk-js@5/dist/clerk.headless.browser.js`,
            "/auth/session.js",
            "/~shell/broker.js"
          ]);
          const companyPage = yield* send(
            signedRequest(new URL(privatePatch.address).pathname, cookie)
          );
          assert.strictEqual(
            companyPage.status,
            200,
            "the completed handshake must establish the session"
          );
          assert.include(yield* companyPage.text, "Signed-in destination");

          // The cacheable page is everyone else's: it loads the broker, never the session. A
          // browser Clerk hasn't met is never sent to meet it.
          const anyone = yield* send(
            HttpClientRequest.get(target).pipe(HttpClientRequest.setHeader("accept", "text/html"))
          );
          assert.strictEqual(anyone.status, 200);
          assert.strictEqual(anyone.headers["cache-control"], "public, max-age=60");
          assert.strictEqual(anyone.headers.vary, "Cookie, Accept-Encoding");
          assert.deepStrictEqual(Cookies.toSetCookieHeaders(anyone.cookies), []);
          assert.deepStrictEqual(scripts(yield* anyone.text), ["/~shell/broker.js"]);

          // A browser whose session lapsed goes through Clerk's handshake to be known again.
          const cold = yield* send(
            signedRequest(
              path,
              signedInCookies(signSession({ azp: publicBaseUrl, iat: 1, nbf: 1, exp: 2 }))
            ).pipe(HttpClientRequest.setHeader("accept", "text/html"))
          );
          assert.strictEqual(cold.status, 307);
          assert.strictEqual(cold.headers["cache-control"], "private, no-store");
          assert.strictEqual(new URL(cold.headers.location!).host, FRONTEND_API_HOST);
        }
      })
  );

  // What each refusal answers is serving's (Pages.test); this proves the composed
  // server counts none of them as a visit and that HEAD follows GET admission.
  it.effect("counts no visit for a refused page request, and HEAD follows GET admission", () =>
    Effect.gen(function* () {
      const created = yield* publish(DEV_SEED.token, { html: html("Restricted content") });
      assert.strictEqual(created.status, 201);
      const { patchId, address } = (yield* created.json) as { patchId: string; address: string };
      const addressPath = new URL(address).pathname;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO companies (id, handle, name) VALUES ('cmp_socket_foreign', 'socket-foreign', 'Foreign')`;
      yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
        VALUES ('usr_socket_foreign', 'user_socket_foreign', 'cmp_socket_foreign', 'foreign@example.com', 'Foreign', 'member'),
          ('usr_socket_inactive', 'user_socket_inactive', ${DEV_SEED.companyId}, 'inactive@example.com', 'Inactive', 'member')`;
      yield* sql`UPDATE users SET deactivated_at = now() WHERE id = 'usr_socket_inactive'`;
      const foreignCookie = sessionCookie("user_socket_foreign", "foreign@example.com");
      const inactiveCookie = sessionCookie("user_socket_inactive", "inactive@example.com");
      const unenrolledCookie = sessionCookie("user_socket_unenrolled", "unenrolled@example.com");
      const [before] = yield* sql`SELECT visit_count FROM patches WHERE id = ${patchId}`;
      for (const path of [addressPath, `${addressPath}/~v/1`]) {
        assert.strictEqual((yield* send(signedRequest(path, foreignCookie))).status, 404);
        const head = yield* send(
          HttpClientRequest.head(path).pipe(HttpClientRequest.setHeader("cookie", foreignCookie))
        );
        assert.strictEqual(head.status, 404);
        assert.strictEqual(head.headers["cache-control"], "private, no-store");
        assert.strictEqual(yield* head.text, "");
        assert.strictEqual((yield* send(HttpClientRequest.get(path))).status, 401);
        assert.strictEqual((yield* send(signedRequest(path, unenrolledCookie))).status, 303);
        assert.strictEqual((yield* send(signedRequest(path, inactiveCookie))).status, 403);
      }
      const [after] = yield* sql`SELECT visit_count FROM patches WHERE id = ${patchId}`;
      assert.deepStrictEqual(after, before, "refused requests must not count as visits");
      for (const path of ["/healthz", "/login", "/auth/session.js", "/not-a-route"]) {
        const get = yield* send(HttpClientRequest.get(path));
        const head = yield* send(HttpClientRequest.head(path));
        assert.strictEqual(head.status, get.status, `HEAD ${path} follows GET admission`);
        assert.strictEqual(head.headers["content-type"], get.headers["content-type"]);
        assert.strictEqual(yield* head.text, "");
      }
    })
  );
});

const decodeCreated = Schema.decodeUnknownSync(PublishCreated);
const decodeUpdated = Schema.decodeUnknownSync(PublishUpdated);
const decodeStreamFrame = Schema.decodeUnknownSync(Schema.fromJsonString(RuntimeStreamFrame));
it.layer(server())("runtime over the real server and Patches resolver", (it) => {
  it.effect("binds exact versions and rechecks sharing without passing the bearer API guard", () =>
    Effect.gen(function* () {
      const created = decodeCreated(
        yield* (yield* publish(DEV_SEED.token, {
          html: html("Runtime version one"),
          scope: "public"
        })).json
      );
      const call = (versionId: string, cookie?: string, op = "me") =>
        send(
          HttpClientRequest.post("/api/runtime/call").pipe(
            HttpClientRequest.setHeaders({
              "x-patchy-wire": String(WIRE_VERSION),
              "x-patchy-principal": "null",
              ...(cookie === undefined ? {} : { cookie })
            }),
            HttpClientRequest.bodyJsonUnsafe({
              patchId: created.patchId,
              versionId,
              wire: WIRE_VERSION,
              principal: null,
              op,
              args: {}
            })
          )
        );
      assert.deepStrictEqual(yield* answer(yield* call(created.versionId)), {
        status: 200,
        body: { ok: true, value: null }
      });
      const updated = decodeUpdated(
        yield* (yield* publish(DEV_SEED.token, {
          html: html("Runtime version two"),
          patchId: created.patchId
        })).json
      );
      assert.include(yield* (yield* call(created.versionId)).json, { code: "session_expired" });
      const historical = yield* call(created.versionId, sessionCookie());
      assert.strictEqual(historical.status, 200);
      assert.deepInclude(yield* historical.json, {
        ok: true,
        value: {
          user: { id: DEV_SEED.userId, name: DEV_SEED.userName, email: DEV_SEED.email },
          company: {
            id: DEV_SEED.companyId,
            handle: DEV_SEED.companyHandle,
            name: DEV_SEED.companyName
          },
          admin: true
        }
      });
      assert.include(yield* (yield* call(updated.versionId, sessionCookie(), "tables.get")).json, {
        code: "not_available_on_public"
      });
      const other = decodeCreated(
        yield* (yield* publish(DEV_SEED.token, { html: html("Other runtime patch") })).json
      );
      assert.include(yield* (yield* call(other.versionId, sessionCookie())).json, {
        code: "access_denied"
      });
      yield* send(
        HttpClientRequest.post(`/api/patches/${created.patchId}/share`).pipe(
          HttpClientRequest.bearerToken(DEV_SEED.token),
          HttpClientRequest.bodyJsonUnsafe({ scope: "company" })
        )
      );
      assert.include(yield* (yield* call(updated.versionId)).json, { code: "session_expired" });
      const oversized = yield* send(
        HttpClientRequest.post("/api/runtime/call").pipe(
          HttpClientRequest.setHeaders({ "x-patchy-wire": "1", "x-patchy-principal": "null" }),
          HttpClientRequest.bodyStream(
            Stream.succeed(
              new TextEncoder().encode(
                JSON.stringify({
                  patchId: created.patchId,
                  versionId: updated.versionId,
                  principal: null,
                  wire: 1,
                  op: "me",
                  args: { padding: "x".repeat(70 * 1024) }
                })
              )
            ),
            { contentType: "application/json" }
          )
        )
      );
      assert.strictEqual(oversized.status, 413);
      assert.include(yield* oversized.json, { code: "too_large" });
    })
  );

  it.effect("re-admits a shared company document and ends its SSE on retirement", () =>
    Effect.gen(function* () {
      const created = decodeCreated(
        yield* (yield* publish(DEV_SEED.token, { html: html("Socket stream lifecycle") })).json
      );
      const query = new URLSearchParams({
        patchId: created.patchId,
        versionId: created.versionId,
        documentId: "socket_stream_document"
      });
      const streamRequest = HttpClientRequest.get(`/api/runtime/stream?${query}`).pipe(
        HttpClientRequest.setHeaders({
          "x-patchy-wire": String(WIRE_VERSION),
          "x-patchy-principal": JSON.stringify({ userId: DEV_SEED.userId }),
          "sec-fetch-site": "same-origin"
        })
      );
      const refused = yield* send(streamRequest);
      assert.strictEqual(refused.status, 401);
      assert.include(yield* refused.json, { code: "session_expired" });
      const response = yield* send(
        streamRequest.pipe(HttpClientRequest.setHeader("cookie", signedInCookies()))
      );
      assert.strictEqual(response.status, 200);
      assert.include(response.headers["content-type"], "text/event-stream");
      assert.include(response.headers["cache-control"], "no-store");
      const frames = yield* Queue.unbounded<RuntimeStreamFrame>();
      const receiving = yield* response.stream.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter((line) => line.startsWith("data: ")),
        Stream.map((line) => decodeStreamFrame(line.slice(6))),
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped
      );
      const hello = yield* Queue.take(frames);
      assert.strictEqual(hello.type, "hello");
      if (hello.type !== "hello") return;
      assert.deepStrictEqual(yield* Queue.take(frames), {
        type: "served",
        versionId: created.versionId,
        tier: 1
      });
      const shared = yield* send(
        HttpClientRequest.post(`/api/patches/${created.patchId}/share`).pipe(
          HttpClientRequest.bearerToken(DEV_SEED.token),
          HttpClientRequest.bodyJsonUnsafe({ scope: "public" })
        )
      );
      assert.strictEqual(shared.status, 200);
      const resumed = yield* send(
        streamRequest.pipe(
          HttpClientRequest.setHeaders({
            cookie: signedInCookies(),
            "x-patchy-generation": hello.generation
          })
        )
      );
      assert.strictEqual(resumed.status, 200);
      assert.deepStrictEqual(yield* Queue.take(frames), { type: "closed", reason: "replaced" });
      yield* Fiber.join(receiving);
      const resumedFrames = yield* Queue.unbounded<RuntimeStreamFrame>();
      const resumedReceiving = yield* resumed.stream.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter((line) => line.startsWith("data: ")),
        Stream.map((line) => decodeStreamFrame(line.slice(6))),
        Stream.runForEach((frame) => Queue.offer(resumedFrames, frame)),
        Effect.forkScoped
      );
      assert.strictEqual((yield* Queue.take(resumedFrames)).type, "hello");
      assert.deepStrictEqual(yield* Queue.take(resumedFrames), {
        type: "served",
        versionId: created.versionId,
        tier: 1
      });
      const retired = yield* send(
        HttpClientRequest.post(`/api/patches/${created.patchId}/retire`).pipe(
          HttpClientRequest.bearerToken(DEV_SEED.token),
          HttpClientRequest.bodyJsonUnsafe({})
        )
      );
      assert.strictEqual(retired.status, 200);
      assert.deepStrictEqual(yield* Queue.take(resumedFrames), { type: "access_denied" });
      yield* Fiber.join(resumedReceiving);
      const streams = yield* RuntimeStream.RuntimeStream;
      assert.strictEqual(yield* streams.connected(DEV_SEED.companyId, created.patchId), 0);
    }).pipe(Effect.scoped)
  );
});

it.layer(
  // Personas sign anyone in, so they run only on a loopback origin.
  server({
    PATCHY_PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    PATCHY_DEV_PERSONAS_SECRET: "gallery",
    NODE_ENV: "test"
  })
)("the server with dev personas", (it) => {
  it.effect(
    "serves the /~ui gallery and its template pages, signed out, under the page policy",
    () =>
      Effect.gen(function* () {
        for (const page of galleryPages) {
          const path = page === "" ? galleryPath : `${galleryPath}/${page}`;
          const response = yield* send(HttpClientRequest.get(path));
          assert.strictEqual(response.status, 200, path);
          assert.include(response.headers["content-security-policy"]!, "script-src 'self'");
          assert.include(yield* response.text, `<script defer src="${uiAsset.src}"></script>`);
        }
      })
  );
});
