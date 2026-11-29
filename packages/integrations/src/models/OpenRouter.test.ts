/**
 * OpenRouter's adapter against answers in the shapes its documentation gives: the final request it
 * sends to Chat Completions and to the Decisions API, how each answer ends, every refusal in
 * Patchy's codes, and the fake provider's OpenRouter paths through the real fetch.
 */
import { assert, describe, it } from "@effect/vitest";
import type { ModelsDecideArgs, ModelsGenerateArgs, ModelUsage } from "@patchy/api";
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
import * as Source from "./Source.js";

/** What reached the network: the final outbound request, as the provider would see it. */
interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

const KEY = "sk-or-v1-marker-7c3f";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
/** Chat Completions usage as the reference gives it, with its detail objects. */
const documentedUsage = (input: number, output: number) => ({
  prompt_tokens: input,
  completion_tokens: output,
  total_tokens: input + output,
  cost: 0,
  is_byok: false,
  prompt_tokens_details: { cached_tokens: 0 },
  completion_tokens_details: { reasoning_tokens: 0 }
});
/**
 * A chat completion as the API reference gives one: one choice holding `message`, finished `stop`
 * unless `choice` says otherwise.
 */
const completion = (
  message: Record<string, unknown>,
  choice: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
) => ({
  id: "gen-1794947561-abc",
  object: "chat.completion",
  created: 1794947561,
  model: "openai/gpt-5-mini",
  provider: "OpenAI",
  system_fingerprint: null,
  choices: [
    {
      index: 0,
      logprobs: null,
      finish_reason: "stop",
      native_finish_reason: "completed",
      message: { role: "assistant", refusal: null, ...message },
      ...choice
    }
  ],
  usage: documentedUsage(12, 7),
  ...extra
});
const said = (content: string | null) => completion({ content });
/** OpenRouter's error body, `{ error: { code, message, metadata } }`. */
const error = (code: number, message: string, metadata?: Record<string, unknown>) => ({
  error: { code, message, ...(metadata === undefined ? {} : { metadata }) }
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

/** A role's model on OpenRouter is its author and slug. */
const target: Source.Target = { provider: "openrouter", model: "openai/gpt-5-mini" };
const deciding: Source.Target = { provider: "openrouter", model: "typesafe/jev-1.14" };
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
const failed = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((item) => item._tag === "Fail");
  if (reason === undefined || reason._tag !== "Fail") throw new Error("expected a typed failure");
  return reason.error;
};
/** Every header OpenRouter receives, and nothing else: the selected key as a bearer token. */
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
const messages = [
  { role: "system", content: "Summarise the request." },
  { role: "user", content: "The printer on floor 2 is out of toner." }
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
const plan = { team: "billing", summary: "Refund", tags: ["charge"] };

describe("OpenRouter text calls", () => {
  it.effect(
    "sends one Chat Completions request with the key as a bearer token alone, its cap binding and web search off",
    () =>
      Effect.gen(function* () {
        const fake = provider(() => json(said("Order toner for floor 2.")));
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
        assert.strictEqual(request!.url, "https://openrouter.ai/api/v1/chat/completions");
        assert.strictEqual(request!.method, "POST");
        // No attribution headers, no trace context, no organisation or project.
        assertHeaders(request!);
        // The whole body: the cap in `max_tokens`, routed only to an endpoint that takes every
        // parameter sent, the web plugin off, instructions and input in separate messages; no
        // other routing, data policy, models to fall back to, user, session, tools, stream or
        // reasoning settings.
        assert.deepStrictEqual(request!.body, {
          max_tokens: 200,
          provider: { require_parameters: true },
          plugins: [{ id: "web", enabled: false }],
          model: "openai/gpt-5-mini",
          messages
        });
      })
  );

  it.effect("asks for a typed output through strict structured outputs and checks it", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(said(JSON.stringify(plan))));
      const source = yield* fake.source;
      const answer = yield* source.generate(
        target,
        generateArgs({ output: typed }),
        yield* dispatch()
      );
      assert.deepStrictEqual(answer, { value: plan, usage: { inputTokens: 12, outputTokens: 7 } });
      assertHeaders(fake.sent[0]!);
      // The whole body, the schema in `response_format` as the guide shows, routed only to an
      // endpoint that takes it and the cap: no tool.
      assert.deepStrictEqual(fake.sent[0]!.body, {
        max_tokens: 200,
        provider: { require_parameters: true },
        plugins: [{ id: "web", enabled: false }],
        model: "openai/gpt-5-mini",
        messages,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "output",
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
            description: "Response with a JSON object",
            strict: true
          }
        }
      });
    })
  );

  it.effect("returns the message's content, never the reasoning returned beside it", () =>
    Effect.gen(function* () {
      const reasoned = (content: string) =>
        completion({
          content,
          reasoning: "REASONING-MARKER thinking it over",
          reasoning_details: [
            { type: "reasoning.summary", summary: "REASONING-MARKER", format: "x", index: 0 },
            { type: "reasoning.encrypted", data: "REASONING-MARKER", format: "x", index: 1 }
          ]
        });
      const plain = provider(() => json(reasoned("Order toner for floor 2.")));
      const call = yield* dispatch();
      const answer = yield* (yield* plain.source).generate(target, generateArgs(), call);
      assert.deepStrictEqual(answer, {
        text: "Order toner for floor 2.",
        usage: { inputTokens: 12, outputTokens: 7 }
      });
      const typedCall = provider(() => json(reasoned(JSON.stringify(plan))));
      const value = yield* (yield* typedCall.source).generate(
        target,
        generateArgs({ output: typed }),
        yield* dispatch()
      );
      assert.deepStrictEqual(value, { value: plan, usage: { inputTokens: 12, outputTokens: 7 } });
      for (const kept of [answer, value, call.attempt])
        assert.notInclude(JSON.stringify(kept), "REASONING-MARKER");
    })
  );

  it.effect(
    "returns the text parts of a content list in order, passing over parts of other types",
    () =>
      Effect.gen(function* () {
        const parts = (content: unknown) =>
          Effect.gen(function* () {
            const fake = provider(() => json(completion({ content })));
            return yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
            );
          });
        for (const [name, content] of [
          ["one text part", [{ type: "text", text: "Done" }]],
          [
            "two text parts",
            [
              { type: "text", text: "Do" },
              { type: "text", text: "ne" }
            ]
          ],
          [
            "an image part beside the text",
            [
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
              { type: "text", text: "Done" }
            ]
          ]
        ] as const)
          assert.deepStrictEqual(
            yield* parts(content),
            Exit.succeed({ text: "Done", usage: { inputTokens: 12, outputTokens: 7 } }),
            name
          );
        // A list Patchy can't read whole, or with no text in it, is no answer.
        for (const [name, content] of [
          ["a text part without its text", [{ type: "text" }]],
          ["a part that isn't one", [null, { type: "text", text: "Done" }]],
          ["a part without a type", [{ text: "Done" }]],
          ["no parts", []]
        ] as const) {
          const ended = failed(yield* parts(content));
          assert.deepStrictEqual(ended.details, { sent: true, reason: "answer" }, name);
        }
      })
  );

  it.effect(
    "sends nothing for a model whose variant adds a web search, and sends one whose variant doesn't",
    () =>
      Effect.gen(function* () {
        const fake = provider((sent) =>
          sent.url.endsWith("/decisions")
            ? json({
                model: "typesafe/jev-1.14",
                answers: {
                  team: {
                    type: "choice",
                    choice: "billing",
                    probabilities: { billing: 0.9, technical: 0.1 }
                  },
                  urgency: {
                    type: "score",
                    score: 1,
                    probabilities: { "0": 0.1, "1": 0.7, "2": 0.2 }
                  },
                  angry: { type: "noul", noul: 0.2 }
                },
                usage: { input_tokens: 40, output_tokens: 0 }
              })
            : json(said("Order toner."))
        );
        const source = yield* fake.source;
        // A mapping that names `:online` was made before Patchy refused one, or by hand.
        for (const model of [
          "openai/gpt-5-mini:online",
          "liquid/lfm-2.5-2.6b:free:online",
          "openai/gpt-5-mini:online:nitro"
        ]) {
          const call = yield* dispatch();
          const written = failed(
            yield* Effect.exit(source.generate({ ...target, model }, generateArgs(), call))
          );
          assert.strictEqual(written.code, "source_unavailable", model);
          assert.deepStrictEqual(written.details, { sent: false, reason: "model" }, model);
          assert.isFalse(call.attempt.sent, model);
          const decided = failed(
            yield* Effect.exit(source.decide({ ...deciding, model }, decideArgs, yield* dispatch()))
          );
          assert.deepStrictEqual(decided.details, { sent: false, reason: "model" }, model);
        }
        assert.strictEqual(fake.sent.length, 0);
        // A variant that only routes, or a catalog entry, goes as named.
        for (const model of [
          "liquid/lfm-2.5-2.6b:free",
          "openai/gpt-5-mini:nitro",
          "openai/gpt-5-mini:floor",
          "openai/gpt-5-mini:exacto"
        ])
          yield* source.generate({ ...target, model }, generateArgs(), yield* dispatch());
        assert.deepStrictEqual(
          fake.sent.map((request) => request.body.model),
          [
            "liquid/lfm-2.5-2.6b:free",
            "openai/gpt-5-mini:nitro",
            "openai/gpt-5-mini:floor",
            "openai/gpt-5-mini:exacto"
          ]
        );
      })
  );

  it.effect("finishes each way the answer says, from its own fields before any decode", () =>
    Effect.gen(function* () {
      // Each case's code, and for `source_unavailable` its reason, so `answer`, `stopped` and
      // `provider` can't trade places.
      const cases: ReadonlyArray<
        readonly [
          string,
          Record<string, unknown>,
          typeof ModelsGenerateArgs.Type,
          string,
          ("answer" | "stopped" | "provider")?
        ]
      > = [
        // A valid-looking partial output is still a cut-off.
        [
          "partial",
          completion({ content: "Order toner for" }, { finish_reason: "length" }),
          generateArgs(),
          "output_truncated"
        ],
        [
          "typed partial",
          completion({ content: JSON.stringify(plan) }, { finish_reason: "length" }),
          generateArgs({ output: typed }),
          "output_truncated"
        ],
        // A refusal that carries text is a refusal, whatever the finish reason says.
        [
          "refusal with text",
          completion({ content: "Sure, ", refusal: "I can't help with that." }),
          generateArgs(),
          "model_refused"
        ],
        [
          "refusal, as the documentation gives one",
          completion(
            { content: null, refusal: "I can't help with that." },
            { finish_reason: "content_filter" }
          ),
          generateArgs({ output: typed }),
          "model_refused"
        ],
        // A filter that stopped the output, the finish reason alone saying so.
        [
          "filtered",
          completion({ content: "Partial" }, { finish_reason: "content_filter" }),
          generateArgs(),
          "model_refused"
        ],
        // An error the body reports, on the choice beside partial content or alone at its top.
        [
          "an error on the choice beside content that finished",
          completion(
            { content: "partial output..." },
            {
              error: {
                code: 502,
                message: "Provider disconnected mid-stream",
                metadata: { error_type: "provider_unavailable" }
              }
            }
          ),
          generateArgs(),
          "source_unavailable",
          "provider"
        ],
        [
          "an error alone in a 200",
          {
            id: "gen-2",
            ...error(502, "Provider returned error", { error_type: "provider_unavailable" }),
            usage: documentedUsage(12, 7)
          },
          generateArgs(),
          "source_unavailable",
          "provider"
        ],
        [
          "a refusal reported as an error in a 200",
          {
            id: "gen-3",
            ...error(403, "The model refused to respond.", { error_type: "refusal" }),
            usage: documentedUsage(12, 7)
          },
          generateArgs(),
          "model_refused"
        ],
        [
          "an error finish with nothing to say why",
          completion({ content: "partial" }, { finish_reason: "error" }),
          generateArgs(),
          "source_unavailable",
          "provider"
        ],
        // A stop Patchy didn't ask for, and one OpenRouter doesn't normalize.
        [
          "a tool call",
          completion({ content: null }, { finish_reason: "tool_calls" }),
          generateArgs(),
          "source_unavailable",
          "stopped"
        ],
        [
          "an unknown finish reason",
          completion({ content: "Hi" }, { finish_reason: "end_turn" }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        // A finished answer whose message isn't the assistant's, or whose markers are broken, is
        // no answer, however readable its content.
        [
          "a message from the user",
          completion({ content: "Hi", role: "user" }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a message with no role",
          completion({ content: "Hi", role: undefined }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a refusal that isn't text",
          completion({ content: "Hi", refusal: 5 }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a refusal that is an object",
          completion({ content: "Hi", refusal: { reason: "x" } }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "tool calls on a finished answer",
          completion({
            content: "Hi",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }
            ]
          }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "tool calls that aren't a list",
          completion({ content: "Hi", tool_calls: "f" }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a scalar error at the top",
          completion({ content: "Hi" }, {}, { error: "boom" }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a number for an error at the top",
          completion({ content: "Hi" }, {}, { error: 500 }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a scalar error on the choice",
          completion({ content: "Hi" }, { error: true }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        // A readable refusal or cut-off stays one beside a broken marker.
        [
          "a refusal beside a scalar error",
          completion({ content: null, refusal: "I can't help with that." }, {}, { error: "boom" }),
          generateArgs(),
          "model_refused"
        ],
        [
          "a cut-off beside tool calls",
          completion(
            { content: "Order", tool_calls: [{ id: "c", type: "function" }] },
            { finish_reason: "length" }
          ),
          generateArgs(),
          "output_truncated"
        ],
        // A body that doesn't say how it ended, or holds no one choice, is no answer.
        [
          "no finish reason",
          completion({ content: "Hi" }, { finish_reason: null }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "no choices",
          completion({ content: "Hi" }, {}, { choices: [] }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "two choices",
          completion(
            { content: "Hi" },
            {},
            {
              choices: [
                { index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hi" } },
                { index: 1, finish_reason: "stop", message: { role: "assistant", content: "Yo" } }
              ]
            }
          ),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        [
          "a choice that isn't one",
          completion({ content: "Hi" }, {}, { choices: [null] }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        // A finished answer with no content to read is none, the documentation's model that
        // generated nothing included.
        [
          "no message",
          completion({}, { message: null }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        ["no content", said(null), generateArgs(), "source_unavailable", "answer"],
        ["empty content", said(""), generateArgs(), "source_unavailable", "answer"],
        [
          "empty typed content",
          said(""),
          generateArgs({ output: typed }),
          "source_unavailable",
          "answer"
        ],
        [
          "content that isn't text",
          completion({ content: ["Hi"] }),
          generateArgs(),
          "source_unavailable",
          "answer"
        ],
        // A readable refusal or cut-off wins over content Patchy can't read.
        [
          "a refusal beside unreadable content",
          completion({ content: 7, refusal: "I can't help with that." }),
          generateArgs(),
          "model_refused"
        ],
        [
          "a cut-off beside unreadable content",
          completion({ content: { text: "Order" } }, { finish_reason: "length" }),
          generateArgs(),
          "output_truncated"
        ],
        // A typed answer that isn't the output's value.
        ["malformed typed", said("{ not json"), generateArgs({ output: typed }), "shape_mismatch"],
        ["an empty typed object", said("{}"), generateArgs({ output: typed }), "shape_mismatch"],
        ["a typed null", said("null"), generateArgs({ output: typed }), "shape_mismatch"],
        [
          "typed text an endpoint answered as prose",
          said("The team is billing."),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "wrong shape",
          said(JSON.stringify({ team: "sales", summary: "x", tags: [] })),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        // An undeclared field, at the root or nested, is not the output's shape.
        [
          "an undeclared field",
          said(JSON.stringify({ ...plan, extra: 1 })),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "an undeclared nested field",
          said(JSON.stringify({ plan: { team: "billing", why: "x" } })),
          generateArgs({ output: nestedTyped }),
          "shape_mismatch"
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

  it.effect("reads a rate limit every provider reported in a 200 as one", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        json(error(429, "Rate limit exceeded", { error_type: "rate_limit_exceeded" }))
      );
      const ended = failed(
        yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), yield* dispatch()))
      );
      assert.strictEqual(ended.code, "source_rate_limited");
      assert.deepStrictEqual(ended.details, { sent: true, limit: "requests" });
    })
  );

  it.effect(
    "answers from OpenRouter's own fields where Effect's reading of the same body fails",
    () =>
      Effect.gen(function* () {
        // The overview gives `system_fingerprint` as present only where the provider supports
        // it, and its example answer has no `created` and a choice with no `index`. Effect's
        // OpenRouter client wants the first, its OpenAI-compatible one the other two, and a date
        // it can build from `created`.
        const answer = said("Order toner for floor 2.");
        const without = (key: string) =>
          Object.fromEntries(Object.entries(answer).filter(([name]) => name !== key));
        const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
          ["no system_fingerprint", without("system_fingerprint")],
          ["no creation time", without("created")],
          [
            "a choice with no index",
            {
              ...answer,
              choices: [
                {
                  finish_reason: "stop",
                  native_finish_reason: "stop",
                  message: { role: "assistant", content: "Order toner for floor 2." }
                }
              ]
            }
          ],
          // A whole number of seconds no date reaches: Effect throws building one from it.
          ["a creation time past any date", { ...answer, created: 9_000_000_000_000_000 }]
        ];
        for (const [name, body] of cases) {
          const fake = provider(() => json(body));
          const read = yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          );
          assert.deepStrictEqual(
            read,
            Exit.succeed({
              text: "Order toner for floor 2.",
              usage: { inputTokens: 12, outputTokens: 7 }
            }),
            name
          );
        }
      })
  );

  it.effect(
    "reads usage as unknown when the answer has none, and succeeds exactly at the cap",
    () =>
      Effect.gen(function* () {
        const missing = provider(() =>
          json(completion({ content: "Hi" }, {}, { usage: undefined }))
        );
        assert.deepStrictEqual(
          yield* (yield* missing.source).generate(target, generateArgs(), yield* dispatch()),
          { text: "Hi", usage: { inputTokens: null, outputTokens: null } }
        );
        const capped = provider(() =>
          json(completion({ content: "Exactly" }, {}, { usage: documentedUsage(3, 16) }))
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

  it.effect("keeps each token count it can read, whatever the other is", () =>
    Effect.gen(function* () {
      for (const [name, usage, counted] of [
        [
          "an input count as text",
          { ...documentedUsage(12, 7), prompt_tokens: "12" },
          { inputTokens: null, outputTokens: 7 }
        ],
        [
          "an output count below zero",
          { ...documentedUsage(12, 7), completion_tokens: -1 },
          { inputTokens: 12, outputTokens: null }
        ],
        [
          "a count past a safe integer",
          { ...documentedUsage(12, 7), prompt_tokens: Number.MAX_SAFE_INTEGER + 2 },
          { inputTokens: null, outputTokens: 7 }
        ]
      ] as const) {
        const answered = provider(() => json(completion({ content: "Hi" }, {}, { usage })));
        const call = yield* dispatch();
        assert.deepStrictEqual(
          yield* (yield* answered.source).generate(target, generateArgs(), call),
          { text: "Hi", usage: counted },
          name
        );
        assert.deepStrictEqual(call.attempt.usage, counted, name);
        // A cut-off stays one, with the count it could read.
        const cut = provider(() =>
          json(completion({ content: "Hi" }, { finish_reason: "length" }, { usage }))
        );
        const stopped = yield* dispatch();
        const ended = failed(
          yield* Effect.exit((yield* cut.source).generate(target, generateArgs(), stopped))
        );
        assert.strictEqual(ended.code, "output_truncated", name);
        assert.deepStrictEqual(stopped.attempt.usage, counted, name);
      }
    })
  );
});

describe("OpenRouter decision calls", () => {
  /** A Decisions answer as the reference shows one, the answers keyed by question. */
  const decisions = (answers: unknown, extra: Record<string, unknown> = {}) =>
    json({
      id: "gen-dec-1",
      model: "typesafe/jev-1.14-20261014",
      provider: "TypeSafe",
      answers,
      usage: { input_tokens: 40, output_tokens: 0, cost: 0 },
      ...extra
    });
  const team = {
    type: "choice",
    choice: "billing",
    probabilities: { billing: 0.9, technical: 0.1 },
    confidence: 0.9
  };
  const urgency = {
    type: "score",
    score: 1.1,
    legend: { "0": "low", "1": "medium", "2": "high" },
    probabilities: { "0": 0.1, "1": 0.7, "2": 0.2 },
    confidence: 0.7
  };
  const angry = { type: "noul", noul: 0.2, confidence: 0.8 };
  const answered = { team, urgency, angry };

  it.effect(
    "sends fixed questions keyed by name to the Decisions API, the input as text and the key as a bearer token alone",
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
        assert.strictEqual(request!.url, "https://openrouter.ai/api/alpha/decisions");
        assert.strictEqual(request!.method, "POST");
        assertHeaders(request!);
        // The whole body: the slug, the input as text in `state`, the questions by name; no
        // provider routing, assets, session, user or trace.
        assert.deepStrictEqual(request!.body, {
          model: "typesafe/jev-1.14",
          state: JSON.stringify({ subject: "Refund please", body: "I was charged twice." }),
          questions: {
            team: {
              type: "choice",
              instructions: "Which team handles it?",
              criteria: { billing: "Charges and refunds", technical: "Bugs and outages" }
            },
            urgency: {
              type: "score",
              instructions: "How urgent is it?",
              criteria: ["low", "medium", "high"]
            },
            angry: { type: "noul", instructions: "The sender is angry." }
          }
        });
      })
  );

  it.effect("answers null for a refused question while the others answer", () =>
    Effect.gen(function* () {
      const fake = provider(() => decisions({ team, urgency: { type: "refusal" }, angry }));
      const answer = yield* (yield* fake.source).decide(deciding, decideArgs, yield* dispatch());
      assert.strictEqual(answer.answers.urgency, null);
      assert.deepStrictEqual(answer.answers.angry, { probability: 0.2 });
    })
  );

  it.effect(
    "rescales probabilities two-decimal rounding left off 1, and refuses any further off",
    () =>
      Effect.gen(function* () {
        const rounded = provider(() =>
          decisions({
            ...answered,
            team: { ...team, probabilities: { billing: 0.5, technical: 0.49 } }
          })
        );
        const answer = yield* (yield* rounded.source).decide(
          deciding,
          decideArgs,
          yield* dispatch()
        );
        // Each probability scaled by the sum, 0.99, so the two make 1.
        assert.deepStrictEqual(answer.answers.team, {
          choice: "billing",
          probabilities: { billing: 0.5 / 0.99, technical: 0.49 / 0.99 }
        });
        const off = provider(() =>
          decisions({
            ...answered,
            team: { ...team, probabilities: { billing: 0.5, technical: 0.4 } }
          })
        );
        const refused = failed(
          yield* Effect.exit((yield* off.source).decide(deciding, decideArgs, yield* dispatch()))
        );
        assert.deepStrictEqual(refused.details, { sent: true, reason: "answer" });
      })
  );

  it.effect("reads a decision's answers as they came, and a malformed one is never an answer", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, Response]> = [
        ["no answers", decisions(undefined)],
        // Answers beside an error marker Patchy can't read are no answer.
        ["answers beside a scalar error", decisions(answered, { error: "boom" })],
        ["answers beside a number for an error", decisions(answered, { error: 502 })],
        ["answers as a list", decisions([team, urgency, angry])],
        ["a question left unanswered", decisions({ team, urgency })],
        ["an answer that isn't one", decisions({ team, urgency, angry: null })],
        // One answer per question, by name: one to a question not asked is no answer.
        ["an answer to a question not asked", decisions({ ...answered, spam: angry })],
        // Inside an answer, each option or level asked once and nothing else, every
        // probability within [0, 1], read before anything keeps what it reads.
        ...(
          [
            [
              "a choice's option not asked",
              { team: { ...team, probabilities: { billing: 0.8, technical: 0.1, sales: 0.1 } } }
            ],
            ["a choice's option left out", { team: { ...team, probabilities: { billing: 1 } } }],
            ["a choice with no probabilities", { team: { type: "choice", choice: "billing" } }],
            ["a choice of an option not asked", { team: { ...team, choice: "sales" } }],
            [
              "a choice's probability past 1",
              { team: { ...team, probabilities: { billing: 1.4, technical: 0.1 } } }
            ],
            [
              "a choice's probability below 0",
              { team: { ...team, probabilities: { billing: 1, technical: -0.1 } } }
            ],
            [
              "a choice's probability that isn't a number",
              { team: { ...team, probabilities: { billing: "0.9", technical: 0.1 } } }
            ],
            ["a choice's confidence past 1", { team: { ...team, confidence: 1.5 } }],
            [
              "a scale's level not asked",
              { urgency: { ...urgency, probabilities: { ...urgency.probabilities, "3": 0 } } }
            ],
            [
              "a scale's level left out",
              { urgency: { ...urgency, probabilities: { "0": 0.3, "1": 0.7 } } }
            ],
            [
              "a scale's levels by label, not index",
              { urgency: { ...urgency, probabilities: { low: 0.1, medium: 0.7, high: 0.2 } } }
            ],
            [
              "a scale's probability past 1",
              { urgency: { ...urgency, probabilities: { "0": 0.1, "1": 1.7, "2": 0.2 } } }
            ],
            ["a scale's score past its top level", { urgency: { ...urgency, score: 2.5 } }],
            ["a scale's score below its lowest", { urgency: { ...urgency, score: -0.5 } }],
            ["a scale with no probabilities", { urgency: { type: "score", score: 1 } }],
            ["a yes-or-no probability past 1", { angry: { ...angry, noul: 1.2 } }],
            ["a yes-or-no probability that isn't a number", { angry: { ...angry, noul: null } }],
            ["an answer of another kind than its question", { angry: team }],
            [
              "a box, never asked",
              { angry: { type: "box", box: { top: 0, bottom: 1, left: 0, right: 1 } } }
            ]
          ] as const
        ).map(([name, broken]) => [name, decisions({ ...answered, ...broken })] as const)
      ];
      for (const [name, response] of cases) {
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
          { inputTokens: 40, outputTokens: 0 },
          `${name} keeps what was counted`
        );
        assert.deepStrictEqual(call.attempt.usage, { inputTokens: 40, outputTokens: 0 }, name);
      }
    })
  );

  it.effect("keeps each count it can read, and an answer without usage still answers", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, unknown, ModelUsage]> = [
        ["no usage", undefined, { inputTokens: null, outputTokens: null }],
        [
          "an input count as text",
          { input_tokens: "40", output_tokens: 0 },
          { inputTokens: null, outputTokens: 0 }
        ]
      ];
      for (const [name, usage, counted] of cases) {
        const fake = provider(() => decisions(answered, { usage }));
        const answer = yield* (yield* fake.source).decide(deciding, decideArgs, yield* dispatch());
        assert.deepStrictEqual(answer.usage, counted, name);
      }
    })
  );

  it.effect("reads an error a decision's 200 reports by its typed code", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Record<string, unknown>, string, Record<string, unknown>]
      > = [
        [
          "the provider failing",
          error(502, "Provider returned error", { error_type: "provider_unavailable" }),
          "source_unavailable",
          { sent: true, reason: "provider" }
        ],
        [
          "a content policy",
          error(403, "Flagged.", { error_type: "content_policy_violation" }),
          "model_refused",
          { sent: true }
        ]
      ];
      for (const [name, body, code, details] of cases) {
        const fake = provider(() =>
          json({ ...body, usage: { input_tokens: 40, output_tokens: 0 } })
        );
        const call = yield* dispatch();
        const refused = failed(
          yield* Effect.exit((yield* fake.source).decide(deciding, decideArgs, call))
        );
        assert.strictEqual(refused.code, code, name);
        assert.deepStrictEqual(refused.details, details, name);
        assert.deepStrictEqual(call.attempt.usage, { inputTokens: 40, outputTokens: 0 }, name);
      }
    })
  );

  it.effect("maps a decision's refusals as a text call's, a model that can't decide included", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, Response, string, Record<string, unknown>]> = [
        // An endpoint that can't serve the questions answers 400 before anything goes upstream.
        [
          "a model that can't decide",
          json(error(400, "No endpoint serves these questions."), 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 }
        ],
        [
          "out of credits",
          json(error(402, "Insufficient credits.", { limit_source: "openrouter_credits" }), 402),
          "source_rate_limited",
          { sent: true, limit: "quota" }
        ],
        [
          "a content policy",
          json(error(403, "Flagged.", { error_type: "content_policy_violation" }), 403),
          "model_refused",
          { sent: true }
        ],
        [
          "rate limited",
          json(error(429, "Rate limit exceeded"), 429, { "retry-after": "7" }),
          "source_rate_limited",
          { sent: true, limit: "requests" }
        ],
        [
          "a guardrail",
          json(error(403, "Request blocked: prompt injection patterns detected"), 403),
          "source_unavailable",
          { sent: true, reason: "policy", upstreamStatus: 403 }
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

describe("OpenRouter refusals", () => {
  it.effect("maps each HTTP refusal to Patchy's codes, one request each", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Response, string, Record<string, unknown>, number | undefined]
      > = [
        [
          "invalid",
          json(error(400, "Invalid request parameters", { error_type: "invalid_request" }), 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        [
          "the key",
          json(error(401, "Invalid API key"), 401),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ],
        // A 402 is the account's credits or the key's own limit, which waiting doesn't clear.
        [
          "out of credits",
          json(error(402, "Insufficient credits.", { limit_source: "openrouter_credits" }), 402),
          "source_rate_limited",
          { sent: true, limit: "quota" },
          undefined
        ],
        [
          "the key's credit limit",
          json(error(402, "Key limit exceeded.", { limit_source: "openrouter_key_limit" }), 402),
          "source_rate_limited",
          { sent: true, limit: "quota" },
          undefined
        ],
        [
          "a 402 saying nothing more",
          json(error(402, "Insufficient credits."), 402),
          "source_rate_limited",
          { sent: true, limit: "quota" },
          undefined
        ],
        // The in-flight spending budget clears as recent requests settle: a wait, as a rate is.
        [
          "the in-flight budget",
          json(
            error(402, "Retry after in-flight requests settle.", {
              reason: "in_flight_budget_exhausted",
              limit_source: "openrouter_in_flight_budget"
            }),
            402,
            { "retry-after": "3" }
          ),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          3
        ],
        // A 403 is a budget an admin set when its source says so.
        ...(
          [
            "openrouter_guardrail_budget",
            "openrouter_workspace_budget",
            "openrouter_key_limit"
          ] as const
        ).map(
          (source) =>
            [
              `a spent budget, ${source}`,
              json(error(403, "Budget limit exceeded.", { limit_source: source }), 403),
              "source_rate_limited",
              { sent: true, limit: "quota" },
              undefined
            ] as const
        ),
        // The model, or a filter beside it, declining: a 403 of its own typed code.
        [
          "a content policy",
          json(error(403, "Flagged.", { error_type: "content_policy_violation" }), 403),
          "model_refused",
          { sent: true },
          undefined
        ],
        [
          "a refusal reported as an error",
          json(error(403, "The model refused.", { error_type: "refusal" }), 403),
          "model_refused",
          { sent: true },
          undefined
        ],
        // A moderation flag, as the errors page gives its metadata, with no typed code.
        [
          "a moderation flag",
          json(
            error(403, "Your input was flagged.", {
              reasons: ["harassment"],
              flagged_input: "the flagged words",
              provider_name: "OpenAI",
              model_slug: "openai/gpt-5-mini"
            }),
            403
          ),
          "model_refused",
          { sent: true },
          undefined
        ],
        // Generation stopped at the cap, reported as an error.
        [
          "the cap reached, reported as an error",
          json(
            error(400, "Generation stopped at the output token limit.", {
              error_type: "max_tokens_exceeded"
            }),
            400
          ),
          "output_truncated",
          { sent: true, maxOutputTokens: 200 },
          undefined
        ],
        [
          "another typed 400",
          json(
            error(400, "The context window is full.", { error_type: "context_length_exceeded" }),
            400
          ),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        // No endpoint takes every parameter sent, the cap or the structured output.
        [
          "no endpoint meeting the routing requirements",
          json(error(503, "No endpoints found that can handle the requested parameters."), 503),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 503 },
          undefined
        ],
        [
          "no endpoint meeting the routing requirements, as a 404",
          json(error(404, "No endpoints found that can handle the requested parameters."), 404),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 404 },
          undefined
        ],
        // Any other 403 is the rules set on OpenRouter for the key, never the key itself.
        [
          "a guardrail's check",
          json(
            error(403, "Request blocked: prompt injection patterns detected", {
              patterns: ["ignore all previous instructions"]
            }),
            403
          ),
          "source_unavailable",
          { sent: true, reason: "policy", upstreamStatus: 403 },
          undefined
        ],
        [
          "a data region",
          json(error(403, "This request arrived on the global data region."), 403),
          "source_unavailable",
          { sent: true, reason: "policy", upstreamStatus: 403 },
          undefined
        ],
        [
          "permission denied",
          json(error(403, "Forbidden", { error_type: "permission_denied" }), 403),
          "source_unavailable",
          { sent: true, reason: "policy", upstreamStatus: 403 },
          undefined
        ],
        [
          "no such model",
          json(error(404, "Model not found", { error_type: "not_found" }), 404),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 404 },
          undefined
        ],
        // OpenRouter timing out is its failure, not the request's.
        [
          "OpenRouter timing out",
          json(error(408, "Operation timed out. Please try again later."), 408),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 408 },
          undefined
        ],
        [
          "too large a request",
          json(error(413, "Request payload too large"), 413),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 413 },
          undefined
        ],
        [
          "rate limited",
          json(error(429, "Rate limit exceeded", { error_type: "rate_limit_exceeded" }), 429, {
            "retry-after": "7"
          }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          7
        ],
        // A wait past any count Patchy keeps advises nothing rather than an endless one.
        [
          "rate limited, an absurd wait",
          json(error(429, "Rate limit exceeded"), 429, { "retry-after": "9".repeat(20) }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          undefined
        ],
        [
          "server error",
          json(error(500, "Internal Server Error", { error_type: "server" }), 500),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 500 },
          undefined
        ],
        [
          "the model down",
          json(error(502, "Provider returned error"), 502),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 502 },
          undefined
        ],
        [
          "no provider available",
          json(error(503, "Service temporarily unavailable"), 503, { "retry-after": "2" }),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 503 },
          2
        ],
        [
          "an edge timeout",
          json(error(524, "Request timed out. Please try again later."), 524),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 524 },
          undefined
        ],
        [
          "the provider overloaded",
          json(error(529, "Provider returned error"), 529),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 529 },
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

  it.effect("reads a spend source or a typed code only on the status OpenRouter gives it", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, Response, string, Record<string, unknown>]> = [
        [
          "a credit source on a 429",
          json(error(429, "Rate limit exceeded", { limit_source: "openrouter_credits" }), 429),
          "source_rate_limited",
          { sent: true, limit: "requests" }
        ],
        [
          "a budget source on a 400",
          json(error(400, "Invalid.", { limit_source: "openrouter_guardrail_budget" }), 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 }
        ],
        [
          "the in-flight source on a 403",
          json(error(403, "Forbidden.", { limit_source: "openrouter_in_flight_budget" }), 403),
          "source_unavailable",
          { sent: true, reason: "policy", upstreamStatus: 403 }
        ],
        [
          "a content policy on a 400",
          json(error(400, "Invalid.", { error_type: "content_policy_violation" }), 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 }
        ],
        [
          "a refusal on a 500",
          json(error(500, "Internal Server Error", { error_type: "refusal" }), 500),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 500 }
        ]
      ];
      for (const [name, response, code, details] of cases) {
        const fake = provider(() => response.clone());
        const refused = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          )
        );
        assert.strictEqual(refused.code, code, name);
        assert.deepStrictEqual(refused.details, details, name);
      }
    })
  );

  it.effect("tells an admin a 403 is the rules set on OpenRouter for the key, not the key", () =>
    Effect.gen(function* () {
      const said = (status: number) =>
        Effect.gen(function* () {
          const fake = provider(() => json(error(status, "Denied."), status));
          return failed(
            yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
            )
          ).message;
        });
      const forbidden = yield* said(403);
      assert.include(forbidden, "guardrail");
      assert.include(forbidden, "permissions");
      assert.include(forbidden, "workspace");
      assert.notInclude(forbidden, "replace");
      // A 401 is still the key's.
      assert.include(yield* said(401), "Ask an admin to replace it.");
    })
  );

  it.effect("reads at most models.answer.bytes of an answer or a refusal", () =>
    Effect.gen(function* () {
      const big = "x".repeat(1024 * 1024 + 1);
      for (const [status, details] of [
        [200, { sent: true }],
        [502, { sent: true, upstreamStatus: 502 }]
      ] as const) {
        const fake = provider(() => new Response(big, { status }));
        const refused = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
          )
        );
        assert.strictEqual(refused.code, "too_large");
        assert.deepStrictEqual(refused.details, details);
      }
    })
  );

  it.effect("keeps the key and the input out of every refusal it says", () =>
    Effect.gen(function* () {
      const marker = "INPUT-MARKER-4e2b";
      for (const status of [401, 403]) {
        const fake = provider(() =>
          json(
            error(status, `Invalid key ${KEY}. Input was: ${marker}`, {
              flagged_input: marker,
              raw: `${KEY} ${marker}`
            }),
            status
          )
        );
        const refused = failed(
          yield* Effect.exit(
            (yield* fake.source).generate(
              target,
              generateArgs({ input: marker }),
              yield* dispatch()
            )
          )
        );
        for (const words of [
          refused.message,
          JSON.stringify(refused.details),
          JSON.stringify(refused),
          String(refused)
        ]) {
          assert.notInclude(words, KEY);
          assert.notInclude(words, marker);
        }
      }
    })
  );
});

describe("OpenRouter at the fake", () => {
  it.live(
    "answers at the fake's OpenRouter path through the real fetch, its key a bearer token",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start();
        const source = yield* Source.makeAt(fake.url).pipe(
          Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
        );
        const ask = (text: string, args: Partial<typeof ModelsGenerateArgs.Type> = {}) =>
          Effect.flatMap(dispatch(), (call) =>
            Effect.exit(source.generate(target, generateArgs({ input: text, ...args }), call))
          );
        const answered = yield* ask("The printer on floor two is out of toner");
        assert.isTrue(Exit.isSuccess(answered), String(answered));
        if (Exit.isSuccess(answered))
          assert.deepInclude(answered.value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
        const value = yield* ask("Refund the double charge", { output: typed });
        assert.isTrue(Exit.isSuccess(value), String(value));
        // The fake's refusal says so on its message alone, and its filter in its finish alone.
        assert.deepInclude(failed(yield* ask("Help [fake:refuse]")), { code: "model_refused" });
        assert.deepInclude(failed(yield* ask("Help [fake:filter]")), { code: "model_refused" });
        assert.deepInclude(failed(yield* ask("Help [fake:blocked]")), { code: "model_refused" });
        const rate = failed(yield* ask("Help [fake:rate]"));
        assert.deepInclude(rate, { code: "source_rate_limited", retryAfterSeconds: 7 });
        assert.deepStrictEqual(failed(yield* ask("Help [fake:guardrail]")).details, {
          sent: true,
          reason: "policy",
          upstreamStatus: 403
        });
        assert.deepStrictEqual(
          fake.entries.map((entry) => [entry.path, entry.status]),
          [
            ["/api/v1/chat/completions", 200],
            ["/api/v1/chat/completions", 200],
            ["/api/v1/chat/completions", 200],
            ["/api/v1/chat/completions", 200],
            ["/api/v1/chat/completions", 403],
            ["/api/v1/chat/completions", 429],
            ["/api/v1/chat/completions", 403]
          ]
        );
        for (const entry of fake.entries) {
          assert.include(entry.headers, "authorization");
          for (const header of ["http-referer", "x-title", "x-openrouter-title", "traceparent"])
            assert.notInclude(entry.headers, header);
          assert.includeMembers(
            ["max_tokens", "messages", "model", "plugins", "provider", "response_format"],
            [...entry.bodyKeys]
          );
        }
      }).pipe(Effect.scoped)
  );

  it.live(
    "decides at the fake's OpenRouter path through the real fetch, its key a bearer token",
    () =>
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
        assert.deepInclude(failed(yield* decide("Help [fake:quota]")).details, { limit: "quota" });
        assert.deepStrictEqual(
          fake.entries.map((entry) => [entry.path, entry.status]),
          [
            ["/api/alpha/decisions", 200],
            ["/api/alpha/decisions", 200],
            ["/api/alpha/decisions", 402]
          ]
        );
        for (const entry of fake.entries) {
          assert.include(entry.headers, "authorization");
          assert.deepStrictEqual(entry.bodyKeys, ["model", "questions", "state"]);
        }
      }).pipe(Effect.scoped)
  );
});
