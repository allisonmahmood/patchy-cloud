// @effect-diagnostics nodeBuiltinImport:off -- a closed local port shows what the real fetch transport reports when refused.
import { createServer as createNetServer } from "node:net";
import { assert, describe, it } from "@effect/vitest";
import { CURRENT_RELEASE, RuntimeFailure, WIRE_VERSION } from "@patchy/api";
import * as GuestProtocol from "@patchy/api/guest";
import { DEV_SEED } from "@patchy/auth/seed";
import * as WideEvents from "@patchy/analytics/wide-events";
import { Binding, Runtime } from "@patchy/runtime/core";
import { ActionSlots, CallbackGateway, InvocationCapabilities, RuntimeLog } from "@patchy/runtime";
import { OperatingLimits } from "@patchy/limits";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Admission from "./Admission.js";
import * as Counts from "./Counts.js";
import * as Errors from "./Errors.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Network from "./Network.js";
import * as Operations from "./Operations.js";
import * as Source from "./Source.js";

/**
 * The two model calls as a published action's callbacks reach them, over the real store and the
 * host's admission queue, against a scripted provider: who may call, both checks and what changes
 * between them, the queue's refusals, the attempt record, and what never leaves or is kept.
 */

const KEY = "sk-operations-key-marker";
const INPUT = "INPUT-MARKER-91d2";
const events: WideEvents.WideEvent[] = [];
const recording = WideEvents.layerWithSink.pipe(
  Layer.provide(
    Layer.succeed(WideEvents.Sink, { write: (event) => Effect.sync(() => void events.push(event)) })
  )
);
// One provider request at a time and one waiter, so a test can hold a call in the queue.
const admission = Admission.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        PATCHY_LIMITS_JSON: JSON.stringify({
          "models.outbound.provider": 1,
          "models.queue.waiting": 1
        })
      })
    )
  )
);
/** Each count as the lane's writer lands it. */
class Counted extends Context.Service<Counted, { readonly landed: Queue.Queue<Counts.Count> }>()(
  "test/Operations/Counted"
) {}
/** A hold a test puts on the lane's writer, before its next count is written; it clears itself. */
const counting: { hold?: Effect.Effect<void> } = {};
/** The host's count lane, over the real store, saying as each count lands. */
const lane = Counts.layer.pipe(
  Layer.provide(
    Layer.effect(
      ConnectionStore.ConnectionStore,
      Effect.gen(function* () {
        const real = yield* ConnectionStore.ConnectionStore;
        const { landed } = yield* Counted;
        return ConnectionStore.ConnectionStore.of({
          ...real,
          countModelCall: (count) =>
            Effect.suspend(() => counting.hold ?? Effect.void).pipe(
              Effect.andThen(real.countModelCall(count)),
              Effect.andThen(Queue.offer(landed, count))
            )
        });
      })
    )
  )
);
const layer = Layer.mergeAll(admission, lane).pipe(
  Layer.provideMerge(recording),
  Layer.provideMerge(
    Layer.effect(
      Counted,
      Effect.map(Queue.unbounded<Counts.Count>(), (landed) => ({ landed }))
    )
  ),
  Layer.provideMerge(Pages.services(PidgeonSource.layer))
);
/** Until a count has landed for each of `roleIds`, a role once per mention, within a few seconds. */
const landed = (...roleIds: ReadonlyArray<string>) =>
  Counted.use(({ landed }) =>
    Effect.gen(function* () {
      const awaited = [...roleIds];
      while (awaited.length > 0) {
        const at = awaited.indexOf((yield* Queue.take(landed)).roleId);
        if (at >= 0) awaited.splice(at, 1);
      }
    })
  ).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.die(new Error("The count never landed."))
    })
  );

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const text = (value: string) =>
  json({
    id: "resp_1",
    object: "response",
    created_at: 1,
    model: "gpt-test",
    status: "completed",
    output: [
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: value, annotations: [] }]
      }
    ],
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 }
  });
const decided = json({
  answers: [
    {
      type: "choice",
      name: "team",
      choice: "billing",
      confidence: 0.9,
      probabilities: [
        { value: "billing", probability: 0.9 },
        { value: "technical", probability: 0.1 }
      ]
    }
  ],
  usage: { input_tokens: 9, output_tokens: 0 }
});

/** A scripted provider: answers by path, holds a call whose input says `hold`. */
/**
 * A scripted provider: answers by path, holds a call, or drops the connection once it is sent;
 * it may answer from the request's `authorization` too.
 */
const scripted = (
  answer: (
    path: string,
    body: Record<string, unknown>,
    authorization: string | undefined
  ) => Response | "hang" | "reset"
) => {
  const sent: Array<{
    readonly path: string;
    readonly authorization: string | undefined;
    readonly apiKey: string | undefined;
  }> = [];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const body = JSON.parse(
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}"
      ) as Record<string, unknown>;
      sent.push({
        path: url.pathname,
        authorization: request.headers["authorization"],
        apiKey: request.headers["api-key"]
      });
      const reply = answer(url.pathname, body, request.headers["authorization"]);
      if (reply === "hang") return yield* Effect.never;
      if (reply === "reset")
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "socket hang up" })
        });
      return HttpClientResponse.fromWeb(request, reply);
    })
  );
  return { sent, source: Source.make.pipe(Effect.provideService(HttpClient.HttpClient, client)) };
};
const held = (body: Record<string, unknown>) => JSON.stringify(body).includes("hold");
const ordinary = scripted((path, body) =>
  held(body) ? "hang" : path.endsWith("/decisions") ? decided : text("A short answer.")
);

let companies = 0;
/** The AWS access key id the Bedrock provider signs with, beside `KEY` as its secret. */
const ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
/**
 * A company with an OpenAI key, a decision role and a text role, and a patch declaring both; with
 * `writer` Anthropic, Azure OpenAI, Bedrock or OpenRouter, the text role is on that provider's key
 * instead, and with `decider` OpenRouter's too, the decision role.
 */
const setup = Effect.fn(function* (
  options: {
    readonly writer?:
      "openai" | "anthropic" | "azure-openai" | "bedrock" | "openrouter" | "openai-compatible";
    readonly decider?: "openrouter";
  } = {}
) {
  const owner = yield* Pages.createCompany(`models-ops-${++companies}`);
  const store = yield* ConnectionStore.ConnectionStore;
  const sql = yield* SqlClient.SqlClient;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const provider = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make(KEY)
  });
  const anthropic =
    options.writer === "anthropic"
      ? yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make(KEY)
        })
      : options.writer === "azure-openai"
        ? yield* store.connectProvider({
            ...who,
            provider: "azure-openai",
            credentials: Models.azureCredentials({ resource: "ops-resource", key: KEY })
          })
        : options.writer === "bedrock"
          ? yield* store.connectProvider({
              ...who,
              provider: "bedrock",
              credentials: Models.bedrockCredentials({
                region: "eu-west-1",
                accessKeyId: ACCESS_KEY_ID,
                secretAccessKey: KEY
              })
            })
          : options.writer === "openrouter"
            ? yield* store.connectProvider({
                ...who,
                provider: "openrouter",
                credentials: Redacted.make(KEY)
              })
            : options.writer === "openai-compatible"
              ? yield* store.connectProvider({
                  ...who,
                  provider: "openai-compatible",
                  // At the fake's gateway, which says the key and the request back.
                  credentials: Models.openAiCompatibleCredentials({
                    address: `https://${Fake.GATEWAY_HOST}/v1`,
                    key: `sk-[fake:echo]-${KEY}`
                  })
                })
              : undefined;
  const role = (handle: string, kind: "decision" | "text") =>
    store.createRole({
      ...who,
      handle,
      kind,
      description: handle,
      providerId:
        (kind === "text" || options.decider === "openrouter") && anthropic !== undefined
          ? anthropic.id
          : provider.id,
      model:
        kind === "decision"
          ? options.decider === "openrouter"
            ? "typesafe/ops-decider"
            : "gpt-6-luna"
          : anthropic === undefined
            ? "gpt-test"
            : options.writer === "azure-openai"
              ? "ops-writer"
              : options.writer === "bedrock"
                ? "anthropic.claude-3-sonnet-20240229-v1:0"
                : options.writer === "openrouter"
                  ? "openai/ops-writer"
                  : options.writer === "openai-compatible"
                    ? "juniper-notes"
                    : "claude-haiku-5-5"
    });
  const triage = yield* role("triage", "decision");
  const writer = yield* role("writer", "text");
  const uses = {
    triage: { kind: "models", handle: "triage", id: triage.id, revision: triage.metadataRevision },
    writer: { kind: "models", handle: "writer", id: writer.id, revision: writer.metadataRevision }
  } as const;
  const patchId = `${owner.company.handle}-desk`;
  const versionId = `${patchId}-v1`;
  yield* sql`INSERT INTO patches (id, company_id, owner_user_id, title, name)
    VALUES (${patchId}, ${owner.company.id}, ${owner.user.id}, 'Desk', 'desk')`;
  yield* sql`INSERT INTO patch_versions (id, patch_id, version_number, object_key,
    content_hash, file_size, created_by_machine_token_id, owner_user_id, tier, release,
    manifest_version, wire_version, schema_revision, manifest, publish_key, payload_digest,
    publish_response, publish_status)
    VALUES (${versionId}, ${patchId}, 1, ${`models/${versionId}.html`}, 'test', 1,
      ${DEV_SEED.tokenId}, ${owner.user.id}, 2, 'test', 1, 1, 0, ${JSON.stringify({ uses })}::jsonb,
      ${versionId}, 'test', '{}'::jsonb, 201)`;
  yield* sql`UPDATE patches SET current_version_id = ${versionId} WHERE id = ${patchId}`;
  const viewer = {
    user: { id: owner.user.id, name: owner.user.name, email: owner.user.email },
    company: { id: owner.company.id, name: owner.company.name, handle: owner.company.handle },
    admin: true
  };
  /** The action's binding as the gateway hands a model call it, until `deadlineMs` from now. */
  const binding = (
    options: {
      readonly deadlineMs?: number;
      readonly reauthorize?: Binding.Binding["Service"]["reauthorize"];
      readonly guest?: boolean;
      readonly modelPool?: Binding.Binding["Service"]["modelPool"];
    } = {}
  ) =>
    Binding.Binding.of({
      companyId: owner.company.id,
      patchId,
      versionId,
      wireVersion: WIRE_VERSION,
      scope: "company",
      correlationId: "models-test",
      principal: { userId: owner.user.id },
      identity: options.guest === true ? { ...viewer, guest: true } : viewer,
      reauthorize: options.reauthorize ?? Effect.succeed(viewer),
      deadline: Date.now() + (options.deadlineMs ?? 60_000),
      ...(options.modelPool === undefined ? {} : { modelPool: options.modelPool }),
      manifest: {
        manifestVersion: 1,
        release: CURRENT_RELEASE,
        tier: 2,
        tables: {},
        files: {},
        uses
      }
    });
  return { owner, store, who, provider, triage, writer, binding };
});
type Scene = Effect.Success<ReturnType<typeof setup>>;

const decideArgs = {
  connection: "triage",
  input: INPUT,
  questions: {
    team: {
      type: "choice",
      instructions: "Which team?",
      options: { billing: "Charges", technical: "Bugs" }
    }
  }
};
const generateArgs = (input: string = INPUT) => ({
  connection: "writer",
  instructions: "Answer briefly.",
  input,
  maxOutputTokens: 64
});

/** The handlers over `provider`, as the host composes them. */
const handlers = (provider: ReturnType<typeof scripted>) =>
  Effect.flatMap(provider.source, (source) =>
    Operations.makeHandlers.pipe(Effect.provideService(Source.Source, source))
  );
const call = (
  made: Effect.Success<ReturnType<typeof handlers>>,
  op: "models.decide" | "models.generate",
  args: unknown,
  binding: Binding.Binding["Service"]
) => made[op].run(args).pipe(Effect.provideService(Binding.Binding, binding));
/** The refusal a call ended with, as the page reads it. */
const refusal = <A>(exit: Exit.Exit<A, Runtime.RuntimeError>) => {
  if (Exit.isSuccess(exit)) return assert.fail("expected a refusal");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (error?._tag !== "Fail") return assert.fail("expected a typed refusal");
  return Runtime.toFailure(error.error);
};
const modelEvents = () =>
  events.filter((event): event is WideEvents.ModelEvent => event.type === "model");
const settled = Effect.yieldNow;

/**
 * A span as a leak test reads it: its name, attributes, events by name and attributes (their
 * times are bigints, which JSON can't carry), and how it ended.
 */
const spanText = (span: Tracer.NativeSpan) =>
  JSON.stringify({
    name: span.name,
    attributes: Object.fromEntries(span.attributes),
    events: span.events.map(([name, , attributes]) => ({ name, attributes })),
    status: span.status._tag === "Ended" ? String(span.status.exit) : "open"
  });
/** A failure as it renders: its cause pretty-printed, and its own `cause` field however shown. */
const renderedFailure = (exit: Exit.Exit<unknown, unknown>): ReadonlyArray<string> => {
  if (Exit.isSuccess(exit)) return [];
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  const own =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return [Cause.pretty(exit.cause), String(own), Cause.pretty(Cause.die(own))];
};

it.layer(layer, { excludeTestServices: true, timeout: 60_000 })("model calls", (it) => {
  it.effect("answer a decision and a text through a role, recorded without what was said", () =>
    Effect.gen(function* () {
      events.length = 0;
      const scene = yield* setup();
      const made = yield* handlers(ordinary);
      const decision = yield* call(made, "models.decide", decideArgs, scene.binding());
      assert.deepStrictEqual(decision, {
        answers: { team: { choice: "billing", probabilities: { billing: 0.9, technical: 0.1 } } },
        usage: { inputTokens: 9, outputTokens: 0 }
      });
      const written = yield* call(made, "models.generate", generateArgs(), scene.binding());
      assert.deepStrictEqual(written, {
        text: "A short answer.",
        usage: { inputTokens: 5, outputTokens: 3 }
      });
      yield* settled;
      const recorded = modelEvents();
      assert.strictEqual(recorded.length, 2);
      assert.deepInclude(recorded[0], {
        companyId: scene.owner.company.id,
        roleId: scene.triage.id,
        providerId: scene.provider.id,
        provider: "openai",
        model: "gpt-6-luna",
        modelKind: "decision",
        door: "published",
        sent: true,
        outcome: "success",
        inputTokens: 9,
        outputTokens: 0
      });
      assert.deepInclude(recorded[1], { roleId: scene.writer.id, modelKind: "text", sent: true });
      for (const event of recorded) assert.notInclude(JSON.stringify(event), INPUT);
    })
  );

  it.effect(
    "count each attempt on its declared role's day, one refused for its arguments or a pause as a failure, the call never waiting on its count",
    () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const made = yield* handlers(ordinary);
        yield* call(made, "models.generate", generateArgs(), scene.binding());
        // Refused for its arguments before its role is read: an attempt on the role it declares,
        // as the call's row is.
        const malformed = refusal(
          yield* Effect.exit(
            call(made, "models.generate", { connection: "writer", input: 1 }, scene.binding())
          )
        );
        assert.strictEqual(malformed.code, "invalid_request");
        // Paused, the role refuses at its first check: nothing sent, still an attempt on it.
        yield* scene.store.changeModels({
          ...scene.who,
          id: scene.triage.id,
          change: { kind: "pause" }
        });
        const paused = refusal(
          yield* Effect.exit(call(made, "models.decide", decideArgs, scene.binding()))
        );
        assert.strictEqual(paused.code, "access_denied");
        // An alias no declaration names counts nothing.
        refusal(
          yield* Effect.exit(
            call(made, "models.decide", { ...decideArgs, connection: "nope" }, scene.binding())
          )
        );
        yield* landed(scene.writer.id, scene.writer.id, scene.triage.id);
        const week = yield* scene.store.modelRoleWeek(scene.who.companyId);
        assert.deepStrictEqual(week.get(scene.writer.id), {
          calls: 2,
          failures: 1,
          inputTokens: 5,
          outputTokens: 3,
          inputUnreported: 1,
          outputUnreported: 1
        });
        assert.deepStrictEqual(week.get(scene.triage.id), {
          calls: 1,
          failures: 1,
          inputTokens: 0,
          outputTokens: 0,
          inputUnreported: 1,
          outputUnreported: 1
        });
        assert.strictEqual(week.size, 2);
        // While the lane's writer is held, the call answers, and its count lands once released.
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        counting.hold = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release))
        );
        assert.deepStrictEqual(
          yield* call(made, "models.generate", generateArgs(), scene.binding()),
          { text: "A short answer.", usage: { inputTokens: 5, outputTokens: 3 } }
        );
        yield* Deferred.await(entered);
        delete counting.hold;
        yield* Deferred.succeed(release, undefined);
        yield* landed(scene.writer.id);
        assert.strictEqual(
          (yield* scene.store.modelRoleWeek(scene.who.companyId)).get(scene.writer.id)?.calls,
          3
        );
        yield* settled;
      })
  );

  it.effect(
    "refuse an undeclared alias, the other kind, a blocked guest and a bad output, sending nothing",
    () =>
      Effect.gen(function* () {
        events.length = 0;
        const scene = yield* setup();
        const provider = scripted(() => text("never"));
        const made = yield* handlers(provider);
        const undeclared = refusal(
          yield* Effect.exit(
            call(made, "models.decide", { ...decideArgs, connection: "nope" }, scene.binding())
          )
        );
        assert.strictEqual(undeclared.code, "connection_not_declared");
        const otherKind = refusal(
          yield* Effect.exit(
            call(made, "models.decide", { ...decideArgs, connection: "writer" }, scene.binding())
          )
        );
        assert.strictEqual(otherKind.code, "invalid_request");
        assert.deepStrictEqual(otherKind.details, { sent: false, reason: "kind", kind: "text" });
        yield* scene.store.blockGuests({ ...scene.who, id: scene.writer.id, block: true });
        const guest = refusal(
          yield* Effect.exit(
            call(made, "models.generate", generateArgs(), scene.binding({ guest: true }))
          )
        );
        assert.strictEqual(guest.code, "access_denied");
        const badOutput = refusal(
          yield* Effect.exit(
            call(
              made,
              "models.generate",
              {
                ...generateArgs(),
                output: { kind: "object", fields: { at: { kind: "timestamp" } } }
              },
              scene.binding()
            )
          )
        );
        assert.strictEqual(badOutput.code, "invalid_request");
        assert.strictEqual(provider.sent.length, 0);
        yield* settled;
        assert.deepStrictEqual(
          modelEvents().map((event) => [event.code, event.sent, event.outcome]),
          [
            ["connection_not_declared", false, "failure"],
            ["invalid_request", false, "failure"],
            ["access_denied", false, "failure"],
            ["invalid_request", false, "failure"]
          ]
        );
      })
  );

  it.effect("refuse busy, sending nothing, when the action can't enter the model pool", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const provider = scripted(() => text("never"));
      const made = yield* handlers(provider);
      const pool = refusal(
        yield* Effect.exit(
          call(
            made,
            "models.generate",
            generateArgs(),
            scene.binding({
              modelPool: Effect.fail(
                new ActionSlots.ModelPoolBusy({ limitId: "tier2.models.viewer", value: 4 })
              )
            })
          )
        )
      );
      assert.deepInclude(pool, { code: "busy", limitId: "tier2.models.viewer", retryAfter: 1 });
      assert.deepStrictEqual(pool.details, { sent: false });
      assert.strictEqual(provider.sent.length, 0);
    })
  );

  it.effect(
    "take nothing for a call with too little time left, once its first check has answered",
    () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const provider = scripted(() => text("never"));
        const made = yield* handlers(provider);
        let moved = 0;
        const short = () =>
          scene.binding({ deadlineMs: 1_500, modelPool: Effect.sync(() => void moved++) });
        // The first check's refusals still come first.
        const undeclared = refusal(
          yield* Effect.exit(
            call(made, "models.generate", { ...generateArgs(), connection: "nobody" }, short())
          )
        );
        assert.strictEqual(undeclared.code, "connection_not_declared");
        const kind = refusal(
          yield* Effect.exit(
            call(made, "models.decide", { ...decideArgs, connection: "writer" }, short())
          )
        );
        assert.deepInclude(kind, { code: "invalid_request" });
        assert.deepStrictEqual(kind.details, { sent: false, reason: "kind", kind: "text" });
        // Past it, a call that couldn't be sent in time takes no pool place and no queue place.
        const late = refusal(
          yield* Effect.exit(call(made, "models.generate", generateArgs(), short()))
        );
        assert.deepInclude(late, { code: "timeout", limitId: "models.send.floor" });
        assert.deepStrictEqual(late.details, { sent: false });
        assert.strictEqual(moved, 0);
        assert.strictEqual(provider.sent.length, 0);
      })
  );

  /** Holds one call at the provider, starts another that waits in the queue, and changes things. */
  const whileWaiting = (
    change: (
      scene: Scene
    ) => Effect.Effect<unknown, unknown, ConnectionStore.ConnectionStore | SqlClient.SqlClient>,
    options: {
      readonly reauthorize?: (scene: Scene) => Binding.Binding["Service"]["reauthorize"];
    } = {}
  ) =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const provider = scripted((_, body) => (held(body) ? "hang" : text("answered")));
      const made = yield* handlers(provider);
      const first = yield* Effect.forkChild(
        call(made, "models.generate", generateArgs("hold"), scene.binding())
      );
      while (provider.sent.length === 0) yield* Effect.sleep("5 millis");
      const waiting = yield* Effect.forkChild(
        Effect.exit(
          call(
            made,
            "models.generate",
            generateArgs(),
            scene.binding(
              options.reauthorize === undefined ? {} : { reauthorize: options.reauthorize(scene) }
            )
          )
        )
      );
      yield* Effect.sleep("50 millis");
      yield* change(scene);
      yield* Fiber.interrupt(first);
      const outcome = yield* Fiber.join(waiting);
      return { outcome, sent: provider.sent.length };
    });

  it.effect("answer connection_changed when a role is remapped while its call waits", () =>
    Effect.gen(function* () {
      const { outcome, sent } = yield* whileWaiting((scene) =>
        scene.store.changeModels({
          ...scene.who,
          id: scene.writer.id,
          change: { kind: "remap", providerId: scene.provider.id, model: "gpt-other" }
        })
      );
      const failure = refusal(outcome);
      assert.strictEqual(failure.code, "source_unavailable");
      assert.deepStrictEqual(failure.details, { sent: false, reason: "connection_changed" });
      assert.strictEqual(sent, 1, "only the held call reached the provider");
    })
  );

  it.effect(
    "answer connection_changed when the provider's key is replaced while a call waits",
    () =>
      Effect.gen(function* () {
        const { outcome, sent } = yield* whileWaiting((scene) =>
          scene.store.changeModels({
            ...scene.who,
            id: scene.provider.id,
            change: { kind: "replaceKey", credentials: Redacted.make("sk-replaced") }
          })
        );
        assert.deepStrictEqual(refusal(outcome).details, {
          sent: false,
          reason: "connection_changed"
        });
        assert.strictEqual(sent, 1);
      })
  );

  it.effect("refuse when the provider or the role is paused while a call waits", () =>
    Effect.gen(function* () {
      for (const target of ["provider", "writer"] as const) {
        const { outcome, sent } = yield* whileWaiting((scene) =>
          scene.store.changeModels({
            ...scene.who,
            id: target === "provider" ? scene.provider.id : scene.writer.id,
            change: { kind: "pause" }
          })
        );
        assert.strictEqual(refusal(outcome).code, "access_denied", target);
        assert.strictEqual(sent, 1, target);
      }
    })
  );

  it.effect(
    "refuse an owner who loses the role while the call waits before reading its provider's key",
    () =>
      Effect.gen(function* () {
        const { outcome, sent } = yield* whileWaiting((scene) =>
          SqlClient.SqlClient.use((sql) =>
            Effect.gen(function* () {
              // The role is narrowed to teams, none of them the owner's, and the keyring no
              // longer holds the key the provider's credentials were sealed with.
              yield* sql`UPDATE connections SET audience_kind = 'teams' WHERE id = ${scene.writer.id}`;
              yield* sql`UPDATE connections SET key_id = 'key_gone' WHERE id = ${scene.provider.id}`;
            })
          )
        );
        assert.deepStrictEqual(
          [refusal(outcome).code, refusal(outcome).details],
          ["access_denied", { sent: false }]
        );
        assert.strictEqual(sent, 1);
      })
  );

  it.effect("refuse when the viewer loses access while the call waits", () =>
    Effect.gen(function* () {
      let allowed = true;
      const { outcome, sent } = yield* whileWaiting(
        () =>
          Effect.sync(() => {
            allowed = false;
          }),
        {
          reauthorize: (scene) =>
            Effect.suspend(() =>
              allowed
                ? Effect.succeed(scene.binding().identity!)
                : Effect.fail(new Runtime.SessionExpired({}))
            )
        }
      );
      assert.strictEqual(refusal(outcome).code, "session_expired");
      assert.strictEqual(sent, 1);
    })
  );

  it.effect("refuse busy at the queue's bound, and after waiting out the time left", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const provider = scripted((_, body) => (held(body) ? "hang" : text("answered")));
      const made = yield* handlers(provider);
      const first = yield* Effect.forkChild(
        call(made, "models.generate", generateArgs("hold"), scene.binding())
      );
      while (provider.sent.length === 0) yield* Effect.sleep("5 millis");
      // Waits until two seconds before its deadline, then gives up: nothing sent.
      const short = yield* Effect.forkChild(
        Effect.exit(
          call(made, "models.generate", generateArgs(), scene.binding({ deadlineMs: 2_300 }))
        )
      );
      yield* Effect.sleep("50 millis");
      const full = refusal(
        yield* Effect.exit(call(made, "models.generate", generateArgs(), scene.binding()))
      );
      assert.deepInclude(full, { code: "busy", limitId: "models.queue.waiting", retryAfter: 1 });
      const waited = refusal(yield* Fiber.join(short));
      assert.deepInclude(waited, { code: "busy", limitId: "models.outbound.provider" });
      assert.isUndefined(waited.retryAfter);
      assert.deepStrictEqual(waited.details, { sent: false });
      yield* Fiber.interrupt(first);
      assert.strictEqual(provider.sent.length, 1);
    })
  );

  /** A 401 that echoes the key and the whole request, in each provider's own error body. */
  const echoed = {
    openai: (body: Record<string, unknown>) => ({
      error: {
        type: "invalid_request_error",
        code: "invalid_api_key",
        message: `Incorrect API key provided: ${KEY}. You sent: ${JSON.stringify(body)}`
      }
    }),
    anthropic: (body: Record<string, unknown>) => ({
      type: "error",
      error: {
        type: "authentication_error",
        message: `Invalid key ${KEY} for ${JSON.stringify(body)}`
      },
      request_id: "req_1"
    }),
    "azure-openai": (body: Record<string, unknown>) => ({
      error: {
        code: "401",
        message: `Access denied for key ${KEY}. You sent: ${JSON.stringify(body)}`
      }
    }),
    openrouter: (body: Record<string, unknown>) => ({
      error: {
        code: 401,
        message: `Invalid API key ${KEY}`,
        metadata: { raw: `You sent: ${JSON.stringify(body)}`, provider_name: "OpenRouter" }
      }
    })
  } as const;
  for (const [writer, op] of [
    ["openai", "models.generate"],
    ["anthropic", "models.generate"],
    ["azure-openai", "models.generate"],
    ["openrouter", "models.generate"],
    ["openrouter", "models.decide"]
  ] as const)
    it.effect(
      `keep the key and the input out of events, logs, spans and every refusal, on ${writer}${op === "models.decide" ? "'s decisions" : ""}`,
      () =>
        Effect.gen(function* () {
          events.length = 0;
          const scene = yield* setup(
            op === "models.decide" ? { writer: "openrouter", decider: "openrouter" } : { writer }
          );
          const logs: string[] = [];
          const spans: Tracer.NativeSpan[] = [];
          const tracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            }
          });
          const echoing = scripted((_, body) => json(echoed[writer](body), 401));
          const made = yield* handlers(echoing);
          const failure = refusal(
            yield* Effect.exit(
              call(
                made,
                op,
                op === "models.decide" ? decideArgs : generateArgs(),
                scene.binding()
              ).pipe(
                Effect.withTracer(tracer),
                Effect.provide(
                  Logger.layer(
                    [
                      Logger.make(
                        (options) =>
                          void logs.push(JSON.stringify(Logger.formatStructured.log(options)))
                      )
                    ],
                    { mergeWithExisting: true }
                  )
                )
              )
            )
          );
          assert.strictEqual(failure.code, "source_unavailable");
          assert.deepStrictEqual(failure.details, {
            sent: true,
            reason: "key",
            upstreamStatus: 401
          });
          // The key went as its provider takes it, the one credential.
          assert.deepStrictEqual(
            [echoing.sent[0]?.authorization, echoing.sent[0]?.apiKey],
            writer === "azure-openai" ? [undefined, KEY] : [`Bearer ${KEY}`, undefined]
          );
          yield* settled;
          // The failed attempt is recorded, on the role's provider, without what was said. Earlier
          // cases' attempts can settle into the sink late, so this company's alone are read.
          assert.deepStrictEqual(
            modelEvents()
              .filter((event) => event.companyId === scene.who.companyId)
              .map((event) => [event.provider, event.outcome, event.sent]),
            [[writer, "failure", true]]
          );
          const said = [
            JSON.stringify(failure),
            ...modelEvents().map((event) => JSON.stringify(event)),
            ...logs,
            ...spans.map(spanText)
          ];
          assert.isAbove(said.length, 1);
          for (const line of said) {
            assert.notInclude(line, KEY);
            assert.notInclude(line, INPUT);
          }
        })
    );

  it.effect(
    "keep the key and the input out of the refusal and its cause, the event, the journal row, logs with their annotations and spans, on an OpenAI-compatible gateway that echoes both",
    () =>
      Effect.gen(function* () {
        events.length = 0;
        const scene = yield* setup({ writer: "openai-compatible" });
        const sql = yield* SqlClient.SqlClient;
        const fake = yield* Fake.Instance;
        const logs: string[] = [];
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          }
        });
        // The handlers over a source that reaches the fake's gateway, as the dev runner's does.
        const source = yield* Source.makeAt(fake.url, () =>
          fake.gateway === undefined ? [] : [fake.gateway]
        ).pipe(Effect.provide(FetchHttpClient.layer));
        const made = yield* Operations.makeHandlers.pipe(
          Effect.provideService(Source.Source, source)
        );
        /** Runs `effect` under the case's logger and tracer, every log line and span captured. */
        const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.withTracer(tracer),
            Effect.provide(
              Logger.layer(
                [
                  Logger.make(
                    (options) =>
                      void logs.push(JSON.stringify(Logger.formatStructured.log(options)))
                  )
                ],
                { mergeWithExisting: true }
              )
            )
          );
        const ours = () => modelEvents().filter((event) => event.companyId === scene.who.companyId);
        const sent = fake.entries.length;
        const exit = yield* observed(
          Effect.exit(call(made, "models.generate", generateArgs(), scene.binding()))
        );
        const failure = refusal(exit);
        assert.strictEqual(failure.code, "source_unavailable");
        assert.deepStrictEqual(failure.details, { sent: true, reason: "key", upstreamStatus: 401 });
        yield* settled;
        const directEvents = ours().length;
        const directSpans = spans.length;
        assert.isAbove(directEvents, 0);
        // And through the host's callback gateway, as an action makes it, its row journaled,
        // under the same logger and tracer, the gateway and its handlers made there too.
        const reply = yield* observed(
          Effect.gen(function* () {
            const action = yield* relay(scene, { sent: [], source: Effect.succeed(source) });
            const answered = yield* action.send("models.generate", generateArgs());
            assert.isTrue(yield* action.settle);
            return answered;
          })
        );
        // The gateway heard both calls and refused each, saying the key and the request back.
        assert.deepStrictEqual(
          fake.entries.slice(sent).map((entry) => [entry.path, entry.status]),
          [
            ["/v1/chat/completions", 401],
            ["/v1/chat/completions", 401]
          ]
        );
        yield* settled;
        const recorded = ours();
        const rows = yield* sql<{ readonly row: unknown }>`SELECT to_jsonb(r) AS row
          FROM runtime_calls r WHERE r.company_id = ${scene.who.companyId}`;
        // The callback's own event and spans, beside the direct call's, and its journal row.
        assert.isAbove(recorded.length, directEvents);
        assert.isAbove(spans.length, directSpans);
        assert.isAbove(rows.length, 0);
        const said = [
          JSON.stringify(failure),
          // The failure as it renders, its own cause included, which the wire error drops.
          ...renderedFailure(exit),
          JSON.stringify(reply),
          ...recorded.map((event) => JSON.stringify(event)),
          ...rows.map((row) => JSON.stringify(row.row)),
          ...logs,
          ...spans.map(spanText)
        ];
        for (const line of said) {
          assert.notInclude(line, KEY);
          assert.notInclude(line, INPUT);
        }
      }).pipe(Effect.scoped)
  );

  it.effect(
    "answer the final check's refusal for an OpenAI-compatible provider changed while its call waited, never one about its address",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.Instance;
        const gateway = fake.gateway!;
        // A network for the gateway's name that records every name asked, and can stop
        // resolving even that one.
        const lookups = { asked: [] as Array<string>, refuse: false };
        const network = Network.Network.of({
          resolve: (host) =>
            Effect.suspend(() => {
              lookups.asked.push(host);
              return host === gateway.host && !lookups.refuse
                ? Effect.succeed(["127.0.0.1"])
                : Effect.fail(new Network.LookupFailed({ host, reason: "ENOTFOUND" }));
            }),
          admits: (host, found) => host === gateway.host && found === "127.0.0.1",
          destination: ({ address: found }) => ({ address: found, port: gateway.port }),
          ca: () => [gateway.ca]
        });
        const source = yield* Source.makeOn(fake.url).pipe(
          Effect.provide([FetchHttpClient.layer, Layer.succeed(Network.Network, network)])
        );
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly change: (scene: Scene) => Effect.Effect<unknown, unknown>;
          readonly answer: Readonly<Record<string, unknown>>;
        }> = [
          {
            name: "its role remapped and its provider deleted",
            change: (scene) =>
              Effect.gen(function* () {
                yield* scene.store.changeModels({
                  ...scene.who,
                  id: scene.writer.id,
                  change: { kind: "remap", providerId: scene.provider.id, model: "gpt-test" }
                });
                yield* scene.store.changeModels({
                  ...scene.who,
                  id: scene.writer.role.providerId,
                  change: { kind: "delete" }
                });
              }),
            answer: {
              code: "source_unavailable",
              details: { sent: false, reason: "connection_changed" }
            }
          },
          {
            name: "its provider moved to another address",
            change: (scene) =>
              scene.store.changeModels({
                ...scene.who,
                id: scene.writer.role.providerId,
                change: {
                  kind: "readdress",
                  credentials: Models.openAiCompatibleCredentials({
                    address: "https://moved.juniperworks.example/v1",
                    key: "sk-moved"
                  })
                }
              }),
            answer: {
              code: "source_unavailable",
              details: { sent: false, reason: "connection_changed" }
            }
          },
          {
            name: "its provider paused, its name no longer resolving",
            change: (scene) =>
              scene.store
                .changeModels({
                  ...scene.who,
                  id: scene.writer.role.providerId,
                  change: { kind: "pause" }
                })
                .pipe(Effect.andThen(Effect.sync(() => void (lookups.refuse = true)))),
            answer: { code: "access_denied", details: { sent: false } }
          }
        ];
        for (const { name, change, answer } of cases) {
          const scene = yield* setup({ writer: "openai-compatible" });
          lookups.asked.length = 0;
          lookups.refuse = false;
          // The host's queue, held: the call waits in it, past its first check, until opened.
          const entered = yield* Deferred.make<void>();
          const open = yield* Deferred.make<void>();
          const queue = Admission.Admission.of({
            acquire: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(open)),
                Effect.as({ waitedMs: 0, running: 1, waiting: 0 })
              )
          });
          const made = yield* Operations.makeHandlers.pipe(
            Effect.provideService(Source.Source, source),
            Effect.provideService(Admission.Admission, queue)
          );
          const sent = fake.entries.length;
          const calling = yield* Effect.forkChild(
            Effect.exit(call(made, "models.generate", generateArgs(), scene.binding()))
          );
          yield* Deferred.await(entered);
          yield* change(scene);
          yield* Deferred.succeed(open, undefined);
          assert.deepInclude(refusal(yield* Fiber.join(calling)), answer, name);
          assert.lengthOf(fake.entries, sent, name);
          // A provider moved since its first check is never resolved at its new name.
          assert.notInclude(lookups.asked, "moved.juniperworks.example", name);
        }
      })
  );

  it.effect(
    "keep the secret, its signature and the input out of events, logs, spans and every refusal, on bedrock",
    () =>
      Effect.gen(function* () {
        events.length = 0;
        const scene = yield* setup({ writer: "bedrock" });
        const logs: string[] = [];
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          }
        });
        // A 403 that echoes the secret, the request's signature and the whole request.
        const echoing = scripted(
          (_, body, authorization) =>
            new Response(
              JSON.stringify({
                message: `Signature ${authorization} for secret ${KEY} over ${JSON.stringify(body)}`
              }),
              {
                status: 403,
                headers: {
                  "content-type": "application/json",
                  "x-amzn-errortype": "SignatureDoesNotMatch"
                }
              }
            )
        );
        const made = yield* handlers(echoing);
        const failure = refusal(
          yield* Effect.exit(
            call(made, "models.generate", generateArgs(), scene.binding()).pipe(
              Effect.withTracer(tracer),
              Effect.provide(
                Logger.layer(
                  [
                    Logger.make(
                      (options) =>
                        void logs.push(JSON.stringify(Logger.formatStructured.log(options)))
                    )
                  ],
                  { mergeWithExisting: true }
                )
              )
            )
          )
        );
        assert.strictEqual(failure.code, "source_unavailable");
        assert.deepStrictEqual(failure.details, {
          sent: true,
          reason: "key",
          upstreamStatus: 403
        });
        const authorization = echoing.sent[0]?.authorization ?? "";
        assert.match(
          authorization,
          /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-west-1\/bedrock\/aws4_request, /
        );
        const signature = /Signature=([0-9a-f]{64})$/.exec(authorization)![1]!;
        yield* settled;
        assert.deepStrictEqual(
          modelEvents()
            .filter((event) => event.companyId === scene.who.companyId)
            .map((event) => [event.provider, event.outcome, event.sent]),
          [["bedrock", "failure", true]]
        );
        const said = [
          JSON.stringify(failure),
          ...modelEvents().map((event) => JSON.stringify(event)),
          ...logs,
          ...spans.map(spanText)
        ];
        assert.isAbove(said.length, 1);
        for (const line of said)
          for (const secret of [KEY, signature, ACCESS_KEY_ID, INPUT])
            assert.notInclude(line, secret);
      })
  );

  it.effect(
    "record a guardrail's or the content filter's stop as the attempt's outcome detail, never its words",
    () =>
      Effect.gen(function* () {
        events.length = 0;
        const scene = yield* setup({ writer: "bedrock" });
        for (const stop of ["guardrail_intervened", "content_filtered"] as const) {
          const stopped = scripted(() =>
            json({
              output: {
                message: { role: "assistant", content: [{ text: "BLOCKED-MESSAGE-MARKER" }] }
              },
              stopReason: stop,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              metrics: { latencyMs: 1 }
            })
          );
          const failure = refusal(
            yield* Effect.exit(
              call(yield* handlers(stopped), "models.generate", generateArgs(), scene.binding())
            )
          );
          assert.strictEqual(failure.code, "model_refused", stop);
          assert.deepStrictEqual(failure.details, { sent: true }, stop);
          assert.notInclude(JSON.stringify(failure), stop);
          assert.notInclude(JSON.stringify(failure), "BLOCKED-MESSAGE-MARKER");
        }
        yield* settled;
        const records = modelEvents().filter((event) => event.companyId === scene.who.companyId);
        assert.deepStrictEqual(
          records.map((event) => [event.code, event.outcomeDetail, event.inputTokens]),
          [
            ["model_refused", "guardrail_intervened", 0],
            ["model_refused", "content_filtered", 0]
          ]
        );
        assert.notInclude(JSON.stringify(records), "BLOCKED-MESSAGE-MARKER");
      })
  );

  /** A final check whose authorization lands `change` while it runs, then approves the viewer. */
  const landing = (
    scene: Scene,
    change: (scene: Scene) => Effect.Effect<unknown, unknown>,
    viewer: Partial<NonNullable<Binding.Binding["Service"]["identity"]>> = {}
  ) =>
    Effect.suspend(() => change(scene)).pipe(
      Effect.orDie,
      Effect.as({ ...scene.binding().identity!, ...viewer })
    );

  it.effect("send nothing when a change lands while the final check authorizes", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [
          string,
          (scene: Scene) => Effect.Effect<unknown, unknown>,
          Record<string, unknown>,
          Partial<NonNullable<Binding.Binding["Service"]["identity"]>>?
        ]
      > = [
        [
          "remap",
          (scene) =>
            scene.store.changeModels({
              ...scene.who,
              id: scene.writer.id,
              change: { kind: "remap", providerId: scene.provider.id, model: "gpt-other" }
            }),
          { code: "source_unavailable", details: { sent: false, reason: "connection_changed" } }
        ],
        [
          "key replaced",
          (scene) =>
            scene.store.changeModels({
              ...scene.who,
              id: scene.provider.id,
              change: { kind: "replaceKey", credentials: Redacted.make("sk-replaced") }
            }),
          { code: "source_unavailable", details: { sent: false, reason: "connection_changed" } }
        ],
        [
          "role paused",
          (scene) =>
            scene.store.changeModels({
              ...scene.who,
              id: scene.writer.id,
              change: { kind: "pause" }
            }),
          { code: "access_denied", details: { sent: false } }
        ],
        [
          "provider paused",
          (scene) =>
            scene.store.changeModels({
              ...scene.who,
              id: scene.provider.id,
              change: { kind: "pause" }
            }),
          { code: "access_denied", details: { sent: false } }
        ],
        [
          "guests blocked, the viewer now a guest",
          (scene) => scene.store.blockGuests({ ...scene.who, id: scene.writer.id, block: true }),
          { code: "access_denied", details: { sent: false } },
          { guest: true }
        ]
      ];
      for (const [name, change, expected, viewer] of cases) {
        const scene = yield* setup();
        const provider = scripted(() => text("sent anyway"));
        const made = yield* handlers(provider);
        const failure = refusal(
          yield* Effect.exit(
            call(
              made,
              "models.generate",
              generateArgs(),
              scene.binding({ reauthorize: landing(scene, change, viewer) })
            )
          )
        );
        assert.deepInclude(failure, expected, name);
        assert.strictEqual(provider.sent.length, 0, `${name}: nothing sent`);
      }
    })
  );

  it.effect("say whether anything was sent on every refusal a handler gives", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const made = yield* handlers(scripted(() => text("never")));
      yield* scene.store.changeModels({
        ...scene.who,
        id: scene.writer.id,
        change: { kind: "pause" }
      });
      const paused = refusal(
        yield* Effect.exit(call(made, "models.generate", generateArgs(), scene.binding()))
      );
      assert.deepInclude(paused, { code: "access_denied", details: { sent: false } });
      const malformed = refusal(
        yield* Effect.exit(
          call(made, "models.generate", { ...generateArgs(), maxOutputTokens: 1 }, scene.binding())
        )
      );
      assert.deepInclude(malformed, { code: "invalid_request", details: { sent: false } });
      const undeclared = refusal(
        yield* Effect.exit(
          call(made, "models.generate", { ...generateArgs(), connection: "nope" }, scene.binding())
        )
      );
      assert.deepInclude(undeclared, { code: "connection_not_declared", details: { sent: false } });
    })
  );

  /** A role's call through the real callback gateway, as an action's guest makes it. */
  const relay = Effect.fn(function* (
    scene: Scene,
    provider: ReturnType<typeof scripted>,
    options: {
      readonly kind?: "query" | "mutation" | "action";
      readonly deadlineMs?: number;
      readonly treeBytes?: number;
      readonly modelPool?: Binding.Binding["Service"]["modelPool"];
      readonly reauthorize?: Binding.Binding["Service"]["reauthorize"];
      /** How long the callback journal takes to open each call's row. */
      readonly journalMs?: number;
      readonly store?: (
        store: ConnectionStore.ConnectionStore["Service"]
      ) => ConnectionStore.ConnectionStore["Service"];
    } = {}
  ) {
    const store = yield* ConnectionStore.ConnectionStore;
    const made = yield* handlers(provider).pipe(
      Effect.provideService(ConnectionStore.ConnectionStore, options.store?.(store) ?? store)
    );
    const capabilities = yield* InvocationCapabilities.make;
    const journal = yield* RuntimeLog.RuntimeLog;
    const gateway = yield* CallbackGateway.make(made).pipe(
      Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
      Effect.provideService(RuntimeLog.RuntimeLog, {
        ...journal,
        begin: (input) =>
          Effect.sleep(options.journalMs ?? 0).pipe(Effect.andThen(journal.begin(input)))
      })
    );
    const capability = yield* capabilities.issue({
      binding: {
        ...scene.binding(
          options.reauthorize === undefined ? {} : { reauthorize: options.reauthorize }
        ),
        invocationId: "inv_models",
        effectivePrincipal: "patch"
      },
      attempt: {
        invocationId: "inv_models",
        attemptId: "attempt_models",
        processGeneration: 1,
        deadline: Date.now() + (options.deadlineMs ?? 60_000)
      },
      kind: options.kind ?? "action",
      readOnly: false,
      ...(options.treeBytes === undefined ? {} : { tree: { bytes: options.treeBytes } }),
      ...(options.modelPool === undefined ? {} : { modelPool: options.modelPool })
    });
    return {
      capability,
      /** Ends the action, as its deadline or its return would. */
      end: capabilities.end(capability.token, "returned"),
      /**
       * Ends the action as its return would, then waits for its callbacks' work, their journal
       * rows included, as the host does before it answers; true when all of it finished.
       */
      settle: capabilities.settle(capability.token, "returned"),
      send: (op: string, args: Record<string, unknown>, body?: GuestProtocol.Callback["body"]) =>
        gateway.callback(capability.token, capability.attempt, {
          op,
          args: args as Record<string, typeof Schema.Json.Type>,
          ...(body === undefined ? {} : { body })
        })
    };
  });

  it.effect(
    "say nothing was sent when the door refuses and the reply can't fit the call tree",
    () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const limit = 64 * 1024 * 1024;
        const args = generateArgs();
        const requestBytes = new TextEncoder().encode(
          JSON.stringify({ op: "models.generate", args })
        ).byteLength;
        const tight = yield* relay(
          scene,
          scripted(() => text("never")),
          {
            treeBytes: limit - requestBytes - 40,
            reauthorize: Effect.fail(new Runtime.SessionExpired({}))
          }
        );
        assert.deepInclude(yield* tight.send("models.generate", args), {
          ok: false,
          details: { sent: false }
        });
      }).pipe(Effect.scoped)
  );

  it.effect("record a model call refused for its file body before the handler runs", () =>
    Effect.gen(function* () {
      events.length = 0;
      const scene = yield* setup();
      const action = yield* relay(
        scene,
        scripted(() => text("never"))
      );
      const reply = yield* action.send("models.generate", generateArgs(), {
        bytes: new Uint8Array([1, 2, 3]),
        contentType: "application/octet-stream"
      });
      assert.deepInclude(reply, { ok: false, code: "invalid_request", details: { sent: false } });
      yield* settled;
      assert.deepInclude(
        modelEvents().map((event) => [event.code, event.sent]),
        ["invalid_request", false]
      );
    }).pipe(Effect.scoped)
  );

  it.effect("time a slow door from its own start, and journal it as a failure, nothing sent", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      // 2.6 s left, 800 ms of it spent opening the journal row: the door has until 1.6 s.
      const slow = yield* relay(
        scene,
        scripted(() => text("never")),
        {
          deadlineMs: 2_600,
          journalMs: 800,
          reauthorize: Effect.sleep("3 seconds").pipe(Effect.as(scene.binding().identity!))
        }
      );
      const started = Date.now();
      const reply = yield* slow.send("models.generate", generateArgs());
      const elapsed = Date.now() - started;
      assert.deepInclude(reply, { ok: false, code: "timeout", details: { sent: false } });
      assert.isAbove(elapsed, 1_400);
      assert.isBelow(elapsed, 1_900, "the cut-off, not the cut-off plus the journal write");
      const [row] = yield* sql<{ readonly outcome: string; readonly outcome_code: string }>`
        SELECT outcome, outcome_code FROM runtime_calls
        WHERE company_id = ${scene.owner.company.id} AND op = 'models.generate'`;
      assert.deepStrictEqual(row, { outcome: "failure", outcome_code: "timeout" });
    }).pipe(Effect.scoped)
  );

  it.effect(
    "journal a call ended while it waited at the host as a failure, and one ended after it was sent as unknown",
    () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const provider = scripted((_, body) => (held(body) ? "hang" : text("answered")));
        const admission = yield* Admission.Admission;
        const action = yield* relay(scene, provider);
        // The first is sent and held, with the provider's one place.
        const sent = yield* Effect.forkChild(action.send("models.generate", generateArgs("hold")));
        while (provider.sent.length === 0) yield* Effect.sleep("5 millis");
        // The second is in the host's queue once a probe that may not wait is refused for the
        // queue's one place rather than the provider's; before that, it is refused for the
        // provider's, and either way it takes nothing.
        const queued = yield* Effect.forkChild(action.send("models.generate", generateArgs()));
        const probe = Effect.flip(Effect.scoped(admission.acquire(scene.provider.id, 0)));
        let refused = yield* probe;
        for (let tries = 0; tries < 1_000 && refused.limitId !== "models.queue.waiting"; tries++) {
          yield* Effect.sleep("2 millis");
          refused = yield* probe;
        }
        assert.strictEqual(refused.limitId, "models.queue.waiting");
        assert.strictEqual(provider.sent.length, 1);
        // Ended there, and every callback's work finished, journal rows written, before reading.
        assert.isTrue(yield* action.settle);
        yield* Fiber.join(sent);
        yield* Fiber.join(queued);
        const rows = yield* sql<{ readonly outcome: string; readonly outcome_code: string }>`
          SELECT outcome, outcome_code FROM runtime_calls
          WHERE company_id = ${scene.owner.company.id} AND op = 'models.generate'
          ORDER BY at, id`;
        assert.deepStrictEqual(rows, [
          { outcome: "unknown", outcome_code: "unknown_outcome" },
          { outcome: "failure", outcome_code: "access_denied" }
        ]);
      }).pipe(Effect.scoped)
  );
  it.effect("journal what the caller was told when the action ends at a stalled door", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const stalled = yield* relay(
        scene,
        scripted(() => text("never")),
        {
          reauthorize: Effect.never
        }
      );
      const waiting = yield* Effect.forkChild(stalled.send("models.generate", generateArgs()));
      yield* Effect.sleep("200 millis");
      yield* stalled.end;
      const reply = yield* Fiber.join(waiting);
      assert.deepInclude(reply, { ok: false, code: "access_denied", details: { sent: false } });
      yield* Effect.sleep("100 millis");
      const [row] = yield* sql<{ readonly outcome: string; readonly outcome_code: string }>`
        SELECT outcome, outcome_code FROM runtime_calls
        WHERE company_id = ${scene.owner.company.id} AND op = 'models.generate'`;
      assert.deepStrictEqual(row, { outcome: "failure", outcome_code: "access_denied" });
    }).pipe(Effect.scoped)
  );

  it.effect("journal a refused connection as a failure, nothing sent", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const port = yield* Effect.callback<number>((resume) => {
        const probe = createNetServer();
        probe.listen(0, "127.0.0.1", () => {
          const address = probe.address();
          probe.close(() =>
            resume(
              Effect.succeed(typeof address === "object" && address !== null ? address.port : 0)
            )
          );
        });
      });
      // The real fetch, at a port nobody listens on.
      const refused = yield* relay(scene, {
        sent: [],
        source: Source.makeAt(`http://127.0.0.1:${port}`).pipe(
          Effect.provide(FetchHttpClient.layer)
        )
      });
      const reply = yield* refused.send("models.generate", generateArgs());
      assert.deepInclude(reply, {
        ok: false,
        code: "source_unavailable",
        details: { sent: false, reason: "unreachable" }
      });
      yield* Effect.sleep("100 millis");
      const [row] = yield* sql<{ readonly outcome: string; readonly outcome_code: string }>`
        SELECT outcome, outcome_code FROM runtime_calls
        WHERE company_id = ${scene.owner.company.id} AND op = 'models.generate'`;
      assert.deepStrictEqual(row, { outcome: "failure", outcome_code: "source_unavailable" });
    }).pipe(Effect.scoped)
  );

  it.effect("journal a connection dropped after dispatch as unknown, the refusal saying sent", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const dropped = yield* relay(
        scene,
        scripted(() => "reset")
      );
      const reply = yield* dropped.send("models.generate", generateArgs());
      assert.deepInclude(reply, {
        ok: false,
        code: "source_unavailable",
        details: { sent: true, reason: "unreachable" }
      });
      yield* Effect.sleep("100 millis");
      const [row] = yield* sql<{ readonly outcome: string; readonly outcome_code: string }>`
        SELECT outcome, outcome_code FROM runtime_calls
        WHERE company_id = ${scene.owner.company.id} AND op = 'models.generate'`;
      assert.deepStrictEqual(row, { outcome: "unknown", outcome_code: "unknown_outcome" });
    }).pipe(Effect.scoped)
  );

  it.effect("end a model call whose door is slow at its cut-off, nothing sent", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const slow = yield* relay(
        scene,
        scripted(() => text("never")),
        {
          deadlineMs: 2_600,
          reauthorize: Effect.sleep("3 seconds").pipe(Effect.as(scene.binding().identity!))
        }
      );
      const started = Date.now();
      const reply = yield* slow.send("models.generate", generateArgs());
      assert.deepInclude(reply, {
        ok: false,
        code: "timeout",
        limitId: "models.cutoff",
        details: { sent: false }
      });
      assert.isBelow(Date.now() - started, 2_200, "answered at the cut-off, not the deadline");
    }).pipe(Effect.scoped)
  );

  it.effect(
    "relay through the gateway whether anything was sent, early refusals and slow lookups included",
    () =>
      Effect.gen(function* () {
        events.length = 0;
        const scene = yield* setup();
        const query = yield* relay(
          scene,
          scripted(() => text("never")),
          { kind: "query" }
        );
        assert.deepInclude(yield* query.send("models.generate", generateArgs()), {
          ok: false,
          code: "access_denied",
          details: { sent: false }
        });
        const slow = yield* relay(
          scene,
          scripted(() => text("never")),
          {
            deadlineMs: 2_600,
            // The final read, the one that loads the key, takes longer than the action has left.
            store: (store) => ({
              ...store,
              modelCall: (input) =>
                input.key
                  ? Effect.sleep("3 seconds").pipe(Effect.andThen(store.modelCall(input)))
                  : store.modelCall(input)
            })
          }
        );
        assert.deepInclude(yield* slow.send("models.generate", generateArgs()), {
          ok: false,
          code: "timeout",
          details: { sent: false }
        });
        const refused = yield* relay(
          scene,
          scripted(() =>
            json({ error: { type: "invalid_request_error", code: "invalid_api_key" } }, 401)
          )
        );
        assert.deepInclude(yield* refused.send("models.generate", generateArgs()), {
          ok: false,
          code: "source_unavailable",
          details: { sent: true, reason: "key", upstreamStatus: 401 }
        });
        yield* settled;
        // The query's refusal is an attempt the host saw, with its own event.
        assert.deepInclude(
          modelEvents().map((event) => [event.code, event.sent, event.modelKind]),
          ["access_denied", false, "text"]
        );
      }).pipe(Effect.scoped)
  );

  it.effect("keep a model's answer when the call tree's bytes run out after it was sent", () =>
    Effect.gen(function* () {
      const scene = yield* setup();
      const limit = 64 * 1024 * 1024;
      const tight = yield* relay(
        scene,
        scripted(() => text("x".repeat(4_000))),
        {
          treeBytes: limit - 1_000
        }
      );
      const reply = yield* tight.send("models.generate", generateArgs("short"));
      assert.isTrue(reply.ok, JSON.stringify(reply).slice(0, 200));
    }).pipe(Effect.scoped)
  );

  it.effect("give a refused fifth call an attempt event of its own", () =>
    Effect.gen(function* () {
      events.length = 0;
      const scene = yield* setup();
      // Four calls held at the pool step, inside the handler, each counted as running.
      const action = yield* relay(
        scene,
        scripted(() => "hang"),
        { modelPool: Effect.never }
      );
      const running = yield* Effect.forEach([1, 2, 3, 4], () =>
        Effect.forkChild(action.send("models.generate", generateArgs()))
      );
      yield* Effect.sleep("100 millis");
      assert.deepInclude(yield* action.send("models.generate", generateArgs()), {
        ok: false,
        code: "busy",
        limitId: "models.calls.inFlight"
      });
      yield* settled;
      assert.deepInclude(
        modelEvents().map((event) => [event.code, event.sent]),
        ["busy", false]
      );
      yield* Fiber.interruptAll(running);
    }).pipe(Effect.scoped)
  );

  it.effect("record a call its action left open after sending it as sent and unanswered", () =>
    Effect.gen(function* () {
      events.length = 0;
      const scene = yield* setup();
      const provider = scripted(() => "hang");
      const made = yield* handlers(provider);
      // The action ends while the provider still holds the request: its work is interrupted.
      const open = yield* Effect.forkChild(
        call(made, "models.generate", generateArgs(), scene.binding())
      );
      while (provider.sent.length === 0) yield* Effect.sleep(10);
      yield* Fiber.interrupt(open);
      yield* settled;
      assert.deepStrictEqual(
        modelEvents().map((event) => [event.code, event.sent, event.outcome]),
        [[undefined, true, "interrupted"]]
      );
    }).pipe(Effect.scoped)
  );
  it.effect("record the pool move's peaks on the action's event, not the attempt's", () =>
    Effect.gen(function* () {
      events.length = 0;
      const scene = yield* setup();
      const wide = yield* WideEvents.WideEvents;
      const limit = (limitId: string, value: number) =>
        new OperatingLimits.EffectiveLimit({
          companyId: scene.owner.company.id,
          limitId,
          value,
          overrideValue: null,
          configRevision: new OperatingLimits.ConfigRevision({
            deploymentRevision: "test",
            overrideRevision: "0"
          })
        });
      const slots = ActionSlots.make({ replica: 64, deploymentRevision: "test" });
      const slot = yield* slots.admit(
        {
          companyId: scene.owner.company.id,
          patchId: "desk",
          userId: scene.owner.user.id,
          caller: "page"
        },
        { company: limit("tier2.actions.company", 8), viewer: limit("tier2.actions.viewer", 2) }
      );
      yield* wide.withEvent(
        { type: "request" },
        Effect.gen(function* () {
          const action = yield* relay(scene, ordinary, {
            modelPool: slot
              .transfer({
                company: limit("tier2.models.company", 24),
                viewer: limit("tier2.models.viewer", 4)
              })
              .pipe(
                Effect.catchTags({
                  SlotReleased: (cause) => Effect.fail(new Runtime.AccessDenied({ cause }))
                })
              )
          });
          assert.isTrue((yield* action.send("models.generate", generateArgs())).ok);
        }).pipe(Effect.scoped)
      );
      yield* settled;
      const pool = (event: WideEvents.WideEvent) =>
        (event.limits ?? []).filter((entry) => entry.limitId.startsWith("tier2.models.")).length;
      const request = events.find((event) => event.type === "request");
      assert.strictEqual(pool(request!), 3, "the action's event has the pool's three limits");
      for (const event of modelEvents()) assert.strictEqual(pool(event), 0);
    })
  );

  it.effect(
    "answer a call whose provider reports a count past what a row holds, keeping that count unknown everywhere",
    () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const action = yield* relay(
          scene,
          scripted(() =>
            json({
              id: "resp_3",
              object: "response",
              created_at: 1,
              model: "gpt-test",
              status: "completed",
              output: [
                {
                  type: "message",
                  id: "msg_3",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "A short answer.", annotations: [] }]
                }
              ],
              usage: { input_tokens: 3_000_000_000, output_tokens: 3, total_tokens: 3_000_000_003 }
            })
          )
        );
        const reply = yield* action.send("models.generate", generateArgs());
        assert.deepStrictEqual(reply.ok && "value" in reply ? reply.value : reply, {
          text: "A short answer.",
          usage: { inputTokens: null, outputTokens: 3 }
        });
        assert.isTrue(yield* action.settle);
        yield* landed(scene.writer.id);
        assert.deepStrictEqual(
          yield* sql`SELECT outcome, input_tokens AS "inputTokens", output_tokens AS "outputTokens"
            FROM runtime_calls WHERE company_id = ${scene.owner.company.id}`,
          [{ outcome: "success", inputTokens: null, outputTokens: 3 }]
        );
        assert.deepStrictEqual(
          (yield* scene.store.modelRoleWeek(scene.who.companyId)).get(scene.writer.id),
          {
            calls: 1,
            failures: 0,
            inputTokens: 0,
            outputTokens: 3,
            inputUnreported: 1,
            outputUnreported: 0
          }
        );
      }).pipe(Effect.scoped)
  );

  it.effect(
    "keep markers in a successful and a refused answer out of the journal, the record, logs, spans, the role's day and its calls dialog, which keep the model and tokens",
    () =>
      Effect.gen(function* () {
        events.length = 0;
        const scene = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const answerMarker = "ANSWER-MARKER-5b0e";
        const refusalMarker = "REFUSAL-MARKER-c71a";
        const logs: string[] = [];
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          }
        });
        const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.withTracer(tracer),
            Effect.provide(
              Logger.layer(
                [
                  Logger.make(
                    (options) =>
                      void logs.push(JSON.stringify(Logger.formatStructured.log(options)))
                  )
                ],
                {
                  mergeWithExisting: true
                }
              )
            )
          );
        const answered = yield* relay(
          scene,
          scripted(() => text(answerMarker))
        );
        const ok = yield* observed(answered.send("models.generate", generateArgs()));
        assert.include(JSON.stringify(ok), answerMarker, "the patch gets its answer");
        const declined = yield* relay(
          scene,
          scripted(() =>
            json({
              id: "resp_2",
              object: "response",
              created_at: 1,
              model: "gpt-test",
              status: "completed",
              output: [
                {
                  type: "message",
                  id: "msg_2",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "refusal", refusal: `I won't: ${refusalMarker} ${INPUT}` }]
                }
              ],
              usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 }
            })
          )
        );
        const refusedReply = yield* observed(declined.send("models.generate", generateArgs()));
        assert.deepInclude(refusedReply, { ok: false, code: "model_refused" });
        // Both actions end as their returns would, their calls' rows finished, and both counts land.
        assert.isTrue(yield* answered.settle);
        assert.isTrue(yield* declined.settle);
        yield* landed(scene.writer.id, scene.writer.id);
        const days = yield* sql`SELECT * FROM model_role_days
          WHERE company_id = ${scene.owner.company.id}`;
        assert.deepInclude(days[0], { role_id: scene.writer.id, calls: 2, failures: 1 });
        const journal =
          yield* sql`SELECT * FROM runtime_calls WHERE company_id = ${scene.owner.company.id}`;
        assert.isAbove(journal.length, 1);
        // Each row keeps the role's model and what the provider counted, the refusal's too.
        assert.deepStrictEqual(
          yield* sql`SELECT outcome, model, input_tokens AS "inputTokens",
              output_tokens AS "outputTokens"
            FROM runtime_calls WHERE company_id = ${scene.owner.company.id} ORDER BY at, id`,
          [
            { outcome: "success", model: "gpt-test", inputTokens: 5, outputTokens: 3 },
            { outcome: "failure", model: "gpt-test", inputTokens: 5, outputTokens: 3 }
          ]
        );
        // The role's calls as its admin opens them: both, and nothing either said.
        const dialog = yield* Pages.read(
          `/settings/integrations/models?calls=${encodeURIComponent(scene.writer.id)}`,
          scene.owner.user
        );
        assert.strictEqual(dialog.status, 200);
        assert.include(dialog.html, "model_refused");
        assert.include(dialog.html, "5 in · 3 out");
        assert.isAbove(spans.length, 0);
        for (const line of [
          JSON.stringify(refusedReply),
          JSON.stringify(journal),
          JSON.stringify(days),
          ...modelEvents().map((event) => JSON.stringify(event)),
          ...logs,
          ...spans.map((span) =>
            JSON.stringify({
              name: span.name,
              attributes: [...span.attributes],
              events: span.events
            })
          ),
          dialog.html
        ]) {
          for (const marker of [answerMarker, refusalMarker, INPUT, KEY])
            assert.notInclude(line, marker);
        }
      }).pipe(Effect.scoped)
  );
});

describe("model refusals on the wire", () => {
  it("carry their code, limit, retry and whether anything was sent through the guest's codec", () => {
    const decodeReply = Schema.decodeUnknownSync(GuestProtocol.CallbackReply, {
      onExcessProperty: "error"
    });
    const decodeFailure = Schema.decodeUnknownSync(RuntimeFailure, { onExcessProperty: "error" });
    const cases: ReadonlyArray<readonly [Runtime.RuntimeError, Record<string, unknown>]> = [
      [
        new Errors.Timeout({ sent: false, milliseconds: 1_500 }),
        { code: "timeout", limitId: "models.send.floor", details: { sent: false } }
      ],
      [
        new Errors.Timeout({ sent: true, milliseconds: 58_000 }),
        { code: "timeout", limitId: "models.cutoff", details: { sent: true } }
      ],
      [
        new Errors.RateLimited({ limit: "requests", retryAfterSeconds: 7 }),
        { code: "source_rate_limited", retryAfter: 7, details: { sent: true, limit: "requests" } }
      ],
      [new Errors.Refused({}), { code: "model_refused", details: { sent: true } }],
      [
        new Errors.OutputTruncated({ maxOutputTokens: 64 }),
        { code: "output_truncated", details: { sent: true, maxOutputTokens: 64 } }
      ],
      [new Errors.ShapeMismatch({}), { code: "shape_mismatch", details: { sent: true } }],
      [
        new Errors.Unavailable({ reason: "provider", sent: true, upstreamStatus: 500 }),
        {
          code: "source_unavailable",
          details: { sent: true, reason: "provider", upstreamStatus: 500 }
        }
      ],
      [
        new Errors.TooLarge({ limitId: "models.answer.bytes" }),
        { code: "too_large", limitId: "models.answer.bytes", details: { sent: true } }
      ],
      [
        new Errors.InvalidRequest({ reason: "provider", sent: true, upstreamStatus: 400 }),
        {
          code: "invalid_request",
          details: { sent: true, reason: "provider", upstreamStatus: 400 }
        }
      ],
      [
        new Errors.Busy({ limitId: "models.outbound.host", value: 64, waitedMs: 0 }),
        { code: "busy", limitId: "models.outbound.host", retryAfter: 1, details: { sent: false } }
      ]
    ];
    for (const [error, expected] of cases) {
      const failure = Runtime.toFailure(error);
      assert.deepInclude(decodeFailure(failure), expected);
      assert.deepInclude(decodeReply(failure), expected);
    }
  });
});
