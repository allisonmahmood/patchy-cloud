/**
 * OpenRouter's adapter: text on its Chat Completions API (`POST /api/v1/chat/completions`)
 * through Effect's OpenAI-compatible `LanguageModel` (`@effect/ai-openai-compat`), and decisions
 * on its Decisions API (`POST /api/alpha/decisions`) through Effect's `DecisionModel.decideSettled`,
 * at its one fixed address, with the company's key as a bearer token, the one credential, and
 * nothing else of Patchy's: no attribution headers, no provider routing or data-policy fields, no
 * trace headers, no tool definition, no session or user, no reasoning settings. OpenRouter sends
 * each request on to a provider hosting the model, by its own default routing and the key's own
 * settings. `Models.capabilities.openrouter` names the pages each behaviour was read from.
 *
 * Patchy reads every answer itself, from the body's own fields as OpenRouter documents them, each
 * on its own; Effect's decoding of a text answer never decides. A text answer ends as its one
 * choice says: a `refusal` on its message is `model_refused` whatever came with it, an error the
 * body reports is read by its typed code, then `finish_reason`: `stop` is an answer, read for its
 * `content`, `content_filter` a refusal, `length` a cut-off at `maxOutputTokens`, and any other
 * stop `source_unavailable`. The answer is the message's `content` alone; the reasoning a model
 * returns beside it (`reasoning`, `reasoning_details`) is never returned or recorded. A typed
 * output goes as strict structured output and is checked on the host, an undeclared field at any
 * depth making it the wrong shape.
 *
 * A decision's answers, one per question keyed by its name, are checked against the questions as
 * asked before Effect validates them: each answered once and nothing else, a `noul` with its
 * probability, a `choice` among the options with a probability for each option and nothing else,
 * a `score` within the levels with a probability for each level's index and nothing else, every
 * probability from 0 to 1; a question the model refused answers `null`.
 *
 * A refusal reads by status and by the fields OpenRouter's errors carry in `error.metadata`: a
 * 402 is the credits or the key's own limit, but for the in-flight spending budget, waited out by
 * `Retry-After`; a 403 is a budget an admin set when its `limit_source` says so, the model or a
 * filter declining when its `error_type` says so, and otherwise rules set on OpenRouter for the
 * key, such as a guardrail; a 408 is OpenRouter failing to answer in time.
 */
import type {
  ModelAnswer,
  ModelQuestion,
  ModelsDecideArgs,
  ModelsDecided,
  ModelsGenerateArgs,
  ModelsGenerated,
  ModelUsage
} from "@patchy/api";
import * as OpenAiCompatClient from "@effect/ai-openai-compat/OpenAiClient";
import * as OpenAiCompatLanguageModel from "@effect/ai-openai-compat/OpenAiLanguageModel";
import * as AiError from "effect/ai/AiError";
import * as Decision from "effect/ai/Decision";
import * as DecisionModel from "effect/ai/DecisionModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import * as OpenAi from "./OpenAi.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/** OpenRouter's one origin; its API is under `/api/v1`, its Decisions API under `/api/alpha`. */
export const ORIGIN = "https://openrouter.ai";
const API = "/api/v1";
const DECISIONS = "/api/alpha/decisions";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const parsed = (body: string) => Option.getOrUndefined(decodeJson(body));

/** A count as the answer gave it, or null when it isn't one Patchy can read. */
const countOf = (value: unknown) => Wire.tokens(typeof value === "number" ? value : undefined);
/** What an answer says was counted, under the names its API gives, each count on its own. */
const usageOf = (usage: unknown, input: string, output: string): ModelUsage => {
  const counts = isRecord(usage) ? usage : {};
  return { inputTokens: countOf(counts[input]), outputTokens: countOf(counts[output]) };
};

/** An error a 2xx answer reports in its body, by the typed code OpenRouter gives it. */
interface Reported {
  readonly type: string | undefined;
}
/**
 * What kind of error an error object is: its typed code, `metadata.error_type`, or, for a
 * moderation flag, which the errors page gives metadata of its own (`reasons`, `flagged_input`)
 * and no typed code, `moderation`. None of the metadata's values is kept.
 */
const typeOf = (error: Readonly<Record<string, unknown>>) => {
  const metadata = isRecord(error.metadata) ? error.metadata : {};
  if (typeof metadata.error_type === "string") return metadata.error_type;
  return Array.isArray(metadata.reasons) && typeof metadata.flagged_input === "string"
    ? "moderation"
    : undefined;
};

/** The kinds of the model, a filter run beside it, or moderation declining the request. */
const declined = new Set(["refusal", "content_policy_violation", "moderation"]);
/** A field that is absent or null, as the reference lets an answer leave one. */
const unset = (value: unknown) => value === undefined || value === null;
/**
 * An error a 2xx answer reports: the model or a filter declining, every provider rate limiting
 * it, or the provider failing to answer.
 */
const reported = (error: Reported, usage: ModelUsage): Errors.CallError =>
  declined.has(error.type ?? "")
    ? new Errors.Refused({ usage })
    : error.type === "rate_limit_exceeded"
      ? new Errors.RateLimited({ limit: "requests" })
      : new Errors.Unavailable({ reason: "provider", sent: true, usage });

/** The spend caps an admin set on OpenRouter, a 403 until each one's window turns. */
const budgets = new Set([
  "openrouter_guardrail_budget",
  "openrouter_workspace_budget",
  "openrouter_key_limit"
]);
/** The in-flight spending budget, which clears as recent requests settle. */
const IN_FLIGHT = "openrouter_in_flight_budget";

/**
 * How OpenRouter's refusals read, the same for text and decisions: `{ error: { code, message,
 * metadata } }`, its typed code and its limit's source in `metadata`.
 */
const refusals = {
  refusal: (body: string): Wire.Refusal => {
    const whole = parsed(body);
    const error = isRecord(whole) && isRecord(whole.error) ? whole.error : undefined;
    if (error === undefined) return {};
    const type = typeOf(error);
    const source =
      isRecord(error.metadata) && typeof error.metadata.limit_source === "string"
        ? error.metadata.limit_source
        : undefined;
    return {
      ...(type === undefined ? {} : { type }),
      ...(source === undefined ? {} : { code: source })
    };
  },
  // A 402 is the account's credits or the key's limit, which waiting doesn't clear, but for the
  // in-flight budget; a 403 is a spend cap only when its source names one.
  quota: (status: number, error: Wire.Refusal | undefined) =>
    (status === 402 && error?.code !== IN_FLIGHT) ||
    (status === 403 && budgets.has(error?.code ?? "")),
  // The model, a filter or moderation declining is a 403 of its own kind, whatever the provider
  // said.
  filtered: (status: number, error: Wire.Refusal | undefined) =>
    status === 403 && declined.has(error?.type ?? ""),
  // The in-flight budget waits as a rate does; any other 403 is the rules set on OpenRouter for
  // the key, never the key itself, which a 401 refuses; a 408 is OpenRouter's own time running out.
  reads: (status: number, error: Wire.Refusal | undefined) =>
    status === 402 && error?.code === IN_FLIGHT
      ? ("requests" as const)
      : status === 403
        ? ("policy" as const)
        : status === 408
          ? ("provider" as const)
          : undefined,
  // `Retry-After`, kept only when it is a whole number of seconds Patchy can count.
  retryAfter: (headers: Readonly<Record<string, string>>, now: number) => {
    const seconds = Wire.retryAfter(headers["retry-after"], now);
    return seconds !== undefined && Number.isSafeInteger(seconds) ? seconds : undefined;
  }
};

// ---------- text ----------

/** A Chat Completions answer as Patchy reads it, each field on its own. */
interface Chat {
  /** The one choice's `finish_reason`, when it is a string. */
  readonly finish: string | undefined;
  /** An error the body reports, at its top or on its choice. */
  readonly error: Reported | undefined;
  /** Whether the message says it refused. */
  readonly refused: boolean;
  /** The message's text: its `content` string, or its text parts in order. */
  readonly content: string | undefined;
  /**
   * Whether the answer holds what no finished answer can: a message that isn't the assistant's,
   * a refusal or an error that isn't one, or tool calls, which Patchy never offers.
   */
  readonly broken: boolean;
  readonly usage: ModelUsage;
}

/**
 * A message's text: its `content` as a string, or, as a list of parts, its `text` parts in order,
 * passing over parts of other types; none when a part isn't one (an object with a non-empty
 * string `type`, a text part with its text).
 */
const textOf = (content: unknown): string | undefined => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const part of content) {
    if (!isRecord(part) || typeof part.type !== "string" || part.type === "") return undefined;
    if (part.type !== "text") continue;
    if (typeof part.text !== "string") return undefined;
    text += part.text;
  }
  return text;
};

const chat: Wire.Reading<Chat> = {
  ...refusals,
  envelope: (body) => {
    const whole = parsed(body);
    if (!isRecord(whole)) return undefined;
    // Patchy asks for one completion: a body with any other count of choices holds none.
    const choices = Array.isArray(whole.choices) ? whole.choices : [];
    const choice = choices.length === 1 && isRecord(choices[0]) ? choices[0] : undefined;
    const message = choice !== undefined && isRecord(choice.message) ? choice.message : undefined;
    const errors = [whole.error, choice?.error];
    const error = errors.find(isRecord);
    return {
      finish: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
      error: error === undefined ? undefined : { type: typeOf(error) },
      refused: typeof message?.refusal === "string" && message.refusal !== "",
      content: textOf(message?.content),
      broken:
        (message !== undefined && message.role !== "assistant") ||
        (message !== undefined && !unset(message.refusal) && typeof message.refusal !== "string") ||
        (message !== undefined &&
          !unset(message.tool_calls) &&
          !(Array.isArray(message.tool_calls) && message.tool_calls.length === 0)) ||
        errors.some((marker) => !unset(marker) && !isRecord(marker)),
      usage: usageOf(whole.usage, "prompt_tokens", "completion_tokens")
    };
  },
  usage: (answer) => answer?.usage ?? { inputTokens: null, outputTokens: null }
};

/**
 * How a text answer ended, from its own fields: `undefined` when the model finished. A refusal
 * answers first, then an error the body reports, then `finish_reason`. An answer whose choice
 * gives no reason, or one OpenRouter doesn't document, or that finished holding what a finished
 * answer can't, is no answer Patchy reads.
 */
const ending = (
  answer: Chat | undefined,
  maxOutputTokens: number
): Errors.CallError | undefined => {
  if (answer === undefined) return new Errors.Unavailable({ reason: "answer", sent: true });
  const usage = answer.usage;
  if (answer.refused) return new Errors.Refused({ usage });
  if (answer.error !== undefined) return reported(answer.error, usage);
  switch (answer.finish) {
    case "stop":
      return answer.broken
        ? new Errors.Unavailable({ reason: "answer", sent: true, usage })
        : undefined;
    case "content_filter":
      return new Errors.Refused({ usage });
    case "length":
      return new Errors.OutputTruncated({ maxOutputTokens, usage });
    case "error":
      return new Errors.Unavailable({ reason: "provider", sent: true, usage });
    case "tool_calls":
      // A tool call, which Patchy never offers.
      return new Errors.Unavailable({ reason: "stopped", sent: true, usage });
    default:
      return new Errors.Unavailable({ reason: "answer", sent: true, usage });
  }
};

// ---------- decisions ----------

/** A Decisions answer as Patchy reads it: its answers as they came, an error it reports, usage. */
interface Decided {
  readonly answers: Readonly<Record<string, unknown>> | undefined;
  readonly error: Reported | undefined;
  /** Whether it holds an error marker that isn't an error object. */
  readonly broken: boolean;
  readonly usage: ModelUsage;
}

const decisions: Wire.Reading<Decided> = {
  ...refusals,
  envelope: (body) => {
    const whole = parsed(body);
    if (!isRecord(whole)) return undefined;
    return {
      answers: isRecord(whole.answers) ? whole.answers : undefined,
      error: isRecord(whole.error) ? { type: typeOf(whole.error) } : undefined,
      broken: !unset(whole.error) && !isRecord(whole.error),
      usage: usageOf(whole.usage, "input_tokens", "output_tokens")
    };
  },
  usage: (answer) => answer?.usage ?? { inputTokens: null, outputTokens: null }
};

/** A question as the Decisions API takes it: a `choice`, a `score` of ordered levels, a `noul`. */
const questionOf = (question: ModelQuestion) => {
  switch (question.type) {
    case "choice":
      return { type: "choice", instructions: question.instructions, criteria: question.options };
    case "scale":
      return { type: "score", instructions: question.instructions, criteria: question.levels };
    case "yesNo":
      return { type: "noul", instructions: question.instructions };
  }
};

/** A probability: a number from 0 to 1. */
const probability = (value: unknown) => typeof value === "number" && value >= 0 && value <= 1;
/** Whether `probabilities` gives each of `asked` a probability, and nothing else. */
const covers = (probabilities: unknown, asked: ReadonlyArray<string>) =>
  isRecord(probabilities) &&
  Object.keys(probabilities).length === asked.length &&
  asked.every((key) => Object.hasOwn(probabilities, key) && probability(probabilities[key]));

/**
 * Whether one answer, as it came, answers its question as asked, in the guide's shapes: a
 * refusal; a `noul` with its probability; a `choice` of an option asked, with a probability for
 * each option asked and nothing else; or a `score` within the levels asked, with a probability
 * for each level's index and nothing else.
 */
const answersAsAsked = (answer: Readonly<Record<string, unknown>>, question: ModelQuestion) => {
  if (answer.type === "refusal") return true;
  switch (question.type) {
    case "yesNo":
      return answer.type === "noul" && probability(answer.noul);
    case "choice": {
      const options = Object.keys(question.options);
      return (
        answer.type === "choice" &&
        typeof answer.choice === "string" &&
        options.includes(answer.choice) &&
        covers(answer.probabilities, options)
      );
    }
    case "scale":
      return (
        answer.type === "score" &&
        typeof answer.score === "number" &&
        answer.score >= 0 &&
        answer.score <= question.levels.length - 1 &&
        covers(
          answer.probabilities,
          question.levels.map((_, index) => String(index))
        )
      );
  }
};

/** Whether a decision answers each question asked, as asked, and nothing else. */
const answeredAsAsked = (
  answer: Decided | undefined,
  questions: Readonly<Record<string, ModelQuestion>>
) => {
  const answers = answer?.answers;
  if (answers === undefined) return false;
  const names = Object.keys(answers);
  return (
    names.length === Object.keys(questions).length &&
    names.every((name) => {
      const given = answers[name];
      return (
        Object.hasOwn(questions, name) && isRecord(given) && answersAsAsked(given, questions[name]!)
      );
    })
  );
};

/** The numbers of a probability map, which Effect checks against its question. */
const numbers = (probabilities: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(probabilities).flatMap(([key, value]) =>
      typeof value === "number" ? [[key, value] as const] : []
    )
  );

/**
 * An answer as Effect's decision model takes it, a score's probabilities by its levels' labels;
 * none when it can't be read as one, which Effect settles as unanswered.
 */
const providerAnswer = (
  answer: unknown,
  question: ModelQuestion
): DecisionModel.ProviderAnswer | undefined => {
  if (!isRecord(answer)) return undefined;
  const confidence = typeof answer.confidence === "number" ? { confidence: answer.confidence } : {};
  const probabilities = isRecord(answer.probabilities) ? answer.probabilities : undefined;
  if (answer.type === "refusal") return { _tag: "Refusal" };
  if (answer.type === "noul" && typeof answer.noul === "number")
    return { _tag: "Probability", probability: answer.noul };
  if (answer.type === "choice" && typeof answer.choice === "string" && probabilities !== undefined)
    return {
      _tag: "Classify",
      label: answer.choice,
      probabilities: numbers(probabilities),
      ...confidence
    };
  if (
    answer.type === "score" &&
    typeof answer.score === "number" &&
    probabilities !== undefined &&
    question.type === "scale"
  )
    return {
      _tag: "Rate",
      rating: answer.score,
      probabilities: numbers(
        Object.fromEntries(
          question.levels.map((level, index) => [level, probabilities[String(index)]])
        )
      ),
      ...confidence
    };
  return undefined;
};

/**
 * OpenRouter's adapter over the process's HTTP client, at `origin`. A published call passes the
 * host's admission queue before it gets here.
 */
export const make = Effect.fn("ModelsOpenRouter.make")(function* (origin: string) {
  const http = yield* HttpClient.HttpClient;

  /**
   * Whether the wire holds a 2xx answer read whole under its bound: then Patchy's reading decides
   * how the call ended, whatever Effect made of the same body.
   */
  const answered = <E, A>(wire: Wire.Wire<E, A>) =>
    wire.refused === undefined &&
    wire.oversized === undefined &&
    wire.status !== undefined &&
    wire.status >= 200 &&
    wire.status < 300;

  const generate = <E>(
    target: Source.Target,
    args: typeof ModelsGenerateArgs.Type,
    schema: Source.Output | undefined,
    dispatch: Source.Dispatch<E>
  ): Effect.Effect<ModelsGenerated, Errors.CallError | E> =>
    Effect.gen(function* () {
      // Instructions as a system message, the input alone in the user turn.
      const prompt = [
        ...(args.instructions === undefined
          ? []
          : [{ role: "system" as const, content: args.instructions }]),
        { role: "user" as const, content: Wire.inputText(args.input) }
      ];
      // A model whose variant searches the web is never sent, whatever mapped it.
      if (Models.searching(target.model))
        return yield* new Errors.Unavailable({ reason: "model", sent: false });
      const wire: Wire.Wire<E, Chat> = {};
      // The cap in `max_tokens`, which most endpoints advertise, made binding by routing only to
      // an endpoint that takes every parameter sent; the web plugin off, as an account's default
      // may have it on.
      const model = OpenAiCompatLanguageModel.layer({
        model: target.model,
        config: {
          max_tokens: args.maxOutputTokens,
          provider: { require_parameters: true },
          plugins: [{ id: "web", enabled: false }]
        }
      }).pipe(
        Layer.provide(
          OpenAiCompatClient.layer({
            apiUrl: `${origin}${API}`,
            transformClient: Wire.guarded(wire, dispatch, chat)
          }).pipe(Layer.provide(Wire.transport(http, dispatch.attempt)))
        )
      );
      /** The answer's own ending decides, then its content; Effect's reading of it is never used. */
      const finished = (
        exit: Exit.Exit<unknown, AiError.AiError>
      ): Effect.Effect<ModelsGenerated, Errors.CallError | E> => {
        const usage = chat.usage(wire.envelope);
        if (wire.status !== undefined) dispatch.attempt.usage = usage;
        // Generation stopped at the cap, reported as an invalid request.
        if (
          wire.refused === undefined &&
          wire.oversized === undefined &&
          wire.status === 400 &&
          wire.error?.type === "max_tokens_exceeded"
        )
          return Effect.fail(
            new Errors.OutputTruncated({ maxOutputTokens: args.maxOutputTokens, usage })
          );
        const unread = Wire.unanswered(exit, wire, dispatch.attempt, chat);
        if (unread !== undefined) return Effect.fail(unread);
        const ended = ending(wire.envelope, args.maxOutputTokens);
        if (ended !== undefined) return Effect.fail(ended);
        // A finished answer with no content is none: the documentation's own case of a model
        // that generated nothing.
        const text = wire.envelope?.content;
        if (text === undefined || text === "")
          return Effect.fail(new Errors.Unavailable({ reason: "answer", sent: true, usage }));
        if (schema === undefined) return Effect.succeed({ text, usage });
        return Option.match(
          Option.flatMap(
            decodeJson(text),
            Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })
          ),
          {
            onNone: () => Effect.fail(new Errors.ShapeMismatch({ usage })),
            onSome: (value) => Effect.succeed({ value: value as typeof Schema.Json.Type, usage })
          }
        );
      };
      const request: Effect.Effect<unknown, AiError.AiError, LanguageModel.LanguageModel> =
        schema === undefined
          ? LanguageModel.generateText({ prompt })
          : LanguageModel.generateObject({ prompt, schema, objectName: "output" });
      return yield* Wire.sending(
        request.pipe(
          Effect.provide(model),
          Effect.exit,
          Effect.flatMap((exit) =>
            // An interruption, or a defect before an answer was read, ends the call as it is; a
            // defect Effect raised reading an answer Patchy reads itself doesn't.
            Exit.isFailure(exit) &&
            !Cause.hasFails(exit.cause) &&
            (Cause.hasInterrupts(exit.cause) || !answered(wire))
              ? Effect.orDie(Effect.failCause(exit.cause))
              : finished(exit)
          )
        ),
        dispatch
      );
    });

  const decide = <E>(
    target: Source.Target,
    args: typeof ModelsDecideArgs.Type,
    dispatch: Source.Dispatch<E>
  ): Effect.Effect<ModelsDecided, Errors.CallError | E> =>
    Effect.gen(function* () {
      if (Models.searching(target.model))
        return yield* new Errors.Unavailable({ reason: "model", sent: false });
      const entries = Object.entries(args.questions);
      const definition = yield* Effect.try({
        try: () =>
          Decision.make({
            input: Schema.String,
            decisions: Object.fromEntries(
              entries.map(([name, question]) => [name, OpenAi.decisionOf(question)])
            )
          }),
        catch: () => new Errors.InvalidRequest({ reason: "provider", sent: false })
      });
      // The model, the input as text in `state`, and each question by its name.
      const body = {
        model: target.model,
        state: Wire.inputText(args.input),
        questions: Object.fromEntries(
          entries.map(([name, question]) => [name, questionOf(question)])
        )
      };
      const wire: Wire.Wire<E, Decided> = {};
      // Effect's decision model over Patchy's own request: the answer is read from the wire, its
      // probabilities rescaled where two-decimal rounding leaves their sum off 1, as OpenAI's are.
      const model = DecisionModel.make({
        probabilityPrecision: 2,
        decide: () =>
          Effect.gen(function* () {
            const client = HttpClient.filterStatusOk(
              Wire.guarded(wire, dispatch, decisions)(yield* HttpClient.HttpClient)
            );
            yield* client.execute(
              HttpClientRequest.post(`${origin}${DECISIONS}`).pipe(
                HttpClientRequest.acceptJson,
                HttpClientRequest.bodyJsonUnsafe(body)
              )
            );
            const answers = wire.envelope?.answers ?? {};
            return {
              answers: Object.fromEntries(
                entries.flatMap(([name, question]) => {
                  const answer = providerAnswer(answers[name], question);
                  return answer === undefined ? [] : [[name, answer] as const];
                })
              ),
              usage: { inputTokens: undefined, outputTokens: undefined }
            };
          }).pipe(
            Effect.provide(Wire.transport(http, dispatch.attempt)),
            Effect.mapError((cause) =>
              // The wire holds what the request met; this only carries it out of Effect's model.
              AiError.make({
                module: "ModelsOpenRouter",
                method: "decide",
                reason: new AiError.UnknownError({ description: cause.reason._tag })
              })
            )
          )
      });
      const response = yield* Wire.sending(
        DecisionModel.decideSettled(definition, { input: Wire.inputText(args.input) }).pipe(
          Effect.provideServiceEffect(DecisionModel.DecisionModel, model),
          Effect.mapError((error) => Wire.failure(error, wire, dispatch.attempt, decisions))
        ),
        dispatch
      );
      const usage = decisions.usage(wire.envelope);
      dispatch.attempt.usage = usage;
      const error = wire.envelope?.error;
      if (error !== undefined) return yield* reported(error, usage);
      if (wire.envelope?.broken === true)
        return yield* new Errors.Unavailable({ reason: "answer", sent: true, usage });
      if (!answeredAsAsked(wire.envelope, args.questions))
        return yield* new Errors.Unavailable({ reason: "answer", sent: true, usage });
      const answers: Record<string, ModelAnswer> = {};
      for (const [name, question] of entries) {
        const outcome = response.outcomes[name];
        const answer = outcome === undefined ? undefined : OpenAi.answerOf(question, outcome);
        if (answer === undefined)
          return yield* new Errors.Unavailable({ reason: "answer", sent: true, usage });
        answers[name] = answer;
      }
      return { answers, usage } satisfies ModelsDecided;
    });

  return { decide, generate } satisfies Source.Adapter;
});
