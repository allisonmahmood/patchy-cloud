import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { compressed, negotiate } from "./compression.js";

// The route's tests in Pages.test.ts cover ordinary browser headers end to end.
describe("negotiate", () => {
  it.each([
    // Refusing everything still gets identity, never a 406.
    ["*;q=0", "identity"],
    ["identity;q=0", "identity"],
    ["br;q=0, gzip;q=0, identity;q=0", "identity"],
    ["*;q=0, identity", "identity"],
    // A malformed weight drops its entry rather than ranking it.
    ["br;q=2, gzip;q=1", "gzip"],
    ["br;q=0.0001, gzip;q=0", "identity"],
    ["br;q=1e0, gzip;q=0.5", "gzip"],
    ["br;q=1.000, gzip;q=0.999", "br"]
  ] as const)("%s sends %s", (header, coding) => {
    expect(negotiate(header)).toBe(coding);
  });
});

describe("compressed", () => {
  const page = "<p>Same again.</p>".repeat(200);
  const send = (response: HttpServerResponse.HttpServerResponse, accept?: string) =>
    compressed(Effect.succeed(response)).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("http://localhost/", {
            headers: accept === undefined ? {} : { "accept-encoding": accept }
          })
        )
      )
    );
  const bytesOf = (response: HttpServerResponse.HttpServerResponse) =>
    response.body._tag === "Uint8Array" ? response.body.body : new Uint8Array();

  it.effect("sends a page and JSON in the coding the request takes, the same underneath", () =>
    Effect.gen(function* () {
      for (const response of [
        HttpServerResponse.text(page, { contentType: "text/html" }),
        HttpServerResponse.jsonUnsafe({ page })
      ]) {
        const plain = Buffer.from(bytesOf(response));
        for (const [accept, decode] of [
          ["gzip, br", brotliDecompressSync],
          ["gzip", gunzipSync]
        ] as const) {
          const sent = yield* send(response, accept);
          expect(sent.headers["content-encoding"]).toBe(accept === "gzip" ? "gzip" : "br");
          expect(sent.headers.vary).toBe("Accept-Encoding");
          expect(bytesOf(sent).byteLength).toBeLessThan(plain.byteLength / 10);
          expect(sent.headers["content-length"] ?? String(bytesOf(sent).byteLength)).toBe(
            String(bytesOf(sent).byteLength)
          );
          expect(Buffer.from(decode(bytesOf(sent)))).toEqual(plain);
        }
        // A cache must still tell the two apart when nothing was compressed.
        const untouched = yield* send(response);
        expect(untouched.headers).not.toHaveProperty("content-encoding");
        expect(untouched.headers.vary).toBe("Accept-Encoding");
      }
    })
  );

  it.effect("leaves short bodies, files, streams and encoded bodies alone", () =>
    Effect.gen(function* () {
      for (const response of [
        HttpServerResponse.text("<p>Short.</p>", { contentType: "text/html" }),
        HttpServerResponse.uint8Array(new Uint8Array(4096), { contentType: "font/woff2" }),
        HttpServerResponse.text(page, { contentType: "text/event-stream" }),
        HttpServerResponse.text(page, {
          contentType: "text/html",
          headers: { "content-encoding": "br" }
        }),
        // Someone's upload, whatever type they gave it.
        HttpServerResponse.text(page, {
          contentType: "application/json",
          headers: { "content-disposition": "attachment" }
        }),
        // Its route looked at the request and chose to send it plain.
        HttpServerResponse.text(page, {
          contentType: "text/html",
          headers: { vary: "Accept-Encoding" }
        })
      ])
        expect(yield* send(response, "br")).toBe(response);
    })
  );
});
