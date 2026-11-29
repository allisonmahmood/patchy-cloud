/**
 * Azure OpenAI's adapter: text on the company's resource's Responses API, `POST
 * /openai/v1/responses` on the v1 API, which needs no `api-version`, through OpenAI's own text
 * calls (`OpenAi.generating`) at the resource's address, made from its name. The company's key goes
 * in `api-key`, the one credential, and nothing else of Patchy's: no storage directive (the
 * resource's own settings decide what is kept), no trace headers, no tool definition, no previous
 * response. A role's model is the name of a deployment on the resource. Azure's v1 API has no
 * decision endpoint, so a decision call is refused with nothing sent.
 * `Models.capabilities["azure-openai"]` names the pages each behaviour was read from.
 *
 * How a call ended is read as OpenAI's is, and Azure's guardrails (content filters) are its
 * refusals: a blocked input answers 400 `content_filter`, a blocked output stops `incomplete` for
 * `content_filter`, and any of the answer's `content_filters` saying `blocked` is a refusal too.
 * Its 429 is its rate limit, waited out by `retry-after-ms`; Azure documents no credit or spend
 * refusal.
 */
import type { HandlerSchema, ModelsDecided } from "@patchy/api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import * as OpenAi from "./OpenAi.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/** Where `{resource}` is the resource's name; no admin types a host. */
export const ORIGIN = "https://{resource}.openai.azure.com";
const RESOURCE = "{resource}";
/** The header the key goes in, which Effect doesn't redact by default. */
const KEY_HEADER = "api-key";
/** The documented limit on a structured output's schema: object properties in all. */
const FIELDS = 100;

/** A 2xx answer as OpenAI's is read, and whether any of its guardrail results says blocked. */
type Envelope = OpenAi.Envelope & { readonly blocked: boolean };
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const parsed = (body: string) => Option.getOrUndefined(decodeJson(body));

/**
 * Whether the answer's `content_filters` hold a result that blocked its content, read entry by
 * entry, so one entry Patchy can't read doesn't hide another that says blocked.
 */
const blockedIn = (body: unknown) =>
  Predicate.isObject(body) &&
  Array.isArray(body.content_filters) &&
  body.content_filters.some((result) => Predicate.isObject(result) && result.blocked === true);

/** Milliseconds as whole seconds, at least 1; none unless it is a count of them. */
const seconds = (millis: string | undefined) =>
  millis === undefined || !/^\d+$/.test(millis.trim())
    ? undefined
    : Math.max(1, Math.ceil(Number(millis) / 1_000));

const reading: Wire.Reading<Envelope> = {
  envelope: (body) => {
    const read = OpenAi.reading.envelope(body);
    return read === undefined ? undefined : { ...read, blocked: blockedIn(parsed(body)) };
  },
  usage: OpenAi.usageOf,
  // `{ error: { code, message } }` as the guides show it, or the reference's flat `{ code }`.
  refusal: (body) => {
    const whole = parsed(body);
    const error =
      Predicate.isObject(whole) && Predicate.isObject(whole.error) ? whole.error : whole;
    if (!Predicate.isObject(error)) return {};
    return {
      ...(typeof error.type === "string" ? { type: error.type } : {}),
      ...(typeof error.code === "string" ? { code: error.code } : {})
    };
  },
  // A 429 is the deployment's rate limit or the service's capacity, both waited out.
  quota: () => false,
  // A guardrail that blocks the input answers 400 with this code.
  filtered: (status, error) => status === 400 && error?.code === "content_filter",
  retryAfter: (headers, now) =>
    seconds(headers["retry-after-ms"]) ?? Wire.retryAfter(headers["retry-after"], now)
};

/** How a text answer ended: a guardrail that blocked it is a refusal, then as OpenAI's ends. */
const ending = (envelope: Envelope | undefined, maxOutputTokens: number) =>
  envelope?.blocked === true
    ? new Errors.Refused({ usage: OpenAi.usageOf(envelope) })
    : OpenAi.ending(envelope, maxOutputTokens);

/**
 * The stored credentials on the request: the resource's name in its address and the key in
 * `api-key`. Credentials that don't name a resource as Azure does send nothing.
 */
const credential: Wire.Credential = (request, sealed) =>
  Option.match(Models.readAzureCredentials(sealed), {
    onNone: () => Result.fail(new Errors.Unavailable({ reason: "key", sent: false })),
    onSome: ({ resource, key }) =>
      Result.succeed(
        HttpClientRequest.setHeader(
          HttpClientRequest.setUrl(request, request.url.replace(RESOURCE, resource)),
          KEY_HEADER,
          key
        )
      )
  });

/** Every object's fields in an output, nested ones included. */
const fieldsOf = (descriptor: HandlerSchema): number => {
  switch (descriptor.kind) {
    case "object":
      return Object.values(descriptor.fields).reduce((sum, field) => sum + 1 + fieldsOf(field), 0);
    case "array":
      return fieldsOf(descriptor.element);
    case "nullable":
      return fieldsOf(descriptor.value);
    default:
      return 0;
  }
};

/**
 * Azure OpenAI's adapter over the process's HTTP client, at `origin`: its own resource's address
 * in production, or one origin a fake serves. A published call passes the host's admission queue
 * before it gets here.
 */
export const make = Effect.fn("ModelsAzureOpenAi.make")(function* (origin: string) {
  const http = yield* HttpClient.HttpClient;
  const generate = OpenAi.generating(http, {
    api: `${origin}/openai/v1`,
    credential,
    reading,
    ending
  });

  /** Azure's v1 API has no decision endpoint, so nothing is sent. */
  const decide = <E>(): Effect.Effect<ModelsDecided, Errors.CallError | E> =>
    Effect.fail(new Errors.Unavailable({ reason: "model", sent: false }));

  return {
    decide,
    // A schema past the documented object properties isn't one structured outputs take.
    generate: (target, args, schema, dispatch) =>
      args.output !== undefined && fieldsOf(args.output) > FIELDS
        ? Effect.fail(new Errors.InvalidRequest({ reason: "output", sent: false, fields: FIELDS }))
        : generate(target, args, schema, dispatch).pipe(
            Effect.updateService(Headers.CurrentRedactedNames, (names) => [...names, KEY_HEADER])
          )
  } satisfies Source.Adapter;
});
