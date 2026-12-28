// @effect-diagnostics globalDate:off globalDateInEffect:off nodeBuiltinImport:off -- SDK fixtures carry Date timestamps derived from TestClock; a launch's token is checked against node:crypto independently.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { createHash } from "node:crypto";
import type { RunTaskCommandInput, Task, TaskDefinition } from "@aws-sdk/client-ecs";
import { assert, it } from "@effect/vitest";
import * as WideEvents from "@patchy/analytics/wide-events";
import { OperatingLimits } from "@patchy/limits";
import { registry } from "@patchy/limits/registry";
import type * as GuestProtocol from "@patchy/api/guest";
import type * as Management from "@patchy/api/management";
import * as Testing from "@patchy/sql/testing";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ecs from "./ecs.js";
import * as EcsTaskProvider from "./ecsTaskProvider.js";
import * as Fleet from "./fleet.js";
import * as TaskProvider from "./TaskProvider.js";
import * as ActiveMembersTest from "./test/activeMembers.js";
import { NodeCryptography } from "@patchy/core";

// Synthetic account, never a real deployment identifier.
const arnPrefix = `arn:aws:ecs:us-east-1:${"0".repeat(12)}`;
const options: EcsTaskProvider.Options = {
  region: "us-east-1",
  cluster: "test-cluster",
  fleetId: "test-fleet",
  subnetIds: ["subnet-private"],
  bootstrapSecurityGroupId: "sg-private",
  current: {
    deploymentRevision: "current",
    taskDefinition: `${arnPrefix}:task-definition/exec:2`,
    secret: Redacted.make("current-test-secret")
  },
  previous: {
    deploymentRevision: "previous",
    taskDefinition: `${arnPrefix}:task-definition/exec:1`,
    secret: Redacted.make("previous-test-secret")
  },
  callbackUrls: ["http://10.0.0.1:8787/callback"]
};
const revisions = [options.current, options.previous!];

// Alternate external-service layer: ECS retains tasks and idempotency tokens across host clients.
// Each supervisor accepts the secrets its host injected and answers at the task's address; a
// fresh task can be given a stopped task's address. Supervisors hold the versions bound with their
// bundle. "previous" models the release before identity checks, binds by hash and touches: it
// refuses `taskId` and `binding` as unknown keys.
const cloud = Effect.gen(function* () {
  const tasks = new Map<string, Task>();
  const tokens = new Map<string, string>();
  const omitted = new Set<string>();
  const missing = new Set<string>();
  const failedStops = new Set<string>();
  const stopped = yield* Queue.unbounded<string>();
  const definitions = new Map<string, TaskDefinition>(
    revisions.map((revision) => [
      revision.taskDefinition,
      {
        taskDefinitionArn: revision.taskDefinition,
        cpu: String(TaskProvider.definition.cpu),
        memory: String(TaskProvider.definition.memory),
        networkMode: "awsvpc",
        requiresCompatibilities: ["FARGATE"],
        containerDefinitions: [{ name: "exec", user: "0" }]
      }
    ])
  );
  const supervisors = new Map<
    string,
    {
      taskId: string;
      revision: string;
      secrets: readonly string[];
      companyId: string | null;
      bindingEpoch: number;
      stopped: boolean;
      invokes: number;
      /** Process generation by held version. */
      held: Map<string, number>;
      /** Binds that carried a bundle's bytes, and binds by hash, refused ones included. */
      uploads: number;
      byHash: number;
      touches: number;
    }
  >();
  let generations = 0;
  // Every RunTask request as ECS received it, refused ones included.
  const launches: RunTaskCommandInput[] = [];
  let ignoreSize = false;
  let loseRunReply = false;
  let loseInvokeReply = false;
  let refusal:
    { readonly how: "failures" | "client" | "server"; readonly attempts: number } | undefined;
  let malformReply = false;
  let reusedAddress: string | undefined;
  let describes = 0;
  let described = 0;
  const ecs = Ecs.Ecs.of({
    describeTaskDefinition: (input) =>
      Effect.succeed({
        $metadata: {},
        taskDefinition: definitions.get(input.taskDefinition!)!
      }),
    listTasks: (input) =>
      Effect.sync(() => ({
        $metadata: {},
        taskArns: [...tasks.entries()]
          .filter(
            ([arn, task]) =>
              !omitted.has(arn) &&
              (input.desiredStatus === "STOPPED"
                ? task.lastStatus === "STOPPED"
                : task.lastStatus !== "STOPPED")
          )
          .map(([arn]) => arn)
      })),
    describeTasks: (input) =>
      Effect.sync(() => {
        describes++;
        described += input.tasks?.length ?? 0;
        return {
          $metadata: {},
          tasks: (input.tasks ?? []).flatMap((arn) => {
            const task = tasks.get(arn);
            // Each response is a fresh copy, as the SDK's is, never the stored task.
            return task && !missing.has(arn) ? [structuredClone(task)] : [];
          }),
          failures: (input.tasks ?? [])
            .filter((arn) => missing.has(arn) || !tasks.has(arn))
            .map((arn) => ({ arn, reason: "MISSING" }))
        };
      }),
    runTask: Effect.fn("TestEcs.runTask")(function* (input) {
      if (refusal !== undefined) {
        const { how, attempts } = refusal;
        refusal = undefined;
        launches.push(input);
        if (how === "failures")
          return { $metadata: { attempts }, tasks: [], failures: [{ reason: "RESOURCE:CPU" }] };
        // The SDK's own errors: a modeled client error with its 4xx, and an unmodeled 500 it
        // also marks a client fault, each with the attempts its retries made.
        return yield* new Ecs.EcsError({
          operation: "runTask",
          cause: Object.assign(new Error("Invalid CPU or memory value specified"), {
            name: how === "client" ? "InvalidParameterException" : "UnknownError",
            $fault: "client",
            $metadata: { httpStatusCode: how === "client" ? 400 : 500, attempts }
          })
        });
      }
      launches.push(input);
      const existing = tokens.get(input.clientToken!);
      if (existing) return { $metadata: {}, tasks: [tasks.get(existing)!] };
      const now = yield* Clock.currentTimeMillis;
      const arn = `${arnPrefix}:task/test-cluster/${tasks.size + 1}`;
      const address = reusedAddress ?? `10.0.1.${tasks.size + 1}`;
      reusedAddress = undefined;
      const tag = (key: string) => input.tags!.find((entry) => entry.key === key)!.value!;
      const definition = definitions.get(input.taskDefinition!)!;
      const task: Task = {
        taskArn: arn,
        taskDefinitionArn: input.taskDefinition,
        // Fargate runs the task at the launch's size override, else at its definition's.
        cpu: ignoreSize ? definition.cpu : (input.overrides?.cpu ?? definition.cpu),
        memory: ignoreSize ? definition.memory : (input.overrides?.memory ?? definition.memory),
        startedBy: input.startedBy,
        group: input.group,
        tags: input.tags,
        createdAt: new Date(now),
        startedAt: new Date(now),
        lastStatus: "RUNNING",
        attachments: [
          {
            type: "ElasticNetworkInterface",
            details: [{ name: "privateIPv4Address", value: address }]
          }
        ]
      };
      tasks.set(arn, task);
      tokens.set(input.clientToken!, arn);
      supervisors.set(address, {
        taskId: tag("patchy:execution-task"),
        revision: tag("patchy:deployment-revision"),
        secrets: input
          .overrides!.containerOverrides![0]!.environment!.filter(
            (entry) =>
              entry.name === "EXECUTION_MANAGEMENT_SECRET" ||
              entry.name === "EXECUTION_MANAGEMENT_PREVIOUS_SECRET"
          )
          .map((entry) => entry.value!),
        companyId: null,
        bindingEpoch: 0,
        stopped: false,
        invokes: 0,
        held: new Map(),
        uploads: 0,
        byHash: 0,
        touches: 0
      });
      if (loseRunReply) {
        loseRunReply = false;
        omitted.add(arn);
        return yield* new Ecs.EcsError({
          operation: "runTask",
          cause: new Error("Acknowledgement lost")
        });
      }
      return { $metadata: {}, tasks: [task] };
    }),
    stopTask: Effect.fn("TestEcs.stopTask")(function* (input) {
      const arn = input.task!;
      if (failedStops.has(arn))
        return yield* new Ecs.EcsError({
          operation: "stopTask",
          cause: new Error("ECS unavailable")
        });
      const task = tasks.get(arn)!;
      task.lastStatus = "STOPPED";
      task.stoppedAt = new Date(yield* Clock.currentTimeMillis);
      yield* Queue.offer(stopped, arn);
      return { $metadata: {}, task };
    })
  });
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const url = new URL(request.url);
      const supervisor = supervisors.get(url.hostname);
      const lost = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, description: "Connection lost" })
      });
      if (supervisor === undefined) return yield* lost;
      const refuse = (status: number, code: string) =>
        HttpClientResponse.fromWeb(request, Response.json({ ok: false, code }, { status }));
      if (
        !supervisor.secrets.some((secret) => request.headers.authorization === `Bearer ${secret}`)
      )
        return refuse(401, "unauthorized");
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
              taskId?: string;
              companyId?: string;
              bindingEpoch: number;
              bundle?: GuestProtocol.Bundle;
              binding?: GuestProtocol.BundleBinding;
            })
          : { bindingEpoch: 0 };
      if (url.pathname === "/touch") supervisor.touches++;
      else if (body.binding !== undefined) supervisor.byHash++;
      if (
        (body.taskId !== undefined || body.binding !== undefined) &&
        supervisor.revision === "previous"
      )
        return refuse(400, "invalid_request");
      if (body.taskId !== undefined && body.taskId !== supervisor.taskId)
        return refuse(421, "wrong_task");
      if (url.pathname === "/invoke") supervisor.invokes++;
      if (malformReply) {
        malformReply = false;
        return HttpClientResponse.fromWeb(request, Response.json({}));
      }
      if (url.pathname === "/invoke") {
        if (loseInvokeReply) {
          loseInvokeReply = false;
          return yield* lost;
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ outcome: "guest_failed", guestMs: 0 })
        );
      }
      if (url.pathname === "/bind") {
        const version = body.bundle ?? body.binding;
        const key = `${version?.patchId}/${version?.versionId}`;
        if (body.binding !== undefined && !supervisor.held.has(key))
          return refuse(409, "bundle_required");
        supervisor.companyId = body.companyId!;
        supervisor.bindingEpoch = body.bindingEpoch;
        if (version === undefined)
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ bindingEpoch: body.bindingEpoch })
          );
        if (body.bundle !== undefined) supervisor.uploads++;
        if (!supervisor.held.has(key)) supervisor.held.set(key, ++generations);
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            bindingEpoch: body.bindingEpoch,
            binding: {
              companyId: version.companyId,
              patchId: version.patchId,
              versionId: version.versionId,
              sha256: version.sha256
            },
            processGeneration: supervisor.held.get(key)
          })
        );
      }
      if (url.pathname === "/touch") {
        const key = `${body.binding?.patchId}/${body.binding?.versionId}`;
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            outcome: supervisor.held.has(key) ? "touched" : "absent",
            idleMs: 60_000
          })
        );
      }
      if (url.pathname === "/stop") {
        supervisor.stopped = true;
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          companyId: supervisor.companyId,
          bindingEpoch: supervisor.bindingEpoch,
          stopped: supervisor.stopped,
          aggregateRssBytes: 0,
          processes: [],
          reports: []
        })
      );
    })
  );
  return {
    tasks,
    supervisors,
    omitted,
    missing,
    failedStops,
    stopped,
    definitions,
    describes: () => describes,
    described: () => described,
    launches,
    loseRunReply: () => {
      loseRunReply = true;
    },
    /**
     * The next RunTask creates nothing: ECS answers with `failures`, a 4xx `client` error, or a
     * `server` error the SDK cannot tell from one but by its 500, after the SDK's `attempts`.
     */
    refuseNextRun: (how: "failures" | "client" | "server", attempts = 1) => {
      refusal = { how, attempts };
    },
    /** Fargate runs every later task at its definition's size, whatever the launch asked for. */
    ignoreSizes: () => {
      ignoreSize = true;
    },
    loseInvokeReply: () => {
      loseInvokeReply = true;
    },
    /** The next request is served, then answered 200 with a body no reply schema accepts. */
    malformNextReply: () => {
      malformReply = true;
    },
    /** Stops a task outside any host, as a crash does. Its address stops answering. */
    crash: Effect.fn("TestEcs.crash")(function* (taskId: string) {
      const task = [...tasks.values()].find((entry) =>
        entry.tags!.some((tag) => tag.key === "patchy:execution-task" && tag.value === taskId)
      )!;
      task.lastStatus = "STOPPED";
      task.stoppedAt = new Date(yield* Clock.currentTimeMillis);
      const address = task.attachments![0]!.details![0]!.value!;
      supervisors.delete(address);
      return address;
    }),
    /** The next task ECS starts gets this address. */
    reuse: (address: string) => {
      reusedAddress = address;
    },
    supervisor: (taskId: string) =>
      [...supervisors.values()].find((entry) => entry.taskId === taskId)!,
    layer: Layer.merge(Layer.succeed(Ecs.Ecs, ecs), Layer.succeed(HttpClient.HttpClient, http))
  };
});

type Invalidate = (definition: TaskDefinition) => TaskDefinition;
const invalidDefinitions: ReadonlyArray<[string, Invalidate]> = [
  ["task role", (definition) => ({ ...definition, taskRoleArn: "credentialed-role" })],
  [
    "secret",
    (definition) => ({
      ...definition,
      containerDefinitions: [
        { name: "exec", user: "0", secrets: [{ name: "TOKEN", valueFrom: "secret" }] }
      ]
    })
  ],
  [
    "environment file",
    (definition) => ({
      ...definition,
      containerDefinitions: [
        { name: "exec", user: "0", environmentFiles: [{ type: "s3", value: "object" }] }
      ]
    })
  ],
  [
    "AWS credentials",
    (definition) => ({
      ...definition,
      containerDefinitions: [
        { name: "exec", user: "0", environment: [{ name: "AWS_ACCESS_KEY_ID", value: "unsafe" }] }
      ]
    })
  ],
  [
    "ECS credentials",
    (definition) => ({
      ...definition,
      containerDefinitions: [
        {
          name: "exec",
          user: "0",
          environment: [{ name: "ECS_CONTAINER_CREDENTIALS_RELATIVE_URI", value: "/unsafe" }]
        }
      ]
    })
  ],
  [
    "image default user",
    (definition) => ({ ...definition, containerDefinitions: [{ name: "exec" }] })
  ],
  [
    "nonroot user",
    (definition) => ({ ...definition, containerDefinitions: [{ name: "exec", user: "node" }] })
  ]
];
// make validates every revision in one loop: all cases on the current definition, one on the previous.
const rejectsDefinition = Effect.fnUntraced(function* (
  revision: EcsTaskProvider.Revision,
  invalidate: Invalidate
) {
  const aws = yield* cloud;
  aws.definitions.set(
    revision.taskDefinition,
    invalidate(aws.definitions.get(revision.taskDefinition)!)
  );
  const error = yield* EcsTaskProvider.make(options).pipe(
    Effect.provide([aws.layer, NodeCryptography.layer]),
    Effect.flip
  );
  assert.instanceOf(error, TaskProvider.TaskProviderError);
  assert.include(error, { operation: "start", reason: "provider" });
  assert.strictEqual(aws.tasks.size, 0);
});
for (const [name, invalidate] of invalidDefinitions)
  it.effect(`rejects ${name} in the current definition before launch`, () =>
    rejectsDefinition(options.current, invalidate)
  );
it.effect("rejects a task role in the previous definition before launch", () =>
  rejectsDefinition(options.previous!, invalidDefinitions[0]![1])
);

// The host's environment, as OPERATIONS.md documents it, for the options above.
const environment: Readonly<Record<string, string>> = {
  ECS_REGION: options.region,
  ECS_CLUSTER: options.cluster,
  EXECUTION_FLEET_ID: options.fleetId,
  ECS_EXEC_SUBNET_IDS: JSON.stringify(options.subnetIds),
  ECS_EXEC_BOOTSTRAP_SECURITY_GROUP_ID: options.bootstrapSecurityGroupId,
  EXECUTION_DEPLOYMENT_REVISION: options.current.deploymentRevision,
  ECS_EXEC_TASK_DEFINITION: options.current.taskDefinition,
  EXECUTION_MANAGEMENT_SECRET: Redacted.value(options.current.secret),
  EXECUTION_CALLBACK_URLS: JSON.stringify(options.callbackUrls)
};
const previousEnvironment: Readonly<Record<string, string>> = {
  EXECUTION_PREVIOUS_DEPLOYMENT_REVISION: options.previous!.deploymentRevision,
  ECS_EXEC_PREVIOUS_TASK_DEFINITION: options.previous!.taskDefinition,
  EXECUTION_MANAGEMENT_PREVIOUS_SECRET: Redacted.value(options.previous!.secret)
};
const configured = (values: Readonly<Record<string, string>>) =>
  EcsTaskProvider.config.parse(ConfigProvider.fromUnknown(values));

it.effect("keeps a partial previous revision in the config so make refuses it", () =>
  Effect.gen(function* () {
    const aws = yield* cloud;
    const complete = yield* configured({ ...environment, ...previousEnvironment });
    assert.include(complete.previous, {
      deploymentRevision: options.previous!.deploymentRevision,
      taskDefinition: options.previous!.taskDefinition
    });
    assert.strictEqual(
      Redacted.value(complete.previous!.secret),
      Redacted.value(options.previous!.secret)
    );
    yield* EcsTaskProvider.make(complete).pipe(Effect.provide([aws.layer, NodeCryptography.layer]));
    assert.isUndefined((yield* configured(environment)).previous);
    for (const [name, value] of Object.entries(previousEnvironment)) {
      const partial = yield* configured({ ...environment, [name]: value });
      assert.isDefined(partial.previous, name);
      const error = yield* EcsTaskProvider.make(partial).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer]),
        Effect.flip
      );
      assert.include(error, { operation: "start", reason: "provider" }, name);
    }
    for (const [name, value] of [
      ["EXECUTION_MANAGEMENT_SECRET", ""],
      ["EXECUTION_CALLBACK_URLS", JSON.stringify(["http://8.8.8.8:8787/callback"])]
    ] as const)
      assert.strictEqual(
        (yield* configured({ ...environment, [name]: value }).pipe(Effect.flip))._tag,
        "ConfigError",
        name
      );
    assert.strictEqual(aws.tasks.size, 0);
  })
);

it.effect("refuses unsafe revision, callback and secret options before launching", () =>
  Effect.gen(function* () {
    const otherFamily = `${arnPrefix}:task-definition/other:1`;
    const invalid: ReadonlyArray<readonly [string, EcsTaskProvider.Options]> = [
      [
        "a previous revision named like the current one",
        {
          ...options,
          previous: {
            ...options.previous!,
            deploymentRevision: options.current.deploymentRevision
          }
        }
      ],
      [
        "a previous definition from another family",
        { ...options, previous: { ...options.previous!, taskDefinition: otherFamily } }
      ],
      ["no callback URL", { ...options, callbackUrls: [] }],
      ["a public callback URL", { ...options, callbackUrls: ["http://8.8.8.8:8787/callback"] }],
      [
        "an empty current secret",
        { ...options, current: { ...options.current, secret: Redacted.make("") } }
      ],
      [
        "an empty previous secret",
        { ...options, previous: { ...options.previous!, secret: Redacted.make("") } }
      ]
    ];
    for (const [name, invalidOptions] of invalid) {
      const aws = yield* cloud;
      // A safe definition, so only the option checks can refuse the other family.
      aws.definitions.set(otherFamily, {
        ...aws.definitions.get(options.previous!.taskDefinition)!,
        taskDefinitionArn: otherFamily
      });
      const error = yield* EcsTaskProvider.make(invalidOptions).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer]),
        Effect.flip
      );
      assert.include(error, { operation: "start", reason: "provider" }, name);
      assert.strictEqual(aws.tasks.size, 0, name);
    }
  })
);

it.effect("a replica discovering a task does not rescan retired tasks", () =>
  Effect.gen(function* () {
    const aws = yield* cloud;
    const host = EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    const owner = yield* host;
    const replica = yield* host;
    const launch = (taskId: string) =>
      owner.start({ taskId, deploymentRevision: "current", size: TaskProvider.small });
    const bind = { companyId: "company", bindingEpoch: 1 };
    // This replica never runs housekeeping. ECS eventually forgets each stopped task.
    for (let i = 0; i < 100; i++) {
      const taskId = `task-${i}`;
      yield* launch(taskId);
      yield* replica.bind(taskId, bind);
      aws.reuse(yield* aws.crash(taskId));
      const arn = [...aws.tasks.keys()].at(-1)!;
      aws.omitted.add(arn);
      aws.missing.add(arn);
    }
    yield* launch("new");
    const before = aws.described();
    yield* replica.bind("new", bind);
    assert.strictEqual(aws.described() - before, 1);
    // Launch discovery has the same bound, plus the new task's readiness check.
    yield* replica.start({
      taskId: "spare",
      deploymentRevision: "current",
      size: TaskProvider.small
    });
    assert.strictEqual(aws.described() - before, 3);
    const listed = aws.described();
    yield* replica.list;
    // With room for one full box, even a new lease holder has at most two small boxes to remember.
    assert.strictEqual(aws.described() - listed, 2);
  }).pipe(Effect.provide(budget(1)))
);

it.effect("reports the readiness time even if discovery evicts the ARN during the probe", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000);
    const aws = yield* cloud;
    const layers = Layer.merge(aws.layer, NodeCryptography.layer);
    const owner = yield* EcsTaskProvider.make(options).pipe(Effect.provide(layers));
    const input = (taskId: string) => ({
      taskId,
      deploymentRevision: "current",
      size: TaskProvider.small
    });
    for (const id of ["old-a", "old-b"]) {
      yield* owner.start(input(id));
      yield* aws.crash(id);
    }
    const replica = yield* EcsTaskProvider.make(options).pipe(
      Effect.updateService(HttpClient.HttpClient, (client) =>
        HttpClient.transformResponse(client, (reply) => Effect.delay(reply, 500))
      ),
      Effect.provide(layers)
    );
    const starting = yield* replica.start(input("new")).pipe(Effect.forkChild);
    yield* TestClock.adjust(1);
    // Omit the new task while two stopped lookups fill the one-vCPU host's two hints.
    aws.omitted.add([...aws.tasks.keys()].at(-1)!);
    for (const id of ["old-a", "old-b"])
      assert.include(yield* replica.stats(id, { bindingEpoch: 1 }).pipe(Effect.flip), {
        reason: "stopped"
      });
    yield* TestClock.adjust(499);
    const started = yield* Fiber.join(starting);
    assert.strictEqual(started.readyAt, 1_000_500);
    assert.deepEqual(
      (yield* replica.list).find((task) => task.taskId === "new"),
      started
    );
  }).pipe(Effect.provide(budget(1)))
);

it.effect("a stopped task discovered at start survives an omitted listing on retry or stop", () =>
  Effect.gen(function* () {
    const aws = yield* cloud;
    const host = EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    const input = { taskId: "retired", deploymentRevision: "current", size: TaskProvider.small };
    const owner = yield* host;
    yield* owner.start(input);
    yield* aws.crash(input.taskId);
    const retrying = yield* host;
    const draining = yield* host;
    for (const replica of [retrying, draining])
      assert.include(yield* replica.start(input).pipe(Effect.flip), { reason: "stopped" });
    aws.omitted.add([...aws.tasks.keys()][0]!);
    assert.include(yield* retrying.start(input).pipe(Effect.flip), { reason: "stopped" });
    assert.strictEqual(aws.launches.length, 1);
    assert.include(yield* draining.stop(input.taskId), { taskId: input.taskId, state: "stopped" });
    // A brand new host only learns the ARN from the idempotent RunTask reply.
    const fresh = yield* host;
    assert.include(yield* fresh.start(input).pipe(Effect.flip), { reason: "stopped" });
    assert.strictEqual(aws.launches.length, 2);
  })
);

it.effect("retains known ARNs through omitted listings and treats MISSING as uncertainty", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000);
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    const task = yield* provider.start({
      taskId: "known",
      deploymentRevision: "current",
      size: TaskProvider.full
    });
    const arn = [...aws.tasks.keys()][0]!;
    aws.omitted.add(arn);
    assert.deepEqual(yield* provider.list, [task]);
    assert.deepEqual(
      yield* provider.start({
        taskId: task.taskId,
        deploymentRevision: "current",
        size: TaskProvider.full
      }),
      task
    );
    assert.strictEqual(aws.launches.length, 1);
    aws.missing.add(arn);
    assert.deepEqual(yield* provider.list, []);
    assert.include(yield* provider.stop(task.taskId).pipe(Effect.flip), { reason: "transport" });
    assert.strictEqual(aws.tasks.get(arn)!.lastStatus, "RUNNING");
    aws.missing.clear();
    assert.deepEqual(yield* provider.list, [task]);
  })
);

it.effect(
  "retries ambiguous starts idempotently across host replacement and refuses foreign tasks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const aws = yield* cloud;
      const firstHost = yield* EcsTaskProvider.make(options).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      aws.loseRunReply();
      assert.include(
        yield* firstHost
          .start({ taskId: "ambiguous", deploymentRevision: "current", size: TaskProvider.full })
          .pipe(Effect.flip),
        { reason: "provider" }
      );
      const secondHost = yield* EcsTaskProvider.make(options).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      const started = yield* secondHost.start({
        taskId: "ambiguous",
        deploymentRevision: "current",
        size: TaskProvider.full
      });
      assert.include(started, { taskId: "ambiguous", state: "running" });
      assert.strictEqual(aws.tasks.size, 1);
      const owned = [...aws.tasks.values()][0]!;
      const foreign: ReadonlyArray<Partial<Task>> = [
        { tags: owned.tags!.filter((tag) => tag.key !== "patchy:execution-fleet") },
        { startedBy: "another-host" },
        { group: "another-fleet" },
        { taskDefinitionArn: `${arnPrefix}:task-definition/other:1` }
      ];
      foreign.forEach((changes, index) => {
        const taskArn = `${arnPrefix}:task/test-cluster/foreign-${index}`;
        aws.tasks.set(taskArn, { ...owned, ...changes, taskArn });
      });
      assert.deepEqual(yield* secondHost.list, [started]);
      assert.include(
        yield* secondHost
          .start({ taskId: "ambiguous", deploymentRevision: "previous", size: TaskProvider.full })
          .pipe(Effect.flip),
        { reason: "binding_conflict" }
      );
      assert.strictEqual(
        [...aws.tasks.values()].filter((task) => task.lastStatus === "RUNNING").length,
        5
      );
    })
);

it.effect(
  "authenticates each managed revision and lets retained hosts reach the promoted supervisor",
  () =>
    Effect.gen(function* () {
      const aws = yield* cloud;
      const provider = yield* EcsTaskProvider.make(options).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      for (const revision of revisions) {
        const taskId = revision.deploymentRevision;
        yield* provider.start({ taskId, deploymentRevision: taskId, size: TaskProvider.full });
        yield* provider.bind(taskId, { companyId: `company-${taskId}`, bindingEpoch: 1 });
        assert.include(yield* provider.stats(taskId, { bindingEpoch: 1 }), {
          companyId: `company-${taskId}`,
          bindingEpoch: 1
        });
      }
      const { previous, ...withoutPrevious } = options;
      const oldHost = yield* EcsTaskProvider.make({ ...withoutPrevious, current: previous! }).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      assert.include(yield* oldHost.stats("current", { bindingEpoch: 1 }), {
        companyId: "company-current"
      });
    })
);

// Only its deadline reaches the provider; the fake supervisor answers without running it.
const invocation = (companyId: string, deadline: number): Management.InvokeRequest => ({
  bindingEpoch: 1,
  request: {
    wire: 1,
    binding: { companyId, patchId: "pat_test", versionId: "ver_test", sha256: "0".repeat(64) },
    processGeneration: 0,
    invocationId: "inv_test",
    attemptId: "attempt_test",
    deadline,
    handler: "demo.read",
    args: {},
    viewer: {
      user: { id: "usr_test", name: "Reader", email: "reader@example.test" },
      company: { id: companyId, name: "Example", handle: "example" },
      admin: false
    },
    callback: { url: options.callbackUrls[0]!, capability: "invocation-capability" }
  }
});

it.effect("reuses a task's address across calls until its lifetime ends", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000);
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    yield* provider.start({
      taskId: "cached",
      deploymentRevision: "current",
      size: TaskProvider.full
    });
    const before = aws.describes();
    yield* provider.bind("cached", { companyId: "company-cached", bindingEpoch: 1 });
    for (let call = 0; call < 3; call++) {
      yield* provider.bind("cached", { companyId: "company-cached", bindingEpoch: 1 });
      yield* provider.invoke("cached", invocation("company-cached", 1_010_000));
    }
    // Seven management requests, one lookup.
    assert.strictEqual(aws.describes() - before, 1);
    yield* TestClock.adjust(registry["execution.endpoint.lifetime"].default);
    yield* provider.stats("cached", { bindingEpoch: 1 });
    assert.strictEqual(aws.describes() - before, 2);
  })
);

// A version bind as Runtime sends it, bundle bytes included.
const versionBind = (companyId: string): Management.BindRequest => ({
  companyId,
  bindingEpoch: 1,
  bundle: {
    companyId,
    patchId: "pat_test",
    versionId: "ver_test",
    sha256: "0".repeat(64),
    bundle: "export default {};"
  }
});

it.effect("binds a held version by hash and sends its bundle only when the supervisor asks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000);
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    yield* provider.start({
      taskId: "hashed",
      deploymentRevision: "current",
      size: TaskProvider.full
    });
    yield* provider.bind("hashed", { companyId: "company-hashed", bindingEpoch: 1 });
    const supervisor = aws.supervisor("hashed");
    const before = aws.describes();
    const bind = provider.bind("hashed", versionBind("company-hashed"));
    const loaded = yield* bind;
    for (let call = 0; call < 3; call++) assert.deepStrictEqual(yield* bind, loaded);
    assert.include(supervisor, { uploads: 1, byHash: 4 });
    // The supervisor reaped the version, so the next bind loads a new process.
    supervisor.held.clear();
    assert.notStrictEqual((yield* bind).processGeneration, loaded.processGeneration);
    assert.strictEqual(supervisor.uploads, 2);
    // Each `bundle_required` came from the cached task, which stayed cached.
    assert.strictEqual(aws.describes(), before);
  })
);

it.effect(
  "asks ECS on every call to a supervisor of another release, sending only full binds",
  () =>
    Effect.gen(function* () {
      const aws = yield* cloud;
      const provider = yield* EcsTaskProvider.make(options).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      yield* provider.start({
        taskId: "older",
        deploymentRevision: "previous",
        size: TaskProvider.full
      });
      const before = aws.describes();
      // The older supervisor refuses `taskId` and `binding`; neither is ever sent to it.
      for (let call = 0; call < 3; call++)
        yield* provider.bind("older", versionBind("company-older"));
      assert.strictEqual(aws.describes() - before, 3);
      assert.include(aws.supervisor("older"), { uploads: 3, byHash: 0 });
    })
);

it.effect("touches only its own release's supervisors and asks ECS once about another's", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000);
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    const { companyId, patchId, versionId, sha256 } = versionBind("company-touched").bundle!;
    const held = { companyId, patchId, versionId, sha256 };
    yield* provider.start({
      taskId: "touched",
      deploymentRevision: "current",
      size: TaskProvider.full
    });
    yield* provider.bind("touched", versionBind("company-touched"));
    const before = aws.describes();
    assert.deepStrictEqual(yield* provider.touch("touched", { bindingEpoch: 1, binding: held }), {
      outcome: "touched",
      idleMs: 60_000
    });
    assert.deepStrictEqual(
      yield* provider.touch("touched", {
        bindingEpoch: 1,
        binding: { ...held, versionId: "ver_evicted" }
      }),
      { outcome: "absent", idleMs: 60_000 }
    );
    // Its address was resolved by the bind, so neither touch asked ECS.
    assert.strictEqual(aws.describes(), before);
    assert.strictEqual(aws.supervisor("touched").touches, 2);

    yield* provider.start({
      taskId: "older",
      deploymentRevision: "previous",
      size: TaskProvider.full
    });
    yield* provider.bind("older", versionBind("company-older"));
    const older = aws.describes();
    for (let touch = 0; touch < 3; touch++)
      assert.deepStrictEqual(
        yield* provider.touch("older", {
          bindingEpoch: 1,
          binding: { ...held, companyId: "company-older" }
        }),
        { outcome: "unsupported" }
      );
    // The older supervisor would refuse a touch; it is never sent one, and its release is known
    // after the first lookup.
    assert.strictEqual(aws.supervisor("older").touches, 0);
    assert.strictEqual(aws.describes() - older, 1);
  })
);

it.effect("refuses a stopped task's reused address before any effect and re-resolves", () =>
  Effect.gen(function* () {
    // Releases share the fleet secret, so only the named task stops either release's spare.
    const shared = {
      ...options,
      previous: { ...options.previous!, secret: options.current.secret }
    };
    for (const revision of ["current", "previous"]) {
      const aws = yield* cloud;
      const provider = yield* EcsTaskProvider.make(shared).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      // Another host starts the spare, so this host has seen no stop.
      const otherHost = yield* EcsTaskProvider.make(shared).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      yield* provider.start({
        taskId: "lost",
        deploymentRevision: "current",
        size: TaskProvider.full
      });
      yield* provider.bind("lost", { companyId: "company-lost", bindingEpoch: 1 });
      const address = yield* aws.crash("lost");
      aws.reuse(address);
      yield* otherHost.start({
        taskId: "spare",
        deploymentRevision: revision,
        size: TaskProvider.full
      });
      const before = aws.describes();
      assert.include(
        yield* provider
          .bind("lost", { companyId: "company-lost", bindingEpoch: 1 })
          .pipe(Effect.flip),
        { reason: "stopped" },
        revision
      );
      assert.strictEqual(aws.describes() - before, 1, revision);
      assert.include(
        aws.supervisors.get(address),
        { taskId: "spare", companyId: null, bindingEpoch: 0 },
        revision
      );
    }
  })
);

it.effect("forgets a task's address once ECS reports it stopped", () =>
  Effect.gen(function* () {
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    yield* provider.start({
      taskId: "listed",
      deploymentRevision: "current",
      size: TaskProvider.full
    });
    yield* provider.bind("listed", { companyId: "company-listed", bindingEpoch: 1 });
    yield* aws.crash("listed");
    assert.include((yield* provider.list)[0], { taskId: "listed", state: "stopped" });
    // Housekeeping reads stats right after listing a stop and accepts only this refusal.
    assert.include(yield* provider.stats("listed", { bindingEpoch: 1 }).pipe(Effect.flip), {
      reason: "stopped"
    });
    // Keep the requested task's ARN, never its endpoint, through another omitted listing.
    aws.omitted.add([...aws.tasks.keys()][0]!);
    assert.include(yield* provider.stop("listed"), { taskId: "listed", state: "stopped" });
  })
);

it.effect("never keeps or re-sends a request whose reply was lost or malformed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000);
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    const bind = provider.bind("uncertain", { companyId: "company-uncertain", bindingEpoch: 1 });
    yield* provider.start({
      taskId: "uncertain",
      deploymentRevision: "current",
      size: TaskProvider.full
    });
    const supervisor = [...aws.supervisors.values()].find((entry) => entry.taskId === "uncertain")!;
    // A malformed reply after a fresh lookup keeps no address.
    const first = aws.describes();
    aws.malformNextReply();
    assert.include(yield* bind.pipe(Effect.flip), { reason: "protocol" });
    yield* bind;
    assert.strictEqual(aws.describes() - first, 2);
    for (const [reason, garble] of [
      ["transport", aws.loseInvokeReply],
      ["protocol", aws.malformNextReply]
    ] as const) {
      const sent = supervisor.invokes;
      const before = aws.describes();
      garble();
      assert.include(
        yield* provider
          .invoke("uncertain", invocation("company-uncertain", 1_010_000))
          .pipe(Effect.flip),
        { reason },
        reason
      );
      assert.strictEqual(supervisor.invokes - sent, 1, reason);
      assert.strictEqual(aws.describes(), before, reason);
      // The failure forgot the address, so the next call asks ECS again.
      yield* provider.stats("uncertain", { bindingEpoch: 1 });
      assert.strictEqual(aws.describes() - before, 1, reason);
    }
  })
);

it.effect("launches each box at the size it was asked for, and retries at the same one", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000);
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    const full = yield* provider.start({
      taskId: "full-box",
      deploymentRevision: "current",
      size: TaskProvider.full
    });
    assert.deepStrictEqual(full.size, TaskProvider.full);
    // The whole request: the size and, since the definition has more, the memory to stay within.
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
    const startedBy = sha256("test-fleet").slice(0, 36);
    assert.deepStrictEqual(aws.launches[0], {
      cluster: "test-cluster",
      taskDefinition: options.current.taskDefinition,
      launchType: "FARGATE",
      platformVersion: "1.4.0",
      propagateTags: "TASK_DEFINITION",
      count: 1,
      clientToken: sha256("test-fleet\0full-box"),
      startedBy,
      group: `patchy-exec:${startedBy}`,
      enableExecuteCommand: false,
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: ["subnet-private"],
          securityGroups: ["sg-private"],
          assignPublicIp: "DISABLED"
        }
      },
      tags: [
        { key: "patchy:execution-fleet", value: "test-fleet" },
        { key: "patchy:role", value: "exec" },
        { key: "patchy:execution-task", value: "full-box" },
        { key: "patchy:deployment-revision", value: "current" }
      ],
      overrides: {
        cpu: "512",
        memory: "1024",
        containerOverrides: [
          {
            name: "exec",
            environment: [
              { name: "EXECUTION_TASK_ID", value: "full-box" },
              { name: "EXECUTION_TASK_MEMORY", value: "1024" },
              { name: "EXECUTION_DEPLOYMENT_REVISION", value: "current" },
              { name: "EXECUTION_MANAGEMENT_SECRET", value: "current-test-secret" },
              { name: "EXECUTION_MANAGEMENT_PREVIOUS_SECRET", value: "previous-test-secret" },
              { name: "EXECUTION_MANAGEMENT_HOST", value: "auto" },
              { name: "EXECUTION_MANAGEMENT_PORT", value: "8788" },
              { name: "EXECUTION_MANAGEMENT_PRIVATE_INTERFACE", value: "true" },
              { name: "EXECUTION_CALLBACK_URLS", value: "[]" }
            ]
          }
        ]
      }
    });
    aws.loseRunReply();
    const lost = yield* provider
      .start({ taskId: "small-box", deploymentRevision: "current", size: TaskProvider.small })
      .pipe(Effect.flip);
    assert.include(lost, { reason: "provider" });
    const small = yield* provider.start({
      taskId: "small-box",
      deploymentRevision: "current",
      size: TaskProvider.small
    });
    assert.deepStrictEqual(small.size, TaskProvider.small);
    // The retry carries the same token and the same size, so ECS answers with the one task.
    assert.strictEqual(aws.launches.length, 3);
    for (const launch of aws.launches.slice(1))
      assert.include(launch.overrides, { cpu: "256", memory: "1024" });
    assert.strictEqual(aws.launches[1]!.clientToken, aws.launches[2]!.clientToken);
    assert.strictEqual(aws.tasks.size, 2);
    assert.deepStrictEqual(
      (yield* provider.list).map((task) => [task.taskId, task.size?.cpu]),
      [
        ["full-box", TaskProvider.full.cpu],
        ["small-box", TaskProvider.small.cpu]
      ]
    );
    // A task Fargate ran at its definition's size, whatever the launch asked, says so.
    aws.ignoreSizes();
    const ignored = yield* provider.start({
      taskId: "ignored-size",
      deploymentRevision: "current",
      size: TaskProvider.small
    });
    assert.deepStrictEqual(ignored.size, TaskProvider.definition);
  })
);

it.effect("retries a launch from before half-size boxes at the size its host asked for", () =>
  Effect.gen(function* () {
    const aws = yield* cloud;
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    // Its hosts sent its full box no size, its small one half the CPU, and neither its memory:
    // ECS refuses a retry's token when anything in the request changed.
    for (const [taskId, size, sent] of [
      ["full-before", { cpu: 1024, memory: 2048 }, {}],
      ["small-before", { cpu: 512, memory: 2048 }, { cpu: "512", memory: "2048" }]
    ] as const) {
      const started = yield* provider.start({ taskId, deploymentRevision: "previous", size });
      assert.deepStrictEqual(started.size, size);
      const { containerOverrides, ...named } = aws.launches.at(-1)!.overrides!;
      assert.deepStrictEqual(named, sent);
      assert.notInclude(
        containerOverrides![0]!.environment!.map((entry) => entry.name),
        "EXECUTION_TASK_MEMORY"
      );
    }
  })
);

it.effect(
  "refuses a launch outright only when ECS answered on the SDK's only attempt and started nothing",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const aws = yield* cloud;
      const provider = yield* EcsTaskProvider.make(options).pipe(
        Effect.provide([aws.layer, NodeCryptography.layer])
      );
      const start = (taskId: string) =>
        provider
          .start({ taskId, deploymentRevision: "current", size: TaskProvider.small })
          .pipe(Effect.flip);
      // A retried call's earlier attempt may have created the task its last answer refuses.
      for (const [how, attempts, outcome] of [
        ["failures", 1, "refused"],
        ["client", 1, "refused"],
        ["server", 1, "provider"],
        ["failures", 2, "provider"],
        ["client", 3, "provider"]
      ] as const) {
        const taskId = `refused-${how}-${attempts}`;
        aws.refuseNextRun(how, attempts);
        const failure = yield* start(taskId);
        if (outcome === "refused") {
          assert.instanceOf(failure, TaskProvider.LaunchRefused, taskId);
          assert.strictEqual(failure.taskId, taskId);
          // ECS's error is kept as the cause; failures in an answer have none.
          assert.strictEqual(failure.cause === undefined, how === "failures", taskId);
        } else assert.include(failure, { _tag: "TaskProviderError", reason: "provider" }, taskId);
      }
      assert.strictEqual(aws.tasks.size, 0);
    })
);

const services = Layer.merge(OperatingLimits.layer, ActiveMembersTest.layer)
  .pipe(Layer.provideMerge(Testing.layer()), Layer.merge(WideEvents.layerNoop))
  .pipe(Layer.provideMerge(NodeCrypto.layer));
const setupFleet = Effect.fn("EcsFleetTest.setup")(function* () {
  yield* TestClock.setTime(1_000_000);
  const sql = yield* SqlClient.SqlClient;
  yield* sql`TRUNCATE execution_deployments, execution_housekeeping, execution_breakers, execution_pool_waits CASCADE`;
  yield* sql`INSERT INTO execution_rollout(singleton) VALUES (true)`;
  const aws = yield* cloud;
  const host = Effect.fn("EcsFleetTest.host")(function* (replicaId: string) {
    const provider = yield* EcsTaskProvider.make(options).pipe(
      Effect.provide([aws.layer, NodeCryptography.layer])
    );
    const controller = yield* Fleet.make({
      replicaId,
      deploymentRevision: "current",
      automaticHousekeeping: false
    }).pipe(Effect.provideService(TaskProvider.TaskProvider, provider));
    return { provider, controller };
  });
  const first = yield* host("first");
  yield* first.controller.housekeeping();
  return { aws, sql, host, ...first };
});
/** A fleet budget that holds `boxes` full boxes. */
const budget = (boxes: number, spares = 2) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      PATCHY_LIMITS_JSON: JSON.stringify({
        "execution.fleet.budget": (boxes * TaskProvider.full.cpu) / TaskProvider.vcpu,
        "execution.pool.spares": spares,
        "execution.pool.wakeWindow": 100_000
      })
    })
  );

it.layer(services)("ECS fleet reconciliation", (it) => {
  it.effect(
    "keeps durable live tasks and their budget through omissions, MISSING and host replacement",
    () =>
      Effect.gen(function* () {
        const { aws, sql, host, controller } = yield* setupFleet();
        const arn = [...aws.tasks.keys()][0]!;
        aws.omitted.add(arn);
        yield* controller.housekeeping();
        aws.missing.add(arn);
        yield* controller.housekeeping();
        yield* sql`DELETE FROM execution_housekeeping`;
        const replacement = yield* host("replacement");
        yield* replacement.controller.housekeeping();
        assert.strictEqual(
          (yield* sql`SELECT task_id FROM execution_tasks WHERE state <> 'stopped'`).length,
          2
        );
        assert.strictEqual(
          [...aws.tasks.values()].filter((task) => task.lastStatus === "RUNNING").length,
          2
        );
        aws.omitted.clear();
        aws.missing.clear();
        yield* replacement.controller.housekeeping();
        assert.strictEqual(
          (yield* replacement.provider.list).filter((task) => task.state === "running").length,
          2
        );
        assert.strictEqual(aws.tasks.size, 2);
        assert.deepEqual(yield* Queue.takeBetween(aws.stopped, 0, Number.POSITIVE_INFINITY), []);
        // An explicit drain also needs positive exit evidence, not an absent list entry.
        const taskId = aws.tasks
          .get(arn)!
          .tags!.find((tag) => tag.key === "patchy:execution-task")!.value!;
        aws.omitted.add(arn);
        aws.missing.add(arn);
        yield* replacement.controller.drainTask(taskId).pipe(Effect.flip);
        assert.deepEqual(yield* sql`SELECT state FROM execution_tasks WHERE task_id = ${taskId}`, [
          { state: "stopping" }
        ]);
      }).pipe(Effect.scoped, Effect.provide(budget(2)))
  );

  it.effect(
    "fences a reappearing stopped row before replenishment and retries its stop after replacement",
    () =>
      Effect.gen(function* () {
        const { aws, sql, host, controller } = yield* setupFleet();
        const arn = [...aws.tasks.keys()][0]!;
        const taskId = aws.tasks
          .get(arn)!
          .tags!.find((tag) => tag.key === "patchy:execution-task")!.value!;
        yield* sql`UPDATE execution_tasks SET state = 'stopped', stopped_at = 999999 WHERE task_id = ${taskId}`;
        aws.failedStops.add(arn);
        yield* controller.housekeeping();
        assert.deepEqual(
          yield* sql`SELECT state, stopped_at FROM execution_tasks WHERE task_id = ${taskId}`,
          [{ state: "stopping", stopped_at: null }]
        );
        assert.strictEqual(aws.tasks.size, 2);
        yield* sql`DELETE FROM execution_housekeeping`;
        const replacement = yield* host("replacement");
        aws.omitted.add(arn);
        aws.missing.add(arn);
        yield* replacement.controller.housekeeping();
        assert.strictEqual(
          (yield* sql`SELECT task_id FROM execution_tasks WHERE state <> 'stopped'`).length,
          2
        );
        assert.strictEqual(aws.tasks.size, 2);
        aws.failedStops.clear();
        aws.omitted.clear();
        aws.missing.clear();
        const recovering = yield* replacement.controller.housekeeping().pipe(Effect.forkChild);
        assert.strictEqual(yield* Queue.take(aws.stopped), arn);
        yield* TestClock.adjust(500);
        yield* Fiber.join(recovering);
        assert.deepEqual(yield* sql`SELECT state FROM execution_tasks WHERE task_id = ${taskId}`, [
          { state: "stopped" }
        ]);
        yield* replacement.controller.housekeeping();
        assert.strictEqual(
          [...aws.tasks.values()].filter((task) => task.lastStatus === "RUNNING").length,
          2
        );
        assert.strictEqual(aws.tasks.size, 3);
      }).pipe(Effect.scoped, Effect.provide(budget(2)))
  );

  it.effect(
    "sizes spares from durable request-to-ready latency without changing ECS usage timestamps",
    () =>
      Effect.gen(function* () {
        const { sql, controller } = yield* setupFleet();
        for (let index = 0; index < 3; index++) {
          const companyId = `ecs-cold-${index}`;
          yield* sql`INSERT INTO companies(id, handle, name) VALUES (${companyId}, ${companyId}, 'Cold start test')`;
          yield* controller.ensureBinding(companyId);
          yield* controller.housekeeping();
        }
        yield* sql`UPDATE execution_tasks SET requested_at = 920000, started_at = 999000, ready_at = 1000000`;
        yield* controller.housekeeping();
        // Three wakes / 100 seconds * 80 seconds request-to-ready requires three spares.
        // Measuring only the one second RUNNING-to-ready interval would leave one.
        assert.strictEqual(
          (yield* sql`SELECT task_id FROM execution_tasks WHERE state = 'spare'`).length,
          3
        );
        assert.strictEqual(
          (yield* sql`SELECT task_id FROM execution_tasks WHERE state = 'bound' AND started_at = 999000`)
            .length,
          3
        );
      }).pipe(Effect.scoped, Effect.provide(budget(8, 1)))
  );
});
