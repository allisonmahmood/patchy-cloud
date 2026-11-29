// @effect-diagnostics nodeBuiltinImport:off -- a loopback server that redirects, to show a check never follows one.
import { createServer } from "node:http";
import { assert, describe, it } from "@effect/vitest";
import { NodeCryptography } from "@patchy/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Check from "./Check.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Source from "./Source.js";

/**
 * Each provider's free key check and model list, through the fake over the real fetch: what it
 * reads, what it lists for a kind of role and whether that list binds, and each refusal in
 * Patchy's words, with nothing of the key in what it answers.
 */

const sourceAt = (origin: string) =>
  Source.makeAt(origin).pipe(Effect.provide([FetchHttpClient.layer, NodeCryptography.layer]));

/** A check's refusal, or a failure of the test. */
const refused = <A>(exit: Exit.Exit<A, Check.KeyCheckRefused>) => {
  if (Exit.isSuccess(exit)) return assert.fail("expected a refusal");
  const error = Cause.findErrorOption(exit.cause);
  return Option.isSome(error) ? error.value : assert.fail("expected a typed refusal");
};

const bedrockKey = (accessKeyId = "AKIAIOSFODNN7EXAMPLE") =>
  Models.bedrockCredentials({
    region: "eu-west-1",
    accessKeyId,
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  });

describe("a provider key's check and model list", () => {
  it.live("reads each provider's list once, binding where it is what the key can reach", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* sourceAt(fake.url);
      const azure = Models.azureCredentials({ resource: "juniper-ai", key: "azure-check" });
      for (const [provider, key] of [
        ["openai", Redacted.make("sk-check")],
        ["anthropic", Redacted.make("sk-ant-check")],
        ["azure-openai", azure],
        ["bedrock", bedrockKey()]
      ] as const)
        yield* source.check(provider, key);
      assert.deepStrictEqual(
        fake.entries.map((entry) => `${entry.path} ${entry.status}`),
        [
          "/v1/models 200",
          `/v1/models?limit=${Check.LISTED} 200`,
          "/openai/v1/models 200",
          "/foundation-models 200"
        ]
      );
      // Anthropic's carries its API version, as a call does; none carries a trace.
      assert.include(fake.entries[1]!.headers, "anthropic-version");
      for (const entry of fake.entries) assert.notInclude(entry.headers, "traceparent");
      const openai = yield* source.models("openai", Redacted.make("sk-check"), "text");
      assert.isTrue(openai?.binding);
      assert.includeMembers([...(openai?.models ?? [])], ["gpt-5-mini", "gpt-6-luna"]);
      const anthropic = yield* source.models("anthropic", Redacted.make("sk-ant-check"), "text");
      assert.isTrue(anthropic?.binding);
      assert.include(anthropic?.models, "claude-haiku-5-5");
      // Bedrock's foundation models with text output are suggestions, not what a call can use.
      assert.deepStrictEqual(yield* source.models("bedrock", bedrockKey(), "text"), {
        models: ["anthropic.claude-3-sonnet-20240229-v1:0"],
        binding: false
      });
      const read = fake.entries.length;
      // A decision role's models come from the capability table, and Azure's deployments are
      // the admin's own names: nothing is read for either.
      assert.deepStrictEqual(
        yield* source.models("openai", Redacted.make("sk-check"), "decision"),
        {
          models: ["gpt-6-luna"],
          binding: true
        }
      );
      assert.isUndefined(yield* source.models("azure-openai", azure, "text"));
      assert.isUndefined(
        yield* source.models("anthropic", Redacted.make("sk-ant-check"), "decision")
      );
      assert.isUndefined(yield* source.models("bedrock", bedrockKey(), "decision"));
      assert.lengthOf(fake.entries, read);
    }).pipe(Effect.scoped)
  );

  it.live(
    "refuses a key in Patchy's words, by what the provider answered, keeping none of it",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start();
        const source = yield* sourceAt(fake.url);
        const azure = (key: string) => Models.azureCredentials({ resource: "juniper-ai", key });
        const cases = [
          ["openai", Redacted.make("sk-[fake:key]"), "key", 401, "OpenAI doesn't accept this key."],
          ["openai", Redacted.make("sk-[fake:rate]"), "rate", 429, "OpenAI is refusing this key's"],
          [
            "openai",
            Redacted.make("sk-[fake:overloaded]"),
            "unavailable",
            503,
            "couldn't be reached"
          ],
          ["openai", Redacted.make("sk-[fake:mismatch]"), "unavailable", 200, "didn't answer as"],
          ["anthropic", Redacted.make("sk-ant-[fake:key]"), "key", 401, "Anthropic doesn't accept"],
          [
            "anthropic",
            Redacted.make("sk-ant-[fake:forbidden]"),
            "permission",
            403,
            "may not list"
          ],
          ["azure-openai", azure("az-[fake:key]"), "key", 401, "Azure OpenAI doesn't accept"],
          ["azure-openai", azure("az-[fake:forbidden]"), "access", 403, "network rules"],
          ["bedrock", bedrockKey("AKIANOLISTEXAMPLE1"), "permission", 403, "ListFoundationModels"]
        ] as const;
        for (const [provider, key, reason, status, words] of cases) {
          const error = refused(yield* Effect.exit(source.check(provider, key)));
          const label = `${provider} ${reason}`;
          assert.deepInclude(error, { provider, reason }, label);
          assert.strictEqual(error.upstreamStatus, status, label);
          assert.include(error.message, words, label);
          // Neither the refusal nor its message holds the key.
          assert.notInclude(JSON.stringify(error), "[fake:", label);
          assert.notInclude(error.message, "[fake:", label);
        }
        // A list that can't be read refuses as the check does.
        const unlisted = refused(
          yield* Effect.exit(source.models("openai", Redacted.make("sk-[fake:key]"), "text"))
        );
        assert.strictEqual(unlisted.reason, "key");
      }).pipe(Effect.scoped)
  );

  it.live("never follows a redirect, and reads nothing it was sent to", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const server = createServer((req, res) => {
        seen.push(req.url ?? "");
        res.writeHead(302, { location: "/elsewhere" });
        res.end();
      });
      const origin = yield* Effect.acquireRelease(
        Effect.callback<string>((resume) => {
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            resume(
              Effect.succeed(
                `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`
              )
            );
          });
        }),
        () => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)))
      );
      const source = yield* sourceAt(origin);
      const error = refused(yield* Effect.exit(source.check("openai", Redacted.make("sk-check"))));
      assert.deepInclude(error, { reason: "unavailable", upstreamStatus: 302 });
      assert.deepStrictEqual(seen, ["/v1/models"]);
    }).pipe(Effect.scoped)
  );

  it.effect("with no provider to reach, refuses every check as unreachable, sending nothing", () =>
    Effect.gen(function* () {
      const source = yield* Source.Source;
      const error = refused(yield* Effect.exit(source.check("openai", Redacted.make("sk-check"))));
      assert.deepInclude(error, { provider: "openai", reason: "unavailable" });
    }).pipe(Effect.provide(Source.refusing))
  );
});
