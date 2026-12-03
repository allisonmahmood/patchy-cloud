/**
 * A text call's turn, and its typed output, as every adapter sends them and checks the answer. The
 * output's JSON Schema is made by the transformer Effect's client for the provider converts its
 * structured outputs with (`jsonSchemaOf`). Where the output doesn't go as that structured output,
 * the model is asked for one JSON object matching it, in instructions of Patchy's own beside the
 * call's (`prompt`). Either way the answer's text is checked on the host before it returns
 * (`valueOf`).
 */
import type { ModelsGenerateArgs } from "@patchy/api";
import type * as Prompt from "effect/ai/Prompt";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Errors from "./Errors.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/**
 * A typed output as the JSON Schema a model is sent, natively or in the ask for JSON, by
 * `convert`: `toCodecOpenAI` or `toCodecAnthropic`, as the provider's client converts. One the
 * converter refuses is refused `invalid_request`, nothing sent, its exception the cause.
 */
export const jsonSchemaOf = (
  schema: Source.Output,
  convert: (schema: Source.Output) => { readonly jsonSchema: JsonSchema.JsonSchema }
) =>
  Effect.try({
    try: () => convert(schema).jsonSchema,
    catch: (error) =>
      new Errors.InvalidRequest({ reason: "output", sent: false, cause: Redacted.make(error) })
  });

const encodeSchema = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * One turn: the call's instructions as a system message, then, given a JSON Schema, Patchy's ask
 * for one JSON object matching it as a system message of its own, and the input alone in the user
 * turn.
 */
export const prompt = (
  args: typeof ModelsGenerateArgs.Type,
  asked?: JsonSchema.JsonSchema
): ReadonlyArray<Prompt.SystemMessageEncoded | Prompt.UserMessageEncoded> => [
  ...(args.instructions === undefined
    ? []
    : [{ role: "system" as const, content: args.instructions }]),
  ...(asked === undefined
    ? []
    : [
        {
          role: "system" as const,
          content: `Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ${encodeSchema(asked)}`
        }
      ]),
  { role: "user" as const, content: Wire.inputText(args.input) }
];

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * The typed answer, checked on the host against the call's output, or nothing if it isn't one:
 * its text is one JSON value and nothing else, so prose or a code fence around it makes it none,
 * and a field the output doesn't declare, at any depth, makes it none, as the schema sent says
 * with `additionalProperties: false`. An adapter whose provider documents a looser answer gives
 * `normalize`, applied to the parsed value before it is judged.
 */
export const valueOf = (
  schema: Source.Output,
  text: string,
  normalize: (parsed: unknown) => unknown = (parsed) => parsed
) =>
  Option.flatMap(decodeJson(text), (parsed) =>
    Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })(normalize(parsed))
  );
