/**
 * One typed output inside Patchy's bounds at every provider type that holds text roles, through
 * the fake and the real fetch: each answers it, natively or asked for as JSON, so a role an admin
 * moves from one provider to another keeps its patches' typed calls working. And of the provider
 * types Patchy reaches over the process's HTTP client, which a whole number's safe-integer bound is
 * sent to: OpenAI and OpenRouter, but not Azure OpenAI, whose page lists it as unsupported.
 */
import { assert, describe, it } from "@effect/vitest";
import type { HandlerSchema } from "@patchy/api";
import { NodeCryptography } from "@patchy/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Source from "./Source.js";

const object = (fields: Record<string, HandlerSchema>): HandlerSchema => ({
  kind: "object",
  fields
});
const text: HandlerSchema = { kind: "text" };
/** Past Azure's 100 object properties: 120 at the root. */
const wide = object(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`f${i}`, text])));
/**
 * Patchy's five levels below the root, and a nullable's `anyOf` besides: past five levels however
 * they are counted.
 */
const deep = object({
  a: { kind: "nullable", value: object({ b: object({ c: object({ d: object({ e: text }) }) }) }) }
});
/** Whole numbers, alone, nullable and in an array. */
const integer: HandlerSchema = { kind: "integer" };
const whole = object({
  n: integer,
  maybe: { kind: "nullable", value: integer },
  counts: { kind: "array", element: integer }
});
/** Past OpenAI's 15,000 characters across one enum of more than 250 values: 300 of 60. */
const choices = Array.from({ length: 300 }, (_, i) => String(i).padEnd(60, "x"));
const long = object({ choice: { kind: "enum", values: choices } });

/** Each provider type that holds text roles: a model there, and its credentials as stored. */
const roles: ReadonlyArray<readonly [string, Source.Target, Redacted.Redacted<string>]> = [
  ["OpenAI", { provider: "openai", model: "gpt-5-mini" }, Redacted.make("sk-test")],
  // A model documented for native structured outputs, and one that isn't, asked for JSON.
  ["Anthropic", { provider: "anthropic", model: "claude-haiku-5-5" }, Redacted.make("sk-ant-test")],
  [
    "Anthropic, asked for JSON",
    { provider: "anthropic", model: "claude-haiku-4-5" },
    Redacted.make("sk-ant-test")
  ],
  [
    "Azure OpenAI",
    { provider: "azure-openai", model: "juniper-writer" },
    Models.azureCredentials({ resource: "juniper-ai", key: "azure-key" })
  ],
  [
    "Amazon Bedrock",
    { provider: "bedrock", model: "anthropic.claude-3-sonnet-20240229-v1:0" },
    Models.bedrockCredentials({
      region: "eu-west-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
    })
  ],
  [
    "OpenRouter",
    { provider: "openrouter", model: "openai/gpt-5-mini" },
    Redacted.make("sk-or-test")
  ],
  [
    "an OpenAI-compatible endpoint",
    { provider: "openai-compatible", model: "juniper-notes" },
    Models.openAiCompatibleCredentials({ address: `https://${Fake.GATEWAY_HOST}/v1`, key: "sk-gw" })
  ]
];

describe("a typed output inside Patchy's bounds", () => {
  it.live("is answered by every provider type that holds text roles, in every shape", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start({ gateway: true });
      const source = yield* Source.makeAt(fake.url, () =>
        fake.gateway === undefined ? [] : [fake.gateway]
      ).pipe(Effect.provide([FetchHttpClient.layer, NodeCryptography.layer]));
      // The fake fills each text field with the input's first words, each whole number with how
      // many there are, and picks an enum's first value when the input shares no word with any.
      const answers = {
        wide: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`f${i}`, "toner"])),
        deep: { a: { b: { c: { d: { e: "toner" } } } } },
        whole: { n: 1, maybe: 1, counts: [1] },
        long: { choice: choices[0]! }
      };
      for (const [name, target, sealed] of roles)
        for (const [shape, output] of [
          ["wide", wide],
          ["deep", deep],
          ["whole", whole],
          ["long", long]
        ] as const) {
          const now = yield* Clock.currentTimeMillis;
          const exit = yield* Effect.exit(
            source.generate(
              target,
              {
                instructions: "Fill in every field.",
                input: "Toner",
                output,
                maxOutputTokens: 4000
              },
              {
                deadline: now + 20_000,
                attempt: { sent: false } as Source.Attempt,
                ...(target.provider === "openai-compatible"
                  ? {
                      destination: Effect.succeed(
                        Models.destinationOf("openai-compatible", sealed)?.name
                      )
                    }
                  : {}),
                beforeSend: Effect.succeed(sealed)
              }
            )
          );
          assert.isTrue(Exit.isSuccess(exit), `${name}, ${shape}: ${String(exit)}`);
          if (Exit.isSuccess(exit))
            assert.deepInclude(exit.value, { value: answers[shape] }, `${name}, ${shape}`);
        }
      // Each one reached its provider's own path and was answered there.
      assert.isTrue(fake.entries.every((entry) => entry.status === 200));
      assert.strictEqual(fake.entries.length, roles.length * 4);
      // The long enum: OpenAI asks for JSON, no structured output in its body. OpenRouter can't
      // know its upstream before sending, so it sends it natively, and the fake answers it there,
      // holding no upstream's limits; a real upstream past its own would refuse it.
      const sentLong = (name: string) =>
        fake.entries[roles.findIndex(([role]) => role === name) * 4 + 3]!.bodyKeys;
      assert.notInclude(sentLong("OpenAI"), "text");
      assert.include(sentLong("OpenRouter"), "response_format");
    }).pipe(Effect.scoped)
  );

  it.live(
    "sends a whole number's safe-integer bound to OpenAI and OpenRouter, and not to Azure OpenAI, Anthropic or Bedrock",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start();
        // Each request's body as it leaves for the provider, searched for the bound's digits.
        const bodies: Array<string> = [];
        const http = (yield* HttpClient.HttpClient).pipe(
          HttpClient.tapRequest((request) =>
            Effect.sync(() => {
              bodies.push(
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : ""
              );
            })
          )
        );
        const source = yield* Source.makeAt(fake.url).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provide(NodeCryptography.layer)
        );
        // Effect's OpenAI converter adds the safe-integer range, which OpenAI's guide takes; its
        // Anthropic converter, for Anthropic and Bedrock, never did.
        const bounded: Readonly<Record<string, boolean>> = {
          OpenAI: true,
          Anthropic: false,
          "Anthropic, asked for JSON": false,
          "Azure OpenAI": false,
          "Amazon Bedrock": false,
          OpenRouter: true
        };
        for (const [name, target, sealed] of roles) {
          // Dialled through its pinned connection, never the process's client.
          if (target.provider === "openai-compatible") continue;
          const now = yield* Clock.currentTimeMillis;
          yield* source.generate(
            target,
            { instructions: "Count.", input: "Toner", output: whole, maxOutputTokens: 4000 },
            {
              deadline: now + 20_000,
              attempt: { sent: false } as Source.Attempt,
              beforeSend: Effect.succeed(sealed)
            }
          );
          assert.strictEqual(
            bodies.at(-1)?.includes(String(Number.MAX_SAFE_INTEGER)),
            bounded[name],
            name
          );
        }
        assert.lengthOf(bodies, Object.keys(bounded).length);
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped)
  );
});
