// @effect-diagnostics nodeBuiltinImport:off -- Effect has no brotli or gzip; zlib is Node's.
/**
 * Fixed bodies compressed once and served by `Accept-Encoding`: the shell's scripts and the app's
 * stylesheet, compressed at startup, and patch content documents, compressed when the host keeps
 * them. Pages, API JSON and event streams are compressed as they are sent. Files are not.
 */
import { Buffer } from "node:buffer";
import { brotliCompress, constants, crc32, deflateRaw, gzip } from "node:zlib";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** The compressed codings on offer, in the order Patchy prefers them. */
const codings = ["br", "gzip"] as const;
export type ContentCoding = (typeof codings)[number] | "identity";

/** One body in every coding a response can send. */
export type Precompressed = Readonly<Record<ContentCoding, Uint8Array>>;

/** Runs one zlib coding on libuv's threadpool. It only fails on a zlib fault, a defect. */
const onThreadpool = (
  code: (body: Uint8Array, done: (error: Error | null, result: Uint8Array) => void) => void,
  body: Uint8Array
) =>
  Effect.callback<Uint8Array>((resume) => {
    code(body, (error, result) =>
      resume(error === null ? Effect.succeed(result) : Effect.die(error))
    );
  });

/**
 * Compresses `body` in every coding, one after the other on libuv's threadpool, so the event loop
 * keeps serving and only one pool thread is busy: about 30 ms for a 230 KB patch document and
 * 50 ms for the broker, but never per request. A host task has one vCPU, so running the codings
 * at once would finish no sooner. Brotli quality 9 is about 8% larger than quality 11 for
 * a fiftieth of its CPU (the broker: 89 KB in 30 ms against 83 KB in 1.5 s).
 *
 * Interrupting it stops the wait, not zlib: a caller bounding this work holds its permit until
 * the codings finish.
 */
export const compress = (body: Uint8Array): Effect.Effect<Precompressed> =>
  Effect.all({
    identity: Effect.succeed(body),
    br: onThreadpool(
      (input, done) =>
        brotliCompress(input, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }, done),
      body
    ),
    gzip: onThreadpool(gzip, body)
  });

/** RFC 9110 §12.4.2's weight: `0` with up to three decimals, or `1` with up to three zeros. */
const qvalue = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * The coding to send for a request's `Accept-Encoding`: the higher-weighted of `br` and `gzip`,
 * `br` on a tie, unless the reader weights `identity` above it. No header, `identity` alone, or
 * `q=0` on both compressed codings means identity.
 *
 * A header refusing everything, identity included (`*;q=0`), still gets identity rather than a
 * 406: RFC 9110 §12.4.1 lets a server disregard such a header, and refusing the shell's own
 * script would break the page. An entry whose weight breaks §12.4.2's grammar (`q=2`,
 * `q=0.0001`) is ignored, as if it weren't listed.
 */
export const negotiate = (
  acceptEncoding: string | undefined,
  offered: ReadonlyArray<(typeof codings)[number]> = codings
): ContentCoding => {
  const weights = new Map<string, number>();
  for (const entry of acceptEncoding?.split(",") ?? []) {
    const [coding = "", ...parameters] = entry.split(";").map((part) => part.trim().toLowerCase());
    const q = parameters.find((parameter) => parameter.startsWith("q="))?.slice(2) ?? "1";
    if (coding !== "" && qvalue.test(q)) weights.set(coding, Number(q));
  }
  const weight = (coding: string) => weights.get(coding) ?? weights.get("*") ?? 0;
  const best = offered.reduce((preferred, coding) =>
    weight(coding) > weight(preferred) ? coding : preferred
  );
  return weight(best) > 0 && weight(best) >= weight("identity") ? best : "identity";
};

/** Under this, a response fits in the first packet or so either way. */
const worthwhile = 1024;
/**
 * What `compressed` spends on each kind of body, as a brotli quality or gzip level. A page is read
 * once and mostly repeated markup: quality 4 takes 62 KB to 11 in 0.5 ms. A call's JSON goes out
 * on the busiest path, where quality 1 is a tenth of that and nearly as small.
 */
const effortOf = (contentType: string) =>
  contentType.startsWith("text/html") || contentType.startsWith("text/javascript")
    ? 4
    : contentType.startsWith("application/json")
      ? 1
      : undefined;

/** The fixed start of a gzip body: deflate, no name, no time, an unknown system. */
const gzipHeader = Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff);
/**
 * An event stream as one gzip body whose events each arrive whole: every chunk is deflated by
 * itself and flushed to a byte boundary, so nothing waits for the next one. A live screen's stream
 * is mostly idle and there is one for every open tab, so unlike a zlib stream this holds no
 * window between chunks. Level 2 takes a 447 KB update to 39 KB in 0.5 ms.
 */
const gzipEvents = <E, R>(events: Stream.Stream<Uint8Array, E, R>) =>
  Stream.suspend(() => {
    let checksum = 0;
    let size = 0;
    const chunks = Stream.mapEffect(events, (chunk) => {
      checksum = crc32(chunk, checksum);
      size = (size + chunk.byteLength) >>> 0;
      return onThreadpool(
        (input, done) => deflateRaw(input, { level: 2, finishFlush: constants.Z_SYNC_FLUSH }, done),
        chunk
      );
    });
    // An empty last block, then the checksum and size of everything sent.
    const trailer = Stream.sync(() => {
      const end = Buffer.alloc(10);
      end[0] = 3;
      end.writeUInt32LE(checksum, 2);
      end.writeUInt32LE(size, 6);
      return end;
    });
    return Stream.succeed<Uint8Array>(gzipHeader).pipe(
      Stream.concat(chunks),
      Stream.concat(trailer)
    );
  });

/**
 * Compresses the pages, JSON and event streams a request can take compressed, whatever route made
 * them. A file goes out as it is, whatever type it was uploaded as: one that doesn't compress would
 * grow past the size a page may receive. So does any other stream, and a body whose route already
 * chose its coding, which its `Vary` says. Private pages are safe to compress: none
 * carries a token an attacker could guess at from its length, and another site's requests for one
 * go without the session's cookie, apart from a visible navigation. What is left is someone who can
 * watch the encrypted traffic and also write into a tool's rows, guessing at the rows beside them
 * from the size of one answer after another.
 */
export const compressed = HttpMiddleware.make((httpEffect) =>
  Effect.gen(function* () {
    const response = yield* httpEffect;
    const { body } = response;
    const { vary, "content-disposition": file, "content-encoding": encoded } = response.headers;
    if (file !== undefined || encoded !== undefined || /\baccept-encoding\b/i.test(vary ?? ""))
      return response;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const varied = HttpServerResponse.setHeader(
      response,
      "vary",
      vary === undefined ? "Accept-Encoding" : `${vary}, Accept-Encoding`
    );
    if (body._tag === "Stream" && body.contentType.startsWith("text/event-stream"))
      return negotiate(request.headers["accept-encoding"], ["gzip"]) === "identity"
        ? varied
        : varied.pipe(
            HttpServerResponse.setBody(HttpBody.stream(gzipEvents(body.stream), body.contentType)),
            HttpServerResponse.setHeader("content-encoding", "gzip")
          );
    if (body._tag !== "Uint8Array" || body.body.byteLength < worthwhile) return response;
    const effort = effortOf(body.contentType);
    if (effort === undefined) return response;
    const coding = negotiate(request.headers["accept-encoding"]);
    if (coding === "identity") return varied;
    const bytes = yield* onThreadpool(
      coding === "br"
        ? (input, done) =>
            brotliCompress(
              input,
              {
                params: {
                  [constants.BROTLI_PARAM_QUALITY]: effort,
                  [constants.BROTLI_PARAM_SIZE_HINT]: input.byteLength
                }
              },
              done
            )
        : (input, done) => gzip(input, { level: effort }, done),
      body.body
    );
    return varied.pipe(
      HttpServerResponse.setBody(HttpBody.uint8Array(bytes, body.contentType)),
      HttpServerResponse.setHeader("content-encoding", coding)
    );
  })
);
