/**
 * OpenAI's adapter: decisions on its Decisions API (`POST /v1/decisions`) through Effect's
 * `DecisionModel.decideSettled`, text on its Responses API (`POST /v1/responses`) through
 * `LanguageModel`, at its one fixed address with the company's key as a bearer token and nothing
 * else of Patchy's: no storage directive, no trace headers, no previous response, no tool
 * definition, no reasoning state to carry forward. A typed output goes as structured output within
 * the guide's limits on a schema's strings and nesting, and past them as a request for JSON in the
 * instructions, as on Azure past its own (`structurable`). `Models.capabilities.openai` names the
 * pages each behaviour was read from.
 *
 * Its text and decision calls serve any provider of OpenAI's Responses and Decisions APIs
 * (`generating`, `deciding`), each saying where its API is, how its key goes and how its answers
 * read.
 */
import type {
  ModelAnswer,
  ModelQuestion,
  ModelsDecideArgs,
  ModelsDecided,
  ModelsGenerateArgs,
  ModelsGenerated
} from "@patchy/api";
import * as OpenAiClient from "@effect/ai-openai/OpenAiClient";
import * as OpenAiDecisionModel from "@effect/ai-openai/OpenAiDecisionModel";
import * as OpenAiLanguageModel from "@effect/ai-openai/OpenAiLanguageModel";
import type * as AiError from "effect/ai/AiError";
import * as Decision from "effect/ai/Decision";
import * as DecisionModel from "effect/ai/DecisionModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import { toCodecOpenAI } from "effect/ai/OpenAiStructuredOutput";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as JsonSchema from "effect/JsonSchema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as Check from "./Check.js";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import type * as Source from "./Source.js";
import * as Typed from "./Typed.js";
import * as Wire from "./Wire.js";

/** OpenAI's one origin; its API is under `/v1`, and no admin types a host. */
export const ORIGIN = "https://api.openai.com";

/** The models OpenAI documents as answering decision calls. */
const decisionModels: ReadonlyArray<string> = Models.capabilities.openai.decision.models;

/** What a 2xx answer says of how it ended, read leniently from its bytes. */
const Envelope = Schema.Struct({
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  incomplete_details: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ reason: Schema.optionalKey(Schema.NullOr(Schema.String)) }))
  ),
  usage: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        input_tokens: Schema.optionalKey(Schema.NullOr(Schema.Number)),
        output_tokens: Schema.optionalKey(Schema.NullOr(Schema.Number))
      })
    )
  ),
  output: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          type: Schema.String,
          status: Schema.optionalKey(Schema.NullOr(Schema.String)),
          content: Schema.optionalKey(
            Schema.NullOr(Schema.Array(Schema.Struct({ type: Schema.String })))
          )
        })
      )
    )
  )
});
export type Envelope = typeof Envelope.Type;
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));
/** A refusal's body, `{ error: { type, code } }`, read leniently. */
const ErrorBody = Schema.Struct({
  error: Schema.Struct({
    type: Schema.optionalKey(Schema.NullOr(Schema.String)),
    code: Schema.optionalKey(Schema.NullOr(Schema.String)),
    message: Schema.optionalKey(Schema.NullOr(Schema.String))
  })
});
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody));

/** Spending limits OpenAI answers 429 with, which waiting doesn't clear. */
const quota = new Set([
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "billing_hard_limit_reached",
  "insufficient_quota"
]);

/** What a Responses answer says was counted. */
export const usageOf = (envelope: Envelope | undefined) => ({
  inputTokens: Wire.tokens(envelope?.usage?.input_tokens),
  outputTokens: Wire.tokens(envelope?.usage?.output_tokens)
});

/**
 * OpenAI's codes, from its error codes guide and its roles and permissions guide: a key without
 * the permission an endpoint needs, `/v1/models`'s `api.model.read`, is the key's permission; a
 * 401 is the key only as `invalid_api_key`, since an organization's membership and a project's IP
 * allowlist answer 401 too; a 403 is where Patchy calls from. Its spending limits, which waiting
 * doesn't clear, are the reading's own.
 */
const reads: Check.Reads = (status, error) =>
  (status === 401 || status === 403) && error?.code === "missing_scope"
    ? "permission"
    : status === 401
      ? error?.code === "invalid_api_key"
        ? "key"
        : "access"
      : status === 403
        ? "access"
        : undefined;

/** OpenAI's words for a key without a scope, naming it: "Missing scopes: model.request." */
const MISSING_SCOPE = /\bMissing scopes?: *[\w.]+/;

const reading: Wire.Reading<Envelope> = {
  envelope: (body) => Option.getOrUndefined(decodeEnvelope(body)),
  usage: usageOf,
  // A key without a scope is answered `missing_scope`, or with no code and words naming the scope,
  // which are marked `missing_scope` too, for a key check and a call alike; a refusal with a code
  // keeps it, whatever its words. The words are read for that alone, never kept.
  refusal: (body) => {
    const error = Option.getOrUndefined(decodeErrorBody(body))?.error;
    const code =
      typeof error?.code === "string"
        ? error.code
        : typeof error?.message === "string" && MISSING_SCOPE.test(error.message)
          ? "missing_scope"
          : undefined;
    return {
      ...(typeof error?.type === "string" ? { type: error.type } : {}),
      ...(code === undefined ? {} : { code })
    };
  },
  quota: (status, error) =>
    status === 429 && (quota.has(error?.code ?? "") || error?.type === "insufficient_quota"),
  // A call's refusal by the same codes as the key check's: a key without a scope this call needs
  // is the key's permission; a 401 that isn't the key, or a 403, is where Patchy calls from or
  // the account, which a new key won't change.
  reads: (status, error) => {
    const read = reads(status, error);
    return read === "access" || read === "permission" ? read : undefined;
  }
};

/**
 * How a text answer ended, from its own status: `undefined` when it completed and isn't a
 * refusal. An explicit refusal reports first, then the provider's filter, then a cut-off at
 * `maxOutputTokens`, then any other stop, a message that stopped short included.
 */
export const ending = (
  envelope: Envelope | undefined,
  maxOutputTokens: number
): Errors.CallError | undefined => {
  if (envelope === undefined) return new Errors.Unavailable({ reason: "answer", sent: true });
  const usage = usageOf(envelope);
  const reason = envelope.incomplete_details?.reason ?? undefined;
  const messages = (envelope.output ?? []).filter((item) => item.type === "message");
  // A message that stopped short leaves its answer unfinished, whatever the outer status says.
  const short = messages.some((item) => item.status === "incomplete");
  const status =
    envelope.status === "completed" || envelope.status === undefined || envelope.status === null
      ? reason !== undefined || short
        ? "incomplete"
        : "completed"
      : envelope.status;
  // An explicit refusal answers first, whatever else the answer says of how it ended.
  if (messages.some((item) => (item.content ?? []).some((part) => part.type === "refusal")))
    return new Errors.Refused({ usage });
  if (status === "completed") return undefined;
  if (status === "incomplete" && reason === "content_filter") return new Errors.Refused({ usage });
  if (status === "incomplete" && reason === "max_output_tokens")
    return new Errors.OutputTruncated({ maxOutputTokens, usage });
  return new Errors.Unavailable({ reason: "stopped", sent: true, usage });
};

// ---------- decisions ----------

/** A question as Effect's decision kinds hold it; levels describe themselves. */
export const decisionOf = (question: ModelQuestion) => {
  switch (question.type) {
    case "choice":
      return Decision.classify({ instructions: question.instructions, criteria: question.options });
    case "scale":
      return Decision.rate({ instructions: question.instructions, criteria: question.levels });
    case "yesNo":
      return Decision.probability({ instructions: question.instructions });
  }
};
/** A settled answer in its question's terms: `null` when refused, undefined when it doesn't read. */
export const answerOf = (
  question: ModelQuestion,
  outcome: Decision.Outcome<ReturnType<typeof decisionOf>>
): ModelAnswer | undefined => {
  if (Result.isFailure(outcome)) return outcome.failure.reason === "Refused" ? null : undefined;
  const answer = outcome.success;
  if (question.type === "choice" && "label" in answer && !("rating" in answer))
    return { choice: answer.label, probabilities: { ...answer.probabilities } };
  if (question.type === "scale" && "rating" in answer)
    return {
      level: answer.label,
      score: answer.rating,
      probabilities: { ...answer.probabilities }
    };
  if (question.type === "yesNo" && "probability" in answer)
    return { probability: answer.probability };
  return undefined;
};

/**
 * Where a provider of OpenAI's APIs is, and what it changes there: how its key goes on a request
 * (a bearer token unless it says), and how its answers, usage and refusals read. `A` is a 2xx
 * answer as its `reading` reads it.
 */
export interface Serving<A extends Envelope> {
  /** Its API, which `/responses` and `/decisions` are under. */
  readonly api: string;
  readonly credential?: Wire.Credential;
  readonly reading: Wire.Reading<A>;
}

/**
 * A provider of OpenAI's Responses API: how an answer ended, its text where it differs, and which
 * typed outputs it asks for as JSON.
 */
export interface Responses<A extends Envelope> extends Serving<A> {
  readonly ending: (
    envelope: A | undefined,
    maxOutputTokens: number
  ) => Errors.CallError | undefined;
  /** An answer's text as its `reading` reads it, where that differs from Effect's. */
  readonly text?: (envelope: A | undefined) => string | undefined;
  /**
   * Whether a typed output, as the JSON Schema structured output would send, goes as a request for
   * JSON in the instructions instead: one past what the provider's structured outputs take.
   * Structured output always, unless given.
   */
  readonly asksForJson?: (jsonSchema: JsonSchema.JsonSchema) => boolean;
}

/** A provider of OpenAI's Decisions API, and its own check of an answer, where it has one. */
export interface Decisions<A extends Envelope> extends Serving<A> {
  /**
   * Whether a decision answers the questions asked as they were asked, judged on the answer as
   * its `reading` captured it from the body, before Effect decoded it into one answer per name.
   * It runs once the decision has settled, before Patchy reads Effect's answers.
   */
  readonly answered?: (
    envelope: A | undefined,
    questions: Readonly<Record<string, ModelQuestion>>
  ) => boolean;
}

/**
 * The provider's client for one call, reading the wire through `wire`. It holds no key: the final
 * check answers the one to send.
 */
const clientOf = <E, A extends Envelope>(
  http: HttpClient.HttpClient,
  serving: Serving<A>,
  wire: Wire.Wire<E, A>,
  dispatch: Source.Dispatch<E>
) =>
  OpenAiClient.layer({
    apiUrl: serving.api,
    transformClient: Wire.guarded(wire, dispatch, serving.reading, serving.credential)
  }).pipe(Layer.provide(Wire.transport(http, dispatch.attempt)));

/**
 * Text calls on `serving`'s Responses API, over the process's HTTP client: one turn, the
 * instructions as a system message and the input alone in the user turn, a typed output as
 * structured output (strict `json_schema`), or where `serving` asks for JSON, as Patchy's ask for
 * JSON in a system message of its own. Either way a typed answer's text is checked on the host
 * (`Typed.valueOf`), so a field the output doesn't declare is the wrong shape, as the strict
 * schema says, rather than dropped.
 */
export const generating =
  <A extends Envelope>(http: HttpClient.HttpClient, serving: Responses<A>) =>
  <E>(
    target: Source.Target,
    args: typeof ModelsGenerateArgs.Type,
    schema: Source.Output | undefined,
    dispatch: Source.Dispatch<E>
  ): Effect.Effect<ModelsGenerated, Errors.CallError | E> =>
    Effect.gen(function* () {
      // Asked for as JSON, the schema is the one structured output would send, by Effect's own
      // transformer for OpenAI's protocol, and judged by that schema.
      const converted =
        schema !== undefined && serving.asksForJson !== undefined
          ? yield* Typed.jsonSchemaOf(schema, toCodecOpenAI)
          : undefined;
      const asked =
        converted !== undefined && serving.asksForJson?.(converted) === true
          ? converted
          : undefined;
      const prompt = Typed.prompt(args, asked);
      const wire: Wire.Wire<E, A> = {};
      // One turn on any model id: no developer role and no reasoning state to send back later.
      const model = OpenAiLanguageModel.layer({
        model: target.model,
        config: { max_output_tokens: args.maxOutputTokens, reasoningModel: false }
      }).pipe(Layer.provide(clientOf(http, serving, wire, dispatch)));
      /** The answer's own ending decides first; only a completed one is read for its content. */
      const finished = <X>(
        exit: Exit.Exit<X, AiError.AiError>
      ): Effect.Effect<X, Errors.CallError | E> => {
        if (wire.status !== undefined)
          dispatch.attempt.usage = serving.reading.usage(wire.envelope);
        const unread = Wire.unanswered(exit, wire, dispatch.attempt, serving.reading);
        if (unread !== undefined) return Effect.fail(unread);
        const ended = serving.ending(wire.envelope, args.maxOutputTokens);
        if (ended !== undefined) return Effect.fail(ended);
        if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
        // A completed answer that didn't decode: the typed output's shape, or Patchy's reading.
        const usage = serving.reading.usage(wire.envelope);
        const error = Cause.findErrorOption(exit.cause);
        return Effect.fail(
          Option.isSome(error) && error.value.reason._tag === "StructuredOutputError"
            ? new Errors.ShapeMismatch({ usage })
            : new Errors.Unavailable({ reason: "answer", sent: true, usage })
        );
      };
      const settle = <X>(effect: Effect.Effect<X, AiError.AiError, LanguageModel.LanguageModel>) =>
        Wire.sending(
          effect.pipe(
            Effect.provide(model),
            Effect.exit,
            Effect.flatMap((exit): Effect.Effect<X, Errors.CallError | E> =>
              Exit.isFailure(exit) && !Cause.hasFails(exit.cause)
                ? Effect.orDie(Effect.failCause(exit.cause))
                : finished(exit)
            )
          ),
          dispatch
        );
      // Effect decodes structured output from the same text, ignoring a field the output doesn't
      // declare; the host's check refuses one.
      const response =
        schema === undefined || asked !== undefined
          ? yield* settle(LanguageModel.generateText({ prompt }))
          : yield* settle(LanguageModel.generateObject({ prompt, schema, objectName: "output" }));
      const text = serving.text?.(wire.envelope) ?? response.text;
      const usage = serving.reading.usage(wire.envelope);
      if (schema === undefined) return { text, usage } satisfies ModelsGenerated;
      return yield* Option.match(Typed.valueOf(schema, text), {
        onNone: () => Effect.fail(new Errors.ShapeMismatch({ usage })),
        onSome: (value) =>
          Effect.succeed({
            value: value as typeof Schema.Json.Type,
            usage
          } satisfies ModelsGenerated)
      });
    });

/**
 * Decision calls on `serving`'s Decisions API (`/decisions` under its API), over the process's
 * HTTP client: only to a model `models` lists, or to any where the provider's model can't be told
 * from its id. A question the model refused answers `null`.
 */
export const deciding =
  <A extends Envelope>(
    http: HttpClient.HttpClient,
    serving: Decisions<A>,
    models: "any" | ReadonlyArray<string>
  ) =>
  <E>(
    target: Source.Target,
    args: typeof ModelsDecideArgs.Type,
    dispatch: Source.Dispatch<E>
  ): Effect.Effect<ModelsDecided, Errors.CallError | E> =>
    Effect.gen(function* () {
      // Only a model the provider documents as deciding is sent a decision.
      if (models !== "any" && !models.includes(target.model))
        return yield* new Errors.Unavailable({ reason: "model", sent: false });
      const entries = Object.entries(args.questions);
      const definition = yield* Effect.try({
        try: () =>
          Decision.make({
            input: Schema.String,
            decisions: Object.fromEntries(entries.map(([name, value]) => [name, decisionOf(value)]))
          }),
        catch: () => new Errors.InvalidRequest({ reason: "provider", sent: false })
      });
      const wire: Wire.Wire<E, A> = {};
      const response = yield* Wire.sending(
        DecisionModel.decideSettled(definition, { input: Wire.inputText(args.input) }).pipe(
          Effect.provide(
            OpenAiDecisionModel.layer({ model: target.model }).pipe(
              Layer.provide(clientOf(http, serving, wire, dispatch))
            )
          ),
          Effect.mapError((error) => Wire.failure(error, wire, dispatch.attempt, serving.reading))
        ),
        dispatch
      );
      const usage = serving.reading.usage(wire.envelope);
      dispatch.attempt.usage = usage;
      if (serving.answered?.(wire.envelope, args.questions) === false)
        return yield* new Errors.Unavailable({ reason: "answer", sent: true, usage });
      const answers: Record<string, ModelAnswer> = {};
      for (const [name, question] of entries) {
        const outcome = response.outcomes[name];
        const answer = outcome === undefined ? undefined : answerOf(question, outcome);
        if (answer === undefined)
          return yield* new Errors.Unavailable({ reason: "answer", sent: true, usage });
        answers[name] = answer;
      }
      return { answers, usage } satisfies ModelsDecided;
    });

// ---------- the key's check and its models ----------

/**
 * `GET /v1/models` as read: its list envelope and the ids of the models the key can use; an
 * answer without the envelope isn't one it documents.
 */
const ModelList = Schema.Struct({
  object: Schema.Literal("list"),
  data: Schema.Array(Schema.Struct({ id: Schema.String }))
});
const decodeModelList = Schema.decodeUnknownOption(Schema.fromJsonString(ModelList));
/**
 * The model list as read, its refusals as a call's: a key without `api.model.read`, the scope
 * listing needs, is `missing_scope` by its code or its words.
 */
const listed = Check.listReading(reading, (body) => Option.getOrUndefined(decodeModelList(body)));

/**
 * The check, which spends nothing: `GET /v1/models`, the models the key can use, which also fill
 * a text role's suggestions; a decision role's are the capability table's, read from nowhere.
 */
const checking = (http: HttpClient.HttpClient, origin: string) => {
  const list = (key: Redacted.Redacted<string>, ms: number) =>
    Check.read(http, `${origin}/v1/models`, key, Wire.bearer, listed, ms);
  return {
    check: (key) =>
      Effect.flatMap(list(key, Check.CHECK_MS), (answer) => {
        const refused = Check.refusalOf("openai", answer, listed, reads);
        return refused === undefined ? Effect.void : Effect.fail(refused);
      }),
    models: (key) =>
      Effect.map(list(key, Check.SUGGEST_MS), (answer) =>
        Check.listed((answer.envelope?.data ?? []).map((model) => model.id))
      )
  } satisfies Pick<Source.Adapter, "check" | "models">;
};

// ---------- what a typed output can go as ----------

/**
 * The structured-outputs guide's limits that an output inside Patchy's bounds can pass: "In a
 * schema, total string length of all property names, definition names, enum values, and const
 * values cannot exceed 120,000 characters"; "For a single enum property with string values, the
 * total string length of all enum values cannot exceed 15,000 characters when there are more than
 * 250 enum values"; and "up to 10 levels of nesting", which a described nullable inside a nullable
 * passes within Patchy's five levels, since its description keeps its `anyOf` a layer of its own.
 * Its others, "up to 5000 object properties total" and "up to 1000 enum values across all enum
 * properties", no output inside Patchy's 500 parts passes.
 */
const STRINGS = 120_000;
const ENUM_STRINGS = 15_000;
const ENUM_VALUES = 250;
const LEVELS = 10;
const utf8 = new TextEncoder();

/**
 * Whether a typed output's JSON Schema, as structured output would send it, is within those
 * limits, counted on that schema the careful way, since the guide defines neither its character
 * nor its level. Every property name, definition name, enum value and const value, at any depth, at
 * most `STRINGS` in all, and no enum of more than `ENUM_VALUES` string values over `ENUM_STRINGS`
 * of its own, each counted in UTF-8 bytes, which no reading of a character exceeds. At most
 * `LEVELS` levels, a level being each object, array or `anyOf` layer on the way down, the root's
 * own included, as Azure's are counted.
 */
const structurable = (jsonSchema: JsonSchema.JsonSchema) => {
  let strings = 0;
  let enums = true;
  const bytes = (text: string) => utf8.encode(text).byteLength;
  const levels = (node: unknown): number => {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return 0;
    const schema = node as Readonly<Record<string, unknown>>;
    if (typeof schema.const === "string") strings += bytes(schema.const);
    if (Array.isArray(schema.enum)) {
      const values = schema.enum.filter((value): value is string => typeof value === "string");
      const length = values.reduce((sum, value) => sum + bytes(value), 0);
      strings += length;
      if (values.length > ENUM_VALUES && length > ENUM_STRINGS) enums = false;
    }
    const children: Array<unknown> = [schema.items];
    if (Array.isArray(schema.anyOf)) children.push(...schema.anyOf);
    for (const holder of [schema.properties, schema.$defs])
      if (typeof holder === "object" && holder !== null)
        for (const [name, child] of Object.entries(holder)) {
          strings += bytes(name);
          children.push(child);
        }
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const layer =
      types.includes("object") || types.includes("array") || Array.isArray(schema.anyOf) ? 1 : 0;
    return layer + Math.max(0, ...children.map(levels));
  };
  const depth = levels(jsonSchema);
  return depth <= LEVELS && enums && strings <= STRINGS;
};

/**
 * OpenAI's adapter over the process's HTTP client, at `origin`. A published call passes the
 * host's admission queue before it gets here.
 */
export const make = Effect.fn("ModelsOpenAi.make")(function* (origin: string) {
  const http = yield* HttpClient.HttpClient;
  // A schema past the guide's limits isn't one structured outputs take, so that output is asked
  // for as JSON in the instructions; every typed answer is checked on the host.
  const openai: Responses<Envelope> = {
    api: `${origin}/v1`,
    reading,
    ending,
    asksForJson: (jsonSchema) => !structurable(jsonSchema)
  };
  return {
    decide: deciding(http, openai, decisionModels),
    generate: generating(http, openai),
    ...checking(http, origin)
  } satisfies Source.Adapter;
});
