/**
 * A Chat Completions answer as Patchy reads it, for each adapter that speaks the protocol:
 * OpenRouter's and an OpenAI-compatible provider's. One rule decides it: an answer fails only
 * when it positively shows what Patchy must not pass off as a plain answer (a refusal, a tool
 * that was called, a message that isn't the assistant's), or when a field Patchy returns to the
 * patch can't be read. A value that only says "nothing here" is nothing, however it is spelled
 * (left out, null, empty). A field Patchy discards is ignored, whatever its shape. What an API
 * carries beyond the protocol, such as OpenRouter's error forms and server tools, its adapter
 * reads on top of this.
 */
import type { ModelUsage } from "@patchy/api";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Wire from "./Wire.js";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** A field that is absent or null, as the reference lets an answer leave one. */
export const unset = (value: unknown) => value === undefined || value === null;
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The protocol's answer, each field on its own, with the parts an adapter reads further. */
export interface Answer {
  /** The whole body. */
  readonly body: Readonly<Record<string, unknown>>;
  /** Its one choice: Patchy asks for one completion, so a body with any other count holds none. */
  readonly choice: Readonly<Record<string, unknown>> | undefined;
  /** The choice's message. */
  readonly message: Readonly<Record<string, unknown>> | undefined;
  /** The choice's `finish_reason`, when it is a string. */
  readonly finish: string | undefined;
  /** Whether the message says it refused: a refusal that is text. */
  readonly refused: boolean;
  /** The message's text, as the adapter reads its `content`. */
  readonly content: string | undefined;
  /**
   * Whether it holds what no plain answer can: a message that isn't the assistant's, a refusal
   * that isn't text, or tool calls, which Patchy never offers.
   */
  readonly broken: boolean;
  readonly usage: ModelUsage;
}

/** A count as the answer gave it, or null when it isn't one Patchy can read. */
const countOf = (value: unknown) => Wire.tokens(typeof value === "number" ? value : undefined);

/** A message's `content` as the protocol gives it: a string, or none. */
const textContent = (content: unknown) => (typeof content === "string" ? content : undefined);

/**
 * `body` read as a Chat Completions answer, or none when it isn't a JSON object. `text` reads the
 * message's `content`; an API that documents more forms than a string passes its own.
 */
export const read = (
  body: string,
  text: (content: unknown) => string | undefined = textContent
): Answer | undefined => {
  const whole = Option.getOrUndefined(decodeJson(body));
  if (!isRecord(whole)) return undefined;
  const choices = Array.isArray(whole.choices) ? whole.choices : [];
  const choice = choices.length === 1 && isRecord(choices[0]) ? choices[0] : undefined;
  const message = choice !== undefined && isRecord(choice.message) ? choice.message : undefined;
  const refusal = message?.refusal;
  const toolCalls = message?.tool_calls;
  const usage = isRecord(whole.usage) ? whole.usage : {};
  return {
    body: whole,
    choice,
    message,
    finish: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
    // A refusal left out, null or empty is none; tool calls left out, null or an empty list.
    refused: typeof refusal === "string" && refusal !== "",
    content: text(message?.content),
    broken:
      (message !== undefined && message.role !== "assistant") ||
      (!unset(refusal) && typeof refusal !== "string") ||
      (!unset(toolCalls) && !(Array.isArray(toolCalls) && toolCalls.length === 0)),
    usage: {
      inputTokens: countOf(usage.prompt_tokens),
      outputTokens: countOf(usage.completion_tokens)
    }
  };
};
