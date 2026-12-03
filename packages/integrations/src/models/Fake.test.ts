import { assert, describe, it } from "@effect/vitest";
import { NodeCryptography } from "@patchy/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Source from "./Source.js";

/**
 * The fake's tag and pick, which an eval check's requests carry: the fake's record names each
 * request by its tag with what it answered, a pick chooses that answer, and neither changes how
 * a call ends, which the other markers still choose.
 */
describe("the fake model provider's tag and pick", () => {
  it.live(
    "records each request by its tag and key's mark with its picked answer, and leaves its ending to the other markers",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start();
        const source = yield* Source.makeAt(fake.url).pipe(
          Effect.provide([FetchHttpClient.layer, NodeCryptography.layer])
        );
        const decide = (body: string) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            return yield* Effect.exit(
              source.decide(
                { provider: "openai", model: "gpt-6-luna" },
                {
                  input: { body },
                  questions: {
                    team: {
                      type: "choice",
                      instructions: "Which team handles it?",
                      options: { billing: "Charges and refunds", technical: "Bugs and outages" }
                    },
                    urgency: {
                      type: "scale",
                      instructions: "How urgent is it?",
                      levels: ["low", "normal", "high"]
                    },
                    today: { type: "yesNo", instructions: "Does it need an answer today?" }
                  }
                },
                {
                  deadline: now + 20_000,
                  attempt: { sent: false } as Source.Attempt,
                  beforeSend: Effect.succeed(Redacted.make("sk-dev-check"))
                }
              )
            );
          });
        const second = yield* decide("[fake:tag=one] [fake:pick=2] The printer is out of toner.");
        const third = yield* decide("[fake:tag=two] [fake:pick=3] The printer is out of toner.");
        // A tag and a pick before a marker that chooses the ending don't shadow it.
        const refused = yield* decide(
          "[fake:tag=three] [fake:pick=1] [fake:rate] The printer is out of toner."
        );
        assert.isTrue(Exit.isSuccess(second) && Exit.isSuccess(third));
        assert.isTrue(Exit.isFailure(refused));
        assert.deepStrictEqual(
          fake.entries.map((entry) => [entry.tag, entry.status, entry.mode, entry.answers]),
          [
            // A pick of 2 answers the yes-or-no no, and 3 yes.
            ["one", 200, "", { team: "technical", urgency: "normal", today: "no" }],
            ["two", 200, "", { team: "billing", urgency: "high", today: "yes" }],
            ["three", 429, "rate", undefined]
          ]
        );
        assert.deepStrictEqual(fake.entries[0]?.offered, {
          team: ["billing", "technical"],
          urgency: ["low", "normal", "high"],
          today: ["yes", "no"]
        });
        // Each names the key it came with by its mark alone, 64 bits of its digest: never the key.
        assert.match(Fake.keyMark("sk-dev-check"), /^[0-9a-f]{16}$/);
        assert.isTrue(fake.entries.every((entry) => entry.key === Fake.keyMark("sk-dev-check")));
        assert.notInclude(JSON.stringify(fake.entries), "sk-dev-check");
        // A Bedrock request carries no bearer: its signature's access key id is what's marked.
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.exit(
          source.generate(
            { provider: "bedrock", model: "anthropic.claude-3-sonnet-20240229-v1:0" },
            {
              instructions: "Summarise it.",
              input: "[fake:tag=four] The printer is out of toner.",
              maxOutputTokens: 100
            },
            {
              deadline: now + 20_000,
              attempt: { sent: false } as Source.Attempt,
              beforeSend: Effect.succeed(
                Models.bedrockCredentials({
                  region: "eu-west-1",
                  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
                  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
                })
              )
            }
          )
        );
        assert.strictEqual(fake.entries.at(-1)?.tag, "four");
        assert.strictEqual(fake.entries.at(-1)?.key, Fake.keyMark("AKIAIOSFODNN7EXAMPLE"));
      }).pipe(Effect.scoped)
  );
});

/**
 * The fake's typed answers: it reads Patchy's ask for JSON only where the provider can be sent one
 * and only as the last system message, no instructions make it throw, a marker's field more
 * never takes a declared name, and Azure refuses structured output past its documented limits or
 * carrying a keyword its page lists as unsupported.
 */
describe("the fake model provider's typed answers", () => {
  it.live(
    "reads Patchy's ask only where it can arrive, never throws, and refuses Azure's schemas past its limits or its keywords",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start();
        const http = yield* HttpClient.HttpClient;
        const ask = (schema: unknown) =>
          `Answer with one JSON object and nothing else: no other text and no code fence. It must match this JSON Schema: ${JSON.stringify(schema)}`;
        const object = (properties: Record<string, unknown>) => ({
          type: "object",
          properties,
          required: Object.keys(properties),
          additionalProperties: false
        });
        const team = object({ team: { type: "string" } });
        /** A Responses request with these system messages and an input, as Patchy sends one. */
        const body = (system: ReadonlyArray<string>, input: string, format?: unknown) => ({
          model: "juniper-writer",
          max_output_tokens: 1000,
          input: [
            ...system.map((text) => ({ role: "system", content: [{ type: "input_text", text }] })),
            { role: "user", content: [{ type: "input_text", text: input }] }
          ],
          ...(format === undefined
            ? {}
            : {
                text: {
                  format: { type: "json_schema", name: "output", schema: format, strict: true }
                }
              })
        });
        const post = (path: string, payload: unknown) =>
          http
            .execute(
              HttpClientRequest.post(`${fake.url}${path}`).pipe(
                HttpClientRequest.setHeaders(
                  path.startsWith("/openai/")
                    ? { "api-key": "azure-key" }
                    : { authorization: "Bearer sk-test" }
                ),
                HttpClientRequest.bodyText(JSON.stringify(payload), "application/json")
              )
            )
            .pipe(
              Effect.flatMap((response) =>
                Effect.map(response.json, (json) => {
                  const output = (
                    json as {
                      readonly output?: ReadonlyArray<{
                        readonly content?: ReadonlyArray<{ readonly text?: string }>;
                      }>;
                    }
                  ).output;
                  return { status: response.status, text: output?.[0]?.content?.[0]?.text };
                })
              )
            );

        // OpenAI is never sent Patchy's ask, so its fake doesn't read one; Azure's does.
        const openai = yield* post("/v1/responses", body([ask(team)], "Toner"));
        assert.strictEqual(openai.status, 200);
        assert.match(openai.text ?? "", /^Read /);
        const azure = yield* post("/openai/v1/responses", body([ask(team)], "Toner"));
        assert.deepStrictEqual(JSON.parse(azure.text ?? ""), { team: "toner" });
        // Instructions that mention a JSON Schema, alone or before the ask, are instructions.
        const mentioned = yield* post("/openai/v1/responses", body(["JSON Schema: null"], "Toner"));
        assert.strictEqual(mentioned.status, 200);
        assert.match(mentioned.text ?? "", /^Read /);
        const before = yield* post(
          "/openai/v1/responses",
          body(["Mind the JSON Schema: {}", ask(team)], "Toner")
        );
        assert.deepStrictEqual(JSON.parse(before.text ?? ""), { team: "toner" });
        // An ask naming no schema object answers plain text rather than throwing.
        for (const named of [null, 5, "text", []]) {
          const odd = yield* post("/openai/v1/responses", body([ask(named)], "Toner"));
          assert.strictEqual(odd.status, 200, JSON.stringify(named));
          assert.match(odd.text ?? "", /^Read /);
        }

        // `[fake:extra]` adds a field under a name the value doesn't have.
        const declared = object({ undeclared: { type: "string" }, team: { type: "string" } });
        const extra = yield* post(
          "/openai/v1/responses",
          body([ask(declared)], "Toner [fake:extra]")
        );
        assert.deepStrictEqual(Object.keys(JSON.parse(extra.text ?? "")), [
          "undeclared",
          "team",
          "undeclared_"
        ]);

        // Structured output past Azure's 100 object properties or five levels is refused.
        const wide = (count: number) =>
          object(
            Object.fromEntries(
              Array.from({ length: count }, (_, i) => [`f${i}`, { type: "string" }])
            )
          );
        const nest = (levels: number): Record<string, unknown> =>
          levels === 1 ? object({ e: { type: "string" } }) : object({ next: nest(levels - 1) });
        const nullable = object({ a: { anyOf: [nest(4), { type: "null" }] } });
        for (const [name, format, status] of [
          ["100 properties", wide(100), 200],
          ["101 properties", wide(101), 400],
          ["five levels", nest(5), 200],
          ["six levels", nest(6), 400],
          ["a nullable's anyOf a sixth level", nullable, 400],
          // A keyword the page lists as unsupported, in any schema the format holds, is refused;
          // a property of that name is not one.
          ["a whole number", object({ n: { type: "integer" } }), 200],
          ["a property named minimum", object({ minimum: { type: "integer" } }), 200],
          ["a whole number's minimum", object({ n: { type: "integer", minimum: 0 } }), 400],
          [
            "a maximum inside an anyOf",
            object({ n: { anyOf: [{ type: "number", maximum: 9 }, { type: "null" }] } }),
            400
          ],
          ["a string's pattern", object({ s: { type: "string", pattern: "^a" } }), 400],
          [
            "an array's minItems inside an array",
            object({
              a: { type: "array", items: { type: "array", items: { type: "string" }, minItems: 1 } }
            }),
            400
          ]
        ] as const) {
          const answered = yield* post("/openai/v1/responses", body([], "Toner", format));
          assert.strictEqual(answered.status, status, name);
        }
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped)
  );
});
