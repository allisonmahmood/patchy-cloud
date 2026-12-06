/**
 * First-run setup's gate. An instance that holds one company (`Deployment.holdsManyCompanies`
 * answers no) makes that company at `/setup`, and until it exists only what setup needs and what
 * is harmless and public go on: the health routes, `/setup` and the assets its page loads, the
 * installer and release discovery, with the SDK tarball the installer fetches. Everything else
 * writes nothing: a page leads to `/setup`, whose page says where its link is, and an API, MCP or
 * OAuth request gets one refusal saying the instance isn't set up yet, in that surface's own
 * shape, whatever its method.
 *
 * The health routes are decided first, without the database. When the gate can't tell whether
 * the company exists, everything else is answered 503, never let through.
 *
 * The page itself is the self-hosted entrypoint's (`SetupPage.ts`), which alone loads
 * better-auth; this gate is all Patchy Cloud and development build, and they pass straight
 * through it, with no query of their own.
 */
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { unavailableDoor } from "@patchy/auth";
import { Companies } from "@patchy/companies";
import { Deployment } from "@patchy/core";

/** Where first-run setup's page answers. */
export const path = "/setup";

const isHealth = (pathname: string) => pathname === "/healthz" || pathname === "/healthz/deep";

/** Whether a request goes on before setup: setup's own, or harmless and public. */
const passesBeforeSetup = (method: string, pathname: string) =>
  pathname === path ||
  ((method === "GET" || method === "HEAD") &&
    (pathname.startsWith("/assets/") ||
      pathname === "/install.mjs" ||
      pathname === "/api/release" ||
      /^\/sdk\/patchy-[^/]+\.tgz$/.test(pathname)));

/** Which surface a request is to, which decides the shape of the gate's refusal. */
const surfaceOf = (pathname: string) =>
  pathname === "/api" || pathname.startsWith("/api/")
    ? "api"
    : pathname === "/mcp" || pathname.startsWith("/mcp/")
      ? "mcp"
      : pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/")
        ? "oauth"
        : "page";

const notSetUp = "This Patchy isn't set up yet.";

/**
 * The gate's answer for a request it stops, before setup or when it can't tell, by surface. The
 * API refuses as `{ ok: false, error }`; Patchy MCP's door refuses before a message in an OAuth
 * resource server's words, `{ error, error_description }`, as the OAuth endpoints do.
 */
const refusal = (surface: ReturnType<typeof surfaceOf>, unknown: boolean) => {
  const json = (body: object) =>
    HttpServerResponse.jsonUnsafe(body, { status: 503, headers: { "cache-control": "no-store" } });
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
      const { pathname } = new URL(request.url, "http://first-run.invalid");
      if (isHealth(pathname)) return yield* app;
      const state = yield* isSetUp;
      if (state === true || (state === false && passesBeforeSetup(request.method, pathname)))
        return yield* app;
      return refusal(surfaceOf(pathname), state === "unknown");
    });
  return gated;
});
