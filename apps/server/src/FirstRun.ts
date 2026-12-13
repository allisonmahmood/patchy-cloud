/**
 * First-run setup's gate. An instance that holds one company (`Deployment.holdsManyCompanies`
 * answers no) makes that company at `/setup`, and until it exists only what setup needs and what
 * is harmless and public go on: the health routes, `/setup` and the assets its page loads, the
 * installer and release discovery, with the SDK tarball the installer fetches. Everything else
 * writes nothing: a page leads to `/setup`, whose page says where its link is, and an API, MCP or
 * OAuth request gets one refusal saying the instance isn't set up yet, in that surface's own
 * shape, whatever its method.
 *
 * The gate runs ahead of the router, so it reads a request as the router will: what passes, and
 * each surface, is routes on Effect's own matcher, under its default rules, which the server
 * keeps. A path is the route it reaches whatever its letter case, trailing slash, repeated
 * slashes or escapes, up to its first `;`, with dot segments left as they are, so no spelling of
 * a path passes as one route and reaches another. What passes is exact routes with their
 * methods, never a prefix.
 *
 * The health routes are decided first, without the database. When the gate can't tell whether
 * the company exists, everything else is answered 503, never let through, but for a link's own
 * page opened with its secret (`links`). That page answers it as it always does: it moves off the
 * secret's address and ends any earlier ticket before it draws anything, where the gate's 503
 * would be drawn at the address that holds the secret.
 *
 * The page itself is the self-hosted entrypoint's (`SetupPage.ts`), which alone loads
 * better-auth; this gate is all Patchy Cloud and development build, and they pass straight
 * through it, with no query of their own.
 */
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as FindMyWay from "effect/http/FindMyWay";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { PATCHY_SETUP_HEADER } from "@patchy/api";
import { unavailableDoor } from "@patchy/auth";
import { Companies, InviteLinks, ResetLinks } from "@patchy/companies";
import { copyScriptPath, Deployment, fontUrl, servedFonts, uiScriptPath } from "@patchy/core";
import { SdkApi } from "@patchy/sdk";

/** Where first-run setup's page answers. */
export const path = "/setup";

/**
 * The routes that go on: the health routes always, and before setup only setup's own and what is
 * harmless and public. A request no route here covers, or one the router couldn't read, goes on
 * only once the company exists.
 */
const passes = FindMyWay.make<"always" | "before setup">();
const reads = ["GET", "HEAD"];
for (const route of ["/healthz", "/healthz/deep"] as const) passes.on(reads, route, "always");
passes.on([...reads, "POST"], path, "before setup");
// The installer, release discovery and the SDK tarball the installer fetches, and the scripts
// and fonts setup's pages load.
for (const route of [
  "/install.mjs",
  "/api/release",
  SdkApi.tarballRoute,
  copyScriptPath,
  uiScriptPath,
  ...servedFonts.map(fontUrl)
] as const)
  passes.on(reads, route, "before setup");

/** The surfaces whose refusals have a shape of their own, whatever the method; the rest are pages. */
const surfaces = FindMyWay.make<"api" | "mcp" | "oauth">();
for (const route of ["/api", "/api/*"] as const) surfaces.all(route, "api");
for (const route of ["/mcp", "/mcp/*"] as const) surfaces.all(route, "mcp");
for (const route of ["/oauth/*", "/.well-known/*"] as const) surfaces.all(route, "oauth");

/**
 * The pages a link opens, whose address holds the link's secret until the page moves off it:
 * first-run setup's `code`, and an invite or reset link's `token`.
 */
const links = FindMyWay.make<"code" | "token">();
links.on(reads, path, "code");
for (const route of [InviteLinks.path, ResetLinks.path] as const) links.on(reads, route, "token");

/**
 * A request's query. The gate and the link pages all read it here, so they can't differ over
 * what a request asked with; a target no address can be read from asks with nothing.
 */
export const queryOf = (url: string) => {
  try {
    return new URL(url, "http://patchy.invalid").searchParams;
  } catch {
    return new URLSearchParams();
  }
};

const notSetUp = "This Patchy isn't set up yet.";

/**
 * The gate's answer for a request it stops, before setup or when it can't tell, by surface. The
 * API refuses as `{ ok: false, error }`; Patchy MCP's door refuses before a message in an OAuth
 * resource server's words, `{ error, error_description }`, as the OAuth endpoints do.
 */
const refusal = (surface: "api" | "mcp" | "oauth" | "page", unknown: boolean) => {
  const json = (body: object) =>
    HttpServerResponse.jsonUnsafe(body, {
      status: 503,
      headers: {
        "cache-control": "no-store",
        ...(!unknown && surface === "api" ? { [PATCHY_SETUP_HEADER]: "required" } : {})
      }
    });
  switch (surface) {
    case "page":
      return unknown
        ? unavailableDoor("patchy")
        : HttpServerResponse.redirect(path, {
            status: 303,
            headers: { "cache-control": "no-store" }
          });
    case "api":
      return json({
        ok: false,
        error: unknown ? "Patchy is unavailable. Try again shortly." : notSetUp
      });
    case "mcp":
    case "oauth":
      return json(
        unknown
          ? { error: "temporarily_unavailable", error_description: "Try again shortly." }
          : { error: "not_set_up", error_description: notSetUp }
      );
  }
};

/** A step of the global middleware, as `gate` answers it. */
type Step = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  R | HttpServerRequest.HttpServerRequest
>;

/**
 * The global middleware's first-run step: none where the instance holds many companies;
 * elsewhere the rule above until a company exists. Once one does it is remembered, since an
 * instance never loses its company; a check that fails is not.
 */
export const gate = Effect.gen(function* () {
  const passThrough: Step = (app) => app;
  if ((yield* Deployment.Deployment).holdsManyCompanies) return passThrough;
  const companies = yield* Companies.Companies;
  const setUp = yield* Ref.make(false);
  const isSetUp = Effect.gen(function* () {
    if (yield* Ref.get(setUp)) return true;
    const found = (yield* companies.first) !== null;
    if (found) yield* Ref.set(setUp, true);
    return found;
  }).pipe(Effect.catchTags({ SqlError: () => Effect.succeed("unknown" as const) }));
  const gated: Step = (app) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const passing = passes.find(request.method, request.url)?.handler;
      if (passing === "always") return yield* app;
      const state = yield* isSetUp;
      if (state === true || (state === false && passing === "before setup")) return yield* app;
      // A link opened with its secret while the gate can't tell is its own page's to answer, which
      // moves off the secret's address and ends any earlier ticket before it draws a page. The
      // query is read by the function that page reads it by.
      const secret =
        state === "unknown" ? links.find(request.method, request.url)?.handler : undefined;
      if (secret !== undefined && queryOf(request.url).has(secret)) return yield* app;
      return refusal(
        surfaces.find(request.method, request.url)?.handler ?? "page",
        state === "unknown"
      );
    });
  return gated;
});
