/**
 * Anthropic's adapter: text on its Messages API (`POST /v1/messages`) through Effect's
 * `LanguageModel`, at its one fixed address, naming API version `2026-10-21`, with the company's
 * key as a bearer token, the one credential, and nothing else of Patchy's: no storage directive
 * (the API has none; the key's organization decides what is kept), no trace headers, no beta
 * header, no tool definition, no fallback model, no thread or earlier message to continue.
 * Anthropic has no decision endpoint, so a decision call is refused with nothing sent.
 * `Models.capabilities.anthropic` names the pages each behaviour was read from.
 *
 * How a call ended is read from the answer's own `stop_reason` before anything decodes its
 * content: `refusal` is `model_refused`, `max_tokens` and `model_context_window_exceeded` are
 * `output_truncated`, `end_turn` is an answer, and any other stop is `source_unavailable`. The
 * answer is the text of its `text` blocks; the thinking blocks Claude 5 models return by default,
 * and their signatures, are never returned or recorded. A typed output goes as native structured
 * output (`output_config.format`) to the models documented for it, within the documented schema
 * limits, and otherwise as a request for JSON in the instructions, never as a tool; either way the
 * text is checked on the host, matching an enum's value without regard to case, as the
 * documentation says to.
 */
import type {
  HandlerSchema,
  ModelsDecided,
  ModelsGenerateArgs,
  ModelsGenerated
} from "@patchy/api";
import * as AnthropicClient from "@effect/ai-anthropic/AnthropicClient";
import * as AnthropicLanguageModel from "@effect/ai-anthropic/AnthropicLanguageModel";
import type * as AiError from "effect/ai/AiError";
import { toCodecAnthropic } from "effect/ai/AnthropicStructuredOutput";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Check from "./Check.js";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/** Anthropic's one origin; no admin types a host. */
export const ORIGIN = "https://api.anthropic.com";
/**
 * The newest API version. Against `2023-06-01` it only refuses what Patchy never sends: sampling
 * parameters, a document in an assistant turn, citations in a user turn.
 */
const VERSION = "2026-10-21";
/**
 * The query Effect's client adds to `/v1/messages`, which the API reference doesn't document; the
 * request goes to the documented path.
 */
const BETA = "?beta=true";

/** The models documented for native structured outputs. */
const structured: ReadonlyArray<string> = Models.capabilities.anthropic.text.typed;

const isNode = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What a 2xx answer says of how it ended, read leniently and on its own, so a content block or a
 * count that can't be read leaves a readable ending.
 */
const Ending = Schema.Struct({ stop_reason: Schema.optionalKey(Schema.NullOr(Schema.String)) });
const decodeEnding = Schema.decodeUnknownOption(Ending);
/**
 * A 2xx answer as read: its ending, and its usage and content as they came, read by `usageOf` and
 * `textOf`.
 */
type Envelope = typeof Ending.Type & { readonly usage?: unknown; readonly content?: unknown };
/** A refusal's body, `{ type: "error", error: { type, message, details? } }`, read leniently. */
const ErrorBody = Schema.Struct({
  error: Schema.Struct({
    type: Schema.optionalKey(Schema.NullOr(Schema.String)),
    details: Schema.optionalKey(Schema.Unknown)
  })
});
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * The codes of the limits that stop calls until an admin acts or the month turns: the tier's
 * monthly spend cap and a contract's spend limit. A spend limit the organization set itself
 * answers 400 `invalid_request_error` with no code, which the documentation says not to tell
 * apart by its message, so it reads as an invalid request.
 */
const spending = new Set(["enforced_spend_limit_reached", "contract_spend_limit_reached"]);

/** A count as the answer gave it, or null when it isn't one Patchy can read. */
const countOf = (value: unknown) => Wire.tokens(typeof value === "number" ? value : undefined);
/** A cache count, which the documentation lets be null or absent: none then. */
const cachedOf = (value: unknown) => (value === undefined || value === null ? 0 : countOf(value));

/**
 * What it counted, each count kept when it can be read whatever the others are: input is the
 * documented sum of uncached, cache-written and cache-read, unknown when any of them is or the sum
 * isn't a count Patchy can read.
 */
const usageOf = (envelope: Envelope | undefined) => {
  const usage = isNode(envelope?.usage) ? envelope.usage : {};
  const parts = [
    countOf(usage.input_tokens),
    cachedOf(usage.cache_creation_input_tokens),
    cachedOf(usage.cache_read_input_tokens)
  ];
  return {
    inputTokens: parts.includes(null)
      ? null
      : Wire.tokens(parts.reduce<number>((sum, part) => sum + (part ?? 0), 0)),
    outputTokens: countOf(usage.output_tokens)
  };
};

const reading: Wire.Reading<Envelope> = {
  envelope: (body) => {
    const parsed = Option.getOrUndefined(decodeJson(body));
    if (!isNode(parsed)) return undefined;
    return {
      ...Option.getOrElse(decodeEnding(parsed), () => ({})),
      usage: parsed.usage,
      content: parsed.content
    };
  },
  usage: usageOf,
  // Its code is `error.details.error_code`, where the error has one.
  refusal: (body) => {
    const error = Option.getOrUndefined(decodeErrorBody(body))?.error;
    const details = error?.details;
    const code =
      Predicate.isObject(details) && "error_code" in details ? details.error_code : undefined;
    return {
      ...(typeof error?.type === "string" ? { type: error.type } : {}),
      ...(typeof code === "string" ? { code } : {})
    };
  },
  // A billing problem is a 402; a spend cap is its code on a 429. Neither is read on another
  // status, so an overload or a key refusal stays what its status says.
  quota: (status, error) => status === 402 || (status === 429 && spending.has(error?.code ?? ""))
};

/**
 * How a text answer ended, from its own `stop_reason`: `undefined` when the model finished its
 * turn. A refusal is a refusal whatever text came before it. The documentation says a
 * non-streaming answer always has one, so an answer without one is no answer Patchy reads.
 */
const ending = (
  envelope: Envelope | undefined,
  maxOutputTokens: number
): Errors.CallError | undefined => {
  if (envelope === undefined) return new Errors.Unavailable({ reason: "answer", sent: true });
  const usage = usageOf(envelope);
  switch (envelope.stop_reason) {
    case undefined:
    case null:
    case "":
      return new Errors.Unavailable({ reason: "answer", sent: true, usage });
    case "end_turn":
      return undefined;
    case "refusal":
      return new Errors.Refused({ usage });
    case "max_tokens":
      return new Errors.OutputTruncated({ maxOutputTokens, usage });
    case "model_context_window_exceeded":
      return new Errors.OutputTruncated({ maxOutputTokens, stop: "context_window", usage });
    default:
      // A stop sequence, a tool call or a paused turn, none of which Patchy asks for.
      return new Errors.Unavailable({ reason: "stopped", sent: true, usage });
  }
};

/**
 * The answer: its `text` blocks, in order, or undefined when it can't be read: its content isn't a
 * list, an element of it isn't a block (an object with a non-empty string `type`), or a text block
 * has no text. A block of another type is passed over; an empty list is the empty answer the
 * documentation describes.
 */
const textOf = (envelope: Envelope | undefined): string | undefined => {
  const content = envelope?.content;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const block of content) {
    if (!isNode(block) || typeof block.type !== "string" || block.type === "") return undefined;
    if (block.type !== "text") continue;
    if (typeof block.text !== "string") return undefined;
    text += block.text;
  }
  return text;
};

/**
 * A parsed answer with each enum's value as the output declares it, where the answer differs from
 * exactly one declared value only in case: structured outputs don't guarantee an enum's
 * capitalization. Anything else is left as it came, for the schema to judge.
 */
const declaredCase = (descriptor: HandlerSchema, value: unknown): unknown => {
  switch (descriptor.kind) {
    case "enum": {
      if (typeof value !== "string" || descriptor.values.includes(value)) return value;
      const same = descriptor.values.filter(
        (declared) => declared.toLowerCase() === value.toLowerCase()
      );
      return same.length === 1 ? same[0] : value;
    }
    case "nullable":
      return value === null ? value : declaredCase(descriptor.value, value);
    case "array":
      return Array.isArray(value)
        ? value.map((element) => declaredCase(descriptor.element, element))
        : value;
    case "object":
      return Predicate.isObject(value) && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, field]) => [
              name,
              Object.hasOwn(descriptor.fields, name)
                ? declaredCase(descriptor.fields[name]!, field)
                : field
            ])
          )
        : value;
    default:
      return value;
  }
};

/**
 * The typed answer, checked on the host against the call's output, or nothing if it isn't one. A
 * field the output doesn't declare, at any depth, makes it none, as the schema sent says with
 * `additionalProperties: false`.
 */
const typedValue = (schema: Source.Output, output: HandlerSchema, text: string) =>
  Option.flatMap(decodeJson(text), (parsed) =>
    Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })(declaredCase(output, parsed))
  );

/** A typed output as the JSON Schema Anthropic is sent, natively or in the ask for JSON. */
const jsonSchemaOf = (schema: Source.Output) =>
  Effect.try({
    try: () => toCodecAnthropic(schema).jsonSchema,
    catch: () => new Errors.InvalidRequest({ reason: "output", sent: false })
  });

/**
 * The explicit limits structured outputs put on a request's schemas, from the documentation's
 * schema complexity limits: parameters not listed in `required`, and parameters that use `anyOf`
 * or a list of types. Past either the API answers 400, so such a schema goes as the ask for JSON.
 */
const OPTIONAL_LIMIT = 24;
const UNION_LIMIT = 16;
/**
 * Whether a JSON Schema can go natively: an object at its root, every node saying what it is with
 * `type`, `anyOf` or `$ref` as the documentation's rules cover, and within those limits, every
 * nested schema counting toward them. An empty object, which converts to a node with none of them,
 * is refused before it gets here, so no output Patchy builds fails the first two today; they stay
 * as the guard for a schema the converter leaves untyped.
 */
const sendable = (jsonSchema: unknown) => {
  let optional = 0;
  let unions = 0;
  let untyped = 0;
  const walk = (node: unknown): void => {
    if (!isNode(node) || !("type" in node || "anyOf" in node || "$ref" in node)) untyped++;
    if (!isNode(node)) return;
    if (Array.isArray(node.anyOf) || Array.isArray(node.type)) unions++;
    const required = Array.isArray(node.required) ? node.required : [];
    for (const [name, property] of Object.entries(isNode(node.properties) ? node.properties : {})) {
      if (!required.includes(name)) optional++;
      walk(property);
    }
    if (node.items !== undefined) walk(node.items);
    for (const branches of [node.anyOf, node.allOf])
      if (Array.isArray(branches)) branches.forEach(walk);
    for (const definitions of [node.$defs, node.definitions])
      if (isNode(definitions)) Object.values(definitions).forEach(walk);
  };
  walk(jsonSchema);
  return (
    isNode(jsonSchema) &&
    jsonSchema.type === "object" &&
    untyped === 0 &&
    optional <= OPTIONAL_LIMIT &&
    unions <= UNION_LIMIT
  );
};

// ---------- the key's check, its models, and a model by id ----------

/** `GET /v1/models` as read: the ids of the models the key's workspace can use. */
const ModelPage = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });
const decodeModelPage = Schema.decodeUnknownOption(Schema.fromJsonString(ModelPage));
const listed = Check.listReading(reading, (body) => Option.getOrUndefined(decodeModelPage(body)));
/** `GET /v1/models/{model_id}` as read: the model, an alias resolved to its id. */
const OneModel = Schema.Struct({ id: Schema.String });
const decodeOneModel = Schema.decodeUnknownOption(Schema.fromJsonString(OneModel));
const retrieved = Check.listReading(reading, (body) => Option.getOrUndefined(decodeOneModel(body)));
/** The key as a bearer token with the API's version, as a call carries them. */
const versioned: Wire.Credential = (request, key) =>
  Result.map(Wire.bearer(request, key), (keyed) =>
    HttpClientRequest.setHeader(keyed, "anthropic-version", VERSION)
  );

/**
 * Anthropic's codes, from its errors page: a 402 is billing, a 403 the key's permission, and an
 * organization Anthropic has put on hold answers 400 with its own code. Its spend cap on a 429 is
 * the reading's own.
 */
const reads: Check.Reads = (status, error) =>
  status === 402
    ? "quota"
    : status === 400 && error?.code === "organization_on_hold"
      ? "access"
      : undefined;

/**
 * The check, which spends nothing: List Models (`GET /v1/models`, as many as one page holds),
 * which generates no tokens and fills a text role's suggestions. A text role's model is looked up
 * by Get a Model (`GET /v1/models/{model_id}`), which takes an alias as well as an id: missing
 * only when its whole answer is `not_found_error`, a 404, and never on a status alone, which a
 * gateway's route or a body that never came could give. Anthropic serves no decision role.
 */
const checking = (http: HttpClient.HttpClient, origin: string) => {
  const list = (key: Redacted.Redacted<string>, ms: number) =>
    Check.read(http, `${origin}/v1/models?limit=${Check.LISTED}`, key, versioned, listed, ms);
  return {
    check: (key) =>
      Effect.flatMap(list(key, Check.CHECK_MS), (answer) => {
        const refused = Check.refusalOf("anthropic", answer, listed, reads);
        return refused === undefined ? Effect.void : Effect.fail(refused);
      }),
    models: (key) =>
      Effect.map(list(key, Check.SUGGEST_MS), (answer) =>
        Check.listed((answer.envelope?.data ?? []).map((model) => model.id))
      ),
    lookup: (key, _kind, model) =>
      Effect.map(
        Check.read(
          http,
          `${origin}/v1/models/${encodeURIComponent(model)}`,
          key,
          versioned,
          retrieved,
          Check.SUGGEST_MS
        ),
        (answer) =>
          Check.lookupOf(
            answer,
            (read) => read.status === 404 && read.error?.type === "not_found_error"
          )
      )
  } satisfies Pick<Source.Adapter, "check" | "models" | "lookup">;
};

/**
 * Anthropic's adapter over the process's HTTP client, at `origin`. A published call passes the
 * host's admission queue before it gets here.
 */
export const make = Effect.fn("ModelsAnthropic.make")(function* (origin: string) {
  const http = yield* HttpClient.HttpClient;

  /**
   * The provider's client for one call, reading the wire through `wire`. It holds no key, so it
   * sends no `x-api-key`: the final check answers the key, sent as a bearer token.
   */
  const client = <E>(wire: Wire.Wire<E, Envelope>, dispatch: Source.Dispatch<E>) =>
    AnthropicClient.layer({
      apiUrl: origin,
      apiVersion: VERSION,
      transformClient: (inner) =>
        Wire.guarded(
          wire,
          dispatch,
          reading
        )(
          inner.pipe(
            HttpClient.mapRequest((request) =>
              request.url.endsWith(`/v1/messages${BETA}`)
                ? HttpClientRequest.setUrl(request, request.url.slice(0, -BETA.length))
                : request
            )
          )
        )
    }).pipe(Layer.provide(Wire.transport(http, dispatch.attempt)));

  /** Anthropic has no decision endpoint, so nothing is sent. */
  const decide = <E>(): Effect.Effect<ModelsDecided, Errors.CallError | E> =>
    Effect.fail(new Errors.Unavailable({ reason: "model", sent: false }));

  const generate = <E>(
    target: Source.Target,
    args: typeof ModelsGenerateArgs.Type,
    schema: Source.Output | undefined,
    dispatch: Source.Dispatch<E>
  ): Effect.Effect<ModelsGenerated, Errors.CallError | E> =>
    Effect.gen(function* () {
      const jsonSchema = schema === undefined ? undefined : yield* jsonSchemaOf(schema);
      // Natively only to a model documented for it, and only a schema the documented rules and
      // limits cover; any other typed output is asked for as JSON, in the one request.
      const native =
        jsonSchema !== undefined && structured.includes(target.model) && sendable(jsonSchema);
      const ask = jsonSchema === undefined || native ? undefined : Wire.askForJson(jsonSchema);
      // Instructions and Patchy's own ask go in `system`, the input alone in the user turn.
      const prompt = [
        ...(args.instructions === undefined
          ? []
          : [{ role: "system" as const, content: args.instructions }]),
        ...(ask === undefined ? [] : [{ role: "system" as const, content: ask }]),
        { role: "user" as const, content: Wire.inputText(args.input) }
      ];
      const wire: Wire.Wire<E, Envelope> = {};
      // `structuredOutputs` is set from the documented list, never guessed from the model id,
      // so Effect never falls back to a tool for a typed output.
      const model = AnthropicLanguageModel.layer({
        model: target.model,
        config: {
          max_tokens: args.maxOutputTokens,
          structuredOutputs: native,
          midConversationSystemMessages: false
        }
      }).pipe(Layer.provide(client(wire, dispatch)));
      /** The answer's own ending decides, then its text; Effect's reading of it is never used. */
      const finished = (
        exit: Exit.Exit<unknown, AiError.AiError>
      ): Effect.Effect<ModelsGenerated, Errors.CallError | E> => {
        const usage = usageOf(wire.envelope);
        if (wire.status !== undefined) dispatch.attempt.usage = usage;
        const unread = Wire.unanswered(exit, wire, dispatch.attempt, reading);
        if (unread !== undefined) return Effect.fail(unread);
        const ended = ending(wire.envelope, args.maxOutputTokens);
        if (ended !== undefined) return Effect.fail(ended);
        const text = textOf(wire.envelope);
        if (text === undefined)
          return Effect.fail(new Errors.Unavailable({ reason: "answer", sent: true, usage }));
        if (schema === undefined || args.output === undefined)
          return Effect.succeed({ text, usage });
        return Option.match(typedValue(schema, args.output, text), {
          onNone: () => Effect.fail(new Errors.ShapeMismatch({ usage })),
          onSome: (value) => Effect.succeed({ value: value as typeof Schema.Json.Type, usage })
        });
      };
      const request: Effect.Effect<unknown, AiError.AiError, LanguageModel.LanguageModel> =
        native && schema !== undefined
          ? LanguageModel.generateObject({ prompt, schema, objectName: "output" })
          : LanguageModel.generateText({ prompt });
      return yield* Wire.sending(
        request.pipe(
          Effect.provide(model),
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isFailure(exit) && !Cause.hasFails(exit.cause)
              ? Effect.orDie(Effect.failCause(exit.cause))
              : finished(exit)
          )
        ),
        dispatch
      );
    });

  return { decide, generate, ...checking(http, origin) } satisfies Source.Adapter;
});
