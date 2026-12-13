/**
 * Whether a request comes from a script on one of this instance's own pages, for the routes only
 * such a script may call with the viewer's browser session: the runtime's stream, its
 * subscriptions and its reads, and the switcher's list. No other page may use them as the viewer,
 * a patch's own frame included, and a form or a link can't send what they require.
 *
 * Browsers say where a request comes from in `Sec-Fetch-Site`, and wherever one says anything,
 * only `same-origin` passes. They say nothing to a plain-HTTP address away from loopback, as they
 * send Fetch Metadata only to HTTPS and loopback. There, where the deployment allows it
 * (`Deployment.allowsPagesWithoutFetchMetadata`), a request without the header passes when it
 * carries `X-Patchy-Principal`: no page on another origin can send that header without a CORS
 * preflight, which Patchy never grants on these routes. The header is the mark, whatever it
 * says; what it says is each route's own to check, as the runtime checks it against the viewer.
 * Anywhere else, Patchy Cloud and the dev runner among them, a request without
 * `Sec-Fetch-Site: same-origin` is refused, principal or not.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Headers from "effect/http/Headers";
import { Deployment } from "@patchy/core";
import { isLoopback, publicUrlConfig } from "./Session.js";

interface Rule {
  /** Whether the request's headers show that a script on one of this instance's pages sent it. */
  readonly fromOwnPage: (headers: Headers.Headers) => boolean;
}

/** Where browsers send Fetch Metadata: only their own word counts. */
const sameOriginOnly: Rule = {
  fromOwnPage: (headers) => headers["sec-fetch-site"] === "same-origin"
};

/** Where they send none: their word when one is given, otherwise the principal header. */
const sameOriginOrPrincipal: Rule = {
  fromOwnPage: (headers) => {
    const site = headers["sec-fetch-site"];
    return site === undefined
      ? headers["x-patchy-principal"] !== undefined
      : site === "same-origin";
  }
};

/**
 * Whether browsers treat `address` as this computer's own, and a page there as they treat one
 * over HTTPS, Fetch Metadata included: `localhost`, a `.localhost` name, `[::1]`, and every
 * `127.x` address. Wider than `Session.isLoopback`, which the door, OAuth and dev personas go by
 * and which counts `127.0.0.1` alone. A URL's host is already in dotted form.
 */
export const isOwnComputer = (address: URL) =>
  isLoopback(address) || /^127(?:\.\d{1,3}){3}$/.test(address.hostname);

/**
 * The rule as decided at start, which each route reads once as it is built. Unless `layer`
 * decides otherwise, only `Sec-Fetch-Site: same-origin` passes.
 */
export const PageRequests = Context.Reference<Rule>("@patchy/auth/PageRequests", {
  defaultValue: () => sameOriginOnly
});

/**
 * Decides the rule once, from the deployment and `PATCHY_PUBLIC_BASE_URL`: the principal header
 * counts only where the deployment allows pages without Fetch Metadata and the address is plain
 * HTTP away from loopback.
 */
export const layer = Layer.effect(
  PageRequests,
  Effect.gen(function* () {
    const { allowsPagesWithoutFetchMetadata } = yield* Deployment.Deployment;
    const address = yield* publicUrlConfig;
    return allowsPagesWithoutFetchMetadata &&
      address.protocol === "http:" &&
      !isOwnComputer(address)
      ? sameOriginOrPrincipal
      : sameOriginOnly;
  })
);
