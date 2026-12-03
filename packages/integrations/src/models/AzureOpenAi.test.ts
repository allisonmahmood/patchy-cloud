/**
 * Azure OpenAI's adapter against answers in the shapes Microsoft's documentation gives: the final
 * request it sends to a resource's v1 API, how each answer ends, every refusal in Patchy's codes,
 * and the fake provider's Azure path through the real fetch.
 */
import { assert, describe, it } from "@effect/vitest";
import type { HandlerSchema, ModelsDecideArgs, ModelsGenerateArgs, ModelUsage } from "@patchy/api";
import { NodeCryptography } from "@patchy/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Errors from "./Errors.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Source from "./Source.js";

/** What reached the network: the final outbound request, as the provider would see it. */
interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
  /** The body's bytes as sent, as text. */
  readonly raw: string;
}

const KEY = "azure-key-marker-5d1e";
const RESOURCE = "juniper-ai";
const CREDENTIALS = Models.azureCredentials({ resource: RESOURCE, key: KEY });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
/** Usage as the v1 reference documents it, with its detail objects. */
const documentedUsage = (input: number, output: number) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: output,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: input + output
});
/** One of Azure's guardrail results, as the Responses API's `content_filters` holds it. */
const guardrail = (source: "prompt" | "completion", blocked = false) => ({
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
/** A completed Responses answer as the v1 reference documents one, whose message holds `parts`. */
const responses = (
  parts: ReadonlyArray<Record<string, unknown>>,
  extra: Record<string, unknown> = {}
) => ({
  id: "resp_1",
  object: "response",
  created_at: 1741476542,
  status: "completed",
  completed_at: 1741476543,
  error: null,
  incomplete_details: null,
  instructions: null,
  max_output_tokens: 200,
  model: "gpt-5-mini",
  output: [
    { type: "message", id: "msg_1", role: "assistant", status: "completed", content: parts }
  ],
  parallel_tool_calls: true,
  text: { format: { type: "text" } },
  tool_choice: "auto",
  tools: [],
  truncation: "disabled",
  usage: documentedUsage(12, 7),
  content_filters: [guardrail("prompt"), guardrail("completion")],
  ...extra
});
/** An output message holding `parts`. */
const message = (parts: ReadonlyArray<Record<string, unknown>>) => ({
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: parts
});
const textPart = (text: string) => ({
  type: "output_text",
  text,
  annotations: [],
  logprobs: []
});
/** Azure's error body, `{ error: { code, message } }`, as its guide shows a blocked input's. */
const error = (code: string | null, message: string) => ({ error: { code, message } });

/** A provider that answers each request with `answer`, or never answers. */
const provider = (answer: (sent: Sent) => Response | "hang") => {
  const sent: Sent[] = [];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
      const call: Sent = {
        url: url.href,
        method: request.method,
        headers: Object.fromEntries(Object.entries(request.headers)),
        body: JSON.parse(body),
        raw: body
      };
      sent.push(call);
      const reply = answer(call);
      if (reply === "hang") return yield* Effect.never;
      return HttpClientResponse.fromWeb(request, reply);
    })
  );
  return {
    sent,
    source: Source.make.pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(NodeCryptography.layer)
    )
  };
};

/** A role's model on Azure is its deployment's name, which the admin chose. */
const target: Source.Target = { provider: "azure-openai", model: "juniper-writer" };
const deciding: Source.Target = { provider: "azure-openai", model: "juniper-decider" };
const decideArgs: typeof ModelsDecideArgs.Type = {
  input: { subject: "Refund please", body: "I was charged twice." },
  questions: {
    team: {
      type: "choice",
      instructions: "Which team handles it?",
      options: { billing: "Charges and refunds", technical: "Bugs and outages" }
    },
    urgency: {
      type: "scale",
      instructions: "How urgent is it?",
      levels: ["low", "medium", "high"]
    },
    angry: { type: "yesNo", instructions: "The sender is angry." }
  }
};
const dispatch = (
  deadlineMs = 60_000,
  beforeSend: Effect.Effect<Redacted.Redacted<string>, Errors.CallError> = Effect.succeed(
    CREDENTIALS
  )
) =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    deadline: now + deadlineMs,
    attempt: { sent: false } as Source.Attempt,
    beforeSend
  }));
const generateArgs = (
  args: Partial<typeof ModelsGenerateArgs.Type> = {}
): typeof ModelsGenerateArgs.Type => ({
  instructions: "Summarise the request.",
  input: "The printer on floor 2 is out of toner.",
  maxOutputTokens: 200,
  ...args
});
const failed = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((item) => item._tag === "Fail");
  if (reason === undefined || reason._tag !== "Fail") throw new Error("expected a typed failure");
  return reason.error;
};
/**
 * Every header the resource receives, and nothing else: the selected key in `api-key`, no
 * `authorization`, no trace context, no organisation or project.
 */
const assertHeaders = (sent: Sent) => {
  const { "content-length": length, ...named } = sent.headers;
  assert.deepStrictEqual(named, {
    accept: "application/json",
    "api-key": KEY,
    "content-type": "application/json"
  });
  assert.strictEqual(
    Number(length),
    new TextEncoder().encode(JSON.stringify(sent.body)).byteLength
  );
};
const input = [
  { role: "system", content: [{ type: "input_text", text: "Summarise the request." }] },
  {
    role: "user",
    content: [{ type: "input_text", text: "The printer on floor 2 is out of toner." }]
  }
];
const typed = {
  kind: "object",
  fields: {
    team: { kind: "enum", values: ["billing", "technical"] },
    summary: { kind: "text" },
    tags: { kind: "array", element: { kind: "text" } }
  }
} as const;
const nestedTyped = {
  kind: "object",
  fields: { plan: { kind: "object", fields: { team: { kind: "enum", values: ["billing"] } } } }
} as const;
/** An output of `count` text fields at its root. */
const fieldsOutput = (count: number): HandlerSchema => ({
  kind: "object",
  fields: Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, { kind: "text" }]))
});

describe("Azure OpenAI text calls", () => {
  it.effect(
    "sends one Responses request to the resource's v1 API with the key in api-key alone and nothing to keep or continue",
    () =>
      Effect.gen(function* () {
        const fake = provider(() => json(responses([textPart("Order toner for floor 2.")])));
        const source = yield* fake.source;
        const call = yield* dispatch();
        const answer = yield* source.generate(target, generateArgs(), call);
        assert.deepStrictEqual(answer, {
          text: "Order toner for floor 2.",
          usage: { inputTokens: 12, outputTokens: 7 }
        });
        assert.isTrue(call.attempt.sent);
        assert.strictEqual(fake.sent.length, 1);
        const [request] = fake.sent;
        // The resource's own address from its name, the v1 path, and no `api-version`.
        assert.strictEqual(
          request!.url,
          `https://${RESOURCE}.openai.azure.com/openai/v1/responses`
        );
        assert.strictEqual(request!.method, "POST");
        assertHeaders(request!);
        // The whole body: the deployment as the model, no storage directive, previous response,
        // tool, conversation or reasoning state; instructions and input in separate positions.
        assert.deepStrictEqual(request!.body, {
          model: "juniper-writer",
          max_output_tokens: 200,
          input
        });
      })
  );

  it.effect("asks for a typed output through Azure's structured outputs and checks it", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        json(
          responses([
            textPart(JSON.stringify({ team: "billing", summary: "Refund", tags: ["charge"] }))
          ])
        )
      );
      const source = yield* fake.source;
      const answer = yield* source.generate(
        target,
        generateArgs({ output: typed }),
        yield* dispatch()
      );
      assert.deepStrictEqual(answer, {
        value: { team: "billing", summary: "Refund", tags: ["charge"] },
        usage: { inputTokens: 12, outputTokens: 7 }
      });
      assertHeaders(fake.sent[0]!);
      // The whole body, the schema in `text.format` as the guide shows: no tool, nothing to keep.
      assert.deepStrictEqual(fake.sent[0]!.body, {
        model: "juniper-writer",
        max_output_tokens: 200,
        input,
        text: {
          format: {
            type: "json_schema",
            name: "output",
            description: "Response with a JSON object",
            schema: {
              type: "object",
              properties: {
                team: { type: "string", enum: ["billing", "technical"] },
                summary: { type: "string" },
                tags: { type: "array", items: { type: "string" } }
              },
              required: ["team", "summary", "tags"],
              additionalProperties: false
            },
            strict: true
          }
        }
      });
    })
  );

  it.effect("reads the final answer, never the commentary before it, as typed or plain text", () =>
    Effect.gen(function* () {
      // A preamble marked `commentary`, finished or not, then the completed response marked
      // `final_answer`: the preamble neither supplies the answer nor stops it.
      const phased = (final: string, preamble: "completed" | "incomplete") =>
        json(
          responses([], {
            output: [
              {
                ...message([textPart("Here is the plan.")]),
                id: "msg_0",
                status: preamble,
                phase: "commentary"
              },
              { ...message([textPart(final)]), phase: "final_answer" }
            ]
          })
        );
      const plan = { team: "billing", summary: "Refund", tags: ["charge"] };
      for (const preamble of ["completed", "incomplete"] as const) {
        const typedCall = provider(() => phased(JSON.stringify(plan), preamble));
        assert.deepStrictEqual(
          yield* (yield* typedCall.source).generate(
            target,
            generateArgs({ output: typed }),
            yield* dispatch()
          ),
          { value: plan, usage: { inputTokens: 12, outputTokens: 7 } },
          `typed, the preamble ${preamble}`
        );
        const plainCall = provider(() => phased("Order toner for floor 2.", preamble));
        assert.deepStrictEqual(
          yield* (yield* plainCall.source).generate(target, generateArgs(), yield* dispatch()),
          { text: "Order toner for floor 2.", usage: { inputTokens: 12, outputTokens: 7 } },
          `plain, the preamble ${preamble}`
        );
      }
    })
  );

  it.effect(
    "sends a typed output of 100 object properties as structured output, byte for byte",
    () =>
      Effect.gen(function* () {
        const fake = provider(() => json(responses([textPart("{}")])));
        const source = yield* fake.source;
        yield* Effect.exit(
          source.generate(target, generateArgs({ output: fieldsOutput(100) }), yield* dispatch())
        );
        assert.strictEqual(fake.sent.length, 1);
        const names = Array.from({ length: 100 }, (_, i) => `f${i}`);
        // The body's bytes, key order included: the schema in `text.format` and no ask for JSON.
        assert.strictEqual(
          fake.sent[0]!.raw,
          JSON.stringify({
            model: "juniper-writer",
            max_output_tokens: 200,
            input,
            text: {
              format: {
                type: "json_schema",
                name: "output",
                description: "Response with a JSON object",
                schema: {
                  type: "object",
                  properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
                  required: names,
                  additionalProperties: false
                },
                strict: true
              }
            }
          })
        );
      })
  );

  it.effect(
    "asks for JSON in the instructions past 100 object properties, and checks the answer on the host",
    () =>
      Effect.gen(function* () {
        // 101 at the root, one a whole number, and 101 counting every object's: 60, the array's,
        // and 40 within it.
        const wide: HandlerSchema = {
          kind: "object",
          fields: {
            ...(fieldsOutput(100) as { fields: Record<string, HandlerSchema> }).fields,
            count: { kind: "integer" }
          }
        };
        const nested: HandlerSchema = {
          kind: "object",
          fields: {
            ...(fieldsOutput(60) as { fields: Record<string, HandlerSchema> }).fields,
            more: { kind: "array", element: { kind: "nullable", value: fieldsOutput(40) } }
          }
        };
        const texts = (count: number) =>
          Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, `v${i}`]));
        const wideValue = { ...texts(100), count: 7 };
        const nestedValue = { ...texts(60), more: [texts(40), null] };
        const call = (output: HandlerSchema, answer: Record<string, unknown>) =>
          Effect.gen(function* () {
            const fake = provider(() => json(answer));
            const source = yield* fake.source;
            const sent = yield* dispatch();
            const exit = yield* Effect.exit(
              source.generate(target, generateArgs({ output }), sent)
            );
            return { exit, sent: fake.sent, attempt: sent.attempt };
          });
        const prefix =
          "Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ";

        for (const [output, value] of [
          [wide, wideValue],
          [nested, nestedValue]
        ] as const) {
          const { exit, sent, attempt } = yield* call(
            output,
            responses([textPart(JSON.stringify(value))])
          );
          assert.isTrue(Exit.isSuccess(exit), String(exit));
          if (Exit.isSuccess(exit))
            assert.deepStrictEqual(exit.value, {
              value,
              usage: { inputTokens: 12, outputTokens: 7 }
            });
          assert.isTrue(attempt.sent);
          assert.strictEqual(sent.length, 1);
          assertHeaders(sent[0]!);
          // No structured output: the instructions, Patchy's ask for JSON of its own, then the
          // input alone, and nothing else in the body.
          const body = sent[0]!.body as {
            readonly input: ReadonlyArray<{
              readonly role: string;
              readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
            }>;
          };
          assert.sameMembers(Object.keys(body), ["input", "max_output_tokens", "model"]);
          assert.strictEqual(body.input.length, 3);
          assert.deepStrictEqual(body.input[0], input[0]);
          assert.deepStrictEqual(body.input[2], input[1]);
          assert.strictEqual(body.input[1]!.role, "system");
          assert.strictEqual(body.input[1]!.content.length, 1);
          const ask = body.input[1]!.content[0]!;
          assert.strictEqual(ask.type, "input_text");
          assert.isTrue(ask.text.startsWith(prefix), ask.text);
          // The schema structured output would have sent: every object closed and every field
          // required.
          const schema = JSON.parse(ask.text.slice(prefix.length)) as {
            readonly properties: Record<string, unknown>;
            readonly required: ReadonlyArray<string>;
            readonly additionalProperties: boolean;
          };
          assert.strictEqual(schema.additionalProperties, false);
          assert.deepStrictEqual(schema.required, Object.keys(value));
          // A whole number asked for as JSON carries no bounds either.
          if (output === wide)
            assert.deepStrictEqual(schema.properties, {
              ...Object.fromEntries(
                Object.keys(texts(100)).map((name) => [name, { type: "string" }])
              ),
              count: { type: "integer" }
            });
        }

        // An answer that isn't one JSON object of the output's shape is the wrong shape, sent.
        const mismatches: ReadonlyArray<readonly [string, HandlerSchema, string]> = [
          ["an undeclared field", wide, JSON.stringify({ ...wideValue, extra: "x" })],
          [
            "an undeclared nested field",
            nested,
            JSON.stringify({ ...nestedValue, more: [{ ...texts(40), why: "x" }] })
          ],
          ["prose around it", wide, `Here it is: ${JSON.stringify(wideValue)} Hope it helps.`],
          ["a code fence around it", wide, `\`\`\`json\n${JSON.stringify(wideValue)}\n\`\`\``],
          ["a field missing", wide, JSON.stringify(texts(100))],
          ["not a whole number", wide, JSON.stringify({ ...wideValue, count: 1.5 })],
          [
            "past the safe-integer range",
            wide,
            JSON.stringify({ ...wideValue, count: Number.MAX_SAFE_INTEGER + 1 })
          ],
          ["not JSON", wide, "{ not json"]
        ];
        for (const [name, output, text] of mismatches) {
          const { exit, attempt } = yield* call(output, responses([textPart(text)]));
          const refused = failed(exit);
          assert.strictEqual(refused.code, "shape_mismatch", name);
          assert.deepStrictEqual(refused.details, { sent: true }, name);
          assert.isTrue(attempt.sent, name);
        }

        // How it ended is read first, as for any answer.
        const endings: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
          [
            "a partial answer",
            responses([textPart(JSON.stringify(wideValue).slice(0, 40))], {
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" }
            }),
            "output_truncated"
          ],
          [
            "blocked though completed",
            responses([textPart(JSON.stringify(wideValue))], {
              content_filters: [guardrail("prompt"), guardrail("completion", true)]
            }),
            "model_refused"
          ],
          [
            "a refusal",
            responses([{ type: "refusal", refusal: "I can't help with that." }]),
            "model_refused"
          ]
        ];
        for (const [name, answer, code] of endings) {
          const { exit } = yield* call(wide, answer);
          assert.strictEqual(failed(exit).code, code, name);
        }
      })
  );

  it.effect(
    "sends five levels of nesting as structured output and asks for JSON past them, counting each anyOf",
    () =>
      Effect.gen(function* () {
        const object = (fields: Record<string, HandlerSchema>): HandlerSchema => ({
          kind: "object",
          fields
        });
        const text: HandlerSchema = { kind: "text" };
        // The root, a, b, c and d: five levels, the text at the bottom no level of its own.
        const five = object({
          a: object({ b: object({ c: object({ d: object({ e: text }) }) }) })
        });
        // The same with `a` nullable: its `anyOf` is a sixth level, though Patchy's own depth,
        // which a nullable doesn't add to, is the same.
        const nullable = object({
          a: {
            kind: "nullable",
            value: object({ b: object({ c: object({ d: object({ e: text }) }) }) })
          }
        });
        // An array, its element and a nullable inside it: the root, the array, the element, the
        // `anyOf`, b and c.
        const listed = object({
          a: {
            kind: "array",
            element: object({
              b: { kind: "nullable", value: object({ c: object({ d: text }) }) }
            })
          }
        });
        const chain = { a: { b: { c: { d: { e: "v" } } } } };
        const cases: ReadonlyArray<readonly [string, HandlerSchema, unknown, boolean]> = [
          ["five levels", five, chain, true],
          ["a nullable's anyOf a sixth", nullable, chain, false],
          [
            "an array and a nullable's anyOf past five",
            listed,
            { a: [{ b: { c: { d: "v" } } }] },
            false
          ]
        ];
        for (const [name, output, value, native] of cases) {
          const fake = provider(() => json(responses([textPart(JSON.stringify(value))])));
          const source = yield* fake.source;
          const answer = yield* source.generate(
            target,
            generateArgs({ output }),
            yield* dispatch()
          );
          assert.deepStrictEqual<unknown>(
            answer,
            { value, usage: { inputTokens: 12, outputTokens: 7 } },
            name
          );
          const body = fake.sent[0]!.body as { readonly input: ReadonlyArray<unknown> };
          assert.strictEqual("text" in body, native, name);
          assert.strictEqual(body.input.length, native ? 2 : 3, name);
        }
      })
  );

  it.effect(
    "sends every kind a typed output takes without a keyword Azure's page lists as unsupported",
    () =>
      Effect.gen(function* () {
        // The structured-outputs page's unsupported keywords, for strings, numbers, objects and
        // arrays.
        const unsupported = new Set([
          ...["minLength", "maxLength", "pattern", "format"],
          ...["minimum", "maximum", "multipleOf"],
          ...["patternProperties", "unevaluatedProperties", "propertyNames"],
          ...["minProperties", "maxProperties"],
          ...["unevaluatedItems", "contains", "minContains", "maxContains"],
          ...["minItems", "maxItems", "uniqueItems"]
        ]);
        // Each kind, alone, nullable, in an array and described.
        const kinds: ReadonlyArray<readonly [string, HandlerSchema]> = [
          ["text", { kind: "text" }],
          ["integer", { kind: "integer" }],
          ["number", { kind: "number" }],
          ["boolean", { kind: "boolean" }],
          ["enum", { kind: "enum", values: ["billing", "technical"] }],
          ["object", { kind: "object", fields: { n: { kind: "integer" } } }]
        ];
        const fields: Record<string, HandlerSchema> = {};
        for (const [name, kind] of kinds) {
          fields[name] = kind;
          fields[`${name}Nullable`] = { kind: "nullable", value: kind };
          fields[`${name}List`] = { kind: "array", element: kind };
          fields[`${name}Described`] = { ...kind, description: `A ${name}.` };
        }
        const fake = provider(() => json(responses([textPart("{}")])));
        const source = yield* fake.source;
        yield* Effect.exit(
          source.generate(
            target,
            generateArgs({ output: { kind: "object", fields } }),
            yield* dispatch()
          )
        );
        const sent = (
          fake.sent[0]!.body as {
            readonly text?: { readonly format?: { readonly schema?: unknown } };
          }
        ).text?.format?.schema;
        assert.isDefined(sent, "sent as structured output");
        // Every schema the format holds, by its path.
        const carried: Array<string> = [];
        const integers: Array<ReadonlyArray<string>> = [];
        const walk = (node: unknown, path: string): void => {
          if (typeof node !== "object" || node === null || Array.isArray(node)) return;
          const schema = node as Record<string, unknown>;
          for (const key of Object.keys(schema))
            if (unsupported.has(key)) carried.push(`${path} ${key}`);
          if (schema.type === "integer")
            integers.push(Object.keys(schema).filter((key) => key !== "description"));
          for (const [name, value] of Object.entries(
            (schema.properties ?? {}) as Record<string, unknown>
          ))
            walk(value, `${path}.${name}`);
          walk(schema.items, `${path}[]`);
          for (const [index, value] of ((schema.anyOf ?? []) as Array<unknown>).entries())
            walk(value, `${path}|${index}`);
        };
        walk(sent, "");
        assert.deepStrictEqual(carried, []);
        // A whole number, however it is held, says `type: "integer"` and nothing else but its
        // description.
        assert.deepStrictEqual(
          integers,
          Array.from({ length: 8 }, () => ["type"])
        );
      })
  );

  it.effect(
    "sends a whole number as structured output without its bounds, and checks the answer's on the host",
    () =>
      Effect.gen(function* () {
        const output: HandlerSchema = { kind: "object", fields: { n: { kind: "integer" } } };
        const call = (text: string) =>
          Effect.gen(function* () {
            const fake = provider(() => json(responses([textPart(text)])));
            const source = yield* fake.source;
            const exit = yield* Effect.exit(
              source.generate(target, generateArgs({ output }), yield* dispatch())
            );
            return { exit, sent: fake.sent };
          });
        for (const n of [42, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
          const { exit, sent } = yield* call(JSON.stringify({ n }));
          assert.isTrue(Exit.isSuccess(exit), String(exit));
          if (Exit.isSuccess(exit))
            assert.deepStrictEqual(exit.value, {
              value: { n },
              usage: { inputTokens: 12, outputTokens: 7 }
            });
          // Structured output, the whole number `type: "integer"` alone.
          assert.deepStrictEqual(
            (sent[0]!.body as { readonly text: { readonly format: { readonly schema: unknown } } })
              .text.format.schema,
            {
              type: "object",
              properties: { n: { type: "integer" } },
              required: ["n"],
              additionalProperties: false
            }
          );
        }
        // Not a whole number, or one past the safe-integer range either way: sent, and the wrong
        // shape.
        for (const n of ["1.5", "9007199254740992", "-9007199254740992"]) {
          const refused = failed((yield* call(`{"n":${n}}`)).exit);
          assert.strictEqual(refused.code, "shape_mismatch", n);
          assert.deepStrictEqual(refused.details, { sent: true }, n);
        }
      })
  );

  it.effect("finishes each way the answer and its guardrail results say, before any decode", () =>
    Effect.gen(function* () {
      // Each case's code, and for `source_unavailable` its reason, so `answer` and `stopped` can't
      // trade places.
      const cases: ReadonlyArray<
        readonly [
          string,
          Record<string, unknown>,
          typeof ModelsGenerateArgs.Type,
          string,
          ("answer" | "stopped")?
        ]
      > = [
        // A valid-looking partial output is still a cut-off.
        [
          "partial",
          responses([textPart("Order toner for")], {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" }
          }),
          generateArgs(),
          "output_truncated"
        ],
        [
          "typed partial",
          responses([textPart(JSON.stringify({ team: "billing", summary: "R", tags: [] }))], {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" }
          }),
          generateArgs({ output: typed }),
          "output_truncated"
        ],
        // A refusal that carries text is a refusal.
        [
          "refusal with text",
          responses([textPart("Sure, "), { type: "refusal", refusal: "I can't help with that." }]),
          generateArgs(),
          "model_refused"
        ],
        // A guardrail that blocks the output stops it for its content, the stop alone saying so.
        [
          "filtered",
          responses([textPart("Partial")], {
            status: "incomplete",
            incomplete_details: { reason: "content_filter" }
          }),
          generateArgs(),
          "model_refused"
        ],
        [
          "filtered, its results saying blocked",
          responses([textPart("Partial")], {
            status: "incomplete",
            incomplete_details: { reason: "content_filter" },
            content_filters: [guardrail("prompt"), guardrail("completion", true)]
          }),
          generateArgs(),
          "model_refused"
        ],
        // A guardrail result that says blocked is a refusal, whatever the status says.
        [
          "blocked though completed",
          responses([textPart("Here it is.")], {
            content_filters: [guardrail("prompt"), guardrail("completion", true)]
          }),
          generateArgs(),
          "model_refused"
        ],
        [
          "malformed typed",
          responses([textPart("{ not json")]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "empty typed",
          responses([textPart("")]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "wrong shape",
          responses([textPart(JSON.stringify({ team: "sales", summary: "x", tags: [] }))]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        // An undeclared field, at the root or nested, is not the output's shape.
        [
          "an undeclared field",
          responses([
            textPart(JSON.stringify({ team: "billing", summary: "x", tags: [], extra: 1 }))
          ]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "an undeclared nested field",
          responses([textPart(JSON.stringify({ plan: { team: "billing", why: "x" } }))]),
          generateArgs({ output: nestedTyped }),
          "shape_mismatch"
        ],
        // What can be read of how it ended decides, beside an element Patchy can't read.
        [
          "a cut-off beside a broken element",
          responses([], {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output: [message([textPart("Order toner")]), { type: 5 }]
          }),
          generateArgs(),
          "output_truncated"
        ],
        [
          "a refusal beside a broken element",
          responses([], {
            output: [null, message([{ type: "refusal", refusal: "I can't help with that." }])]
          }),
          generateArgs(),
          "model_refused"
        ],
        [
          "a refusal beside a broken part",
          responses([{ type: "" }, { type: "refusal", refusal: "I can't help with that." }]),
          generateArgs(),
          "model_refused"
        ],
        // A success Patchy can't read whole is no answer.
        [
          "a text part beside a broken one",
          responses([textPart("Order toner"), { type: 7 }]),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a text part without its text",
          responses([{ type: "output_text", annotations: [] }]),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "completed with no message",
          responses([], { output: [] }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "completed with reasoning alone",
          responses([], { output: [{ type: "reasoning", id: "rs_1", summary: [] }] }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        // A completed answer whose message is still being written is no final answer, whether
        // or not that message holds text yet.
        [
          "a message still in progress beside the finished one",
          responses([], {
            output: [
              message([textPart("Order toner for floor 2.")]),
              { ...message([]), id: "msg_2", status: "in_progress" }
            ]
          }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a typed message still in progress beside the finished one",
          responses([], {
            output: [
              message([textPart(JSON.stringify({ team: "billing", summary: "Refund", tags: [] }))]),
              { ...message([]), id: "msg_2", status: "in_progress" }
            ]
          }),
          generateArgs({ output: typed }),
          "source_unavailable",
          "answer"
        ],
        [
          "a final message still in progress",
          responses([], {
            output: [{ ...message([textPart("Order toner for floor 2.")]), status: "in_progress" }]
          }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a typed final message still in progress",
          responses([], {
            output: [
              {
                ...message([
                  textPart(JSON.stringify({ team: "billing", summary: "Refund", tags: [] }))
                ]),
                status: "in_progress"
              }
            ]
          }),
          generateArgs({ output: typed }),
          "source_unavailable",
          "answer"
        ],
        // The reference's other spelling of a message's type is never read as one.
        [
          "an output_message",
          responses([], { output: [{ ...message([textPart("Hi")]), type: "output_message" }] }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        // A preamble alone is no final answer.
        [
          "commentary alone",
          responses([], {
            output: [{ ...message([textPart("Let me check.")]), phase: "commentary" }]
          }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "no status",
          responses([textPart("Hi")], { status: undefined }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "failed",
          responses([], {
            status: "failed",
            error: { code: "server_error", message: "The server had an error processing it." }
          }),
          generateArgs(),
          "source_unavailable",
          "stopped"
        ]
      ];
      for (const [name, body, args, code, reason] of cases) {
        const fake = provider(() => json(body));
        const source = yield* fake.source;
        const call = yield* dispatch();
        const ended = failed(yield* Effect.exit(source.generate(target, args, call)));
        assert.strictEqual(ended.code, code, name);
        if (code === "source_unavailable") {
          assert.isDefined(reason, `${name} names its reason`);
          assert.strictEqual(
            "reason" in ended.details ? ended.details.reason : undefined,
            reason,
            name
          );
        }
        assert.isTrue(call.attempt.sent, name);
        assert.deepStrictEqual(
          call.attempt.usage,
          { inputTokens: 12, outputTokens: 7 },
          `${name} keeps usage`
        );
      }
    })
  );

  it.effect(
    "reads usage as unknown when the answer has none, and succeeds exactly at the cap",
    () =>
      Effect.gen(function* () {
        const missing = provider(() => json(responses([textPart("Hi")], { usage: undefined })));
        const answer = yield* (yield* missing.source).generate(
          target,
          generateArgs(),
          yield* dispatch()
        );
        assert.deepStrictEqual(answer, {
          text: "Hi",
          usage: { inputTokens: null, outputTokens: null }
        });
        const capped = provider(() =>
          json(responses([textPart("Exactly")], { usage: documentedUsage(3, 16) }))
        );
        const atCap = yield* (yield* capped.source).generate(
          target,
          generateArgs({ maxOutputTokens: 16 }),
          yield* dispatch()
        );
        assert.deepStrictEqual(atCap, {
          text: "Exactly",
          usage: { inputTokens: 3, outputTokens: 16 }
        });
      })
  );

  it.effect("keeps each token count it can read, whatever the other is", () =>
    Effect.gen(function* () {
      // A count that isn't one makes the answer malformed, and the other count is kept.
      const miscounted = provider(() =>
        json(
          responses([textPart("Hi")], { usage: { ...documentedUsage(12, 7), input_tokens: "12" } })
        )
      );
      const answered = yield* dispatch();
      const malformed = failed(
        yield* Effect.exit((yield* miscounted.source).generate(target, generateArgs(), answered))
      );
      assert.deepStrictEqual(malformed.details, { sent: true, reason: "answer" });
      assert.deepStrictEqual(answered.attempt.usage, { inputTokens: null, outputTokens: 7 });
      // A cut-off stays one, with the count it could read.
      const cut = provider(() =>
        json(
          responses([textPart("Hi")], {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            usage: { ...documentedUsage(12, 7), output_tokens: -1 }
          })
        )
      );
      const call = yield* dispatch();
      const ended = failed(
        yield* Effect.exit((yield* cut.source).generate(target, generateArgs(), call))
      );
      assert.strictEqual(ended.code, "output_truncated");
      assert.deepStrictEqual(call.attempt.usage, { inputTokens: 12, outputTokens: null });
    })
  );
});

describe("Azure OpenAI decision calls", () => {
  /** A Decisions answer as the guide shows one: output tokens count 0. */
  const decisions = (answers: unknown, extra: Record<string, unknown> = {}) =>
    json({ model: "gpt-6-luna", answers, usage: documentedUsage(40, 0), ...extra });
  const answered = [
    {
      type: "choice",
      name: "team",
      choice: "billing",
      probabilities: [
        { value: "billing", probability: 0.9 },
        { value: "technical", probability: 0.1 }
      ],
      confidence: 0.9
    },
    {
      type: "score",
      name: "urgency",
      score: 1.1,
      probabilities: [
        { value: 0, label: "low", probability: 0.1 },
        { value: 1, label: "medium", probability: 0.7 },
        { value: 2, label: "high", probability: 0.2 }
      ],
      confidence: 0.7
    },
    { type: "predicate", name: "angry", probability: 0.2 }
  ];
  const [team, urgency, angry] = answered as unknown as readonly [
    { readonly name: "team"; readonly probabilities: ReadonlyArray<unknown> },
    { readonly name: "urgency"; readonly probabilities: ReadonlyArray<unknown> },
    { readonly name: "angry" }
  ];
  const billing = (probability: unknown) => ({ value: "billing", probability });
  const technical = (probability: unknown) => ({ value: "technical", probability });
  const level = (value: number, label: string, probability: unknown) => ({
    value,
    label,
    probability
  });

  it.effect(
    "sends fixed questions to the resource's Decisions API, the deployment as its model and the key in api-key alone",
    () =>
      Effect.gen(function* () {
        const fake = provider(() => decisions(answered));
        const call = yield* dispatch();
        const answer = yield* (yield* fake.source).decide(deciding, decideArgs, call);
        assert.deepStrictEqual(answer, {
          answers: {
            team: { choice: "billing", probabilities: { billing: 0.9, technical: 0.1 } },
            urgency: {
              level: "medium",
              score: 1.1,
              probabilities: { low: 0.1, medium: 0.7, high: 0.2 }
            },
            angry: { probability: 0.2 }
          },
          usage: { inputTokens: 40, outputTokens: 0 }
        });
        assert.isTrue(call.attempt.sent);
        assert.strictEqual(fake.sent.length, 1);
        const [request] = fake.sent;
        assert.strictEqual(
          request!.url,
          `https://${RESOURCE}.openai.azure.com/openai/v1/decisions`
        );
        assert.strictEqual(request!.method, "POST");
        assertHeaders(request!);
        // The whole body: the deployment the role is mapped to, the input as text, the questions.
        assert.deepStrictEqual(request!.body, {
          model: "juniper-decider",
          input: JSON.stringify({ subject: "Refund please", body: "I was charged twice." }),
          questions: [
            {
              type: "choice",
              name: "team",
              instructions: "Which team handles it?",
              choices: [
                { value: "billing", description: "Charges and refunds" },
                { value: "technical", description: "Bugs and outages" }
              ]
            },
            {
              type: "score",
              name: "urgency",
              instructions: "How urgent is it?",
              levels: [
                { label: "low", description: "low" },
                { label: "medium", description: "medium" },
                { label: "high", description: "high" }
              ]
            },
            { type: "predicate", name: "angry", instructions: "The sender is angry." }
          ]
        });
      })
  );

  it.effect("answers null for a refused question while the others answer", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        decisions([answered[0], { type: "refusal", name: "urgency" }, answered[2]])
      );
      const answer = yield* (yield* fake.source).decide(deciding, decideArgs, yield* dispatch());
      assert.strictEqual(answer.answers.urgency, null);
      assert.deepStrictEqual(answer.answers.angry, { probability: 0.2 });
    })
  );

  it.effect(
    "reads a decision's answers and counts on their own, and a malformed one is never an answer",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [string, Response, ModelUsage]> = [
          [
            "an answer outside its question's terms",
            decisions([answered[0], answered[1], { ...answered[2], probability: 1.4 }]),
            { inputTokens: 40, outputTokens: 0 }
          ],
          [
            "a question left unanswered",
            decisions([answered[0], answered[2]]),
            { inputTokens: 40, outputTokens: 0 }
          ],
          [
            "an answer that isn't one",
            decisions([answered[0], null, answered[2]]),
            { inputTokens: 40, outputTokens: 0 }
          ],
          ["no answers", decisions(undefined), { inputTokens: 40, outputTokens: 0 }],
          // One answer per question, matched by name: a second answer to one, or an answer to one
          // that wasn't asked, makes the whole answer unreadable.
          [
            "a question answered twice",
            decisions([...answered, { ...answered[2], probability: 0.9 }]),
            { inputTokens: 40, outputTokens: 0 }
          ],
          [
            "an answer to a question not asked",
            decisions([...answered, { type: "predicate", name: "spam", probability: 0.5 }]),
            { inputTokens: 40, outputTokens: 0 }
          ],
          [
            "an answer with no name",
            decisions([answered[0], answered[1], { ...answered[2], name: null }]),
            { inputTokens: 40, outputTokens: 0 }
          ],
          [
            "a count that isn't one",
            decisions(answered, { usage: { ...documentedUsage(40, 0), input_tokens: "40" } }),
            { inputTokens: null, outputTokens: 0 }
          ],
          // Inside an answer, each option or level asked once, nothing else, every probability
          // within [0, 1], read before anything keeps one entry per value.
          ...(
            [
              [
                "a choice's option given twice",
                { ...team, probabilities: [billing(0.5), billing(0.9), technical(0.1)] }
              ],
              [
                "a choice's option not asked",
                {
                  ...team,
                  probabilities: [
                    billing(0.8),
                    technical(0.1),
                    { value: "sales", probability: 0.1 }
                  ]
                }
              ],
              ["a choice's option left out", { ...team, probabilities: [billing(1)] }],
              ["a choice of an option not asked", { ...team, choice: "sales" }],
              [
                "a choice's probability past 1",
                { ...team, probabilities: [billing(1.4), technical(0.1)] }
              ],
              [
                "a choice's probability below 0",
                { ...team, probabilities: [billing(1), technical(-0.1)] }
              ],
              [
                "a choice's probability that isn't a number",
                { ...team, probabilities: [billing("0.9"), technical(0.1)] }
              ],
              [
                "a scale's level given twice",
                {
                  ...urgency,
                  probabilities: [
                    level(0, "low", 0.1),
                    level(1, "medium", 0.3),
                    level(1, "medium", 0.4),
                    level(2, "high", 0.2)
                  ]
                }
              ],
              [
                "a scale's level not asked",
                { ...urgency, probabilities: [...urgency.probabilities, level(3, "critical", 0)] }
              ],
              [
                "a scale's level left out",
                { ...urgency, probabilities: urgency.probabilities.slice(0, 2) }
              ],
              [
                "a scale's level named for another",
                {
                  ...urgency,
                  probabilities: [
                    level(0, "high", 0.1),
                    level(1, "medium", 0.7),
                    level(2, "low", 0.2)
                  ]
                }
              ],
              [
                "a scale's probability past 1",
                {
                  ...urgency,
                  probabilities: [
                    level(0, "low", 0.1),
                    level(1, "medium", 1.7),
                    level(2, "high", 0.2)
                  ]
                }
              ],
              ["a scale's score past its top level", { ...urgency, score: 2.5 }],
              ["a scale's score below its lowest", { ...urgency, score: -0.5 }],
              ["a yes-or-no probability below 0", { ...angry, probability: -0.1 }],
              ["a yes-or-no probability that isn't a number", { ...angry, probability: null }],
              ["an answer of another kind than its question", { ...angry, type: "choice" }]
            ] as const
          ).map(
            ([name, broken]) =>
              [
                name,
                decisions(
                  [team, urgency, angry].map((answer) =>
                    answer.name === broken.name ? broken : answer
                  )
                ),
                { inputTokens: 40, outputTokens: 0 }
              ] as const
          )
        ];
        for (const [name, response, usage] of cases) {
          const fake = provider(() => response);
          const call = yield* dispatch();
          const refused = failed(
            yield* Effect.exit((yield* fake.source).decide(deciding, decideArgs, call))
          );
          assert.strictEqual(refused.code, "source_unavailable", name);
          assert.deepStrictEqual(refused.details, { sent: true, reason: "answer" }, name);
          // The refusal keeps what was counted; the attempt's record reads it from there.
          assert.deepStrictEqual(
            "usage" in refused ? refused.usage : undefined,
            usage,
            `${name} keeps what was counted`
          );
        }
        // An answer without usage is still an answer, its counts unknown.
        const uncounted = provider(() => decisions(answered, { usage: undefined }));
        const answer = yield* (yield* uncounted.source).decide(
          deciding,
          decideArgs,
          yield* dispatch()
        );
        assert.deepStrictEqual(answer.usage, { inputTokens: null, outputTokens: null });
      })
  );

  it.effect(
    "maps a decision's refusals as a text call's, a deployment or region that can't decide included",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [string, Response, string, Record<string, unknown>]> = [
          [
            "blocked input",
            json(error("content_filter", "The response was filtered."), 400),
            "model_refused",
            { sent: true }
          ],
          // The guide gives no refusal for a deployment that isn't gpt-6-luna, or a region
          // the endpoint hasn't reached: whatever 4xx Azure answers is the provider's.
          [
            "a deployment that can't decide",
            json(error("OperationNotSupported", "The operation is not supported."), 400),
            "invalid_request",
            { sent: true, reason: "provider", upstreamStatus: 400 }
          ],
          [
            "a region without the endpoint",
            json(error("404", "Resource not found"), 404),
            "invalid_request",
            { sent: true, reason: "provider", upstreamStatus: 404 }
          ],
          [
            "rate limited",
            json(error("429", "Rate limit is exceeded."), 429, { "retry-after-ms": "7000" }),
            "source_rate_limited",
            { sent: true, limit: "requests" }
          ],
          [
            "network access",
            json(error("403", "Denied."), 403),
            "source_unavailable",
            { sent: true, reason: "access", upstreamStatus: 403 }
          ]
        ];
        for (const [name, response, code, details] of cases) {
          const fake = provider(() => response.clone());
          const refused = failed(
            yield* Effect.exit((yield* fake.source).decide(deciding, decideArgs, yield* dispatch()))
          );
          assert.strictEqual(refused.code, code, name);
          assert.deepStrictEqual(refused.details, details, name);
          assert.strictEqual(fake.sent.length, 1, `${name}: one request`);
        }
      })
  );
});

describe("Azure OpenAI refusals", () => {
  it.effect("maps each HTTP refusal to Patchy's codes, one request each", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Response, string, Record<string, unknown>, number | undefined]
      > = [
        // A guardrail that blocks the input, as the Responses guide shows it.
        [
          "blocked input",
          json(
            error(
              "content_filter",
              "The response was filtered due to the prompt triggering content management policy."
            ),
            400
          ),
          "model_refused",
          { sent: true },
          undefined
        ],
        // The same, in the flat shape the v1 reference's error table gives.
        [
          "blocked input, flat",
          json({ code: "content_filter", message: "The response was filtered." }, 400),
          "model_refused",
          { sent: true },
          undefined
        ],
        // Its rate limit, waited out by `retry-after-ms`, in milliseconds.
        [
          "rate limited",
          json(error("429", "Rate limit is exceeded. Try again in 7 seconds."), 429, {
            "retry-after-ms": "7000"
          }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          7
        ],
        [
          "rate limited, part of a second",
          json(error("429", "Rate limit is exceeded."), 429, { "retry-after-ms": "1500" }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          2
        ],
        // A count past any safe integer advises nothing rather than an endless wait.
        [
          "rate limited, an absurd wait",
          json(error("429", "Rate limit is exceeded."), 429, { "retry-after-ms": "9".repeat(400) }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          undefined
        ],
        // Its ceiling is one past the safe integers, though the nearest number isn't: the ordinary
        // header decides.
        [
          "rate limited, a wait just past a safe integer",
          json(error("429", "Rate limit is exceeded."), 429, {
            "retry-after-ms": "9007199254740991001",
            "retry-after": "3"
          }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          3
        ],
        [
          "rate limited, in seconds",
          json(error("429", "Rate limit is exceeded."), 429, { "retry-after": "3" }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          3
        ],
        [
          "the key",
          json(
            error(
              "401",
              "Access denied due to invalid subscription key or wrong API endpoint. Make sure to provide a valid key for an active subscription and use a correct regional API endpoint for your resource."
            ),
            401
          ),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ],
        [
          // A valid key from outside the resource's network rules, or a suspended resource.
          "network access or a suspended resource",
          json(error("403", "The resource has been temporarily blocked."), 403),
          "source_unavailable",
          { sent: true, reason: "access", upstreamStatus: 403 },
          undefined
        ],
        [
          "no such deployment",
          json(
            error(
              "DeploymentNotFound",
              "The API deployment for this resource does not exist. If you created the deployment within the last 5 minutes, please wait a moment and try again."
            ),
            404
          ),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 404 },
          undefined
        ],
        [
          "invalid",
          json(error(null, "Invalid request."), 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        [
          "server error",
          json(error("InternalServerError", "Internal server error."), 500),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 500 },
          undefined
        ],
        [
          "unavailable",
          json(error("ServiceUnavailable", "The service is unavailable."), 503),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 503 },
          undefined
        ]
      ];
      for (const [name, response, code, details, retryAfter] of cases) {
        const fake = provider(() => response.clone());
        const source = yield* fake.source;
        const refused = failed(
          yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
        );
        assert.strictEqual(refused.code, code, name);
        assert.deepStrictEqual(refused.details, details, name);
        assert.strictEqual(
          "retryAfterSeconds" in refused ? refused.retryAfterSeconds : undefined,
          retryAfter,
          name
        );
        assert.strictEqual(fake.sent.length, 1, `${name}: one request, never retried`);
      }
    })
  );

  it.effect("tells an admin a 403 is the resource's network rules or state, not the key", () =>
    Effect.gen(function* () {
      const said = (status: number) =>
        Effect.gen(function* () {
          const fake = provider(() => json(error(String(status), "Denied."), status));
          return failed(
            yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
            )
          ).message;
        });
      const forbidden = yield* said(403);
      assert.include(forbidden, "network rules");
      assert.notInclude(forbidden, "replace");
      // A 401 is still the key's.
      assert.include(yield* said(401), "Ask an admin to replace it.");
    })
  );

  it.effect(
    "reads content_filter as a refusal on a 400 alone, and no code as a spending limit",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [Response, string, Record<string, unknown>]> = [
          [
            json(error("content_filter", "Filtered."), 429),
            "source_rate_limited",
            { sent: true, limit: "requests" }
          ],
          [
            json(error("content_filter", "Filtered."), 500),
            "source_unavailable",
            { sent: true, reason: "provider", upstreamStatus: 500 }
          ],
          // Azure's pages give no credit or spend refusal: a 429 is its rate limit, whatever it says.
          [
            json(
              { error: { code: "insufficient_quota", type: "insufficient_quota", message: "" } },
              429
            ),
            "source_rate_limited",
            { sent: true, limit: "requests" }
          ]
        ];
        for (const [response, code, details] of cases) {
          const fake = provider(() => response.clone());
          const refused = failed(
            yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
            )
          );
          assert.strictEqual(refused.code, code);
          assert.deepStrictEqual(refused.details, details);
        }
      })
  );

  it.effect("keeps the key and the input out of every refusal it says", () =>
    Effect.gen(function* () {
      const marker = "INPUT-MARKER-1c9a";
      const fake = provider(() =>
        json(error("401", `Access denied for key ${KEY} on ${RESOURCE}. Input was: ${marker}`), 401)
      );
      const source = yield* fake.source;
      const refused = failed(
        yield* Effect.exit(
          source.generate(target, generateArgs({ input: marker }), yield* dispatch())
        )
      );
      for (const said of [
        refused.message,
        JSON.stringify(refused.details),
        JSON.stringify(refused),
        String(refused)
      ]) {
        assert.notInclude(said, KEY);
        assert.notInclude(said, marker);
      }
    })
  );

  it.effect("sends nothing when the stored credentials don't name a resource as Azure does", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(responses([textPart("Hi")])));
      const source = yield* fake.source;
      for (const stored of [
        JSON.stringify({ resource: "evil.example.com/x", key: KEY }),
        JSON.stringify({ resource: "-juniper", key: KEY }),
        JSON.stringify({ resource: RESOURCE, key: "" }),
        JSON.stringify({ resource: RESOURCE, key: KEY, host: "evil.example.com" }),
        KEY
      ]) {
        const call = yield* dispatch(60_000, Effect.succeed(Redacted.make(stored)));
        const refused = failed(yield* Effect.exit(source.generate(target, generateArgs(), call)));
        assert.strictEqual(refused.code, "source_unavailable", stored);
        assert.deepStrictEqual(refused.details, { sent: false, reason: "key" }, stored);
        assert.isFalse(call.attempt.sent, stored);
      }
      assert.strictEqual(fake.sent.length, 0);
    })
  );
});

describe("Azure OpenAI at the fake", () => {
  it.live("answers at the fake's Azure path through the real fetch, its key in api-key alone", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* Source.makeAt(fake.url).pipe(
        Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
      );
      const ask = (text: string) =>
        Effect.flatMap(dispatch(), (call) =>
          Effect.exit(source.generate(target, generateArgs({ input: text }), call))
        );
      const answered = yield* ask("The printer on floor two is out of toner");
      assert.isTrue(Exit.isSuccess(answered), String(answered));
      if (Exit.isSuccess(answered))
        assert.deepInclude(answered.value, {
          text: 'Read 9 words, starting "the printer on floor two".'
        });
      assert.deepInclude(failed(yield* ask("Help [fake:blocked]")), { code: "model_refused" });
      assert.deepInclude(failed(yield* ask("Help [fake:filter]")), { code: "model_refused" });
      const rate = failed(yield* ask("Help [fake:rate]"));
      assert.deepInclude(rate, { code: "source_rate_limited", retryAfterSeconds: 7 });
      assert.deepStrictEqual(
        fake.entries.map((entry) => [entry.path, entry.status]),
        [
          ["/openai/v1/responses", 200],
          ["/openai/v1/responses", 400],
          ["/openai/v1/responses", 200],
          ["/openai/v1/responses", 429]
        ]
      );
      for (const entry of fake.entries) {
        assert.include(entry.headers, "api-key");
        assert.notInclude(entry.headers, "authorization");
        assert.notInclude(entry.headers, "traceparent");
        assert.deepStrictEqual(entry.bodyKeys, ["input", "max_output_tokens", "model"]);
      }
    }).pipe(Effect.scoped)
  );

  it.live(
    "asks for JSON past 100 object properties at the fake's Azure path, and checks the answer on the host",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start();
        const source = yield* Source.makeAt(fake.url).pipe(
          Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
        );
        const ask = (text: string, output: HandlerSchema) =>
          Effect.flatMap(dispatch(), (call) =>
            Effect.exit(
              source.generate(
                target,
                // Room for a hundred fields, which the fake would otherwise cut off at the cap.
                generateArgs({ input: text, output, maxOutputTokens: 2000 }),
                call
              )
            )
          );
        // The fake fills each text field with the input's first six words.
        const filled = (count: number) =>
          Object.fromEntries(
            Array.from({ length: count }, (_, i) => [`f${i}`, "the printer on floor two is"])
          );
        const printer = "The printer on floor two is out of toner";
        const wide = yield* ask(printer, fieldsOutput(101));
        assert.isTrue(Exit.isSuccess(wide), String(wide));
        if (Exit.isSuccess(wide)) assert.deepInclude(wide.value, { value: filled(101) });
        // A field the output doesn't declare, words around the JSON, or another shape: sent, and
        // the wrong shape.
        for (const marker of ["[fake:extra]", "[fake:prose]", "[fake:mismatch]"]) {
          const refused = failed(yield* ask(`Help ${marker}`, fieldsOutput(101)));
          assert.strictEqual(refused.code, "shape_mismatch", marker);
          assert.deepStrictEqual(refused.details, { sent: true }, marker);
        }
        // At 100 it goes as structured output, its answer checked the same way.
        const native = yield* ask(printer, fieldsOutput(100));
        assert.isTrue(Exit.isSuccess(native), String(native));
        if (Exit.isSuccess(native)) assert.deepInclude(native.value, { value: filled(100) });
        assert.strictEqual(
          failed(yield* ask("Help [fake:extra]", fieldsOutput(100))).code,
          "shape_mismatch"
        );
        const asked = ["input", "max_output_tokens", "model"];
        assert.deepStrictEqual(
          fake.entries.map((entry) => [entry.path, entry.status, entry.bodyKeys]),
          [
            ...Array.from({ length: 4 }, () => ["/openai/v1/responses", 200, asked]),
            ...Array.from({ length: 2 }, () => ["/openai/v1/responses", 200, [...asked, "text"]])
          ]
        );
      }).pipe(Effect.scoped)
  );

  it.live("decides at the fake's Azure path through the real fetch, its key in api-key alone", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* Source.makeAt(fake.url).pipe(
        Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
      );
      const decide = (input: string) =>
        Effect.flatMap(dispatch(), (call) =>
          Effect.exit(source.decide(deciding, { ...decideArgs, input }, call))
        );
      const decided = yield* decide("I was charged twice, please refund me today");
      assert.isTrue(Exit.isSuccess(decided), String(decided));
      if (Exit.isSuccess(decided)) {
        assert.deepInclude(decided.value.answers.team as object, { choice: "billing" });
        assert.deepStrictEqual(decided.value.usage.outputTokens, 0);
      }
      const refused = yield* decide("Help [fake:refuse]");
      assert.isTrue(Exit.isSuccess(refused), String(refused));
      if (Exit.isSuccess(refused)) assert.strictEqual(refused.value.answers.angry, null);
      assert.deepInclude(failed(yield* decide("Help [fake:blocked]")), { code: "model_refused" });
      assert.deepStrictEqual(
        fake.entries.map((entry) => [entry.path, entry.status]),
        [
          ["/openai/v1/decisions", 200],
          ["/openai/v1/decisions", 200],
          ["/openai/v1/decisions", 400]
        ]
      );
      for (const entry of fake.entries) {
        assert.include(entry.headers, "api-key");
        assert.notInclude(entry.headers, "authorization");
        assert.deepStrictEqual(entry.bodyKeys, ["input", "model", "questions"]);
      }
    }).pipe(Effect.scoped)
  );
});
