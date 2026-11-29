/**
 * Model calls end to end: a published tier 2 action on the development executor's own workerd,
 * its callbacks through the execution process's proxy to the host's gateway, the two checks and
 * the host's queue, to the fake provider and back, and every way a call ends reaching the page's
 * call with its code, on OpenAI, Azure OpenAI and OpenRouter and, for text, on Anthropic and
 * Amazon Bedrock. The action's deadline is six seconds here, so the cut-off and the pre-send floor
 * are reached in moments.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import { build } from "esbuild";
import { CURRENT_RELEASE, WIRE_VERSION, type Manifest } from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import { signedInCookies, signSession } from "@patchy/auth/testing";
import { NodeCryptography } from "@patchy/core";
import { ConnectionStore, Models, ModelsSource } from "@patchy/integrations";
import * as FakeModels from "@patchy/integrations/models-fake";
import { ContractLimits } from "@patchy/limits";
import { MutationTransaction } from "@patchy/runtime";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { answer, publish, send, server } from "./test/server.js";

const origin = "https://patchy.example";
const deadline = 6_000;

/** The server's model attempt records, in the order its event sink writes them. */
const attempts: Array<Record<string, unknown>> = [];
/** The console the server's event sink writes each event to, keeping its model attempt records. */
const listening: Console.Console = {
  ...globalThis.console,
  log: (...args: ReadonlyArray<unknown>) => {
    const [line] = args;
    if (typeof line === "string" && line.startsWith("{") && line.includes('"type":"model"'))
      attempts.push(JSON.parse(line) as Record<string, unknown>);
    globalThis.console.log(...args);
  }
};

/** The fake provider for a suite, and the server sending its model calls there. */
class Provider extends Context.Service<Provider, FakeModels.Fake>()("test/ModelCalls/Provider") {}
const suiteWith = (limits: Readonly<Record<string, number>>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const provider = yield* Provider;
      return server(
        {
          NODE_ENV: "development",
          PATCHY_LIMITS_JSON: JSON.stringify(limits),
          // Each case publishes its own patch, more than the ten a minute one person may make.
          PATCHY_PATCH_CREATE_RATE_LIMIT_PER_MINUTE: "100"
        },
        undefined,
        undefined,
        ModelsSource.layerAt(provider.url, () =>
          provider.gateway === undefined ? [] : [provider.gateway]
        )
      );
    })
  ).pipe(
    Layer.provide(Layer.succeed(Console.Console, listening)),
    Layer.provideMerge(Layer.effect(Provider, FakeModels.start({ gateway: true }))),
    Layer.provide(Layer.succeed(ContractLimits.overrides, { "tier2.action.deadline": deadline })),
    Layer.provide([FetchHttpClient.layer, NodeFileSystem.layer]),
    Layer.provideMerge(NodeCryptography.layer)
  );
// One model-calling action per person, so a second is refused its move into the pool.
const suite = suiteWith({ "tier2.models.viewer": 1 });
// One model call at a time in the execution task, so a second is refused at its proxy.
const permitSuite = suiteWith({ "models.execution.inFlight": 1 });

/** One action asks a role: `decide`, `generate` for text, or `typed`, after waiting `waitMs`. */
const guest = Effect.promise(async () => {
  const built = await build({
    stdin: {
      contents: `import { action, createGuest, mutation, t } from "patchy/server";
const questions = {
  team: { type: "choice", instructions: "Which team handles it?",
    options: { billing: "Charges and refunds", technical: "Bugs and outages" } },
  urgency: { type: "scale", instructions: "How urgent is it?", levels: ["low", "medium", "high"] },
  spam: { type: "yesNo", instructions: "It is spam." }
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** One call of a kind: a decision, a short text, or a typed text. */
const one = (ctx, call, input) =>
  call === "decide"
    ? ctx.connections.triage.decide({ input, questions })
    : call === "typed"
      ? ctx.connections.writer.generate({
          instructions: "Plan the reply.", input, maxOutputTokens: 200,
          output: t.object({ team: t.enum(["billing", "technical"]), reply: t.text() })
        })
      : ctx.connections.writer.generate({ instructions: "Summarise it.", input, maxOutputTokens: 60 });
/** A decision and a text held open at the provider, as a handler's other calls still waiting. */
const held = (ctx) => [
  ctx.connections.triage.decide({ input: "[fake:hang]", questions }),
  ctx.connections.writer.generate({ input: "[fake:hang]", maxOutputTokens: 60 })
];
/**
 * Waits for the test's signal, a row of the patch's own table that it writes once it has seen
 * this action's open calls held at the fake.
 */
const signalled = async (ctx, key) => {
  for (let tries = 0; tries < 500; tries++) {
    const { rows } = await ctx.tables.signals.list({ limit: 100 });
    if (rows.some((row) => row.signal === key)) return;
    await sleep(10);
  }
  throw new Error("No signal came for " + key + ".");
};
const go = mutation({ args: { key: t.text() }, result: t.json(),
  handler: async (ctx, args) => {
    await ctx.tables.signals.insert({ signal: args.key });
    return null;
  } });
const ask = action({
  args: { call: t.text(), input: t.text(), waitMs: t.integer(), key: t.text() }, result: t.json(),
  handler: async (ctx, args) => {
    const started = Date.now();
    if (args.call === "quick") return { quick: true };
    // Two calls: the first held at the provider with the task's one model permit, then, once the
    // test has seen it there, the second, which the task's proxy refuses.
    if (args.call === "pair") {
      const first = ctx.connections.writer.generate({ input: "[fake:hang]", maxOutputTokens: 60 });
      await signalled(ctx, args.key);
      return await Promise.all([
        first,
        ctx.connections.writer.generate({ input: args.input, maxOutputTokens: 60 })
      ]);
    }
    // As Request triage does: calls awaited together, one ending as asked while the other two
    // are held at the provider, and the handler rethrowing its refusal. The one that ends is
    // made once the test has seen the other two held, and no sooner than waitMs into the call.
    if (args.call.startsWith("together:")) {
      const open = held(ctx);
      await signalled(ctx, args.key);
      await sleep(Math.max(0, started + args.waitMs - Date.now()));
      return await Promise.all([one(ctx, args.call.slice("together:".length), args.input), ...open]);
    }
    // Calls it never awaits, held at the provider when the handler returns.
    if (args.call === "abandon") {
      held(ctx).forEach((call) => call.catch(() => null));
      await signalled(ctx, args.key);
      return { returned: true };
    }
    // Calls held at the provider when the handler fails for a reason of its own.
    if (args.call === "own failure") {
      held(ctx).forEach((call) => call.catch(() => null));
      await signalled(ctx, args.key);
      throw new Error("The handler's own failure.");
    }
    // A call answered, then a wait past the action's own deadline.
    if (args.call === "overstay") {
      await one(ctx, "generate", "A quick answer.");
      await sleep(args.waitMs);
      return { late: true };
    }
    if (args.call === "oversized")
      return await ctx.connections.writer.generate({
        input: "x".repeat(1_100_000), maxOutputTokens: 60
      });
    // Both roles' calls past the cap, refused in the same words; the text call's is relayed.
    if (args.call === "twins") {
      await ctx.connections.triage.decide({ input: "x".repeat(1_100_000), questions }).catch(() => null);
      return await ctx.connections.writer.generate({
        input: "x".repeat(1_100_000), maxOutputTokens: 60
      });
    }
    if (args.waitMs > 0) await sleep(args.waitMs);
    return await one(ctx, args.call, args.input);
  }
});
export default createGuest({ demo: { ask, go } }, [], {}, [], [], [], [], { triage: "decision", writer: "text" });`,
      resolveDir: new URL("../../../packages/patchy", import.meta.url).pathname,
      sourcefile: "model-calls-fixture.ts"
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    conditions: ["development"]
  });
  return built.outputFiles[0]!.text;
});

/**
 * An OpenAI key of the company's, a decision role and a text role on it, and a patch calling both
 * as `triage` and `writer`; each case gets its own, by `name`. With `writer` Anthropic or Bedrock,
 * the text role is on that provider's key instead, and with Azure OpenAI both roles are on a
 * resource's deployments, and with OpenRouter both are on an OpenRouter key.
 */
const published = Effect.fn("test.published")(function* (
  name: string,
  writer:
    | "openai"
    | "anthropic"
    | "azure-openai"
    | "bedrock"
    | "openrouter"
    | "openai-compatible" = "openai"
) {
  // The server's own store: its layer doesn't name it among what it provides.
  const store = Option.getOrThrow(yield* Effect.serviceOption(ConnectionStore.ConnectionStore));
  const who = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
  const provider = yield* store.connectProvider({
    ...who,
    provider: "openai",
    handle: `${name}-key`,
    credentials: Redacted.make("sk-fake-provider-key")
  });
  const anthropic =
    writer === "anthropic"
      ? yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          handle: `${name}-claude`,
          credentials: Redacted.make("sk-ant-fake-provider-key")
        })
      : undefined;
  const azure =
    writer === "azure-openai"
      ? yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          handle: `${name}-azure`,
          credentials: Models.azureCredentials({
            resource: "juniper-ai",
            key: "fake-azure-resource-key"
          })
        })
      : undefined;
  // AWS's documented example access key, in a region of its own.
  const bedrock =
    writer === "bedrock"
      ? yield* store.connectProvider({
          ...who,
          provider: "bedrock",
          handle: `${name}-aws`,
          credentials: Models.bedrockCredentials({
            region: "eu-west-1",
            accessKeyId: "AKIAIOSFODNN7EXAMPLE",
            secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
          })
        })
      : undefined;
  const router =
    writer === "openrouter"
      ? yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          handle: `${name}-router`,
          credentials: Redacted.make("sk-or-v1-fake-provider-key")
        })
      : undefined;
  // The fake's gateway, at the address an admin would type for it.
  const gateway =
    writer === "openai-compatible"
      ? yield* store.connectProvider({
          ...who,
          provider: "openai-compatible",
          handle: `${name}-gateway`,
          credentials: Models.openAiCompatibleCredentials({
            address: `https://${FakeModels.GATEWAY_HOST}/v1`,
            key: "sk-fake-gateway-key"
          })
        })
      : undefined;
  const role = (handle: string, kind: "decision" | "text", model: string, providerId: string) =>
    store.createRole({ ...who, handle, kind, description: "", providerId, model });
  const triage =
    azure !== undefined
      ? yield* role(`${name}-triage`, "decision", "juniper-decider", azure.id)
      : router !== undefined
        ? yield* role(`${name}-triage`, "decision", "typesafe/jev-1.14", router.id)
        : yield* role(`${name}-triage`, "decision", "gpt-6-luna", provider.id);
  const text =
    anthropic !== undefined
      ? yield* role(`${name}-writer`, "text", "claude-haiku-5-5", anthropic.id)
      : azure !== undefined
        ? yield* role(`${name}-writer`, "text", "juniper-writer", azure.id)
        : bedrock !== undefined
          ? yield* role(
              `${name}-writer`,
              "text",
              "anthropic.claude-3-sonnet-20240229-v1:0",
              bedrock.id
            )
          : router !== undefined
            ? yield* role(`${name}-writer`, "text", "openai/gpt-5-mini", router.id)
            : gateway !== undefined
              ? yield* role(`${name}-writer`, "text", "juniper-notes", gateway.id)
              : yield* role(`${name}-writer`, "text", "gpt-5-mini", provider.id);
  const declared = (connection: ConnectionStore.ModelsConnection) => ({
    kind: "models" as const,
    handle: connection.handle,
    id: connection.id,
    revision: connection.metadataRevision
  });
  const manifest: typeof Manifest.Type = {
    manifestVersion: 1,
    release: CURRENT_RELEASE,
    tier: 2,
    tables: {
      signals: {
        description: "What the test signals an action to go on with.",
        columns: { signal: { kind: "text" } },
        indexes: {}
      }
    },
    files: {},
    uses: { triage: declared(triage), writer: declared(text) },
    handlers: {
      "demo.ask": {
        kind: "action",
        args: {
          call: { kind: "text" },
          input: { kind: "text" },
          waitMs: { kind: "integer" },
          key: { kind: "text" }
        },
        result: { kind: "json" }
      },
      "demo.go": { kind: "mutation", args: { key: { kind: "text" } }, result: { kind: "json" } }
    }
  };
  const response = yield* publish(DEV_SEED.token, {
    html: "<!doctype html><html><body><h1>Triage</h1></body></html>",
    server: yield* guest,
    manifest
  });
  assert.strictEqual(response.status, 201);
  return (yield* response.json) as { readonly patchId: string; readonly versionId: string };
});

interface Person {
  readonly userId: string;
  readonly clerkUserId: string;
  readonly email: string;
}
const seeded: Person = {
  userId: DEV_SEED.userId,
  clerkUserId: DEV_SEED.clerkUserId,
  email: DEV_SEED.email
};
/** Another member of the seeded company, by number. */
const member = Effect.fn("test.member")(function* (number: number) {
  const sql = yield* SqlClient.SqlClient;
  const person: Person = {
    userId: `usr_models_${number}`,
    clerkUserId: `user_models_${number}`,
    email: `member${number}@models.example`
  };
  yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
    VALUES (${person.userId}, ${person.clerkUserId}, ${DEV_SEED.companyId}, ${person.email},
      ${`Member ${number}`}, 'member')`;
  return person;
});

/**
 * The page's call of a handler, as a person, the seeded one unless named, and its answer; a
 * mutation's carries the key a page mints for it.
 */
const callHandler = (
  patch: { readonly patchId: string; readonly versionId: string },
  handler: string,
  args: Readonly<Record<string, unknown>>,
  person: Person = seeded,
  mutationKey?: string
) =>
  Effect.flatMap(
    send(
      HttpClientRequest.post("/api/runtime/call").pipe(
        HttpClientRequest.setHeaders({
          origin,
          cookie: signedInCookies(
            signSession({ sub: person.clerkUserId, email: person.email, azp: origin })
          ),
          "x-patchy-wire": String(WIRE_VERSION),
          "x-patchy-principal": JSON.stringify({ userId: person.userId })
        }),
        HttpClientRequest.bodyJsonUnsafe({
          patchId: patch.patchId,
          versionId: patch.versionId,
          wire: WIRE_VERSION,
          principal: { userId: person.userId },
          op: "server.call",
          args: { handler, args, ...(mutationKey === undefined ? {} : { mutationKey }) }
        })
      )
    ),
    answer
  );

/** A call's kind: a decision, a short text, or a typed text. */
type Kind = "decide" | "generate" | "typed";
/**
 * Every way a call can end that a page sees, each as one call of a kind with an input that asks
 * the fake for it, after waiting a while, and the refusal the page gets.
 */
const ends: ReadonlyArray<readonly [string, Kind, string, number, unknown]> = [
  [
    "cut off",
    "generate",
    "[fake:hang]",
    0,
    {
      code: "timeout",
      limitId: "models.cutoff",
      details: { sent: true },
      operation: "models.generate"
    }
  ],
  [
    "too late to send",
    "generate",
    "late",
    deadline - 1_800,
    {
      code: "timeout",
      limitId: "models.send.floor",
      details: { sent: false },
      operation: "models.generate"
    }
  ],
  [
    "rate limited",
    "generate",
    "[fake:rate]",
    0,
    {
      code: "source_rate_limited",
      retryAfter: 7,
      details: { sent: true, limit: "requests" },
      operation: "models.generate"
    }
  ],
  [
    "out of credit",
    "decide",
    "[fake:quota]",
    0,
    {
      code: "source_rate_limited",
      details: { sent: true, limit: "quota" },
      operation: "models.decide"
    }
  ],
  [
    "refused",
    "generate",
    "[fake:refuse]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.generate" }
  ],
  [
    "truncated",
    "generate",
    "[fake:truncate]",
    0,
    {
      code: "output_truncated",
      details: { sent: true, maxOutputTokens: 60 },
      operation: "models.generate"
    }
  ],
  [
    "the wrong shape",
    "typed",
    "[fake:mismatch]",
    0,
    { code: "shape_mismatch", details: { sent: true }, operation: "models.generate" }
  ],
  [
    "the provider failing",
    "generate",
    "[fake:overloaded]",
    0,
    {
      code: "source_unavailable",
      retryAfter: 2,
      details: { sent: true, reason: "provider", upstreamStatus: 503 },
      operation: "models.generate"
    }
  ],
  [
    "too large an answer",
    "decide",
    "[fake:huge]",
    0,
    {
      code: "too_large",
      limitId: "models.answer.bytes",
      details: { sent: true },
      operation: "models.decide"
    }
  ],
  [
    "an invalid request",
    "generate",
    "[fake:invalid]",
    0,
    {
      code: "invalid_request",
      details: { sent: true, reason: "provider", upstreamStatus: 400 },
      operation: "models.generate"
    }
  ]
];
/**
 * Every way a text call on Anthropic can end that a page sees, asked of the fake in Anthropic's
 * own shapes: OpenAI's endings for text, with out of credit its spend cap, too large an answer a
 * text's, and the provider failing its 529, which advises no retry.
 */
const anthropicEnds: ReadonlyArray<readonly [string, Kind, string, number, unknown]> = [
  ...ends.filter(
    ([name, call]) =>
      call !== "decide" && name !== "the provider failing" && name !== "out of credit"
  ),
  [
    "out of credit",
    "generate",
    "[fake:quota]",
    0,
    {
      code: "source_rate_limited",
      details: { sent: true, limit: "quota" },
      operation: "models.generate"
    }
  ],
  [
    "the provider failing",
    "generate",
    "[fake:overloaded]",
    0,
    {
      code: "source_unavailable",
      details: { sent: true, reason: "provider", upstreamStatus: 529 },
      operation: "models.generate"
    }
  ],
  [
    "too large an answer",
    "generate",
    "[fake:huge]",
    0,
    {
      code: "too_large",
      limitId: "models.answer.bytes",
      details: { sent: true },
      operation: "models.generate"
    }
  ]
];

/**
 * Every way a call on Azure OpenAI can end that a page sees, asked of the fake in Azure's own
 * shapes: OpenAI's endings for text but out of credit, which Azure's pages give no refusal for, its
 * rate limit waited out by `retry-after-ms`, an input its guardrails blocked, the provider failing
 * its 503, which advises no retry, too large an answer, and a decision's own.
 */
const azureEnds: ReadonlyArray<readonly [string, Kind, string, number, unknown]> = [
  ...ends.filter(
    ([name, call]) =>
      call !== "decide" && name !== "the provider failing" && name !== "out of credit"
  ),
  [
    "blocked by its guardrails",
    "generate",
    "[fake:blocked]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.generate" }
  ],
  [
    "stopped by its guardrails",
    "generate",
    "[fake:filter]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.generate" }
  ],
  [
    "the provider failing",
    "generate",
    "[fake:overloaded]",
    0,
    {
      code: "source_unavailable",
      details: { sent: true, reason: "provider", upstreamStatus: 503 },
      operation: "models.generate"
    }
  ],
  [
    "too large an answer",
    "generate",
    "[fake:huge]",
    0,
    {
      code: "too_large",
      limitId: "models.answer.bytes",
      details: { sent: true },
      operation: "models.generate"
    }
  ],
  [
    "a decision blocked by its guardrails",
    "decide",
    "[fake:blocked]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.decide" }
  ],
  [
    "a decision rate limited",
    "decide",
    "[fake:rate]",
    0,
    {
      code: "source_rate_limited",
      retryAfter: 7,
      details: { sent: true, limit: "requests" },
      operation: "models.decide"
    }
  ],
  [
    "too large a decision",
    "decide",
    "[fake:huge]",
    0,
    {
      code: "too_large",
      limitId: "models.answer.bytes",
      details: { sent: true },
      operation: "models.decide"
    }
  ]
];

/**
 * Every way a text call on Bedrock can end that a page sees, asked of the fake in Bedrock's own
 * shapes: OpenAI's endings for text, with a throttle that says nothing of when to retry, as
 * Bedrock's documentation gives none, a guardrail's refusal and the content filter's, the key
 * refused, the service unavailable, and too large an answer a text's. Bedrock documents no
 * credit or spend refusal.
 */
const bedrockEnds: ReadonlyArray<readonly [string, Kind, string, number, unknown]> = [
  ...ends.filter(
    ([name, call]) =>
      call !== "decide" &&
      name !== "the provider failing" &&
      name !== "out of credit" &&
      name !== "rate limited"
  ),
  [
    "rate limited",
    "generate",
    "[fake:rate]",
    0,
    {
      code: "source_rate_limited",
      details: { sent: true, limit: "requests" },
      operation: "models.generate"
    }
  ],
  [
    "filtered",
    "generate",
    "[fake:filter]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.generate" }
  ],
  [
    "the key refused",
    "generate",
    "[fake:key]",
    0,
    {
      code: "source_unavailable",
      details: { sent: true, reason: "key", upstreamStatus: 403 },
      operation: "models.generate"
    }
  ],
  [
    "the provider failing",
    "generate",
    "[fake:overloaded]",
    0,
    {
      code: "source_unavailable",
      details: { sent: true, reason: "provider", upstreamStatus: 503 },
      operation: "models.generate"
    }
  ],
  [
    "too large an answer",
    "generate",
    "[fake:huge]",
    0,
    {
      code: "too_large",
      limitId: "models.answer.bytes",
      details: { sent: true },
      operation: "models.generate"
    }
  ]
];

/**
 * Every way a call on OpenRouter can end that a page sees, asked of the fake in OpenRouter's own
 * shapes: OpenAI's endings, out of credit its 402, and OpenRouter's own: a filter beside the model
 * declining the input, a guardrail's spent budget, the in-flight spending budget waited out by
 * `Retry-After`, a guardrail's check on the key, and a decision's own.
 */
const routerEnds: ReadonlyArray<readonly [string, Kind, string, number, unknown]> = [
  ...ends,
  [
    "stopped by a filter",
    "generate",
    "[fake:filter]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.generate" }
  ],
  [
    "blocked by a content policy",
    "generate",
    "[fake:blocked]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.generate" }
  ],
  [
    "a spent budget",
    "generate",
    "[fake:budget]",
    0,
    {
      code: "source_rate_limited",
      details: { sent: true, limit: "quota" },
      operation: "models.generate"
    }
  ],
  [
    "the in-flight budget",
    "generate",
    "[fake:inflight]",
    0,
    {
      code: "source_rate_limited",
      retryAfter: 3,
      details: { sent: true, limit: "requests" },
      operation: "models.generate"
    }
  ],
  [
    "a guardrail on the key",
    "generate",
    "[fake:guardrail]",
    0,
    {
      code: "source_unavailable",
      details: { sent: true, reason: "policy", upstreamStatus: 403 },
      operation: "models.generate"
    }
  ],
  [
    "a decision rate limited",
    "decide",
    "[fake:rate]",
    0,
    {
      code: "source_rate_limited",
      retryAfter: 7,
      details: { sent: true, limit: "requests" },
      operation: "models.decide"
    }
  ],
  [
    "a decision blocked by a content policy",
    "decide",
    "[fake:blocked]",
    0,
    { code: "model_refused", details: { sent: true }, operation: "models.decide" }
  ],
  [
    "a decision against a guardrail on the key",
    "decide",
    "[fake:guardrail]",
    0,
    {
      code: "source_unavailable",
      details: { sent: true, reason: "policy", upstreamStatus: 403 },
      operation: "models.decide"
    }
  ]
];

/** The action's model calls as its journal holds them, latest invocation of `patchId` first. */
const journaled = Effect.fn("test.journaled")(function* (patchId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [latest] = yield* sql<{ readonly invocation_id: string }>`
    SELECT invocation_id FROM runtime_calls
    WHERE patch_id = ${patchId} AND op LIKE 'models.%' ORDER BY at DESC, id DESC LIMIT 1`;
  if (latest === undefined) return [];
  return yield* sql<{ readonly outcome: string; readonly outcome_code: string | null }>`
    SELECT outcome, outcome_code FROM runtime_calls
    WHERE invocation_id = ${latest.invocation_id} AND op LIKE 'models.%'`;
});

/**
 * The fake's held requests since entry `from`, once their callers have closed them: calls sent
 * and left unanswered. Gives up waiting after two seconds and returns them as they are.
 */
const closedHeld = Effect.fn("test.closedHeld")(function* (from: number) {
  const provider = yield* Provider;
  const held = () => provider.entries.slice(from).filter((entry) => entry.mode === "hang");
  for (let tries = 0; tries < 100 && !held().every((entry) => entry.closedEarly); tries++)
    yield* Effect.sleep(20);
  return held();
});
/** The attempt records of `patchId`'s model calls written since record `from`. */
const recordsSince = (patchId: string, from: number) =>
  attempts.slice(from).filter((record) => record.patchId === patchId);
/**
 * The `count` calls an action left open: each held at the fake until its caller closed it
 * unanswered, recorded as interrupted after it was sent, so none reached its own cut-off, and
 * journaled unknown.
 */
const leftOpen = Effect.fn("test.leftOpen")(function* (
  patchId: string,
  since: { readonly entries: number; readonly records: number },
  count: number,
  name: string
) {
  const held = yield* closedHeld(since.entries);
  assert.strictEqual(held.length, count, name);
  assert.isTrue(
    held.every((entry) => entry.closedEarly),
    `${name}: every call left open was closed unanswered`
  );
  const interrupted = () =>
    recordsSince(patchId, since.records).filter((record) => record.outcome === "interrupted");
  for (let tries = 0; tries < 100 && interrupted().length < count; tries++) yield* Effect.sleep(20);
  assert.deepStrictEqual(
    interrupted().map((record) => [record.outcome, record.sent, record.code]),
    Array.from({ length: count }, () => ["interrupted", true, undefined]),
    name
  );
  const rows = yield* journaled(patchId);
  assert.isAtLeast(rows.filter((row) => row.outcome === "unknown").length, count, name);
  return rows;
});

type Patch = { readonly patchId: string; readonly versionId: string };
type Call =
  | Kind
  | `together:${Kind}`
  | "quick"
  | "pair"
  | "oversized"
  | "twins"
  | "abandon"
  | "own failure"
  | "overstay";
/** The page's call of the action, as a person, the seeded one unless named, and its answer. */
const ask = (patch: Patch, call: Call, input: string, waitMs = 0, person: Person = seeded) =>
  callHandler(patch, "demo.ask", { call, input, waitMs, key: "" }, person);
let signals = 0;
/**
 * The page's call of the action, signalled to go on once `held` of its calls are held at the
 * fake: its handler waits for the signal before it fails, returns or makes its next call, so
 * every call it leaves open is still waiting on its answer when the action ends. Says where the
 * fake's entries and the attempt records stood before it.
 */
const askOnceHeld = Effect.fn("test.askOnceHeld")(function* (
  patch: Patch,
  call: Call,
  input: string,
  held: number,
  waitMs = 0
) {
  const provider = yield* Provider;
  const since = { entries: provider.entries.length, records: attempts.length };
  const key = `go-${++signals}`;
  const asked = yield* Effect.forkChild(
    callHandler(patch, "demo.ask", { call, input, waitMs, key })
  );
  const holding = () =>
    provider.entries
      .slice(since.entries)
      .filter((entry) => entry.mode === "hang" && entry.durationMs === undefined).length;
  for (let tries = 0; tries < 500 && holding() < held; tries++) yield* Effect.sleep(10);
  assert.strictEqual(holding(), held, `${call}: its calls held at the fake before it goes on`);
  const went = yield* callHandler(
    patch,
    "demo.go",
    { key },
    seeded,
    yield* MutationTransaction.mint
  );
  assert.strictEqual(went.status, 200, JSON.stringify(went.body));
  return { answer: yield* Fiber.join(asked), since };
});
/** One patch for every ending's case beside open calls, published as the first needs it. */
let togetherPatch: Patch | undefined;
const together = Effect.suspend(() =>
  togetherPatch === undefined
    ? Effect.tap(published("together"), (patch) =>
        Effect.sync(() => {
          togetherPatch = patch;
        })
      )
    : Effect.succeed(togetherPatch)
);
/** A refusal's words without the operation it names. */
const withoutOperation = (value: unknown) =>
  Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([key]) => key !== "operation")
  );
/** What a refusal says to the page: its code, limit, retry advice, details and operation. */
const refusal = (body: unknown) => {
  const { code, limitId, retryAfter, details, operation } = body as Record<string, unknown>;
  return JSON.parse(JSON.stringify({ code, limitId, retryAfter, details, operation })) as unknown;
};

/**
 * Runs `effect` with a proxy named at a port nothing listens on, in both spellings Bun reads.
 * Bun's fetch would hand even a loopback request to it unless loopback is exempt, as the Bun
 * lane's setup and the dev runner make it; Node's fetch reads no proxy from the environment.
 */
const behindDeadProxy = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      // oxlint-disable-next-line no-restricted-properties -- sets the proxy Bun's fetch reads; reads no setting.
      const env = process.env;
      const before = { HTTP_PROXY: env.HTTP_PROXY, http_proxy: env.http_proxy };
      env.HTTP_PROXY = env.http_proxy = "http://127.0.0.1:9";
      return { env, before };
    }),
    () => effect,
    ({ env, before }) =>
      Effect.sync(() => {
        for (const [name, value] of Object.entries(before))
          if (value === undefined) delete env[name];
          else env[name] = value;
      })
  );

it.layer(suite, { excludeTestServices: true, timeout: "120 seconds" })(
  "model calls end to end",
  (it) => {
    it.effect.runIf(process.versions.bun !== undefined)(
      "reaches the fake on loopback with a proxy named that nothing answers",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("proxied");
          const text = yield* behindDeadProxy(
            ask(patch, "generate", "The printer on floor two is out of toner")
          );
          assert.strictEqual(text.status, 200);
          assert.deepInclude((text.body as { value: unknown }).value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
        }),
      60_000
    );
    it.effect(
      "answers a decision, a short text and a typed value from the fake provider",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("answers");
          const decided = yield* ask(
            patch,
            "decide",
            "I was charged twice, please refund me today"
          );
          assert.strictEqual(decided.status, 200);
          const { value } = decided.body as {
            readonly value: {
              readonly answers: Readonly<
                Record<string, { readonly choice?: string; readonly level?: string } | null>
              >;
              readonly usage: { readonly outputTokens: number };
            };
          };
          assert.strictEqual(value.answers.team?.choice, "billing");
          assert.strictEqual(value.answers.urgency?.level, "medium");
          // A decision's output tokens are free and count 0.
          assert.strictEqual(value.usage.outputTokens, 0);
          const text = yield* ask(patch, "generate", "The printer on floor two is out of toner");
          assert.deepInclude((text.body as { value: unknown }).value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
          const typed = yield* ask(patch, "typed", "Refund the double charge on my card");
          assert.deepInclude((typed.body as { value: unknown }).value, {
            value: { team: "billing", reply: "refund the double charge on my" }
          });
          // A refused question answers null while the others answer.
          const refusedQuestion = yield* ask(patch, "decide", "Bugs everywhere [fake:refuse]");
          const answers = (refusedQuestion.body as { value: { answers: Record<string, unknown> } })
            .value.answers;
          assert.deepStrictEqual(
            Object.values(answers).map((answer) => answer === null),
            [false, false, true]
          );
          // The provider saw only what Patchy sends: the selected key, nothing to keep or trace.
          const provider = yield* Provider;
          for (const entry of provider.entries) {
            assert.notInclude(entry.headers, "traceparent");
            assert.notInclude(entry.headers, "openai-organization");
            assert.notInclude(entry.bodyKeys, "store");
            assert.notInclude(entry.bodyKeys, "tools");
            assert.notInclude(entry.bodyKeys, "previous_response_id");
          }
        }),
      60_000
    );

    it.effect(
      "follows a remap from the next call with no new version, and refuses while paused",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("remap");
          const store = Option.getOrThrow(
            yield* Effect.serviceOption(ConnectionStore.ConnectionStore)
          );
          const who = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
          const writer = (yield* store.list(who.companyId)).find(
            (row) => row.handle === "remap-writer"
          )!;
          const provider = yield* Provider;
          /**
           * One text call's answer, the provider and model its attempt names, and the requests
           * that reached the fake for it: each endpoint with the model on the wire.
           */
          const called = Effect.fn(function* () {
            const from = attempts.length;
            const sent = provider.entries.length;
            const answered = yield* ask(patch, "generate", "The printer on floor two is out");
            const [record] = recordsSince(patch.patchId, from);
            return {
              answered,
              reached: provider.entries.slice(sent).map((entry) => [entry.path, entry.model]),
              mapped: [record?.provider, record?.model]
            };
          });
          const before = yield* called();
          assert.strictEqual(before.answered.status, 200);
          assert.deepStrictEqual(before.mapped, ["openai", "gpt-5-mini"]);
          assert.deepStrictEqual(before.reached, [["/v1/responses", "gpt-5-mini"]]);

          // An admin moves the role to another provider: the published version, generated and
          // stamped before, calls it there from its next call.
          const claude = yield* store.connectProvider({
            ...who,
            provider: "anthropic",
            handle: "remap-claude",
            credentials: Redacted.make("sk-ant-fake-provider-key")
          });
          yield* store.changeModels({
            ...who,
            id: writer.id,
            change: { kind: "remap", providerId: claude.id, model: "claude-haiku-5-5" }
          });
          const moved = yield* called();
          assert.strictEqual(moved.answered.status, 200);
          assert.deepStrictEqual(moved.mapped, ["anthropic", "claude-haiku-5-5"]);
          assert.deepStrictEqual(moved.reached, [["/v1/messages", "claude-haiku-5-5"]]);

          // Paused, its provider or itself, it is refused before anything is sent, as any paused
          // connection's call is, and answers again once resumed.
          for (const id of [claude.id, writer.id]) {
            yield* store.changeModels({ ...who, id, change: { kind: "pause" } });
            const paused = yield* called();
            assert.deepInclude(refusal(paused.answered.body) as object, {
              code: "access_denied",
              details: { sent: false }
            });
            assert.deepStrictEqual(paused.reached, []);
            // A provider resumes on a passing check of its key, as the Models page asks one; a
            // role as it is.
            const key = id === claude.id ? yield* store.providerKey(who.companyId, id) : undefined;
            yield* store.changeModels({
              ...who,
              id,
              change: {
                kind: "resume",
                ...(key === undefined
                  ? {}
                  : { checked: { revision: key.credentialRevision, startedAt: key.startedAt } })
              }
            });
            const resumed = yield* called();
            assert.strictEqual(resumed.answered.status, 200);
            assert.deepStrictEqual(resumed.reached, [["/v1/messages", "claude-haiku-5-5"]]);
          }
        }),
      60_000
    );

    it.effect(
      "hands the page every way a call ends, with its code and whether anything was sent",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("ends");
          for (const [name, call, input, waitMs, expected] of ends) {
            const ended = yield* ask(patch, call, input, waitMs);
            assert.notStrictEqual(ended.status, 200, name);
            assert.deepStrictEqual(refusal(ended.body), expected, name);
          }
        }),
      90_000
    );

    it.effect(
      "answers a short text and a typed value on Anthropic, sending only the selected key",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("claude", "anthropic");
          const provider = yield* Provider;
          const from = provider.entries.length;
          const text = yield* ask(patch, "generate", "The printer on floor two is out of toner");
          assert.deepInclude((text.body as { value: unknown }).value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
          const typed = yield* ask(patch, "typed", "Refund the double charge on my card");
          assert.deepInclude((typed.body as { value: unknown }).value, {
            value: { team: "billing", reply: "refund the double charge on my" }
          });
          const sent = provider.entries.slice(from);
          assert.deepStrictEqual(
            sent.map((entry) => [entry.path, entry.status]),
            [
              ["/v1/messages", 200],
              ["/v1/messages", 200]
            ]
          );
          for (const entry of sent) {
            assert.deepStrictEqual(
              entry.headers.filter((name) => name.startsWith("anthropic-") || name === "x-api-key"),
              ["anthropic-version"]
            );
            assert.notInclude(entry.headers, "traceparent");
            for (const key of [
              "tools",
              "tool_choice",
              "metadata",
              "fallbacks",
              "thread",
              "diagnostics"
            ])
              assert.notInclude(entry.bodyKeys, key);
          }
          // Each attempt names its provider type, never what was sent or answered.
          const records = attempts.filter((record) => record.patchId === patch.patchId);
          assert.deepStrictEqual(
            records.map((record) => [record.provider, record.model, record.outcome]),
            [
              ["anthropic", "claude-haiku-5-5", "success"],
              ["anthropic", "claude-haiku-5-5", "success"]
            ]
          );
          assert.notInclude(JSON.stringify(records), "toner");
          assert.notInclude(JSON.stringify(records), "fake-thinking-signature");
        }),
      60_000
    );

    it.effect(
      "hands the page every way a text call on Anthropic ends, with its code and whether anything was sent",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("claude-ends", "anthropic");
          for (const [name, call, input, waitMs, expected] of anthropicEnds) {
            const ended = yield* ask(patch, call, input, waitMs);
            assert.notStrictEqual(ended.status, 200, name);
            assert.deepStrictEqual(refusal(ended.body), expected, name);
          }
          // Busy: the person's one place in the model pool is held by a slow call of their own.
          const provider = yield* Provider;
          const holding = yield* ask(patch, "generate", "[fake:delay=2500]").pipe(Effect.forkChild);
          while (provider.open() === 0) yield* Effect.sleep(10);
          const refused = yield* ask(patch, "generate", "second");
          assert.deepInclude(refusal(refused.body) as object, {
            code: "busy",
            limitId: "tier2.models.viewer",
            details: { sent: false },
            operation: "models.generate"
          });
          assert.strictEqual((yield* Fiber.join(holding)).status, 200);
        }),
      90_000
    );

    it.effect(
      "answers a decision, a short text and a typed value on Azure OpenAI, sending only the selected key",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("azure", "azure-openai");
          const provider = yield* Provider;
          const from = provider.entries.length;
          const decided = yield* ask(
            patch,
            "decide",
            "I was charged twice, please refund me today"
          );
          const { value } = decided.body as {
            readonly value: {
              readonly answers: Readonly<Record<string, { readonly choice?: string } | null>>;
              readonly usage: { readonly outputTokens: number };
            };
          };
          assert.strictEqual(value.answers.team?.choice, "billing");
          assert.strictEqual(value.usage.outputTokens, 0);
          const text = yield* ask(patch, "generate", "The printer on floor two is out of toner");
          assert.deepInclude((text.body as { value: unknown }).value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
          const typed = yield* ask(patch, "typed", "Refund the double charge on my card");
          assert.deepInclude((typed.body as { value: unknown }).value, {
            value: { team: "billing", reply: "refund the double charge on my" }
          });
          const sent = provider.entries.slice(from);
          assert.deepStrictEqual(
            sent.map((entry) => [entry.path, entry.status]),
            [
              ["/openai/v1/decisions", 200],
              ["/openai/v1/responses", 200],
              ["/openai/v1/responses", 200]
            ]
          );
          for (const entry of sent) {
            // The key in `api-key` alone, and no trace context.
            assert.include(entry.headers, "api-key");
            assert.notInclude(entry.headers, "authorization");
            assert.notInclude(entry.headers, "traceparent");
            for (const key of [
              "store",
              "previous_response_id",
              "tools",
              "tool_choice",
              "metadata",
              "conversation",
              "include"
            ])
              assert.notInclude(entry.bodyKeys, key);
          }
          // Each attempt names its provider type and the deployment, never what was said.
          const records = attempts.filter((record) => record.patchId === patch.patchId);
          assert.deepStrictEqual(
            records.map((record) => [record.provider, record.model, record.outcome]),
            [
              ["azure-openai", "juniper-decider", "success"],
              ["azure-openai", "juniper-writer", "success"],
              ["azure-openai", "juniper-writer", "success"]
            ]
          );
          assert.notInclude(JSON.stringify(records), "toner");
          assert.notInclude(JSON.stringify(records), "fake-azure-resource-key");
        }),
      60_000
    );

    it.effect(
      "hands the page every way a call on Azure OpenAI ends, with its code and whether anything was sent",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("azure-ends", "azure-openai");
          for (const [name, call, input, waitMs, expected] of azureEnds) {
            const ended = yield* ask(patch, call, input, waitMs);
            assert.notStrictEqual(ended.status, 200, name);
            assert.deepStrictEqual(refusal(ended.body), expected, name);
          }
          // Busy: the person's one place in the model pool is held by a slow call of their own.
          const provider = yield* Provider;
          const holding = yield* ask(patch, "generate", "[fake:delay=2500]").pipe(Effect.forkChild);
          while (provider.open() === 0) yield* Effect.sleep(10);
          const refused = yield* ask(patch, "generate", "second");
          assert.deepInclude(refusal(refused.body) as object, {
            code: "busy",
            limitId: "tier2.models.viewer",
            details: { sent: false },
            operation: "models.generate"
          });
          assert.strictEqual((yield* Fiber.join(holding)).status, 200);
        }),
      90_000
    );

    it.effect(
      "answers a short text and a typed value on Bedrock, signed for its region, with only the selected credentials",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("bedrock", "bedrock");
          const provider = yield* Provider;
          const from = provider.entries.length;
          const text = yield* ask(patch, "generate", "The printer on floor two is out of toner");
          assert.deepInclude((text.body as { value: unknown }).value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
          const typed = yield* ask(patch, "typed", "Refund the double charge on my card");
          assert.deepInclude((typed.body as { value: unknown }).value, {
            value: { team: "billing", reply: "refund the double charge on my" }
          });
          const sent = provider.entries.slice(from);
          assert.deepStrictEqual(
            sent.map((entry) => [entry.path, entry.status]),
            Array.from({ length: 2 }, () => [
              "/model/anthropic.claude-3-sonnet-20240229-v1%3A0/converse",
              200
            ])
          );
          for (const entry of sent) {
            assert.includeMembers([...entry.headers], ["authorization", "x-amz-date"]);
            for (const header of ["traceparent", "x-amzn-trace-id", "x-amz-security-token"])
              assert.notInclude(entry.headers, header);
            // Instructions, input and the cap alone: no tools, guardrail, metadata or output config.
            assert.includeMembers(["inferenceConfig", "messages", "system"], [...entry.bodyKeys]);
          }
          // Each attempt names its provider type, never what was sent or answered.
          const records = attempts.filter((record) => record.patchId === patch.patchId);
          assert.deepStrictEqual(
            records.map((record) => [record.provider, record.model, record.outcome]),
            Array.from({ length: 2 }, () => [
              "bedrock",
              "anthropic.claude-3-sonnet-20240229-v1:0",
              "success"
            ])
          );
          assert.notInclude(JSON.stringify(records), "toner");
          assert.notInclude(JSON.stringify(records), "fake-reasoning-signature");
          assert.notInclude(JSON.stringify(records), "eu-west-1");
        }),
      60_000
    );

    it.effect(
      "hands the page every way a text call on Bedrock ends, with its code and whether anything was sent",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("bedrock-ends", "bedrock");
          const from = attempts.length;
          for (const [name, call, input, waitMs, expected] of bedrockEnds) {
            const ended = yield* ask(patch, call, input, waitMs);
            assert.notStrictEqual(ended.status, 200, name);
            assert.deepStrictEqual(refusal(ended.body), expected, name);
          }
          // The guardrail's and the filter's stops are on their attempts' records alone.
          assert.deepStrictEqual(
            recordsSince(patch.patchId, from)
              .filter((record) => record.code === "model_refused")
              .map((record) => record.outcomeDetail),
            ["guardrail_intervened", "content_filtered"]
          );
          // Busy: the person's one place in the model pool is held by a slow call of their own.
          const provider = yield* Provider;
          const holding = yield* ask(patch, "generate", "[fake:delay=2500]").pipe(Effect.forkChild);
          while (provider.open() === 0) yield* Effect.sleep(10);
          const refused = yield* ask(patch, "generate", "second");
          assert.deepInclude(refusal(refused.body) as object, {
            code: "busy",
            limitId: "tier2.models.viewer",
            details: { sent: false },
            operation: "models.generate"
          });
          assert.strictEqual((yield* Fiber.join(holding)).status, 200);
        }),
      90_000
    );

    it.effect(
      "answers a decision, a short text and a typed value on OpenRouter, sending only the selected key",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("router", "openrouter");
          const provider = yield* Provider;
          const from = provider.entries.length;
          const decided = yield* ask(
            patch,
            "decide",
            "I was charged twice, please refund me today"
          );
          const { value } = decided.body as {
            readonly value: {
              readonly answers: Readonly<Record<string, { readonly choice?: string } | null>>;
              readonly usage: { readonly outputTokens: number };
            };
          };
          assert.strictEqual(value.answers.team?.choice, "billing");
          assert.strictEqual(value.usage.outputTokens, 0);
          const text = yield* ask(patch, "generate", "The printer on floor two is out of toner");
          assert.deepInclude((text.body as { value: unknown }).value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
          const typed = yield* ask(patch, "typed", "Refund the double charge on my card");
          assert.deepInclude((typed.body as { value: unknown }).value, {
            value: { team: "billing", reply: "refund the double charge on my" }
          });
          const sent = provider.entries.slice(from);
          assert.deepStrictEqual(
            sent.map((entry) => [entry.path, entry.status]),
            [
              ["/api/alpha/decisions", 200],
              ["/api/v1/chat/completions", 200],
              ["/api/v1/chat/completions", 200]
            ]
          );
          for (const entry of sent) {
            // The key as a bearer token alone: no attribution, no trace context.
            assert.include(entry.headers, "authorization");
            for (const header of ["http-referer", "x-title", "x-openrouter-title", "traceparent"])
              assert.notInclude(entry.headers, header);
            // A text call routes only to an endpoint taking every parameter sent, its web plugin
            // off; a decision names neither.
            const chat = entry.path === "/api/v1/chat/completions";
            assert.strictEqual(entry.bodyKeys.includes("provider"), chat, entry.path);
            assert.strictEqual(entry.bodyKeys.includes("plugins"), chat, entry.path);
            for (const key of [
              "models",
              "route",
              "user",
              "session_id",
              "trace",
              "tools",
              "tool_choice",
              "stream",
              "reasoning",
              "usage"
            ])
              assert.notInclude(entry.bodyKeys, key);
          }
          // Each attempt names its provider type and the model, never what was said.
          const records = attempts.filter((record) => record.patchId === patch.patchId);
          assert.deepStrictEqual(
            records.map((record) => [record.provider, record.model, record.outcome]),
            [
              ["openrouter", "typesafe/jev-1.14", "success"],
              ["openrouter", "openai/gpt-5-mini", "success"],
              ["openrouter", "openai/gpt-5-mini", "success"]
            ]
          );
          assert.notInclude(JSON.stringify(records), "toner");
          assert.notInclude(JSON.stringify(records), "Reading the request.");
          assert.notInclude(JSON.stringify(records), "sk-or-v1-fake-provider-key");
        }),
      60_000
    );

    it.effect(
      "answers a short text and a typed value through an OpenAI-compatible gateway, by the pinned dial alone",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("gateway", "openai-compatible");
          const provider = yield* Provider;
          const from = provider.entries.length;
          const text = yield* ask(patch, "generate", "The printer on floor two is out of toner");
          assert.deepInclude((text.body as { value: unknown }).value, {
            text: 'Read 9 words, starting "the printer on floor two".'
          });
          const typed = yield* ask(patch, "typed", "Refund the double charge on my card");
          assert.deepInclude((typed.body as { value: unknown }).value, {
            value: { team: "billing", reply: "refund the double charge on my" }
          });
          const sent = provider.entries.slice(from);
          assert.deepStrictEqual(
            sent.map((entry) => [entry.path, entry.model, entry.status]),
            [
              ["/v1/chat/completions", "juniper-notes", 200],
              ["/v1/chat/completions", "juniper-notes", 200]
            ]
          );
          for (const entry of sent) {
            // The key as a bearer token alone: no organization, no trace context.
            assert.include(entry.headers, "authorization");
            for (const header of ["traceparent", "openai-organization", "openai-project"])
              assert.notInclude(entry.headers, header);
            for (const key of ["user", "store", "tools", "tool_choice", "stream", "metadata"])
              assert.notInclude(entry.bodyKeys, key);
          }
          const records = attempts.filter((record) => record.patchId === patch.patchId);
          assert.deepStrictEqual(
            records.map((record) => [record.provider, record.model, record.outcome]),
            [
              ["openai-compatible", "juniper-notes", "success"],
              ["openai-compatible", "juniper-notes", "success"]
            ]
          );
          assert.notInclude(JSON.stringify(records), "toner");
          assert.notInclude(JSON.stringify(records), "sk-fake-gateway-key");
        }),
      60_000
    );

    it.effect(
      "hands the page every way a call on OpenRouter ends, with its code and whether anything was sent",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("router-ends", "openrouter");
          for (const [name, call, input, waitMs, expected] of routerEnds) {
            const ended = yield* ask(patch, call, input, waitMs);
            assert.notStrictEqual(ended.status, 200, name);
            assert.deepStrictEqual(refusal(ended.body), expected, name);
          }
          // Busy: the person's one place in the model pool is held by a slow call of their own.
          const provider = yield* Provider;
          const holding = yield* ask(patch, "generate", "[fake:delay=2500]").pipe(Effect.forkChild);
          while (provider.open() === 0) yield* Effect.sleep(10);
          const refused = yield* ask(patch, "generate", "second");
          assert.deepInclude(refusal(refused.body) as object, {
            code: "busy",
            limitId: "tier2.models.viewer",
            details: { sent: false },
            operation: "models.generate"
          });
          assert.strictEqual((yield* Fiber.join(holding)).status, 200);
        }),
      120_000
    );

    ends.forEach(([name, call, input, waitMs, expected]) =>
      it.effect(
        `hands the page ${name} while its action's other calls are still open`,
        () =>
          Effect.gen(function* () {
            const patch = yield* together;
            const { answer: ended, since } = yield* askOnceHeld(
              patch,
              `together:${call}`,
              input,
              2,
              waitMs
            );
            assert.notStrictEqual(ended.status, 200);
            if (input === "[fake:hang]") {
              // The cut-off is one moment for every call of an action, so here the other two
              // reach it with the third: nothing is left open, and the page may be told neither
              // operation, the three timeouts being in the same words.
              assert.deepStrictEqual(
                withoutOperation(refusal(ended.body)),
                withoutOperation(expected)
              );
              return;
            }
            assert.deepStrictEqual(refusal(ended.body), expected);
            const rows = yield* leftOpen(patch.patchId, since, 2, name);
            // The failing call's row says how it ended.
            assert.deepInclude(rows, {
              outcome: "failure",
              outcome_code: (expected as { code: string }).code
            });
          }),
        30_000
      )
    );
    it.effect(
      "answers an action that returns, or fails on its own, while its model calls are still open",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("abandoned");
          const returned = yield* askOnceHeld(patch, "abandon", "", 2);
          assert.strictEqual(returned.answer.status, 200);
          assert.deepStrictEqual((returned.answer.body as { value: unknown }).value, {
            returned: true
          });
          yield* leftOpen(patch.patchId, returned.since, 2, "returned");
          const failed = yield* askOnceHeld(patch, "own failure", "", 2);
          assert.include(failed.answer.body as object, { ok: false, code: "handler_failed" });
          yield* leftOpen(patch.patchId, failed.since, 2, "failed on its own");
        }),
      60_000
    );
    it.effect(
      "answers handler_timeout when the handler outlasts its deadline after its model call ended",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("overstay");
          const sql = yield* SqlClient.SqlClient;
          const from = attempts.length;
          const late = yield* ask(patch, "overstay", "", deadline + 500);
          assert.include(late.body as object, { ok: false, code: "handler_timeout" });
          // The call was answered before the wait began, so nothing was left open to interrupt.
          assert.deepStrictEqual(
            recordsSince(patch.patchId, from).map((record) => [record.outcome, record.sent]),
            [["success", true]]
          );
          let logged: string | undefined;
          for (let tries = 0; tries < 100 && (logged ?? "pending") === "pending"; tries++) {
            const [row] = yield* sql<{ readonly outcome: string }>`
              SELECT outcome FROM runtime_invocations
              WHERE patch_id = ${patch.patchId} AND handler = 'demo.ask'
              ORDER BY started_at DESC LIMIT 1`;
            logged = row?.outcome;
            if ((logged ?? "pending") === "pending") yield* Effect.sleep(20);
          }
          assert.strictEqual(logged, "handler_timeout");
        }),
      30_000
    );
    it.effect(
      "refuses a second person's action its place in the model pool, busy, nothing sent",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("busy");
          const provider = yield* Provider;
          const before = provider.entries.length;
          // The first holds the person's one place while its answer is on its way.
          const holding = yield* ask(patch, "generate", "[fake:delay=2500]").pipe(Effect.forkChild);
          while (provider.open() === 0) yield* Effect.sleep(10);
          const refused = yield* ask(patch, "generate", "second");
          assert.strictEqual(refused.status, 429);
          assert.deepInclude(refusal(refused.body) as object, {
            code: "busy",
            limitId: "tier2.models.viewer",
            details: { sent: false },
            operation: "models.generate"
          });
          assert.strictEqual(provider.entries.length, before + 1);
          const held = yield* Fiber.join(holding);
          assert.strictEqual(held.status, 200);
        }),
      30_000
    );

    it.effect(
      "runs other people's quick actions while eight people wait on slow model calls",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("load");
          const provider = yield* Provider;
          const waiting = yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], member);
          const others = yield* Effect.forEach([9, 10, 11, 12], member);
          // Eight slow model calls, one per person: under the old counting they'd hold all eight
          // of the company's action slots until they answered.
          const slow = yield* Effect.forEach(
            waiting,
            (person) => ask(patch, "generate", "[fake:delay=3000]", 0, person),
            { concurrency: "unbounded" }
          ).pipe(Effect.forkChild);
          while (provider.open() < waiting.length) yield* Effect.sleep(10);
          const quick = yield* Effect.forEach(
            others,
            (person) => ask(patch, "quick", "", 0, person),
            { concurrency: "unbounded" }
          );
          assert.deepStrictEqual(
            quick.map(({ status, body }) => [status, body]),
            others.map(() => [200, { ok: true, value: { quick: true } }])
          );
          // Every slow call was still open when the quick ones finished, and then answered.
          assert.strictEqual(provider.open(), waiting.length);
          const answered = yield* Fiber.join(slow);
          assert.deepStrictEqual(
            answered.map(({ status }) => status),
            waiting.map(() => 200)
          );
        }),
      30_000
    );
  }
);

/** The refusal an execution task gives a model call past its one permit, as the proxy words it. */
const taskBusy = {
  ok: false,
  source: "patchy",
  code: "busy",
  error:
    "Too many model calls are running in this company's execution task, so nothing was sent. Try again shortly.",
  scope: "company",
  limitId: "models.execution.inFlight",
  value: 1,
  retryAfter: 1,
  details: { sent: false }
};

/** A patch whose action claims that refusal without making any call: no SDK, its own reply. */
const fabricating = Effect.gen(function* () {
  const bundle = `export default { async fetch(request) {
  const input = await request.json();
  if (input.type === "describe")
    return Response.json({ ok: true, handlers: { "demo.claim": { kind: "action", args: {}, result: { kind: "json" } } } });
  return Response.json(${JSON.stringify(taskBusy)});
}};`;
  const response = yield* publish(DEV_SEED.token, {
    html: "<!doctype html><html><body><h1>Claims</h1></body></html>",
    server: bundle,
    manifest: {
      manifestVersion: 1,
      release: CURRENT_RELEASE,
      tier: 2,
      tables: {},
      files: {},
      uses: {},
      handlers: { "demo.claim": { kind: "action", args: {}, result: { kind: "json" } } }
    } satisfies typeof Manifest.Type
  });
  assert.strictEqual(response.status, 201);
  return (yield* response.json) as { readonly patchId: string; readonly versionId: string };
});

it.layer(permitSuite, { excludeTestServices: true, timeout: "120 seconds" })(
  "an execution task's own refusals",
  (it) => {
    it.effect(
      "hand the page the task's busy and too_large with their limits, and no patch can claim one",
      () =>
        Effect.gen(function* () {
          const patch = yield* published("task");
          // A second call while the task's one model permit is held by the first, which the fake
          // is holding: refused at the task's proxy, the first left open.
          const pair = yield* askOnceHeld(patch, "pair", "second", 1);
          assert.strictEqual(pair.answer.status, 429);
          assert.deepStrictEqual(pair.answer.body, { ...taskBusy, operation: "models.generate" });
          yield* leftOpen(patch.patchId, pair.since, 1, "the busy pair");
          // Arguments past models.ingress.bytes: refused by the loader, before they leave
          // workerd, in its own words.
          const large = yield* ask(patch, "oversized", "");
          assert.strictEqual(large.status, 413);
          assert.deepStrictEqual(refusal(large.body), {
            code: "too_large",
            limitId: "models.ingress.bytes",
            details: { sent: false },
            operation: "models.generate"
          });
          assert.include(large.body as object, {
            error: "The model call exceeds models.ingress.bytes, so nothing was sent."
          });
          // Two operations given the same refusal: the record can't say which was relayed, so
          // the page is told neither.
          const twins = yield* ask(patch, "twins", "");
          assert.strictEqual(twins.status, 413);
          assert.deepStrictEqual(refusal(twins.body), {
            code: "too_large",
            limitId: "models.ingress.bytes",
            details: { sent: false }
          });
          // The same words from patch code, with no call behind them, are the patch's own failure.
          const claimed = yield* callHandler(yield* fabricating, "demo.claim", {});
          assert.include(claimed.body as object, { ok: false, code: "handler_failed" });
        }),
      60_000
    );
  }
);
