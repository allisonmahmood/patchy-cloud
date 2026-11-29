/**
 * OpenRouter's adapter: text on its Chat Completions API (`POST /api/v1/chat/completions`)
 * through Effect's OpenAI-compatible `LanguageModel` (`@effect/ai-openai-compat`), and decisions
 * on its Decisions API (`POST /api/alpha/decisions`) through Effect's `DecisionModel.decideSettled`,
 * at its one fixed address, with the company's key as a bearer token, the one credential, and
 * nothing else of Patchy's: no attribution headers, no data-policy fields, no trace headers, no
 * tool definition, no session or user, no reasoning settings. Of provider routing a text call
 * sends `require_parameters` alone, so the cap binds, and it switches off the plugins OpenRouter
 * would otherwise apply: web search, Response Healing and context compression. OpenRouter sends
 * each request on to a provider hosting the model, by its own default routing and the key's own
 * settings. A model the store wouldn't map (`Models.ineligible`), one that searches the web, a name
 * of OpenRouter's own or a router, is never sent. Each behaviour's page is named in `Models.capabilities.openrouter`.
 *
 * Patchy reads every answer itself, from the body's own fields as OpenRouter documents them, each
 * on its own; Effect's decoding of a text answer never decides. A text answer ends as its one
 * choice says: a `refusal` on its message is `model_refused` whatever came with it, an error the
 * body reports is read as a refusal of the status its `code` gives, then `finish_reason`: `stop`
 * is an answer, read for its `content`, `content_filter` a refusal, `length` a cut-off at
 * `maxOutputTokens`, and any other stop `source_unavailable`; a finished answer holding a tool,
 * tool calls or an OpenRouter server tool that ran, is none. The answer is the message's `content` alone; the
 * reasoning a model returns beside it (`reasoning`, `reasoning_details`) is never returned or
 * recorded. A typed output goes as strict structured output and is checked on
 * the host, an undeclared field at any depth making it the wrong shape.
 *
 * A decision's answers, one per question keyed by its name, are checked as they came against the
 * questions as asked, beside Effect's own checks: each answered once and nothing else, a `noul`
 * with its probability, a `choice` among the options with a probability for each option and
 * nothing else, a `score` within the levels with a probability for each level's index and nothing
 * else, every probability from 0 to 1, and a refusal carrying none of those; a question the model
 * refused answers `null`. Its `confidence` and a score's `legend`, which no answer returns, are
 * passed over.
 *
 * A refusal reads by status and by the fields OpenRouter's errors carry in `error.metadata`, the
 * same for one by HTTP status and for an error a 200 reports: a 402 is the credits or the key's
 * own limit, but for the in-flight spending budget, waited out; a 403 is a budget an admin set
 * when its `limit_source` says so, the model or a filter declining when its `error_type` says so,
 * and otherwise rules set on OpenRouter for the key, such as a guardrail; a 408 is OpenRouter
 * failing to answer in time; a 400 of `max_tokens_exceeded` a cut-off at `maxOutputTokens`. A
 * wait is `Retry-After`, or, without one, the reset time of OpenRouter's own limit.
 */
import type {
  ModelAnswer,
  ModelQuestion,
  ModelsDecideArgs,
  ModelsDecided,
  ModelsGenerateArgs,
  ModelsGenerated,
  ModelRoleKind,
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
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Check from "./Check.js";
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
/** A field that is absent or null, as the reference lets an answer leave one. */
const unset = (value: unknown) => value === undefined || value === null;
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const parsed = (body: string) => Option.getOrUndefined(decodeJson(body));

/** A count as the answer gave it, or null when it isn't one Patchy can read. */
const countOf = (value: unknown) => Wire.tokens(typeof value === "number" ? value : undefined);
/** What an answer says was counted, under the names its API gives, each count on its own. */
const usageOf = (usage: unknown, input: string, output: string): ModelUsage => {
  const counts = isRecord(usage) ? usage : {};
  return { inputTokens: countOf(counts[input]), outputTokens: countOf(counts[output]) };
};

/**
 * An error a 2xx answer reports in its body: the status its `code` gives, what its metadata says
 * it is, and its own words, which stay in the refusal's cause.
 */
interface Reported {
  readonly status: number;
  readonly refusal: Wire.Refusal;
  readonly words: Readonly<Record<string, unknown>>;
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

/** What an error object says it is: its kind, and the source of the limit it reached. */
const refusalOf = (error: Readonly<Record<string, unknown>>): Wire.Refusal => {
  const type = typeOf(error);
  const source =
    isRecord(error.metadata) && typeof error.metadata.limit_source === "string"
      ? error.metadata.limit_source
      : undefined;
  return {
    ...(type === undefined ? {} : { type }),
    ...(source === undefined ? {} : { code: source })
  };
};
/**
 * An error marker a 2xx answer carries, as Patchy reads it: an error object whose `code` is a
 * refusal's status, or none when it is that and nothing else, absent or null, or `broken`: not an
 * object, or one whose code is no status, which says nothing Patchy can read an error by.
 */
const reportedOf = (marker: unknown): Reported | "broken" | undefined => {
  if (unset(marker)) return undefined;
  if (
    !isRecord(marker) ||
    typeof marker.code !== "number" ||
    !Number.isInteger(marker.code) ||
    marker.code < 400 ||
    marker.code > 599
  )
    return "broken";
  return { status: marker.code, refusal: refusalOf(marker), words: marker };
};

/** The kinds of the model, a filter run beside it, or moderation declining the request. */
const declined = new Set(["refusal", "content_policy_violation", "moderation"]);
/** Generation stopping at the cap, which OpenRouter reports as a 400 of its own typed code. */
const capped = (status: number, error: Wire.Refusal | undefined) =>
  status === 400 && error?.type === "max_tokens_exceeded";
/**
 * An error a 2xx answer reports, read as OpenRouter's refusal of the status its `code` gives, by
 * the table an HTTP refusal goes by (`Wire.byStatus` with OpenRouter's hooks); the cap reached
 * first, for a text call, which has one. OpenRouter sends a 200 as soon as a provider accepts the
 * request and says what failed after that in the body, its code the status it stands for.
 */
const reported = <A>(
  error: Reported,
  usage: ModelUsage,
  reading: Wire.Reading<A>,
  maxOutputTokens?: number
): Errors.CallError =>
  maxOutputTokens !== undefined && capped(error.status, error.refusal)
    ? new Errors.OutputTruncated({ maxOutputTokens, usage })
    : Wire.byStatus(error.status, { error: error.refusal }, error.words, reading);
/** A wait as a whole number of seconds Patchy can count, or none. */
const counted = (seconds: number | undefined) =>
  seconds !== undefined && Number.isSafeInteger(seconds) ? seconds : undefined;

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
    return isRecord(whole) && isRecord(whole.error) ? refusalOf(whole.error) : {};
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
  // `Retry-After` in seconds, which OpenRouter's own examples read as a decimal, rounded up here,
  // or as every provider's is read; without one, the reset time OpenRouter's own limits give in
  // `X-RateLimit-Reset`, in Unix milliseconds. Each at least a second, and kept only as a whole
  // number of seconds Patchy can count.
  retryAfter: (headers: Readonly<Record<string, string>>, now: number) => {
    const after = headers["retry-after"]?.trim() ?? "";
    const reset = headers["x-ratelimit-reset"]?.trim() ?? "";
    if (after !== "")
      return counted(
        /^\d+\.\d+$/.test(after)
          ? Math.max(1, Math.ceil(Number(after)))
          : Wire.retryAfter(after, now)
      );
    return /^\d+$/.test(reset)
      ? counted(Math.max(1, Math.ceil((Number(reset) - now) / 1_000)))
      : undefined;
  }
};

// ---------- text ----------

/*
 * The reader's one rule, for text and decisions alike: an answer fails only when it positively
 * shows what Patchy must not pass off as a plain answer (a refusal, a tool that was called or
 * ran, an error), or when a field Patchy returns to the patch can't be read. A value that only
 * says "nothing here" is nothing, however it is spelled (left out, null, empty). A field Patchy
 * discards is ignored, whatever its shape. Every check below is one case of it.
 */

/** A Chat Completions answer as Patchy reads it, each field on its own. */
interface Chat {
  /** The one choice's `finish_reason`, when it is a string. */
  readonly finish: string | undefined;
  /** An error the body reports, at its top or on its choice. */
  readonly error: Reported | undefined;
  /** Whether the message says it refused: a refusal that is text. */
  readonly refused: boolean;
  /** The message's text: its `content` string, or its text parts in order. */
  readonly content: string | undefined;
  /**
   * Whether the answer holds what no finished answer can: a message that isn't the assistant's,
   * a marker Patchy reads that can't be read, an error with no status, or a tool, which Patchy
   * never offers: tool calls, or a server tool that ran.
   */
  readonly broken: boolean;
  readonly usage: ModelUsage;
}

/** A field left out or null, as nothing there, or a string. */
const optionalText = (value: unknown) => unset(value) || typeof value === "string";
/**
 * A media part's payload: an object with its `url`, and its open-ended `field` (OpenRouter's
 * OpenAPI marks `detail` and `processing` `x-speakeasy-unknown-values: allow`) any string.
 */
const located = (value: unknown, field: string) =>
  isRecord(value) && typeof value.url === "string" && optionalText(value[field]);
/**
 * Whether a content part other than text is whole, as the reference gives each of its types: an
 * image's `image_url`, audio's `input_audio`, a video's `video_url` (the deprecated `input_video`
 * too) and a file's `file`. A part of any other type is none Patchy reads.
 */
const wholeParts: Readonly<Record<string, (part: Readonly<Record<string, unknown>>) => boolean>> = {
  image_url: (part) => located(part.image_url, "detail"),
  input_audio: (part) =>
    isRecord(part.input_audio) &&
    typeof part.input_audio.data === "string" &&
    typeof part.input_audio.format === "string",
  input_video: (part) => located(part.video_url, "processing"),
  video_url: (part) => located(part.video_url, "processing"),
  file: (part) =>
    isRecord(part.file) &&
    ["file_data", "file_id", "filename"].every((field) =>
      optionalText(isRecord(part.file) ? part.file[field] : undefined)
    )
};

/**
 * A message's text, which Patchy returns: its `content` as a string, or, as a list of parts, its
 * `text` parts in order, passing over whole parts of the other documented types; none when a part
 * isn't one.
 */
const textOf = (content: unknown): string | undefined => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const part of content) {
    if (!isRecord(part) || typeof part.type !== "string") return undefined;
    if (part.type === "text") {
      if (typeof part.text !== "string") return undefined;
      text += part.text;
    } else if (!Object.hasOwn(wholeParts, part.type) || !wholeParts[part.type]!(part))
      return undefined;
  }
  return text;
};

/**
 * The usage counts of OpenRouter's own server tools. `web_search_requests` isn't one: the server
 * tools page says a server-orchestrated search is counted in `tool_calls_requested` too, while
 * "provider-native web search may still report `web_search_requests` without an OpenRouter
 * server-tool invocation", the search of a model the admin chose.
 */
const toolCounts = ["tool_calls_requested", "tool_calls_executed"];
/**
 * Whether an answer shows an OpenRouter server tool ran, or says whether one did in a shape
 * Patchy can't read: a `reasoning.server_tool_call` record among the message's
 * `reasoning_details`, the one place a finished answer carries one, or
 * `usage.server_tool_use_details` counting a call: any count but one left out, null or 0.
 */
const tooled = (message: Readonly<Record<string, unknown>> | undefined, usage: unknown) => {
  const details = message?.reasoning_details;
  if (
    !unset(details) &&
    (!Array.isArray(details) ||
      details.some((entry) => isRecord(entry) && entry.type === "reasoning.server_tool_call"))
  )
    return true;
  const counted = isRecord(usage) ? usage.server_tool_use_details : undefined;
  if (unset(counted)) return false;
  return (
    !isRecord(counted) || toolCounts.some((count) => !unset(counted[count]) && counted[count] !== 0)
  );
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
    const errors = [reportedOf(whole.error), reportedOf(choice?.error)];
    const refusal = message?.refusal;
    const toolCalls = message?.tool_calls;
    return {
      finish: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
      error: errors.find((error) => error !== undefined && error !== "broken"),
      // A refusal left out, null or empty is none; tool calls left out, null or an empty list.
      refused: typeof refusal === "string" && refusal !== "",
      content: textOf(message?.content),
      broken:
        (message !== undefined && message.role !== "assistant") ||
        (!unset(refusal) && typeof refusal !== "string") ||
        (!unset(toolCalls) && !(Array.isArray(toolCalls) && toolCalls.length === 0)) ||
        tooled(message, whole.usage) ||
        errors.includes("broken"),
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
  if (answer.error !== undefined) return reported(answer.error, usage, chat, maxOutputTokens);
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
  /** Whether it holds an error marker that isn't an error object with a refusal's status. */
  readonly broken: boolean;
  readonly usage: ModelUsage;
}

const decisions: Wire.Reading<Decided> = {
  ...refusals,
  envelope: (body) => {
    const whole = parsed(body);
    if (!isRecord(whole)) return undefined;
    const error = reportedOf(whole.error);
    return {
      answers: isRecord(whole.answers) ? whole.answers : undefined,
      error: error === "broken" ? undefined : error,
      broken: error === "broken",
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

/** What an answer returns to the patch, none of which a refusal may carry. */
const answering = ["noul", "choice", "score", "box", "probabilities"];
/**
 * Whether one answer, as it came, answers its question as asked, in the guide's shapes: a
 * refusal, which "returns no value or probabilities"; a `noul` with its probability; a `choice` of
 * an option asked, with a probability for each option asked and nothing else; or a `score` within
 * the levels asked, with a probability for each level's index and nothing else. By the reader's
 * rule its `confidence` and a score's `legend` are passed over on every answer, a refusal's
 * included: neither reaches the patch, and neither decides what does.
 */
const answersAsAsked = (answer: Readonly<Record<string, unknown>>, question: ModelQuestion) => {
  if (answer.type === "refusal") return answering.every((field) => unset(answer[field]));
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
 * none when it can't be read as one, which Effect settles as unanswered. Its confidence isn't
 * given, so Effect's own check of one never sinks an answer over a field Patchy discards.
 */
const providerAnswer = (
  answer: unknown,
  question: ModelQuestion
): DecisionModel.ProviderAnswer | undefined => {
  if (!isRecord(answer)) return undefined;
  const probabilities = isRecord(answer.probabilities) ? answer.probabilities : undefined;
  if (answer.type === "refusal") return { _tag: "Refusal" };
  if (answer.type === "noul" && typeof answer.noul === "number")
    return { _tag: "Probability", probability: answer.noul };
  if (answer.type === "choice" && typeof answer.choice === "string" && probabilities !== undefined)
    return {
      _tag: "Classify",
      label: answer.choice,
      probabilities: numbers(probabilities)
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
      )
    };
  return undefined;
};

/**
 * OpenRouter's adapter over the process's HTTP client, at `origin`. A published call passes the
 * host's admission queue before it gets here.
 */
// ---------- the key's check, its models, and a model by id ----------

const unused = () => ({ inputTokens: null, outputTokens: null });
/**
 * `GET /api/v1/key` as read: whether it is a management key, and the data regions its guardrails
 * allow, "Empty when no region is permitted".
 */
const KeyData = Schema.Struct({
  data: Schema.Struct({
    is_management_key: Schema.Boolean,
    allowed_data_regions: Schema.Array(Schema.String)
  })
});
const decodeKeyData = Schema.decodeUnknownOption(Schema.fromJsonString(KeyData));
/** The words OpenRouter's refusal of a request at the global address uses for its hosts. */
const REGIONAL = "permits requests only on these OpenRouter hostnames";
const keyRead: Wire.Reading<typeof KeyData.Type> = {
  ...refusals,
  // A refusal naming the regional restriction is marked so; its code says nothing of it.
  refusal: (body) => {
    const read = refusals.refusal(body);
    const whole = parsed(body);
    const message =
      isRecord(whole) && isRecord(whole.error) && typeof whole.error.message === "string"
        ? whole.error.message
        : "";
    return message.includes(REGIONAL) ? { ...read, type: "regional" } : read;
  },
  envelope: (body) => Option.getOrUndefined(decodeKeyData(body)),
  usage: unused
};
/**
 * `GET /api/v1/models/user` as read: each model's id, canonical slug and the paths that serve it,
 * and the next page's link, null on the last.
 */
const UserModels = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      canonical_slug: Schema.optionalKey(Schema.NullOr(Schema.String)),
      endpoints: Schema.optionalKey(Schema.Unknown)
    })
  ),
  links: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ next: Schema.optionalKey(Schema.NullOr(Schema.String)) }))
  )
});
const decodeUserModels = Schema.decodeUnknownOption(Schema.fromJsonString(UserModels));
const userRead: Wire.Reading<typeof UserModels.Type> = {
  ...refusals,
  envelope: (body) => Option.getOrUndefined(decodeUserModels(body)),
  usage: unused
};
const CHAT = `${API}/chat/completions`;
/**
 * What a role can name from a listing: a text model only where chat completions serve it, a
 * decision model as listed, and none the store's own rule refuses.
 */
const nameable = (listing: typeof UserModels.Type, kind: ModelRoleKind) =>
  listing.data.filter(
    (model) =>
      (kind === "decision" || (Array.isArray(model.endpoints) && model.endpoints.includes(CHAT))) &&
      Models.ineligible("openrouter", model.id) === undefined
  );
/**
 * A 403 on the key's own read, once its budget codes are read, is its guardrails refusing the
 * global address only where it says so, "the key's workspace permits requests only on these
 * OpenRouter hostnames"; any other is OpenRouter keeping Patchy out, in neutral words.
 */
const reads: Check.Reads = (status, error) =>
  status === 403 ? (error?.type === "regional" ? "region" : "access") : undefined;

/**
 * The check, which spends nothing: `GET /api/v1/key`, refusing a management key and one whose
 * guardrails leave out the global region, the one Patchy calls; an answer without both fields
 * isn't one it documents. Suggestions are a page of the models the key may reach
 * (`GET /api/v1/models/user`, by output modality). No model is looked up when a role is saved.
 */
const checking = (http: HttpClient.HttpClient, origin: string) => {
  const listing = (key: Redacted.Redacted<string>, kind: ModelRoleKind) =>
    Check.read(
      http,
      `${origin}${API}/models/user?output_modalities=${kind === "decision" ? "decisions" : "text"}&limit=${Check.LISTED}`,
      key,
      Wire.bearer,
      userRead,
      Check.SUGGEST_MS
    );
  return {
    check: (key) =>
      Effect.flatMap(
        Check.read(http, `${origin}${API}/key`, key, Wire.bearer, keyRead),
        (answer) => {
          const refused = Check.refusalOf("openrouter", answer, keyRead, reads);
          if (refused !== undefined) return Effect.fail(refused);
          const data = answer.envelope?.data;
          const regions = data?.allowed_data_regions;
          const reason =
            data?.is_management_key === true
              ? ("management" as const)
              : regions !== undefined && !regions.includes("global")
                ? ("region" as const)
                : undefined;
          return reason === undefined
            ? Effect.void
            : Effect.fail(
                new Check.KeyCheckRefused({
                  provider: "openrouter",
                  reason,
                  ...(answer.status === undefined ? {} : { upstreamStatus: answer.status })
                })
              );
        }
      ),
    models: (key, kind) =>
      Effect.map(listing(key, kind), (answer) =>
        Check.listed(
          answer.envelope === undefined ? [] : nameable(answer.envelope, kind).map((m) => m.id)
        )
      ),
    // No answer it documents tells a model it hasn't from a path it hasn't, and its single-model
    // lookup reads the public catalog, not what the key may reach: a save never asks.
    lookup: () => Effect.succeed("unknown" as const)
  } satisfies Pick<Source.Adapter, "check" | "models" | "lookup">;
};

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
      // A model the store wouldn't map is never sent, whatever mapped it.
      if (Models.ineligible("openrouter", target.model) !== undefined)
        return yield* new Errors.Unavailable({ reason: "model", sent: false });
      const wire: Wire.Wire<E, Chat> = {};
      // The cap in `max_tokens`, which most endpoints advertise, made binding by routing only to
      // an endpoint that takes every parameter sent. Off, as each plugin's page documents and an
      // account's defaults may have them on: the web search; Response Healing, which would repair
      // a typed answer before Patchy reads it; and context compression, which endpoints of 8,192
      // tokens or less apply unasked, cutting the middle of the prompt. Neither is a parameter an
      // endpoint advertises, so routing doesn't filter on them.
      const model = OpenAiCompatLanguageModel.layer({
        model: target.model,
        config: {
          max_tokens: args.maxOutputTokens,
          provider: { require_parameters: true },
          plugins: [
            { id: "web", enabled: false },
            { id: "response-healing", enabled: false },
            { id: "context-compression", enabled: false }
          ]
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
        // Generation stopped at the cap, which OpenRouter answers as a 400 of its own typed code.
        if (
          wire.refused === undefined &&
          wire.oversized === undefined &&
          wire.status !== undefined &&
          capped(wire.status, wire.error)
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
      if (Models.ineligible("openrouter", target.model) !== undefined)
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
      if (error !== undefined) return yield* reported(error, usage, decisions);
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

  return { decide, generate, ...checking(http, origin) } satisfies Source.Adapter;
});
