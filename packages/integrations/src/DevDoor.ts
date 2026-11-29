/**
 * `patchy dev`'s side of the instance's dev door (ADR-0013). An integration that reads the real
 * connection in dev sends each read there as the machine token's person, whichever local viewer
 * asked, and a model role's calls go there to be made for real. The token stays in this process's
 * memory, out of workerd, generated files and logs. The instance decides everything; its refusals
 * reach the patch as it sent them.
 */
import {
  DEV_ATTACHMENT_HEADER,
  DEV_ATTACHMENT_PATH,
  DEV_MODEL_PATH,
  DEV_READ_PATH,
  type DevAttachment,
  DevAttachmentMeta,
  type DevModelCall,
  type DevRead,
  RateLimited,
  RuntimeFailure,
  RuntimeSuccess,
  Unauthorized
} from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { registry } from "@patchy/limits/registry";
import { Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * The instance refused this machine's key, before or while the call waited, with the details it
 * gave: a model call's say nothing was sent.
 */
export class KeyRefused extends Schema.TaggedError<KeyRefused>()("DevDoorKeyRefused", {
  correlationId: Schema.optionalKey(Schema.String),
  details: Schema.optionalKey(RuntimeFailure.fields.details)
}) {
  readonly code = "access_denied" as const;
  readonly status = 403;
  override get message() {
    return "The instance refused this machine's key: it expired or was revoked, or your account was deactivated. Run `patchy login`, then `patchy dev stop` and `patchy dev`.";
  }
}

const integrations: Readonly<
  Record<DevRead["op"] | DevAttachment["op"] | DevModelCall["op"], string>
> = {
  "posthog.query": "PostHog",
  "pidgeon.read": "Pidgeon",
  "attio.listRecords": "Attio",
  "attio.getRecord": "Attio",
  "attio.getManyRecords": "Attio",
  "attio.listEntries": "Attio",
  "attio.getEntry": "Attio",
  "attio.listMembers": "Attio",
  "imap.listFolders": "IMAP",
  "imap.folderStatus": "IMAP",
  "imap.scanMessages": "IMAP",
  "imap.listMessages": "IMAP",
  "imap.searchMessages": "IMAP",
  "imap.getMessages": "IMAP",
  "imap.stageAttachment": "IMAP",
  "github.listRepos": "GitHub",
  "github.getRepo": "GitHub",
  "github.listWorkflows": "GitHub",
  "github.listRuns": "GitHub",
  "github.getRun": "GitHub",
  "github.listJobs": "GitHub",
  "github.getJobLog": "GitHub",
  "github.listChecks": "GitHub",
  "github.listPulls": "GitHub",
  "github.getPull": "GitHub",
  "github.listPullFiles": "GitHub",
  "github.listPullReviews": "GitHub",
  "models.decide": "a model role",
  "models.generate": "a model role"
};

/** The instance couldn't be reached, or answered with something other than its wire. */
export class InstanceUnavailable extends Schema.TaggedError<InstanceUnavailable>()(
  "DevDoorInstanceUnavailable",
  {
    op: Schema.Literals([
      "posthog.query",
      "pidgeon.read",
      "attio.listRecords",
      "attio.getRecord",
      "attio.getManyRecords",
      "attio.listEntries",
      "attio.getEntry",
      "attio.listMembers",
      "imap.listFolders",
      "imap.folderStatus",
      "imap.scanMessages",
      "imap.listMessages",
      "imap.searchMessages",
      "imap.getMessages",
      "imap.stageAttachment",
      "github.listRepos",
      "github.getRepo",
      "github.listWorkflows",
      "github.listRuns",
      "github.getRun",
      "github.listJobs",
      "github.getJobLog",
      "github.listChecks",
      "github.listPulls",
      "github.getPull",
      "github.listPullFiles",
      "github.listPullReviews",
      "models.decide",
      "models.generate"
    ]),
    instance: Schema.String,
    /**
     * Set only when the answer proves the call never reached the door, such as a host without the
     * route; a transport failure leaves it unknown.
     */
    sent: Schema.optionalKey(Schema.Literal(false)),
    cause: Schema.optionalKey(Schema.Redacted(Schema.Defect()))
  }
) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  get details() {
    return this.sent === false ? { sent: false } : undefined;
  }
  override get message() {
    return `patchy dev couldn't ${this.op.startsWith("models.") ? "call" : "read"} ${integrations[this.op]} through ${this.instance}: it can't be reached or answered unexpectedly. Other dev work keeps going.`;
  }
}

/** The instance refused the read; the patch sees the refusal the instance sent. */
export class Refused extends Schema.TaggedError<Refused>()("DevDoorRefused", {
  status: Schema.Int,
  failure: RuntimeFailure
}) {
  get code() {
    return this.failure.code;
  }
  override get message() {
    return this.failure.error;
  }
  get retryAfterSeconds() {
    return this.failure.retryAfter;
  }
  get limitId() {
    return this.failure.limitId;
  }
  get scope() {
    return this.failure.scope;
  }
  get value() {
    return this.failure.value;
  }
  get details() {
    return this.failure.details;
  }
  get correlationId() {
    return this.failure.correlationId;
  }
  get integrationOperation() {
    return this.failure.operation;
  }
}

const decodeSuccess = Schema.decodeUnknownOption(RuntimeSuccess);
const decodeMeta = Schema.decodeUnknownOption(Schema.fromJsonString(DevAttachmentMeta));
const decodeFailure = Schema.decodeUnknownOption(RuntimeFailure);
const decodeGuard = Schema.decodeUnknownOption(RateLimited);
/*
 * The instance's own answers before anything could be sent, exactly: the same status from
 * something in front of the instance may follow a call that was sent.
 */
const exactly = { onExcessProperty: "error" } as const;
/** The API's one 401. */
const decodeUnauthorized = Schema.decodeUnknownOption(Unauthorized, exactly);
/** The per-address limit's own 429. */
const decodeOwnGuard = Schema.decodeUnknownOption(
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Literal("Rate limit exceeded."),
    code: Schema.Literal("rate_limited"),
    retryAfterSeconds: Schema.Int
  }),
  exactly
);
/** The API's answer to a route it doesn't have. */
const decodeAbsent = Schema.decodeUnknownOption(
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.Literal("Not found.") }),
  exactly
);

/**
 * What a response other than 200 says, in the instance's wire: a refused key whatever its body
 * says, a runtime failure as sent, or the per-address limit that answers before the door. For a
 * model call, `unsent`, the instance's own refusals from before anything could be sent say so,
 * each matched exactly: the API's one 401, the per-address limit's own 429, and the API's 404 for
 * a host without the route. The same status from anything in front of the instance could follow
 * a call that was sent, so it leaves that unknown and, being no refusal of the instance's, reads
 * as the instance answering unexpectedly rather than with its advice; a door refusal says for
 * itself.
 */
const refused = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  failed: (cause?: unknown, sent?: false) => InstanceUnavailable,
  unsent = false
) {
  const body = yield* Effect.result(response.json);
  const failure =
    body._tag === "Success" ? decodeFailure(body.success) : Option.none<RuntimeFailure>();
  // Which of `body`'s exact answers it is, if it was read.
  const is = (decode: (input: unknown) => Option.Option<unknown>) =>
    body._tag === "Success" && Option.isSome(decode(body.success));
  // A model call's 401 from in front of the instance isn't its key's refusal.
  if (response.status === 401 && (!unsent || Option.isSome(failure) || is(decodeUnauthorized))) {
    const details = Option.isSome(failure) ? failure.value.details : undefined;
    return yield* new KeyRefused({
      ...(Option.isSome(failure) && failure.value.correlationId !== undefined
        ? { correlationId: failure.value.correlationId }
        : {}),
      ...(details !== undefined
        ? { details }
        : unsent && is(decodeUnauthorized)
          ? { details: { sent: false } }
          : {})
    });
  }
  if (body._tag === "Failure") return yield* failed(body.failure);
  if (Option.isSome(failure))
    return yield* new Refused({ status: response.status, failure: failure.value });
  // Nor is a 429 from in front of it the per-address limit.
  const guard =
    response.status === 429 && (!unsent || is(decodeOwnGuard))
      ? decodeGuard(body.success)
      : Option.none();
  if (Option.isSome(guard))
    return yield* new Refused({
      status: 429,
      failure: {
        ok: false,
        source: "patchy",
        code: "rate_limited",
        error: `The instance is limiting requests from this address. Try again in ${guard.value.retryAfterSeconds} seconds.`,
        limitId: "rate.protectedApi.perMinute",
        scope: registry["rate.protectedApi.perMinute"].scope,
        retryAfter: guard.value.retryAfterSeconds,
        ...(unsent ? { details: { sent: false } } : {})
      }
    });
  const absent = unsent && response.status === 404 && is(decodeAbsent);
  return yield* failed(undefined, absent ? false : undefined);
});

/** Where the instance is and the key dev reads with; absent when no live integration is declared. */
export interface Instance {
  readonly apiUrl: string;
  readonly token: Option.Option<Redacted.Redacted>;
}

/**
 * One read through the door: the instance's answer through `decode`, which holds it to the
 * operation's wire, or the refusal the instance sent. The local runtime's deadline interrupts the
 * request; the instance keeps its own.
 */
export const read = Effect.fn("DevDoor.read")(function* <A>(
  instance: Instance,
  /** The arguments are the instance's to check; `decode` holds the answer to the wire. */
  payload: Pick<DevRead, "op" | "connection"> & { readonly args: unknown },
  decode: (value: unknown) => Option.Option<A>
) {
  return yield* post(DEV_READ_PATH, instance, payload, decode);
});

/**
 * One model call through the door, made for real on the company's provider: its answer through
 * `decode`, or the refusal the instance sent, which says whether anything was sent. The caller
 * bounds the request by its action's deadline; the instance by `payload.expiresAt` too. Untraced,
 * its HTTP request included, as the provider's request is: a span's exit would keep the bearer,
 * the input and the model's answer. Sent once: it never follows a redirect, which would resend
 * the call, its input included, to wherever it points, and its body can't be replayed, as Node's
 * fetch replays one after a 421; a redirect leaves it unknown whether anything was sent.
 */
export const model = Effect.fnUntraced(function* <A>(
  instance: Instance,
  payload: DevModelCall,
  decode: (value: unknown) => Option.Option<A>
) {
  const fetch = yield* FetchHttpClient.Fetch;
  return yield* post(DEV_MODEL_PATH, instance, payload, decode).pipe(
    Effect.provideService(FetchHttpClient.Fetch, once(fetch)),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.withTracerEnabled(false)
  );
});

/**
 * `fetch` with a buffered body sent as a one-shot stream of the same bytes, with its length
 * declared: the request is the same on the wire, but fetch has no source to send it from again.
 * Node's replays a body it holds on a new connection when an answer is 421 Misdirected Request.
 */
const once =
  (fetch: typeof globalThis.fetch): typeof globalThis.fetch =>
  (input, init) => {
    const body = init?.body;
    if (typeof body !== "string" && !(body instanceof Uint8Array)) return fetch(input, init);
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    const headers = new Headers(init?.headers);
    headers.set("content-length", String(bytes.byteLength));
    // A stream body is sent half-duplex: the whole request goes before the answer is read.
    const sent: RequestInit & { readonly duplex: "half" } = {
      ...init,
      headers,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        }
      }),
      duplex: "half"
    };
    return fetch(input, sent);
  };

/** `payload` posted to the door at `path` with this machine's key, answered in its wire. */
const post = Effect.fnUntraced(function* <A>(
  path: string,
  instance: Instance,
  payload: { readonly op: InstanceUnavailable["op"] },
  decode: (value: unknown) => Option.Option<A>
) {
  const http = yield* HttpClient.HttpClient;
  const model = payload.op.startsWith("models.");
  const failed = (cause?: unknown, sent?: false) =>
    new InstanceUnavailable({
      op: payload.op,
      instance: instance.apiUrl,
      ...(sent === false ? { sent } : {}),
      ...(cause === undefined ? {} : { cause: Redacted.make(cause) })
    });
  if (Option.isNone(instance.token))
    return yield* new KeyRefused(model ? { details: { sent: false } } : {});
  const response = yield* http
    .execute(
      HttpClientRequest.post(`${instance.apiUrl}/api${path}`).pipe(
        HttpClientRequest.bearerToken(instance.token.value),
        HttpClientRequest.bodyJsonUnsafe(payload)
      )
    )
    .pipe(Effect.mapError(failed));
  // A model call's redirect isn't followed, and may come from anything in front of the instance.
  if (model && response.status >= 300 && response.status < 400) return yield* failed();
  if (response.status === 200) {
    const body = yield* Effect.result(response.json);
    if (body._tag === "Failure") return yield* failed(body.failure);
    const value = Option.flatMap(decodeSuccess(body.success), (success) => decode(success.value));
    return Option.isSome(value) ? value.value : yield* failed();
  }
  return yield* refused(response, failed, model);
});

/**
 * One attachment through the door: its bytes, read up to `maxBytes`, held to the size and sha256
 * the instance stated before the caller stages anything. A transfer that ends short or differs is
 * `InstanceUnavailable`; one past `maxBytes` is refused `too_large` as it streams, read no further.
 */
export const attachment = Effect.fn("DevDoor.attachment")(function* (
  instance: Instance,
  payload: DevAttachment,
  maxBytes: number
) {
  const http = yield* HttpClient.HttpClient;
  const cryptography = yield* Cryptography.Cryptography;
  const failed = (cause?: unknown) =>
    new InstanceUnavailable({
      op: payload.op,
      instance: instance.apiUrl,
      ...(cause === undefined ? {} : { cause: Redacted.make(cause) })
    });
  if (Option.isNone(instance.token)) return yield* new KeyRefused({});
  const response = yield* http
    .execute(
      HttpClientRequest.post(`${instance.apiUrl}/api${DEV_ATTACHMENT_PATH}`).pipe(
        HttpClientRequest.bearerToken(instance.token.value),
        HttpClientRequest.bodyJsonUnsafe(payload)
      )
    )
    .pipe(Effect.mapError(failed));
  if (response.status !== 200) return yield* refused(response, failed);
  const header = response.headers[DEV_ATTACHMENT_HEADER];
  const meta = decodeMeta(
    header === undefined ? "" : Buffer.from(header, "base64url").toString("utf8")
  );
  if (Option.isNone(meta)) return yield* failed();
  const tooLarge = new Runtime.TooLarge({ maxBytes, limitId: "files.stage.bytes" });
  if (meta.value.size > maxBytes) return yield* tooLarge;
  const chunks: Uint8Array[] = [];
  let received = 0;
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      received += chunk.byteLength;
      if (received > maxBytes) return Effect.fail(tooLarge);
      chunks.push(chunk);
      return Effect.void;
    }),
    Effect.catchTag("HttpClientError", (cause) => Effect.fail(failed(cause)))
  );
  const bytes = new Uint8Array(Buffer.concat(chunks, received));
  if (received !== meta.value.size || (yield* cryptography.sha256(bytes)) !== meta.value.sha256)
    return yield* failed(new Error("The attachment's transfer ended short or differed."));
  return { bytes, meta: meta.value };
});
