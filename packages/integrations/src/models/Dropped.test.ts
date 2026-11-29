import { assert, describe, it } from "@effect/vitest";
import type { ModelsDecideArgs, ModelsGenerateArgs } from "@patchy/api";
import { NodeCryptography } from "@patchy/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Source from "./Source.js";

/**
 * What reaches a provider when it drops the reused keep-alive connection a request came on,
 * before any answer, over the runtime's own fetch, as the host sends. Bun's fetch sends a GET once
 * more on a new connection, as browsers do for an idempotent read, and Node's doesn't: a key's
 * check, a free read, may reach the provider twice under Bun. A call's POST is never sent again by
 * either, so a call makes one provider request, and says it was sent. All of this is on HTTP/1.1,
 * which both runtimes' fetch speaks to each provider today; #1636 makes it hold on any protocol.
 */

const bun = process.versions.bun !== undefined;
const sourceAt = (origin: string) =>
  Source.makeAt(origin).pipe(Effect.provide([FetchHttpClient.layer, NodeCryptography.layer]));
const bedrock = Models.bedrockCredentials({
  region: "eu-west-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
});
const dispatch = (key: Redacted.Redacted<string>) =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    deadline: now + 20_000,
    attempt: { sent: false } as Source.Attempt,
    beforeSend: Effect.succeed(key)
  }));
const generateArgs = (input: string): typeof ModelsGenerateArgs.Type => ({
  instructions: "Summarise the request.",
  input,
  maxOutputTokens: 100
});
const decideArgs = (body: string): typeof ModelsDecideArgs.Type => ({
  input: { body },
  questions: {
    team: {
      type: "choice",
      instructions: "Which team handles it?",
      options: { billing: "Charges and refunds", technical: "Bugs and outages" }
    }
  }
});

describe("a provider dropping a reused connection before it answers", () => {
  it.live("a key's check is read once more under Bun's fetch, and once under Node's", () =>
    Effect.gen(function* () {
      for (const [provider, key, path] of [
        ["openai", Redacted.make("sk-reused"), "/v1/models"],
        ["anthropic", Redacted.make("sk-ant-reused"), "/v1/models?limit=1000"],
        [
          "azure-openai",
          Models.azureCredentials({ resource: "juniper-ai", key: "az-reused" }),
          "/openai/v1/models"
        ],
        ["bedrock", bedrock, "/foundation-models"],
        ["openrouter", Redacted.make("sk-or-reused"), "/api/v1/key"]
      ] as const) {
        const fake = yield* Fake.start();
        const source = yield* sourceAt(fake.url);
        // One that answers, its connection kept for the next.
        // Two that answer, so both runtimes keep a connection open for the next: Node's pool
        // alternates between two.
        yield* source.check(provider, key);
        yield* source.check(provider, key);
        // The next, held and then dropped; a read sent again is answered.
        const hold = fake.hold();
        const checking = yield* Effect.forkChild(Effect.exit(source.check(provider, key)));
        yield* Effect.promise(() => hold.arrived);
        hold.release("drop");
        const checked = yield* Fiber.join(checking);
        // The dropped one came on a connection an answered one had used, kept alive.
        const dropped = fake.entries[2];
        assert.isTrue(
          fake.entries.slice(0, 2).some((entry) => entry.socket === dropped?.socket),
          provider
        );
        assert.deepStrictEqual(
          fake.entries.slice(2).map((entry) => `${entry.path} ${entry.status}`),
          bun ? [`${path} dropped`, `${path} 200`] : [`${path} dropped`],
          provider
        );
        assert.strictEqual(Exit.isSuccess(checked), bun, provider);
      }
    }).pipe(Effect.scoped)
  );

  it.live(
    "a call's request is sent once on HTTP/1.1, under either fetch, and says it was sent",
    () =>
      Effect.gen(function* () {
        for (const [name, target, key, kind] of [
          [
            "openai",
            { provider: "openai", model: "gpt-5-mini" },
            Redacted.make("sk-reused"),
            "text"
          ],
          [
            "openai decision",
            { provider: "openai", model: "gpt-6-luna" },
            Redacted.make("sk-reused"),
            "decision"
          ],
          [
            "anthropic",
            { provider: "anthropic", model: "claude-haiku-5-5" },
            Redacted.make("sk-ant-reused"),
            "text"
          ],
          [
            "bedrock",
            { provider: "bedrock", model: "anthropic.claude-3-sonnet-20240229-v1:0" },
            bedrock,
            "text"
          ],
          [
            "azure-openai",
            { provider: "azure-openai", model: "juniper-writer" },
            Models.azureCredentials({ resource: "juniper-ai", key: "az-reused" }),
            "text"
          ],
          [
            "azure-openai decision",
            { provider: "azure-openai", model: "juniper-decider" },
            Models.azureCredentials({ resource: "juniper-ai", key: "az-reused" }),
            "decision"
          ],
          [
            "openrouter",
            { provider: "openrouter", model: "openai/gpt-5-mini" },
            Redacted.make("sk-or-reused"),
            "text"
          ],
          [
            "openrouter decision",
            { provider: "openrouter", model: "typesafe/jev-1.14" },
            Redacted.make("sk-or-reused"),
            "decision"
          ]
        ] as const) {
          const fake = yield* Fake.start();
          const source = yield* sourceAt(fake.url);
          const call = (input: string) =>
            Effect.gen(function* () {
              const sending = yield* dispatch(key);
              const answered =
                kind === "text"
                  ? Exit.isSuccess(
                      yield* Effect.exit(source.generate(target, generateArgs(input), sending))
                    )
                  : Exit.isSuccess(
                      yield* Effect.exit(source.decide(target, decideArgs(input), sending))
                    );
              return { answered, sent: sending.attempt.sent };
            });
          // Two that answer, so either runtime keeps a connection open for the next.
          assert.isTrue((yield* call("The printer is out of toner.")).answered, name);
          assert.isTrue((yield* call("The printer is out of toner.")).answered, name);
          const dropped = yield* call("The printer is out of toner. [fake:drop]");
          assert.lengthOf(fake.entries, 3, name);
          assert.strictEqual(fake.entries[2]?.status, "dropped", name);
          // It came on a connection an answered one had used, kept alive.
          assert.isTrue(
            fake.entries.slice(0, 2).some((entry) => entry.socket === fake.entries[2]?.socket),
            name
          );
          assert.isFalse(dropped.answered, name);
          assert.isTrue(dropped.sent, name);
        }
      }).pipe(Effect.scoped)
  );
});
