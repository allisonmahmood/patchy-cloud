/**
 * The wire every provider's adapter sends a call over and reads its answer from. One request per
 * call, never retried, never following a redirect, sent only after the caller's last check passes
 * immediately before dispatch, and only with at least `models.send.floor` left; the connection is
 * closed `models.cutoff` before the action's deadline. At most `models.answer.bytes` of any answer
 * is read, a refusal's included, and the answer's own status, stop reason and usage are read from
 * those bytes before anything decodes them as typed output, so a cut-off, a refusal or a partial
 * answer that looks complete is never returned as a success.
 *
 * Each adapter brings its provider's client and a `Reading`: how its 2xx answers are read, what
 * they say was counted, which refusals are a spending limit and, where the provider's own fields
 * say otherwise than a refusal's status, what it is. Where its provider takes the key otherwise
 * than as a bearer token it brings its `Credential`, and where its client signs each request
 * itself, `"signed"`. The rest is the same for all.
 */
import type { ModelUsage } from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import { RuntimeLog } from "@patchy/runtime";
import type * as AiError from "effect/ai/AiError";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Errors from "./Errors.js";
import type * as Source from "./Source.js";

const REQUEST_BYTES = registry["models.request.bytes"].default;
const ANSWER_BYTES = registry["models.answer.bytes"].default;
const FLOOR_MS = registry["models.send.floor"].default;
/**
 * What `sending` keeps back of a deadline, so a call's answer reaches its caller in time; a free
 * read given its own wait adds it back.
 */
export const CUTOFF_MS = registry["models.cutoff"].default;

const utf8 = new TextDecoder();

/** One call's view of the wire, which its outcome is decided from; `A` is a 2xx answer as read. */
export interface Wire<E, A> {
  /** The caller's check, the floor or the request bound refused: nothing was sent. */
  refused?: Errors.CallError | E;
  /** An answer was past `models.answer.bytes`, with the status it came with. */
  oversized?: { readonly status: number };
  /** The answer's HTTP status, and what it said, once read. */
  status?: number;
  retryAfter?: number;
  error?: Refusal;
  envelope?: A;
}

/** What a refusal's body says, in its provider's own fields: its type and its code. */
export interface Refusal {
  readonly type?: string;
  readonly code?: string;
}

/** What a provider's adapter tells the wire about its answers. */
export interface Reading<A> {
  /** A 2xx answer's body as the provider documents it, read leniently; undefined if it isn't. */
  readonly envelope: (body: string) => A | undefined;
  /**
   * Whether a 2xx answer may be read at all, by its headers, such as one that came compressed
   * when it was asked for uncompressed; one it refuses is no answer Patchy reads. Every answer
   * may unless the provider's reading says otherwise.
   */
  readonly accepts?: (headers: Readonly<Record<string, string>>) => boolean;
  /** What the provider counted, from that reading; unknown counts are null. */
  readonly usage: (envelope: A | undefined) => ModelUsage;
  /**
   * A refusal as the provider documents it, read leniently from its own fields: its body, and
   * its headers for a provider that names the refusal there.
   */
  readonly refusal: (body: string, headers: Readonly<Record<string, string>>) => Refusal;
  /** Whether a refusal is the account's credit, spend or usage limit, which waiting doesn't clear. */
  readonly quota: (status: number, error: Wire<unknown, A>["error"]) => boolean;
  /**
   * Whether a refusal is the provider's content filter blocking the request, which Patchy reads
   * as the model's refusal; none is unless the provider's reading says so.
   */
  readonly filtered?: (status: number, error: Wire<unknown, A>["error"]) => boolean;
  /**
   * Whether a 401 or 403 is the provider denying access from where Patchy calls, such as its
   * network rules or a suspended account, rather than refusing the key; none is unless the
   * provider's reading says so.
   */
  readonly access?: (status: number, error: Wire<unknown, A>["error"]) => boolean;
  /**
   * How many seconds a refusal says to wait, where the provider documents its own header;
   * `Retry-After` otherwise.
   */
  readonly retryAfter?: (headers: Headers.Headers, now: number) => number | undefined;
  /**
   * What a refusal is where the provider's own fields say otherwise than its status would, after
   * `filtered` and `quota`: its key, a permission the key lacks for this call, access denied
   * from where Patchy calls or to its account, which a new key won't change, its rate, its own
   * failure, or rules set on the provider for the key refusing the request. Undefined, or left
   * out, goes by the status.
   */
  readonly reads?: (
    status: number,
    error: Wire<unknown, A>["error"]
  ) => "key" | "permission" | "access" | "policy" | "requests" | "provider" | undefined;
}

/**
 * How the key the caller's final check answered goes on the request, or why it can't go, which
 * sends nothing.
 */
export type Credential = (
  request: HttpClientRequest.HttpClientRequest,
  key: Redacted.Redacted<string>
) => Result.Result<HttpClientRequest.HttpClientRequest, Errors.CallError>;
/** The key as a bearer token, the one credential: how OpenAI and Anthropic take it. */
export const bearer: Credential = (request, key) =>
  Result.succeed(HttpClientRequest.bearerToken(request, Redacted.value(key)));

/**
 * A token count as the provider said it, or null when it didn't say one Patchy can read. A count
 * past `RuntimeLog.TOKENS_MAX`, far beyond any model's window and more than a call's row holds,
 * isn't a count: it is unknown, so the call's usage, its row and its role's day agree.
 */
export const tokens = (value: number | null | undefined): number | null =>
  value === undefined ||
  value === null ||
  !Number.isSafeInteger(value) ||
  value < 0 ||
  value > RuntimeLog.TOKENS_MAX
    ? null
    : value;

/** `Retry-After` in seconds, at least 1, from a number of seconds or an HTTP date; none if neither. */
export const retryAfter = (value: string | undefined, now: number) => {
  if (value === undefined || value.trim() === "") return undefined;
  const seconds = /^\d+$/.test(value.trim()) ? Number(value) : (Date.parse(value) - now) / 1_000;
  return Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : undefined;
};
/**
 * Final statuses whose response has no body, which a rebuilt response must not be given. Fetch
 * never surfaces an interim 1xx; any status a `Response` can't carry is refused before rebuilding.
 */
const bodyless = new Set([204, 205, 304]);

/**
 * Codes the runtime's fetch reports, on the error or one of its causes, for a failure before any
 * byte of the request was written: the name didn't resolve, the connection was refused, or the
 * server's certificate failed verification during the handshake. Node puts the code on the
 * error's cause and Bun on the error itself; both use these. The list is deliberately
 * conservative: anything else, a reset, a timeout or a handshake that failed another way
 * included, may have come after the request left, so it stays ambiguous and counts as sent.
 *
 * It reads the one failure fetch reports. A runtime that resends a request by itself hides the
 * first attempt: Node's fetch resends after a 421, so an origin that read the request, answered
 * 421 and then stopped listening would be reported here as unsent. Bun, which production runs,
 * does not resend a POST. No provider behaves that way; it is the known limit of asking fetch.
 */
const beforeWrite = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID"
]);
/**
 * Every code on an error, its causes and an aggregate's errors. `undefined` when it can't all be
 * read: a member of an aggregate that carries no code, or a chain deeper than a few levels.
 */
const codesOf = (error: unknown, depth = 0): ReadonlyArray<string> | undefined => {
  if (!Predicate.isObject(error)) return [];
  if (depth > 6) return undefined;
  const codes = "code" in error && typeof error.code === "string" ? [error.code] : [];
  for (const member of "errors" in error && Array.isArray(error.errors) ? error.errors : []) {
    const inner = codesOf(member, depth + 1);
    if (inner === undefined || inner.length === 0) return undefined;
    codes.push(...inner);
  }
  const cause = "cause" in error ? codesOf(error.cause, depth + 1) : [];
  return cause === undefined ? undefined : [...codes, ...cause];
};
/**
 * Whether a failure is the request's host name not resolving: there is no such host, and nothing
 * was sent. A temporary failure to resolve (`EAI_AGAIN`) isn't one.
 */
export const unresolved = (error: unknown): boolean => {
  if (!(error instanceof HttpClientError.HttpClientError)) return false;
  if (error.reason._tag !== "TransportError") return false;
  const codes = codesOf(error.reason.cause);
  return codes !== undefined && codes.includes("ENOTFOUND");
};
/** Whether a failure proves the request was never written. */
const neverWritten = (error: HttpClientError.HttpClientError) => {
  // A request whose URL couldn't be made, or that its client refused for it, never left.
  if (error.reason._tag === "InvalidUrlError") return true;
  if (error.reason._tag !== "TransportError") return false;
  const codes = codesOf(error.reason.cause);
  return codes !== undefined && codes.length > 0 && codes.every((code) => beforeWrite.has(code));
};

/** A transport failure carrying nothing; the refusal it stands for waits in the wire. */
const withheld = (request: HttpClientRequest.HttpClientRequest) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description: "Not sent." })
  });

/** Reads the body under the bound, records what it says, and hands on a response over it. */
const collect = <E, A>(
  response: HttpClientResponse.HttpClientResponse,
  wire: Wire<E, A>,
  reading: Reading<A>
) =>
  Effect.gen(function* () {
    const over = () => {
      wire.oversized = { status: response.status };
      return new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({
          request: response.request,
          response,
          description: "The answer is past models.answer.bytes."
        })
      });
    };
    wire.status = response.status;
    // A status no `Response` can carry is never rebuilt: it reads as the provider's failure.
    if (response.status < 200 || response.status > 599)
      return yield* Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.DecodeError({
            request: response.request,
            response,
            description: "The answer's status is not a final HTTP status."
          })
        })
      );
    const declared = Number(response.headers["content-length"]);
    if (Number.isFinite(declared) && declared > ANSWER_BYTES) return yield* Effect.fail(over());
    const read = yield* response.stream.pipe(
      Stream.runFoldEffect(
        () => ({ bytes: 0, chunks: [] as Uint8Array[] }),
        (state, chunk) => {
          if (state.bytes + chunk.byteLength > ANSWER_BYTES) return Effect.fail(over());
          state.bytes += chunk.byteLength;
          state.chunks.push(chunk);
          return Effect.succeed(state);
        }
      ),
      // A redirect or a refusal may come with no body at all.
      Effect.catchTags({
        HttpClientError: (error) =>
          error.reason._tag === "EmptyBodyError"
            ? Effect.succeed({ bytes: 0, chunks: [] as Uint8Array[] })
            : Effect.fail(error)
      })
    );
    const body = new Uint8Array(read.bytes);
    let offset = 0;
    for (const chunk of read.chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoded = utf8.decode(body);
    if (response.status >= 200 && response.status < 300)
      wire.envelope =
        reading.accepts?.(response.headers) === false ? undefined : reading.envelope(decoded);
    else {
      const now = yield* Clock.currentTimeMillis;
      const retry =
        reading.retryAfter === undefined
          ? retryAfter(response.headers["retry-after"], now)
          : reading.retryAfter(response.headers, now);
      if (retry !== undefined) wire.retryAfter = retry;
      wire.error = reading.refusal(decoded, response.headers);
    }
    return HttpClientResponse.fromWeb(
      response.request,
      new Response(bodyless.has(response.status) ? null : body, {
        status: response.status,
        headers: { ...response.headers }
      })
    );
  });

/**
 * The caller's final check, answering the credentials it approved, which are the ones sent, or
 * none when it refused, its refusal kept in the wire for the call's outcome. Interrupted or a
 * defect, the call ends with no refusal to keep, and nothing was sent.
 */
export const check = <E, A>(wire: Wire<E, A>, dispatch: Source.Dispatch<E>) =>
  Effect.gen(function* () {
    const checked = yield* Effect.exit(dispatch.beforeSend);
    if (Exit.isSuccess(checked)) return Option.some(checked.value);
    const error = Cause.findErrorOption(checked.cause);
    if (Option.isNone(error)) return yield* Effect.orDie(Effect.failCause(checked.cause));
    wire.refused = error.value;
    return Option.none<Redacted.Redacted<string>>();
  });

/**
 * The provider client's `transformClient`. Before dispatch: the bound on the request, the
 * caller's final check, which answers the key to send, the key put on the request by `credential`,
 * a bearer token unless the adapter says otherwise, then the floor on what is left of the action,
 * so a check that takes long can't send late. With `"signed"`, the provider's client has already
 * signed the request with what the final check answered (`check`, run by the adapter once the
 * request is prepared), so only the bound and the floor are checked here, after the signing. Its
 * callers are Bedrock's Converse, whose adapter runs `check` before it signs; Bedrock's check on
 * connect, which signs with the credentials it was handed and just read, for an admin who has no
 * role, call or stored key yet for a final check to read again; and an OpenAI-compatible call,
 * whose adapter runs `check` last before it builds the client its key goes through.
 * Each request is owned by a scope that spans its answer's reading and aborts it on the way out,
 * so a stalled or oversized body never outlives the call or its permits. The answer, a refusal's
 * body included, which arrives as a failure holding an unread body after the client's status
 * filter, is read under its bound.
 */
export const guarded =
  <E, A>(
    wire: Wire<E, A>,
    dispatch: Source.Dispatch<E>,
    reading: Reading<A>,
    credential: Credential | "signed" = bearer
  ) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient =>
    client.pipe(
      HttpClient.mapRequestEffect((request) =>
        Effect.gen(function* () {
          const bytes = request.body._tag === "Uint8Array" ? request.body.body.byteLength : 0;
          if (bytes > REQUEST_BYTES) {
            wire.refused = new Errors.TooLarge({ limitId: "models.request.bytes" });
            return yield* Effect.fail(withheld(request));
          }
          let keyed = request;
          if (credential !== "signed") {
            const checked = yield* check(wire, dispatch);
            if (Option.isNone(checked)) return yield* Effect.fail(withheld(request));
            const applied = credential(request, checked.value);
            if (Result.isFailure(applied)) {
              wire.refused = applied.failure;
              return yield* Effect.fail(withheld(request));
            }
            keyed = applied.success;
          }
          const left = dispatch.deadline - (yield* Clock.currentTimeMillis);
          if (left < FLOOR_MS) {
            wire.refused = new Errors.Timeout({ sent: false, milliseconds: Math.max(0, left) });
            return yield* Effect.fail(withheld(request));
          }
          return keyed;
        })
      ),
      HttpClient.withScope,
      HttpClient.transformResponse((effect) =>
        Effect.scoped(
          effect.pipe(
            Effect.flatMap((response) => collect(response, wire, reading)),
            Effect.catchTags({
              HttpClientError: (error) =>
                error.reason._tag === "StatusCodeError"
                  ? Effect.flatMap(collect(error.reason.response, wire, reading), (response) =>
                      Effect.fail(
                        new HttpClientError.HttpClientError({
                          reason: new HttpClientError.StatusCodeError({
                            request: error.reason.request,
                            response
                          })
                        })
                      )
                    )
                  : Effect.fail(error)
            })
          )
        )
      )
    );

/**
 * The transport under a provider's client: the process's HTTP client, receiving the request once
 * every check before it has passed. `sent` turns true as the request reaches it, where its bytes
 * can leave, and back to false on a failure that proves nothing was written.
 */
export const transport = (http: HttpClient.HttpClient, attempt: Source.Attempt) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.makeWith(
      (
        prepared: Effect.Effect<
          HttpClientRequest.HttpClientRequest,
          HttpClientError.HttpClientError
        >
      ) =>
        Effect.flatMap(prepared, (request) =>
          Effect.suspend(() => {
            attempt.sent = true;
            return http.execute(request).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (neverWritten(error)) attempt.sent = false;
                })
              )
            );
          })
        ),
      (request: HttpClientRequest.HttpClientRequest) => Effect.succeed(request)
    )
  );

/**
 * Sends under the cut-off, never following a redirect, without trace context, and with no
 * spans: Effect's own would keep the provider's error text, which can echo the key or the
 * input, and the answer. The host's `model` event is the call's record.
 */
export const sending = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  dispatch: Source.Dispatch<unknown>
) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const window = Math.max(0, dispatch.deadline - CUTOFF_MS - started);
    return yield* effect.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.timeoutOrElse({
        duration: window,
        orElse: () =>
          Effect.fail(new Errors.Timeout({ sent: dispatch.attempt.sent, milliseconds: window }))
      }),
      Effect.withTracerEnabled(false)
    );
  });

/**
 * A refusal by HTTP status, in Patchy's codes; the provider's words stay in the cause. An adapter
 * whose provider reports an error inside a 2xx answer by the status it stands for (OpenRouter)
 * reads it here too, so both go by one table.
 */
export const byStatus = <A>(
  status: number,
  wire: Wire<unknown, A>,
  cause: unknown,
  reading: Reading<A>
): Errors.CallError => {
  const upstream = { upstreamStatus: status };
  const redacted = Redacted.make(cause);
  // A content filter's block is the model's refusal whatever its status, so it is read first;
  // then a spending limit, which waiting doesn't clear.
  if (reading.filtered?.(status, wire.error) === true) return new Errors.Refused({});
  if (reading.quota(status, wire.error)) return new Errors.RateLimited({ limit: "quota" });
  // What the provider's own fields say a refusal is, where they say otherwise than its status;
  // read after the filter and the spending limit, which each provider names by its own code on
  // the status it documents, and before the status alone decides.
  const read = reading.reads?.(status, wire.error);
  if (read === "policy" || read === "access")
    return new Errors.Unavailable({ reason: read, sent: true, ...upstream, cause: redacted });
  // A key the provider accepted that may not make this call is the key's to change, marked so.
  if (read === "permission")
    return new Errors.Unavailable({
      reason: "key",
      permission: true,
      sent: true,
      ...upstream,
      cause: redacted
    });
  if (read === "key" || (read === undefined && (status === 401 || status === 403)))
    return new Errors.Unavailable({
      reason: reading.access?.(status, wire.error) === true ? "access" : "key",
      sent: true,
      ...upstream,
      cause: redacted
    });
  if (read === "requests" || (read === undefined && status === 429))
    return new Errors.RateLimited({
      limit: "requests",
      ...(wire.retryAfter === undefined ? {} : { retryAfterSeconds: wire.retryAfter })
    });
  if (read === undefined && status >= 400 && status < 500)
    return new Errors.InvalidRequest({
      reason: "provider",
      sent: true,
      ...upstream,
      cause: redacted
    });
  // A redirect, never followed, every server failure, and a refusal the provider's own fields
  // say is its failure.
  return new Errors.Unavailable({
    reason: "provider",
    sent: true,
    ...upstream,
    ...(wire.retryAfter === undefined ? {} : { retryAfterSeconds: wire.retryAfter }),
    cause: redacted
  });
};

/** A failed request in Patchy's codes: what the wire saw decides, the client's error comes last. */
export const failure = <E, A>(
  error: AiError.AiError,
  wire: Wire<E, A>,
  attempt: Source.Attempt,
  reading: Reading<A>
): Errors.CallError | E => {
  if (wire.refused !== undefined) return wire.refused;
  if (wire.oversized !== undefined)
    return new Errors.TooLarge({
      limitId: "models.answer.bytes",
      ...(wire.oversized.status >= 300 ? { upstreamStatus: wire.oversized.status } : {})
    });
  if (wire.status !== undefined && (wire.status < 200 || wire.status >= 300))
    return byStatus(wire.status, wire, error, reading);
  if (wire.status === undefined)
    return new Errors.Unavailable({
      reason: "unreachable",
      sent: attempt.sent,
      cause: Redacted.make(error)
    });
  return new Errors.Unavailable({
    reason: "answer",
    sent: true,
    usage: reading.usage(wire.envelope),
    cause: Redacted.make(error)
  });
};

/**
 * Whether a 2xx answer was read whole under its bound, nothing refused: an adapter then reads it
 * itself, and a defect Effect's client raised on that answer, such as on a field Patchy never
 * returns, doesn't end the call.
 */
export const answered = <E, A>(wire: Wire<E, A>) =>
  wire.refused === undefined &&
  wire.oversized === undefined &&
  wire.status !== undefined &&
  wire.status >= 200 &&
  wire.status < 300;

/**
 * Why a call's answer can't be read, or undefined when it is a 2xx answer read whole under its
 * bound: then its own ending decides, and only a completed one is read for its content.
 */
export const unanswered = <X, E, A>(
  exit: Exit.Exit<X, AiError.AiError>,
  wire: Wire<E, A>,
  attempt: Source.Attempt,
  reading: Reading<A>
): Errors.CallError | E | undefined => {
  if (answered(wire)) return undefined;
  const usage = reading.usage(wire.envelope);
  return Exit.isSuccess(exit)
    ? new Errors.Unavailable({ reason: "answer", sent: true, usage })
    : Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => new Errors.Unavailable({ reason: "answer", sent: true, usage }),
        onSome: (error) => failure(error, wire, attempt, reading)
      });
};

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
/**
 * The input as the model reads it: a string as it is, anything else as JSON text. Sent as text, an
 * object under a decision's image key is never sent as an image.
 */
export const inputText = (input: typeof Schema.Json.Type) =>
  typeof input === "string" ? input : encodeJson(input);

/**
 * Whether an origin is plain HTTP to a loopback host, where the dev runner's fake and a test's
 * server listen: the only origin a source or a check other than production's may be given.
 */
export const loopback = (origin: string): boolean => {
  const url = URL.parse(origin);
  return (
    url !== null &&
    url.protocol === "http:" &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
  );
};

const encodeSchema = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/**
 * What a model is asked, as instructions of its own, when a typed output doesn't go as the
 * provider's own structured output: one JSON object matching the output's JSON Schema.
 */
export const askForJson = (jsonSchema: unknown) =>
  `Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ${encodeSchema(jsonSchema)}`;
