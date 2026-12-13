/**
 * The instance over HTTP: the client derived from `@patchy/api`, pointed at
 * the resolved instance, and the one place a refusal or a failed request is
 * turned into a `CliError` whose kind says who has to act. Every request names
 * the CLI's release, command and coding agent in its `Patchy-Cli` header.
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpApi from "effect/http-api/HttpApi";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import {
  Authorization,
  authorizationClient,
  type CliCommand,
  formatPatchyCli,
  makeClient,
  PATCHY_CLI_HEADER,
  PATCHY_SETUP_HEADER,
  type PatchyApi,
  PublishCreated,
  type PublishRequest,
  PublishUpdated,
  integrations
} from "@patchy/api";
import {
  bodyCutOff,
  LocalError,
  RejectedError,
  UnreachableError,
  unreachableReason
} from "./CliError.js";
import * as CodingAgent from "./CodingAgent.js";
import * as Instance from "./Instance.js";
import { RELEASE } from "./release.js";

/** Retained receipts may predate description and artifact metadata. Validate them when present. */
const PublishReceipt = Schema.Struct({
  ...PublishCreated.fields,
  artifacts: Schema.optionalKey(PublishCreated.fields.artifacts),
  description: Schema.optionalKey(PublishCreated.fields.description),
  descriptionUpdatedAt: Schema.optionalKey(PublishCreated.fields.descriptionUpdatedAt)
});
const decodePublishReceipt = Schema.decodeUnknownEffect(PublishReceipt);
const encodePublish = Schema.encodeSync(Schema.Union([PublishCreated, PublishUpdated]));

/** The command this process runs; every command that reaches the instance provides it. */
export class CurrentCommand extends Context.Service<CurrentCommand, CliCommand>()(
  "patchy/Api/CurrentCommand"
) {}

/**
 * Puts a response body that stopped arriving first in a failed call's cause. For a declared
 * refusal status whose body didn't decode, the generated client fails with the status first and
 * the body's failure after it, and `Effect.catch` hands on only the first, so a dropped connection
 * would read as the instance's answer. The status stays in the cause.
 */
const cutOffFirst = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.catchCause(effect, (cause) => {
    const cut = cause.reasons.find(
      (reason) =>
        Cause.isFailReason(reason) &&
        HttpClientError.isHttpClientError(reason.error) &&
        bodyCutOff(reason.error)
    );
    return Effect.failCause(
      cut === undefined
        ? cause
        : Cause.fromReasons([cut, ...cause.reasons.filter((reason) => reason !== cut)])
    );
  });

/** Public login requests need no bearer; protected calls supply one explicitly. */
export const client = (token?: Redacted.Redacted) =>
  Effect.gen(function* () {
    const instance = yield* Instance.Instance;
    const http = yield* HttpClient.HttpClient;
    const header = formatPatchyCli({
      cliVersion: RELEASE,
      cliCommand: yield* CurrentCommand,
      agent: yield* CodingAgent.detect
    });
    return yield* makeClient(instance.apiUrl, cutOffFirst).pipe(
      Effect.provide(
        token === undefined
          ? HttpApiMiddleware.layerClient(Authorization, ({ next, request }) => next(request))
          : authorizationClient(token)
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.mapRequest(http, HttpClientRequest.setHeader(PATCHY_CLI_HEADER, header))
      )
    );
  });

/** Every integration this release decodes, as connection listings ask for them. */
export const decodable = integrations.join(",");

/** The instance's typed client, as `client` builds it. */
export type Client = Effect.Success<ReturnType<typeof client>>;

/** Preserve generated transport/refusals; only a recovered attempt may use an old receipt. */
export const publish = Effect.fn("Api.publish")(function* (
  token: Redacted.Redacted,
  payload: PublishRequest,
  replay: boolean
) {
  const http = yield* HttpClient.HttpClient;
  const observed: { response?: HttpClientResponse.HttpClientResponse } = {};
  const api = yield* client(token).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.tap(http, (response) =>
        Effect.sync(() => {
          observed.response = response;
        })
      )
    )
  );
  const result = yield* api.publish({ payload }).pipe(Effect.result);
  const response = observed.response;
  if (
    replay &&
    response !== undefined &&
    (response.status === 200 || response.status === 201) &&
    (result._tag === "Success" || Schema.isSchemaError(result.failure))
  ) {
    const document = yield* response.json;
    return { published: yield* decodePublishReceipt(document), document };
  }
  if (result._tag === "Failure") {
    const error = result.failure;
    return yield* Effect.fail(isRefusal(error) ? { ...error, status: response?.status } : error);
  }
  return { published: result.success, document: encodePublish(result.success) };
});

type PatchyGroups = typeof PatchyApi extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;
/** Every `code` a declared refusal can carry, read off `PatchyApi`'s error schemas. */
export type RefusalCode = Extract<
  HttpApiEndpoint.Errors<HttpApiGroup.Endpoints<PatchyGroups>>,
  { readonly code: unknown }
>["code"];

/** What any refusal on the wire looks like: `{ ok: false, error }`, or the 422's `errors`. */
export interface Refusal {
  readonly ok: false;
  readonly error?: string;
  readonly errors?: ReadonlyArray<string>;
  readonly code?: RefusalCode;
  /** Internal only: the publish transport observed this before wire decoding. */
  readonly status?: number | undefined;
}

export type ClientFailure = Refusal | HttpClientError.HttpClientError | Schema.SchemaError;

export const isRefusal = (error: ClientFailure): error is Refusal => "ok" in error;

/**
 * Whether a call's answer was a declared refusal status whose body didn't decode. The generated
 * client fails with the status and the decode failure together, and the status alone would read
 * as the instance's refusal; the answer couldn't be read, so it is no answer at all.
 */
export const isUnreadableRefusal = <E extends ClientFailure>(cause: Cause.Cause<E>): boolean => {
  const errors = cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
  return (
    errors.some(
      (error) =>
        !isRefusal(error) &&
        error._tag === "HttpClientError" &&
        error.reason._tag === "StatusCodeError"
    ) &&
    errors.some(
      (error) =>
        !isRefusal(error) &&
        (error._tag === "SchemaError" ||
          error.reason._tag === "DecodeError" ||
          error.reason._tag === "EmptyBodyError")
    )
  );
};

/** Wire literal of the patch-route 404; `publish` and `delete` each turn it into their next action. */
export const PATCH_NOT_FOUND = "Patch not found.";

/**
 * ADR-0004's definitive publish refusals: the instance decided this attempt, so
 * the caller clears its key. Admission refusals (including authentication, quota
 * and rate limits) cannot tell whether an earlier send committed, so they keep it.
 */
export const isDefinitivePublishRefusal = (error: ClientFailure, update: boolean): boolean =>
  isRefusal(error) &&
  (error.status === 413 ||
    (error.status === 422 &&
      (error.code === "release_mismatch" ||
        error.code === "invalid_manifest" ||
        error.code === "tier_mismatch" ||
        error.code === "tier2_not_public" ||
        error.code === "has_primitives" ||
        error.code === "patch_not_openable" ||
        error.code === "connection_not_connected" ||
        error.code === "stale_generated" ||
        error.code === "not_additive" ||
        error.code === "reserved_name" ||
        error.code === "invalid_description" ||
        error.errors !== undefined)) ||
    (error.status === 409 &&
      (error.code === "publish_key_conflict" ||
        error.code === "name_taken" ||
        error.code === "behind" ||
        error.code === "has_dependants" ||
        error.code === "patch_retired" ||
        error.code === "patch_deleted")) ||
    (error.status === 400 &&
      (error.code === "invalid_audience_teams" ||
        error.code === "audience_excludes_owner" ||
        error.code === "owner_access_lost" ||
        error.code === "connection_access_denied" ||
        error.code === "upgrade_required")) ||
    (error.status === 403 && error.code === "not_owner") ||
    (error.status === 404 && update && error.error === PATCH_NOT_FOUND));

/** A refusal relayed from an installed CLI's failure document may carry another release's codes. */
type RelayedRefusal = Omit<Refusal, "code"> & { readonly code?: string };

/** Generic refusal text includes the wire's optional validation errors. */
export const refusalMessage = (refusal: RelayedRefusal, fallback: string): string => {
  const errors = refusal.errors ?? [];
  const details = errors.length > 0 ? `\n- ${errors.join("\n- ")}` : "";
  return `${refusal.error ?? fallback}${details}`;
};

const decodeRefusal = Schema.decodeUnknownOption(RejectedError.fields.refusal);

/** Both wire responses and installed CLI failures carry the same refusal context. */
export const fromRefusal = (error: RelayedRefusal, fallback: string): RejectedError => {
  const decoded = decodeRefusal(error);
  const message = refusalMessage(error, fallback);
  return new RejectedError({
    refusal: Option.isSome(decoded)
      ? { ...decoded.value, error: message }
      : { ok: false, error: message, ...(error.code === undefined ? {} : { code: error.code }) },
    ...(Option.isNone(decoded) ? { hint: message } : {}),
    cause: error
  });
};

/**
 * Status → kind. A refusal the wire describes is the instance's answer
 * (`rejected`); a transport failure, a 5xx or an undeclared status, or a body
 * the schemas cannot read is no answer at all (`unreachable`).
 */
export const classify = (
  error: ClientFailure,
  fallback: string
): Effect.Effect<never, RejectedError | UnreachableError | LocalError, Instance.Instance> =>
  Effect.gen(function* () {
    const { apiUrl } = yield* Instance.Instance;
    if (isRefusal(error)) return yield* fromRefusal(error, fallback);
    if (error._tag === "SchemaError") {
      return yield* new UnreachableError({
        instanceUrl: apiUrl,
        reason: "decode",
        message: `${apiUrl} answered with a body the CLI could not read.`,
        cause: error
      });
    }
    const reason = error.reason;
    switch (reason._tag) {
      case "TransportError":
        return yield* new UnreachableError({
          instanceUrl: apiUrl,
          reason: "transport",
          message:
            `${apiUrl} could not be reached.\n` +
            "Check the address and your network connection, then run the same command again.",
          cause: error
        });
      case "InvalidUrlError":
        return yield* new LocalError({ message: `Invalid API URL: ${apiUrl}`, cause: error });
      case "EncodeError":
        return yield* new LocalError({
          message: `The request could not be encoded.`,
          cause: error
        });
      default: {
        const { status } = reason.response;
        if (status === 503 && reason.response.headers[PATCHY_SETUP_HEADER] === "required") {
          return yield* new UnreachableError({
            instanceUrl: apiUrl,
            reason: "setup",
            message: `${apiUrl} isn't set up yet. Ask the operator to open the private setup link from docker compose logs patchy, then try again.`,
            cause: error
          });
        }
        if (status >= 400 && status < 500) {
          return yield* new RejectedError({
            refusal: { ok: false, error: `${apiUrl} answered ${status}.` },
            cause: error
          });
        }
        // A status nothing describes, or a body that stopped arriving or could not be read.
        return yield* new UnreachableError({
          instanceUrl: apiUrl,
          reason: unreachableReason(error),
          message: `${apiUrl} answered ${status}. Try again later, or tell the operator.`,
          cause: error
        });
      }
    }
  });
