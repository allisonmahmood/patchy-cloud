// @effect-diagnostics nodeBuiltinImport:off -- a stub instance answers on a real socket, as an older host or a proxy would.
import { createServer, type ServerResponse } from "node:http";
import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  authorizationClient,
  CURRENT_RELEASE,
  DevModelsGroup,
  makeClient,
  type Manifest,
  type ModelsDecided,
  RuntimeFailure,
  WIRE_VERSION
} from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { AgentConnections, Authorization, MachineTokens } from "@patchy/auth";
import { Teams } from "@patchy/companies";
import { ContractLimits, Limits } from "@patchy/limits";
import {
  Binding,
  CallbackGateway,
  InvocationCapabilities,
  LoadedVersions,
  Runtime,
  RuntimeLog
} from "@patchy/runtime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import { stalledUpload } from "../../../../test/socket.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Admission from "./Admission.js";
import * as Counts from "./Counts.js";
import * as Dev from "./Dev.js";
import * as DevCalls from "./DevCalls.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Network from "./Network.js";
import * as Operations from "./Operations.js";
import * as Source from "./Source.js";

/**
 * `patchy dev`'s model calls end to end below the CLI: the repo's dev binding in an action, the
 * instance's dev door on a socket over a migrated database and the host's admission queue, and
 * the fake provider the role's provider is sent to, through a transport that records each final
 * request. One provider request runs at a time and one call may wait, so a test can hold a call in
 * the queue. Order comes from barriers: the queue saying it was asked and holding a waiter, the
 * transport saying a request arrived, the fake saying it finished with one, the event sink saying
 * an attempt settled, and the database saying statements wait on a row. Time comes from the
 * suite's clock, which a test moves forward, and an action's deadline is eight seconds here. No
 * real provider is ever called.
 */

const KEY = "sk-dev-calls-key-marker";
const AZURE_KEY = "azure-dev-calls-key-marker";
const ROUTER_KEY = "sk-or-v1-dev-calls-key-marker";
const INPUT = "INPUT-MARKER-dev-4f1c";
/**
 * The suite's `models.dev.calls.perMinute` and `tier2.action.deadline`. A layer's references
 * reach the door it serves, not a test's own body, so the tests read them from here.
 */
const PER_MINUTE = 6;
const CEILING = 8_000;
const FLOOR = 2_000;

/** The suite's clock: the real one, moved forward by `skew` when a test makes time pass. */
const time = { skew: 0 };
const live = Clock.Clock.defaultValue();
const clock: Clock.Clock = {
  currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe() + time.skew,
  currentTimeMillis: Effect.sync(() => live.currentTimeMillisUnsafe() + time.skew),
  currentTimeNanosUnsafe: () =>
    live.currentTimeNanosUnsafe() + BigInt(time.skew) * BigInt(1_000_000),
  currentTimeNanos: Effect.sync(
    () => live.currentTimeNanosUnsafe() + BigInt(time.skew) * BigInt(1_000_000)
  ),
  monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: live.monotonicTimeNanos,
  sleep: (duration) => live.sleep(duration)
};
const now = () => clock.currentTimeMillisUnsafe();

/** One request the provider transport received, as Patchy sent it. */
interface Arrival {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly apiKey: string | undefined;
  readonly model: unknown;
  readonly body: string;
}
/** What the suite watches, as it happens. */
class Probes extends Context.Service<
  Probes,
  {
    /** A provider record's id each time a call asks the host's admission queue. */
    readonly asked: Queue.Queue<string>;
    /** Each request as the transport receives it, before the fake does. */
    readonly arrivals: Queue.Queue<Arrival>;
    /** Each request the fake has finished with: answered, dropped or closed by its caller. */
    readonly settled: Queue.Queue<Fake.Entry>;
    /** Each wide event as the sink writes it. */
    readonly written: Queue.Queue<WideEvents.WideEvent>;
    /** Each role's day count as the host's lane lands it. */
    readonly counted: Queue.Queue<Counts.Count>;
  }
>()("test/DevCalls/Probes") {}
const probes = Layer.effect(
  Probes,
  Effect.all({
    asked: Queue.unbounded<string>(),
    arrivals: Queue.unbounded<Arrival>(),
    settled: Queue.unbounded<Fake.Entry>(),
    written: Queue.unbounded<WideEvents.WideEvent>(),
    counted: Queue.unbounded<Counts.Count>()
  })
);
const events: WideEvents.WideEvent[] = [];
const requests: Arrival[] = [];
/** Each provider record a call asked the queue for, in order. */
const askedFor: string[] = [];
const logs: string[] = [];
const spans: Tracer.NativeSpan[] = [];
const tracer = Tracer.make({
  span: (options) => {
    const span = new Tracer.NativeSpan(options);
    spans.push(span);
    return span;
  }
});
/** How many times a call read the role with the provider's key, which is the key unsealed. */
const unsealed = { count: 0 };
/** Whether the host is draining. */
const drain = { on: false };

/** Faults a test lands at one moment; each runs once and clears. */
const hooks: {
  /** Just before the final check reads the role with its key. */
  finalRead?: Effect.Effect<void, unknown>;
  /** While the door checks the token. */
  authenticate?: Effect.Effect<void, unknown>;
  /**
   * Inside the final check's snapshot, once the machine key has passed and before the role is
   * read: says it has `reached` there, then waits until the test has `applied` its changes.
   */
  inSnapshot?: {
    readonly reached: Deferred.Deferred<void>;
    readonly applied: Deferred.Deferred<void>;
  };
} = {};
const once = (name: "finalRead" | "authenticate") =>
  Effect.suspend(() => {
    const hook = hooks[name];
    delete hooks[name];
    return hook === undefined ? Effect.void : Effect.orDie(hook);
  });
const inSnapshot = Effect.suspend(() => {
  const hook = hooks.inSnapshot;
  delete hooks.inSnapshot;
  return hook === undefined
    ? Effect.void
    : Deferred.succeed(hook.reached, undefined).pipe(Effect.andThen(Deferred.await(hook.applied)));
});

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    PATCHY_MODELS: "true",
    PATCHY_LIMITS_JSON: JSON.stringify({
      "models.outbound.provider": 1,
      "models.queue.waiting": 1
    })
  })
);
/**
 * The store as the door and the host's count lane read it, with the final read's fault and
 * count, saying as each role's day count lands.
 */
const store = Layer.effect(
  ConnectionStore.ConnectionStore,
  Effect.gen(function* () {
    const real = yield* ConnectionStore.ConnectionStore;
    const { counted } = yield* Probes;
    return ConnectionStore.ConnectionStore.of({
      ...real,
      countModelCall: (count) =>
        real.countModelCall(count).pipe(Effect.andThen(Queue.offer(counted, count))),
      modelCall: (input) =>
        input.key
          ? Effect.suspend(() => {
              unsealed.count++;
              return Effect.andThen(once("finalRead"), real.modelCall(input));
            })
          : real.modelCall(input)
    });
  })
);
/** The machine keys as the door and its bearer check read them, with their faults. */
const tokens = Layer.effect(
  MachineTokens.MachineTokens,
  Effect.gen(function* () {
    const real = yield* MachineTokens.MachineTokens;
    return MachineTokens.MachineTokens.of({
      ...real,
      authenticate: (token) => Effect.andThen(once("authenticate"), real.authenticate(token)),
      valid: (input) =>
        real.valid(input).pipe(Effect.tap((valid) => (valid ? inSnapshot : Effect.void)))
    });
  })
);
/**
 * The host's real admission queue, saying each time a call asks it. A test's own look at the
 * queue asks it until 0, and isn't counted.
 */
const admission = Layer.effect(
  Admission.Admission,
  Effect.gen(function* () {
    const real = yield* Admission.make;
    const { asked } = yield* Probes;
    return Admission.Admission.of({
      acquire: (provider, until) =>
        until === 0
          ? real.acquire(provider, until)
          : Effect.sync(() => void askedFor.push(provider)).pipe(
              Effect.andThen(Queue.offer(asked, provider)),
              Effect.andThen(real.acquire(provider, until))
            )
    });
  })
).pipe(Layer.provide(config));

/** The fake provider the suite's roles are mapped to. */
class Provider extends Context.Service<Provider, Fake.Fake>()("test/DevCalls/Provider") {}
/**
 * The provider's transport: each final request recorded as sent, then handed to the fake, except
 * one whose body asks for `[echo]`, refused as a provider can, quoting the key and the request,
 * one asking for `[tokens]`, answered with an input count past what a call's row holds, and one
 * asking for `[slow]`, limited as Azure OpenAI limits, for a second and a half.
 */
const transport = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const fetch = yield* HttpClient.HttpClient;
    const { arrivals } = yield* Probes;
    return HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const arrival: Arrival = {
          path: url.pathname,
          authorization: request.headers["authorization"],
          apiKey: request.headers["api-key"],
          model: (JSON.parse(body) as { readonly model?: unknown }).model,
          body
        };
        requests.push(arrival);
        yield* Queue.offer(arrivals, arrival);
        if (body.includes("[echo]"))
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                error: {
                  type: "invalid_request_error",
                  message: `Incorrect API key provided: ${arrival.authorization}. You sent: ${body}`
                }
              }),
              { status: 400, headers: { "content-type": "application/json" } }
            )
          );
        if (body.includes("[tokens]"))
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                id: "resp_tokens",
                object: "response",
                created_at: 1,
                model: "gpt-5-mini",
                status: "completed",
                output: [
                  {
                    type: "message",
                    id: "msg_tokens",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: "A short answer.", annotations: [] }]
                  }
                ],
                usage: {
                  input_tokens: 3_000_000_000,
                  output_tokens: 3,
                  total_tokens: 3_000_000_003
                }
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          );
        if (body.includes("[slow]"))
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                error: { code: "429", message: "Rate limit is exceeded. Try again in 2 seconds." }
              }),
              {
                status: 429,
                headers: { "content-type": "application/json", "retry-after-ms": "1500" }
              }
            )
          );
        return yield* fetch.execute(request);
      })
    );
  })
).pipe(Layer.provide(FetchHttpClient.layer));
/** Every name the suite's dial was asked to resolve; with `refuse`, none resolves. */
const lookups = { asked: [] as Array<string>, refuse: false };
/** The dev runner's loopback network to the fake's gateway, recording into `lookups`. */
const recordedNetwork = (fake: Fake.Fake) =>
  Layer.effect(
    Network.Network,
    Effect.gen(function* () {
      const loopback = yield* Network.Network;
      return Network.Network.of({
        ...loopback,
        resolve: (host) =>
          Effect.suspend(() => {
            lookups.asked.push(host);
            return lookups.refuse
              ? Effect.fail(new Network.LookupFailed({ host, reason: "ENOTFOUND" }))
              : loopback.resolve(host);
          })
      });
    })
  ).pipe(Layer.provide(Network.loopback(() => (fake.gateway === undefined ? [] : [fake.gateway]))));
/**
 * OpenAI at the fake, but for a decision whose input asks for `[nan]`: sent past the final check,
 * then answered with a probability no JSON can carry, which a model answer's own schema takes.
 */
const source = Layer.effect(
  Source.Source,
  Effect.gen(function* () {
    const fake = yield* Provider;
    const real = yield* Source.makeOn(fake.url).pipe(Effect.provide(recordedNetwork(fake)));
    return Source.Source.of({
      check: real.check,
      models: real.models,
      generate: real.generate,
      decide: (target, args, dispatch) =>
        JSON.stringify(args.input).includes("[nan]")
          ? Effect.gen(function* () {
              yield* dispatch.beforeSend;
              dispatch.attempt.sent = true;
              return {
                answers: { team: { choice: "billing", probabilities: { billing: Number.NaN } } },
                usage: { inputTokens: 1, outputTokens: 0 }
              } satisfies ModelsDecided;
            })
          : real.decide(target, args, dispatch)
    });
  })
).pipe(Layer.provide(transport));
const provider = Layer.effect(
  Provider,
  Effect.gen(function* () {
    const { settled } = yield* Probes;
    return yield* Fake.start({
      gateway: true,
      onEntry: (entry) => void Queue.offerUnsafe(settled, entry)
    });
  })
);
const recording = WideEvents.layerWithSink.pipe(
  Layer.provide(
    Layer.effect(
      WideEvents.Sink,
      Probes.use(({ written }) =>
        Effect.succeed({
          write: (event: WideEvents.WideEvent) =>
            Effect.sync(() => {
              events.push(event);
              Queue.offerUnsafe(written, event);
            })
        })
      )
    )
  )
);
/**
 * Every log line the suite makes, structured, with its annotations, spans and cause, and every
 * span, for what must never reach them.
 */
const observed = Layer.mergeAll(
  Logger.layer(
    [
      Logger.make((options) => void logs.push(JSON.stringify(Logger.formatStructured.log(options))))
    ],
    { mergeWithExisting: true }
  ),
  Layer.succeed(Tracer.Tracer, tracer)
);

/** The runtime this door drains with, draining while `drain.on`; it serves no published versions. */
const runtime = Layer.effect(
  Runtime.Runtime,
  Effect.map(
    Runtime.make(
      {},
      {
        origin: "https://patchy.example",
        identity: () => Effect.fail(new Runtime.AccessDenied({}))
      }
    ),
    (real) => Runtime.Runtime.of({ ...real, draining: Effect.sync(() => drain.on) })
  )
).pipe(
  Layer.provide(
    Layer.succeed(LoadedVersions.LoadedVersions, {
      findForViewer(this: LoadedVersions.LoadedVersions["Service"], patchId) {
        return this.find(patchId);
      },
      find: () => Effect.succeed(Option.none())
    })
  )
);

const layer = HttpRouter.serve(
  HttpApiBuilder.layer(HttpApi.make("patchy").add(DevModelsGroup)).pipe(
    Layer.provide(
      DevCalls.layer.pipe(
        Layer.provide(config),
        Layer.provide([store, tokens, Counts.layer.pipe(Layer.provide([store, config]))])
      )
    ),
    Layer.provide(Authorization.layer.pipe(Layer.provide(tokens)))
  ),
  { disableLogger: true, disableListenLog: true }
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(runtime),
  Layer.provideMerge(
    Layer.mergeAll(
      recording,
      MachineTokens.layer,
      AgentConnections.layer,
      Limits.layer,
      source,
      admission
    )
  ),
  Layer.provideMerge(provider),
  Layer.provideMerge(probes),
  Layer.provideMerge(Pages.services(PidgeonSource.layer)),
  Layer.provide(
    Layer.succeed(ContractLimits.overrides, {
      "models.dev.calls.perMinute": PER_MINUTE,
      "tier2.action.deadline": CEILING
    })
  ),
  Layer.provide(observed),
  Layer.provide(Layer.succeed(Clock.Clock, clock))
);

const origin = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer;
  if (server.address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
  return `http://127.0.0.1:${server.address.port}`;
});
const port = Effect.map(origin, (url) => Number(new URL(url).port));

let companies = 0;
/**
 * A company with an OpenAI key and two roles on it, `triage` deciding and `writer` writing, an
 * admin and a member, each with this machine's key, and the repo's declarations of both roles.
 */
const setup = Effect.fn(function* () {
  const owner = yield* Pages.createCompany(`dev-models-${++companies}`);
  const member = yield* Pages.addMember(owner);
  const connections = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const provider = yield* connections.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make(KEY)
  });
  const role = (handle: string, kind: "decision" | "text") =>
    connections.createRole({
      ...who,
      handle,
      kind,
      description: handle,
      providerId: provider.id,
      model: kind === "decision" ? "gpt-6-luna" : "gpt-5-mini"
    });
  const triage = yield* role("triage", "decision");
  const writer = yield* role("writer", "text");
  const machines = yield* MachineTokens.MachineTokens;
  const ownerKey = yield* machines.mint({ userId: owner.user.id, name: "Owner laptop" });
  const memberKey = yield* machines.mint({ userId: member.id, name: "Member laptop" });
  const uses: (typeof Manifest.Type)["uses"] = {
    triage: { kind: "models", handle: "triage", id: triage.id, revision: triage.metadataRevision },
    writer: { kind: "models", handle: "writer", id: writer.id, revision: writer.metadataRevision }
  };
  return {
    owner,
    member,
    connections,
    who,
    provider,
    triage,
    writer,
    keys: { owner: ownerKey.token, member: memberKey.token },
    machines: { owner: ownerKey.id, member: memberKey.id },
    uses
  };
});
type Scene = Effect.Success<ReturnType<typeof setup>>;

/** A local tier 2 dev binding for the repo, as `patchy dev` admits its developer's viewer. */
const local = (scene: Scene, deadline: number) => {
  const viewer = {
    user: { id: scene.owner.user.id, email: scene.owner.user.email, name: scene.owner.user.name },
    company: {
      id: scene.owner.company.id,
      handle: scene.owner.company.handle,
      name: scene.owner.company.name
    },
    admin: true
  };
  return Binding.Binding.of({
    patchId: "localdev0000",
    versionId: "ver_000000000000000000000000",
    companyId: scene.owner.company.id,
    scope: "company",
    wireVersion: WIRE_VERSION,
    manifest: {
      manifestVersion: 1,
      release: CURRENT_RELEASE,
      tier: 2,
      tables: {},
      files: {},
      uses: scene.uses
    },
    identity: viewer,
    reauthorize: Effect.succeed(viewer),
    principal: { userId: viewer.user.id },
    correlationId: "local-dev-call",
    deadline
  });
};

const questions = {
  team: {
    type: "choice",
    instructions: "Which team handles it?",
    options: { billing: "Charges and refunds", technical: "Bugs and outages" }
  }
};
const text = (input: string) => ({
  connection: "writer",
  instructions: "Summarise it.",
  input,
  maxOutputTokens: 64
});

/** The repo's model handlers in `patchy dev`, sending to `apiUrl` with `token`. */
const handlers = (token: string, apiUrl?: string) =>
  Effect.gen(function* () {
    return yield* Dev.handlers({
      apiUrl: apiUrl ?? (yield* origin),
      token: Option.some(Redacted.make(token))
    }).pipe(Effect.provide(FetchHttpClient.layer));
  });
/**
 * One action's model call through the repo's dev binding in `patchy dev`, with `token`, its action
 * ending `ms` from now by the suite's clock.
 */
const ask = (
  scene: Scene,
  token: string,
  op: "models.decide" | "models.generate",
  args: unknown,
  ms = 60_000,
  apiUrl?: string
) =>
  Effect.gen(function* () {
    const made = yield* handlers(token, apiUrl);
    return yield* made[op].run(args).pipe(
      Effect.provideService(Binding.Binding, local(scene, now() + ms)),
      // The suite's clock, as the door has it.
      Effect.provideService(Clock.Clock, clock)
    );
  });
const write = (scene: Scene, token: string, input: string, ms?: number) =>
  ask(scene, token, "models.generate", text(input), ms);

/** The refusal a call ended with, as the page reads it. */
const refusal = <A>(exit: Exit.Exit<A, Runtime.RuntimeError>) => {
  if (Exit.isSuccess(exit)) return assert.fail("expected a refusal");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (error?._tag !== "Fail") return assert.fail("expected a typed refusal");
  return Runtime.toFailure(error.error);
};
const decodeFailure = Schema.decodeUnknownSync(RuntimeFailure);
/** One request straight to the door, as no dev binding would send it. */
const door = Effect.fn("test.devCalls.door")(function* (token: string | undefined, body: unknown) {
  const url = `${yield* origin}/api/connections/dev-model`;
  return yield* Effect.promise(async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });
    return { status: response.status, text: await response.text() };
  });
});
const writer = (scene: Scene, input: string, expiresAt = now() + 30_000) => ({
  op: "models.generate" as const,
  connection: { id: scene.writer.id, handle: "writer" },
  args: { input, maxOutputTokens: 64 },
  expiresAt
});
/** A request head for the door with `token`, for a body a raw socket sends. */
const head = (token: string) =>
  `POST /api/connections/dev-model HTTP/1.1\nhost: 127.0.0.1\nauthorization: Bearer ${token}\ncontent-type: application/json`;

/** The next of `queue`'s items that `matches`, others passed over, within a few seconds. */
const next = <A>(queue: Queue.Queue<A>, matches: (item: A) => boolean) =>
  Effect.gen(function* () {
    while (true) {
      const item = yield* Queue.take(queue);
      if (matches(item)) return item;
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.die(new Error("The barrier never came."))
    })
  );
/** A call asked the queue for the scene's provider, or `providerId`. */
const asked = (scene: Scene, providerId = scene.provider.id) =>
  Probes.use(({ asked }) => next(asked, (id) => id === providerId));
/**
 * A call asked the queue and waits in it: the queue's room for one waiter is taken, so a look
 * that wouldn't wait is refused `models.queue.waiting` rather than for the provider being full.
 */
const waiting = (scene: Scene, providerId = scene.provider.id) =>
  Effect.gen(function* () {
    yield* asked(scene, providerId);
    const queue = yield* Admission.Admission;
    for (let look = 0; look < 1_000; look++) {
      const probe = yield* Effect.exit(Effect.scoped(queue.acquire(providerId, 0)));
      const refused = Exit.isFailure(probe)
        ? Option.getOrUndefined(Cause.findErrorOption(probe.cause))
        : undefined;
      if (refused?.limitId === "models.queue.waiting") return;
      yield* Effect.yieldNow;
    }
    return assert.fail("The call never waited in the queue.");
  });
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
/** A request whose body carries `marker` reached the transport. */
const arrived = (marker: string) =>
  Probes.use(({ arrivals }) => next(arrivals, (arrival) => arrival.body.includes(marker)));
/** The person's next `dev` model attempt, once its record is written. */
const attempt = (userId: string) =>
  Probes.use(({ written }) =>
    next(
      written,
      (event) => event.type === "model" && event.door === "dev" && event.viewerId === userId
    ).pipe(Effect.map((event) => event as WideEvents.ModelEvent))
  );
/** The next count the host's lane lands for `roleId`. */
const counted = (roleId: string) =>
  Probes.use(({ counted }) => next(counted, (count) => count.roleId === roleId));
/** Requests whose body carries `marker`, so far. */
const sentWith = (marker: string) => requests.filter((request) => request.body.includes(marker));
/** A person's day rows, newest first. */
const days = (userId: string) =>
  SqlClient.SqlClient.use(
    (sql) => sql<{
      readonly day: string;
      readonly calls: number;
    }>`SELECT to_char(day, 'YYYY-MM-DD') AS day, calls
      FROM model_dev_calls WHERE user_id = ${userId} ORDER BY day DESC`
  );
/** A person's machine calls in recent calls, oldest first. */
const calls = (userId: string) =>
  SqlClient.SqlClient.use(
    (sql) => sql<{
      readonly op: string;
      readonly connectionId: string | null;
      readonly outcome: string | null;
      readonly outcomeCode: string | null;
      readonly deadlineMs: number;
    }>`SELECT op, connection_id AS "connectionId", outcome, outcome_code AS "outcomeCode",
        deadline_ms AS "deadlineMs"
      FROM runtime_calls WHERE user_id = ${userId} AND credential_kind = 'machine'
      ORDER BY at, id`
  );
/** Until `count` of this database's statements wait on a lock. */
const lockWaiters = (count: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (let look = 0; look < 500; look++) {
      const [row] = yield* sql<{ readonly waiting: number }>`SELECT count(*)::int AS waiting
        FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if ((row?.waiting ?? 0) >= count) return;
      yield* Effect.sleep("10 millis");
    }
    return assert.fail("The statements never waited on the row.");
  });
/**
 * Holds the one provider request with the owner's call, which the fake never answers, then starts
 * `waiting` and returns once it waits in the host's queue. Releasing the holder lets it through to
 * its final check.
 */
const holdThenQueue = Effect.fn("test.devCalls.holdThenQueue")(function* <A>(
  scene: Scene,
  queued: Effect.Effect<A, Runtime.RuntimeError, HttpServer.HttpServer>
) {
  const holder = yield* write(
    scene,
    scene.keys.owner,
    `[fake:hang] hold ${scene.owner.company.id}`
  ).pipe(Effect.exit, Effect.forkChild);
  yield* arrived(`hold ${scene.owner.company.id}`);
  yield* asked(scene);
  const waiter = yield* queued.pipe(Effect.exit, Effect.forkChild);
  yield* waiting(scene);
  return { holder, waiter };
});
/** The calls' journal in `patchy dev`, which keeps nothing locally. */
const quiet = {
  begin: (input: { readonly correlationId: string }) => Effect.succeed(input.correlationId),
  finish: () => Effect.void,
  find: () => Effect.succeed(null),
  recent: () => Effect.succeed([]),
  latest: () => Effect.succeed(new Map())
} as unknown as RuntimeLog.RuntimeLog["Service"];

it.layer(layer, { excludeTestServices: true, timeout: "120 seconds" })(
  "patchy dev model calls",
  (it) => {
    it.effect(
      "reach the role's provider with its model and the company's key, as the machine's person, recorded as dev calls",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const decided = yield* ask(scene, scene.keys.owner, "models.decide", {
            connection: "triage",
            input: "I was charged twice for my refund",
            questions
          });
          assert.deepStrictEqual((decided as ModelsDecided).answers, {
            team: { choice: "billing", probabilities: { billing: 0.7, technical: 0.3 } }
          });
          const written = yield* write(scene, scene.keys.owner, "Refund the second charge today");
          assert.include(
            (written as { readonly text: string }).text,
            'starting "refund the second charge today"'
          );
          // The final requests went to the roles' models with the company's key, and nothing else.
          assert.deepStrictEqual(
            [...sentWith("charged twice"), ...sentWith("Refund the second charge")].map(
              (request) => [request.path, request.model, request.authorization]
            ),
            [
              ["/v1/decisions", "gpt-6-luna", `Bearer ${KEY}`],
              ["/v1/responses", "gpt-5-mini", `Bearer ${KEY}`]
            ]
          );
          const recorded = [
            yield* attempt(scene.owner.user.id),
            yield* attempt(scene.owner.user.id)
          ];
          assert.deepStrictEqual(
            recorded.map((event) => ({
              roleId: event.roleId,
              providerId: event.providerId,
              modelKind: event.modelKind,
              sent: event.sent,
              outcome: event.outcome
            })),
            [
              {
                roleId: scene.triage.id,
                providerId: scene.provider.id,
                modelKind: "decision",
                sent: true,
                outcome: "success"
              },
              {
                roleId: scene.writer.id,
                providerId: scene.provider.id,
                modelKind: "text",
                sent: true,
                outcome: "success"
              }
            ]
          );
          assert.deepStrictEqual(
            (yield* calls(scene.owner.user.id)).map((row) => [
              row.op,
              row.connectionId,
              row.outcome
            ]),
            [
              ["models.decide", scene.triage.id, "success"],
              ["models.generate", scene.writer.id, "success"]
            ]
          );
        })
    );

    it.effect(
      "reach Azure OpenAI's two paths with its key in api-key, and relay its limit as it said",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const resource = yield* scene.connections.connectProvider({
            ...scene.who,
            provider: "azure-openai",
            credentials: Models.azureCredentials({ resource: "dev-calls-ai", key: AZURE_KEY })
          });
          const role = (handle: string, kind: "decision" | "text") =>
            scene.connections.createRole({
              ...scene.who,
              handle,
              kind,
              description: handle,
              providerId: resource.id,
              model: `${handle}-deployment`
            });
          const deciding = yield* role("azure-triage", "decision");
          const writing = yield* role("azure-writer", "text");
          // The repo's two roles, mapped to the company's Azure OpenAI deployments.
          const uses: Scene["uses"] = {
            triage: {
              kind: "models",
              handle: "azure-triage",
              id: deciding.id,
              revision: deciding.metadataRevision
            },
            writer: {
              kind: "models",
              handle: "azure-writer",
              id: writing.id,
              revision: writing.metadataRevision
            }
          };
          const azure = { ...scene, uses };
          const decided = yield* ask(azure, scene.keys.owner, "models.decide", {
            connection: "triage",
            input: "Charged twice through Azure",
            questions
          });
          assert.deepInclude((decided as ModelsDecided).answers.team, { choice: "billing" });
          const written = yield* write(azure, scene.keys.owner, "Refund it through Azure");
          assert.include(
            (written as { readonly text: string }).text,
            'starting "refund it through azure"'
          );
          // Each went to its own path on the deployment, with the company's key in `api-key`.
          assert.deepStrictEqual(
            [
              ...sentWith("Charged twice through Azure"),
              ...sentWith("Refund it through Azure")
            ].map((request) => [
              request.path,
              request.model,
              request.apiKey,
              request.authorization
            ]),
            [
              ["/openai/v1/decisions", "azure-triage-deployment", AZURE_KEY, undefined],
              ["/openai/v1/responses", "azure-writer-deployment", AZURE_KEY, undefined]
            ]
          );
          // Azure's limit, waited out by `retry-after-ms`, reaches the caller in whole seconds,
          // the call sent.
          const limited = refusal(
            yield* Effect.exit(write(azure, scene.keys.owner, "[slow] Too many through Azure"))
          );
          assert.deepStrictEqual(
            [limited.code, limited.retryAfter, limited.details],
            ["source_rate_limited", 2, { sent: true, limit: "requests" }]
          );
        })
    );

    it.effect(
      "reach Bedrock's Converse path signed for its region, and record which stop refused a call",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const bedrock = yield* scene.connections.connectProvider({
            ...scene.who,
            provider: "bedrock",
            credentials: Models.bedrockCredentials({
              region: "eu-west-1",
              accessKeyId: "AKIAIOSFODNN7EXAMPLE",
              secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
            })
          });
          const writing = yield* scene.connections.createRole({
            ...scene.who,
            handle: "bedrock-writer",
            kind: "text",
            description: "bedrock-writer",
            providerId: bedrock.id,
            model: "anthropic.claude-3-sonnet-20240229-v1:0"
          });
          // The repo's writer, mapped to the company's Bedrock model.
          const onBedrock = {
            ...scene,
            uses: {
              ...scene.uses,
              writer: {
                kind: "models",
                handle: "bedrock-writer",
                id: writing.id,
                revision: writing.metadataRevision
              }
            } satisfies Scene["uses"]
          };
          const written = yield* write(onBedrock, scene.keys.owner, "Refund it through Bedrock");
          assert.include(
            (written as { readonly text: string }).text,
            'starting "refund it through bedrock"'
          );
          // Converse's path names the model, which Bedrock's body doesn't carry, and the request
          // goes signed for the key's region, with no other credential.
          const [sent] = sentWith("Refund it through Bedrock");
          assert.strictEqual(
            sent?.path,
            "/model/anthropic.claude-3-sonnet-20240229-v1%3A0/converse"
          );
          assert.match(
            sent?.authorization ?? "",
            /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-west-1\/bedrock\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/
          );
          assert.isUndefined(sent?.apiKey);
          assert.deepInclude(yield* attempt(scene.owner.user.id), {
            door: "dev",
            provider: "bedrock",
            outcome: "success"
          });
          // A guardrail's stop and the content filter's each reach the caller as the model's
          // refusal, the call sent and the stop unsaid; the dev attempt's record keeps which.
          for (const [marker, stop] of [
            ["[fake:refuse]", "guardrail_intervened"],
            ["[fake:filter]", "content_filtered"]
          ] as const) {
            const refused = refusal(
              yield* Effect.exit(write(onBedrock, scene.keys.owner, `Help with it ${marker}`))
            );
            assert.deepStrictEqual(
              [refused.code, refused.details],
              ["model_refused", { sent: true }]
            );
            assert.notInclude(JSON.stringify(refused), stop);
            const recorded = yield* attempt(scene.owner.user.id);
            assert.deepInclude(recorded, {
              door: "dev",
              provider: "bedrock",
              outcome: "failure",
              code: "model_refused",
              outcomeDetail: stop
            });
          }
        })
    );

    it.effect(
      "reach an OpenAI-compatible gateway by the pinned dial alone, never the process's HTTP client",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const fake = yield* Provider;
          const gateway = yield* scene.connections.connectProvider({
            ...scene.who,
            provider: "openai-compatible",
            credentials: Models.openAiCompatibleCredentials({
              address: `https://${Fake.GATEWAY_HOST}/v1`,
              key: "sk-dev-gateway"
            })
          });
          const writing = yield* scene.connections.createRole({
            ...scene.who,
            handle: "gateway-writer",
            kind: "text",
            description: "gateway-writer",
            providerId: gateway.id,
            model: "juniper-notes"
          });
          const uses: Scene["uses"] = {
            ...scene.uses,
            writer: {
              kind: "models",
              handle: "gateway-writer",
              id: writing.id,
              revision: writing.metadataRevision
            }
          };
          const from = fake.entries.length;
          const written = yield* write(
            { ...scene, uses },
            scene.keys.owner,
            "Refund it through the gateway"
          );
          assert.include(
            (written as { readonly text: string }).text,
            'starting "refund it through the gateway"'
          );
          assert.deepStrictEqual(
            fake.entries.slice(from).map((entry) => [entry.path, entry.model]),
            [["/v1/chat/completions", "juniper-notes"]]
          );
          // The process's transport, which every other provider's request crosses, saw nothing.
          assert.lengthOf(sentWith("Refund it through the gateway"), 0);
        })
    );

    it.effect(
      "keep a key and an input an OpenAI-compatible gateway echoes out of the refusal, every row, event, log and span",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const fake = yield* Provider;
          const sql = yield* SqlClient.SqlClient;
          // Markers of this case's own, in the key the gateway holds and the input it is sent; it
          // says both back in its refusal.
          const keyMark = "GATEWAY-KEY-MARK-6b0e";
          const inputMark = "GATEWAY-INPUT-MARK-2d77";
          const gateway = yield* scene.connections.connectProvider({
            ...scene.who,
            provider: "openai-compatible",
            handle: "echoing",
            credentials: Models.openAiCompatibleCredentials({
              address: `https://${Fake.GATEWAY_HOST}/v1`,
              key: `sk-[fake:echo]-${keyMark}`
            })
          });
          const writing = yield* scene.connections.createRole({
            ...scene.who,
            handle: "echoing-writer",
            kind: "text",
            description: "echoing-writer",
            providerId: gateway.id,
            model: "juniper-notes"
          });
          const uses: Scene["uses"] = {
            ...scene.uses,
            writer: {
              kind: "models",
              handle: "echoing-writer",
              id: writing.id,
              revision: writing.metadataRevision
            }
          };
          logs.length = 0;
          spans.length = 0;
          const from = events.length;
          const sent = fake.entries.length;
          const failure = refusal(
            yield* Effect.exit(
              write({ ...scene, uses }, scene.keys.owner, `Refund ticket ${inputMark}`)
            )
          );
          assert.strictEqual(failure.code, "source_unavailable");
          assert.deepStrictEqual(failure.details, {
            sent: true,
            reason: "key",
            upstreamStatus: 401
          });
          // The gateway heard the call and refused it, saying the key and the request back.
          assert.deepStrictEqual(
            fake.entries.slice(sent).map((entry) => [entry.path, entry.status]),
            [["/v1/chat/completions", 401]]
          );
          yield* attempt(scene.owner.user.id);
          // The same call as the door runs it on the host, for the failure as it renders there,
          // its own cause included, which the wire error the builder gets drops.
          const machines = yield* MachineTokens.MachineTokens;
          // Its count goes nowhere here: the door's own call above was counted.
          const dev = yield* Operations.makeDev.pipe(
            Effect.provideService(Counts.Counts, Counts.Counts.of({ count: () => Effect.void }))
          );
          const hosted = yield* Effect.exit(
            dev(
              {
                op: "models.generate",
                connection: { id: writing.id, handle: "echoing-writer" },
                args: { input: `Refund ticket ${inputMark}`, maxOutputTokens: 64 },
                expiresAt: now() + 30_000
              },
              {
                companyId: scene.who.companyId,
                builder: {
                  userId: scene.owner.user.id,
                  credential: machines.valid({
                    id: scene.machines.owner,
                    userId: scene.owner.user.id,
                    companyId: scene.who.companyId
                  })
                },
                guest: false,
                authorityFirst: true,
                reauthorize: Effect.succeed({ guest: false }),
                admit: Effect.void,
                deadline: now() + 30_000
              }
            )
          );
          assert.deepInclude(refusal(hosted), { code: "source_unavailable" });
          assert.lengthOf(fake.entries, sent + 2);
          const rows = yield* sql<{ readonly row: unknown }>`SELECT to_jsonb(r) AS row
            FROM runtime_calls r WHERE r.user_id = ${scene.owner.user.id}`;
          const said = [
            JSON.stringify(failure),
            ...renderedFailure(hosted),
            ...rows.map((row) => JSON.stringify(row.row)),
            ...(yield* days(scene.owner.user.id)).map((row) => JSON.stringify(row)),
            ...events.slice(from).map((event) => JSON.stringify(event)),
            ...logs,
            ...spans.map(spanText)
          ];
          assert.isAbove(rows.length, 0);
          assert.isAbove(spans.length, 0);
          for (const line of said) {
            assert.notInclude(line, keyMark);
            assert.notInclude(line, inputMark);
          }
        })
    );

    it.effect(
      "reach OpenRouter's two paths with its key as a bearer token, and relay its limit as it said",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const router = yield* scene.connections.connectProvider({
            ...scene.who,
            provider: "openrouter",
            credentials: Redacted.make(ROUTER_KEY)
          });
          const role = (handle: string, kind: "decision" | "text", model: string) =>
            scene.connections.createRole({
              ...scene.who,
              handle,
              kind,
              description: handle,
              providerId: router.id,
              model
            });
          const deciding = yield* role("router-triage", "decision", "typesafe/jev-1.14");
          const writing = yield* role("router-writer", "text", "openai/gpt-5-mini");
          // The repo's two roles, mapped to OpenRouter models by author and slug.
          const uses: Scene["uses"] = {
            triage: {
              kind: "models",
              handle: "router-triage",
              id: deciding.id,
              revision: deciding.metadataRevision
            },
            writer: {
              kind: "models",
              handle: "router-writer",
              id: writing.id,
              revision: writing.metadataRevision
            }
          };
          const routed = { ...scene, uses };
          const decided = yield* ask(routed, scene.keys.owner, "models.decide", {
            connection: "triage",
            input: "Charged twice through OpenRouter",
            questions
          });
          assert.deepInclude((decided as ModelsDecided).answers.team, { choice: "billing" });
          const written = yield* write(routed, scene.keys.owner, "Refund it through OpenRouter");
          assert.include(
            (written as { readonly text: string }).text,
            'starting "refund it through openrouter"'
          );
          // Each went to its own path, with the company's key as a bearer token alone.
          assert.deepStrictEqual(
            [
              ...sentWith("Charged twice through OpenRouter"),
              ...sentWith("Refund it through OpenRouter")
            ].map((request) => [
              request.path,
              request.model,
              request.apiKey,
              request.authorization
            ]),
            [
              ["/api/alpha/decisions", "typesafe/jev-1.14", undefined, `Bearer ${ROUTER_KEY}`],
              ["/api/v1/chat/completions", "openai/gpt-5-mini", undefined, `Bearer ${ROUTER_KEY}`]
            ]
          );
          // OpenRouter's rate limit, with its `Retry-After`, reaches the caller, the call sent.
          const limited = refusal(
            yield* Effect.exit(write(routed, scene.keys.owner, "Too many [fake:rate]"))
          );
          assert.deepStrictEqual(
            [limited.code, limited.retryAfter, limited.details],
            ["source_rate_limited", 7, { sent: true, limit: "requests" }]
          );
        })
    );

    it.effect(
      "answer through the generated client, which sends the bearer the endpoint declares",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const answered = yield* Effect.gen(function* () {
            const client = yield* makeClient(yield* origin);
            return yield* client.devModel({
              payload: writer(scene, "Through the generated client")
            });
          }).pipe(
            Effect.provide(authorizationClient(Redacted.make(scene.keys.owner))),
            Effect.provide(FetchHttpClient.layer)
          );
          assert.isTrue(answered.ok);
          assert.include(JSON.stringify(answered.value), "through the generated client");
        })
    );

    it.effect(
      "answer a call with between two and three seconds of its action left, the cut-off applied once",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const written = yield* write(scene, scene.keys.owner, "Two and a half seconds", 2_500);
          assert.include((written as { readonly text: string }).text, "two and a half seconds");
        })
    );

    it.effect(
      "keep the key and the input out of every row, event, refusal, log and span when the provider echoes them",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sql = yield* SqlClient.SqlClient;
          logs.length = 0;
          spans.length = 0;
          const from = events.length;
          const failure = refusal(
            yield* Effect.exit(write(scene, scene.keys.owner, `[echo] ${INPUT}`))
          );
          assert.strictEqual(failure.code, "invalid_request");
          assert.deepStrictEqual(failure.details, {
            sent: true,
            reason: "provider",
            upstreamStatus: 400
          });
          // The provider did hear the key, and echoed it with the input.
          assert.strictEqual(sentWith(INPUT)[0]?.authorization, `Bearer ${KEY}`);
          yield* attempt(scene.owner.user.id);
          const rows = yield* sql<{ readonly row: unknown }>`SELECT to_jsonb(r) AS row
            FROM runtime_calls r WHERE r.user_id = ${scene.owner.user.id}`;
          const said = [
            JSON.stringify(failure),
            ...rows.map((row) => JSON.stringify(row.row)),
            ...(yield* days(scene.owner.user.id)).map((row) => JSON.stringify(row)),
            ...events.slice(from).map((event) => JSON.stringify(event)),
            ...logs,
            ...spans.map(spanText)
          ];
          assert.isAbove(rows.length, 0);
          assert.isAbove(spans.length, 0);
          for (const line of said) {
            assert.notInclude(line, KEY);
            assert.notInclude(line, INPUT);
          }
        })
    );

    it.effect(
      "count each call on its role's day and keep its model and tokens on its row, never what was sent or what came back",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sql = yield* SqlClient.SqlClient;
          logs.length = 0;
          spans.length = 0;
          const from = events.length;
          const written = (yield* write(scene, scene.keys.owner, `${INPUT} answers here`)) as {
            readonly text: string;
            readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
          };
          // The fake answers with the input's first words, in its own words around them.
          assert.match(written.text, /^Read \d+ words, starting "input marker dev 4f1c/);
          const failure = refusal(
            yield* Effect.exit(write(scene, scene.keys.owner, `[fake:invalid] ${INPUT}`))
          );
          assert.deepStrictEqual([failure.code, failure.details?.sent], ["invalid_request", true]);
          yield* attempt(scene.owner.user.id);
          yield* attempt(scene.owner.user.id);
          // Each call's row keeps its model and what its provider counted; the refusal counted none.
          const rows = yield* sql<{
            readonly outcome: string;
            readonly model: string | null;
            readonly inputTokens: number | null;
            readonly outputTokens: number | null;
          }>`SELECT outcome, model, input_tokens AS "inputTokens", output_tokens AS "outputTokens"
            FROM runtime_calls WHERE user_id = ${scene.owner.user.id} ORDER BY at, id`;
          assert.deepStrictEqual(rows, [
            {
              outcome: "success",
              model: "gpt-5-mini",
              inputTokens: written.usage.inputTokens,
              outputTokens: written.usage.outputTokens
            },
            { outcome: "failure", model: "gpt-5-mini", inputTokens: null, outputTokens: null }
          ]);
          // The role's day counts both, through the host's lane, once each has landed.
          yield* counted(scene.writer.id);
          yield* counted(scene.writer.id);
          const [day] = yield* sql<{
            readonly calls: number;
            readonly failures: number;
            readonly inputTokens: string;
            readonly outputTokens: string;
            readonly inputUnreported: number;
            readonly outputUnreported: number;
          }>`SELECT calls, failures, input_tokens::text AS "inputTokens",
              output_tokens::text AS "outputTokens", input_unreported AS "inputUnreported",
              output_unreported AS "outputUnreported"
            FROM model_role_days WHERE role_id = ${scene.writer.id}`;
          assert.deepStrictEqual(day, {
            calls: 2,
            failures: 1,
            inputTokens: String(written.usage.inputTokens),
            outputTokens: String(written.usage.outputTokens),
            inputUnreported: 1,
            outputUnreported: 1
          });
          // The role's calls as its admin opens them, both there.
          const dialog = yield* Pages.read(
            `/settings/integrations/models?calls=${encodeURIComponent(scene.writer.id)}`,
            scene.owner.user
          );
          assert.include(dialog.html, "invalid_request");
          const said = [
            ...(yield* sql<{ readonly row: unknown }>`SELECT to_jsonb(r) AS row
              FROM runtime_calls r WHERE r.user_id = ${scene.owner.user.id}`),
            ...(yield* sql<{ readonly row: unknown }>`SELECT to_jsonb(d) AS row
              FROM model_role_days d WHERE d.company_id = ${scene.who.companyId}`)
          ]
            .map((row) => JSON.stringify(row.row))
            .concat(
              dialog.html,
              events.slice(from).map((event) => JSON.stringify(event)),
              logs,
              spans.map((span) =>
                JSON.stringify({
                  name: span.name,
                  attributes: [...span.attributes],
                  events: span.events
                })
              )
            );
          for (const line of said) {
            assert.notInclude(line, INPUT);
            assert.notInclude(line, "input marker dev 4f1c");
            assert.notInclude(line, written.text);
          }
        })
    );

    it.effect(
      "answer a call whose provider reports a count past what a row holds, keeping it unknown, and count nothing for a call naming no role",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sql = yield* SqlClient.SqlClient;
          const written = yield* write(scene, scene.keys.owner, "[tokens] Count these");
          assert.deepStrictEqual(written, {
            text: "A short answer.",
            usage: { inputTokens: null, outputTokens: 3 }
          });
          yield* counted(scene.writer.id);
          assert.deepStrictEqual(
            yield* sql`SELECT outcome, input_tokens AS "inputTokens",
                output_tokens AS "outputTokens"
              FROM runtime_calls WHERE user_id = ${scene.owner.user.id}`,
            [{ outcome: "success", inputTokens: null, outputTokens: 3 }]
          );
          assert.deepStrictEqual(
            (yield* scene.connections.modelRoleWeek(scene.who.companyId)).get(scene.writer.id),
            {
              calls: 1,
              failures: 0,
              inputTokens: 0,
              outputTokens: 3,
              inputUnreported: 1,
              outputUnreported: 0
            }
          );
          // A request naming the company's provider, or the role under another handle, is
          // refused as a missing role, and no day row names either.
          for (const connection of [
            { id: scene.provider.id, handle: "writer" },
            { id: scene.writer.id, handle: "triage" }
          ]) {
            const answer = yield* door(scene.keys.owner, {
              ...writer(scene, "Misnamed"),
              connection
            });
            assert.deepStrictEqual(
              [answer.status, decodeFailure(JSON.parse(answer.text)).code],
              [403, "access_denied"],
              connection.handle
            );
            yield* attempt(scene.owner.user.id);
          }
          assert.deepStrictEqual(
            yield* sql`SELECT role_id AS "roleId", calls FROM model_role_days
              WHERE company_id = ${scene.who.companyId}`,
            [{ roleId: scene.writer.id, calls: 1 }]
          );
          // Their rows name no connection, so neither lists under the role's calls.
          assert.deepStrictEqual(
            (yield* calls(scene.owner.user.id)).map((row) => row.connectionId),
            [scene.writer.id, null, null]
          );
        })
    );

    it.effect(
      "keep the machine key, the input and the answer out of the dev path's spans, through a real dev callback",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const made = yield* handlers(scene.keys.owner);
          const capabilities = yield* InvocationCapabilities.make;
          const gateway = yield* CallbackGateway.make(made).pipe(
            Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities),
            Effect.provideService(RuntimeLog.RuntimeLog, quiet)
          );
          const capability = yield* capabilities.issue({
            binding: {
              ...local(scene, now() + 60_000),
              invocationId: "inv_dev_spans",
              effectivePrincipal: "patch"
            },
            attempt: {
              invocationId: "inv_dev_spans",
              attemptId: "attempt_dev_spans",
              processGeneration: 1,
              deadline: now() + 60_000
            },
            kind: "action",
            readOnly: false
          });
          spans.length = 0;
          const reply = yield* gateway
            .callback(capability.token, capability.attempt, {
              op: "models.generate",
              args: text(`${INPUT} answers here`)
            })
            .pipe(Effect.withTracer(tracer), Effect.provideService(Clock.Clock, clock));
          assert.isTrue(reply.ok);
          const said = reply.ok && "value" in reply ? (reply.value as { text: string }).text : "";
          // The fake answers with the input's first words in quotes; what comes before them is
          // the answer's own, and JSON writes it unescaped, so a span that held it would show it.
          const answer = said.slice(0, said.indexOf('"')).trim();
          assert.match(answer, /^Read \d+ words/);
          // Every span the dev path makes, its successes' exits included: on the CLI's side and
          // the instance's. Three kinds hold a reply whatever the route, and are left as they are:
          // the callback gateway's own `respond` and `callback`, which a published model call's
          // answer passes through too, and the HTTP server's span for a route and the bearer
          // check's inside it, which wrap every protected route's handler.
          const ours = spans.filter(
            (span) =>
              !span.name.startsWith("CallbackGateway.") &&
              span.name !== "Authorization.bearer" &&
              ![...span.attributes.keys()].includes("http.route")
          );
          assert.isAbove(ours.length, 0);
          for (const span of ours) {
            const seen = JSON.stringify({
              name: span.name,
              attributes: [...span.attributes],
              events: span.events,
              exit: span.status._tag === "Ended" ? String(span.status.exit) : "open"
            });
            for (const marker of [
              INPUT,
              answer,
              scene.keys.owner,
              KEY,
              "/api/connections/dev-model"
            ])
              assert.notInclude(seen, marker, span.name);
          }
        })
    );

    it.effect(
      "refuse the call after the day's limit by the person's own allowance, sending nothing",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sql = yield* SqlClient.SqlClient;
          const daily = yield* ContractLimits.get("models.dev.calls.daily");
          // The first call of the day makes the row, on the database's own date.
          yield* write(scene, scene.keys.owner, "First of the day");
          const [today] = yield* days(scene.who.userId);
          const [database] = yield* sql<{
            readonly day: string;
          }>`SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day`;
          assert.strictEqual(today?.day, database?.day);
          // The person has made all but one of the day's calls.
          yield* sql`UPDATE model_dev_calls SET calls = ${daily - 1} WHERE user_id = ${scene.who.userId}`;
          yield* write(scene, scene.keys.owner, "The last one allowed");
          const refused = refusal(
            yield* Effect.exit(write(scene, scene.keys.owner, "One too many"))
          );
          assert.strictEqual(refused.code, "rate_limited");
          assert.strictEqual(refused.limitId, "models.dev.calls.daily");
          assert.strictEqual(refused.value, daily);
          assert.deepStrictEqual(refused.details, { sent: false });
          assert.isAtLeast(refused.retryAfter ?? 0, 1);
          assert.isAtMost(refused.retryAfter ?? 0, 86_400);
          assert.include(refused.error, "in a UTC day");
          assert.include(refused.error, "from midnight UTC, in ");
          assert.deepStrictEqual(
            [sentWith("The last one allowed").length, sentWith("One too many").length],
            [1, 0]
          );
          assert.deepStrictEqual(yield* days(scene.who.userId), [
            { day: today!.day, calls: daily }
          ]);
          const last = yield* attempt(scene.who.userId).pipe(
            Effect.repeat({ until: (event) => event.code === "rate_limited" })
          );
          assert.strictEqual(last.sent, false);
        })
    );

    it.effect("admit only one of two calls contending for the day's last call", () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const daily = yield* ContractLimits.get("models.dev.calls.daily");
        yield* write(scene, scene.keys.member, "Opens the day");
        yield* sql`UPDATE model_dev_calls SET calls = ${daily - 1} WHERE user_id = ${scene.member.id}`;
        // The day's row is held, so both calls' counts wait on it together, then go one by one.
        const locked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holding = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT calls FROM model_dev_calls WHERE user_id = ${scene.member.id} FOR UPDATE`;
              yield* Deferred.succeed(locked, undefined);
              yield* Deferred.await(release);
            })
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(locked);
        const both = yield* Effect.all(
          [
            Effect.exit(write(scene, scene.keys.member, "Together A")),
            Effect.exit(write(scene, scene.keys.member, "Together B"))
          ],
          { concurrency: 2 }
        ).pipe(Effect.forkChild);
        yield* lockWaiters(2);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holding);
        const results = yield* Fiber.join(both);
        const refused = results.filter(Exit.isFailure).map(refusal);
        assert.strictEqual(results.filter(Exit.isSuccess).length, 1);
        assert.deepStrictEqual(
          refused.map((failure) => [failure.limitId, failure.details]),
          [["models.dev.calls.daily", { sent: false }]]
        );
        assert.strictEqual(sentWith("Together").length, 1);
        assert.strictEqual((yield* days(scene.member.id))[0]?.calls, daily);
      })
    );

    it.effect(
      "count a person's days by the day each statement read, so a late write can't reopen a spent day",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          // The database's clock is what production counts by; here each statement is given the
          // day its clock would have read, to land a write from before midnight after one from
          // after it.
          const count = (userId: string, day: string) =>
            Effect.map(
              DevCalls.countDay({ companyId: scene.who.companyId, userId, day, budget: 2 }),
              (answer) => answer.counted
            );
          const spent = [
            yield* count(scene.who.userId, "2026-11-27"),
            yield* count(scene.who.userId, "2026-11-27"),
            yield* count(scene.who.userId, "2026-11-27")
          ];
          assert.deepStrictEqual(spent, [true, true, false]);
          // Another replica's first call after midnight keeps yesterday's spent row...
          assert.isTrue(yield* count(scene.who.userId, "2026-11-28"));
          assert.deepStrictEqual(yield* days(scene.who.userId), [
            { day: "2026-11-28", calls: 1 },
            { day: "2026-11-27", calls: 2 }
          ]);
          // ...so a call whose statement still read yesterday counts against it, and is refused.
          assert.isFalse(yield* count(scene.who.userId, "2026-11-27"));
          // A day later, yesterday's row is forgotten; each person's days are their own.
          assert.isTrue(yield* count(scene.who.userId, "2026-11-29"));
          assert.deepStrictEqual(
            (yield* days(scene.who.userId)).map((row) => row.day),
            ["2026-11-29", "2026-11-28"]
          );
          assert.isTrue(yield* count(scene.member.id, "2026-11-27"));
        })
    );

    it.effect(
      "refuse past the person's calls a minute before the body is read, closing an upload that never ends",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          for (let call = 0; call < PER_MINUTE; call++)
            yield* write(scene, scene.keys.member, `Minute ${call}`);
          const refused = refusal(
            yield* Effect.exit(write(scene, scene.keys.member, "Minute over"))
          );
          assert.strictEqual(refused.code, "rate_limited");
          assert.strictEqual(refused.limitId, "models.dev.calls.perMinute");
          assert.deepStrictEqual(refused.details, { sent: false });
          assert.include(refused.error, "in a minute");
          assert.include(refused.error, "Try again in ");
          // A body that never finishes is refused unread, and its connection closed.
          const at = yield* port;
          const stalled = yield* Effect.promise(() =>
            stalledUpload(at, head(scene.keys.member), { chunked: 64 })
          );
          assert.strictEqual(stalled.status, 429);
          assert.strictEqual(
            decodeFailure(JSON.parse(stalled.body)).limitId,
            "models.dev.calls.perMinute"
          );
          assert.isDefined(stalled.closedAfterMs);
          assert.strictEqual(sentWith("Minute over").length, 0);
          assert.strictEqual((yield* calls(scene.member.id)).length, PER_MINUTE);
          assert.strictEqual((yield* days(scene.member.id))[0]?.calls, PER_MINUTE);
        })
    );

    it.effect("refuse while the host drains before the body is read, closing its connection", () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const at = yield* port;
        drain.on = true;
        const stalled = yield* Effect.promise(() =>
          stalledUpload(at, head(scene.keys.owner), { chunked: 64 })
        ).pipe(Effect.ensuring(Effect.sync(() => void (drain.on = false))));
        assert.strictEqual(stalled.status, 503);
        const failure = decodeFailure(JSON.parse(stalled.body));
        assert.deepStrictEqual([failure.code, failure.details], ["busy", { sent: false }]);
        assert.isDefined(stalled.closedAfterMs);
        assert.deepStrictEqual(yield* calls(scene.who.userId), []);
      })
    );

    it.effect(
      "end a call whose body doesn't arrive within its time from arrival, closing the connection",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const at = yield* port;
          // The token check takes all but a second and a half of the call's time, so the body
          // has what is left from the call's arrival, not a whole action's deadline.
          hooks.authenticate = Effect.sync(() => {
            time.skew += CEILING - 1_500;
          });
          const stalled = yield* Effect.promise(() =>
            stalledUpload(at, head(scene.keys.owner), { chunked: 64 }, CEILING)
          );
          assert.strictEqual(stalled.status, 504);
          const failure = decodeFailure(JSON.parse(stalled.body));
          assert.deepStrictEqual(
            [failure.code, failure.limitId, failure.details],
            ["timeout", "tier2.action.deadline", { sent: false }]
          );
          assert.isAtLeast(stalled.closedAfterMs ?? 0, 1_000);
          assert.isBelow(stalled.closedAfterMs ?? CEILING, 4_000);
          assert.deepStrictEqual(yield* calls(scene.who.userId), []);
        })
    );

    it.effect(
      "refuse a builder without access as a missing role and another company's are refused, sending nothing",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sql = yield* SqlClient.SqlClient;
          const teams = yield* Teams.Teams;
          const actor = { companyId: scene.who.companyId, actorId: scene.who.userId };
          const team = yield* teams.create({ ...actor, name: "Writers" });
          yield* teams.setMemberships({ ...actor, teamId: team.id, add: [scene.who.userId] });
          yield* scene.connections.setAudience({
            ...scene.who,
            id: scene.writer.id,
            audience: { kind: "teams", teamIds: [team.id] }
          });
          // A second restricted role, mapped to a provider this release can't read.
          const hidden = yield* scene.connections.createRole({
            ...scene.who,
            handle: "hidden",
            kind: "text",
            description: "hidden",
            providerId: scene.provider.id,
            model: "gpt-5-mini"
          });
          yield* scene.connections.setAudience({
            ...scene.who,
            id: hidden.id,
            audience: { kind: "teams", teamIds: [team.id] }
          });
          yield* sql`INSERT INTO connections
            (id, company_id, integration, handle, description, mode, status, display, credentials,
              key_id, credential_revision, metadata_revision, created_by)
            VALUES (${`${hidden.id}_future`}, ${scene.who.companyId}, 'future-model-provider', 'main',
              '', 'company', 'connected', '{}', 'never-decrypted', 'missing-key', 1, 1, ${scene.who.userId})`;
          yield* sql`UPDATE model_roles SET provider_id = ${`${hidden.id}_future`}
            WHERE connection_id = ${hidden.id}`;
          // Through the member's dev binding: refused, nothing sent.
          const denied = refusal(
            yield* Effect.exit(write(scene, scene.keys.member, "Draft a reply"))
          );
          assert.strictEqual(denied.code, "access_denied");
          assert.deepStrictEqual(denied.details, { sent: false });
          // Straight to the door: a restricted role, one on a provider this host can't read, a
          // missing one and another company's all answer alike, but for their correlation ids.
          const other = yield* setup();
          const answers: Array<Record<string, unknown>> = [];
          for (const connection of [
            { id: scene.writer.id, handle: "writer" },
            { id: hidden.id, handle: "hidden" },
            { id: "conn_missing", handle: "writer" },
            { id: other.writer.id, handle: "writer" }
          ]) {
            const answer = yield* door(scene.keys.member, {
              op: "models.generate",
              connection,
              args: { input: "Hello", maxOutputTokens: 64 },
              expiresAt: now() + 30_000
            });
            const failure = decodeFailure(JSON.parse(answer.text));
            answers.push({
              status: answer.status,
              ...Object.fromEntries(
                Object.entries(failure).filter(([key]) => key !== "correlationId")
              )
            });
          }
          assert.deepStrictEqual(answers[0], {
            status: 403,
            ok: false,
            source: "patchy",
            code: "access_denied",
            error: answers[0]!.error,
            details: { sent: false },
            operation: "models.generate"
          });
          for (const answer of answers.slice(1)) assert.deepStrictEqual(answer, answers[0]);
          // The admin is on the team, so the same repo's call answers for them.
          yield* write(scene, scene.keys.owner, "Draft a reply as the admin");
          assert.strictEqual(sentWith("Draft a reply").length, 1);
          // A refused call is never counted for the day.
          assert.deepStrictEqual(yield* days(scene.member.id), []);
        })
    );

    it.effect(
      "refuse a call whose key, person, role, provider or access changed while it waited, sending nothing",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const machines = yield* MachineTokens.MachineTokens;
          const teams = yield* Teams.Teams;
          const changes: ReadonlyArray<{
            readonly name: string;
            readonly change: (scene: Scene) => Effect.Effect<unknown, unknown>;
            readonly code: string;
            readonly details: Record<string, unknown>;
          }> = [
            {
              name: "its machine key is revoked",
              change: (scene) => machines.revoke(scene.machines.member),
              code: "access_denied",
              details: { sent: false }
            },
            {
              name: "its person is deactivated",
              change: (scene) =>
                sql`UPDATE users SET deactivated_at = '2026-01-01T00:00:00Z' WHERE id = ${scene.member.id}`,
              code: "access_denied",
              details: { sent: false }
            },
            {
              name: "the role is paused",
              change: (scene) =>
                scene.connections.changeModels({
                  ...scene.who,
                  id: scene.writer.id,
                  change: { kind: "pause" }
                }),
              code: "access_denied",
              details: { sent: false }
            },
            {
              name: "the provider is paused",
              change: (scene) =>
                scene.connections.changeModels({
                  ...scene.who,
                  id: scene.provider.id,
                  change: { kind: "pause" }
                }),
              code: "access_denied",
              details: { sent: false }
            },
            {
              name: "the role is remapped",
              change: (scene) =>
                scene.connections.changeModels({
                  ...scene.who,
                  id: scene.writer.id,
                  change: { kind: "remap", providerId: scene.provider.id, model: "gpt-5-nano" }
                }),
              code: "source_unavailable",
              details: { sent: false, reason: "connection_changed" }
            },
            {
              name: "the provider's key is replaced",
              change: (scene) =>
                scene.connections.changeModels({
                  ...scene.who,
                  id: scene.provider.id,
                  change: { kind: "replaceKey", credentials: Redacted.make("sk-replaced") }
                }),
              code: "source_unavailable",
              details: { sent: false, reason: "connection_changed" }
            },
            {
              name: "the person leaves the role's audience",
              change: (scene) =>
                Effect.gen(function* () {
                  const actor = { companyId: scene.who.companyId, actorId: scene.who.userId };
                  const team = yield* teams.create({ ...actor, name: "Admins" });
                  yield* teams.setMemberships({
                    ...actor,
                    teamId: team.id,
                    add: [scene.who.userId]
                  });
                  yield* scene.connections.setAudience({
                    ...scene.who,
                    id: scene.writer.id,
                    audience: { kind: "teams", teamIds: [team.id] }
                  });
                }),
              code: "access_denied",
              details: { sent: false }
            }
          ];
          for (const { name, change, code, details } of changes) {
            const scene = yield* setup();
            const marker = `Waits while ${scene.member.id}`;
            const { holder, waiter } = yield* holdThenQueue(
              scene,
              write(scene, scene.keys.member, marker)
            );
            yield* change(scene).pipe(Effect.orDie);
            yield* Fiber.interrupt(holder);
            const failure = refusal(yield* Fiber.join(waiter));
            assert.deepStrictEqual([failure.code, failure.details], [code, details], name);
            assert.strictEqual(sentWith(marker).length, 0, name);
          }
        })
    );

    it.effect(
      "answer the final check's refusal for an OpenAI-compatible provider changed while its call waited, never one about its address",
      () =>
        Effect.gen(function* () {
          const fake = yield* Provider;
          const machines = yield* MachineTokens.MachineTokens;
          type Change = (
            scene: Scene,
            gateway: ConnectionStore.ModelProvider,
            writing: ConnectionStore.ModelsConnection
          ) => Effect.Effect<unknown, unknown>;
          const cases: ReadonlyArray<{
            readonly name: string;
            readonly change: Change;
            readonly answer: readonly [string, Record<string, unknown>];
          }> = [
            {
              name: "deleted, its role remapped",
              change: (scene, gateway, writing) =>
                Effect.gen(function* () {
                  yield* scene.connections.changeModels({
                    ...scene.who,
                    id: writing.id,
                    change: { kind: "remap", providerId: scene.provider.id, model: "gpt-5-mini" }
                  });
                  yield* scene.connections.changeModels({
                    ...scene.who,
                    id: gateway.id,
                    change: { kind: "delete" }
                  });
                }),
              answer: ["source_unavailable", { sent: false, reason: "connection_changed" }]
            },
            {
              name: "moved",
              change: (scene, gateway) =>
                scene.connections.changeModels({
                  ...scene.who,
                  id: gateway.id,
                  change: {
                    kind: "readdress",
                    credentials: Models.openAiCompatibleCredentials({
                      address: "https://moved.juniperworks.example/v1",
                      key: "sk-moved"
                    })
                  }
                }),
              answer: ["source_unavailable", { sent: false, reason: "connection_changed" }]
            },
            {
              name: "paused, its name no longer resolving",
              change: (scene, gateway) =>
                scene.connections
                  .changeModels({ ...scene.who, id: gateway.id, change: { kind: "pause" } })
                  .pipe(Effect.andThen(Effect.sync(() => void (lookups.refuse = true)))),
              answer: ["access_denied", { sent: false }]
            },
            {
              name: "its caller's key revoked, its name no longer resolving",
              change: (scene) =>
                machines
                  .revoke(scene.machines.member)
                  .pipe(Effect.andThen(Effect.sync(() => void (lookups.refuse = true)))),
              answer: ["access_denied", { sent: false }]
            }
          ];
          for (const { name, change, answer } of cases) {
            const scene = yield* setup();
            const gateway = yield* scene.connections.connectProvider({
              ...scene.who,
              provider: "openai-compatible",
              credentials: Models.openAiCompatibleCredentials({
                address: `https://${Fake.GATEWAY_HOST}/v1`,
                key: "sk-dev-gateway"
              })
            });
            const writing = yield* scene.connections.createRole({
              ...scene.who,
              handle: "gateway-writer",
              kind: "text",
              description: "gateway-writer",
              providerId: gateway.id,
              model: "juniper-notes"
            });
            const uses: Scene["uses"] = {
              ...scene.uses,
              writer: {
                kind: "models",
                handle: "gateway-writer",
                id: writing.id,
                revision: writing.metadataRevision
              }
            };
            lookups.asked.length = 0;
            lookups.refuse = false;
            // The provider's one place held by a call the gateway holds, so the next waits.
            const hold = fake.hold("POST");
            const holder = yield* write({ ...scene, uses }, scene.keys.owner, `Hold ${name}`).pipe(
              Effect.exit,
              Effect.forkChild
            );
            yield* Effect.promise(() => hold.arrived);
            const sent = fake.entries.length;
            const waiter = yield* door(scene.keys.member, {
              op: "models.generate",
              connection: { id: writing.id, handle: "gateway-writer" },
              args: { input: `Queued ${name}`, maxOutputTokens: 64 },
              expiresAt: now() + 30_000
            }).pipe(Effect.exit, Effect.forkChild);
            yield* waiting(scene, gateway.id);
            yield* change(scene, gateway, writing);
            hold.release();
            yield* Fiber.join(holder);
            const answered = yield* Fiber.join(waiter);
            if (Exit.isFailure(answered)) return assert.fail(`${name}: expected an answer`);
            const failure = decodeFailure(JSON.parse(answered.value.text));
            assert.deepStrictEqual<unknown>([failure.code, failure.details], answer, name);
            // Nothing past the held call reached the gateway, and a moved provider's new name
            // was never asked.
            assert.lengthOf(
              fake.entries.slice(sent).filter((entry) => entry.path.endsWith("/chat/completions")),
              0,
              name
            );
            assert.notInclude(lookups.asked, "moved.juniperworks.example", name);
          }
        })
    );

    it.effect(
      "answer 401 for a key revoked while its call waited, whatever became of the role",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const machines = yield* MachineTokens.MachineTokens;
          const marker = `Revoked and deleted ${scene.member.id}`;
          const { holder, waiter } = yield* holdThenQueue(
            scene,
            door(scene.keys.member, writer(scene, marker))
          );
          // The key is revoked and the role deleted while the call waits: the key answers.
          yield* machines.revoke(scene.machines.member);
          yield* scene.connections.changeModels({
            ...scene.who,
            id: scene.writer.id,
            change: { kind: "delete" }
          });
          yield* Fiber.interrupt(holder);
          const answered = yield* Fiber.join(waiter);
          if (Exit.isFailure(answered)) return assert.fail("expected an answer");
          const failure = decodeFailure(JSON.parse(answered.value.text));
          assert.deepStrictEqual(
            [answered.value.status, failure.code, failure.details],
            [401, "access_denied", { sent: false }]
          );
          assert.strictEqual(sentWith(marker).length, 0);
        })
    );

    it.effect(
      "answer a builder who lost the role while waiting as a missing role, even when its key can't be unsealed",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sql = yield* SqlClient.SqlClient;
          const teams = yield* Teams.Teams;
          const marker = `Lost and sealed ${scene.member.id}`;
          const { holder, waiter } = yield* holdThenQueue(
            scene,
            write(scene, scene.keys.member, marker)
          );
          // The member leaves the role's audience while the call waits, and the keyring no longer
          // holds the key the provider's credentials were sealed with.
          const actor = { companyId: scene.who.companyId, actorId: scene.who.userId };
          const team = yield* teams.create({ ...actor, name: "Admins" });
          yield* teams.setMemberships({ ...actor, teamId: team.id, add: [scene.who.userId] });
          yield* scene.connections.setAudience({
            ...scene.who,
            id: scene.writer.id,
            audience: { kind: "teams", teamIds: [team.id] }
          });
          yield* sql`UPDATE connections SET key_id = 'key_gone' WHERE id = ${scene.provider.id}`;
          yield* Fiber.interrupt(holder);
          const lost = refusal(yield* Fiber.join(waiter));
          // As the member's next call answers at its first check, where no key is read: as a
          // missing role does.
          const next = refusal(yield* Effect.exit(write(scene, scene.keys.member, "Asked after")));
          const shown = (failure: ReturnType<typeof refusal>) => [
            failure.code,
            failure.error,
            failure.details,
            failure.operation
          ];
          assert.deepStrictEqual(shown(lost), shown(next));
          assert.strictEqual(lost.code, "access_denied");
          assert.strictEqual(sentWith(marker).length, 0);
        })
    );

    it.effect("read the machine key and the role at one moment, just before sending", () =>
      Effect.gen(function* () {
        const machines = yield* MachineTokens.MachineTokens;
        const pause = (scene: Scene, kind: "pause" | "resume") =>
          scene.connections.changeModels({ ...scene.who, id: scene.writer.id, change: { kind } });
        // The role is paused while the call waits; just before its final read, the key is revoked
        // and the role resumed. Read apart, the key would pass before the revocation and the role
        // after the resumption, and the call would be sent.
        const before = yield* setup();
        const beforeMarker = `One moment ${before.member.id}`;
        const first = yield* holdThenQueue(before, write(before, before.keys.member, beforeMarker));
        yield* pause(before, "pause");
        hooks.finalRead = Effect.andThen(
          machines.revoke(before.machines.member),
          pause(before, "resume")
        );
        yield* Fiber.interrupt(first.holder);
        const refusedBefore = refusal(yield* Fiber.join(first.waiter));
        assert.deepStrictEqual(
          [refusedBefore.code, refusedBefore.details],
          ["access_denied", { sent: false }]
        );
        assert.strictEqual(sentWith(beforeMarker).length, 0);
        // Inside the final read, once the key has passed and before the role is read, the key is
        // revoked and the role resumed, committed apart from it. One snapshot still sees the role
        // paused and refuses; reads taken apart would see it resumed and send the call.
        const inside = yield* setup();
        const insideMarker = `One snapshot ${inside.member.id}`;
        const second = yield* holdThenQueue(
          inside,
          write(inside, inside.keys.member, insideMarker)
        );
        yield* pause(inside, "pause");
        const reached = yield* Deferred.make<void>();
        const applied = yield* Deferred.make<void>();
        hooks.inSnapshot = { reached, applied };
        yield* Fiber.interrupt(second.holder);
        yield* Deferred.await(reached);
        yield* machines.revoke(inside.machines.member);
        yield* pause(inside, "resume");
        yield* Deferred.succeed(applied, undefined);
        const refusedInside = refusal(yield* Fiber.join(second.waiter));
        assert.deepStrictEqual(
          [refusedInside.code, refusedInside.details],
          ["access_denied", { sent: false }]
        );
        assert.strictEqual(sentWith(insideMarker).length, 0);
      })
    );

    it.effect(
      "never send a call whose client went while it waited, give its place and the provider back, and close one already sent",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const { holder, waiter } = yield* holdThenQueue(
            scene,
            write(scene, scene.keys.member, "Waiting for room")
          );
          // The waiting call's client goes: once the door has seen it, its record says nothing
          // was sent.
          yield* Fiber.interrupt(waiter);
          const gone = yield* attempt(scene.member.id);
          assert.deepStrictEqual([gone.sent, gone.outcome], [false, "interrupted"]);
          // Its place in the queue came back: with room for one waiter, another call waits.
          const follow = yield* write(scene, scene.keys.member, "Follows after").pipe(
            Effect.exit,
            Effect.forkChild
          );
          yield* waiting(scene);
          // The held call's client goes too: it was sent, so the door closes the provider's
          // connection, and its record says it was sent.
          yield* Fiber.interrupt(holder);
          const closed = yield* Probes.use(({ settled }) =>
            next(settled, (entry) => entry.mode === "hang")
          );
          assert.isTrue(closed.closedEarly);
          const held = yield* attempt(scene.owner.user.id);
          assert.deepStrictEqual([held.sent, held.outcome], [true, "interrupted"]);
          // The provider's place came back: the follow-up is sent and answers.
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(follow)));
          assert.deepStrictEqual(
            [sentWith("Waiting for room").length, sentWith("Follows after").length],
            [0, 1]
          );
        })
    );

    it.effect("never send a call that expires while it waits, the dispatch floor holding", () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const marker = `Expires waiting ${scene.member.id}`;
        const { holder, waiter } = yield* holdThenQueue(
          scene,
          write(scene, scene.keys.member, marker, 6_000)
        );
        // Five of its six seconds pass while it waits; granted then, it has under the floor.
        time.skew += 5_000;
        yield* Fiber.interrupt(holder);
        const failure = refusal(yield* Fiber.join(waiter));
        assert.deepStrictEqual(
          [failure.code, failure.limitId, failure.details],
          ["timeout", "models.send.floor", { sent: false }]
        );
        assert.strictEqual(sentWith(marker).length, 0);
      })
    );

    it.effect(
      "take nothing for a call with too little time left: no day's call, no queue, the key sealed",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sealedBefore = unsealed.count;
          const askedBefore = askedFor.length;
          const late = yield* door(scene.keys.owner, writer(scene, "Too late", now() + 1_500));
          assert.strictEqual(late.status, 504);
          const failure = decodeFailure(JSON.parse(late.text));
          assert.deepStrictEqual(
            [failure.code, failure.limitId, failure.details],
            ["timeout", "models.send.floor", { sent: false }]
          );
          assert.strictEqual(unsealed.count, sealedBefore);
          assert.strictEqual(askedFor.length, askedBefore);
          assert.deepStrictEqual(yield* days(scene.who.userId), []);
          assert.strictEqual(sentWith("Too late").length, 0);
          // With the provider held and the queue full, too little time left still answers
          // `timeout`, never `busy`, and asks nothing of the queue.
          const { holder, waiter } = yield* holdThenQueue(
            scene,
            write(scene, scene.keys.member, `Fills the queue ${scene.member.id}`)
          );
          const askedFull = askedFor.length;
          const full = yield* door(
            scene.keys.owner,
            writer(scene, "Late into a full queue", now() + 1_500)
          );
          assert.deepStrictEqual(
            [full.status, decodeFailure(JSON.parse(full.text)).code],
            [504, "timeout"]
          );
          assert.strictEqual(askedFor.length, askedFull);
          yield* Fiber.interrupt(holder);
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(waiter)));
        })
    );

    it.effect(
      "count a call's ceiling from its arrival, before its token is checked, whatever its expiry",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          // A far-future expiry still gets an action's deadline, counted from arrival: here the
          // token check takes 6.5 of its 8 seconds, so too little is left to send it.
          hooks.authenticate = Effect.sync(() => {
            time.skew += CEILING - FLOOR + 500;
          });
          const slow = yield* door(scene.keys.owner, writer(scene, "Slow token", now() + 600_000));
          const failure = decodeFailure(JSON.parse(slow.text));
          assert.deepStrictEqual(
            [slow.status, failure.code, failure.details],
            [504, "timeout", { sent: false }]
          );
          assert.deepStrictEqual(
            (yield* calls(scene.who.userId)).map((row) => row.deadlineMs),
            [CEILING]
          );
          assert.strictEqual(sentWith("Slow token").length, 0);
        })
    );

    it.effect(
      "refuse a body past models.ingress.bytes as it streams with no declared length, sending nothing",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const ingress = yield* ContractLimits.get("models.ingress.bytes");
          const at = yield* port;
          const answer = yield* Effect.promise(() =>
            stalledUpload(at, head(scene.keys.owner), { chunked: ingress + 1_024 })
          );
          assert.strictEqual(answer.status, 413);
          const failure = decodeFailure(JSON.parse(answer.body));
          assert.deepStrictEqual(
            [failure.code, failure.limitId, failure.details],
            ["too_large", "models.ingress.bytes", { sent: false }]
          );
          assert.isDefined(answer.closedAfterMs);
          assert.deepStrictEqual(yield* calls(scene.who.userId), []);
          assert.deepStrictEqual(yield* days(scene.who.userId), []);
        })
    );

    it.effect(
      "refuse a call with no token, or with a token that isn't a machine's, as the API does",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const agents = yield* AgentConnections.AgentConnections;
          const agent = yield* agents.create({
            userId: scene.owner.user.id,
            clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
            clientName: "Claude"
          });
          const unauthorized = JSON.stringify({
            ok: false,
            error: "Missing or invalid API token."
          });
          for (const token of [undefined, "not-a-token", agent.tokens.accessToken]) {
            const answer = yield* door(token, writer(scene, "No machine"));
            assert.deepStrictEqual(
              [answer.status, answer.text],
              [401, unauthorized],
              String(token)
            );
          }
          assert.deepStrictEqual(yield* calls(scene.who.userId), []);
          assert.strictEqual(sentWith("No machine").length, 0);
        })
    );

    it.effect(
      "say a call was sent when its answer fails after the provider answered, naming its row",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const answer = yield* door(scene.keys.owner, {
            op: "models.decide",
            connection: { id: scene.triage.id, handle: "triage" },
            args: { input: "[nan] which team?", questions },
            expiresAt: now() + 5_000
          });
          assert.strictEqual(answer.status, 503);
          const failure = decodeFailure(JSON.parse(answer.text));
          assert.deepStrictEqual(
            [failure.code, failure.details, failure.operation],
            ["source_unavailable", { sent: true }, "models.decide"]
          );
          assert.isDefined(failure.correlationId);
          // The row it names says the call failed, as its answer did; its model attempt says the
          // provider answered.
          assert.deepStrictEqual(
            (yield* calls(scene.who.userId)).map((row) => [row.op, row.outcome, row.outcomeCode]),
            [["models.decide", "failure", "source_unavailable"]]
          );
          const attempted = yield* attempt(scene.who.userId);
          assert.deepStrictEqual([attempted.outcome, attempted.sent], ["success", true]);
        })
    );

    it.effect(
      "refuse in patchy dev, saying nothing was sent, a call with bad arguments or too little time",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const bad = refusal(
            yield* Effect.exit(
              ask(scene, scene.keys.owner, "models.generate", { connection: "writer", input: 1 })
            )
          );
          assert.deepStrictEqual([bad.code, bad.details], ["invalid_request", { sent: false }]);
          const short = refusal(
            yield* Effect.exit(write(scene, scene.keys.owner, "No time locally", 1_000))
          );
          assert.deepStrictEqual(
            [short.code, short.limitId, short.details],
            ["timeout", "models.send.floor", { sent: false }]
          );
          // Neither reached the instance.
          assert.deepStrictEqual(yield* calls(scene.who.userId), []);
        })
    );

    it.effect(
      "say a call was unsent when the instance refused before its door, and leave it unknown when it can't tell",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          /** A server on its own port, answering each request once its body is read. */
          const serve = (answer: (response: ServerResponse, body: string) => void) =>
            Effect.acquireRelease(
              Effect.callback<ReturnType<typeof createServer>>((resume) => {
                const server = createServer((request, response) => {
                  let body = "";
                  request.on("data", (chunk: Buffer) => void (body += chunk.toString("utf8")));
                  request.on("end", () => answer(response, body));
                });
                server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
              }),
              (server) =>
                Effect.callback<void>((resume) => {
                  server.closeAllConnections();
                  server.close(() => resume(Effect.void));
                })
            ).pipe(
              Effect.map((server) => {
                const address = server.address();
                return address === null || typeof address === "string"
                  ? assert.fail("Expected a port")
                  : `http://127.0.0.1:${address.port}`;
              })
            );
          // Where a redirect points: another origin, which must never hear the call.
          const elsewhere: string[] = [];
          const elsewhereUrl = yield* serve((response, body) => {
            elsewhere.push(body);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true, value: { text: "Answered elsewhere" } }));
          });
          // A stub instance in front of the door: a refused key, the per-address limit, an
          // older host without the route, each as the instance answers them and as something
          // else in front could; an answer in no wire; redirects; a 421, which Node's fetch
          // would answer by sending the call again; and one that never comes.
          const answers: Record<
            string,
            | {
                readonly status: number;
                readonly body: string;
                readonly headers?: Record<string, string>;
              }
            | "hang"
          > = {
            key: {
              status: 401,
              body: JSON.stringify({ ok: false, error: "Missing or invalid API token." })
            },
            otherKey: { status: 401, body: "<html>Sign in to the proxy</html>" },
            address: {
              status: 429,
              body: JSON.stringify({
                ok: false,
                error: "Rate limit exceeded.",
                code: "rate_limited",
                retryAfterSeconds: 7
              })
            },
            otherAddress: {
              status: 429,
              body: JSON.stringify({
                ok: false,
                error: "Slow down.",
                code: "rate_limited",
                retryAfterSeconds: 3
              })
            },
            older: { status: 404, body: JSON.stringify({ ok: false, error: "Not found." }) },
            other404: { status: 404, body: JSON.stringify({ ok: false, error: "No such page." }) },
            proxy: { status: 502, body: "<html>Bad gateway</html>" },
            misdirected: { status: 421, body: "<html>Misdirected Request</html>" },
            moved: {
              status: 307,
              body: "",
              headers: { location: `${elsewhereUrl}/api/connections/dev-model` }
            },
            movedForGood: {
              status: 308,
              body: "",
              headers: { location: `${elsewhereUrl}/api/connections/dev-model` }
            },
            silent: "hang"
          };
          let answering = "key";
          // How many requests each answer was given.
          const heard: Record<string, number> = {};
          const stubUrl = yield* serve((response) => {
            heard[answering] = (heard[answering] ?? 0) + 1;
            const answer = answers[answering]!;
            if (answer === "hang") return;
            response.writeHead(answer.status, {
              "content-type": "application/json",
              ...answer.headers
            });
            response.end(answer.body);
          });
          const seen: Record<string, unknown> = {};
          const said: Record<string, string> = {};
          for (const name of Object.keys(answers)) {
            answering = name;
            // The silent one is waited for two and a half seconds of its action, then given up.
            const failure = refusal(
              yield* Effect.exit(
                ask(
                  scene,
                  scene.keys.owner,
                  "models.generate",
                  text("Through a stub"),
                  2_500,
                  stubUrl
                )
              )
            );
            seen[name] = [failure.code, failure.details];
            said[name] = failure.error;
          }
          assert.deepStrictEqual(seen, {
            key: ["access_denied", { sent: false }],
            otherKey: ["source_unavailable", undefined],
            address: ["rate_limited", { sent: false }],
            otherAddress: ["source_unavailable", undefined],
            older: ["source_unavailable", { sent: false }],
            other404: ["source_unavailable", undefined],
            proxy: ["source_unavailable", undefined],
            moved: ["source_unavailable", undefined],
            movedForGood: ["source_unavailable", undefined],
            misdirected: ["source_unavailable", undefined],
            silent: ["timeout", undefined]
          });
          // Each call was sent once, and neither redirect was followed.
          assert.deepStrictEqual(
            heard,
            Object.fromEntries(Object.keys(answers).map((name) => [name, 1]))
          );
          assert.deepStrictEqual(elsewhere, []);
          // Only the instance's own refusals give its advice; the rest read as a failed instance.
          assert.include(said.key, "patchy login");
          assert.include(said.address, "limiting requests from this address");
          assert.strictEqual(said.otherKey, said.proxy);
          assert.strictEqual(said.otherAddress, said.proxy);
          // Nothing listening: whether a request left is unknown, so it says nothing either way.
          const closed = refusal(
            yield* Effect.exit(
              ask(
                scene,
                scene.keys.owner,
                "models.generate",
                text("Nothing there"),
                60_000,
                "http://127.0.0.1:9"
              )
            )
          );
          assert.deepStrictEqual([closed.code, closed.details], ["source_unavailable", undefined]);
        }).pipe(Effect.scoped)
    );
  }
);
