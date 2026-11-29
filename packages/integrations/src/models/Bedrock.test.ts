/**
 * Amazon Bedrock's adapter against answers in the shapes its documentation gives: the final signed
 * request it sends, how each answer ends, every refusal in Patchy's codes, the check on connect,
 * and the fake provider's Converse and ListFoundationModels paths through the real fetch. The
 * credentials are AWS's documented examples.
 */
import { assert, describe, it } from "@effect/vitest";
import type { ModelsGenerateArgs } from "@patchy/api";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { NodeCryptography } from "@patchy/core";
import * as Bedrock from "./Bedrock.js";
import * as Errors from "./Errors.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Source from "./Source.js";

/** What reached the network: the final outbound request, as the provider would see it. */
interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly raw: string;
  readonly body: Record<string, unknown>;
}

const ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const REGION = "eu-west-1";
const credentials: Models.BedrockCredentials = {
  region: REGION,
  accessKeyId: ACCESS_KEY_ID,
  secretAccessKey: SECRET
};
const sealed = Models.bedrockCredentials(credentials);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
/**
 * A Converse answer as the documentation gives one: a reasoning block with its signature, then
 * `blocks`, the stop reason and usage.
 */
const answer = (blocks: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}) => ({
  output: {
    message: {
      role: "assistant",
      content: [
        { reasoningContent: { reasoningText: { text: "", signature: "SIGNATURE-MARKER" } } },
        ...blocks
      ]
    }
  },
  stopReason: "end_turn",
  usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 },
  metrics: { latencyMs: 640 },
  ...extra
});
const text = (value: string) => ({ text: value });
/** Bedrock's refusal: its type in `x-amzn-errortype`, its words in `message`. */
const refusing = (status: number, type: string, message = "Refused.") =>
  json({ message }, status, {
    "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazon.bedrock/`
  });

/** A provider that answers each request with `reply`, or never answers. */
const provider = (reply: (sent: Sent) => Response | "hang") => {
  const sent: Sent[] = [];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const raw =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const call: Sent = {
        url: url.href,
        method: request.method,
        headers: Object.fromEntries(Object.entries(request.headers)),
        raw,
        body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>)
      };
      sent.push(call);
      const answered = reply(call);
      if (answered === "hang") return yield* Effect.never;
      return HttpClientResponse.fromWeb(request, answered);
    })
  );
  return {
    sent,
    client,
    source: Source.make.pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(NodeCryptography.layer)
    )
  };
};

/** A base model, as Converse's own example names one. */
const target: Source.Target = {
  provider: "bedrock",
  model: "anthropic.claude-3-sonnet-20240229-v1:0"
};
const dispatch = (
  deadlineMs = 60_000,
  beforeSend: Effect.Effect<Redacted.Redacted<string>, Errors.CallError> = Effect.succeed(sealed)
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
/** The provider's own stop a refusal keeps for the attempt record, if it is one. */
const stopOf = (error: unknown) => (error instanceof Errors.Refused ? error.stopReason : undefined);
const failed = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((item) => item._tag === "Fail");
  if (reason === undefined || reason._tag !== "Fail") throw new Error("expected a typed failure");
  return reason.error;
};

const encoder = new TextEncoder();
const webCrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))
);
const sha256 = (data: string) =>
  Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, encoder.encode(data)));
const hmac = (key: Uint8Array, data: string) =>
  Effect.flatMap(Mac.Mac, (mac) =>
    Effect.flatMap(Mac.key(Mac.hmacSha256, key), (made) => mac.sign(made, encoder.encode(data)))
  ).pipe(Effect.orDie);
/** IAM's UriEncode: every byte but the unreserved ones, as `%` and two upper-case hex digits. */
const uriEncode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
/**
 * The Signature Version 4 signature of `sent`, worked out here from IAM's documented steps with
 * the test's secret: the canonical request over the path as sent, URI-encoded, the signed headers
 * and the body's hash; the string to sign for the scope; the derived key.
 */
const signatureOf = (sent: Sent, region: string) =>
  Effect.gen(function* () {
    const url = new URL(sent.url);
    const signedHeaders = /SignedHeaders=([^,]+),/.exec(sent.headers.authorization ?? "")![1]!;
    const date = sent.headers["x-amz-date"]!;
    const value = (name: string) =>
      name === "host" ? url.host : sent.headers[name]!.trim().replace(/\s+/g, " ");
    const canonical = [
      sent.method,
      url.pathname.split("/").map(uriEncode).join("/"),
      "",
      signedHeaders
        .split(";")
        .map((name) => `${name}:${value(name)}\n`)
        .join(""),
      signedHeaders,
      yield* sha256(sent.raw)
    ].join("\n");
    const scope = `${date.slice(0, 8)}/${region}/bedrock/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", date, scope, yield* sha256(canonical)].join("\n");
    let key = yield* hmac(encoder.encode(`AWS4${SECRET}`), date.slice(0, 8));
    for (const part of [region, "bedrock", "aws4_request"]) key = yield* hmac(key, part);
    return Hex.encode(yield* hmac(key, toSign));
  }).pipe(Effect.provide(webCrypto));

/**
 * Every header Bedrock receives, and nothing else: the signature of the selected key for its
 * region, its date, the content type and what is accepted. No trace context, no session token,
 * no guardrail or other Bedrock header, no API key.
 */
const assertSigned = (sent: Sent, region: string) =>
  Effect.gen(function* () {
    const { "content-length": length, ...named } = sent.headers;
    // Under the test clock, the epoch.
    const signature = yield* signatureOf(sent, region);
    assert.deepStrictEqual(named, {
      accept: "application/json",
      authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/19700101/${region}/bedrock/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=${signature}`,
      "content-type": "application/json",
      "x-amz-date": "19700101T000000Z"
    });
    assert.strictEqual(Number(length), encoder.encode(sent.raw).byteLength);
  });

const typed = {
  kind: "object",
  fields: {
    team: { kind: "enum", values: ["billing", "technical"] },
    summary: { kind: "text" },
    tags: { kind: "array", element: { kind: "text" } }
  }
} as const;
/** The JSON Schema a typed output is asked to match. */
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
const userTurn = {
  role: "user",
  content: [{ text: "The printer on floor 2 is out of toner." }]
};

describe("Bedrock text calls", () => {
  it.effect(
    "sends one Converse request, signed for the key's region, with nothing to keep, guard, continue or call",
    () =>
      Effect.gen(function* () {
        const fake = provider(() => json(answer([text("Order toner for floor 2.")])));
        const source = yield* fake.source;
        const call = yield* dispatch();
        const generated = yield* source.generate(target, generateArgs(), call);
        // The answer is its text blocks; the reasoning block and its signature are never read.
        assert.deepStrictEqual(generated, {
          text: "Order toner for floor 2.",
          usage: { inputTokens: 12, outputTokens: 7 }
        });
        assert.isTrue(call.attempt.sent);
        assert.strictEqual(fake.sent.length, 1);
        const [request] = fake.sent;
        // The region's own Runtime endpoint; the model id's colon encoded in the path.
        assert.strictEqual(
          request!.url,
          "https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.claude-3-sonnet-20240229-v1%3A0/converse"
        );
        assert.strictEqual(request!.method, "POST");
        yield* assertSigned(request!, REGION);
        // The whole body: no guardrail, metadata, service tier, performance setting, project,
        // prompt variables, tools, output config or extra model fields; instructions in `system`
        // and the input alone in the user turn.
        assert.deepStrictEqual(request!.body, {
          system: [{ text: "Summarise the request." }],
          messages: [userTurn],
          inferenceConfig: { maxTokens: 200 }
        });
      })
  );

  it.effect("signs an inference profile's ARN into the path as AWS encodes it", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(answer([text("Fine.")])));
      const profile: Source.Target = {
        provider: "bedrock",
        model:
          "arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-3-sonnet-20240229-v1:0"
      };
      yield* (yield* fake.source).generate(profile, generateArgs(), yield* dispatch());
      assert.strictEqual(
        new URL(fake.sent[0]!.url).pathname,
        "/model/arn%3Aaws%3Abedrock%3Aeu-west-1%3A123456789012%3Ainference-profile%2Feu.anthropic.claude-3-sonnet-20240229-v1%3A0/converse"
      );
      yield* assertSigned(fake.sent[0]!, REGION);
    })
  );

  it.effect("goes to the region the stored credentials name, and signs for it", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(answer([text("Fine.")])));
      const gov = Models.bedrockCredentials({ ...credentials, region: "us-gov-west-1" });
      yield* (yield* fake.source).generate(
        target,
        generateArgs(),
        yield* dispatch(60_000, Effect.succeed(gov))
      );
      assert.strictEqual(
        new URL(fake.sent[0]!.url).host,
        "bedrock-runtime.us-gov-west-1.amazonaws.com"
      );
      yield* assertSigned(fake.sent[0]!, "us-gov-west-1");
    })
  );

  it.effect("leaves system out of a call without instructions", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(answer([text("Fine.")])));
      yield* (yield* fake.source).generate(
        target,
        { input: "The printer on floor 2 is out of toner.", maxOutputTokens: 200 },
        yield* dispatch()
      );
      assert.deepStrictEqual(fake.sent[0]!.body, {
        messages: [userTurn],
        inferenceConfig: { maxTokens: 200 }
      });
    })
  );

  it.effect("asks for a typed output as JSON in the instructions, never through a tool", () =>
    Effect.gen(function* () {
      const fake = provider(() =>
        json(answer([text(JSON.stringify({ team: "technical", summary: "Toner", tags: [] }))]))
      );
      const generated = yield* (yield* fake.source).generate(
        target,
        generateArgs({ output: typed }),
        yield* dispatch()
      );
      assert.deepStrictEqual(generated, {
        value: { team: "technical", summary: "Toner", tags: [] },
        usage: { inputTokens: 12, outputTokens: 7 }
      });
      yield* assertSigned(fake.sent[0]!, REGION);
      // No `toolConfig` and no `outputConfig`: the ask is a second system block.
      assert.deepStrictEqual(fake.sent[0]!.body, {
        system: [
          { text: "Summarise the request." },
          {
            text: `Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ${JSON.stringify(typedSchema)}`
          }
        ],
        messages: [userTurn],
        inferenceConfig: { maxTokens: 200 }
      });
    })
  );

  it.effect("finishes each way the answer says, from its own stopReason before any decode", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Record<string, unknown>, typeof ModelsGenerateArgs.Type, string]
      > = [
        // A valid-looking partial output is still a cut-off.
        [
          "partial",
          answer([text("Order toner for")], { stopReason: "max_tokens" }),
          generateArgs(),
          "output_truncated"
        ],
        [
          "typed partial",
          answer([text(JSON.stringify({ team: "billing", summary: "R", tags: [] }))], {
            stopReason: "max_tokens"
          }),
          generateArgs({ output: typed }),
          "output_truncated"
        ],
        [
          "the context window",
          answer([text("Order toner")], { stopReason: "model_context_window_exceeded" }),
          generateArgs(),
          "output_truncated"
        ],
        // A guardrail's stop carries the message it was set up to answer with: still a refusal.
        [
          "a guardrail",
          answer([text("Sorry, I can't answer that.")], { stopReason: "guardrail_intervened" }),
          generateArgs(),
          "model_refused"
        ],
        [
          "a guardrail on a typed call",
          answer([text("Sorry, I can't answer that.")], { stopReason: "guardrail_intervened" }),
          generateArgs({ output: typed }),
          "model_refused"
        ],
        [
          "the content filter",
          answer([text("Sure, here is")], { stopReason: "content_filtered" }),
          generateArgs(),
          "model_refused"
        ],
        [
          "malformed typed",
          answer([text("{ not json")]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        ["empty typed", answer([text("")]), generateArgs({ output: typed }), "shape_mismatch"],
        [
          "wrong shape",
          answer([text(JSON.stringify({ team: "sales", summary: "x", tags: [] }))]),
          generateArgs({ output: typed }),
          "shape_mismatch"
        ],
        [
          "a tool call",
          answer([{ toolUse: { toolUseId: "t1", name: "output", input: {} } }], {
            stopReason: "tool_use"
          }),
          generateArgs({ output: typed }),
          "source_unavailable"
        ],
        [
          "a stop sequence",
          answer([text("Hi")], { stopReason: "stop_sequence" }),
          generateArgs(),
          "source_unavailable"
        ],
        [
          "malformed model output",
          answer([text("Hi")], { stopReason: "malformed_model_output" }),
          generateArgs(),
          "source_unavailable"
        ],
        [
          "malformed tool use",
          answer([text("Hi")], { stopReason: "malformed_tool_use" }),
          generateArgs(),
          "source_unavailable"
        ]
      ];
      for (const [name, body, args, code] of cases) {
        const fake = provider(() => json(body));
        const call = yield* dispatch();
        const error = failed(yield* Effect.exit((yield* fake.source).generate(target, args, call)));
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
    "keeps a guardrail's or the filter's own stop on the refusal, and only the generic words on the page",
    () =>
      Effect.gen(function* () {
        for (const stop of ["guardrail_intervened", "content_filtered"] as const) {
          const fake = provider(() =>
            json(answer([text("Blocked: GUARDRAIL-MESSAGE-MARKER")], { stopReason: stop }))
          );
          const error = failed(
            yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
            )
          );
          assert.strictEqual(stopOf(error), stop);
          assert.deepStrictEqual(error.details, { sent: true }, stop);
          assert.strictEqual(error.message, "The model declined to answer this request.");
          assert.notInclude(JSON.stringify(error), "GUARDRAIL-MESSAGE-MARKER");
        }
      })
  );

  it.effect("counts cached input, and succeeds at the cap", () =>
    Effect.gen(function* () {
      const cached = provider(() =>
        json(
          answer([text("Hi")], {
            usage: {
              inputTokens: 5,
              outputTokens: 2,
              totalTokens: 37,
              cacheReadInputTokens: 20,
              cacheWriteInputTokens: 10
            }
          })
        )
      );
      assert.deepStrictEqual(
        (yield* (yield* cached.source).generate(target, generateArgs(), yield* dispatch())).usage,
        { inputTokens: 35, outputTokens: 2 }
      );
      const capped = provider(() =>
        json(
          answer([text("Exactly")], {
            usage: { inputTokens: 3, outputTokens: 16, totalTokens: 19 }
          })
        )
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
      for (const [name, usage, counted] of [
        [
          "an output count as text",
          { inputTokens: 12, outputTokens: "7" },
          { inputTokens: 12, outputTokens: null }
        ],
        [
          "a cache count as text",
          { inputTokens: 12, cacheReadInputTokens: "3", outputTokens: 7 },
          { inputTokens: null, outputTokens: 7 }
        ],
        [
          "an input sum past a safe integer",
          { inputTokens: Number.MAX_SAFE_INTEGER, cacheWriteInputTokens: 1, outputTokens: 7 },
          { inputTokens: null, outputTokens: 7 }
        ],
        [
          "a negative count",
          { inputTokens: -1, outputTokens: 7 },
          { inputTokens: null, outputTokens: 7 }
        ]
      ] as const) {
        const fake = provider(() =>
          json(answer([text("Blocked.")], { stopReason: "guardrail_intervened", usage }))
        );
        const call = yield* dispatch();
        const error = failed(
          yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), call))
        );
        assert.strictEqual(error.code, "model_refused", name);
        assert.deepStrictEqual(call.attempt.usage, counted, name);
      }
    })
  );

  it.effect("refuses a decision with nothing sent: Bedrock has no decision endpoint", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(answer([text("{}")])));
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
          const fake = provider(() => json(answer([text(JSON.stringify(value))])));
          return yield* Effect.exit(
            (yield* fake.source).generate(target, generateArgs({ output }), yield* dispatch())
          );
        });
      const declared = { team: "billing", plan: { reply: "Refunded." } };
      assert.isTrue(Exit.isSuccess(yield* answering(declared)));
      for (const [name, value] of [
        ["at the top", { ...declared, extra: true }],
        ["nested", { ...declared, plan: { reply: "Refunded.", extra: 1 } }],
        // No documentation says an enum's case may differ here, so it doesn't.
        ["an enum in another case", { ...declared, team: "Billing" }]
      ] as const) {
        const error = failed(yield* answering(value));
        assert.strictEqual(error.code, "shape_mismatch", name);
      }
    })
  );

  it.effect("keeps a readable ending and its counts when a content block can't be read", () =>
    Effect.gen(function* () {
      const unreadable = { text: 5 };
      const cases: ReadonlyArray<
        readonly [string, Record<string, unknown>, Record<string, unknown>]
      > = [
        [
          "a guardrail",
          answer([unreadable], { stopReason: "guardrail_intervened" }),
          { code: "model_refused", details: { sent: true } }
        ],
        [
          "a cut-off",
          answer([unreadable], { stopReason: "max_tokens" }),
          { code: "output_truncated" }
        ],
        [
          "an answer whose text can't be read",
          answer([unreadable]),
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
      const counted = { inputTokens: 12, outputTokens: 7 };
      const unknown = { inputTokens: null, outputTokens: null };
      const whole = answer([]);
      // An answer with no ending it can read, or ended with no message to read, is no answer.
      for (const [name, body, usage] of [
        ["an empty object", {}, unknown],
        ["an ending alone", { stopReason: "end_turn" }, unknown],
        ["a null ending with its counts", { ...whole, stopReason: null }, counted],
        ["an empty ending", { ...answer([text("Hi")]), stopReason: "" }, counted],
        ["a finished turn with no output", { ...whole, output: null }, counted],
        [
          "a message with no content",
          { ...whole, output: { message: { role: "assistant" } } },
          counted
        ],
        [
          "content that isn't a list",
          { ...whole, output: { message: { role: "assistant", content: "Hi" } } },
          counted
        ],
        // Every element is one member of the block union, read or not.
        ["a null block", answer([null]), counted],
        ["an empty block", answer([{}]), counted],
        ["a block of two members", answer([{ text: "Hi", toolUse: {} }]), counted],
        ["a malformed block beside a readable text", answer([{}, text("Fine.")]), counted]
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
      // A well-formed block of a member Patchy doesn't read is passed over.
      const other = provider(() =>
        json(answer([{ citationsContent: { content: [], citations: [] } }, text("Fine.")]))
      );
      assert.deepStrictEqual(
        yield* (yield* other.source).generate(target, generateArgs(), yield* dispatch()),
        { text: "Fine.", usage: counted }
      );
    })
  );

  it.effect(
    "reads an empty content list as an answer with no text: empty for a text call, no value for a typed one",
    () =>
      Effect.gen(function* () {
        // Message's content is required with no minimum (the Message page, and ContentBlocks
        // in the API model has no length), so a finished turn may hold no block at all.
        const empty = () =>
          provider(() =>
            json({ ...answer([]), output: { message: { role: "assistant", content: [] } } })
          );
        assert.deepStrictEqual(
          yield* (yield* empty().source).generate(target, generateArgs(), yield* dispatch()),
          { text: "", usage: { inputTokens: 12, outputTokens: 7 } }
        );
        const typedCall = yield* dispatch();
        const error = failed(
          yield* Effect.exit(
            (yield* empty().source).generate(target, generateArgs({ output: typed }), typedCall)
          )
        );
        assert.strictEqual(error.code, "shape_mismatch");
        assert.deepStrictEqual(typedCall.attempt.usage, { inputTokens: 12, outputTokens: 7 });
      })
  );

  it.effect(
    "refuses a finished answer missing what Converse's API model requires, plain or typed, keeping each count it can read",
    () =>
      Effect.gen(function* () {
        const counted = { inputTokens: 12, outputTokens: 7 };
        const value = text(JSON.stringify({ team: "billing", summary: "R", tags: [] }));
        const message = (content: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}) => ({
          output: { message: { role: "assistant", content, ...extra } }
        });
        /** An answer that would succeed but for `change`, with plain text or a typed value. */
        const cases = (body: Record<string, unknown>) =>
          [
            ["no usage", { usage: undefined }, { inputTokens: null, outputTokens: null }],
            ["usage without its total", { usage: { inputTokens: 12, outputTokens: 7 } }, counted],
            [
              "a count that isn't one",
              { usage: { inputTokens: 12, outputTokens: "7", totalTokens: 19 } },
              { inputTokens: 12, outputTokens: null }
            ],
            [
              "a cache count that isn't one",
              {
                usage: {
                  inputTokens: 12,
                  outputTokens: 7,
                  totalTokens: 19,
                  cacheReadInputTokens: "3"
                }
              },
              { inputTokens: null, outputTokens: 7 }
            ],
            [
              "a negative cache count",
              {
                usage: {
                  inputTokens: 12,
                  outputTokens: 7,
                  totalTokens: 19,
                  cacheWriteInputTokens: -1
                }
              },
              { inputTokens: null, outputTokens: 7 }
            ],
            ["no metrics", { metrics: undefined }, counted],
            ["metrics without a latency", { metrics: {} }, counted],
            [
              "an output of two members",
              { output: { ...(body.output as object), unexpected: {} } },
              counted
            ]
          ] as const;
        for (const [kind, block, args] of [
          ["text", text("Fine."), generateArgs()],
          ["typed", value, generateArgs({ output: typed })]
        ] as const) {
          const whole = answer([block]);
          const broken: ReadonlyArray<readonly [string, Record<string, unknown>, unknown]> = [
            ...cases(whole).map(
              ([name, change, usage]) => [name, { ...whole, ...change }, usage] as const
            ),
            [
              "a message with no role",
              { ...whole, ...message([block], { role: undefined }) },
              counted
            ],
            [
              "a message not the assistant's",
              { ...whole, ...message([block], { role: "user" }) },
              counted
            ],
            [
              "a reasoning block of null beside it",
              answer([{ reasoningContent: null }, block]),
              counted
            ],
            ["a block whose member is null", answer([{ toolUse: null }, block]), counted],
            ["a block member that isn't an object", answer([{ image: "x" }, block]), counted],
            [
              "a union block of two members",
              answer([
                { reasoningContent: { reasoningText: { text: "" }, redactedContent: "eA==" } },
                block
              ]),
              counted
            ],
            ["a reasoning union of no member", answer([{ reasoningContent: {} }, block]), counted],
            // Patchy offers no tool, so a finished turn holds no tool's call or result.
            ["a tool's call alone", answer([{ toolUse: {} }]), counted],
            [
              "a tool's call beside it",
              answer([{ toolUse: { toolUseId: "t1", name: "output", input: {} } }, block]),
              counted
            ],
            [
              "a tool's result beside it",
              answer([{ toolResult: { toolUseId: "t1", content: [] } }, block]),
              counted
            ],
            ["a tool's addition beside it", answer([{ toolAddition: {} }, block]), counted],
            ["a tool's removal beside it", answer([{ toolRemoval: {} }, block]), counted],
            // restJson1 sets a union's member only when it isn't null, and its readers ignore
            // `__type`: a union holds exactly one member that isn't null.
            [
              "a member AWS may add later, set to null",
              answer([{ futureBlock: null }, block]),
              counted
            ],
            ["a block of `__type` alone", answer([{ __type: "legacy" }]), counted],
            ["a block of `__type` beside it", answer([{ __type: "legacy" }, block]), counted],
            ["a block of two members", answer([{ ...block, image: {} }]), counted],
            ["an output of `__type` alone", { ...whole, output: { __type: "legacy" } }, counted],
            [
              "a reasoning union whose member is null",
              answer([{ reasoningContent: { reasoningText: null } }, block]),
              counted
            ],
            [
              "a guard union whose member is null",
              answer([{ guardContent: { text: null } }, block]),
              counted
            ],
            [
              "a reasoning union of `__type` alone",
              answer([{ reasoningContent: { __type: "legacy" } }, block]),
              counted
            ],
            // Each named member of a nested union holds what the API model gives it.
            [
              "redacted reasoning that isn't a string",
              answer([{ reasoningContent: { redactedContent: 5 } }, block]),
              counted
            ],
            [
              "reasoning text that isn't an object",
              answer([{ reasoningContent: { reasoningText: "x" } }, block]),
              counted
            ],
            [
              "a guard's text that isn't an object",
              answer([{ guardContent: { text: "x" } }, block]),
              counted
            ],
            [
              "a guard's image that isn't an object",
              answer([{ guardContent: { image: 5 } }, block]),
              counted
            ]
          ];
          for (const [name, body, usage] of broken) {
            const fake = provider(() => json(body));
            const call = yield* dispatch();
            const error = failed(
              yield* Effect.exit((yield* fake.source).generate(target, args, call))
            );
            const label = `${kind}: ${name}`;
            assert.strictEqual(error.code, "source_unavailable", label);
            assert.deepStrictEqual(error.details, { sent: true, reason: "answer" }, label);
            assert.deepStrictEqual(call.attempt.usage, usage, `${label} keeps what it counted`);
          }
          // The same answer, whole, succeeds with the same text; a block of a member AWS may add
          // later is passed over, whatever its value; `__type` and null members don't count.
          const expected =
            kind === "text"
              ? { text: "Fine." }
              : { value: { team: "billing", summary: "R", tags: [] } };
          for (const [name, body] of [
            ["whole", whole],
            ["an unknown object member", answer([{ futureBlock: { detail: 1 } }, block])],
            ["an unknown scalar member", answer([{ futureBlock: "a scalar" }, block])],
            ["an unknown number member", answer([{ futureBlock: 7 }, block])],
            ["an unknown list member", answer([{ futureBlock: [1, 2] }, block])],
            ["`__type` beside the text", answer([{ ...block, __type: "legacy" }])],
            ["a null member beside the text", answer([{ ...block, futureBlock: null }])],
            [
              "`__type` beside the output's message",
              { ...whole, output: { ...whole.output, __type: "legacy" } }
            ],
            [
              "a null member beside the output's message",
              { ...whole, output: { ...whole.output, other: null } }
            ],
            [
              "a reasoning union with `__type`",
              answer([
                {
                  reasoningContent: {
                    reasoningText: { text: "", signature: "s" },
                    __type: "legacy"
                  }
                },
                block
              ])
            ],
            [
              "redacted reasoning beside a null member",
              answer([
                { reasoningContent: { redactedContent: "eA==", reasoningText: null } },
                block
              ])
            ],
            ["a guard's text", answer([{ guardContent: { text: { text: "x" } } }, block])]
          ] as const) {
            const fake = provider(() => json(body));
            const said = yield* (yield* fake.source).generate(target, args, yield* dispatch());
            assert.deepInclude(said, expected, `${kind}: ${name}`);
          }
        }
        // A refusal or a cut-off is read whatever its content and usage are.
        for (const [stop, code] of [
          ["guardrail_intervened", "model_refused"],
          ["max_tokens", "output_truncated"]
        ] as const) {
          const fake = provider(() =>
            json({ ...answer([{ reasoningContent: null }]), stopReason: stop, metrics: undefined })
          );
          const error = failed(
            yield* Effect.exit(
              (yield* fake.source).generate(target, generateArgs(), yield* dispatch())
            )
          );
          assert.strictEqual(error.code, code, stop);
        }
      })
  );

  it.effect("refuses stored credentials that aren't Bedrock's three values, sending nothing", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(answer([text("Fine.")])));
      for (const stored of [
        Redacted.make("sk-not-bedrock"),
        Redacted.make(JSON.stringify({ ...credentials, region: "bedrock.example.com" }))
      ]) {
        const call = yield* dispatch(60_000, Effect.succeed(stored));
        const error = failed(
          yield* Effect.exit((yield* fake.source).generate(target, generateArgs(), call))
        );
        assert.strictEqual(error.code, "source_unavailable");
        assert.deepStrictEqual(error.details, { sent: false, reason: "key" });
        assert.isFalse(call.attempt.sent);
      }
      assert.strictEqual(fake.sent.length, 0);
    })
  );
});

describe("Bedrock refusals", () => {
  it.effect("maps each documented error to Patchy's codes, one request each", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, Response, string, Record<string, unknown>, number | undefined]
      > = [
        [
          "a throttle",
          refusing(429, "ThrottlingException"),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          undefined
        ],
        [
          "a throttle saying when to retry",
          json({ message: "Slow down." }, 429, {
            "x-amzn-errortype": "ThrottlingException",
            "retry-after": "4"
          }),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          4
        ],
        // The common errors give a throttle a 400 as well.
        [
          "a throttle on a 400",
          refusing(400, "ThrottlingException"),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          undefined
        ],
        [
          "a throttle named in the body",
          json({ __type: "com.amazon.coral.availability#ThrottlingException", message: "x" }, 400),
          "source_rate_limited",
          { sent: true, limit: "requests" },
          undefined
        ],
        [
          "a model not ready",
          refusing(429, "ModelNotReadyException"),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 429 },
          undefined
        ],
        [
          "access denied",
          refusing(403, "AccessDeniedException"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 403 },
          undefined
        ],
        [
          "an unknown key",
          refusing(403, "UnrecognizedClientException"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 403 },
          undefined
        ],
        [
          "an expired token",
          refusing(403, "ExpiredTokenException"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 403 },
          undefined
        ],
        // As the key check reads it: a service the account hasn't opted in to is the account's.
        [
          "a service not opted in to",
          refusing(403, "OptInRequired"),
          "source_unavailable",
          { sent: true, reason: "access", upstreamStatus: 403 },
          undefined
        ],
        [
          "not authorized",
          refusing(401, "NotAuthorized"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ],
        // The troubleshooting page gives these a 400.
        [
          "an incomplete signature on a 400",
          refusing(400, "IncompleteSignature"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 400 },
          undefined
        ],
        // The names AWS's JSON services give a signature's failures, also on a 400.
        [
          "an incomplete signature, as a JSON service names it, on a 400",
          refusing(400, "IncompleteSignatureException"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 400 },
          undefined
        ],
        [
          "a signature that doesn't match, on a 400",
          refusing(400, "InvalidSignatureException"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 400 },
          undefined
        ],
        [
          "not authorized on a 400",
          refusing(400, "NotAuthorized"),
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 400 },
          undefined
        ],
        // The host's clock, not the request: AWS no longer accepts its signature's time.
        [
          "a signature whose time has passed",
          refusing(400, "RequestExpired"),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        [
          "an invalid request",
          refusing(400, "ValidationException"),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        // A quota Converse doesn't document reads by its status.
        [
          "an undocumented quota on a 400",
          refusing(400, "ServiceQuotaExceededException"),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        [
          "an unknown model",
          refusing(404, "ResourceNotFoundException"),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 404 },
          undefined
        ],
        [
          "too large a request",
          refusing(413, "RequestEntityTooLargeException"),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 413 },
          undefined
        ],
        [
          "a model that took too long",
          refusing(408, "ModelTimeoutException"),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 408 },
          undefined
        ],
        [
          "a model's own error",
          refusing(424, "ModelErrorException"),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 424 },
          undefined
        ],
        [
          "a server failure",
          refusing(500, "InternalServerException"),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 500 },
          undefined
        ],
        [
          "the service unavailable",
          refusing(503, "ServiceUnavailableException"),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 503 },
          undefined
        ],
        [
          "an overload saying when to retry",
          json({ message: "Overloaded" }, 529, {
            "x-amzn-errortype": "overloaded_error",
            "retry-after": "2"
          }),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 529 },
          2
        ],
        // A throttle's type counts only on the statuses the documentation gives it.
        [
          "a server failure typed as a throttle",
          refusing(500, "ThrottlingException"),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 500 },
          undefined
        ],
        // Never followed: one request, read as the provider's failure.
        [
          "a redirect",
          new Response(null, { status: 307, headers: { location: "https://bedrock.example/" } }),
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 307 },
          undefined
        ],
        [
          "a 400 with no type",
          json({ message: "Bad." }, 400),
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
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
        [503, { sent: true, upstreamStatus: 503 }]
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
        const fake = provider(() => json(answer([text("Hi")])));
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

  it.effect("asks the last check once, and sends where and as what it read", () =>
    Effect.gen(function* () {
      const fake = provider(() => json(answer([text("Hi")])));
      const source = yield* fake.source;
      let asked = 0;
      const typedArgs = generateArgs({ output: typed });
      const call = yield* dispatch(
        60_000,
        Effect.sync(() => {
          asked++;
          return Models.bedrockCredentials({ ...credentials, region: "ap-south-1" });
        })
      );
      yield* Effect.exit(source.generate(target, typedArgs, call));
      assert.strictEqual(asked, 1);
      assert.strictEqual(
        new URL(fake.sent[0]!.url).host,
        "bedrock-runtime.ap-south-1.amazonaws.com"
      );
      yield* assertSigned(fake.sent[0]!, "ap-south-1");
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

  it.effect(
    "keeps the secret, the signature, the input and the reasoning out of everything it says",
    () =>
      Effect.gen(function* () {
        const marker = "INPUT-MARKER-7c3a";
        const echoed = provider((sent) =>
          refusing(
            403,
            "SignatureDoesNotMatch",
            `Signature ${sent.headers.authorization} with secret ${SECRET} for ${sent.raw}`
          )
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
        assert.strictEqual(refused.code, "source_unavailable");
        const signature = /Signature=([0-9a-f]{64})/.exec(
          echoed.sent[0]!.headers.authorization ?? ""
        )![1]!;
        const answered = provider(() => json(answer([text("Fine.")])));
        const call = yield* dispatch();
        const said = yield* (yield* answered.source).generate(
          target,
          generateArgs({ input: marker }),
          call
        );
        for (const line of [
          refused.message,
          JSON.stringify(refused.details),
          JSON.stringify(refused),
          String(refused),
          JSON.stringify(said),
          JSON.stringify(call.attempt)
        ]) {
          for (const secret of [SECRET, signature, marker, "SIGNATURE-MARKER", ACCESS_KEY_ID])
            assert.notInclude(line, secret);
        }
      })
  );
});

describe("Bedrock's check on connect", () => {
  /** ListFoundationModels' answer, as the documentation gives one. */
  const listed = {
    modelSummaries: [
      {
        modelArn:
          "arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-3-sonnet-20240229-v1:0",
        modelId: "anthropic.claude-3-sonnet-20240229-v1:0",
        modelName: "Claude 3 Sonnet",
        providerName: "Anthropic",
        inputModalities: ["TEXT", "IMAGE"],
        outputModalities: ["TEXT"],
        responseStreamingSupported: true,
        customizationsSupported: [],
        inferenceTypesSupported: ["ON_DEMAND"],
        modelLifecycle: { status: "ACTIVE" }
      },
      {
        modelArn: "arn:aws:bedrock:eu-west-1::foundation-model/amazon.titan-embed-text-v2:0",
        modelId: "amazon.titan-embed-text-v2:0",
        modelName: "Titan Text Embeddings V2",
        providerName: "Amazon",
        inputModalities: ["TEXT"],
        outputModalities: ["EMBEDDING"],
        responseStreamingSupported: false,
        customizationsSupported: [],
        inferenceTypesSupported: ["ON_DEMAND"],
        modelLifecycle: { status: "ACTIVE" }
      }
    ]
  };
  const checking = (reply: (sent: Sent) => Response) => {
    const fake = provider(reply);
    return {
      sent: fake.sent,
      run: Effect.exit(
        Bedrock.check(sealed).pipe(
          Effect.provideService(HttpClient.HttpClient, fake.client),
          Effect.provide(NodeCryptography.layer)
        )
      )
    };
  };

  it.effect("lists the region's text models with one signed request that spends nothing", () =>
    Effect.gen(function* () {
      const fake = checking(() => json(listed));
      const exit = yield* fake.run;
      assert.isTrue(Exit.isSuccess(exit));
      if (Exit.isSuccess(exit))
        assert.deepStrictEqual(exit.value, { models: ["anthropic.claude-3-sonnet-20240229-v1:0"] });
      assert.strictEqual(fake.sent.length, 1);
      const [request] = fake.sent;
      assert.strictEqual(request!.method, "GET");
      assert.strictEqual(request!.url, "https://bedrock.eu-west-1.amazonaws.com/foundation-models");
      const signature = yield* signatureOf(request!, REGION);
      // No body, so no length or a length of none.
      const { "content-length": length, ...named } = request!.headers;
      assert.include([undefined, "0"], length);
      assert.deepStrictEqual(named, {
        accept: "application/json",
        authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/19700101/${REGION}/bedrock/aws4_request, SignedHeaders=host;x-amz-date, Signature=${signature}`,
        "x-amz-date": "19700101T000000Z"
      });
    })
  );

  it.effect("says which permission a key without bedrock:ListFoundationModels is missing", () =>
    Effect.gen(function* () {
      const fake = checking(() => refusing(403, "AccessDeniedException", `Not ${SECRET}`));
      const error = failed(yield* fake.run);
      assert.strictEqual(error.reason, "permission");
      assert.include(error.message, "bedrock:ListFoundationModels");
      assert.include(error.message, "bedrock:InvokeModel");
      assert.notInclude(JSON.stringify(error), SECRET);
    })
  );

  it.effect("refuses a key AWS doesn't know, a throttle and a failure, each in its own words", () =>
    Effect.gen(function* () {
      for (const [name, response, reason] of [
        ["an unknown key", refusing(403, "UnrecognizedClientException"), "key"],
        ["a bad signature", refusing(403, "InvalidSignatureException"), "key"],
        ["a bad signature on a 400", refusing(400, "InvalidSignatureException"), "key"],
        ["a throttle", refusing(429, "ThrottlingException"), "rate"],
        ["a server failure", refusing(500, "InternalServerException"), "unavailable"],
        ["an answer it can't read", json({ models: [] }), "unavailable"]
      ] as const) {
        const error = failed(yield* checking(() => response.clone()).run);
        assert.strictEqual(error.reason, reason, name);
      }
      const unreachable = failed(
        yield* Effect.exit(
          Bedrock.check(sealed).pipe(
            Effect.provide(NodeCryptography.layer),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: "No route."
                    })
                  })
                )
              )
            )
          )
        )
      );
      assert.strictEqual(unreachable.reason, "unavailable");
    })
  );
});

describe("Bedrock's check on connect, when it can't finish", () => {
  it.effect("ends when it is interrupted, rather than answering a refusal", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const hanging = HttpClient.make(() =>
        Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
      );
      const fiber = yield* Bedrock.check(sealed).pipe(
        Effect.provideService(HttpClient.HttpClient, hanging),
        Effect.provide(NodeCryptography.layer),
        Effect.forkChild
      );
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.isTrue(Cause.hasInterrupts(exit.cause));
        assert.isFalse(Cause.hasFails(exit.cause));
      }
      // An interruption from inside, such as its client's own, ends it the same way.
      const interrupting = HttpClient.make(() => Effect.interrupt);
      const inside = yield* Effect.exit(
        Bedrock.check(sealed).pipe(
          Effect.provideService(HttpClient.HttpClient, interrupting),
          Effect.provide(NodeCryptography.layer)
        )
      );
      assert.isTrue(Exit.isFailure(inside));
      if (Exit.isFailure(inside)) {
        assert.isTrue(Cause.hasInterrupts(inside.cause));
        assert.isFalse(Cause.hasFails(inside.cause));
      }
    })
  );

  it.effect("lets a defect in its signer through, rather than saying AWS couldn't be reached", () =>
    Effect.gen(function* () {
      const fake = provider(() => json({ modelSummaries: [] }));
      const broken = Digest.Digest.of({
        digest: () => Effect.die(new Error("no SHA-256")),
        digestHex: () => Effect.die(new Error("no SHA-256"))
      });
      const exit = yield* Effect.exit(
        Bedrock.check(sealed).pipe(
          Effect.provideService(HttpClient.HttpClient, fake.client),
          Effect.provideService(Digest.Digest, broken),
          Effect.provide(NodeCryptography.layer)
        )
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.isTrue(Cause.hasDies(exit.cause));
        assert.isFalse(Cause.hasFails(exit.cause));
      }
      assert.strictEqual(fake.sent.length, 0);
    })
  );
});

describe("Bedrock's check on connect, given what an admin typed", () => {
  /** Every address the check reached for; none answers. */
  const reached: string[] = [];
  const nothingSent = HttpClient.make((_, url) =>
    Effect.suspend(() => {
      reached.push(url.href);
      return Effect.die(new Error("nothing may be sent"));
    })
  );
  const run = (given: Redacted.Redacted<string>, origin?: string) =>
    Effect.exit(
      (origin === undefined ? Bedrock.check(given) : Bedrock.check(given, origin)).pipe(
        Effect.provideService(HttpClient.HttpClient, nothingSent),
        Effect.provide(NodeCryptography.layer)
      )
    );

  it.effect(
    "decodes the credentials itself, and refuses a host for a region with nothing sent",
    () =>
      Effect.gen(function* () {
        for (const [name, given, reason] of [
          [
            "a host for the region",
            Models.bedrockCredentials({ ...credentials, region: "evil.example.com/x?" }),
            "form"
          ],
          ["a key alone", Redacted.make(ACCESS_KEY_ID), "form"],
          [
            "a blank secret",
            Models.bedrockCredentials({ ...credentials, secretAccessKey: "   " }),
            "form"
          ],
          [
            "a temporary key",
            Models.bedrockCredentials({ ...credentials, accessKeyId: "ASIAIOSFODNN7EXAMPLE" }),
            "temporary"
          ]
        ] as const) {
          reached.length = 0;
          const error = failed(yield* run(given));
          assert.strictEqual(error.reason, reason, name);
          assert.deepStrictEqual(reached, [], `${name}: nothing sent`);
          assert.notInclude(JSON.stringify(error), SECRET, name);
        }
        const temporary = failed(
          yield* run(
            Models.bedrockCredentials({ ...credentials, accessKeyId: "ASIAIOSFODNN7EXAMPLE" })
          )
        );
        assert.include(temporary.message, "long-term");
      })
  );

  it.effect("reaches only the region's control plane or a loopback origin", () =>
    Effect.gen(function* () {
      reached.length = 0;
      for (const origin of ["https://bedrock.example.com", "http://bedrock.example.com:80"]) {
        const exit = yield* run(sealed, origin);
        assert.isTrue(Exit.isFailure(exit), origin);
        if (Exit.isFailure(exit)) assert.isFalse(Cause.hasFails(exit.cause), origin);
      }
      assert.deepStrictEqual(reached, []);
    })
  );
});

describe("Bedrock's fake, through the real fetch", () => {
  it.live("answers text and a typed value at Converse's path, signed, with nothing else sent", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* Source.makeAt(fake.url).pipe(
        Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
      );
      const said = yield* source.generate(
        target,
        generateArgs({ input: "The printer on floor two is out of toner" }),
        yield* dispatch()
      );
      assert.deepInclude(said, { text: 'Read 9 words, starting "the printer on floor two".' });
      const value = yield* source.generate(
        target,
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
      const refused = failed(
        yield* Effect.exit(
          source.generate(target, generateArgs({ input: "[fake:refuse]" }), yield* dispatch())
        )
      );
      assert.strictEqual(refused.code, "model_refused");
      assert.strictEqual(stopOf(refused), "guardrail_intervened");
      for (const entry of fake.entries) {
        assert.strictEqual(entry.path, "/model/anthropic.claude-3-sonnet-20240229-v1%3A0/converse");
        assert.strictEqual(entry.status, 200);
        assert.includeMembers([...entry.headers], ["authorization", "x-amz-date"]);
        for (const header of ["traceparent", "x-amzn-trace-id", "x-amz-security-token"])
          assert.notInclude(entry.headers, header);
        assert.includeMembers(["inferenceConfig", "messages", "system"], [...entry.bodyKeys]);
      }
      // A request whose signature isn't in the documented shape is refused.
      const unsigned = yield* Effect.promise(() =>
        fetch(`${fake.url}/model/m/converse`, {
          method: "POST",
          headers: { authorization: "Bearer sk-not-aws", "content-type": "application/json" },
          body: "{}"
        })
      );
      assert.strictEqual(unsigned.status, 403);
      assert.include(unsigned.headers.get("x-amzn-errortype") ?? "", "IncompleteSignature");
    }).pipe(Effect.scoped)
  );

  it.live("checks a key on connect, refusing one without bedrock:ListFoundationModels", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const check = (accessKeyId: string) =>
        Effect.exit(
          Bedrock.check(Models.bedrockCredentials({ ...credentials, accessKeyId }), fake.url).pipe(
            Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
          )
        );
      const listed = yield* check(ACCESS_KEY_ID);
      assert.isTrue(Exit.isSuccess(listed));
      if (Exit.isSuccess(listed))
        assert.deepStrictEqual(listed.value, {
          models: ["anthropic.claude-3-sonnet-20240229-v1:0"]
        });
      const denied = failed(yield* check("AKIAIOSFODNN7NOLIST1"));
      assert.strictEqual(denied.reason, "permission");
      assert.include(denied.message, "bedrock:ListFoundationModels");
      assert.deepStrictEqual(
        fake.entries.map((entry) => [entry.path, entry.status]),
        [
          ["/foundation-models", 200],
          ["/foundation-models", 403]
        ]
      );
    }).pipe(Effect.scoped)
  );
});

describe("Bedrock's missing permissions", () => {
  it.effect(
    "reads a permission the key's identity lacks as the key's permission, never its signature",
    () =>
      Effect.gen(function* () {
        for (const [name, response, permission] of [
          ["access denied", refusing(403, "AccessDeniedException"), true],
          ["not authorized", refusing(401, "NotAuthorized"), true],
          ["not authorized on a 400", refusing(400, "NotAuthorized"), true],
          ["an unknown key", refusing(403, "UnrecognizedClientException"), undefined],
          ["an incomplete signature", refusing(400, "IncompleteSignature"), undefined]
        ] as const) {
          const source = yield* provider(() => response.clone()).source;
          const error = failed(
            yield* Effect.exit(source.generate(target, generateArgs(), yield* dispatch()))
          );
          assert.strictEqual(error.code, "source_unavailable", name);
          assert.strictEqual("reason" in error ? error.reason : undefined, "key", name);
          assert.strictEqual(
            "permission" in error ? error.permission : undefined,
            permission,
            name
          );
        }
      })
  );
});
