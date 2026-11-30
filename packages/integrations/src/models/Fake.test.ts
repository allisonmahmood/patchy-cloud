import { assert, describe, it } from "@effect/vitest";
import { NodeCryptography } from "@patchy/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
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
