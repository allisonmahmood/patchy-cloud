import type { Task } from "@aws-sdk/client-ecs";
import * as GuestProtocol from "@patchy/api/guest";
import * as Management from "@patchy/api/management";
import * as DeploymentConfig from "@patchy/limits/deployment-config";
import { registry } from "@patchy/limits/registry";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Ecs from "./ecs.js";
import * as TaskProvider from "./TaskProvider.js";
import { Cryptography } from "@patchy/core";

const decodeBind = Schema.decodeUnknownEffect(Management.BindReply);
const decodeInvoke = Schema.decodeUnknownEffect(GuestProtocol.InvokeReply);
const decodeStats = Schema.decodeUnknownEffect(Management.StatsReply);
const decodeTouch = Schema.decodeUnknownEffect(Management.TouchReply);
const decodeRefusal = Schema.decodeUnknownEffect(Management.Refusal);
const isProviderError = Schema.is(TaskProvider.TaskProviderError);
const taskDefinition = Schema.NonEmptyString.check(
  Schema.isPattern(/^arn:[^:]+:ecs:[^:]+:\d+:task-definition\/[\w-]+:[1-9]\d*$/)
);
const validDefinition = Schema.is(taskDefinition);
const validIdentity = Schema.is(Schema.NonEmptyString.check(Schema.isMaxLength(256)));
const validPort = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })));
const validCallbackUrls = Schema.is(Management.CallbackUrls);
const validUnits = Schema.is(Schema.Int.check(Schema.isGreaterThan(0)));
// The SDK's retry middleware records how many attempts a call took; an earlier attempt that
// failed ambiguously, such as a lost reply, may have created the task a later refusal hides.
const OneAttempt = Schema.Struct({ attempts: Schema.Literal(1) });
const isOneAttempt = Schema.is(OneAttempt);
const ErrorAnswer = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  $fault: Schema.Literal("client"),
  $metadata: Schema.Struct({
    ...OneAttempt.fields,
    httpStatusCode: Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 499 }))
  })
});
const isErrorAnswer = Schema.is(ErrorAnswer);
/**
 * Whether a failed RunTask is ECS answering that it started nothing: a client error it sent with
 * a 4xx status on the SDK's only attempt. The SDK also marks an unmodeled 5xx as a client fault,
 * and a network failure or an abort carries no status, so neither counts. A conflict may answer
 * a token whose task exists.
 */
const refusedOutright = (cause: unknown) =>
  isErrorAnswer(cause) && cause.name !== "ConflictException";
const familyOf = (definition: string) =>
  definition.slice(definition.indexOf("/") + 1, definition.lastIndexOf(":"));
const ownerTag = "patchy:execution-fleet";
const taskTag = "patchy:execution-task";
const revisionTag = "patchy:deployment-revision";
const roleTag = "patchy:role";
type Operation = TaskProvider.TaskProviderError["operation"];
type ManagedTask = {
  readonly value: Task;
  readonly taskId: string;
  readonly arn: string;
  readonly deploymentRevision: string;
};
type TaskHint = { readonly arn: string; readyAt?: number };
type Endpoint = { readonly task: ManagedTask; readonly expiresAt: number };
// Refused before the receiver acts: authentication, decoding (an older supervisor refuses `taskId`
// as an unknown key) and the identity check. Only these prove any request had no effect. A bind by
// hash refused `bundle_required` or `invalid_request` is recovered by `bindByHash` where it is sent.
const unaffected: ReadonlySet<TaskProvider.TaskProviderError["reason"]> = new Set([
  "unauthorized",
  "invalid_request",
  "wrong_task"
]);

export interface Revision {
  readonly deploymentRevision: string;
  /** Exact task-definition ARN, including its numeric revision. Never a mutable family name. */
  readonly taskDefinition: string;
  readonly secret: Redacted.Redacted<string>;
}

export interface Options {
  readonly region: string;
  readonly cluster: string;
  /** Stable across host replacements and deployment revisions; unique within the cluster. */
  readonly fleetId: string;
  /** Private subnets with endpoint routes only, never a default internet/NAT route. */
  readonly subnetIds: readonly string[];
  /** Retained for the task lifetime: endpoints plus the hosts' private callback port only. */
  readonly bootstrapSecurityGroupId: string;
  readonly current: Revision;
  readonly previous?: Revision;
  /** Trusted private listeners, including this replica and retained rollout hosts. */
  readonly callbackUrls: readonly string[];
  readonly managementPort?: number;
  readonly containerName?: string;
}

/** Host-only configuration. SDK credentials come from the host task role, never from this config. */
export const config = Config.all({
  region: Config.NonEmptyString("ECS_REGION").pipe(
    Config.orElse(() => Config.NonEmptyString("AWS_REGION")),
    Config.withDefault("us-east-1")
  ),
  cluster: Config.NonEmptyString("ECS_CLUSTER"),
  fleetId: Config.NonEmptyString("EXECUTION_FLEET_ID"),
  subnetIds: Config.schema(
    Schema.fromJsonString(Schema.Array(Schema.NonEmptyString)),
    "ECS_EXEC_SUBNET_IDS"
  ),
  bootstrapSecurityGroupId: Config.NonEmptyString("ECS_EXEC_BOOTSTRAP_SECURITY_GROUP_ID"),
  current: Config.all({
    deploymentRevision: Config.NonEmptyString("EXECUTION_DEPLOYMENT_REVISION"),
    taskDefinition: Config.schema(taskDefinition, "ECS_EXEC_TASK_DEFINITION"),
    secret: Config.schema(Schema.Redacted(Schema.NonEmptyString), "EXECUTION_MANAGEMENT_SECRET")
  }),
  previousRevision: Config.option(Config.NonEmptyString("EXECUTION_PREVIOUS_DEPLOYMENT_REVISION")),
  previousDefinition: Config.option(
    Config.schema(taskDefinition, "ECS_EXEC_PREVIOUS_TASK_DEFINITION")
  ),
  previousSecret: Config.option(
    Config.schema(Schema.Redacted(Schema.NonEmptyString), "EXECUTION_MANAGEMENT_PREVIOUS_SECRET")
  ),
  callbackUrls: Config.schema(
    Schema.fromJsonString(Management.CallbackUrls),
    "EXECUTION_CALLBACK_URLS"
  ),
  managementPort: Config.Int("EXECUTION_MANAGEMENT_PORT").pipe(Config.withDefault(8788)),
  containerName: Config.NonEmptyString("ECS_EXEC_CONTAINER_NAME").pipe(Config.withDefault("exec"))
}).pipe(
  Config.map(({ previousRevision, previousDefinition, previousSecret, ...options }): Options => ({
    ...options,
    // A partial previous revision fails make's validation instead of silently losing rollout auth.
    ...(Option.isSome(previousRevision) ||
    Option.isSome(previousDefinition) ||
    Option.isSome(previousSecret)
      ? {
          previous: {
            deploymentRevision: Option.getOrElse(previousRevision, () => ""),
            taskDefinition: Option.getOrElse(previousDefinition, () => ""),
            secret: Option.getOrElse(previousSecret, () => Redacted.make(""))
          }
        }
      : {})
  }))
);

/** Closing a host destroys its SDK client, not its tasks. ECS remains the shared inventory. */
export const make = Effect.fn("EcsTaskProvider.make")(function* (options: Options) {
  const http = yield* HttpClient.HttpClient;
  const client = yield* Ecs.Ecs;
  const limits = yield* DeploymentConfig.load;
  const startupTimeout = limits.get("execution.pool.wait");
  const endpointLifetime = limits.get("execution.endpoint.lifetime");
  // The most live tasks the fleet's vCPU budget allows, were every one a small box.
  const taskCapacity = Math.ceil(
    (limits.get("execution.fleet.budget") * TaskProvider.vcpu) / TaskProvider.small.cpu
  );
  const managementTimeout = registry["tier2.settlement.cleanup"].default + 5_000;
  const managementPort = options.managementPort ?? 8788;
  const containerName = options.containerName ?? "exec";
  const revisions = [
    options.current,
    ...(options.previous === undefined ? [] : [options.previous])
  ];
  if (
    !validIdentity(options.fleetId) ||
    !validPort(managementPort) ||
    options.subnetIds.length === 0 ||
    options.callbackUrls.length === 0 ||
    !validCallbackUrls(options.callbackUrls) ||
    !options.bootstrapSecurityGroupId ||
    revisions.some(
      (revision) =>
        !validIdentity(revision.deploymentRevision) ||
        !validDefinition(revision.taskDefinition) ||
        Redacted.value(revision.secret).length === 0
    ) ||
    (options.previous !== undefined &&
      options.previous.deploymentRevision === options.current.deploymentRevision) ||
    revisions.some(
      (revision) => familyOf(revision.taskDefinition) !== familyOf(options.current.taskDefinition)
    )
  )
    return yield* new TaskProvider.TaskProviderError({ operation: "start", reason: "provider" });

  const cryptography = yield* Cryptography.Cryptography;
  const startedBy = (yield* cryptography.sha256(options.fleetId)).slice(0, 36);
  const group = `patchy-exec:${startedBy}`;
  const family = familyOf(options.current.taskDefinition);
  // Discovery hints, never evidence of exit. A host without the housekeeping lease may never
  // observe a task's stop. Bound even the ARNs ECS now reports MISSING, along with readiness.
  const known = new Map<string, TaskHint>();
  const rememberArn = ({ taskId, arn }: ManagedTask) => {
    const prior = known.get(taskId);
    const hint: TaskHint = prior?.arn === arn ? prior : { arn };
    known.delete(taskId);
    if (known.size >= taskCapacity) known.delete(known.keys().next().value!);
    known.set(taskId, hint);
    return hint;
  };
  // Resolved tasks reused by calls, so a call need not ask ECS where its task is. A running task
  // keeps its address, but a stopped task's address can go to a fresh task holding the same fleet
  // secret. Only supervisors that check the task id each request names are kept, and any failure
  // or observed stop forgets the entry.
  const endpoints = new Map<string, Endpoint>();
  // ECS reports the exact definition a task runs, and a definition never changes. This host's own
  // pins this release's image, so its supervisor speaks this host's management wire: it checks
  // the named task and takes a bind by hash. Older supervisors refuse both fields as unknown keys,
  // so tasks of other definitions get neither, nor a cached address.
  const sameRelease = (task: ManagedTask) =>
    task.value.taskDefinitionArn === options.current.taskDefinition;
  // Tasks seen running another release's definition, which they keep for life. A touch skips
  // them without asking ECS again; nothing else reads this, and it is never an address.
  const otherReleases = new Set<string>();
  const remember = (task: ManagedTask, now: number) => {
    for (const [taskId, entry] of endpoints) if (entry.expiresAt <= now) endpoints.delete(taskId);
    endpoints.delete(task.taskId);
    // Live tasks stay within the fleet budget; evicting the oldest only guards against a leak.
    if (endpoints.size >= taskCapacity) endpoints.delete(endpoints.keys().next().value!);
    endpoints.set(task.taskId, { task, expiresAt: now + endpointLifetime });
  };
  // Bounds a call in time; a provider error or a launch refused outright passes through as it is.
  const bounded = <A, E>(
    operation: Operation,
    taskId: string | undefined,
    effect: Effect.Effect<A, E>,
    timeout = managementTimeout
  ) =>
    effect.pipe(
      Effect.timeout(timeout),
      Effect.mapError((cause) =>
        isProviderError(cause) || TaskProvider.isLaunchRefused(cause)
          ? cause
          : new TaskProvider.TaskProviderError({
              operation,
              ...(taskId === undefined ? {} : { taskId }),
              reason: Cause.isTimeoutError(cause) ? "transport" : "protocol",
              cause
            })
      )
    );
  const aws = <A>(
    operation: Operation,
    taskId: string | undefined,
    effect: Effect.Effect<A, Ecs.EcsError>
  ) =>
    bounded(
      operation,
      taskId,
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new TaskProvider.TaskProviderError({
              operation,
              ...(taskId === undefined ? {} : { taskId }),
              reason: "provider",
              cause
            })
        )
      )
    );

  // Each definition's own size, which a task launched without naming one gets.
  const ownSizes = new Map<string, TaskProvider.Size>();
  // Do not trust a mutable task family or a definition that supplies guest-accessible credentials.
  for (const revision of revisions) {
    const response = yield* aws(
      "start",
      undefined,
      client.describeTaskDefinition({ taskDefinition: revision.taskDefinition })
    );
    const definition = response.taskDefinition;
    const containers = definition?.containerDefinitions ?? [];
    if (
      definition?.taskDefinitionArn !== revision.taskDefinition ||
      definition.taskRoleArn ||
      definition.networkMode !== "awsvpc" ||
      !definition.requiresCompatibilities?.includes("FARGATE") ||
      containers.length !== 1 ||
      containers[0]?.name !== containerName ||
      !["0", "root", "0:0", "root:root"].includes(containers[0]?.user ?? "") ||
      containers.some(
        (container) =>
          (container.secrets?.length ?? 0) > 0 ||
          (container.environmentFiles?.length ?? 0) > 0 ||
          container.environment?.some((entry) =>
            /^(AWS_|ECS_CONTAINER_CREDENTIALS)/.test(entry.name ?? "")
          )
      )
    )
      return yield* new TaskProvider.TaskProviderError({ operation: "start", reason: "provider" });
    ownSizes.set(revision.taskDefinition, {
      cpu: Number(definition.cpu),
      memory: Number(definition.memory)
    });
  }

  const owned = (value: Task): ManagedTask | undefined => {
    const tags = new Map(value.tags?.map((tag) => [tag.key, tag.value]));
    const taskId = tags.get(taskTag);
    const deploymentRevision = tags.get(revisionTag);
    if (
      tags.get(ownerTag) !== options.fleetId ||
      tags.get(roleTag) !== "exec" ||
      !taskId ||
      !deploymentRevision ||
      !value.taskArn ||
      value.startedBy !== startedBy ||
      value.group !== group ||
      !value.taskDefinitionArn ||
      familyOf(value.taskDefinitionArn) !== family
    )
      return undefined;
    if (value.lastStatus === "STOPPED") {
      endpoints.delete(taskId);
      otherReleases.delete(taskId);
    }
    return { value, taskId, arn: value.taskArn, deploymentRevision };
  };
  const describe = Effect.fn("EcsTaskProvider.describe")(function* (
    arns: readonly string[],
    operation: Operation,
    taskId?: string
  ) {
    const tasks: ManagedTask[] = [];
    for (let offset = 0; offset < arns.length; offset += 100) {
      const response = yield* aws(
        operation,
        taskId,
        client.describeTasks({
          cluster: options.cluster,
          tasks: arns.slice(offset, offset + 100),
          include: ["TAGS"]
        })
      );
      if (response.failures?.some((failure) => failure.reason !== "MISSING"))
        return yield* new TaskProvider.TaskProviderError({
          operation,
          ...(taskId === undefined ? {} : { taskId }),
          reason: "provider"
        });
      for (const task of response.tasks ?? []) {
        const managed = owned(task);
        if (managed === undefined) continue;
        if (managed.taskId !== taskId && task.lastStatus !== "STOPPED") rememberArn(managed);
        if (taskId === undefined || managed.taskId === taskId) tasks.push(managed);
      }
    }
    // Both start and resolve need the requested ARN through omitted listings, even after
    // a stop. Keep only a unique match, never the listing's unrelated stopped history.
    if (taskId !== undefined && tasks.length === 1) rememberArn(tasks[0]!);
    return tasks;
  });
  const inventory = Effect.fn("EcsTaskProvider.inventory")(function* (
    operation: Operation,
    taskId?: string
  ) {
    // Only reconciliation needs every known ARN. A single-task lookup still includes its
    // own ARN through an omitted listing, without describing other replicas' retired tasks.
    const arns = new Set<string>();
    if (taskId === undefined) {
      for (const task of known.values()) arns.add(task.arn);
    } else {
      const task = known.get(taskId);
      if (task !== undefined) arns.add(task.arn);
    }
    // PENDING tasks have desiredStatus RUNNING. ECS retains stopped tasks for at least one hour.
    for (const desiredStatus of ["RUNNING", "STOPPED"] as const) {
      let nextToken: string | undefined;
      do {
        const page = yield* aws(
          operation,
          taskId,
          client.listTasks({
            cluster: options.cluster,
            family,
            desiredStatus,
            maxResults: 100,
            ...(nextToken === undefined ? {} : { nextToken })
          })
        );
        for (const arn of page.taskArns ?? []) arns.add(arn);
        if (page.nextToken !== undefined && page.nextToken === nextToken)
          return yield* new TaskProvider.TaskProviderError({
            operation,
            ...(taskId === undefined ? {} : { taskId }),
            reason: "provider"
          });
        nextToken = page.nextToken;
      } while (nextToken !== undefined);
    }
    return yield* describe([...arns], operation, taskId);
  });
  const resolve = Effect.fn("EcsTaskProvider.resolve")(function* (
    taskId: string,
    operation: Operation
  ) {
    const arn = known.get(taskId)?.arn;
    const tasks =
      arn === undefined
        ? yield* inventory(operation, taskId)
        : yield* describe([arn], operation, taskId);
    if (tasks.length !== 1)
      return yield* new TaskProvider.TaskProviderError({
        operation,
        taskId,
        reason: tasks.length === 0 ? "transport" : "provider"
      });
    return tasks[0]!;
  });
  const observation = Effect.fn("EcsTaskProvider.observation")(function* (
    task: ManagedTask,
    operation: Operation,
    readyAt = known.get(task.taskId)?.readyAt ?? 0
  ) {
    const stopped = task.value.lastStatus === "STOPPED";
    const startedAt = (task.value.startedAt ?? task.value.createdAt)?.getTime();
    const stoppedAt = task.value.stoppedAt?.getTime();
    if (startedAt === undefined || (stopped && stoppedAt === undefined))
      return yield* new TaskProvider.TaskProviderError({
        operation,
        taskId: task.taskId,
        reason: "provider"
      });
    if (stopped) known.delete(task.taskId);
    // ECS reports the size Fargate runs the task at, as strings of CPU units and MiB.
    const cpu = Number(task.value.cpu);
    const memory = Number(task.value.memory);
    return {
      taskId: task.taskId,
      deploymentRevision: task.deploymentRevision,
      state: stopped ? ("stopped" as const) : ("running" as const),
      startedAt,
      readyAt,
      stoppedAt: stopped ? stoppedAt! : null,
      ...(validUnits(cpu) && validUnits(memory) ? { size: { cpu, memory } } : {})
    };
  });
  const post = Effect.fn("EcsTaskProvider.post")(function* (
    task: ManagedTask,
    operation: Operation,
    path: string,
    body: object
  ) {
    if (task.value.lastStatus === "STOPPED")
      return yield* new TaskProvider.TaskProviderError({
        operation,
        taskId: task.taskId,
        reason: "stopped"
      });
    const revision = revisions.find(
      (entry) => entry.deploymentRevision === task.deploymentRevision
    );
    // An older host authenticates a newly promoted revision with that supervisor's previous secret.
    const secret = revision?.secret ?? options.current.secret;
    const address = task.value.attachments?.flatMap((attachment) =>
      attachment.type === "ElasticNetworkInterface"
        ? (attachment.details
            ?.filter((detail) => detail.name === "privateIPv4Address")
            .map((detail) => detail.value) ?? [])
        : []
    )[0];
    if (!address || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d/.test(address))
      return yield* new TaskProvider.TaskProviderError({
        operation,
        taskId: task.taskId,
        reason: "provider"
      });
    const response = yield* http
      .execute(
        HttpClientRequest.post(`http://${address}:${managementPort}/${path}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${Redacted.value(secret)}`),
          HttpClientRequest.bodyJsonUnsafe(
            sameRelease(task) ? { ...body, taskId: task.taskId } : body
          )
        )
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new TaskProvider.TaskProviderError({
              operation,
              taskId: task.taskId,
              reason: "transport",
              cause
            })
        )
      );
    if (path === "stop" && response.status === 204) return undefined;
    const value = yield* response.json.pipe(
      Effect.mapError(
        (cause) =>
          new TaskProvider.TaskProviderError({
            operation,
            taskId: task.taskId,
            reason: "protocol",
            cause
          })
      )
    );
    if (response.status !== 200) {
      const refusal = yield* decodeRefusal(value).pipe(
        Effect.mapError(
          (cause) =>
            new TaskProvider.TaskProviderError({
              operation,
              taskId: task.taskId,
              reason: "protocol",
              cause
            })
        )
      );
      return yield* new TaskProvider.TaskProviderError({
        operation,
        taskId: task.taskId,
        reason: refusal.code,
        limit: {
          ...(refusal.scope === undefined ? {} : { scope: refusal.scope }),
          ...(refusal.limitId === undefined ? {} : { limitId: refusal.limitId }),
          ...(refusal.value === undefined ? {} : { value: refusal.value }),
          ...(refusal.retryAfter === undefined ? {} : { retryAfter: refusal.retryAfter })
        },
        ...(refusal.limits === undefined ? {} : { limits: refusal.limits })
      });
    }
    if (path === "stop")
      return yield* new TaskProvider.TaskProviderError({
        operation,
        taskId: task.taskId,
        reason: "protocol"
      });
    return value;
  });
  const ready = Effect.fn("EcsTaskProvider.ready")(function* (task: ManagedTask) {
    if (task.value.lastStatus !== "RUNNING") return false;
    return yield* bounded(
      "start",
      task.taskId,
      post(task, "start", "stats", { bindingEpoch: 0 }).pipe(
        Effect.flatMap(decodeStats),
        Effect.map((stats) => !stats.stopped),
        Effect.catchTags({
          TaskProviderError: (cause) =>
            cause.reason === "stale_epoch" ? Effect.succeed(true) : Effect.fail(cause)
        })
      ),
      2_000
    ).pipe(Effect.catch(() => Effect.succeed(false)));
  });
  const waitReady = Effect.fn("EcsTaskProvider.waitReady")(function* (taskId: string) {
    while (true) {
      // RunTask can commit before DescribeTasks observes its ARN.
      const task = yield* resolve(taskId, "start").pipe(
        Effect.catchTags({
          TaskProviderError: (cause) =>
            cause.reason === "transport" ? Effect.void : Effect.fail(cause)
        })
      );
      if (task === undefined) {
        yield* Effect.sleep(500);
        continue;
      }
      if (task.value.lastStatus === "STOPPED")
        return yield* new TaskProvider.TaskProviderError({
          operation: "start",
          taskId,
          reason: "stopped"
        });
      if (yield* ready(task)) {
        // Other lookups may have evicted this ARN while the supervisor was answering.
        const hint = rememberArn(task);
        hint.readyAt ??= yield* Clock.currentTimeMillis;
        return yield* observation(task, "start", hint.readyAt);
      }
      yield* Effect.sleep(500);
    }
  });
  // One request and its decoded reply. A malformed reply fails like any other failure.
  const exchange = <A>(
    task: ManagedTask,
    operation: Operation,
    path: string,
    body: object,
    decode: (reply: unknown) => Effect.Effect<A, Schema.SchemaError>
  ) =>
    post(task, operation, path, body).pipe(
      Effect.flatMap(decode),
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TaskProvider.TaskProviderError({
              operation,
              taskId: task.taskId,
              reason: "protocol",
              cause
            })
          )
      })
    );
  // `answer` sends to one resolved task. A failure it doesn't recover is never kept or re-sent.
  const call = Effect.fn("EcsTaskProvider.call")(function* <A>(
    taskId: string,
    operation: Operation,
    answer: (task: ManagedTask) => Effect.Effect<A, TaskProvider.TaskProviderError>
  ) {
    const now = yield* Clock.currentTimeMillis;
    // Kept only once its supervisor answered: it verified the task id before acting.
    const fresh = Effect.gen(function* () {
      const task = yield* resolve(taskId, operation);
      const value = yield* answer(task);
      if (sameRelease(task) && task.value.lastStatus === "RUNNING") remember(task, now);
      return value;
    });
    const cached = endpoints.get(taskId);
    if (cached === undefined || cached.expiresAt <= now) return yield* fresh;
    return yield* answer(cached.task).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (endpoints.get(taskId) === cached) endpoints.delete(taskId);
        })
      ),
      // A transport failure can follow delivery, so it is never re-sent: an invoke may have run.
      Effect.catchTags({
        TaskProviderError: (cause) => (unaffected.has(cause.reason) ? fresh : Effect.fail(cause))
      })
    );
  });
  return TaskProvider.TaskProvider.of({
    start: (input) =>
      bounded(
        "start",
        input.taskId,
        Effect.gen(function* () {
          const revision = revisions.find(
            (entry) => entry.deploymentRevision === input.deploymentRevision
          );
          if (!validIdentity(input.taskId) || revision === undefined)
            return yield* new TaskProvider.TaskProviderError({
              operation: "start",
              taskId: input.taskId,
              reason: "provider"
            });
          const remembered = known.has(input.taskId);
          const existing = yield* inventory("start", input.taskId);
          if (
            existing.length > 1 ||
            (existing[0] !== undefined &&
              existing[0].deploymentRevision !== input.deploymentRevision)
          )
            return yield* new TaskProvider.TaskProviderError({
              operation: "start",
              taskId: input.taskId,
              reason: "binding_conflict"
            });
          if (existing[0]?.value.lastStatus === "STOPPED")
            return yield* new TaskProvider.TaskProviderError({
              operation: "start",
              taskId: input.taskId,
              reason: "stopped"
            });
          if (existing.length === 0 && !remembered && !known.has(input.taskId)) {
            // What a request says of size follows from its row and the definition alone, so another
            // release's host asks for the same on a retry: ECS refuses a reused token whose request
            // changed. The supervisor is told its memory only when it isn't the definition's.
            const own = ownSizes.get(revision.taskDefinition);
            const sameMemory = own?.memory === input.size.memory;
            const resized =
              sameMemory && own.cpu === input.size.cpu
                ? {}
                : { cpu: String(input.size.cpu), memory: String(input.size.memory) };
            const response = yield* bounded(
              "start",
              input.taskId,
              client
                .runTask({
                  cluster: options.cluster,
                  taskDefinition: revision.taskDefinition,
                  launchType: "FARGATE",
                  platformVersion: "1.4.0",
                  propagateTags: "TASK_DEFINITION",
                  count: 1,
                  clientToken: yield* cryptography.sha256(`${options.fleetId}\0${input.taskId}`),
                  startedBy,
                  group,
                  enableExecuteCommand: false,
                  networkConfiguration: {
                    awsvpcConfiguration: {
                      subnets: [...options.subnetIds],
                      securityGroups: [options.bootstrapSecurityGroupId],
                      assignPublicIp: "DISABLED"
                    }
                  },
                  tags: [
                    { key: ownerTag, value: options.fleetId },
                    { key: roleTag, value: "exec" },
                    { key: taskTag, value: input.taskId },
                    { key: revisionTag, value: input.deploymentRevision }
                  ],
                  overrides: {
                    ...resized,
                    // No command: each release's definition names its own runtime, so a host
                    // can launch the spares of a release on another runtime beside it.
                    containerOverrides: [
                      {
                        name: containerName,
                        environment: [
                          { name: "EXECUTION_TASK_ID", value: input.taskId },
                          ...(sameMemory
                            ? []
                            : [
                                { name: "EXECUTION_TASK_MEMORY", value: String(input.size.memory) }
                              ]),
                          {
                            name: "EXECUTION_DEPLOYMENT_REVISION",
                            value: input.deploymentRevision
                          },
                          {
                            name: "EXECUTION_MANAGEMENT_SECRET",
                            value: Redacted.value(revision.secret)
                          },
                          ...(revision !== options.current || options.previous === undefined
                            ? []
                            : [
                                {
                                  name: "EXECUTION_MANAGEMENT_PREVIOUS_SECRET",
                                  value: Redacted.value(options.previous.secret)
                                }
                              ]),
                          { name: "EXECUTION_MANAGEMENT_HOST", value: "auto" },
                          { name: "EXECUTION_MANAGEMENT_PORT", value: String(managementPort) },
                          { name: "EXECUTION_MANAGEMENT_PRIVATE_INTERFACE", value: "true" },
                          { name: "EXECUTION_CALLBACK_URLS", value: "[]" }
                        ]
                      }
                    ]
                  }
                })
                .pipe(
                  Effect.mapError((cause) =>
                    refusedOutright(cause.cause)
                      ? new TaskProvider.LaunchRefused({ taskId: input.taskId, cause })
                      : new TaskProvider.TaskProviderError({
                          operation: "start",
                          taskId: input.taskId,
                          reason: "provider",
                          cause
                        })
                  )
                )
            );
            // Failures and no task, on the SDK's only attempt, is ECS answering that it started
            // nothing.
            if (
              response.failures?.length &&
              !response.tasks?.length &&
              isOneAttempt(response.$metadata)
            )
              return yield* new TaskProvider.LaunchRefused({ taskId: input.taskId });
            const launched = response.tasks?.length === 1 ? owned(response.tasks[0]!) : undefined;
            if (response.failures?.length || launched?.taskId !== input.taskId)
              return yield* new TaskProvider.TaskProviderError({
                operation: "start",
                taskId: input.taskId,
                reason: "provider"
              });
            rememberArn(launched);
          }
          return yield* waitReady(input.taskId);
        }),
        startupTimeout + managementTimeout
      ),
    list: bounded(
      "list",
      undefined,
      inventory("list").pipe(
        Effect.flatMap((tasks) => Effect.forEach(tasks, (task) => observation(task, "list")))
      ),
      startupTimeout
    ),
    quiesce: (taskId, bindingEpoch) =>
      bounded(
        "quiesce",
        taskId,
        call(taskId, "quiesce", (task) =>
          exchange(task, "quiesce", "stop", { bindingEpoch }, () => Effect.void)
        )
      ),
    stop: (taskId) =>
      bounded(
        "stop",
        taskId,
        Effect.gen(function* () {
          let task = yield* resolve(taskId, "stop");
          if (task.value.lastStatus !== "STOPPED") {
            yield* aws(
              "stop",
              taskId,
              client.stopTask({
                cluster: options.cluster,
                task: task.arn,
                reason: "Patchy execution controller released task"
              })
            );
            do {
              yield* Effect.sleep(500);
              task = yield* resolve(taskId, "stop");
            } while (task.value.lastStatus !== "STOPPED" || task.value.stoppedAt === undefined);
          }
          return yield* observation(task, "stop");
        }),
        120_000
      ),
    bind: (taskId, request) =>
      bounded(
        "bind",
        taskId,
        call(taskId, "bind", (task) => {
          const send = (body: Management.BindRequest) =>
            exchange(
              task,
              "bind",
              "bind",
              { ...body, callbackUrls: options.callbackUrls } satisfies Management.BindRequest,
              decodeBind
            );
          // A refused bind by hash is recovered here, on the same task. `bundle_required` comes
          // after the identity check, so it neither forgets a cached endpoint nor asks ECS again.
          return sameRelease(task) ? TaskProvider.bindByHash(request, send) : send(request);
        })
      ),
    invoke: (taskId, request) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        return yield* bounded(
          "invoke",
          taskId,
          call(taskId, "invoke", (task) =>
            exchange(task, "invoke", "invoke", request, decodeInvoke)
          ),
          Math.max(1, request.request.deadline - now) + managementTimeout
        );
      }),
    stats: (taskId, request) =>
      bounded(
        "stats",
        taskId,
        call(taskId, "stats", (task) => exchange(task, "stats", "stats", request, decodeStats))
      ),
    // Older supervisors have no touch route, so only this release's are sent one.
    touch: (taskId, request) =>
      Effect.suspend(() =>
        otherReleases.has(taskId)
          ? Effect.succeed({ outcome: "unsupported" as const })
          : bounded(
              "touch",
              taskId,
              call(
                taskId,
                "touch",
                (task): Effect.Effect<TaskProvider.TouchResult, TaskProvider.TaskProviderError> => {
                  if (sameRelease(task))
                    return exchange(task, "touch", "touch", request, decodeTouch);
                  // Live tasks stay within the fleet budget; evicting the oldest only guards a leak.
                  if (otherReleases.size >= taskCapacity)
                    otherReleases.delete(otherReleases.values().next().value!);
                  otherReleases.add(task.taskId);
                  return Effect.succeed({ outcome: "unsupported" as const });
                }
              )
            )
      )
  });
});

/** Only fleet hosts import this layer; local and exec entrypoints never load the AWS SDK. */
export const layer = (options?: Options) =>
  Layer.unwrap(
    (options === undefined ? config : Effect.succeed(options)).pipe(
      Effect.map((value) => Layer.effect(TaskProvider.TaskProvider, make(value)))
    )
  );
