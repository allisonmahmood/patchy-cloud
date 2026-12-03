/**
 * One typed output inside Patchy's bounds at every provider type that holds text roles, through
 * the fake and the real fetch: each answers it, natively or asked for as JSON, so a role an admin
 * moves from one provider to another keeps its patches' typed calls working.
 */
import { assert, describe, it } from "@effect/vitest";
import type { HandlerSchema } from "@patchy/api";
import { NodeCryptography } from "@patchy/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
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
  it.live("is answered by every provider type that holds text roles, wide and deep", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start({ gateway: true });
      const source = yield* Source.makeAt(fake.url, () =>
        fake.gateway === undefined ? [] : [fake.gateway]
      ).pipe(Effect.provide([FetchHttpClient.layer, NodeCryptography.layer]));
      // The fake fills each text field with the input's first words.
      const answers = {
        wide: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`f${i}`, "toner"])),
        deep: { a: { b: { c: { d: { e: "toner" } } } } }
      };
      for (const [name, target, sealed] of roles)
        for (const [shape, output] of [
          ["wide", wide],
          ["deep", deep]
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
      assert.strictEqual(fake.entries.length, roles.length * 2);
    }).pipe(Effect.scoped)
  );
});
