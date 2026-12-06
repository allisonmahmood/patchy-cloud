/**
 * First-run setup's gate. An instance that holds one company (`Deployment.holdsManyCompanies`
 * answers no) makes that company at `/setup`, and until it exists only what setup needs and what
 * answers without anyone signed in go on: the health routes, `/setup` and the assets its page
 * loads, and what machines call, which answers as it would with no account at all (the API,
 * Patchy MCP's door and its OAuth metadata, and the installer, which a script runs). Every other
 * page, `/llms.txt` among them, leads to `/setup`, whose page says where its link is. A request
 * that isn't a GET or HEAD goes on too, and finds no one signed in.
 *
 * The page itself is the self-hosted entrypoint's (`SetupPage.ts`), which alone loads
 * better-auth; this gate is all Patchy Cloud and development build, and they pass straight
 * through it.
 */
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Companies } from "@patchy/companies";
import { Deployment } from "@patchy/core";

/** Where first-run setup's page answers. */
export const path = "/setup";

const exact = new Set([path, "/healthz", "/healthz/deep", "/install.mjs", "/mcp"]);
const prefixes = ["/assets/", "/api/", "/.well-known/"] as const;

/** Whether a request for `pathname` goes on before setup, rather than to `/setup`. */
const passes = (pathname: string) =>
  exact.has(pathname) || prefixes.some((prefix) => pathname.startsWith(prefix));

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
 * instance never loses its company; a check that fails is not, and lets the request go on.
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
  }).pipe(Effect.catchTags({ SqlError: () => Effect.succeed(true) }));
  const gated: Step = (app) =>
    Effect.gen(function* () {
      if (yield* isSetUp) return yield* app;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { pathname } = new URL(request.url, "http://first-run.invalid");
      if ((request.method !== "GET" && request.method !== "HEAD") || passes(pathname))
        return yield* app;
      return HttpServerResponse.redirect(path, {
        status: 303,
        headers: { "cache-control": "no-store" }
      });
    });
  return gated;
});
