import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  CURRENT_RELEASE,
  DevModelsGroup,
  type Manifest,
  type ModelsDecided,
  RuntimeFailure,
  WIRE_VERSION
} from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { Authorization, MachineTokens } from "@patchy/auth";
import { Teams } from "@patchy/companies";
import { ContractLimits, Limits } from "@patchy/limits";
import { Binding, LoadedVersions, Runtime } from "@patchy/runtime";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Admission from "./Admission.js";
import * as Dev from "./Dev.js";
import * as DevCalls from "./DevCalls.js";
import * as Fake from "./Fake.js";
import * as Source from "./Source.js";

/**
 * `patchy dev`'s model calls end to end below the CLI: the repo's dev binding in an action, the
 * instance's dev door on a socket over a migrated database and the host's admission queue, and
 * the fake provider the role's provider is sent to. One provider request runs at a time, so a
 * test can hold a call in the queue. No real provider is ever called.
 */

const KEY = "sk-dev-calls-key-marker";
const events: WideEvents.WideEvent[] = [];
const recording = WideEvents.layerWithSink.pipe(
  Layer.provide(
    Layer.succeed(WideEvents.Sink, { write: (event) => Effect.sync(() => void events.push(event)) })
  )
);

/** The runtime this door drains with; it serves no published versions here. */
const runtime = Layer.effect(
  Runtime.Runtime,
  Runtime.make(
    {},
    {
      origin: "https://patchy.example",
      identity: () => Effect.fail(new Runtime.AccessDenied({}))
    }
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

/** The fake provider the suite's roles are mapped to. */
class Provider extends Context.Service<Provider, Fake.Fake>()("test/DevCalls/Provider") {}

/** The door with the Models switch `on`, over its own migrated database. */
const serve = (on: boolean) => {
  const config = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      PATCHY_MODELS: on ? "true" : "",
      PATCHY_LIMITS_JSON: JSON.stringify({ "models.outbound.provider": 1 })
    })
  );
  return HttpRouter.serve(
    HttpApiBuilder.layer(HttpApi.make("patchy").add(DevModelsGroup)).pipe(
      Layer.provide(DevCalls.layer.pipe(Layer.provide(config))),
      Layer.provide(Authorization.layer)
    ),
    { disableLogger: true, disableListenLog: true }
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(runtime),
    Layer.provideMerge(
      Layer.mergeAll(
        recording,
        Admission.layer.pipe(Layer.provide(config)),
        MachineTokens.layer,
        Limits.layer
      )
    ),
    Layer.provideMerge(
      Layer.unwrap(
        Effect.gen(function* () {
          return Source.layerAt((yield* Provider).url);
        })
      )
    ),
    Layer.provideMerge(Layer.effect(Provider, Fake.start())),
    Layer.provideMerge(Pages.services(PidgeonSource.layer)),
    Layer.provide(Layer.succeed(ContractLimits.overrides, { "models.dev.calls.perMinute": 3 }))
  );
};

const origin = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer;
  if (server.address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
  return `http://127.0.0.1:${server.address.port}`;
});

let companies = 0;
/**
 * A company with an OpenAI key and two roles on it, `triage` deciding and `writer` writing, an
 * admin and a member, each with this machine's key, and the repo's declarations of both roles.
 */
const setup = Effect.fn(function* () {
  const owner = yield* Pages.createCompany(`dev-models-${++companies}`);
  const member = yield* Pages.addMember(owner);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const provider = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make(KEY)
  });
  const role = (handle: string, kind: "decision" | "text") =>
    store.createRole({
      ...who,
      handle,
      kind,
      description: handle,
      providerId: provider.id,
      model: kind === "decision" ? "gpt-6-luna" : "gpt-5-mini"
    });
  const triage = yield* role("triage", "decision");
  const writer = yield* role("writer", "text");
  const tokens = yield* MachineTokens.MachineTokens;
  const keys = {
    owner: (yield* tokens.mint({ userId: owner.user.id, name: "Owner laptop" })).token,
    member: (yield* tokens.mint({ userId: member.id, name: "Member laptop" })).token
  };
  const uses: (typeof Manifest.Type)["uses"] = {
    triage: { kind: "models", handle: "triage", id: triage.id, revision: triage.metadataRevision },
    writer: { kind: "models", handle: "writer", id: writer.id, revision: writer.metadataRevision }
  };
  return { owner, member, store, who, provider, triage, writer, keys, uses };
});
type Scene = Effect.Success<ReturnType<typeof setup>>;

/** A local tier 2 dev binding for the repo, as `patchy dev` admits its developer's viewer. */
const local = (scene: Scene, deadline = Date.now() + 60_000) => {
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

/** The repo's model handlers in `patchy dev`, sending to this door with `token`. */
const handlers = (token: string) =>
  Effect.flatMap(origin, (apiUrl) =>
    Dev.handlers({ apiUrl, token: Option.some(Redacted.make(token)) }).pipe(
      Effect.provide(FetchHttpClient.layer)
    )
  );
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

/** The refusal a call ended with, as the page reads it. */
const refusal = <A>(exit: Exit.Exit<A, Runtime.RuntimeError>) => {
  if (Exit.isSuccess(exit)) return assert.fail("expected a refusal");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (error?._tag !== "Fail") return assert.fail("expected a typed refusal");
  return Runtime.toFailure(error.error);
};
const decodeFailure = Schema.decodeUnknownSync(RuntimeFailure);
/** One request straight to the door, as no dev binding would send it. */
const door = Effect.fn("test.devCalls.door")(function* (token: string, body: unknown) {
  const url = `${yield* origin}/api/connections/dev-model`;
  return yield* Effect.promise(async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: (await response.json()) as unknown };
  });
});
/** The `dev` door's model attempts for one person, oldest first. */
const attempts = (userId: string) =>
  events.filter(
    (event): event is WideEvents.ModelEvent =>
      event.type === "model" && event.door === "dev" && event.viewerId === userId
  );
/** What the fake has heard since `from` requests. */
const heard = (from: number) =>
  Effect.gen(function* () {
    return (yield* Provider).entries.slice(from);
  });
const sent = Effect.gen(function* () {
  return (yield* Provider).entries.length;
});
/** Polls `ready` until it holds, a few seconds at most. */
const until = <R>(ready: Effect.Effect<boolean, unknown, R>) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 300; tries++) {
      if (yield* ready) return;
      yield* Effect.sleep("10 millis");
    }
    return assert.fail("timed out waiting");
  });
const counted = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly calls: number }>`SELECT calls FROM model_dev_calls
      WHERE user_id = ${userId} AND day = (now() AT TIME ZONE 'UTC')::date`;
    return rows[0]?.calls ?? 0;
  });

it.layer(serve(true), { excludeTestServices: true, timeout: "60 seconds" })(
  "patchy dev model calls",
  (it) => {
    it.effect(
      "reach the role's provider as the machine's person and answer, recorded as dev calls",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const from = yield* sent;
          const made = yield* handlers(scene.keys.owner);
          const binding = local(scene);
          const decided = yield* made["models.decide"]
            .run({ connection: "triage", input: "I was charged twice for my refund", questions })
            .pipe(Effect.provideService(Binding.Binding, binding));
          assert.deepStrictEqual((decided as ModelsDecided).answers, {
            team: { choice: "billing", probabilities: { billing: 0.7, technical: 0.3 } }
          });
          const written = yield* made["models.generate"]
            .run(text("Refund the second charge today"))
            .pipe(Effect.provideService(Binding.Binding, binding));
          assert.include(
            (written as { text: string }).text,
            'starting "refund the second charge today"'
          );
          // Both went to the provider the roles are mapped to, with the company's key.
          assert.deepStrictEqual(
            (yield* heard(from)).map((entry) => [entry.path, entry.status]),
            [
              ["/v1/decisions", 200],
              ["/v1/responses", 200]
            ]
          );
          // Each is a dev attempt of the token's person, and a machine call in recent calls.
          assert.deepStrictEqual(
            attempts(scene.owner.user.id).map((event) => ({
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
          const sql = yield* SqlClient.SqlClient;
          const calls = yield* sql<{
            op: string;
            credentialKind: string;
            patchId: string | null;
            connectionId: string | null;
            outcome: string;
          }>`SELECT op, credential_kind AS "credentialKind", patch_id AS "patchId",
              connection_id AS "connectionId", outcome
            FROM runtime_calls WHERE user_id = ${scene.owner.user.id} ORDER BY at, id`;
          assert.deepStrictEqual(calls, [
            {
              op: "models.decide",
              credentialKind: "machine",
              patchId: null,
              connectionId: scene.triage.id,
              outcome: "success"
            },
            {
              op: "models.generate",
              credentialKind: "machine",
              patchId: null,
              connectionId: scene.writer.id,
              outcome: "success"
            }
          ]);
          // Nothing Patchy recorded holds the key, the input or the answer.
          const recorded = JSON.stringify([...attempts(scene.owner.user.id), calls]);
          for (const marker of [KEY, "charged twice", "Read "]) assert.notInclude(recorded, marker);
        })
    );

    it.effect(
      "refuse the call after the day's limit with nothing sent, and count again the next UTC day",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const sql = yield* SqlClient.SqlClient;
          const made = yield* handlers(scene.keys.owner);
          const call = Effect.suspend(() =>
            made["models.generate"]
              .run(text("Where is my order?"))
              .pipe(Effect.provideService(Binding.Binding, local(scene)))
          );
          const daily = ContractLimits.get("models.dev.calls.daily");
          // The person has made all but one of today's calls.
          yield* sql`INSERT INTO model_dev_calls (company_id, user_id, day, calls)
            VALUES (${scene.who.companyId}, ${scene.who.userId},
              (now() AT TIME ZONE 'UTC')::date, ${(yield* daily) - 1})`;
          const from = yield* sent;
          yield* call;
          assert.strictEqual(yield* counted(scene.who.userId), yield* daily);
          const refused = refusal(yield* Effect.exit(call));
          assert.strictEqual(refused.code, "rate_limited");
          assert.strictEqual(refused.limitId, "models.dev.calls.daily");
          assert.strictEqual(refused.value, yield* daily);
          assert.deepStrictEqual(refused.details, { sent: false });
          assert.isAtMost(refused.retryAfter ?? 0, 86_400);
          assert.isAtLeast(refused.retryAfter ?? 0, 1);
          assert.strictEqual((yield* heard(from)).length, 1);
          // Its attempt says it was refused before anything was sent.
          const last = attempts(scene.who.userId).at(-1)!;
          assert.strictEqual(last.sent, false);
          assert.strictEqual(last.code, "rate_limited");
          // The day turns: the count was yesterday's, so today's first call answers, and the
          // spent day is forgotten.
          yield* sql`UPDATE model_dev_calls SET day = day - 1 WHERE user_id = ${scene.who.userId}`;
          yield* call;
          assert.deepStrictEqual(
            yield* sql<{ readonly calls: number }>`SELECT calls FROM model_dev_calls
              WHERE user_id = ${scene.who.userId}`,
            [{ calls: 1 }]
          );
          assert.strictEqual((yield* heard(from)).length, 2);
        })
    );

    it.effect("counts each person's UTC day apart, refusing once its budget is spent", () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const count = (userId: string, day: string) =>
          DevCalls.countDay({ companyId: scene.who.companyId, userId, day, budget: 2 });
        assert.deepStrictEqual(
          [
            yield* count(scene.owner.user.id, "2026-11-27"),
            yield* count(scene.owner.user.id, "2026-11-27"),
            yield* count(scene.owner.user.id, "2026-11-27"),
            yield* count(scene.member.id, "2026-11-27"),
            yield* count(scene.owner.user.id, "2026-11-28")
          ],
          [true, true, false, true, true]
        );
      })
    );

    it.effect("refuse past the person's calls a minute, before checking or counting them", () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const made = yield* handlers(scene.keys.member);
        const call = Effect.suspend(() =>
          made["models.generate"]
            .run(text("Quick question"))
            .pipe(Effect.provideService(Binding.Binding, local(scene)))
        );
        const from = yield* sent;
        for (let calls = 0; calls < 3; calls++) yield* call;
        const refused = refusal(yield* Effect.exit(call));
        assert.strictEqual(refused.code, "rate_limited");
        assert.strictEqual(refused.limitId, "models.dev.calls.perMinute");
        assert.deepStrictEqual(refused.details, { sent: false });
        assert.strictEqual((yield* heard(from)).length, 3);
        assert.strictEqual(yield* counted(scene.member.id), 3);
      })
    );

    it.effect(
      "refuse a builder without access to the role, as a published call would be, sending nothing",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const teams = yield* Teams.Teams;
          const actor = { companyId: scene.who.companyId, actorId: scene.who.userId };
          const team = yield* teams.create({ ...actor, name: "Writers" });
          yield* teams.setMemberships({ ...actor, teamId: team.id, add: [scene.who.userId] });
          yield* scene.store.setAudience({
            ...scene.who,
            id: scene.writer.id,
            audience: { kind: "teams", teamIds: [team.id] }
          });
          const from = yield* sent;
          // The member's key, from either local viewer: the instance answers as the key's person.
          const asMember = yield* handlers(scene.keys.member);
          const denied = refusal(
            yield* Effect.exit(
              asMember["models.generate"]
                .run(text("Draft a reply"))
                .pipe(Effect.provideService(Binding.Binding, local(scene)))
            )
          );
          assert.strictEqual(denied.code, "access_denied");
          assert.deepStrictEqual(denied.details, { sent: false });
          // The admin is on the team, so the same repo's call answers for them.
          const asOwner = yield* handlers(scene.keys.owner);
          yield* asOwner["models.generate"]
            .run(text("Draft a reply"))
            .pipe(Effect.provideService(Binding.Binding, local(scene)));
          assert.strictEqual((yield* heard(from)).length, 1);
          // A refused call is never counted for the day; another company's role is refused alike.
          assert.strictEqual(yield* counted(scene.member.id), 0);
          const other = yield* setup();
          const foreign = yield* door(scene.keys.owner, {
            op: "models.generate",
            connection: { id: other.writer.id, handle: "writer" },
            args: { input: "Hello", maxOutputTokens: 64 },
            expiresAt: Date.now() + 30_000
          });
          assert.strictEqual(foreign.status, 403);
          assert.strictEqual(decodeFailure(foreign.body).code, "access_denied");
          assert.strictEqual((yield* heard(from)).length, 1);
        })
    );

    it.effect("never send a call whose expiry has passed, and say so", () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const from = yield* sent;
        const late = yield* door(scene.keys.owner, {
          op: "models.generate",
          connection: { id: scene.writer.id, handle: "writer" },
          args: { input: "Hello", maxOutputTokens: 64 },
          expiresAt: Date.now() - 1
        });
        assert.strictEqual(late.status, 504);
        const failure = decodeFailure(late.body);
        assert.strictEqual(failure.code, "timeout");
        assert.deepStrictEqual(failure.details, { sent: false });
        assert.strictEqual((yield* heard(from)).length, 0);
      })
    );

    it.effect("refuse a call past models.ingress.bytes as it is read, sending nothing", () =>
      Effect.gen(function* () {
        const scene = yield* setup();
        const from = yield* sent;
        const huge = yield* door(scene.keys.owner, {
          op: "models.generate",
          connection: { id: scene.writer.id, handle: "writer" },
          args: { input: "x".repeat(1024 * 1024), maxOutputTokens: 64 },
          expiresAt: Date.now() + 30_000
        });
        assert.strictEqual(huge.status, 413);
        const failure = decodeFailure(huge.body);
        assert.strictEqual(failure.code, "too_large");
        assert.strictEqual(failure.limitId, "models.ingress.bytes");
        assert.deepStrictEqual(failure.details, { sent: false });
        assert.strictEqual((yield* heard(from)).length, 0);
        assert.strictEqual(yield* counted(scene.who.userId), 0);
      })
    );

    it.effect(
      "never send a call whose client went while it waited, and close one already sent",
      () =>
        Effect.gen(function* () {
          const scene = yield* setup();
          const from = yield* sent;
          // The owner's call holds the one provider request at the fake.
          const owner = yield* handlers(scene.keys.owner);
          const holding = yield* owner["models.generate"]
            .run(text("[fake:hang] hold the line"))
            .pipe(Effect.provideService(Binding.Binding, local(scene)), Effect.forkChild);
          yield* until(Effect.map(heard(from), (entries) => entries.length === 1));
          // The member's call is counted, so it is past its first check and waits in the queue.
          const member = yield* handlers(scene.keys.member);
          const waiting = yield* member["models.generate"]
            .run(text("Waiting for room"))
            .pipe(Effect.provideService(Binding.Binding, local(scene)), Effect.forkChild);
          yield* until(Effect.map(counted(scene.member.id), (calls) => calls === 1));
          // Its client goes. Once the door has seen it, nothing is left of the call to send.
          yield* Fiber.interrupt(waiting);
          yield* until(Effect.sync(() => attempts(scene.member.id).length === 1));
          assert.strictEqual(attempts(scene.member.id)[0]!.sent, false);
          assert.strictEqual(attempts(scene.member.id)[0]!.outcome, "interrupted");
          // The held call's client goes too: it was sent, so the door closes the provider's
          // connection, and its record says it was sent.
          yield* Fiber.interrupt(holding);
          yield* until(Effect.sync(() => attempts(scene.owner.user.id).length === 1));
          assert.strictEqual(attempts(scene.owner.user.id)[0]!.sent, true);
          yield* until(
            Effect.map(heard(from), (entries) => entries.every((entry) => entry.closedEarly))
          );
          assert.strictEqual((yield* heard(from)).length, 1);
        })
    );
  }
);

it.layer(serve(false), { excludeTestServices: true, timeout: "60 seconds" })(
  "patchy dev model calls with the Models switch off",
  (it) => {
    it.effect("are refused before anything is read or recorded", () =>
      Effect.gen(function* () {
        const tokens = yield* MachineTokens.MachineTokens;
        const owner = yield* Pages.createCompany("dev-models-off");
        const minted = yield* tokens.mint({ userId: owner.user.id, name: "Laptop" });
        const answer = yield* door(minted.token, {
          op: "models.generate",
          connection: { id: "conn_none", handle: "writer" },
          args: { input: "Hello", maxOutputTokens: 64 },
          expiresAt: Date.now() + 30_000
        });
        assert.strictEqual(answer.status, 400);
        assert.strictEqual(decodeFailure(answer.body).code, "invalid_request");
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT id FROM runtime_calls WHERE user_id = ${owner.user.id}`,
          []
        );
      })
    );
  }
);
