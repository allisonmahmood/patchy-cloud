/**
 * Azure OpenAI's adapter: text on the company's resource's Responses API, `POST
 * /openai/v1/responses`, and decisions on its Decisions API, `POST /openai/v1/decisions`, both on
 * the v1 API, which needs no `api-version`, through OpenAI's own calls (`OpenAi.generating`,
 * `OpenAi.deciding`) at the resource's address, made from its name. The company's key goes in
 * `api-key`, the one credential, and nothing else of Patchy's: no storage directive, so Azure
 * keeps what its own defaults and the resource's arrangements say, no trace headers, no tool
 * definition, no previous response. A role's model is the name of a deployment on the resource,
 * which doesn't say which model it serves, so a decision goes to any; a deployment or region that
 * can't decide is Azure's to refuse. `Models.capabilities["azure-openai"]` names the pages each
 * behaviour was read from.
 *
 * How a call ended is read from the answer's own fields before anything decodes it, each on its
 * own, so one Patchy can't read leaves a readable refusal or cut-off and its counts; then as
 * OpenAI's ends. A success is an answer that says it completed, read whole, with text in it, and a
 * typed one is checked on the host, an undeclared field making it the wrong shape. A typed output
 * goes as structured output within its documented 100 object properties and five levels of
 * nesting, and past either as a request for JSON in the instructions, as on Bedrock; its whole
 * numbers go without the bounds the page lists as unsupported (`Integer`). The text is
 * the answer's messages but those marked `commentary`, a preamble before the final answer, for
 * plain text as for typed, as Effect reads typed text. Azure's guardrails (content filters) are its refusals: a blocked input answers
 * 400 `content_filter`, a blocked output stops `incomplete` for `content_filter`, and any of the
 * answer's `content_filters` saying `blocked` is a refusal too. Its 429 is its rate limit, waited
 * out by `retry-after-ms`; its quota and error pages give no credit or spend refusal.
 */
import type { ModelQuestion } from "@patchy/api";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Check from "./Check.js";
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
/**
 * The documented limits on a structured output's schema: "A schema can have up to 100 object
 * properties total, with up to five levels of nesting." A typed output past either is asked for as
 * JSON instead (`structurable`).
 */
const PROPERTIES = 100;
const LEVELS = 5;
/**
 * A typed output's whole number as Azure is sent it: the safe-integer check Effect's `Schema.Int`
 * makes, with `type: "integer"` alone as its JSON Schema. `Schema.Int` also sends the safe-integer
 * range as `minimum` and `maximum`, which the structured-outputs page lists as unsupported; that
 * range is Patchy's, not the builder's, and the host's check of every answer enforces it either way.
 */
export const Integer = Schema.Number.check(
  Schema.isInt({ toJsonSchema: () => ({ type: "integer" }) })
);

/**
 * A 2xx answer as Patchy reads it, in OpenAI's envelope's terms: its status, why it stopped short,
 * each count and each output element it could read. With them, whether an element, or a part of
 * a message, couldn't be read; the text of its text parts outside `commentary` messages, when it
 * has any, and whether a message supplying it isn't `completed`; whether any of its guardrail
 * results says blocked; and, for a decision, its answers as they came, before anything keeps one
 * per name or per value.
 */
type Envelope = OpenAi.Envelope & {
  readonly broken: boolean;
  readonly text: string | undefined;
  readonly unfinished: boolean;
  readonly blocked: boolean;
  readonly answers: ReadonlyArray<unknown> | undefined;
};
type Item = NonNullable<OpenAi.Envelope["output"]>[number];
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const parsed = (body: string) => Option.getOrUndefined(decodeJson(body));

/**
 * Whether the answer's `content_filters` hold a result that blocked its content, read entry by
 * entry, so one entry Patchy can't read doesn't hide another that says blocked.
 */
const blockedIn = (body: Readonly<Record<string, unknown>>) =>
  Array.isArray(body.content_filters) &&
  body.content_filters.some((result) => Predicate.isObject(result) && result.blocked === true);

/** A field as a string, or none. */
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/**
 * A 2xx answer, each of its parts read on its own: an element is an object with a non-empty
 * string `type`, and a message's part one too, a text part with its text.
 */
const envelopeOf = (body: string): Envelope | undefined => {
  const whole = parsed(body);
  if (!Predicate.isObject(whole)) return undefined;
  let broken = !Array.isArray(whole.output);
  let unfinished = false;
  let text: string | undefined;
  const output: Item[] = [];
  for (const item of Array.isArray(whole.output) ? whole.output : []) {
    if (!Predicate.isObject(item) || typeof item.type !== "string" || item.type === "") {
      broken = true;
      continue;
    }
    if (item.type !== "message") {
      output.push({ type: item.type });
      continue;
    }
    if (!Array.isArray(item.content)) broken = true;
    // A preamble before the final answer is never the answer's text.
    const preamble = item.phase === "commentary";
    const content: Array<{ readonly type: string }> = [];
    for (const part of Array.isArray(item.content) ? item.content : []) {
      const type = Predicate.isObject(part) ? stringOf(part.type) : undefined;
      const said = Predicate.isObject(part) ? stringOf(part.text) : undefined;
      if (type === undefined || type === "" || (type === "output_text" && said === undefined)) {
        broken = true;
        continue;
      }
      if (type === "output_text" && !preamble) text = (text ?? "") + said;
      content.push({ type });
    }
    const stopped = stringOf(item.status);
    // A message still being written, with text yet or not, leaves no final answer. A preamble's
    // own status neither supplies one nor stops it: it is left out of how the answer ended.
    if (!preamble && stopped !== "completed") unfinished = true;
    output.push({
      type: item.type,
      ...(stopped === undefined || preamble ? {} : { status: stopped }),
      content
    });
  }
  const status = stringOf(whole.status);
  const incomplete = Predicate.isObject(whole.incomplete_details)
    ? stringOf(whole.incomplete_details.reason)
    : undefined;
  const usage = Predicate.isObject(whole.usage) ? whole.usage : {};
  const count = (value: unknown) => (typeof value === "number" ? value : undefined);
  const inputTokens = count(usage.input_tokens);
  const outputTokens = count(usage.output_tokens);
  return {
    ...(status === undefined ? {} : { status }),
    ...(incomplete === undefined ? {} : { incomplete_details: { reason: incomplete } }),
    usage: {
      ...(inputTokens === undefined ? {} : { input_tokens: inputTokens }),
      ...(outputTokens === undefined ? {} : { output_tokens: outputTokens })
    },
    output,
    broken,
    text,
    unfinished,
    blocked: blockedIn(whole),
    answers: Array.isArray(whole.answers) ? whole.answers : undefined
  };
};

/** A probability: a number from 0 to 1. */
const probability = (value: unknown) => typeof value === "number" && value >= 0 && value <= 1;

/**
 * Whether an answer's `probabilities` give each of `asked` exactly once, as `keyOf` reads an
 * entry's, each with a probability, and nothing else.
 */
const covers = <K>(
  entries: unknown,
  asked: ReadonlyArray<K>,
  keyOf: (entry: Readonly<Record<string, unknown>>) => K | undefined
) => {
  if (!Array.isArray(entries) || entries.length !== asked.length) return false;
  const seen = new Set<K>();
  for (const entry of entries) {
    if (!Predicate.isObject(entry) || !probability(entry.probability)) return false;
    const key = keyOf(entry);
    if (key === undefined || !asked.includes(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
};

/**
 * Whether one answer, as it came, answers its question as asked, in the guide's shapes: a refusal;
 * a `predicate` with its probability; a `choice` of one option asked, with a probability for each
 * option asked, once; or a `score` within the levels asked, with a probability for each level's
 * index, once, under that level's own label.
 */
const answersAsAsked = (answer: Readonly<Record<string, unknown>>, question: ModelQuestion) => {
  if (answer.type === "refusal") return true;
  switch (question.type) {
    case "yesNo":
      return answer.type === "predicate" && probability(answer.probability);
    case "choice": {
      const options = Object.keys(question.options);
      return (
        answer.type === "choice" &&
        typeof answer.choice === "string" &&
        options.includes(answer.choice) &&
        covers(answer.probabilities, options, (entry) => stringOf(entry.value))
      );
    }
    case "scale": {
      const indices = question.levels.map((_, index) => index);
      return (
        answer.type === "score" &&
        typeof answer.score === "number" &&
        answer.score >= 0 &&
        answer.score <= question.levels.length - 1 &&
        covers(answer.probabilities, indices, (entry) =>
          typeof entry.value === "number" && entry.label === question.levels[entry.value]
            ? entry.value
            : undefined
        )
      );
    }
  }
};

/**
 * Whether a decision answers each question asked once, as asked, and nothing else, as the guide
 * gives one answer per question, matched by name, judged on the answers as they came.
 */
const answeredAsAsked = (
  envelope: Envelope | undefined,
  questions: Readonly<Record<string, ModelQuestion>>
) => {
  if (envelope?.answers === undefined) return false;
  const seen = new Set<string>();
  for (const answer of envelope.answers) {
    if (!Predicate.isObject(answer)) return false;
    const name = stringOf(answer.name);
    if (name === undefined || !Object.hasOwn(questions, name) || seen.has(name)) return false;
    if (!answersAsAsked(answer, questions[name]!)) return false;
    seen.add(name);
  }
  return seen.size === Object.keys(questions).length;
};

/**
 * Milliseconds as whole seconds, at least 1; none unless it is a count of them that makes a safe
 * integer of seconds. The ceiling is taken on the exact count, before it becomes a number, so a
 * count rounding would bring under the limit isn't kept.
 */
const seconds = (millis: string | undefined) => {
  if (millis === undefined || !/^\d+$/.test(millis.trim())) return undefined;
  const whole = (BigInt(millis.trim()) + 999n) / 1_000n;
  return whole <= BigInt(Number.MAX_SAFE_INTEGER) ? Math.max(1, Number(whole)) : undefined;
};

const reading: Wire.Reading<Envelope> = {
  envelope: envelopeOf,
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
  // A 403 is the resource's network rules or its suspension; the key's own refusal is a 401.
  access: (status) => status === 403,
  retryAfter: (headers, now) =>
    seconds(headers["retry-after-ms"]) ?? Wire.retryAfter(headers["retry-after"], now)
};

/**
 * How a text answer ended: a guardrail that blocked it is a refusal, then as OpenAI's ends; and a
 * success is one that says it completed, read whole, with text to return from messages that
 * completed.
 */
const ending = (
  envelope: Envelope | undefined,
  maxOutputTokens: number
): Errors.CallError | undefined => {
  if (envelope === undefined) return new Errors.Unavailable({ reason: "answer", sent: true });
  const usage = OpenAi.usageOf(envelope);
  if (envelope.blocked) return new Errors.Refused({ usage });
  const ended = OpenAi.ending(envelope, maxOutputTokens);
  if (ended !== undefined) return ended;
  return envelope.status !== "completed" ||
    envelope.broken ||
    envelope.unfinished ||
    envelope.text === undefined
    ? new Errors.Unavailable({ reason: "answer", sent: true, usage })
    : undefined;
};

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

/** `GET /openai/v1/models` as its reference gives it: a list of models, each with its id. */
const ModelList = Schema.Struct({
  object: Schema.Literal("list"),
  data: Schema.Array(Schema.Struct({ id: Schema.String }))
});
const decodeModelList = Schema.decodeUnknownOption(Schema.fromJsonString(ModelList));
const listed = Check.listReading(reading, (body) => Option.getOrUndefined(decodeModelList(body)));

const isNode = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether a typed output's JSON Schema, as structured output would send it, is within the
 * documented limits, read the careful way, since the page defines neither count: every object's
 * properties, at any depth, at most `PROPERTIES`; and at most `LEVELS` levels, a level being each
 * object, array or `anyOf` layer on the way down, the root's own object included. So a
 * `t.nullable(...)`, which converts to an `anyOf` around its value, is a level of its own. A
 * schema that refers to itself or a definition (`$ref`) can't be counted, so it isn't one.
 */
const structurable = (jsonSchema: JsonSchema.JsonSchema) => {
  let properties = 0;
  let counted = true;
  const levels = (node: unknown): number => {
    if (!isNode(node)) return 0;
    if ("$ref" in node) counted = false;
    const types = Array.isArray(node.type) ? node.type : [node.type];
    const children: Array<unknown> = [];
    if (isNode(node.properties)) {
      properties += Object.keys(node.properties).length;
      children.push(...Object.values(node.properties));
    }
    if (node.items !== undefined) children.push(node.items);
    if (Array.isArray(node.anyOf)) children.push(...node.anyOf);
    const layer =
      types.includes("object") || types.includes("array") || Array.isArray(node.anyOf) ? 1 : 0;
    return layer + Math.max(0, ...children.map(levels));
  };
  return levels(jsonSchema) <= LEVELS && properties <= PROPERTIES && counted;
};

/**
 * Azure OpenAI's adapter over the process's HTTP client, at `origin`: its own resource's address
 * in production, or one origin a fake serves. A published call passes the host's admission queue
 * before it gets here.
 */
export const make = Effect.fn("ModelsAzureOpenAi.make")(function* (origin: string) {
  const http = yield* HttpClient.HttpClient;
  const api = `${origin}/openai/v1`;

  const decide = OpenAi.deciding(
    http,
    { api, credential, reading, answered: answeredAsAsked },
    "any"
  );
  /** Effect redacts `authorization` in what it prints of a request, and not `api-key`. */
  const redacted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.updateService(Headers.CurrentRedactedNames, (names) => [...names, KEY_HEADER])
    );

  // The check, which spends nothing: `GET /openai/v1/models` at the resource, which lists the
  // models it serves and makes no generation; a 401 is the key, a 403 the resource's network
  // rules, and a name that doesn't resolve has no resource. Only the documented list envelope
  // passes, never another JSON value. It lists models, not the deployments a role's model names,
  // so it suggests nothing.
  const check = (key: Redacted.Redacted<string>) =>
    redacted(Check.read(http, `${api}/models`, key, credential, listed)).pipe(
      Effect.flatMap((answer) => {
        const refused = Check.refusalOf("azure-openai", answer, listed);
        return refused === undefined ? Effect.void : Effect.fail(refused);
      })
    );

  // A schema past the documented limits isn't one structured outputs take, so that output is
  // asked for as JSON in the instructions; every typed answer is checked on the host.
  const generate = OpenAi.generating(http, {
    api,
    credential,
    reading,
    ending,
    text: (envelope) => envelope?.text,
    asksForJson: (jsonSchema) => !structurable(jsonSchema)
  });

  return {
    check,
    models: () => Effect.succeed([]),
    decide: (target, args, dispatch) => redacted(decide(target, args, dispatch)),
    generate: (target, args, schema, dispatch) => redacted(generate(target, args, schema, dispatch))
  } satisfies Source.Adapter;
});
