import { brotliDecompressSync, constants, gunzipSync } from "node:zlib";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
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

  it.effect("sends each event of a stream compressed and whole, without waiting for the next", () =>
    Effect.gen(function* () {
      const events = [
        `data: {"type":"hello"}\n\n`,
        `data: ${page}\n\n`,
        ": still here\n\n",
        "é🙂\n\n"
      ];
      const response = HttpServerResponse.stream(
        Stream.fromIterable(events.map((event) => new TextEncoder().encode(event))),
        { contentType: "text/event-stream" }
      );
      const sent = yield* send(response, "gzip, deflate, br, zstd");
      expect(sent.headers["content-encoding"]).toBe("gzip");
      if (sent.body._tag !== "Stream") return expect.fail("The stream became a fixed body.");
      const chunks = yield* Stream.runCollect(sent.body.stream);
      const decoded = (count: number) =>
        gunzipSync(Buffer.concat(chunks.slice(0, count)), {
          finishFlush: constants.Z_SYNC_FLUSH
        }).toString();
      events.forEach((_, index) => {
        // The header, then this event and those before it.
        expect(decoded(index + 2)).toBe(events.slice(0, index + 1).join(""));
      });
      const whole = Buffer.concat(chunks);
      expect(gunzipSync(whole).toString()).toBe(events.join(""));
      expect(whole.byteLength).toBeLessThan(page.length / 10);
      // What a browser decodes with, given it chunk by chunk as it arrives.
      const browser = new Blob(chunks.map((chunk) => new Uint8Array(chunk)))
        .stream()
        .pipeThrough(new DecompressionStream("gzip"));
      expect(yield* Effect.promise(() => new Response(browser).text())).toBe(events.join(""));
      for (const accept of [undefined, "br", "gzip;q=0, br"]) {
        const plain = yield* send(response, accept);
        expect(plain.body).toBe(response.body);
        expect(plain.headers).not.toHaveProperty("content-encoding");
        expect(plain.headers.vary).toBe("Accept-Encoding");
      }
    })
  );

  it.effect("leaves short bodies, files, other streams and encoded bodies alone", () =>
    Effect.gen(function* () {
      for (const response of [
        HttpServerResponse.text("<p>Short.</p>", { contentType: "text/html" }),
        HttpServerResponse.uint8Array(new Uint8Array(4096), { contentType: "font/woff2" }),
        HttpServerResponse.stream(Stream.make(new Uint8Array(4096)), { contentType: "video/mp4" }),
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
