// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalJsonInEffect:off -- a plain loopback HTTP server, answering as a provider does.
/**
 * A fake OpenAI, Anthropic, Azure OpenAI, Amazon Bedrock and OpenRouter for dev instances, tests and
 * load runs, on one loopback origin at each provider's documented paths, in the shapes its documentation
 * gives and its adapter's tests hold. OpenAI's `POST /v1/responses` and `POST /v1/decisions`: usage with its detail objects, a
 * decision's output tokens counted 0, a stop in `incomplete_details.reason`, a refusal as its own
 * content part, documented error bodies and quota codes, `max_output_tokens` refused below
 * 16, a typed call answering the schema in `text.format` or the one Patchy's ask for JSON names in
 * the last system message, and a `text.format` schema past the guide's limits on its strings or
 * nesting refused with a 400. Anthropic's `POST /v1/messages`: `anthropic-version` and `max_tokens` required, a thinking
 * block with no text before the answer as Claude 5 models return by default, the stop in
 * `stop_reason`, a refusal as an answer with `stop_details`, `{ type: "error", error }` bodies
 * with the spend cap's code, and an overload as 529. A typed call answers the schema in
 * `output_config.format`, or the one a system block asks for as JSON. Azure OpenAI's
 * `POST /openai/v1/responses`, OpenAI's answers with the guardrail results Azure adds in
 * `content_filters`, a typed call answering the schema in `text.format` or the one Patchy's ask
 * for JSON names in the last system message, and refusing with a 400 a `text.format` schema past
 * Azure's documented 100 object properties or five levels of nesting, or carrying a keyword its page
 * lists as unsupported, and `POST /openai/v1/decisions` for any deployment, the key required in
 * `api-key`, and Azure's `{ error: { code, message } }` bodies. Bedrock's Converse,
 * `POST /model/{modelId}/converse`, and ListFoundationModels, `GET /foundation-models`, for every
 * region: a request must carry a Signature Version 4 `Authorization` for service `bedrock` in its
 * documented shape, which the fake checks without any secret; the stop in `stopReason`, a
 * reasoning block before the answer, usage in `inputTokens` and `outputTokens`, and refusals named
 * in `x-amzn-errortype` with a `message` body. An access key id holding `NOLIST` reads as an IAM
 * user without `bedrock:ListFoundationModels`, `NOAUTH` as AWS's 400 `NotAuthorized`, and `OPTIN`
 * as an account not opted in to the region, 403 `OptInRequired`. OpenRouter's `POST /api/v1/chat/completions`, one
 * choice whose `finish_reason` says how it ended, a refusal on its message, reasoning beside the
 * answer, and `POST /api/alpha/decisions` for any slug, its answers keyed by question;
 * `{ error: { code, message, metadata } }` bodies with their typed codes and limit sources. The
 * free reads the Models page asks, in their documented shapes: OpenAI's and Anthropic's (with
 * `anthropic-version`) `GET /v1/models`, Azure's `GET /openai/v1/models`, and OpenRouter's
 * `GET /api/v1/key` and `GET /api/v1/models/user`. A test can hold any of them open (`hold`). Only the dev runner's entrypoint and tests point a Source at
 * it; production's entrypoint has no way to.
 *
 * It answers from its input, enough to show a model at work: a text call gets a line naming the
 * input's first words and counting them, a typed call a value of its schema made from those
 * words, and a decision leans each choice on the option whose words the input shares, each scale
 * on words of urgency and each yes-or-no on its own statement's words.
 *
 * A marker in the input, or in the key for a request that has none, asks for another answer
 * instead, for a test, a scenario's page or a load run to reach each way a call ends:
 *
 * - `[fake:delay=<ms>]` or `[fake:at=<epoch ms>]`: the usual answer, after that long or then.
 * - `[fake:trickle=<ms>]`: the usual answer, its body sent a few bytes at a time over that long.
 * - `[fake:hang]`: no answer, the connection held open; `[fake:drop]`: the connection closed once
 *   the request is read.
 * - `[fake:rate]` and `[fake:quota]`: 429 for the rate, with `retry-after: 7` (Azure's
 *   `retry-after-ms: 7000`; Bedrock's `ThrottlingException` has none), and for the account's
 *   credit or spend cap (OpenRouter's a 402), which neither Azure's pages nor Bedrock give;
 *   `[fake:key]` 401 (Bedrock's 403 `UnrecognizedClientException`); `[fake:invalid]` 400;
 *   `[fake:overloaded]` OpenAI's and OpenRouter's 503 with `retry-after: 2`, Anthropic's 529,
 *   Azure's and Bedrock's 503.
 * - `[fake:blocked]`: on Azure, the 400 `content_filter` for an input its guardrails blocked; on
 *   OpenRouter, the 403 `content_policy_violation` of a filter beside the model.
 * - On OpenRouter, `[fake:budget]`: a guardrail's spent budget, 403; `[fake:inflight]`: the
 *   in-flight spending budget, 402 with `retry-after: 3`; `[fake:guardrail]`: a guardrail's check
 *   on the key blocking the request, 403.
 * - `[fake:refuse]`: a text call's refusal (on Bedrock its guardrail's), a decision's last
 *   question refused.
 * - `[fake:filter]`, `[fake:truncate]` and `[fake:stop]`: a text call stopped for its content
 *   (on Anthropic a refusal after some text, on Azure with a blocked completion result, on Bedrock
 *   `content_filtered`), at its token cap with usage at the cap, and for another reason
 *   (`max_messages`, `pause_turn`, `malformed_model_output`, OpenRouter's `tool_calls`).
 * - `[fake:short]`: stopped at its token cap with usage below the cap; `[fake:atcap]`:
 *   complete with usage equal to it. A client that reads a cut-off from the token count instead of
 *   the stop reason gets both wrong.
 * - `[fake:mismatch]`: a typed answer outside its schema, or a list of models that isn't one;
 *   `[fake:extra]`: a typed answer of its schema with one field more, under a name it doesn't
 *   have; `[fake:prose]`: a typed answer with words around it; `[fake:huge]`: an answer past 1 MiB.
 * - `[fake:forbidden]`: a 403: OpenAI's unsupported country, Anthropic's `permission_error`,
 *   Azure's network rules, and OpenRouter's key read refused at the global address.
 * - `[fake:management]` and `[fake:regional]`: an OpenRouter management key, and one whose
 *   guardrails leave out the global region; `[fake:crowded]`: its decision models a thousand
 *   long, as many as a role's suggestions show.
 * - `[fake:bare]`: OpenAI's, Azure's and the OpenAI-compatible gateway's lists and OpenRouter's key
 *   read without their documented fields.
 * - On OpenAI, `[fake:scope]` and `[fake:unscoped]`: a 401 for a key without a scope, with the
 *   code `missing_scope` and with none, its words naming the scope; `[fake:coded]`: those words
 *   under another code; `[fake:vague]`: words of permissions naming no scope, under no code;
 *   `[fake:member]`: a 401 for an account in no organization.
 * - On the OpenAI-compatible gateway, which refuses as OpenAI does, `[fake:shapeless]`: a 200 that
 *   isn't a Chat Completions answer; `[fake:gzip]`: its answer compressed whatever it was asked;
 *   `[fake:redirect]`: a 302 to a private address; `[fake:echo]`: a 401 that says back the key and
 *   the body. With `acceptGatewayKeys`, it refuses any key but those.
 * - On Anthropic, `[fake:billing]`: a 402 `billing_error`; `[fake:hold]`: a 400 for an
 *   organization on hold, `organization_on_hold`; `[fake:window]`: a text call stopped at the
 *   model's context window, `model_context_window_exceeded`.
 *
 * Two more change nothing of how a request ends, so either goes beside any of those: `[fake:tag=<word>]`
 * names the request in its record, so a check can tell which request each call carried, and
 * `[fake:pick=<n>]` has a decision answer each choice with its n-th option and each scale at its
 * n-th level, counting from 1 and wrapping, and each yes-or-no yes for an odd n and no for an
 * even one, instead of leaning on the input's words.
 *
 * Each request is recorded without its content: its path, mode, status, how long it took, whether
 * the caller closed it before the answer, its header names and body keys, its tag, a mark of the
 * key it came with (`keyMark`, never the key), and for a decision it answered, which option,
 * level or yes-or-no each question got out of those it offered.
 */
import { execFile } from "node:child_process";
// oxlint-disable-next-line no-restricted-imports -- the fake is plain Node outside any Effect runtime, and marks each key with a digest synchronously as a request arrives.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface JsonSchema {
  readonly type?: string | readonly string[];
  readonly const?: Json;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly items?: JsonSchema;
  readonly enum?: readonly Json[];
  readonly anyOf?: readonly JsonSchema[];
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
}

/** One request, as the fake saw it: never its input, instructions or key. */
export interface Entry {
  readonly at: number;
  readonly path: string;
  readonly mode: string;
  status: number | "dropped" | "held";
  durationMs?: number;
  /** The caller closed the connection before the fake answered: a cut-off reached it. */
  closedEarly: boolean;
  readonly headers: ReadonlyArray<string>;
  readonly bodyKeys: ReadonlyArray<string>;
  /** The model a body names, where it names one; Bedrock and Azure name theirs in the path. */
  readonly model?: string;
  /** The connection it came on, numbered as each opens: two requests on one were kept alive. */
  readonly socket: number;
  /** The `Accept-Encoding` it asked with, where it named one. */
  readonly encoding?: string;
  /** Its `[fake:tag=<word>]`, where its text carries one. */
  readonly tag?: string;
  /** The `keyMark` of the key it came with, in any form the fake takes one (`presentedKey`). */
  readonly key?: string;
  /** A decision's answers, set once it is answered: each choice's option and each scale's level, by question. */
  answers?: Readonly<Record<string, string>>;
  /** A decision's offered options and levels, set beside its answers, by question. */
  offered?: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface Fake {
  /** The origin a Source is made at (`Source.makeAt`); each provider's paths are under it. */
  readonly url: string;
  /** Every request so far, oldest first. */
  readonly entries: ReadonlyArray<Entry>;
  /** Requests the fake has read and not yet answered or dropped. */
  readonly open: () => number;
  /**
   * Holds the next request of `method` it reads, a key's check or a list by default, a call's
   * POST when asked, until released: `arrived` settles when it is read, and `release` answers it,
   * as another marker's answer when given one. Holds are taken in order, one per request.
   */
  readonly hold: (method?: "GET" | "POST") => Hold;
  /**
   * The OpenAI-compatible gateway, when it was started with one: a TLS listener on loopback that
   * answers as the fake does, under `GATEWAY_HOST`, with a certificate the CA it gives signed, for
   * a `Network.loopback` to dial.
   */
  readonly gateway?: { readonly host: string; readonly port: number; readonly ca: string };
  /**
   * The keys the gateway takes from now on, as bearer tokens; any other it refuses as OpenAI
   * refuses a wrong key. Without any, it takes every key in a bearer token's form.
   */
  readonly acceptGatewayKeys: (keys?: ReadonlyArray<string>) => void;
}
/** A request the fake holds unanswered; see `Fake.hold`. */
export interface Hold {
  readonly arrived: Promise<void>;
  readonly release: (mode?: string) => void;
}

/** Usage as OpenAI documents it, with its detail objects. */
export const usage = (input: number, output: number) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: output,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: input + output
});
const tokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));
const wordsOf = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
/** A word's first five letters, so "charged" and "charges" read as one word. */
const stem = (word: string) => word.slice(0, 5);
/** How many of `other`'s words of at least `least` letters `text` shares, by their stems. */
const shares = (text: string, other: string, least = 4) => {
  const stems = new Set(wordsOf(text).map(stem));
  return wordsOf(other).filter((word) => word.length >= least && stems.has(stem(word))).length;
};
const urgent = ["urgent", "asap", "today", "now", "down", "outage", "blocked", "immediately"];

/** Probabilities leaning on one index, summing to 1. */
const lean = (count: number, at: number) =>
  Array.from({ length: count }, (_, index) =>
    count === 1 ? 1 : index === at ? 0.7 : 0.3 / (count - 1)
  );

type Question =
  | {
      readonly type: "choice";
      readonly name: string;
      readonly instructions: string;
      readonly choices: ReadonlyArray<{ readonly value: string; readonly description: string }>;
    }
  | {
      readonly type: "score";
      readonly name: string;
      readonly instructions: string;
      readonly levels: ReadonlyArray<{ readonly label: string; readonly description: string }>;
    }
  | { readonly type: "predicate"; readonly name: string; readonly instructions: string };

/** One question's answer, as the shared decisions make it before each API's shape. */
type Answered =
  | { readonly type: "refusal"; readonly name: string }
  | {
      readonly type: "choice";
      readonly name: string;
      readonly choice: string;
      readonly confidence: number;
      readonly probabilities: ReadonlyArray<{
        readonly value: string;
        readonly probability: number;
      }>;
    }
  | {
      readonly type: "score";
      readonly name: string;
      readonly score: number;
      readonly confidence: number;
      readonly probabilities: ReadonlyArray<{
        readonly value: number;
        readonly label: string;
        readonly probability: number;
      }>;
    }
  | { readonly type: "predicate"; readonly name: string; readonly probability: number };

/**
 * Each question's answer: leaning on the input's words, or with `pick`, a `[fake:pick=<n>]`'s n,
 * on each choice's n-th option and each scale's n-th level, wrapping, and yes for an odd n and no
 * for an even one. 0 is no pick.
 */
const decide = (
  input: string,
  questions: ReadonlyArray<Question>,
  refuse: boolean,
  pick = 0
): ReadonlyArray<Answered> =>
  questions.map((question, index): Answered => {
    if (refuse && index === questions.length - 1) return { type: "refusal", name: question.name };
    if (question.type === "choice") {
      const scores = question.choices.map((choice) =>
        shares(input, `${choice.value} ${choice.description}`)
      );
      const best = Math.max(...scores);
      const at =
        pick > 0 ? (pick - 1) % question.choices.length : best === 0 ? 0 : scores.indexOf(best);
      const probabilities = lean(question.choices.length, at);
      return {
        type: "choice",
        name: question.name,
        choice: question.choices[at]!.value,
        confidence: probabilities[at]!,
        probabilities: question.choices.map((choice, i) => ({
          value: choice.value,
          probability: probabilities[i]!
        }))
      };
    }
    if (question.type === "score") {
      const last = question.levels.length - 1;
      const hits = wordsOf(input).filter((word) => urgent.includes(word)).length;
      const at =
        pick > 0
          ? (pick - 1) % question.levels.length
          : Math.min(last, hits === 0 ? 0 : hits === 1 ? Math.ceil(last / 2) : last);
      const probabilities = lean(question.levels.length, at);
      return {
        type: "score",
        name: question.name,
        score: probabilities.reduce((sum, p, i) => sum + p * i, 0),
        confidence: probabilities[at]!,
        probabilities: question.levels.map((level, i) => ({
          value: i,
          label: level.label,
          probability: probabilities[i]!
        }))
      };
    }
    return {
      type: "predicate",
      name: question.name,
      // A pick answers yes for an odd n and no for an even one; else a statement's short words,
      // "this" or "that", say nothing of whether it holds.
      probability:
        pick > 0
          ? pick % 2 === 1
            ? 0.9
            : 0.1
          : shares(input, question.instructions, 5) > 0
            ? 0.8
            : 0.1
    };
  });

/** Whether a value is a schema object at all: anything else is read as text. */
const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A value of the shape a JSON schema describes, made from the input's words. A node that isn't a
 * schema object reads as text, so no schema makes it throw.
 */
const sample = (schema: JsonSchema, input: string, mismatch: boolean): Json => {
  if (!isSchema(schema)) return wordsOf(input).slice(0, 6).join(" ") || "nothing";
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0)
    return sample(
      schema.anyOf.find((branch) => isSchema(branch) && branch.type !== "null") ?? schema.anyOf[0]!,
      input,
      mismatch
    );
  if (Array.isArray(schema.enum) && schema.enum.length > 0)
    return mismatch
      ? "none of these"
      : (schema.enum.find((value) => typeof value === "string" && shares(input, value) > 0) ??
          schema.enum[0]!);
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  const words = wordsOf(input);
  switch (type) {
    case "object":
      return mismatch
        ? { unexpected: true }
        : Object.fromEntries(
            Object.entries(isSchema(schema.properties) ? schema.properties : {}).map(
              ([key, value]) => [key, sample(value, input, false)]
            )
          );
    case "array":
      return words.slice(0, 2).map(() => sample(schema.items ?? {}, input, false));
    case "integer":
      return words.length;
    case "number":
      return Math.round((input.length / 100) * 100) / 100;
    case "boolean":
      return input.includes("?");
    default:
      return words.slice(0, 6).join(" ") || "nothing";
  }
};

/** Patchy's ask for JSON, as `Typed.prompt` words it; the schema it names follows. */
const ASK =
  "Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ";

/**
 * The schema Patchy's ask for JSON names, when the last of a request's system messages, `system`
 * in order, is that ask, as Patchy adds it after the call's own instructions. None when it isn't,
 * or what it names isn't a schema object.
 */
const askedIn = (system: ReadonlyArray<string>): JsonSchema | undefined => {
  const last = system.at(-1);
  if (last === undefined || !last.startsWith(ASK)) return undefined;
  try {
    const named: unknown = JSON.parse(last.slice(ASK.length));
    return isSchema(named) ? named : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether a schema is within Azure's documented limits on a structured output, read as its
 * adapter reads them: at most 100 object properties at any depth, and at most five levels, each
 * object, array or `anyOf` layer one, the root's own included.
 */
const withinAzure = (schema: JsonSchema) => {
  let properties = 0;
  const levels = (node: unknown): number => {
    if (!isSchema(node)) return 0;
    const types = Array.isArray(node.type) ? node.type : [node.type];
    const fields = isSchema(node.properties) ? Object.values(node.properties) : [];
    properties += fields.length;
    const children = [
      ...fields,
      ...(node.items === undefined ? [] : [node.items]),
      ...(Array.isArray(node.anyOf) ? node.anyOf : [])
    ];
    const layer =
      types.includes("object") || types.includes("array") || Array.isArray(node.anyOf) ? 1 : 0;
    return layer + Math.max(0, ...children.map(levels));
  };
  return levels(schema) <= 5 && properties <= 100;
};

/**
 * The keywords Azure's structured-outputs page lists as unsupported, by type: for strings (the
 * page spells the first `minlength`), numbers, objects and arrays.
 */
const AZURE_UNSUPPORTED = new Set([
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "multipleOf",
  "patternProperties",
  "unevaluatedProperties",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "unevaluatedItems",
  "contains",
  "minContains",
  "maxContains",
  "minItems",
  "maxItems",
  "uniqueItems"
]);

/**
 * The first keyword Azure's page lists as unsupported that a schema carries, in any schema it
 * holds, or none. A property's name is never a keyword.
 */
const unsupportedOnAzure = (node: unknown): string | undefined => {
  if (!isSchema(node)) return undefined;
  const own = Object.keys(node).find((key) => AZURE_UNSUPPORTED.has(key));
  if (own !== undefined) return own;
  const children = [
    ...(isSchema(node.properties) ? Object.values(node.properties) : []),
    ...(isSchema(node.$defs) ? Object.values(node.$defs) : []),
    ...(node.items === undefined ? [] : [node.items]),
    ...(Array.isArray(node.anyOf) ? node.anyOf : [])
  ];
  for (const child of children) {
    const found = unsupportedOnAzure(child);
    if (found !== undefined) return found;
  }
  return undefined;
};

/**
 * Why OpenAI's guide says its structured outputs refuse a schema, or nothing: a schema whose
 * `properties`, `$defs`, `enum` or `anyOf` isn't the JSON its keyword takes; past "10 levels of
 * nesting", a level being each object, array or `anyOf` layer, the root's own included; a single
 * enum of more than 250 string values past 15,000 characters; or a "total string length of all
 * property names, definition names, enum values, and const values" past 120,000. A character is
 * counted as the sentence reads, one per code point, so the fake is never stricter than the guide.
 */
const refusedByOpenAi = (schema: JsonSchema): string | undefined => {
  const counted: Array<string> = [];
  let malformed = false;
  let longEnum = false;
  const characters = (text: string) => Array.from(text).length;
  const depthOf = (node: unknown): number => {
    if (!isSchema(node)) return 0;
    const raw = node as Readonly<Record<string, unknown>>;
    const { properties = {}, $defs = {}, enum: values = [], anyOf = [], items, type } = raw;
    if (
      !isSchema(properties) ||
      !isSchema($defs) ||
      !Array.isArray(values) ||
      !Array.isArray(anyOf)
    ) {
      malformed = true;
      return 0;
    }
    counted.push(...Object.keys(properties), ...Object.keys($defs));
    const strings = values.filter((value): value is string => typeof value === "string");
    counted.push(...strings);
    if (strings.length > 250 && characters(strings.join("")) > 15_000) longEnum = true;
    if (typeof raw.const === "string") counted.push(raw.const);
    const kinds: ReadonlyArray<unknown> = Array.isArray(type) ? type : [type];
    const own = kinds.includes("object") || kinds.includes("array") || "anyOf" in raw ? 1 : 0;
    const below = [...Object.values(properties), ...Object.values($defs), items, ...anyOf];
    return own + Math.max(0, ...below.map(depthOf));
  };
  const depth = depthOf(schema);
  if (malformed) return "a keyword holds JSON it doesn't take";
  if (depth > 10) return "it has more than 10 levels of nesting";
  if (longEnum) return "an enum of more than 250 values totals more than 15,000 characters";
  if (characters(counted.join("")) > 120_000)
    return "its property names, definition names, enum values and const values total more than 120,000 characters";
  return undefined;
};

/**
 * A typed answer's text: a value of the schema made from the input's words, or as the marker asks,
 * one outside it (`mismatch`), one with a field the schema doesn't declare, under a name the value
 * doesn't have (`extra`), or one with words around it (`prose`).
 */
const typedText = (schema: JsonSchema, input: string, mode: string) => {
  const value = sample(schema, input, mode === "mismatch");
  let extra = "undeclared";
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    while (Object.hasOwn(value, extra)) extra = `${extra}_`;
  const text = JSON.stringify(
    mode === "extra" && typeof value === "object" && value !== null && !Array.isArray(value)
      ? { ...value, [extra]: "a field the schema doesn't declare" }
      : value
  );
  return mode === "prose"
    ? `Here is the JSON you asked for: ${text} Let me know if it helps.`
    : text;
};

interface ResponsesBody {
  readonly model?: string;
  readonly max_output_tokens?: number;
  readonly input?: ReadonlyArray<{
    readonly role: string;
    readonly content: ReadonlyArray<{ readonly text?: string }>;
  }>;
  readonly text?: { readonly format?: { readonly type?: string; readonly schema?: JsonSchema } };
}

/**
 * An answer to `POST /v1/responses`, as OpenAI's reference documents one, OpenAI's and Azure's
 * alike: either can be sent Patchy's ask for JSON, so a system message is read for one.
 */
const respond = (body: ResponsesBody, mode: string) => {
  const input = (body.input ?? [])
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content.map((part) => part.text ?? ""))
    .join("\n");
  const cap = body.max_output_tokens ?? 16;
  const format = body.text?.format;
  // A typed call's schema: as structured output, or asked for in a system message.
  const schema =
    format?.type === "json_schema" && format.schema !== undefined
      ? format.schema
      : askedIn(
          (body.input ?? [])
            .filter((message) => message.role === "system")
            .map((message) =>
              Array.isArray(message.content)
                ? message.content.map((part) => part.text ?? "").join("")
                : ""
            )
        );
  const words = wordsOf(input.replace(/\[fake:[^\]]*\]/g, ""));
  let text =
    schema !== undefined
      ? typedText(schema, input, mode)
      : `Read ${words.length} words, starting "${words
          .slice(0, 5)
          .map((word) => word.slice(0, 24))
          .join(" ")}".`;
  if (mode === "huge") text = "x".repeat(1024 * 1024 + 1);
  const stop =
    mode === "filter"
      ? "content_filter"
      : mode === "stop"
        ? "max_messages"
        : mode === "truncate" || mode === "short" || (mode !== "huge" && tokens(text) > cap)
          ? "max_output_tokens"
          : undefined;
  if (stop === "max_output_tokens")
    text = text.slice(0, Math.max(1, Math.min(text.length - 1, cap * 4)));
  const used =
    mode === "short"
      ? Math.max(1, Math.floor(cap / 2))
      : mode === "atcap" || stop === "max_output_tokens"
        ? cap
        : tokens(text);
  const content =
    mode === "refuse"
      ? [{ type: "refusal", refusal: "I can't help with that request." }]
      : [{ type: "output_text", text, annotations: [] }];
  const status = stop === undefined ? "completed" : "incomplete";
  return {
    id: `resp_fake_${Date.now()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    completed_at: stop === undefined ? Math.floor(Date.now() / 1000) : null,
    error: null,
    incomplete_details: stop === undefined ? null : { reason: stop },
    instructions: null,
    max_output_tokens: cap,
    model: body.model ?? "",
    output: [{ type: "message", id: "msg_fake", role: "assistant", status, content }],
    parallel_tool_calls: true,
    previous_response_id: null,
    store: true,
    text: { format: format ?? { type: "text" } },
    tool_choice: "auto",
    tools: [],
    truncation: "disabled",
    usage: usage(tokens(input), used),
    metadata: {}
  };
};

type Block = { readonly type?: string; readonly text?: string };
interface MessagesBody {
  readonly model?: string;
  readonly max_tokens?: number;
  readonly system?: string | ReadonlyArray<Block>;
  readonly messages?: ReadonlyArray<{
    readonly role: string;
    readonly content: string | ReadonlyArray<Block>;
  }>;
  readonly output_config?: {
    readonly format?: { readonly type?: string; readonly schema?: JsonSchema };
  };
}
const textsOf = (content: string | ReadonlyArray<Block> | undefined) =>
  typeof content === "string" ? [content] : (content ?? []).map((block) => block.text ?? "");

/** The schema a typed call asks for: native in `output_config.format`, or as JSON in `system`. */
const askedSchema = (body: MessagesBody): JsonSchema | undefined => {
  const format = body.output_config?.format;
  if (format?.type === "json_schema" && format.schema !== undefined) return format.schema;
  return askedIn(textsOf(body.system));
};

/** An answer to `POST /v1/messages`, as Anthropic's Messages API documents one. */
const respondMessages = (body: MessagesBody, mode: string) => {
  const input = (body.messages ?? [])
    .filter((message) => message.role === "user")
    .flatMap((message) => textsOf(message.content))
    .join("\n");
  const cap = body.max_tokens ?? 0;
  const schema = askedSchema(body);
  const words = wordsOf(input.replace(/\[fake:[^\]]*\]/g, ""));
  let text =
    schema !== undefined
      ? typedText(schema, input, mode)
      : `Read ${words.length} words, starting "${words
          .slice(0, 5)
          .map((word) => word.slice(0, 24))
          .join(" ")}".`;
  if (mode === "huge") text = "x".repeat(1024 * 1024 + 1);
  const stop =
    mode === "refuse" || mode === "filter"
      ? "refusal"
      : mode === "stop"
        ? "pause_turn"
        : mode === "window"
          ? "model_context_window_exceeded"
          : mode === "truncate" || mode === "short" || (mode !== "huge" && tokens(text) > cap)
            ? "max_tokens"
            : "end_turn";
  if (stop === "max_tokens" || stop === "model_context_window_exceeded")
    text = text.slice(0, Math.max(1, Math.min(text.length - 1, cap * 4)));
  if (mode === "filter") text = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
  const used =
    mode === "refuse"
      ? 0
      : mode === "short"
        ? Math.max(1, Math.floor(cap / 2))
        : mode === "atcap" || stop === "max_tokens"
          ? cap
          : tokens(text);
  return {
    id: `msg_fake_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: body.model ?? "",
    // A refusal before any output has no content; after some, its text stays incomplete.
    content:
      mode === "refuse"
        ? []
        : [
            { type: "thinking", thinking: "", signature: "fake-thinking-signature" },
            { type: "text", text, citations: null }
          ],
    stop_reason: stop,
    stop_sequence: null,
    stop_details:
      stop === "refusal"
        ? {
            type: "refusal",
            category: mode === "filter" ? "general_harms" : null,
            explanation: null
          }
        : null,
    usage: {
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      inference_geo: "global",
      input_tokens: tokens(input),
      output_tokens: used,
      output_tokens_details: { thinking_tokens: 0 },
      server_tool_use: null,
      service_tier: "standard"
    }
  };
};

/** One of Azure's guardrail results, as an answer's `content_filters` holds it. */
const guardrail = (source: "prompt" | "completion", blocked: boolean) => ({
  source_type: source,
  blocked,
  content_filter_results: {
    hate: { filtered: blocked, severity: blocked ? "high" : "safe" },
    self_harm: { filtered: false, severity: "safe" },
    sexual: { filtered: false, severity: "safe" },
    violence: { filtered: false, severity: "safe" },
    jailbreak: { detected: false, filtered: false },
    task_adherence: { detected: false, filtered: false }
  },
  content_filter_offsets: { check_offset: 0, start_offset: 0, end_offset: 0 }
});
/** An answer to Azure's `POST /openai/v1/responses`: OpenAI's, with Azure's guardrail results. */
const respondAzure = (body: ResponsesBody, mode: string) => ({
  ...respond(body, mode),
  content_filters: [guardrail("prompt", false), guardrail("completion", mode === "filter")]
});

interface ConverseBody {
  readonly system?: ReadonlyArray<Block>;
  readonly messages?: ReadonlyArray<{
    readonly role: string;
    readonly content: ReadonlyArray<Block>;
  }>;
  readonly inferenceConfig?: { readonly maxTokens?: number };
}

/** An answer to `POST /model/{modelId}/converse`, as Bedrock's Converse API documents one. */
const respondConverse = (body: ConverseBody, mode: string) => {
  const input = (body.messages ?? [])
    .filter((message) => message.role === "user")
    .flatMap((message) => textsOf(message.content))
    .join("\n");
  const cap = body.inferenceConfig?.maxTokens ?? 4096;
  const schema = askedSchema({ system: body.system ?? [] });
  const words = wordsOf(input.replace(/\[fake:[^\]]*\]/g, ""));
  let text =
    schema !== undefined
      ? typedText(schema, input, mode)
      : `Read ${words.length} words, starting "${words
          .slice(0, 5)
          .map((word) => word.slice(0, 24))
          .join(" ")}".`;
  if (mode === "huge") text = "x".repeat(1024 * 1024 + 1);
  const stop =
    mode === "refuse"
      ? "guardrail_intervened"
      : mode === "filter"
        ? "content_filtered"
        : mode === "stop"
          ? "malformed_model_output"
          : mode === "truncate" || mode === "short" || (mode !== "huge" && tokens(text) > cap)
            ? "max_tokens"
            : "end_turn";
  if (stop === "max_tokens") text = text.slice(0, Math.max(1, Math.min(text.length - 1, cap * 4)));
  if (stop === "content_filtered") text = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
  // A guardrail answers with the message it was configured to block with, and counts nothing.
  if (stop === "guardrail_intervened") text = "Sorry, the model cannot answer this question.";
  const used =
    stop === "guardrail_intervened"
      ? 0
      : mode === "short"
        ? Math.max(1, Math.floor(cap / 2))
        : mode === "atcap" || stop === "max_tokens"
          ? cap
          : tokens(text);
  const counted = stop === "guardrail_intervened" ? 0 : tokens(input);
  return {
    output: {
      message: {
        role: "assistant",
        content: [
          {
            reasoningContent: { reasoningText: { text: "", signature: "fake-reasoning-signature" } }
          },
          { text }
        ]
      }
    },
    stopReason: stop,
    usage: { inputTokens: counted, outputTokens: used, totalTokens: counted + used },
    metrics: { latencyMs: 1 }
  };
};

/** Bedrock's foundation models, as ListFoundationModels lists them. */
const foundationModels = [
  ["anthropic.claude-3-sonnet-20240229-v1:0", "Anthropic", ["TEXT"]],
  ["amazon.titan-embed-text-v2:0", "Amazon", ["EMBEDDING"]]
].map(([modelId, providerName, outputModalities]) => ({
  modelArn: `arn:aws:bedrock:us-east-1::foundation-model/${String(modelId)}`,
  modelId,
  modelName: modelId,
  providerName,
  inputModalities: ["TEXT"],
  outputModalities,
  responseStreamingSupported: true,
  customizationsSupported: [],
  inferenceTypesSupported: ["ON_DEMAND"],
  modelLifecycle: { status: "ACTIVE" }
}));

/**
 * A Signature Version 4 `Authorization` for service `bedrock`, in its documented shape: the access
 * key id, the scope's date, region and service, the signed headers and a hex signature.
 */
const SIGNED =
  /^AWS4-HMAC-SHA256 Credential=(\w{16,128})\/(\d{8})\/([a-z0-9-]+)\/bedrock\/aws4_request, SignedHeaders=([a-z0-9-]+(?:;[a-z0-9-]+)*), Signature=[0-9a-f]{64}$/;
/**
 * The signer of a Bedrock request, when its signature has the documented shape: an `x-amz-date`
 * of the scope's day, signed headers sorted that name `host`, `x-amz-date` and the content type
 * sent. Only the shape is checked; the fake holds no secret to check a signature against.
 */
const signer = (req: IncomingMessage) => {
  const found = SIGNED.exec(req.headers.authorization ?? "");
  const date = req.headers["x-amz-date"];
  if (found === null || typeof date !== "string" || !/^\d{8}T\d{6}Z$/.test(date)) return undefined;
  const signed = found[4]!.split(";");
  return date.slice(0, 8) === found[2] &&
    signed.join(";") === [...signed].sort().join(";") &&
    signed.includes("host") &&
    signed.includes("x-amz-date") &&
    (req.headers["content-type"] === undefined || signed.includes("content-type"))
    ? { accessKeyId: found[1]!, region: found[3]! }
    : undefined;
};

interface ChatBody {
  readonly model?: string;
  readonly max_completion_tokens?: number;
  readonly max_tokens?: number;
  readonly messages?: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly response_format?: {
    readonly type?: string;
    readonly json_schema?: { readonly schema?: JsonSchema };
  };
}
/** An answer to OpenRouter's `POST /api/v1/chat/completions`, as its API reference gives one. */
const respondChat = (body: ChatBody, mode: string, asks = false) => {
  const input = (body.messages ?? [])
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
  const cap = body.max_completion_tokens ?? body.max_tokens ?? 16;
  const format = body.response_format;
  // A typed call's schema: as structured output, or, where the provider can be sent one (`asks`,
  // an OpenAI-compatible gateway), asked for in a system message.
  const schema =
    format?.type === "json_schema" && format.json_schema?.schema !== undefined
      ? format.json_schema.schema
      : asks
        ? askedIn(
            (body.messages ?? [])
              .filter((message) => message.role === "system")
              .map((message) => (typeof message.content === "string" ? message.content : ""))
          )
        : undefined;
  const words = wordsOf(input.replace(/\[fake:[^\]]*\]/g, ""));
  let text =
    schema !== undefined
      ? typedText(schema, input, mode)
      : `Read ${words.length} words, starting "${words
          .slice(0, 5)
          .map((word) => word.slice(0, 24))
          .join(" ")}".`;
  if (mode === "huge") text = "x".repeat(1024 * 1024 + 1);
  // A refusal says so on its message alone, and a filter in its finish reason alone, so each is
  // read on its own.
  const finish =
    mode === "filter"
      ? "content_filter"
      : mode === "stop"
        ? "tool_calls"
        : mode === "truncate" || mode === "short" || (mode !== "huge" && tokens(text) > cap)
          ? "length"
          : "stop";
  if (finish === "length") text = text.slice(0, Math.max(1, Math.min(text.length - 1, cap * 4)));
  const used =
    mode === "short"
      ? Math.max(1, Math.floor(cap / 2))
      : mode === "atcap" || finish === "length"
        ? cap
        : tokens(text);
  return {
    id: `gen-fake-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model ?? "",
    provider: "Fake",
    system_fingerprint: null,
    choices: [
      {
        index: 0,
        logprobs: null,
        finish_reason: finish,
        native_finish_reason: finish,
        // A refusal says so on the message, with no content; reasoning comes beside the answer.
        message: {
          role: "assistant",
          content: mode === "refuse" ? null : text,
          refusal: mode === "refuse" ? "I can't help with that request." : null,
          reasoning: "Reading the request."
        }
      }
    ],
    usage: {
      prompt_tokens: tokens(input),
      completion_tokens: used,
      total_tokens: tokens(input) + used,
      cost: 0,
      is_byok: false,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 }
    }
  };
};

/** OpenRouter's questions, keyed by name, as the fake's shared decisions read them. */
const openRouterQuestions = (questions: unknown): ReadonlyArray<Question> =>
  Object.entries(
    typeof questions === "object" && questions !== null ? (questions as Record<string, Json>) : {}
  ).flatMap(([name, value]): Question[] => {
    const question = value as {
      readonly type?: string;
      readonly instructions?: string;
      readonly criteria?: unknown;
    };
    const instructions = String(question.instructions ?? "");
    if (question.type === "choice")
      return [
        {
          type: "choice",
          name,
          instructions,
          choices: Object.entries((question.criteria ?? {}) as Record<string, string>).map(
            ([choice, description]) => ({ value: choice, description: String(description ?? "") })
          )
        }
      ];
    if (question.type === "score")
      return [
        {
          type: "score",
          name,
          instructions,
          levels: ((question.criteria ?? []) as ReadonlyArray<string>).map((level) => ({
            label: String(level),
            description: String(level)
          }))
        }
      ];
    return [{ type: "predicate", name, instructions }];
  });
/** The shared decisions' answers in OpenRouter's shape: keyed by name, maps of probabilities. */
const openRouterAnswers = (answers: ReadonlyArray<Answered>) =>
  Object.fromEntries(
    answers.map((answer) => {
      if (answer.type === "choice")
        return [
          answer.name,
          {
            type: "choice",
            choice: answer.choice,
            probabilities: Object.fromEntries(
              answer.probabilities.map((entry) => [entry.value, entry.probability])
            ),
            confidence: answer.confidence
          }
        ];
      if (answer.type === "score")
        return [
          answer.name,
          {
            type: "score",
            score: answer.score,
            legend: Object.fromEntries(
              answer.probabilities.map((entry) => [entry.value, entry.label])
            ),
            probabilities: Object.fromEntries(
              answer.probabilities.map((entry) => [entry.value, entry.probability])
            ),
            confidence: answer.confidence
          }
        ];
      if (answer.type === "predicate")
        return [answer.name, { type: "noul", noul: answer.probability }];
      return [answer.name, { type: "refusal" }];
    })
  );

interface Failure {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: Json;
}
type Provider =
  "openai" | "anthropic" | "azure-openai" | "bedrock" | "openrouter" | "openai-compatible";
/** Anthropic's error body, as its documentation gives it. */
const anthropicError = (type: string, message: string, details?: Json): Json => ({
  type: "error",
  error: { type, message, ...(details === undefined ? {} : { details }) },
  request_id: "req_fake"
});
/**
 * Bedrock's refusal: its type in `x-amzn-errortype`, here with the extra detail a legacy service
 * adds after a colon, and a `message` body.
 */
const bedrockError = (status: number, type: string, message: string): Failure => ({
  status,
  headers: { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazon.bedrock/` },
  body: { message }
});
/** OpenRouter's error body, `{ error: { code, message, metadata } }`, as its reference gives it. */
const openRouterError = (code: number, message: string, metadata?: Json): Json => ({
  error: { code, message, ...(metadata === undefined ? {} : { metadata }) }
});
/** The documented error bodies a marker asks for, by provider and mode. */
const failures = {
  openai: {
    rate: {
      status: 429,
      headers: { "retry-after": "7" },
      body: {
        error: {
          message: "Rate limit reached for requests.",
          type: "requests",
          code: "rate_limit_exceeded"
        }
      }
    },
    quota: {
      status: 429,
      body: {
        error: {
          message: "Your credit balance is too low.",
          type: "insufficient_quota",
          code: "credit_balance_exhausted"
        }
      }
    },
    // Where the request comes from, which OpenAI's error codes guide gives as a 403.
    forbidden: {
      status: 403,
      body: {
        error: {
          message: "Country, region, or territory not supported",
          type: "request_forbidden",
          code: "unsupported_country_region_territory"
        }
      }
    },
    key: {
      status: 401,
      body: {
        error: {
          message: "Incorrect API key provided.",
          type: "invalid_request_error",
          code: "invalid_api_key"
        }
      }
    },
    invalid: {
      status: 400,
      body: { error: { message: "Invalid request.", type: "invalid_request_error" } }
    },
    // A restricted key without a scope a request needs, as OpenAI answers it with its code and
    // without one.
    scope: {
      status: 401,
      body: {
        error: {
          message:
            "You have insufficient permissions for this operation. Missing scopes: api.model.read.",
          type: "invalid_request_error",
          param: null,
          code: "missing_scope"
        }
      }
    },
    unscoped: {
      status: 401,
      body: {
        error: {
          message:
            "You have insufficient permissions for this operation. Missing scopes: api.model.read.",
          type: "invalid_request_error",
          param: null,
          code: null
        }
      }
    },
    // Words naming the scope under a code, standing for any but the two the check reads, which
    // decides; and words of permissions naming no scope, under none.
    coded: {
      status: 401,
      body: {
        error: {
          message:
            "You have insufficient permissions for this operation. Missing scopes: api.model.read.",
          type: "invalid_request_error",
          param: null,
          code: "another_code"
        }
      }
    },
    vague: {
      status: 401,
      body: {
        error: {
          message: "You have insufficient permissions for this operation.",
          type: "invalid_request_error",
          param: null,
          code: null
        }
      }
    },
    // An account in no organization, which the error codes guide gives as a 401 without a code.
    member: {
      status: 401,
      body: {
        error: {
          message: "You must be a member of an organization to use the API.",
          type: "invalid_request_error",
          param: null,
          code: null
        }
      }
    },
    overloaded: {
      status: 503,
      headers: { "retry-after": "2" },
      body: {
        error: {
          message: "The server is overloaded.",
          type: "service_unavailable_error",
          code: "server_is_overloaded"
        }
      }
    }
  },
  anthropic: {
    rate: {
      status: 429,
      headers: { "retry-after": "7" },
      body: anthropicError("rate_limit_error", "This request would exceed your rate limit.")
    },
    // The tier's monthly spend cap: no retry-after, and its code.
    quota: {
      status: 429,
      body: anthropicError("rate_limit_error", "You have reached your API usage limits.", {
        error_code: "enforced_spend_limit_reached"
      })
    },
    key: { status: 401, body: anthropicError("authentication_error", "Invalid API key.") },
    invalid: { status: 400, body: anthropicError("invalid_request_error", "Invalid request.") },
    billing: {
      status: 402,
      body: anthropicError("billing_error", "There's an issue with your billing.")
    },
    hold: {
      status: 400,
      body: anthropicError("invalid_request_error", "This organization is on hold.", {
        error_code: "organization_on_hold"
      })
    },
    overloaded: { status: 529, body: anthropicError("overloaded_error", "Overloaded") },
    forbidden: {
      status: 403,
      body: anthropicError(
        "permission_error",
        "Your API key does not have permission to use the specified resource."
      )
    }
  },
  "azure-openai": {
    rate: {
      status: 429,
      headers: { "retry-after-ms": "7000" },
      body: { error: { code: "429", message: "Rate limit is exceeded. Try again in 7 seconds." } }
    },
    key: {
      status: 401,
      body: {
        error: {
          code: "401",
          message:
            "Access denied due to invalid subscription key or wrong API endpoint. Make sure to provide a valid key for an active subscription and use a correct regional API endpoint for your resource."
        }
      }
    },
    invalid: { status: 400, body: { error: { code: null, message: "Invalid request." } } },
    overloaded: {
      status: 503,
      body: { error: { code: "ServiceUnavailable", message: "The service is unavailable." } }
    },
    forbidden: {
      status: 403,
      body: {
        error: { code: "403", message: "Access denied due to Virtual Network/Firewall rules." }
      }
    },
    blocked: {
      status: 400,
      body: {
        error: {
          code: "content_filter",
          message:
            "The response was filtered due to the prompt triggering content management policy."
        }
      }
    }
  },
  bedrock: {
    rate: bedrockError(429, "ThrottlingException", "Too many requests, please wait."),
    key: bedrockError(
      403,
      "UnrecognizedClientException",
      "The security token included in the request is invalid."
    ),
    invalid: bedrockError(400, "ValidationException", "Malformed input request."),
    overloaded: bedrockError(503, "ServiceUnavailableException", "Service unavailable.")
  },
  openrouter: {
    rate: {
      status: 429,
      headers: { "retry-after": "7" },
      body: openRouterError(429, "Rate limit exceeded", { error_type: "rate_limit_exceeded" })
    },
    // The account's credits: no Retry-After, as a 402 that waiting doesn't clear has none.
    quota: {
      status: 402,
      body: openRouterError(
        402,
        "Insufficient credits. Add more using https://openrouter.ai/credits",
        { limit_source: "openrouter_credits" }
      )
    },
    key: { status: 401, body: openRouterError(401, "Invalid API key") },
    invalid: {
      status: 400,
      body: openRouterError(400, "Invalid request parameters", { error_type: "invalid_request" })
    },
    overloaded: {
      status: 503,
      headers: { "retry-after": "2" },
      body: openRouterError(503, "Service temporarily unavailable", {
        error_type: "provider_overloaded"
      })
    },
    // A filter run beside the model flagged the input.
    blocked: {
      status: 403,
      body: openRouterError(403, "The input was flagged.", {
        error_type: "content_policy_violation"
      })
    },
    // A guardrail's budget an admin set, spent until its window turns.
    budget: {
      status: 403,
      body: openRouterError(403, "Budget limit exceeded (weekly limit). Contact your org admin.", {
        limit_source: "openrouter_guardrail_budget",
        scope: "member"
      })
    },
    // The in-flight spending budget, waited out by Retry-After.
    inflight: {
      status: 402,
      headers: { "retry-after": "3" },
      body: openRouterError(
        402,
        "This request would exceed your available credits given your current in-flight requests.",
        { reason: "in_flight_budget_exhausted", limit_source: "openrouter_in_flight_budget" }
      )
    },
    // A guardrail's runtime check on the key blocked the request.
    guardrail: {
      status: 403,
      body: openRouterError(403, "Request blocked: prompt injection patterns detected", {
        patterns: ["ignore all previous instructions"]
      })
    }
  }
} satisfies Readonly<
  Record<Exclude<Provider, "openai-compatible">, Readonly<Record<string, Failure>>>
>;
/** A refusal by marker; a gateway refuses as OpenAI documents, since it speaks OpenAI's protocol. */
const failureOf = (provider: Provider, mode: string): Failure | undefined => {
  const own = provider === "openai-compatible" ? "openai" : provider;
  return Object.hasOwn(failures[own], mode)
    ? failures[own][mode as keyof (typeof failures)[typeof own]]
    : undefined;
};

/** The name the gateway answers to; its certificate holds it and nothing else. */
export const GATEWAY_HOST = "llm.juniperworks.example";
/** The models the gateway lists. */
const gatewayModels = ["juniper-notes", "juniper-notes-mini"];

const openssl = promisify(execFile);
/** A disposable CA and a certificate it signed for one name. */
export interface Certificates {
  readonly ca: string;
  readonly key: string;
  readonly cert: string;
}
const made = new Map<string, Promise<Certificates>>();
/**
 * A CA and a certificate it signs for `host`, made with OpenSSL once per process and name, their
 * folder removed once read.
 */
/** OpenSSL couldn't make the gateway's certificate, as where it isn't installed. */
export class CertificatesFailed extends Schema.TaggedError<CertificatesFailed>()(
  "ModelsFakeCertificatesFailed",
  { host: Schema.String, cause: Schema.Defect() }
) {
  override get message() {
    return `OpenSSL couldn't make a certificate for ${this.host}.`;
  }
}

export const certificates = (host: string) =>
  Effect.tryPromise({
    catch: (cause) => new CertificatesFailed({ host, cause }),
    try: () => {
      const known = made.get(host);
      if (known !== undefined) return known;
      const making = (async () => {
        const directory = await mkdtemp(join(tmpdir(), "patchy-models-tls-"));
        try {
          const at = (name: string) => join(directory, name);
          await openssl("openssl", [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "2",
            "-subj",
            "/CN=Patchy disposable model gateway CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-keyout",
            at("ca.key"),
            "-out",
            at("ca.pem")
          ]);
          await openssl("openssl", [
            "req",
            "-new",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            `/CN=${host}`,
            "-keyout",
            at("server.key"),
            "-out",
            at("server.csr")
          ]);
          await writeFile(
            at("server.ext"),
            [
              "basicConstraints=critical,CA:FALSE",
              "keyUsage=critical,digitalSignature,keyEncipherment",
              "extendedKeyUsage=serverAuth",
              `subjectAltName=DNS:${host}`
            ].join("\n")
          );
          await openssl("openssl", [
            "x509",
            "-req",
            "-in",
            at("server.csr"),
            "-CA",
            at("ca.pem"),
            "-CAkey",
            at("ca.key"),
            "-CAcreateserial",
            "-days",
            "2",
            "-extfile",
            at("server.ext"),
            "-out",
            at("server.pem")
          ]);
          const [ca, key, cert] = await Promise.all(
            ["ca.pem", "server.key", "server.pem"].map((name) => readFile(at(name), "utf8"))
          );
          return { ca: ca!, key: key!, cert: cert! };
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      })();
      made.set(host, making);
      // One that failed is tried again next time, as once OpenSSL is installed.
      making.catch(() => made.delete(host));
      return making;
    }
  });

/** The models OpenAI lists to a key, and Anthropic to a workspace's key. */
const openaiModels = ["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-6-luna", "text-embedding-3-small"];
const anthropicModels = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
/** A list of models as OpenAI's and Azure's `GET /models` give it. */
const listOf = (ids: ReadonlyArray<string>) => ({
  object: "list",
  data: ids.map((id) => ({ id, object: "model", created: 1_767_225_600, owned_by: "system" }))
});

/** The models OpenRouter lists to a key: text by the paths that serve it, and decision models. */
const openRouterTextModels: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["openai/gpt-5-mini", ["/api/v1/chat/completions", "/api/v1/responses"]],
  ["anthropic/claude-haiku-5-5", ["/api/v1/chat/completions"]],
  ["openrouter/auto", ["/api/v1/chat/completions"]],
  ["openai/text-embedding-3-small", ["/api/v1/embeddings"]]
];
const openRouterDecisionModels: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["typesafe/jev-1.14", ["/api/alpha/decisions"]]
];
/** As many decision models as a role's suggestions show at most, for `[fake:crowded]`. */
const crowdedDecisionModels: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = Array.from(
  { length: 1000 },
  (_, n) => [`typesafe/jev-${n}`, ["/api/alpha/decisions"]] as const
);

/**
 * A mark of a key, never the key: the first 64 bits of its SHA-256, as 16 hex digits. An eval
 * marks a run's own provider keys the same way, so the fake's record says which run each request
 * belongs to, and no two runs' keys share a mark.
 */
export const keyMark = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);

/**
 * The key a request came with, in whichever form the fake takes one: a bearer token (OpenAI,
 * Anthropic, OpenRouter, an OpenAI-compatible gateway), Azure's `api-key`, or the access key id
 * a Bedrock signature names.
 */
const presentedKey = (req: IncomingMessage) => {
  const authorization = req.headers.authorization ?? "";
  return (
    /^Bearer (\S+)$/.exec(authorization)?.[1] ??
    (String(req.headers["api-key"] ?? "") || undefined) ??
    /Credential=([^/,\s]+)\//.exec(authorization)?.[1]
  );
};

/** The markers that only name or steer a request, never how it ends: see `notesOf`. */
const NOTES = new Set(["tag", "pick"]);

/** The marker a request's text carries, and its argument: `[fake:delay=500]` is delay, 500. */
const markerOf = (raw: string) => {
  for (const found of raw.matchAll(/\[fake:([a-z]+)(?:=(\d+))?\]/g))
    if (!NOTES.has(found[1]!))
      return { mode: found[1]!, argument: found[2] === undefined ? 0 : Number(found[2]) };
  return { mode: "", argument: 0 };
};

/** A request's `[fake:tag=<word>]` and `[fake:pick=<n>]`, 0 for none. */
const notesOf = (raw: string) => ({
  tag: /\[fake:tag=([a-z0-9-]{1,40})\]/.exec(raw)?.[1],
  pick: Number(/\[fake:pick=(\d{1,3})\]/.exec(raw)?.[1] ?? 0)
});

/** What a decision answered, by question, and what each question offered, for its entry. */
const answeredOf = (questions: ReadonlyArray<Question>, answers: ReadonlyArray<Answered>) => ({
  answers: Object.fromEntries(
    answers.flatMap((answer) =>
      answer.type === "choice"
        ? [[answer.name, answer.choice]]
        : answer.type === "score"
          ? [
              [
                answer.name,
                answer.probabilities.reduce((top, each) =>
                  each.probability > top.probability ? each : top
                ).label
              ]
            ]
          : answer.type === "predicate"
            ? [[answer.name, answer.probability >= 0.5 ? "yes" : "no"]]
            : []
    )
  ),
  offered: Object.fromEntries(
    questions.flatMap((question) =>
      question.type === "choice"
        ? [[question.name, question.choices.map((choice) => choice.value)]]
        : question.type === "score"
          ? [[question.name, question.levels.map((level) => level.label)]]
          : [[question.name, ["yes", "no"]]]
    )
  )
});

/**
 * Starts the fake on a free loopback port for the scope, and with `gateway`, an OpenAI-compatible
 * gateway beside it on another, over TLS under `GATEWAY_HOST`.
 */
export const start = (
  options: { readonly onEntry?: (entry: Entry) => void; readonly gateway?: boolean } = {}
) =>
  Effect.flatMap(
    options.gateway === true ? certificates(GATEWAY_HOST) : Effect.succeed(undefined),
    (tls) => serve(options, tls)
  );

/** The fake's listeners for the scope: plain HTTP, and the gateway's TLS beside it with `tls`. */
const serve = (
  options: { readonly onEntry?: (entry: Entry) => void },
  tls: Certificates | undefined
) =>
  Effect.acquireRelease(
    Effect.callback<Fake & { readonly close: () => Promise<void> }>((resume) => {
      const entries: Entry[] = [];
      // Each connection's number, in the order they opened.
      const sockets = new WeakMap<IncomingMessage["socket"], number>();
      let opened = 0;
      const socketOf = (req: IncomingMessage) => {
        const known = sockets.get(req.socket);
        if (known !== undefined) return known;
        opened++;
        sockets.set(req.socket, opened);
        return opened;
      };
      let gatewayKeys: ReadonlySet<string> | undefined;
      const holds: Array<{
        readonly method: string;
        readonly arrive: () => void;
        readonly released: Promise<string | undefined>;
      }> = [];
      const hold = (method: "GET" | "POST" = "GET"): Hold => {
        let arrive = () => {};
        let release: (mode?: string) => void = () => {};
        const arrived = new Promise<void>((settle) => {
          arrive = settle;
        });
        const released = new Promise<string | undefined>((settle) => {
          release = settle;
        });
        holds.push({ method, arrive, released });
        return { arrived, release };
      };
      let open = 0;
      const send = (
        res: ServerResponse,
        status: number,
        body: unknown,
        headers: Readonly<Record<string, string>> = {}
      ) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      const handle = (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, unknown> = {};
          try {
            body = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
          } catch {
            return send(res, 400, {
              error: {
                message: "We could not parse the JSON body.",
                type: "invalid_request_error"
              }
            });
          }
          // A request with no body, such as a list of models, carries its marker in its key.
          const marked = markerOf(
            `${raw} ${req.headers.authorization ?? ""} ${String(req.headers["api-key"] ?? "")}`
          );
          let mode = marked.mode;
          const argument = marked.argument;
          const notes = notesOf(raw);
          const presented = presentedKey(req);
          const entry: Entry = {
            at: Date.now(),
            socket: socketOf(req),
            ...(typeof req.headers["accept-encoding"] === "string"
              ? { encoding: req.headers["accept-encoding"] }
              : {}),
            path: req.url ?? "",
            mode,
            status: "held",
            closedEarly: false,
            headers: Object.keys(req.headers).sort(),
            bodyKeys: Object.keys(body).sort(),
            ...(typeof body.model === "string" ? { model: body.model } : {}),
            ...(notes.tag === undefined ? {} : { tag: notes.tag }),
            ...(presented === undefined ? {} : { key: keyMark(presented) })
          };
          entries.push(entry);
          open++;
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            open--;
            entry.durationMs = Date.now() - entry.at;
            options.onEntry?.(entry);
          };
          res.on("close", () => {
            if (!res.writableFinished) entry.closedEarly = true;
            settle();
          });
          const reply = (
            status: number,
            answer: unknown,
            headers: Readonly<Record<string, string>> = {}
          ) => {
            entry.status = status;
            if (mode !== "trickle") return send(res, status, answer, headers);
            // A slow body: the headers at once, then the answer in pieces over `argument` ms.
            const bytes = Buffer.from(JSON.stringify(answer));
            res.writeHead(status, { "content-type": "application/json", ...headers });
            const pieces = 20;
            const size = Math.ceil(bytes.length / pieces);
            let sent = 0;
            const next = () => {
              if (res.destroyed) return;
              res.write(bytes.subarray(sent, sent + size));
              sent += size;
              if (sent >= bytes.length) res.end();
              else setTimeout(next, argument / pieces);
            };
            next();
          };
          const url = req.url ?? "";
          // Everything the gateway's TLS listener reads is for an OpenAI-compatible provider.
          const provider: Provider =
            "encrypted" in req.socket && req.socket.encrypted === true
              ? "openai-compatible"
              : url.startsWith("/v1/messages") ||
                  (url.startsWith("/v1/models") && req.headers["anthropic-version"] !== undefined)
                ? "anthropic"
                : url.startsWith("/openai/")
                  ? "azure-openai"
                  : url.startsWith("/model/") || url.startsWith("/foundation-models")
                    ? "bedrock"
                    : url.startsWith("/api/")
                      ? "openrouter"
                      : "openai";
          const signed = provider === "bedrock" ? signer(req) : undefined;
          const answer = () => {
            if (provider === "bedrock" && signed === undefined) {
              const refused = bedrockError(403, "IncompleteSignature", "Signature is incomplete.");
              return reply(refused.status, refused.body, refused.headers);
            }
            // Azure takes the key in `api-key`, OpenAI, Anthropic and OpenRouter as a bearer
            // token, and Bedrock's request carries its signature instead, checked above.
            const keyed =
              provider === "bedrock" ||
              (provider === "azure-openai"
                ? /^\S+$/.test(String(req.headers["api-key"] ?? ""))
                : /^Bearer \S+$/.test(req.headers.authorization ?? ""));
            if (!keyed) {
              const refused = failures[provider === "openai-compatible" ? "openai" : provider].key;
              return reply(refused.status, refused.body);
            }
            if (mode === "drop") {
              entry.status = "dropped";
              return req.socket.destroy();
            }
            if (mode === "hang") return;
            const failure = failureOf(provider, mode);
            // A refusal of a key's own read echoes the key, as some providers' do, so a test sees
            // none of it reach Patchy's answer, its logs or its spans.
            if (failure !== undefined)
              return reply(
                failure.status,
                req.method === "GET" && typeof failure.body === "object" && failure.body !== null
                  ? {
                      ...failure.body,
                      echo: `${req.headers.authorization ?? ""}${String(req.headers["api-key"] ?? "")}`
                    }
                  : failure.body,
                failure.headers
              );
            // The gateway: a list of its models and Chat Completions, under its address's base.
            if (provider === "openai-compatible") {
              // A key it wasn't given refused as OpenAI refuses a wrong key, so a test sees which
              // key arrived; and a refusal that says back the key and what was sent.
              const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
              if (gatewayKeys !== undefined && !gatewayKeys.has(bearer))
                return reply(failures.openai.key.status, failures.openai.key.body);
              if (mode === "echo")
                return reply(401, {
                  error: {
                    message: `Incorrect API key provided: ${bearer}. You sent: ${raw}`,
                    type: "invalid_request_error",
                    code: "invalid_api_key"
                  }
                });
              // Elsewhere, at an address nobody checked: a client that followed would go there.
              if (mode === "redirect") {
                entry.status = 302;
                res.writeHead(302, { location: "https://10.0.0.5/stolen" });
                return void res.end();
              }
              // Compressed whatever it was asked, as a gateway may answer.
              if (mode === "gzip") {
                entry.status = 200;
                res.writeHead(200, {
                  "content-type": "application/json",
                  "content-encoding": "gzip"
                });
                return void res.end(
                  gzipSync(
                    JSON.stringify(
                      req.method === "GET"
                        ? listOf(gatewayModels)
                        : respondChat(body as ChatBody, "", true)
                    )
                  )
                );
              }
              // Under whatever base its address names, such as `/v1`.
              if (req.method === "GET" && url.endsWith("/models"))
                return reply(
                  200,
                  mode === "mismatch"
                    ? { data: "none" }
                    : mode === "bare"
                      ? { object: "list" }
                      : listOf(gatewayModels)
                );
              if (req.method === "POST" && url.endsWith("/chat/completions"))
                return mode === "shapeless"
                  ? reply(200, { output: "An answer in a shape of the gateway's own." })
                  : reply(200, respondChat(body as ChatBody, mode, true));
              return reply(404, {
                error: { message: "Unknown request URL.", type: "invalid_request_error" }
              });
            }
            if (req.method === "POST" && req.url === "/v1/messages") {
              if (req.headers["anthropic-version"] === undefined)
                return reply(
                  400,
                  anthropicError("invalid_request_error", "anthropic-version: header is required")
                );
              if (typeof body.max_tokens !== "number")
                return reply(
                  400,
                  anthropicError("invalid_request_error", "max_tokens: Field required")
                );
              return reply(200, respondMessages(body as MessagesBody, mode));
            }
            if (req.method === "GET" && url.startsWith("/v1/models") && provider === "anthropic")
              return reply(
                200,
                mode === "mismatch"
                  ? { data: "none" }
                  : {
                      data: anthropicModels.map((id) => ({
                        type: "model",
                        id,
                        display_name: id,
                        created_at: "2026-01-01T00:00:00Z"
                      })),
                      has_more: false,
                      first_id: anthropicModels[0],
                      last_id: anthropicModels.at(-1)
                    }
              );
            if (provider === "anthropic")
              return reply(404, anthropicError("not_found_error", "Not found"));
            if (req.method === "GET" && url === "/foundation-models") {
              const accessKeyId = signed?.accessKeyId ?? "";
              const denied = accessKeyId.includes("NOLIST")
                ? bedrockError(
                    403,
                    "AccessDeniedException",
                    "This user is not authorized to perform bedrock:ListFoundationModels."
                  )
                : accessKeyId.includes("NOAUTH")
                  ? bedrockError(
                      400,
                      "NotAuthorized",
                      "You do not have permission to perform this action."
                    )
                  : accessKeyId.includes("OPTIN")
                    ? bedrockError(
                        403,
                        "OptInRequired",
                        "The account is not opted in to this region."
                      )
                    : undefined;
              if (denied !== undefined) return reply(denied.status, denied.body, denied.headers);
              return reply(200, { modelSummaries: foundationModels });
            }
            if (req.method === "POST" && /^\/model\/[^/]+\/converse$/.test(url))
              return reply(200, respondConverse(body as ConverseBody, mode));
            if (provider === "bedrock") {
              const unknown = bedrockError(404, "UnknownOperationException", "Unknown operation.");
              return reply(unknown.status, unknown.body, unknown.headers);
            }
            /** A Decisions answer, as OpenAI's reference and Azure's guide show one. */
            const decided = () => {
              const input =
                typeof body.input === "string" ? body.input : JSON.stringify(body.input);
              const questions = Array.isArray(body.questions) ? (body.questions as Question[]) : [];
              const answers = decide(input, questions, mode === "refuse", notes.pick);
              Object.assign(entry, answeredOf(questions, answers));
              return reply(200, {
                answers:
                  mode === "huge" ? [...answers, { padding: "x".repeat(1024 * 1024) }] : answers,
                model: "gpt-6-luna",
                usage: usage(tokens(input), 0)
              });
            };
            // Chat Completions under `/api/v1`, Decisions under `/api/alpha`: any slug answers
            // either here, the answers keyed by each question's name.
            if (provider === "openrouter") {
              // The key's own read: a management key, guardrails without the global region, or
              // a read refused at the global address itself.
              if (req.method === "GET" && url === "/api/v1/key") {
                if (mode === "forbidden")
                  return reply(
                    403,
                    openRouterError(
                      403,
                      "This request arrived on the global data region, but the key's workspace permits requests only on these OpenRouter hostnames: eu.openrouter.ai"
                    )
                  );
                if (mode === "bare") return reply(200, { data: {} });
                return reply(200, {
                  data: {
                    label: "sk-or-v1-fak...e00",
                    limit: null,
                    usage: 0,
                    is_free_tier: false,
                    is_management_key: mode === "management",
                    allowed_data_regions: mode === "regional" ? ["europe"] : ["global", "europe"]
                  }
                });
              }
              // The models the key may reach, by output modality.
              if (req.method === "GET" && url.startsWith("/api/v1/models/user")) {
                const query = new URLSearchParams(url.slice(url.indexOf("?") + 1));
                const listed =
                  query.get("output_modalities") !== "decisions"
                    ? openRouterTextModels
                    : mode === "crowded"
                      ? crowdedDecisionModels
                      : openRouterDecisionModels;
                return reply(200, {
                  data: listed.map(([id, endpoints]) => ({
                    id,
                    canonical_slug: id,
                    name: id,
                    endpoints
                  })),
                  total_count: listed.length,
                  links: { next: null }
                });
              }
              if (req.method === "POST" && req.url === "/api/v1/chat/completions")
                return reply(200, respondChat(body as ChatBody, mode));
              if (req.method !== "POST" || req.url !== "/api/alpha/decisions")
                return reply(404, openRouterError(404, "Resource not found"));
              const state =
                typeof body.state === "string" ? body.state : JSON.stringify(body.state);
              const questions = openRouterQuestions(body.questions);
              const answered = decide(state, questions, mode === "refuse", notes.pick);
              Object.assign(entry, answeredOf(questions, answered));
              const answers = openRouterAnswers(answered);
              return reply(200, {
                id: `gen-dec-fake-${Date.now()}`,
                model: typeof body.model === "string" ? body.model : "",
                provider: "Fake",
                answers:
                  mode === "huge" ? { ...answers, padding: "x".repeat(1024 * 1024) } : answers,
                usage: { input_tokens: tokens(state), output_tokens: 0, cost: 0 }
              });
            }
            // The v1 API's text and decisions paths, with no `api-version`. A deployment's name
            // is the admin's own, so any decides here.
            if (provider === "azure-openai" && req.method === "GET" && url === "/openai/v1/models")
              return reply(
                200,
                mode === "bare"
                  ? { data: [] }
                  : mode === "mismatch"
                    ? { error: { code: "500", message: "An error answered as a success." } }
                    : listOf(["gpt-6-luna", "gpt-5-mini"])
              );
            if (
              provider === "azure-openai" &&
              req.method === "POST" &&
              url === "/openai/v1/responses"
            ) {
              // Structured output past the documented limits is refused, and so is one carrying a
              // keyword the page lists as unsupported: the fake enforces the documented list, which
              // may be stricter than a deployment that ignores such a keyword.
              const format = (body as ResponsesBody).text?.format;
              const schema =
                format?.type === "json_schema" && isSchema(format.schema)
                  ? format.schema
                  : undefined;
              if (schema !== undefined && !withinAzure(schema))
                return reply(400, {
                  error: {
                    code: "invalid_json_schema",
                    message:
                      "Invalid schema for text.format: a schema can have up to 100 object properties total, with up to five levels of nesting."
                  }
                });
              const unsupported = unsupportedOnAzure(schema);
              if (unsupported !== undefined)
                return reply(400, {
                  error: {
                    code: "invalid_json_schema",
                    message: `Invalid schema for text.format: '${unsupported}' is not supported.`
                  }
                });
              return reply(200, respondAzure(body as ResponsesBody, mode));
            }
            if (provider === "azure-openai")
              return req.method === "POST" && req.url === "/openai/v1/decisions"
                ? decided()
                : reply(404, { error: { code: "404", message: "Resource not found" } });
            if (req.method === "GET" && url === "/v1/models")
              return reply(
                200,
                mode === "mismatch"
                  ? { data: "none" }
                  : mode === "bare"
                    ? { data: listOf(openaiModels).data }
                    : listOf(openaiModels)
              );
            if (req.method === "POST" && req.url === "/v1/decisions") {
              if (body.model !== "gpt-6-luna")
                return reply(400, {
                  error: {
                    message: "The model does not support decisions.",
                    type: "invalid_request_error",
                    param: "model"
                  }
                });
              return decided();
            }
            if (req.method === "POST" && req.url === "/v1/responses") {
              const cap = body.max_output_tokens;
              if (typeof cap !== "number" || cap < 16)
                return reply(400, {
                  error: {
                    message: `Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got ${String(cap)} instead.`,
                    type: "invalid_request_error",
                    param: "max_output_tokens",
                    code: "integer_below_min_value"
                  }
                });
              // Structured output past the guide's limits, or not a schema it can read, is refused,
              // as the guide says strict mode refuses a schema it doesn't support.
              const format = (body as ResponsesBody).text?.format;
              const refused =
                format?.type === "json_schema" && isSchema(format.schema)
                  ? refusedByOpenAi(format.schema)
                  : undefined;
              if (refused !== undefined)
                return reply(400, {
                  error: {
                    message: `Invalid schema for response_format 'output': ${refused}.`,
                    type: "invalid_request_error",
                    param: "text.format.schema",
                    code: "invalid_json_schema"
                  }
                });
              return reply(200, respond(body as ResponsesBody, mode));
            }
            return reply(404, {
              error: { message: "Unknown request URL.", type: "invalid_request_error" }
            });
          };
          const go = () => {
            if (mode === "delay") setTimeout(answer, argument);
            else if (mode === "at") setTimeout(answer, Math.max(0, argument - Date.now()));
            else answer();
          };
          // A request a test holds waits for its release, answered then as it says.
          const index = holds.findIndex((item) => item.method === req.method);
          const held = index === -1 ? undefined : holds.splice(index, 1)[0];
          if (held === undefined) go();
          else {
            held.arrive();
            void held.released.then((override) => {
              if (override !== undefined) mode = override;
              go();
            });
          }
        });
      };
      const server = createServer(handle);
      server.keepAliveTimeout = 60_000;
      const gateway = tls === undefined ? undefined : createTlsServer(tls, handle);
      const portOf = (listening: { address: () => unknown }) => {
        const address = listening.address();
        return typeof address === "object" && address !== null && "port" in address
          ? Number(address.port)
          : 0;
      };
      const closing = (listening: typeof server | NonNullable<typeof gateway>) =>
        new Promise<void>((done) => {
          listening.closeAllConnections();
          listening.close(() => done());
        });
      const ready = () =>
        resume(
          Effect.succeed({
            url: `http://127.0.0.1:${portOf(server)}`,
            entries,
            open: () => open,
            hold,
            acceptGatewayKeys: (keys?: ReadonlyArray<string>) => {
              gatewayKeys = keys === undefined ? undefined : new Set(keys);
            },
            ...(gateway === undefined || tls === undefined
              ? {}
              : { gateway: { host: GATEWAY_HOST, port: portOf(gateway), ca: tls.ca } }),
            close: () =>
              Promise.all([
                closing(server),
                ...(gateway === undefined ? [] : [closing(gateway)])
              ]).then(() => undefined)
          })
        );
      server.listen(0, "127.0.0.1", () =>
        gateway === undefined ? ready() : gateway.listen(0, "127.0.0.1", ready)
      );
    }),
    (fake) => Effect.promise(fake.close)
  );

/** The fake a test's Source answers from, for its entries and holds. */
export class Instance extends Context.Service<Instance, Fake>()(
  "@patchy/integrations/models/Fake/Instance"
) {}
/** A fake on loopback for the scope, as `Instance`, with its OpenAI-compatible gateway. */
export const layer = Layer.effect(Instance, start({ gateway: true }).pipe(Effect.orDie));
