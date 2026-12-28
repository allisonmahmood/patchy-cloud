// Owns core's scripts under `/assets/`, the copy buttons' and the dialogs' enhancer, served
// without a session, and how the portal serves any script of its own. The guide's script is
// Home's (`HomePages.ts`); the fonts are `Fonts.ts`.
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { type Asset, copyAsset, uiAsset } from "@patchy/core";

/**
 * Answers for one script. At its digest URL a browser keeps it for good. At its bare path, or from
 * another release during a deploy, it is checked each time, and unchanged bytes aren't sent again.
 */
export const serveAsset = ({ text, digest }: Asset) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const current = new URL(request.url, "http://localhost").searchParams.get("v") === digest;
    // Weak: it names the script, not the bytes of whichever coding it is sent in.
    const etag = `W/"${digest}"`;
    const headers = {
      "cache-control": current ? "public, max-age=31536000, immutable" : "no-cache",
      etag,
      "x-content-type-options": "nosniff"
    };
    return request.headers["if-none-match"] === etag
      ? HttpServerResponse.empty({ status: 304, headers: { ...headers, vary: "Accept-Encoding" } })
      : HttpServerResponse.text(text, { contentType: "text/javascript", headers });
  });

export const layer: Layer.Layer<never, never, HttpRouter.HttpRouter> = HttpRouter.use((router) =>
  Effect.gen(function* () {
    for (const script of [copyAsset, uiAsset])
      yield* router.add("GET", script.path, serveAsset(script));
  })
);
