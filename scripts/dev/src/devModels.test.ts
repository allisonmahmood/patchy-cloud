// @effect-diagnostics globalFetch:off -- the test watches the process's own fetch, which a source would use.
import { assert, it } from "@effect/vitest";
import { NodeCryptography } from "@patchy/core";
import { Models, ModelsNetwork, ModelsSource } from "@patchy/integrations";
import * as FakeModels from "@patchy/integrations/models-fake";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { devModels } from "./devModels.js";

/**
 * Every fetch the process makes while `effect` runs, none of them sent. The spy stands in for the
 * process's fetch and is provided as Effect's `FetchHttpClient.Fetch`, whose default Effect keeps
 * from the first time it is read: provided, it is never that default, so no later test reads it.
 */
const watchingFetch = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const original = globalThis.fetch;
      const seen: string[] = [];
      const spy = (async (input: string | URL | Request) => {
        seen.push(String(input instanceof Request ? input.url : input));
        throw new Error("no request may leave");
      }) as typeof fetch;
      globalThis.fetch = spy;
      return { original, seen, spy };
    }),
    ({ seen, spy }) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, spy),
        Effect.map((value) => ({ value, seen }))
      ),
    ({ original }) =>
      Effect.sync(() => {
        globalThis.fetch = original;
      })
  );

const call = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const source = yield* ModelsSource.Source;
    const dispatch = {
      deadline: (yield* Clock.currentTimeMillis) + 30_000,
      attempt: { sent: false },
      beforeSend: Effect.succeed(Redacted.make("sk-stored-key"))
    };
    const generated = yield* Effect.exit(
      source.generate(
        { provider: "openai", model: "gpt-5-mini" },
        { input: "hello", maxOutputTokens: 16 },
        dispatch
      )
    );
    const written = yield* Effect.exit(
      source.generate(
        { provider: "anthropic", model: "claude-haiku-5-5" },
        { input: "hello", maxOutputTokens: 16 },
        dispatch
      )
    );
    const decided = yield* Effect.exit(
      source.decide(
        { provider: "openai", model: "gpt-6-luna" },
        { input: "hello", questions: { spam: { type: "yesNo", instructions: "It is spam." } } },
        dispatch
      )
    );
    // Azure OpenAI's stored credentials are its resource's name and key together.
    const onResource = {
      ...dispatch,
      beforeSend: Effect.succeed(
        Models.azureCredentials({ resource: "dev-resource", key: "stored-key" })
      )
    };
    const resourced = yield* Effect.exit(
      source.generate(
        { provider: "azure-openai", model: "dev-writer" },
        { input: "hello", maxOutputTokens: 16 },
        onResource
      )
    );
    const resourceDecided = yield* Effect.exit(
      source.decide(
        { provider: "azure-openai", model: "dev-decider" },
        { input: "hello", questions: { spam: { type: "yesNo", instructions: "It is spam." } } },
        onResource
      )
    );
    // Bedrock's stored credentials are its region and access key, AWS's documented example.
    const signed = {
      ...dispatch,
      beforeSend: Effect.succeed(
        Models.bedrockCredentials({
          region: "us-east-1",
          accessKeyId: "AKIAIOSFODNN7EXAMPLE",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
        })
      )
    };
    const conversed = yield* Effect.exit(
      source.generate(
        { provider: "bedrock", model: "anthropic.claude-3-sonnet-20240229-v1:0" },
        { input: "hello", maxOutputTokens: 16 },
        signed
      )
    );
    // OpenRouter names a model by its author and slug.
    const routed = yield* Effect.exit(
      source.generate(
        { provider: "openrouter", model: "openai/gpt-5-mini" },
        { input: "hello", maxOutputTokens: 16 },
        dispatch
      )
    );
    const routeDecided = yield* Effect.exit(
      source.decide(
        { provider: "openrouter", model: "typesafe/jev-1.14" },
        { input: "hello", questions: { spam: { type: "yesNo", instructions: "It is spam." } } },
        dispatch
      )
    );
    return {
      generated,
      written,
      decided,
      resourced,
      resourceDecided,
      conversed,
      routed,
      routeDecided,
      sent: dispatch.attempt.sent
    };
  }).pipe(
    Effect.provide(
      devModels.pipe(
        Layer.provide([
          ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
          NodeCryptography.layer
        ])
      )
    )
  );

it.effect("without the fake's address, a dev instance's model calls go nowhere", () =>
  Effect.gen(function* () {
    const { value, seen } = yield* watchingFetch(call({}));
    assert.deepStrictEqual(seen, []);
    assert.isFalse(value.sent);
    const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
      value.generated,
      value.written,
      value.decided,
      value.resourced,
      value.resourceDecided,
      value.conversed,
      value.routed,
      value.routeDecided
    ];
    for (const exit of exits) {
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) assert.include(String(exit.cause), "ModelsUnavailable");
    }
  })
);

it.effect("with an address off loopback, a dev instance doesn't start its model calls", () =>
  Effect.gen(function* () {
    const { value, seen } = yield* watchingFetch(
      Effect.exit(call({ PATCHY_DEV_MODELS_URL: "https://api.openai.com" }))
    );
    assert.deepStrictEqual(seen, []);
    assert.isTrue(Exit.isFailure(value));
  })
);

it.effect("with the fake's loopback address, a dev instance calls only that", () =>
  Effect.gen(function* () {
    const { seen } = yield* watchingFetch(call({ PATCHY_DEV_MODELS_URL: "http://127.0.0.1:9" }));
    // One request per call, each at its provider's documented path under the loopback origin,
    // Bedrock's whatever its region.
    assert.deepStrictEqual(seen, [
      "http://127.0.0.1:9/v1/responses",
      "http://127.0.0.1:9/v1/messages",
      "http://127.0.0.1:9/v1/decisions",
      "http://127.0.0.1:9/openai/v1/responses",
      "http://127.0.0.1:9/openai/v1/decisions",
      "http://127.0.0.1:9/model/anthropic.claude-3-sonnet-20240229-v1%3A0/converse",
      "http://127.0.0.1:9/api/v1/chat/completions",
      "http://127.0.0.1:9/api/alpha/decisions"
    ]);
  })
);

const encodeGateway = Schema.encodeSync(Schema.fromJsonString(ModelsNetwork.LoopbackGateway));

/** One OpenAI-compatible call at `address` from a dev instance configured by `env`. */
const compatCall = (env: Record<string, string>, address: string) =>
  Effect.gen(function* () {
    const source = yield* ModelsSource.Source;
    const dispatch = {
      deadline: (yield* Clock.currentTimeMillis) + 30_000,
      attempt: { sent: false },
      // Where it goes, as the door reads the provider's address, then the final check's key.
      destination: Effect.succeed(address),
      beforeSend: Effect.succeed(
        Models.openAiCompatibleCredentials({ address, key: "sk-stored-key" })
      )
    };
    const answered = yield* Effect.exit(
      source.generate(
        { provider: "openai-compatible", model: "juniper-notes" },
        { input: "hello", maxOutputTokens: 16 },
        dispatch
      )
    );
    return { answered, sent: dispatch.attempt.sent };
  }).pipe(
    Effect.provide(
      devModels.pipe(
        Layer.provide([
          ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
          NodeCryptography.layer
        ])
      )
    )
  );

it.live(
  "with the fake's gateway, a dev instance's OpenAI-compatible call answers through it, and no other address resolves",
  () =>
    Effect.gen(function* () {
      const fake = yield* FakeModels.start({ gateway: true });
      const env = {
        PATCHY_DEV_MODELS_URL: fake.url,
        PATCHY_DEV_MODELS_GATEWAY: encodeGateway(fake.gateway!)
      };
      const { value, seen } = yield* watchingFetch(
        compatCall(env, `https://${FakeModels.GATEWAY_HOST}/v1`)
      );
      assert.isTrue(Exit.isSuccess(value.answered), String(value.answered));
      if (Exit.isSuccess(value.answered))
        assert.deepInclude(value.answered.value, { text: 'Read 1 words, starting "hello".' });
      assert.deepStrictEqual(
        fake.entries.map((entry) => entry.path),
        ["/v1/chat/completions"]
      );
      // The gateway is dialled through the pinned dial, never the process's fetch.
      assert.deepStrictEqual(seen, []);
      // Any other name is refused as unresolved, and so is the gateway's without the variable.
      for (const [config, address] of [
        [env, "https://llm.example.com/v1"],
        [{ PATCHY_DEV_MODELS_URL: fake.url }, `https://${FakeModels.GATEWAY_HOST}/v1`]
      ] as const) {
        const refused = yield* compatCall(config, address);
        assert.isTrue(Exit.isFailure(refused.answered), address);
        if (Exit.isFailure(refused.answered))
          assert.deepInclude(
            Cause.squash(refused.answered.cause),
            { reason: "unreachable", sent: false },
            address
          );
        assert.isFalse(refused.sent, address);
      }
      assert.lengthOf(fake.entries, 1);
      // A gateway that doesn't read stops the instance's model calls.
      const unread = yield* Effect.exit(
        compatCall(
          { PATCHY_DEV_MODELS_URL: fake.url, PATCHY_DEV_MODELS_GATEWAY: "{not json" },
          `https://${FakeModels.GATEWAY_HOST}/v1`
        )
      );
      assert.isTrue(Exit.isFailure(unread));
    }).pipe(Effect.scoped)
);

it.effect(
  "with the fake running, a dev instance's Anthropic call answers from its Messages path",
  () =>
    Effect.gen(function* () {
      const fake = yield* FakeModels.start();
      const value = yield* call({ PATCHY_DEV_MODELS_URL: fake.url });
      assert.isTrue(Exit.isSuccess(value.written), String(value.written));
      if (Exit.isSuccess(value.written))
        assert.deepInclude(value.written.value, { text: 'Read 1 words, starting "hello".' });
      assert.include(
        fake.entries.map((entry) => entry.path),
        "/v1/messages"
      );
    }).pipe(Effect.scoped)
);

it.effect(
  "with the fake running, a dev instance's Azure OpenAI calls answer from its resource's paths",
  () =>
    Effect.gen(function* () {
      const fake = yield* FakeModels.start();
      const value = yield* call({ PATCHY_DEV_MODELS_URL: fake.url });
      assert.isTrue(Exit.isSuccess(value.resourced), String(value.resourced));
      if (Exit.isSuccess(value.resourced))
        assert.deepInclude(value.resourced.value, { text: 'Read 1 words, starting "hello".' });
      assert.isTrue(Exit.isSuccess(value.resourceDecided), String(value.resourceDecided));
      if (Exit.isSuccess(value.resourceDecided))
        assert.deepStrictEqual(value.resourceDecided.value.usage.outputTokens, 0);
      const azure = fake.entries.filter((entry) => entry.path.startsWith("/openai/v1/"));
      assert.deepStrictEqual(
        azure.map((entry) => entry.path),
        ["/openai/v1/responses", "/openai/v1/decisions"]
      );
      for (const entry of azure) {
        assert.include(entry.headers, "api-key");
        assert.notInclude(entry.headers, "authorization");
      }
    }).pipe(Effect.scoped)
);

it.effect(
  "with the fake running, a dev instance's Bedrock call answers from Converse, signed",
  () =>
    Effect.gen(function* () {
      const fake = yield* FakeModels.start();
      const value = yield* call({ PATCHY_DEV_MODELS_URL: fake.url });
      assert.isTrue(Exit.isSuccess(value.conversed), String(value.conversed));
      if (Exit.isSuccess(value.conversed))
        assert.deepInclude(value.conversed.value, { text: 'Read 1 words, starting "hello".' });
      const converse = fake.entries.find((entry) => entry.path.endsWith("/converse"));
      assert.strictEqual(converse?.status, 200);
      assert.includeMembers([...converse!.headers], ["authorization", "x-amz-date"]);
    }).pipe(Effect.scoped)
);

it.effect("with the fake running, a dev instance's OpenRouter calls answer from its paths", () =>
  Effect.gen(function* () {
    const fake = yield* FakeModels.start();
    const value = yield* call({ PATCHY_DEV_MODELS_URL: fake.url });
    assert.isTrue(Exit.isSuccess(value.routed), String(value.routed));
    if (Exit.isSuccess(value.routed))
      assert.deepInclude(value.routed.value, { text: 'Read 1 words, starting "hello".' });
    assert.isTrue(Exit.isSuccess(value.routeDecided), String(value.routeDecided));
    if (Exit.isSuccess(value.routeDecided))
      assert.deepStrictEqual(value.routeDecided.value.usage.outputTokens, 0);
    const routed = fake.entries.filter((entry) => entry.path.startsWith("/api/"));
    assert.deepStrictEqual(
      routed.map((entry) => entry.path),
      ["/api/v1/chat/completions", "/api/alpha/decisions"]
    );
    for (const entry of routed) {
      assert.include(entry.headers, "authorization");
      assert.notInclude(entry.headers, "http-referer");
      assert.notInclude(entry.headers, "x-title");
    }
  }).pipe(Effect.scoped)
);
