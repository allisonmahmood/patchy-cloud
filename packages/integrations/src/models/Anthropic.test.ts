/**
 * Anthropic's adapter against answers in the shapes its documentation gives: the final request it
 * sends, how each answer ends, every refusal in Patchy's codes, and the fake provider's Messages
 * endpoint through the real fetch.
 */
import { assert, describe, it } from "@effect/vitest";
import type { ModelsGenerateArgs } from "@patchy/api";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { NodeCryptography } from "@patchy/core";
import * as Errors from "./Errors.js";
import * as Fake from "./Fake.js";
import * as Source from "./Source.js";

/** What reached the network: the final outbound request, as the provider would see it. */
interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

const KEY = "sk-ant-api-test-key-marker";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
/** Usage as the Messages API documents it. */
const documentedUsage = (input: number, output: number) => ({
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  inference_geo: "global",
  input_tokens: input,
  output_tokens: output,
  output_tokens_details: { thinking_tokens: 0 },
  server_tool_use: null,
  service_tier: "standard"
});
/**
 * A Messages answer as the documentation gives one: a thinking block with no text, as Claude 5
 * models return by default, then `blocks`.
 */
const message = (
  blocks: ReadonlyArray<Record<string, unknown>>,
  extra: Record<string, unknown> = {}
) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-haiku-5-5",
  content: [{ type: "thinking", thinking: "", signature: "SIGNATURE-MARKER" }, ...blocks],
  container: null,
  diagnostics: null,
  stop_reason: "end_turn",
  stop_sequence: null,
  stop_details: null,
  usage: documentedUsage(12, 7),
  ...extra
});
const textBlock = (text: string) => ({ type: "text", text, citations: null });
/** Anthropic's error body. */
const error = (type: string, message: string, details?: Record<string, unknown>) => ({
  type: "error",
  error: { type, message, ...(details === undefined ? {} : { details }) },
  request_id: "req_1"
});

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

/**
 * A model documented for native structured outputs, and one that isn't; the first's provider is
 * its literal, so the cases that run on it and on OpenAI index a map of the two.
 */
const target = {
  provider: "anthropic",
  model: "claude-haiku-5-5"
} as const satisfies Source.Target;
const plain: Source.Target = { provider: "anthropic", model: "claude-haiku-4-5" };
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
const limitOf = (error: object) => ("limitId" in error ? error.limitId : undefined);
const failed = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((item) => item._tag === "Fail");
  if (reason === undefined || reason._tag !== "Fail") throw new Error("expected a typed failure");
  return reason.error;
};
/**
 * Every header Anthropic receives, and nothing else: the selected key as a bearer token and no
 * `x-api-key`, the API version, no beta header, no trace context, no workspace or profile.
 */
const assertHeaders = (sent: Sent) => {
  const { "content-length": length, ...named } = sent.headers;
  assert.deepStrictEqual(named, {
    accept: "application/json",
    "anthropic-version": "2026-10-21",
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
/** The JSON Schema a typed output is sent as, natively or in the ask for JSON. */
const typedSchema = {
  type: "object",
  properties: {
    team: { type: "string", enum: ["billing", "technical"] },
    summary: { type: "string" },
    tags: { type: "array", items: { type: "string" } }
  },
  required: ["team", "summary", "tags"],
  additionalProperties: false
};
const system = (text: string) => ({ type: "text", text, cache_control: null });
const userTurn = {
  role: "user",
  content: [{ type: "text", text: "The printer on floor 2 is out of toner.", cache_control: null }]
};

describe("Anthropic text calls", () => {
  it.effect(
    "sends one Messages request with the key alone and nothing to keep, continue or call",
    () =>
      Effect.gen(function* () {
        const fake = provider(() => json(message([textBlock("Order toner for floor 2.")])));
        const source = yield* fake.source;
        const call = yield* dispatch();
        const answer = yield* source.generate(target, generateArgs(), call);
        // The answer is its text blocks; the thinking block and its signature are never read.
        assert.deepStrictEqual(answer, {
          text: "Order toner for floor 2.",
          usage: { inputTokens: 12, outputTokens: 7 }
        });
        assert.isTrue(call.attempt.sent);
        assert.strictEqual(fake.sent.length, 1);
        const [request] = fake.sent;
        // The documented path, not the client's own `?beta=true`.
        assert.strictEqual(request!.url, "https://api.anthropic.com/v1/messages");
        assert.strictEqual(request!.method, "POST");
        assertHeaders(request!);
        // The whole body: no storage directive, tool, tool choice, fallback, thread, metadata or
        // anything to continue; instructions in `system` and the input alone in the user turn.
        assert.deepStrictEqual(request!.body, {
          model: "claude-haiku-5-5",
          max_tokens: 200,
          system: [system("Summarise the request.")],
          messages: [userTurn]
        });
      })
  );

  it.effect(
    "asks for a typed output through native structured outputs where they're documented",
    () =>
      Effect.gen(function* () {
        const fake = provider(() =>
          json(
            message([
              textBlock(JSON.stringify({ team: "billing", summary: "Refund", tags: ["charge"] }))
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
        // The whole body, the compiled schema included: no tool definition, no beta header.
        assert.deepStrictEqual(fake.sent[0]!.body, {
          model: "claude-haiku-5-5",
          max_tokens: 200,
          system: [system("Summarise the request.")],
          messages: [userTurn],
          output_config: { format: { type: "json_schema", schema: typedSchema } }
        });
      })
  );

  it.effect("asks a model without native structured outputs for JSON, never through a tool", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        json(
          message([textBlock(JSON.stringify({ team: "technical", summary: "Toner", tags: [] }))])
        )
      );
      const source = yield* fake.source;
      const answer = yield* source.generate(
        plain,
        generateArgs({ output: typed }),
        yield* dispatch()
      );
      assert.deepStrictEqual(answer, {
        value: { team: "technical", summary: "Toner", tags: [] },
        usage: { inputTokens: 12, outputTokens: 7 }
      });
      assertHeaders(fake.sent[0]!);
      assert.deepStrictEqual(fake.sent[0]!.body, {
        model: "claude-haiku-4-5",
        max_tokens: 200,
        system: [
          system("Summarise the request."),
          system(
            `Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ${JSON.stringify(typedSchema)}`
          )
        ],
        messages: [userTurn]
      });
    })
  );

  it.effect("reads an enum's value as declared when the answer differs only in case", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        json(message([textBlock(JSON.stringify({ team: "Billing", summary: "R", tags: [] }))]))
      );
      const answer = yield* (yield* fake.source).generate(
        target,
        generateArgs({ output: typed }),
        yield* dispatch()
      );
      assert.deepStrictEqual(answer, {
        value: { team: "billing", summary: "R", tags: [] },
        usage: { inputTokens: 12, outputTokens: 7 }
      });
    })
  );

  it.effect("finishes each way the answer says, from its own stop_reason before any decode", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Record<string, unknown>, typeof ModelsGenerateArgs.Type, string]
      > = [
        // A valid-looking partial output is still a cut-off.
        [
          "partial",
          message([textBlock("Order toner for")], { stop_reason: "max_tokens" }),
          generateArgs(),
          "output_truncated"
        ],
        // A partial typed answer that happens to parse is still a cut-off.
        [
          "typed partial",
          message([textBlock(JSON.stringify({ team: "billing", summary: "R", tags: [] }))], {
            stop_reason: "max_tokens"
          }),
          generateArgs({ output: typed }),
          "output_truncated"
        ],
        [
          "the context window",
          message([textBlock("Order toner")], { stop_reason: "model_context_window_exceeded" }),
          generateArgs(),
          "output_truncated"
        ],
        // A refusal that carries text is a refusal.
        [
          "refusal with text",
          message([textBlock("Sure, here is")], {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "cyber", explanation: "Declined." }
          }),
          generateArgs(),
          "model_refused"
        ],
        [
          "refusal before any output",
          {
            ...message([]),
            content: [],
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: null, explanation: null }
          },
          generateArgs({ output: typed }),
          "model_refused"
        ],
        [
          "malformed typed",
          message([textBlock("{ not json")]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "empty typed",
          message([textBlock("")]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "wrong shape",
          message([textBlock(JSON.stringify({ team: "sales", summary: "x", tags: [] }))]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "a paused turn",
          message([textBlock("Hi")], { stop_reason: "pause_turn" }),
          generateArgs(),
          "source_unavailable"
        ],
        [
          "a stop sequence",
          message([textBlock("Hi")], { stop_reason: "stop_sequence", stop_sequence: "END" }),
          generateArgs(),
          "source_unavailable"
        ],
        [
          "a tool call",
          message([{ type: "tool_use", id: "toolu_1", name: "output", input: {} }], {
            stop_reason: "tool_use"
          }),
          generateArgs({ output: typed }),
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
    "reads usage as unknown when the answer has none, counts cached input, and succeeds at the cap",
    () =>
      Effect.gen(function* () {
        const missing = provider(() => json(message([textBlock("Hi")], { usage: undefined })));
        assert.deepStrictEqual(
          yield* (yield* missing.source).generate(target, generateArgs(), yield* dispatch()),
          { text: "Hi", usage: { inputTokens: null, outputTokens: null } }
        );
        const cached = provider(() =>
          json(
            message([textBlock("Hi")], {
              usage: {
                ...documentedUsage(5, 2),
                cache_creation_input_tokens: 10,
                cache_read_input_tokens: 20
              }
            })
          )
        );
        assert.deepStrictEqual(
          (yield* (yield* cached.source).generate(target, generateArgs(), yield* dispatch())).usage,
          { inputTokens: 35, outputTokens: 2 }
        );
        const capped = provider(() =>
          json(message([textBlock("Exactly")], { usage: documentedUsage(3, 16) }))
        );
        assert.deepStrictEqual(
          yield* (yield* capped.source).generate(
            target,
            generateArgs({ maxOutputTokens: 16 }),
            yield* dispatch()
          ),
          { text: "Exactly", usage: { inputTokens: 3, outputTokens: 16 } }
        );
      })
  );

  it.effect("keeps each count it can read when another in the usage can't be read", () =>
    Effect.gen(function* () {
      const refusal = (usage: Record<string, unknown>) => ({
        ...message([]),
        content: [],
        stop_reason: "refusal",
        stop_details: { type: "refusal", category: null, explanation: null },
        usage
      });
      for (const [name, usage, counted] of [
        [
          "an output count as text",
          { input_tokens: 12, output_tokens: "7" },
          { inputTokens: 12, outputTokens: null }
        ],
        [
          "a cache count as text",
          { input_tokens: 12, cache_read_input_tokens: "3", output_tokens: 7 },
          { inputTokens: null, outputTokens: 7 }
        ],
        [
          "an input sum past a safe integer",
          { input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 1, output_tokens: 7 },
          { inputTokens: null, outputTokens: 7 }
        ],
        [
          "the cache counts left out",
          { input_tokens: 12, output_tokens: 7 },
          { inputTokens: 12, outputTokens: 7 }
        ]
      ] as const) {
        const fake = provider(() => json(refusal(usage)));
        const call = yield* dispatch();
        const error = failed(
          yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), call))
        );
        assert.strictEqual(error.code, "model_refused", name);
        assert.deepStrictEqual(call.attempt.usage, counted, name);
      }
    })
  );

  it.effect("refuses a decision with nothing sent: Anthropic has no decision endpoint", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(message([textBlock("{}")])));
      const call = yield* dispatch();
      const error = failed(
        yield* Effect.exit(
          (yield* fake.source).decide(
            target,
            {
              input: "Refund please",
              questions: { spam: { type: "yesNo", instructions: "Spam." } }
            },
            call
          )
        )
      );
      assert.strictEqual(error.code, "source_unavailable");
      assert.deepStrictEqual(error.details, { sent: false, reason: "model" });
      assert.isFalse(call.attempt.sent);
      assert.strictEqual(fake.sent.length, 0);
    })
  );

  it.effect("refuses a typed answer with a field its output doesn't declare, at any depth", () =>
    Effect.gen(function* () {
      const output = {
        kind: "object",
        fields: {
          team: { kind: "enum", values: ["billing", "technical"] },
          plan: { kind: "object", fields: { reply: { kind: "text" } } }
        }
      } as const;
      const answering = (value: unknown) =>
        Effect.gen(function* () {
          const fake = provider(() => json(message([textBlock(JSON.stringify(value))])));
          return yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs({ output }), yield* dispatch())
          );
        });
      const declared = { team: "billing", plan: { reply: "Refunded." } };
      const exact = yield* answering(declared);
      assert.isTrue(Exit.isSuccess(exact));
      for (const [name, value] of [
        ["at the top", { ...declared, extra: true }],
        ["nested", { ...declared, plan: { reply: "Refunded.", extra: 1 } }]
      ] as const) {
        const error = failed(yield* answering(value));
        assert.strictEqual(error.code, "shape_mismatch", name);
      }
    })
  );

  it.effect(
    "sends an output past the documented union limit as a request for JSON, in one request",
    () =>
      Effect.gen(function* () {
        /** An object of `count` required fields, each a nullable text: one union each. */
        const nullable = (count: number) => ({
          kind: "object" as const,
          fields: Object.fromEntries(
            Array.from({ length: count }, (_, index) => [
              `field${index}`,
              { kind: "nullable" as const, value: { kind: "text" as const } }
            ])
          )
        });
        const answer = (count: number) =>
          JSON.stringify(
            Object.fromEntries(Array.from({ length: count }, (_, index) => [`field${index}`, null]))
          );
        for (const [count, native] of [
          [16, true],
          [17, false]
        ] as const) {
          const fake = provider(() => json(message([textBlock(answer(count))])));
          const value = yield* (yield* fake.source).generate(
            target,
            generateArgs({ output: nullable(count) }),
            yield* dispatch()
          );
          assert.strictEqual(Object.keys((value as { value: object }).value).length, count);
          assert.strictEqual(fake.sent.length, 1, `${count}: one request`);
          const { body } = fake.sent[0]!;
          assert.strictEqual("output_config" in body, native, `${count}: native`);
          const system = body.system as ReadonlyArray<{ readonly text: string }>;
          assert.strictEqual(system.length, native ? 1 : 2, `${count}: the ask for JSON`);
          if (!native) assert.include(system[1]!.text, "It must match this JSON Schema:");
          assert.notProperty(body, "tools");
        }
      })
  );

  it.effect(
    "refuses an output with an object of no fields, on either provider, sending nothing",
    () =>
      Effect.gen(function* () {
        const empty = { kind: "object", fields: {} } as const;
        const text = { kind: "text" } as const;
        for (const model of [target, { provider: "openai", model: "gpt-test" } as const]) {
          for (const [name, output, path] of [
            ["at the root", empty, ""],
            ["nested", { kind: "object", fields: { meta: empty, name: text } }, "meta"],
            [
              "in an array",
              { kind: "object", fields: { items: { kind: "array", element: empty } } },
              "items[]"
            ],
            [
              "nullable",
              { kind: "object", fields: { maybe: { kind: "nullable", value: empty } } },
              "maybe"
            ]
          ] as const) {
            const fake = provider(() => json(message([textBlock("{}")])));
            const call = yield* dispatch();
            const error = failed(
              yield* Effect.exit(
                (yield* fake.source).generate(model, generateArgs({ output }), call)
              )
            );
            const label = `${model.provider}, ${name}`;
            assert.strictEqual(error.code, "invalid_request", label);
            assert.deepStrictEqual(error.details, { sent: false, reason: "output", path }, label);
            assert.include(error.message, "at least one field", label);
            assert.strictEqual(fake.sent.length, 0, `${label}: nothing sent`);
            assert.isFalse(call.attempt.sent, label);
          }
        }
        // An object with fields is unaffected, and still goes natively.
        const fake = provider(() => json(message([textBlock(JSON.stringify({ name: "Refund" }))])));
        const value = yield* (yield* fake.source).generate(
          target,
          generateArgs({ output: { kind: "object", fields: { name: { kind: "text" } } } }),
          yield* dispatch()
        );
        assert.deepStrictEqual((value as { value: unknown }).value, { name: "Refund" });
        assert.property(fake.sent[0]!.body, "output_config");
      })
  );

  it.effect("keeps a declared __proto__ field required, on either provider", () =>
    Effect.gen(function* () {
      // As the SDK sends it: an own key, not the object's prototype.
      const output = JSON.parse(
        '{"kind":"object","fields":{"id":{"kind":"text"},"__proto__":{"kind":"text"}}}'
      ) as NonNullable<(typeof ModelsGenerateArgs.Type)["output"]>;
      const sentSchema = (sent: Sent, provider: string) =>
        (provider === "anthropic"
          ? (sent.body.output_config as { format: { schema: unknown } }).format.schema
          : (sent.body.text as { format: { schema: unknown } }).format.schema) as {
          readonly required: ReadonlyArray<string>;
          readonly properties: object;
        };
      const answers = {
        anthropic: (value: unknown) => json(message([textBlock(JSON.stringify(value))])),
        openai: (value: unknown) =>
          json({
            id: "resp_1",
            object: "response",
            created_at: 1,
            model: "gpt-test",
            status: "completed",
            output: [
              {
                type: "message",
                id: "msg_1",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: JSON.stringify(value), annotations: [] }]
              }
            ],
            usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 }
          })
      } as const;
      for (const model of [target, { provider: "openai", model: "gpt-test" } as const]) {
        const fake = provider(() => answers[model.provider as keyof typeof answers]({ id: "x" }));
        const error = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(model, generateArgs({ output }), yield* dispatch())
          )
        );
        assert.strictEqual(error.code, "shape_mismatch", model.provider);
        const schema = sentSchema(fake.sent[0]!, model.provider);
        assert.deepStrictEqual([...schema.required].sort(), ["__proto__", "id"], model.provider);
        assert.isTrue(Object.hasOwn(schema.properties, "__proto__"), model.provider);
      }
    })
  );

  it.effect("says to shorten the input when the context window cut the answer off", () =>
    Effect.gen(function* () {
      const ended = (stop: string) =>
        Effect.gen(function* () {
          const fake = provider(() =>
            json(message([textBlock("Order toner")], { stop_reason: stop }))
          );
          return failed(
            yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
            )
          );
        });
      const window = yield* ended("model_context_window_exceeded");
      assert.strictEqual(window.code, "output_truncated");
      assert.deepStrictEqual(window.details, { sent: true, maxOutputTokens: 200 });
      assert.include(window.message, "context window");
      assert.include(window.message, "Shorten the input");
      assert.notInclude(window.message, "Raise it");
      const capped = yield* ended("max_tokens");
      assert.strictEqual(
        capped.message,
        "The model reached maxOutputTokens (200) before it finished. Raise it, or ask for less."
      );
    })
  );

  it.effect("keeps a readable ending and its counts when a content block can't be read", () =>
    Effect.gen(function* () {
      const unreadable = { type: "text", text: 5 };
      const cases: ReadonlyArray<
        readonly [string, Record<string, unknown>, Record<string, unknown>]
      > = [
        [
          "a refusal",
          message([unreadable], {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: null, explanation: null }
          }),
          { code: "model_refused", details: { sent: true } }
        ],
        [
          "a cut-off",
          message([unreadable], { stop_reason: "max_tokens" }),
          { code: "output_truncated" }
        ],
        [
          "an answer whose text can't be read",
          message([unreadable]),
          { code: "source_unavailable", details: { sent: true, reason: "answer" } }
        ]
      ];
      for (const [name, body, expected] of cases) {
        const fake = provider(() => json(body));
        const call = yield* dispatch();
        const error = failed(
          yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), call))
        );
        assert.deepInclude({ code: error.code, details: error.details }, expected as object, name);
        assert.deepStrictEqual(
          call.attempt.usage,
          { inputTokens: 12, outputTokens: 7 },
          `${name} keeps usage`
        );
      }
      // An answer with no ending it can read, or ended with no content list, is no answer.
      for (const [name, body, usage] of [
        ["an empty object", {}, { inputTokens: null, outputTokens: null }],
        ["an ending alone", { stop_reason: "end_turn" }, { inputTokens: null, outputTokens: null }],
        [
          "a null ending with its counts",
          { stop_reason: null, usage: documentedUsage(12, 7) },
          { inputTokens: 12, outputTokens: 7 }
        ],
        [
          "an empty ending",
          { ...message([textBlock("Hi")]), stop_reason: "" },
          { inputTokens: 12, outputTokens: 7 }
        ],
        [
          "a finished turn with null content",
          { ...message([]), content: null },
          { inputTokens: 12, outputTokens: 7 }
        ],
        // Every element of the list is an object with a string type, read or not.
        ["a null block", { ...message([]), content: [null] }, { inputTokens: 12, outputTokens: 7 }],
        ["an empty block", { ...message([]), content: [{}] }, { inputTokens: 12, outputTokens: 7 }],
        [
          "a block of a numeric type",
          { ...message([]), content: [{ type: 7 }] },
          { inputTokens: 12, outputTokens: 7 }
        ],
        [
          "a malformed block beside a readable text",
          message([{ type: 7 }, textBlock("Fine.")]),
          { inputTokens: 12, outputTokens: 7 }
        ],
        [
          "a block of an empty type beside a readable text",
          message([{ type: "" }, textBlock("Fine.")]),
          { inputTokens: 12, outputTokens: 7 }
        ]
      ] as const) {
        const fake = provider(() => json(body));
        const call = yield* dispatch();
        const error = failed(
          yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), call))
        );
        assert.strictEqual(error.code, "source_unavailable", name);
        assert.deepStrictEqual(error.details, { sent: true, reason: "answer" }, name);
        assert.deepStrictEqual(call.attempt.usage, usage, `${name} keeps what it counted`);
      }
      // A well-formed block of a type Patchy doesn't read is passed over, and the answer is its
      // text; an empty list is the documented empty answer.
      const other = provider(() =>
        json(
          message([
            {
              type: "server_tool_use",
              id: "srvtoolu_1",
              name: "web_search",
              input: { query: "toner" },
              caller: { type: "direct" }
            },
            textBlock("Fine.")
          ])
        )
      );
      assert.deepStrictEqual(
        yield* (yield* other.source).generate(target, generateArgs(), yield* dispatch()),
        { text: "Fine.", usage: { inputTokens: 12, outputTokens: 7 } }
      );
      const empty = provider(() => json({ ...message([]), content: [] }));
      assert.deepStrictEqual(
        yield* (yield* empty.source).generate(target, generateArgs(), yield* dispatch()),
        { text: "", usage: { inputTokens: 12, outputTokens: 7 } }
      );
    })
  );
});

describe("Anthropic refusals", () => {
  it.effect("maps each documented error to Patchy's codes, one request each", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Response, string, Record<string, unknown>, number | undefined]
      > = [
        [
          "a rate limit",
          json(error("rate_limit_error", "Rate limited."), 429, { "retry-after": "7" }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          7
        ],
        [
          "a ramp limit",
          json(
            error("rate_limit_error", "Ramp limited.", { error_code: "ramp_limit_exceeded" }),
            429,
            { "retry-after": "3" }
          ),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          3
        ],
        [
          "the tier's spend cap",
          json(
            error("rate_limit_error", "You have reached your API usage limits.", {
              error_code: "enforced_spend_limit_reached"
            }),
            429
          ),
          "source_rate_limited",
          { sent: true, limit: "quota" },
          undefined
        ],
        [
          "a contract's spend limit",
          json(
            error("rate_limit_error", "Spend limit.", {
              error_code: "contract_spend_limit_reached"
            }),
            429
          ),
          "source_rate_limited",
          { sent: true, limit: "quota" },
          undefined
        ],
        [
          "billing",
          json(error("billing_error", "Billing error."), 402),
          "source_rate_limited",
          { sent: true, limit: "quota" },
          undefined
        ],
        [
          "the key",
          json(error("authentication_error", "Invalid key."), 401),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ],
        [
          "a permission",
          json(error("permission_error", "Not permitted."), 403),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 403 },
          undefined
        ],
        // As the key check reads it: an organization on hold is access, not an invalid request.
        [
          "an organization on hold",
          json(
            error("invalid_request_error", "Organization on hold.", {
              error_code: "organization_on_hold"
            }),
            400
          ),
          "source_unavailable",
          { sent: true, reason: "access", upstreamStatus: 400 },
          undefined
        ],
        [
          "an invalid request",
          json(error("invalid_request_error", "Invalid."), 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        [
          "an unknown model",
          json(error("not_found_error", "model: claude-nope"), 404),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 404 },
          undefined
        ],
        [
          "too large a request",
          json(error("request_too_large", "Too large."), 413),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 413 },
          undefined
        ],
        [
          "a server failure",
          json(error("api_error", "Internal server error"), 500),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 500 },
          undefined
        ],
        [
          "a timeout",
          json(error("timeout_error", "Timed out."), 504),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 504 },
          undefined
        ],
        [
          "an overload",
          json(error("overloaded_error", "Overloaded"), 529),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 529 },
          undefined
        ],
        // A spend code is read on a 429 alone, and billing on a 402 alone.
        [
          "an overload carrying a spend code",
          json(
            error("overloaded_error", "Overloaded", { error_code: "enforced_spend_limit_reached" }),
            529
          ),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 529 },
          undefined
        ],
        [
          "a key refusal typed as billing",
          json(error("billing_error", "Billing error."), 401),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ]
      ];
      for (const [name, response, code, details, retryAfter] of cases) {
        const fake = provider(() => response.clone());
        const error = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          )
        );
        assert.strictEqual(error.code, code, name);
        assert.deepStrictEqual(error.details, details, name);
        assert.strictEqual(
          "retryAfterSeconds" in error ? error.retryAfterSeconds : undefined,
          retryAfter,
          name
        );
        assert.strictEqual(fake.sent.length, 1, `${name}: one request, never retried`);
      }
    })
  );

  it.effect("reads at most models.answer.bytes of an answer or a refusal", () =>
    Effect.gen(function* () {
      const big = "x".repeat(1024 * 1024 + 1);
      for (const [status, details] of [
        [200, { sent: true }],
        [529, { sent: true, upstreamStatus: 529 }]
      ] as const) {
        const fake = provider(() => new Response(big, { status }));
        const error = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          )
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
        const fake = provider(() => json(message([textBlock("Hi")])));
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
        assert.strictEqual(limitOf(large), "models.request.bytes");
        assert.deepStrictEqual(large.details, { sent: false });
        const late = yield* dispatch(1_500);
        const floor = failed(yield* Effect.exit(source.generate(target, generateArgs(), late)));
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
      const call = yield* dispatch(2_300);
      const started = yield* Clock.currentTimeMillis;
      const error = failed(
        yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), call))
      );
      const elapsed = (yield* Clock.currentTimeMillis) - started;
      assert.strictEqual(error.code, "timeout");
      assert.deepStrictEqual(error.details, { sent: true });
      assert.strictEqual(limitOf(error), "models.cutoff");
      assert.isAtLeast(elapsed, 1_200);
      assert.isBelow(elapsed, 2_300 - 800);
    })
  );

  it.effect("keeps the key, the input and the answer's signature out of everything it says", () =>
    Effect.gen(function* () {
      const marker = "INPUT-MARKER-5b1e";
      const echoed = provider(() =>
        json(error("authentication_error", `Invalid key ${KEY} for input ${marker}`), 401)
      );
      const refused = failed(
        yield* Effect.exit(
          (yield* echoed.source).generate(
            target,
            generateArgs({ input: marker }),
            yield* dispatch()
          )
        )
      );
      const answered = provider(() => json(message([textBlock("Fine.")])));
      const call = yield* dispatch();
      const answer = yield* (yield* answered.source).generate(
        target,
        generateArgs({ input: marker }),
        call
      );
      for (const said of [
        refused.message,
        JSON.stringify(refused.details),
        JSON.stringify(refused),
        String(refused),
        JSON.stringify(answer),
        JSON.stringify(call.attempt)
      ]) {
        assert.notInclude(said, KEY);
        assert.notInclude(said, marker);
        assert.notInclude(said, "SIGNATURE-MARKER");
      }
    })
  );
});

describe("Anthropic's fake, through the real fetch", () => {
  it.live("answers text and a typed value at the documented path, with nothing else sent", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* Source.makeAt(fake.url).pipe(
        Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
      );
      const text = yield* source.generate(
        target,
        generateArgs({ input: "The printer on floor two is out of toner" }),
        yield* dispatch()
      );
      assert.deepInclude(text, { text: 'Read 9 words, starting "the printer on floor two".' });
      for (const model of [target, plain]) {
        const value = yield* source.generate(
          model,
          generateArgs({ input: "Refund the double charge", output: typed }),
          yield* dispatch()
        );
        assert.deepInclude(value, {
          value: {
            team: "billing",
            summary: "refund the double charge",
            tags: ["refund the double charge", "refund the double charge"]
          }
        });
      }
      const refused = failed(
        yield* Effect.exit(
          source.generate(target, generateArgs({ input: "[fake:quota]" }), yield* dispatch())
        )
      );
      assert.deepStrictEqual(refused.details, { sent: true, limit: "quota" });
      for (const entry of fake.entries) {
        assert.strictEqual(entry.path, "/v1/messages");
        assert.deepStrictEqual(
          entry.headers.filter((name) => name.startsWith("anthropic-")),
          ["anthropic-version"]
        );
        assert.notInclude(entry.headers, "x-api-key");
        assert.notInclude(entry.headers, "traceparent");
        for (const key of [
          "tools",
          "tool_choice",
          "metadata",
          "fallbacks",
          "thread",
          "diagnostics"
        ])
          assert.notInclude(entry.bodyKeys, key);
      }
    }).pipe(Effect.scoped)
  );
});
