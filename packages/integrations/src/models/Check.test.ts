// @effect-diagnostics nodeBuiltinImport:off -- a loopback server that redirects, to show a check never follows one.
import { createServer } from "node:http";
import { assert, describe, it } from "@effect/vitest";
import { NodeCryptography } from "@patchy/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Check from "./Check.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/**
 * Each provider's free key check, its suggestions and its lookup of one model, through the fake
 * over the real fetch: what each reads, what a refusal says in Patchy's words by the provider's
 * documented codes, and that suggestions and lookups only advise, never failing, with nothing of
 * the key in what Patchy answers, logs or traces.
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
const azureKey = (key: string) => Models.azureCredentials({ resource: "juniper-ai", key });

describe("a provider key's check, suggestions and lookup", () => {
  it.live("checks each provider's key with one free read of its own", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* sourceAt(fake.url);
      for (const [provider, key] of [
        ["openai", Redacted.make("sk-check")],
        ["anthropic", Redacted.make("sk-ant-check")],
        ["azure-openai", azureKey("azure-check")],
        ["bedrock", bedrockKey()],
        ["openrouter", Redacted.make("sk-or-check")]
      ] as const)
        yield* source.check(provider, key);
      assert.deepStrictEqual(
        fake.entries.map((entry) => `${entry.path} ${entry.status}`),
        [
          "/v1/models 200",
          `/v1/models?limit=${Check.LISTED} 200`,
          "/openai/v1/models 200",
          "/foundation-models 200",
          "/api/v1/key 200"
        ]
      );
      // Anthropic's carries its API version, as a call does; none carries a trace.
      assert.include(fake.entries[1]!.headers, "anthropic-version");
      for (const entry of fake.entries) assert.notInclude(entry.headers, "traceparent");
    }).pipe(Effect.scoped)
  );

  it.live("suggests what each provider lists for a role, and sends nothing where none lists", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* sourceAt(fake.url);
      const openai = yield* source.models("openai", Redacted.make("sk-list"), "text");
      assert.includeMembers([...openai], ["gpt-5-mini", "gpt-6-luna"]);
      assert.include(
        yield* source.models("anthropic", Redacted.make("sk-ant-list"), "text"),
        "claude-haiku-5-5"
      );
      assert.deepStrictEqual(yield* source.models("bedrock", bedrockKey(), "text"), [
        "anthropic.claude-3-sonnet-20240229-v1:0"
      ]);
      // OpenRouter's: text models chat completions serve, and none the store's rule refuses.
      assert.deepStrictEqual(yield* source.models("openrouter", Redacted.make("sk-or"), "text"), [
        "openai/gpt-5-mini",
        "anthropic/claude-haiku-5-5"
      ]);
      assert.deepStrictEqual(
        yield* source.models("openrouter", Redacted.make("sk-or"), "decision"),
        ["typesafe/jev-1.14"]
      );
      assert.include(fake.entries.at(-2)!.path, "output_modalities=text");
      assert.include(fake.entries.at(-1)!.path, "output_modalities=decisions");
      const read = fake.entries.length;
      // Azure's deployments are the admin's own names, and OpenAI's decisions the capability
      // table's: nothing is read for either.
      assert.deepStrictEqual(yield* source.models("azure-openai", azureKey("az"), "text"), []);
      assert.deepStrictEqual(yield* source.models("openai", Redacted.make("sk"), "decision"), []);
      assert.lengthOf(fake.entries, read);
      // A list that fails suggests nothing, and fails nothing.
      assert.deepStrictEqual(
        yield* source.models("openai", Redacted.make("sk-[fake:overloaded]"), "text"),
        []
      );
    }).pipe(Effect.scoped)
  );

  it.live(
    "looks one model up where a provider can say, and answers unknown whenever it can't",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start();
        const source = yield* sourceAt(fake.url);
        const look = (provider: Models.Provider, key: string, model: string, kind = "text") =>
          source.lookup(provider, Redacted.make(key), kind === "text" ? "text" : "decision", model);
        assert.strictEqual(yield* look("openai", "sk", "gpt-5-mini"), "found");
        assert.strictEqual(yield* look("openai", "sk", "gpt-9-imagined"), "missing");
        assert.deepInclude(fake.entries.at(-1), { path: "/v1/models/gpt-9-imagined", status: 404 });
        // Anthropic's resolves an alias to the id it names.
        assert.strictEqual(yield* look("anthropic", "sk-ant", "claude-haiku-4-5"), "found");
        assert.strictEqual(yield* look("anthropic", "sk-ant", "claude-imagined"), "missing");
        // OpenRouter has no lookup by id: its whole list, a routing variant found by its model.
        assert.strictEqual(yield* look("openrouter", "sk-or", "openai/gpt-5-mini:nitro"), "found");
        assert.strictEqual(yield* look("openrouter", "sk-or", "openai/gpt-9"), "missing");
        assert.strictEqual(
          yield* look("openrouter", "sk-or", "typesafe/jev-1.14", "decision"),
          "found"
        );
        assert.notInclude(fake.entries.at(-1)!.path, "limit=");
        // A list that comes paged can't tell; nor can a refused key or an outage.
        for (const [provider, key, model] of [
          ["openrouter", "sk-or-[fake:paged]", "openai/gpt-9"],
          ["openai", "sk-[fake:key]", "gpt-9-imagined"],
          ["anthropic", "sk-ant-[fake:overloaded]", "claude-imagined"]
        ] as const)
          assert.strictEqual(yield* look(provider, key, model), "unknown", `${provider} ${key}`);
        // Bedrock's profiles and Azure's deployments aren't looked up: nothing is sent.
        const read = fake.entries.length;
        assert.strictEqual(
          yield* look("bedrock", "AKIA", "us.anthropic.claude-sonnet-5-5"),
          "unknown"
        );
        assert.strictEqual(yield* look("azure-openai", "az", "juniper-notes"), "unknown");
        assert.lengthOf(fake.entries, read);
      }).pipe(Effect.scoped)
  );

  it.live("refuses a key by its provider's documented codes, in Patchy's words", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* sourceAt(fake.url);
      const cases = [
        ["openai", Redacted.make("sk-[fake:key]"), "key", 401, "OpenAI doesn't accept this key."],
        ["openai", Redacted.make("sk-[fake:forbidden]"), "access", 403, "keep Patchy out"],
        ["openai", Redacted.make("sk-[fake:quota]"), "quota", 429, "billing, credit or spend"],
        ["openai", Redacted.make("sk-[fake:rate]"), "rate", 429, "refusing this key's"],
        [
          "openai",
          Redacted.make("sk-[fake:overloaded]"),
          "unavailable",
          503,
          "couldn't be reached"
        ],
        ["openai", Redacted.make("sk-[fake:mismatch]"), "unavailable", 200, "didn't answer as"],
        ["anthropic", Redacted.make("sk-ant-[fake:key]"), "key", 401, "Anthropic doesn't accept"],
        ["anthropic", Redacted.make("sk-ant-[fake:forbidden]"), "permission", 403, "may not list"],
        ["anthropic", Redacted.make("sk-ant-[fake:overloaded]"), "unavailable", 529, "reached"],
        ["azure-openai", azureKey("az-[fake:key]"), "key", 401, "Azure OpenAI doesn't accept"],
        ["azure-openai", azureKey("az-[fake:forbidden]"), "access", 403, "keep Patchy out"],
        ["azure-openai", azureKey("az-[fake:mismatch]"), "unavailable", 200, "didn't answer as"],
        ["bedrock", bedrockKey("AKIANOLISTEXAMPLE1"), "permission", 403, "ListFoundationModels"],
        ["openrouter", Redacted.make("sk-or-[fake:key]"), "key", 401, "OpenRouter doesn't accept"],
        ["openrouter", Redacted.make("sk-or-[fake:management]"), "management", 200, "management"],
        ["openrouter", Redacted.make("sk-or-[fake:regional]"), "region", 200, "global region"],
        ["openrouter", Redacted.make("sk-or-[fake:forbidden]"), "region", 403, "global region"]
      ] as const;
      for (const [provider, key, reason, status, words] of cases) {
        const error = refused(yield* Effect.exit(source.check(provider, key)));
        const label = `${provider} ${reason} ${status}`;
        assert.deepInclude(error, { provider, reason }, label);
        assert.strictEqual(error.upstreamStatus, status, label);
        assert.include(error.message, words, label);
      }
    }).pipe(Effect.scoped)
  );

  it.live("keeps the key a refusal echoes out of the answer, the logs and the spans", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start();
      const source = yield* sourceAt(fake.url);
      const logs: Array<string> = [];
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        }
      });
      const secret = "sk-echoed-secret-[fake:key]";
      const error = refused(
        yield* Effect.exit(
          source
            .check("openai", Redacted.make(secret))
            .pipe(
              Effect.withTracer(tracer),
              Effect.provide(
                Logger.layer(
                  [Logger.make((event) => void logs.push(JSON.stringify(event.message)))],
                  { mergeWithExisting: true }
                )
              )
            )
        )
      );
      assert.strictEqual(error.reason, "key");
      // The provider echoed it; nothing Patchy keeps or says does.
      for (const kept of [JSON.stringify(error), error.message, ...logs, JSON.stringify(spans)])
        assert.notInclude(kept, "echoed-secret");
    }).pipe(Effect.scoped)
  );

  it.effect("reads a resource or region whose name doesn't resolve as one with no address", () =>
    Effect.gen(function* () {
      const unresolvable = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: Object.assign(new Error("getaddrinfo ENOTFOUND juniper-ai.openai.azure.com"), {
                code: "ENOTFOUND"
              })
            })
          })
        )
      );
      const reading = Check.listReading(
        {
          envelope: () => undefined,
          usage: () => ({ inputTokens: null, outputTokens: null }),
          refusal: () => ({}),
          quota: () => false
        },
        (body) => body
      );
      const answer = yield* Check.read(
        unresolvable,
        "https://juniper-ai.openai.azure.com/openai/v1/models",
        Redacted.make("azure-key"),
        Wire.bearer,
        reading
      );
      assert.isTrue(answer.unresolved);
      assert.deepInclude(Check.refusalOf("azure-openai", answer, reading), { reason: "address" });
      assert.include(
        Check.refusalOf("azure-openai", answer, reading)?.message ?? "",
        "has no resource by this name"
      );
      assert.include(
        Check.refusalOf("bedrock", answer, reading)?.message ?? "",
        "no address in this region"
      );
    })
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

  it.effect(
    "with no provider to reach, refuses every check and advises nothing, sending nothing",
    () =>
      Effect.gen(function* () {
        const source = yield* Source.Source;
        const error = refused(
          yield* Effect.exit(source.check("openai", Redacted.make("sk-check")))
        );
        assert.deepInclude(error, { provider: "openai", reason: "unavailable" });
        assert.deepStrictEqual(yield* source.models("openai", Redacted.make("sk"), "text"), []);
        assert.strictEqual(
          yield* source.lookup("openai", Redacted.make("sk"), "text", "gpt-5-mini"),
          "unknown"
        );
      }).pipe(Effect.provide(Source.refusing))
  );
});
