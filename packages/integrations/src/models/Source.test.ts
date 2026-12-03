// @effect-diagnostics nodeBuiltinImport:off -- a local HTTP server proves what the real fetch transport does with a redirect.
import { createServer } from "node:http";
import { assert, describe, it } from "@effect/vitest";
import type { HandlerSchema, ModelsDecideArgs, ModelsGenerateArgs } from "@patchy/api";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { NodeCryptography } from "@patchy/core";
import * as Errors from "./Errors.js";
import * as Source from "./Source.js";

/** What reached the network: the final outbound request, as the provider would see it. */
interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

const KEY = "sk-test-key-marker";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
/** Usage as OpenAI documents it, with its detail objects. */
const documentedUsage = (input: number, output: number) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: output,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: input + output
});
/** A completed Responses answer as OpenAI documents one, whose message holds `parts`. */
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
  model: "gpt-test",
  output: [
    { type: "message", id: "msg_1", role: "assistant", status: "completed", content: parts }
  ],
  parallel_tool_calls: true,
  previous_response_id: null,
  reasoning: { effort: null, summary: null },
  store: true,
  temperature: 1,
  text: { format: { type: "text" } },
  tool_choice: "auto",
  tools: [],
  top_p: 1,
  truncation: "disabled",
  usage: documentedUsage(12, 7),
  user: null,
  metadata: {},
  ...extra
});
const textPart = (text: string) => ({ type: "output_text", text, annotations: [] });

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
        body: JSON.parse(body)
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

const target: Source.Target = { provider: "openai", model: "gpt-test" };
const deciding: Source.Target = { provider: "openai", model: "gpt-6-luna" };
const dispatch = (
  deadlineMs = 60_000,
  beforeSend: Effect.Effect<Redacted.Redacted<string>, Errors.CallError> = Effect.succeed(
    Redacted.make(KEY)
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
/** The limit a refusal names, if it names one. */
const limitOf = (error: object) => ("limitId" in error ? error.limitId : undefined);
const failed = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (error === undefined || error._tag !== "Fail") throw new Error("expected a typed failure");
  return error.error;
};
/** Every header the provider receives, and nothing else: no trace context, no organisation. */
const assertHeaders = (sent: Sent) => {
  const { "content-length": length, ...named } = sent.headers;
  assert.deepStrictEqual(named, {
    accept: "application/json",
    authorization: `Bearer ${KEY}`,
    "content-type": "application/json"
  });
  assert.strictEqual(
    Number(length),
    new TextEncoder().encode(JSON.stringify(sent.body)).byteLength
  );
};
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
  fields: {
    plan: {
      kind: "array",
      element: { kind: "object", fields: { team: { kind: "enum", values: ["billing"] } } }
    }
  }
} as const;

describe("OpenAI text calls", () => {
  it.effect("sends one Responses request with the key alone and nothing to keep or continue", () =>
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
      assert.strictEqual(request!.url, "https://api.openai.com/v1/responses");
      assert.strictEqual(request!.method, "POST");
      // No trace context, no organisation or project, nothing but the selected key.
      assertHeaders(request!);
      // The whole body: no storage directive, previous response, tool, conversation or reasoning
      // state; instructions and input in separate positions.
      assert.deepStrictEqual(request!.body, {
        model: "gpt-test",
        max_output_tokens: 200,
        input: [
          { role: "system", content: [{ type: "input_text", text: "Summarise the request." }] },
          {
            role: "user",
            content: [{ type: "input_text", text: "The printer on floor 2 is out of toner." }]
          }
        ]
      });
    })
  );

  it.effect("asks for a typed output through OpenAI's own structured outputs and checks it", () =>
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
      // The whole body, the compiled schema included: no tool definition, nothing to keep.
      assert.deepStrictEqual(fake.sent[0]!.body, {
        model: "gpt-test",
        max_output_tokens: 200,
        input: [
          { role: "system", content: [{ type: "input_text", text: "Summarise the request." }] },
          {
            role: "user",
            content: [{ type: "input_text", text: "The printer on floor 2 is out of toner." }]
          }
        ],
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

  it.effect(
    "asks for JSON past the guide's limits on a schema's strings, and goes natively just inside them",
    () =>
      Effect.gen(function* () {
        /** `count` distinct enum values, `total` characters in all. */
        const valuesOf = (count: number, total: number) =>
          Array.from({ length: count }, (_, i) =>
            String(i).padEnd(Math.floor(total / count) + (i < total % count ? 1 : 0), "x")
          );
        const choice = (values: ReadonlyArray<string>): HandlerSchema => ({
          kind: "object",
          fields: { choice: { kind: "enum", values: [...values] } }
        });
        /** Two enums of 248 values, and the names `a` and `b`: `total` characters in all. */
        const pair = (total: number): HandlerSchema => ({
          kind: "object",
          fields: {
            a: { kind: "enum", values: valuesOf(248, Math.floor((total - 2) / 2)) },
            b: { kind: "enum", values: valuesOf(248, Math.ceil((total - 2) / 2)) }
          }
        });
        const cases: ReadonlyArray<readonly [string, HandlerSchema, boolean]> = [
          ["251 enum values in 15,000 characters", choice(valuesOf(251, 15_000)), true],
          ["250 enum values in 17,500 characters", choice(valuesOf(250, 17_500)), true],
          ["251 enum values in 15,001 characters", choice(valuesOf(251, 15_001)), false],
          ["300 enum values in 18,000 characters", choice(valuesOf(300, 18_000)), false],
          ["120,000 characters of names and values", pair(120_000), true],
          ["120,001 characters of names and values", pair(120_001), false],
          // Under by characters, over by bytes: each value three digits and 37 `é`, 40 characters
          // and 77 bytes, 10,040 characters and 19,327 bytes in all.
          [
            "251 enum values in 10,040 characters and 19,327 bytes",
            choice(
              Array.from({ length: 251 }, (_, i) => String(i).padStart(3, "0") + "é".repeat(37))
            ),
            false
          ]
        ];
        const prefix =
          "Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ";
        for (const [name, output, native] of cases) {
          const fields = (output as { fields: Record<string, { values: ReadonlyArray<string> }> })
            .fields;
          const value = Object.fromEntries(
            Object.entries(fields).map(([field, { values }]) => [field, values[3]!])
          );
          const call = (text: string) =>
            Effect.gen(function* () {
              const fake = provider(() => json(responses([textPart(text)])));
              const sent = yield* dispatch();
              const exit = yield* Effect.exit(
                (yield* fake.source).generate(target, generateArgs({ output }), sent)
              );
              return { exit, sent: fake.sent, attempt: sent.attempt };
            });
          const { exit, sent } = yield* call(JSON.stringify(value));
          assert.isTrue(Exit.isSuccess(exit), `${name}: ${String(exit)}`);
          if (Exit.isSuccess(exit))
            assert.deepStrictEqual(
              exit.value,
              { value, usage: { inputTokens: 12, outputTokens: 7 } },
              name
            );
          const body = sent[0]!.body as {
            readonly input: ReadonlyArray<{
              readonly role: string;
              readonly content: ReadonlyArray<{ readonly text: string }>;
            }>;
          };
          // Natively, the schema in `text.format`; past a limit, no structured output, and
          // Patchy's ask for JSON between the instructions and the input.
          assert.strictEqual("text" in body, native, name);
          assert.strictEqual(body.input.length, native ? 2 : 3, name);
          if (!native) {
            assert.strictEqual(body.input[1]!.role, "system", name);
            const ask = body.input[1]!.content[0]!.text;
            assert.isTrue(ask.startsWith(prefix), name);
            const asked = JSON.parse(ask.slice(prefix.length)) as {
              readonly properties: Record<string, { readonly enum: ReadonlyArray<string> }>;
            };
            for (const [field, { values }] of Object.entries(fields))
              assert.deepStrictEqual(asked.properties[field]!.enum, values, name);
            // A value the output doesn't take is the wrong shape, sent.
            const { exit: wrong, attempt } = yield* call(
              JSON.stringify(
                Object.fromEntries(Object.keys(fields).map((field) => [field, "none of these"]))
              )
            );
            const refused = failed(wrong);
            assert.strictEqual(refused.code, "shape_mismatch", name);
            assert.deepStrictEqual(refused.details, { sent: true }, name);
            assert.isTrue(attempt.sent, name);
          }
        }
      })
  );

  it.effect("asks for JSON past ten levels of nesting, counting each anyOf the schema keeps", () =>
    Effect.gen(function* () {
      const nullable = (value: HandlerSchema, description?: string): HandlerSchema => ({
        kind: "nullable",
        value,
        ...(description === undefined ? {} : { description })
      });
      const object = (fields: Record<string, HandlerSchema>): HandlerSchema => ({
        kind: "object",
        fields
      });
      /** The root, then four nullable objects down to `e`, Patchy's five levels. */
      const chain = (e: HandlerSchema) =>
        object({
          a: nullable(
            object({ b: nullable(object({ c: nullable(object({ d: nullable(object({ e })) })) })) })
          )
        });
      const text: HandlerSchema = { kind: "text" };
      // Ten layers: the root, an `anyOf` and an object at each of four levels, and `e`'s `anyOf`.
      // A described nullable inside a nullable keeps its own `anyOf`, an eleventh.
      const cases: ReadonlyArray<readonly [string, HandlerSchema, boolean]> = [
        ["ten levels", chain(nullable(text)), true],
        ["eleven levels", chain(nullable(nullable(text, "The note, if any."))), false]
      ];
      const value = { a: { b: { c: { d: { e: "v" } } } } };
      for (const [name, output, native] of cases) {
        const call = (text: string) =>
          Effect.gen(function* () {
            const fake = provider(() => json(responses([textPart(text)])));
            const exit = yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs({ output }), yield* dispatch())
            );
            return { exit, sent: fake.sent };
          });
        const { exit, sent } = yield* call(JSON.stringify(value));
        assert.isTrue(Exit.isSuccess(exit), `${name}: ${String(exit)}`);
        if (Exit.isSuccess(exit))
          assert.deepStrictEqual(
            exit.value,
            { value, usage: { inputTokens: 12, outputTokens: 7 } },
            name
          );
        const body = sent[0]!.body as { readonly input: ReadonlyArray<unknown> };
        assert.strictEqual("text" in body, native, name);
        assert.strictEqual(body.input.length, native ? 2 : 3, name);
        // Asked for as JSON, an answer of another shape is the wrong shape, sent.
        if (!native) {
          const refused = failed((yield* call(JSON.stringify({ a: { b: 1 } }))).exit);
          assert.strictEqual(refused.code, "shape_mismatch", name);
          assert.deepStrictEqual(refused.details, { sent: true }, name);
        }
      }
    })
  );

  it.effect("finishes each way the answer says, from its own status before any decode", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Record<string, unknown>, typeof ModelsGenerateArgs.Type, string]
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
        // A partial typed answer that happens to parse is still a cut-off.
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
        // A field the output doesn't declare, at the root or nested, is the wrong shape, never
        // dropped, as the strict schema sent says.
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
          responses([textPart(JSON.stringify({ plan: [{ team: "billing", why: "x" }] }))]),
          generateArgs({ output: nestedTyped }),
          "shape_mismatch"
        ],
        [
          "other stop",
          responses([textPart("Hi")], {
            status: "incomplete",
            incomplete_details: { reason: "max_messages" }
          }),
          generateArgs(),
          "source_unavailable"
        ],
        [
          "failed",
          responses([], {
            status: "failed",
            error: { code: "server_error", message: "The server had an error processing it." }
          }),
          generateArgs(),
          "source_unavailable"
        ]
      ];
      for (const [name, body, args, code] of cases) {
        const fake = provider(() => json(body));
        const source = yield* fake.source;
        const call = yield* dispatch();
        const error = failed(yield* Effect.exit(source.generate(target, args, call)));
        assert.strictEqual(error.code, code, name);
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
          json(
            responses([textPart("Exactly")], {
              usage: { input_tokens: 3, output_tokens: 16, total_tokens: 19 }
            })
          )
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

  it.effect("refuses an output Patchy can't send before converting or sending it", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(responses([textPart("{}")])));
      const source = yield* fake.source;
      let deep: Record<string, unknown> = { kind: "text" };
      for (let level = 0; level < 7; level++) deep = { kind: "object", fields: { next: deep } };
      for (const output of [
        { kind: "text" },
        { kind: "object", fields: { when: { kind: "timestamp" } } },
        { kind: "object", fields: { maybe: { kind: "text", optional: true } } },
        deep,
        {
          kind: "object",
          fields: { many: { kind: "enum", values: Array.from({ length: 600 }, (_, i) => `v${i}`) } }
        }
      ]) {
        const error = failed(
          yield* Effect.exit(
            source.generate(
              target,
              generateArgs({
                output: output as NonNullable<(typeof ModelsGenerateArgs.Type)["output"]>
              }),
              yield* dispatch()
            )
          )
        );
        assert.strictEqual(error.code, "invalid_request");
        assert.deepInclude(error.details, { sent: false, reason: "output" });
      }
      assert.strictEqual(fake.sent.length, 0);
    })
  );
});

describe("OpenAI refusals", () => {
  it.effect("maps each HTTP refusal to Patchy's codes, one request each", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [Response, string, Record<string, unknown>, number | undefined]
      > = [
        [
          json({ error: { type: "rate_limit_error", code: "slow_down" } }, 429, {
            "retry-after": "7"
          }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          7
        ],
        [
          json({ error: { type: "insufficient_quota", code: "credit_balance_exhausted" } }, 429),
          "source_rate_limited",
          { sent: true, limit: "quota" },
          undefined
        ],
        [
          json({ error: { type: "invalid_request_error", code: "invalid_api_key" } }, 401),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ],
        // As the key check reads them: a 401 that isn't the key, such as an account in no
        // organization, and a 403, such as a country OpenAI doesn't serve, are access.
        [
          json(
            {
              error: {
                type: "invalid_request_error",
                code: null,
                message: "You must be a member of an organization to use the API."
              }
            },
            401
          ),
          "source_unavailable",
          { sent: true, reason: "access", upstreamStatus: 401 },
          undefined
        ],
        [
          json(
            {
              error: {
                type: "request_forbidden",
                code: "unsupported_country_region_territory",
                message: "Country, region, or territory not supported"
              }
            },
            403
          ),
          "source_unavailable",
          { sent: true, reason: "access", upstreamStatus: 403 },
          undefined
        ],
        // A key without the permission the endpoint needs is the key's, as the check reads it.
        [
          json({ error: { type: "invalid_request_error", code: "missing_scope" } }, 401),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ],
        [
          json({ error: { type: "invalid_request_error" } }, 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        [
          json(
            { error: { type: "service_unavailable_error", code: "server_is_overloaded" } },
            503,
            {
              "retry-after": "2"
            }
          ),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 503 },
          2
        ]
      ];
      for (const [response, code, details, retryAfter] of cases) {
        const fake = provider(() => response.clone());
        const source = yield* fake.source;
        const error = failed(
          yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
        );
        assert.strictEqual(error.code, code);
        assert.deepStrictEqual(error.details, details);
        assert.strictEqual(
          "retryAfterSeconds" in error ? error.retryAfterSeconds : undefined,
          retryAfter
        );
        assert.strictEqual(fake.sent.length, 1, "one request, never retried or redirected");
      }
    })
  );

  it.effect(
    "reads a key without the scope a call needs as its permission, by the code or the words",
    () =>
      Effect.gen(function* () {
        const words =
          "You have insufficient permissions for this operation. Missing scopes: model.request.";
        const refusal = (status: number, code: string | null, message: string) =>
          json({ error: { type: "invalid_request_error", code, message } }, status);
        const cases: ReadonlyArray<
          readonly [string, Response, "key" | "access", true | undefined]
        > = [
          ["missing_scope", refusal(401, "missing_scope", words), "key", true],
          ["no code, the words naming the scope, on a 401", refusal(401, null, words), "key", true],
          ["no code, the words naming the scope, on a 403", refusal(403, null, words), "key", true],
          // A code keeps precedence over the words, and words naming no scope aren't one.
          [
            "another code beside the words",
            refusal(401, "another_code", words),
            "access",
            undefined
          ],
          [
            "words of permissions naming no scope",
            refusal(401, null, "You have insufficient permissions for this operation."),
            "access",
            undefined
          ],
          ["a refused key", refusal(401, "invalid_api_key", "Incorrect API key."), "key", undefined]
        ];
        for (const [name, response, reason, permission] of cases)
          for (const kind of ["text", "decision"] as const) {
            const source = yield* provider(() => response.clone()).source;
            const error =
              kind === "text"
                ? failed(
                    yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
                  )
                : failed(
                    yield* Effect.exit(source.decide(deciding, decideArgs, yield* dispatch()))
                  );
            const label = `${name}, ${kind}`;
            assert.strictEqual(error.code, "source_unavailable", label);
            assert.deepStrictEqual(
              error.details,
              { sent: true, reason, upstreamStatus: response.status },
              label
            );
            assert.strictEqual(
              "permission" in error ? error.permission : undefined,
              permission,
              label
            );
          }
      })
  );

  it.effect("reads at most models.answer.bytes of an answer or a refusal", () =>
    Effect.gen(function* () {
      const big = "x".repeat(1024 * 1024 + 1);
      for (const [status, details] of [
        [200, { sent: true }],
        [500, { sent: true, upstreamStatus: 500 }]
      ] as const) {
        const fake = provider(() => new Response(big, { status }));
        const source = yield* fake.source;
        const error = failed(
          yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
        );
        assert.strictEqual(error.code, "too_large");
        assert.strictEqual(limitOf(error), "models.answer.bytes");
        assert.deepStrictEqual(error.details, details);
      }
    })
  );

  it.effect(
    "sends nothing past models.request.bytes, below the floor, or when the last check refuses",
    () =>
      Effect.gen(function* () {
        const fake = provider(() => json(responses([textPart("Hi")])));
        const source = yield* fake.source;
        const large = failed(
          yield* Effect.exit(
            source.generate(
              target,
              generateArgs({ input: "y".repeat(1024 * 1024) }),
              yield* dispatch()
            )
          )
        );
        assert.strictEqual(large.code, "too_large");
        assert.strictEqual(limitOf(large), "models.request.bytes");
        assert.deepStrictEqual(large.details, { sent: false });
        const late = yield* dispatch(1_500);
        const floor = failed(yield* Effect.exit(source.generate(target, generateArgs(), late)));
        assert.strictEqual(floor.code, "timeout");
        assert.deepStrictEqual(floor.details, { sent: false });
        assert.strictEqual(limitOf(floor), "models.send.floor");
        assert.isFalse(late.attempt.sent);
        const changed = new Errors.Unavailable({ reason: "connection_changed", sent: false });
        const checked = failed(
          yield* Effect.exit(
            source.generate(target, generateArgs(), yield* dispatch(60_000, Effect.fail(changed)))
          )
        );
        assert.strictEqual(checked, changed);
        assert.strictEqual(fake.sent.length, 0);
      })
  );

  it.live("closes the connection a second before the action's deadline", () =>
    Effect.gen(function* () {
      const fake = provider(() => "hang");
      const source = yield* fake.source;
      const call = yield* dispatch(2_300);
      const started = yield* Clock.currentTimeMillis;
      const error = failed(yield* Effect.exit(source.generate(target, generateArgs(), call)));
      const elapsed = (yield* Clock.currentTimeMillis) - started;
      assert.strictEqual(error.code, "timeout");
      assert.deepStrictEqual(error.details, { sent: true });
      assert.strictEqual(limitOf(error), "models.cutoff");
      assert.isAtLeast(elapsed, 1_200);
      assert.isBelow(elapsed, 2_300 - 800);
    })
  );

  it.effect("keeps the key and the input out of every refusal it says", () =>
    Effect.gen(function* () {
      const marker = "INPUT-MARKER-7f3c";
      const fake = provider(() =>
        json(
          {
            error: {
              type: "invalid_request_error",
              message: `Incorrect API key provided: ${KEY}. Input was: ${marker}`
            }
          },
          401
        )
      );
      const source = yield* fake.source;
      const error = failed(
        yield* Effect.exit(
          source.generate(target, generateArgs({ input: marker }), yield* dispatch())
        )
      );
      for (const said of [
        error.message,
        JSON.stringify(error.details),
        JSON.stringify(error),
        String(error)
      ]) {
        assert.notInclude(said, KEY);
        assert.notInclude(said, marker);
      }
    })
  );
});

describe("OpenAI decision calls", () => {
  /** A Decisions answer as OpenAI documents one: output tokens are free and count 0. */
  const decisions = (answers: ReadonlyArray<Record<string, unknown>>) =>
    json({ answers, model: "gpt-6-luna", usage: documentedUsage(40, 0) });

  it.effect("sends fixed questions to the Decisions API and answers each in its own terms", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        decisions([
          {
            type: "choice",
            name: "team",
            choice: "billing",
            confidence: 0.9,
            probabilities: [
              { value: "billing", probability: 0.9 },
              { value: "technical", probability: 0.1 }
            ]
          },
          {
            type: "score",
            name: "urgency",
            score: 1.1,
            confidence: 0.7,
            probabilities: [
              { value: 0, label: "low", probability: 0.1 },
              { value: 1, label: "medium", probability: 0.7 },
              { value: 2, label: "high", probability: 0.2 }
            ]
          },
          { type: "predicate", name: "angry", probability: 0.2 }
        ])
      );
      const source = yield* fake.source;
      const answer = yield* source.decide(deciding, decideArgs, yield* dispatch());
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
      const [request] = fake.sent;
      assert.strictEqual(request!.url, "https://api.openai.com/v1/decisions");
      assertHeaders(request!);
      // The whole body. The input goes as text, never as structured parts an image key could
      // steer, and the model is the one the role is mapped to.
      assert.deepStrictEqual(request!.body, {
        model: "gpt-6-luna",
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
        decisions([
          {
            type: "choice",
            name: "team",
            choice: "technical",
            confidence: 0.8,
            probabilities: [
              { value: "billing", probability: 0.2 },
              { value: "technical", probability: 0.8 }
            ]
          },
          { type: "refusal", name: "urgency" },
          { type: "predicate", name: "angry", probability: 0.6 }
        ])
      );
      const answer = yield* (yield* fake.source).decide(deciding, decideArgs, yield* dispatch());
      assert.strictEqual(answer.answers.urgency, null);
      assert.deepStrictEqual(answer.answers.angry, { probability: 0.6 });
    })
  );

  it.effect("refuses an answer outside its question's terms", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        decisions([
          {
            type: "choice",
            name: "team",
            choice: "sales",
            confidence: 0.8,
            probabilities: [{ value: "sales", probability: 1 }]
          },
          { type: "refusal", name: "urgency" },
          { type: "predicate", name: "angry", probability: 1.4 }
        ])
      );
      const call = yield* dispatch();
      const error = failed(
        yield* Effect.exit((yield* fake.source).decide(deciding, decideArgs, call))
      );
      assert.strictEqual(error.code, "source_unavailable");
      assert.deepStrictEqual(error.details, { sent: true, reason: "answer" });
      assert.deepStrictEqual(call.attempt.usage, { inputTokens: 40, outputTokens: 0 });
    })
  );
});

describe("OpenAI calls at their edges", () => {
  /** A dispatch whose final check takes `checkMs` and approves the key. */
  const checked = (deadlineMs: number, checkMs: number) =>
    Effect.map(Clock.currentTimeMillis, (now) => ({
      deadline: now + deadlineMs,
      attempt: { sent: false } as Source.Attempt,
      beforeSend: Effect.sleep(checkMs).pipe(Effect.as(Redacted.make(KEY)))
    }));

  it.live("sends nothing when the final check crosses the floor", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(responses([textPart("Hi")])));
      const source = yield* fake.source;
      const call = yield* checked(2_300, 500);
      const error = failed(yield* Effect.exit(source.generate(target, generateArgs(), call)));
      assert.strictEqual(error.code, "timeout");
      assert.deepStrictEqual(error.details, { sent: false });
      assert.isFalse(call.attempt.sent);
      assert.strictEqual(fake.sent.length, 0);
    })
  );

  it.effect("aborts an oversized answer whose body stays open before it returns", () =>
    Effect.gen(function* () {
      const signals: AbortSignal[] = [];
      const client = HttpClient.make((request, _url, signal) =>
        Effect.sync(() => {
          signals.push(signal);
          return HttpClientResponse.fromWeb(
            request,
            new Response(new ReadableStream({ start: () => undefined }), {
              status: 200,
              headers: { "content-type": "application/json", "content-length": "2097152" }
            })
          );
        })
      );
      const source = yield* Source.make.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provide(NodeCryptography.layer)
      );
      const error = failed(
        yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
      );
      assert.strictEqual(error.code, "too_large");
      assert.strictEqual(signals.length, 1);
      assert.isTrue(signals[0]!.aborted, "the request is aborted before the call returns");
    })
  );

  it.effect(
    "reads a message that stopped short as unfinished, with or without an outer status",
    () =>
      Effect.gen(function* () {
        const shortMessage = {
          id: "resp_1",
          object: "response",
          created_at: 1,
          model: "gpt-test",
          output: [
            {
              type: "message",
              id: "msg_1",
              role: "assistant",
              status: "incomplete",
              content: [textPart("Order toner for")]
            }
          ],
          usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 }
        };
        const fake = provider(() => json(shortMessage));
        const error = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          )
        );
        assert.strictEqual(error.code, "source_unavailable");
        assert.deepStrictEqual(error.details, { sent: true, reason: "stopped" });
      })
  );

  it.effect("reads an explicit refusal as a refusal, even in a message that stopped short", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        json(
          responses([], {
            output: [
              {
                type: "message",
                id: "msg_1",
                role: "assistant",
                status: "incomplete",
                content: [textPart("I"), { type: "refusal", refusal: "I can't help with that." }]
              }
            ]
          })
        )
      );
      const error = failed(
        yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), yield* dispatch()))
      );
      assert.strictEqual(error.code, "model_refused");
      assert.deepStrictEqual(error.details, { sent: true });
    })
  );

  it.effect("answers a bodyless 204, 205 or 304 without faulting", () =>
    Effect.gen(function* () {
      for (const [status, details] of [
        [204, { sent: true, reason: "answer" }],
        [205, { sent: true, reason: "answer" }],
        [304, { sent: true, reason: "provider", upstreamStatus: 304 }]
      ] as const) {
        const fake = provider(() => new Response(null, { status }));
        const error = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          )
        );
        assert.strictEqual(error.code, "source_unavailable", String(status));
        assert.deepStrictEqual(error.details, details, String(status));
      }
    })
  );

  it.effect("answers a status no response can carry without faulting", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const real = HttpClientResponse.fromWeb(request, json(responses([textPart("Hi")])));
          // A transport that surfaced an interim status, which fetch itself never does.
          return Object.create(real, { status: { value: 103 } }) as typeof real;
        })
      );
      const source = yield* Source.make.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provide(NodeCryptography.layer)
      );
      const error = failed(
        yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
      );
      assert.strictEqual(error.code, "source_unavailable");
      assert.deepStrictEqual(error.details, {
        sent: true,
        reason: "provider",
        upstreamStatus: 103
      });
    })
  );

  it.effect("sends a decision only to a model its provider documents as deciding", () =>
    Effect.gen(function* () {
      const fake = provider(() => json({ answers: [] }));
      const error = failed(
        yield* Effect.exit((yield* fake.source).decide(target, decideArgs, yield* dispatch()))
      );
      assert.strictEqual(error.code, "source_unavailable");
      assert.deepStrictEqual(error.details, { sent: false, reason: "model" });
      assert.strictEqual(fake.sent.length, 0);
    })
  );

  it.effect("honours Retry-After as a date, and a billing limit as quota whatever its type", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const dated = provider(() =>
        json({ error: { type: "rate_limit_error", code: "rate_limit_exceeded" } }, 429, {
          "retry-after": new Date(now + 30_000).toUTCString()
        })
      );
      const later = failed(
        yield* Effect.exit(
          (yield* dated.source).generate(target, generateArgs(), yield* dispatch())
        )
      );
      assert.strictEqual(later.code, "source_rate_limited");
      assert.isAtLeast("retryAfterSeconds" in later ? (later.retryAfterSeconds ?? 0) : 0, 29);
      const billing = provider(() =>
        json({ error: { type: "invalid_request_error", code: "billing_hard_limit_reached" } }, 429)
      );
      const spent = failed(
        yield* Effect.exit(
          (yield* billing.source).generate(target, generateArgs(), yield* dispatch())
        )
      );
      assert.deepStrictEqual(spent.details, { sent: true, limit: "quota" });
    })
  );
});

describe("OpenAI's refusal fields", () => {
  it.effect("reads quota from OpenAI's own error fields, whatever else the body holds", () =>
    Effect.gen(function* () {
      for (const [name, body, details] of [
        // An unrelated field of a shape OpenAI doesn't document leaves its quota code read.
        [
          "a details list",
          { error: { type: "insufficient_quota", code: "insufficient_quota", details: [] } },
          { sent: true, limit: "quota" }
        ],
        // Another provider's code field is no OpenAI code.
        [
          "a nested code",
          { error: { type: "requests", details: { error_code: "insufficient_quota" } } },
          { sent: true, limit: "requests" }
        ]
      ] as const) {
        const fake = provider(() => json(body, 429));
        const error = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          )
        );
        assert.strictEqual(error.code, "source_rate_limited", name);
        assert.deepStrictEqual(error.details, details, name);
      }
    })
  );
});

describe("OpenAI's transport", () => {
  it.live("never follows a redirect, through the real fetch", () =>
    Effect.gen(function* () {
      const hits: string[] = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<ReturnType<typeof createServer>>((resume) => {
          const listening = createServer((request, response) => {
            hits.push(request.url ?? "");
            if (request.url?.endsWith("/responses")) {
              response.writeHead(302, { location: "/elsewhere" });
              response.end();
            } else {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify(responses([textPart("followed")])));
            }
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.callback<void>((resume) => {
            listening.close(() => resume(Effect.void));
          })
      );
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const source = yield* Source.makeAt(`http://127.0.0.1:${port}`).pipe(
        Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
      );
      const error = failed(
        yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
      );
      assert.strictEqual(error.code, "source_unavailable");
      assert.deepStrictEqual(error.details, {
        sent: true,
        reason: "provider",
        upstreamStatus: 302
      });
      assert.deepStrictEqual(hits, ["/v1/responses"]);
    }).pipe(Effect.scoped)
  );

  it.live("says nothing was sent when the connection is refused, through the real fetch", () =>
    Effect.gen(function* () {
      // A port that was free a moment ago: nobody listens there.
      const port = yield* Effect.callback<number>((resume) => {
        const probe = createServer();
        probe.listen(0, "127.0.0.1", () => {
          const address = probe.address();
          probe.close(() =>
            resume(
              Effect.succeed(typeof address === "object" && address !== null ? address.port : 0)
            )
          );
        });
      });
      const source = yield* Source.makeAt(`http://127.0.0.1:${port}`).pipe(
        Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
      );
      const call = yield* dispatch();
      const error = failed(yield* Effect.exit(source.generate(target, generateArgs(), call)));
      assert.strictEqual(error.code, "source_unavailable");
      assert.deepStrictEqual(error.details, { sent: false, reason: "unreachable" });
      assert.isFalse(call.attempt.sent);
    })
  );

  it.effect(
    "counts a failure as sent unless every part of it is known to come before writing",
    () =>
      Effect.gen(function* () {
        const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        // Each fails the transport; only the first proves nothing was written.
        for (const [cause, sent] of [
          [new AggregateError([refused, refused]), false],
          [new AggregateError([refused, new Error("no code")]), true],
          [
            new AggregateError([
              refused,
              Object.assign(new Error("reset"), { code: "ECONNRESET" })
            ]),
            true
          ],
          [new Error("no code at all"), true]
        ] as const) {
          const client = HttpClient.make((request) =>
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, cause })
              })
            )
          );
          const source = yield* Source.make.pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provide(NodeCryptography.layer)
          );
          const call = yield* dispatch();
          const error = failed(yield* Effect.exit(source.generate(target, generateArgs(), call)));
          assert.strictEqual(error.code, "source_unavailable");
          assert.deepStrictEqual(error.details, { sent, reason: "unreachable" }, String(cause));
        }
      })
  );

  it.effect("relays OpenAI's 400 for a schema it rejects as invalid_request, sent", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        json(
          {
            error: {
              message: "Invalid schema for response_format 'output'.",
              type: "invalid_request_error",
              param: "text.format.schema",
              code: "invalid_json_schema"
            }
          },
          400
        )
      );
      const error = failed(
        yield* Effect.exit(
          (yield* fake.source).generate(target, generateArgs({ output: typed }), yield* dispatch())
        )
      );
      assert.strictEqual(error.code, "invalid_request");
      assert.deepStrictEqual(error.details, {
        sent: true,
        reason: "provider",
        upstreamStatus: 400
      });
    })
  );
});
