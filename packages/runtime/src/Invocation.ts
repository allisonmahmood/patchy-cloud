import {
  canonicalArgs,
  handlerValueCheck,
  handlerValueSchema,
  limitRefusal,
  limitRefusalFields,
  RuntimeFailure,
  ServerCall,
  type HandlerDescriptor,
  type HandlerSchema,
  type Manifest,
  type RuntimeMe,
  type ServerCallReply
} from "@patchy/api";
import * as GuestProtocol from "@patchy/api/guest";
import { Cryptography } from "@patchy/core";
import * as WideEvents from "@patchy/analytics/wide-events";
import * as DatabaseMeter from "@patchy/analytics/database-meter";
import { ContractLimits, DeploymentConfig, OperatingLimits } from "@patchy/limits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Random from "effect/Random";
import * as ActionSlots from "./ActionSlots.js";
import * as Binding from "./Binding.js";
import * as Executor from "./Executor.js";
import * as ExecutionLifecycle from "./ExecutionLifecycle.js";
import * as InvocationCapabilities from "./InvocationCapabilities.js";
import * as InvocationLog from "./InvocationLog.js";
import type * as LoadedVersions from "./LoadedVersions.js";
import * as Runtime from "./Runtime.js";
import * as ServerBundles from "./ServerBundles.js";
import * as QuerySnapshot from "./QuerySnapshot.js";
import * as QueryRollups from "./QueryRollups.js";
import * as MutationTransaction from "./MutationTransaction.js";

export class HandlerFailed extends Schema.TaggedError<HandlerFailed>()("HandlerFailed", {
  correlationId: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {
  readonly code = "handler_failed" as const;
  readonly status = 500;
  override get message() {
    return "The handler failed. Use the correlation id to find its log.";
  }
}
/** The host never issued a capability or dispatched a handler for this call. */
export class PrepareTimeout extends Schema.TaggedError<PrepareTimeout>()("PrepareTimeout", {
  correlationId: Schema.String,
  value: Schema.Number
}) {
  // Published pages and already open shells only decode the existing wire codes.
  readonly code = "busy" as const;
  readonly retryAfterSeconds = 1;
  readonly status = 503;
  readonly limitId = "tier2.prepare.deadline" as const;
  readonly scope = "viewer" as const;
  override get message() {
    return "The patch took too long to prepare. The handler did not start.";
  }
}
export class HandlerTimeout extends Schema.TaggedError<HandlerTimeout>()("HandlerTimeout", {
  correlationId: Schema.String
}) {
  readonly code = "handler_timeout" as const;
  readonly status = 504;
  override get message() {
    return "The handler exceeded its deadline.";
  }
}
export class UnsettledInvocation extends Schema.TaggedError<UnsettledInvocation>()(
  "UnsettledInvocation",
  {
    correlationId: Schema.String
  }
) {
  readonly code = "unknown_outcome" as const;
  readonly status = 503;
  override get message() {
    return "The invocation's effects have not settled. Its outcome is unknown.";
  }
}
export class ResultTooLarge extends Schema.TaggedError<ResultTooLarge>()("ResultTooLarge", {
  correlationId: Schema.String,
  limitId: Schema.Literals([
    "tier2.query.resultBytes",
    "tier2.mutation.resultBytes",
    "tier2.action.resultBytes"
  ]),
  value: Schema.Number
}) {
  readonly code = "handler_failed" as const;
  readonly status = 500;
  readonly scope = "viewer" as const;
  override get message() {
    return "The handler result exceeds its byte limit.";
  }
}
export class ExecutorBusy extends Schema.TaggedError<ExecutorBusy>()("ExecutorBusy", {
  ...limitRefusalFields,
  cause: Schema.Defect()
}) {
  readonly code = "busy" as const;
  readonly status = 429;
  get retryAfterSeconds() {
    return this.retryAfter;
  }
  override get message() {
    return "The execution service is at capacity.";
  }
}
/** A guest may relay only the exact refusal its host issued to this attempt. */
export class CallbackRefusal extends Schema.TaggedError<CallbackRefusal>()("CallbackRefusal", {
  failure: RuntimeFailure,
  status: Schema.Number,
  /** The integration operation the host recorded with this refusal, never the guest's claim. */
  integrationOperation: Schema.optionalKey(Schema.String)
}) {
  get code() {
    return this.failure.code;
  }
  override get message() {
    return this.failure.error;
  }
  get correlationId() {
    return this.failure.correlationId;
  }
  get limitId() {
    return this.failure.limitId;
  }
  get value() {
    return this.failure.value;
  }
  get scope() {
    return this.failure.scope;
  }
  get retryAfterSeconds() {
    return this.failure.retryAfter;
  }
  get details() {
    return this.failure.details;
  }
}

const decodeCall = Schema.decodeUnknownEffect(ServerCall, { onExcessProperty: "error" });
const decodeJson = Schema.decodeUnknownEffect(Schema.Json);
const decodeReply = Schema.decodeUnknownEffect(GuestProtocol.InvokeReply, {
  onExcessProperty: "error"
});
// Only measures what is already JSON, so it doesn't check that again.
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encoder = new TextEncoder();
const isExecutionError = Schema.is(Executor.ExecutionError);
const isHandlerFailed = Schema.is(HandlerFailed);
const isCapabilityRefused = Schema.is(InvocationCapabilities.CapabilityRefused);
interface CompiledHandler {
  readonly args: (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  readonly result: (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
}

interface Parent {
  readonly capability: InvocationCapabilities.Capability;
  readonly bundle: GuestProtocol.Bundle;
  readonly bound: Executor.BoundVersion;
  readonly admission: RetainedAdmission | undefined;
}

interface RetainedAdmission {
  readonly lease: ExecutionLifecycle.Admission;
  owners: number;
}

// Compiled once for each retained manifest/handler, not once per callback.
const validator = (descriptor: HandlerSchema, tables: (typeof Manifest.Type)["tables"]) => {
  const passes = handlerValueCheck(descriptor, tables);
  const decode = Schema.decodeUnknownEffect(handlerValueSchema(descriptor, tables), {
    onExcessProperty: "error"
  });
  return (value: unknown) => (passes(value) ? Effect.void : Effect.asVoid(decode(value)));
};
const compile = (descriptor: HandlerDescriptor, manifest: typeof Manifest.Type) => ({
  args: validator({ kind: "object", fields: descriptor.args }, manifest.tables),
  result: validator(descriptor.result, manifest.tables)
});

// Only await the fiber, never its cancellation finalizers. A stuck SQL driver must
// not extend the invocation's lifetime or keep its admission slot.
const awaitUntil = Effect.fnUntraced(function* <A, E>(
  effect: Effect.Effect<A, E>,
  deadline: number
) {
  const remaining = deadline - (yield* Clock.currentTimeMillis);
  if (remaining <= 0) return Option.none<Exit.Exit<A, E>>();
  const fiber = yield* Effect.forkDetach(Effect.interruptible(effect));
  return yield* Fiber.await(fiber).pipe(
    Effect.timeoutOption(remaining),
    Effect.ensuring(Effect.sync(() => fiber.interruptUnsafe()))
  );
});

export interface QueryObservation {
  readonly onDependency: (key: string) => void;
  readonly onSnapshot: (watermark: Readonly<Record<string, string>>) => void;
}

export type DevSettlement = InvocationLog.Begin & InvocationLog.Finish;

export class Invocation extends Context.Service<
  Invocation,
  {
    readonly call: (
      args: unknown,
      binding: Binding.Binding["Service"],
      observation?: QueryObservation
    ) => Effect.Effect<ServerCallReply, Runtime.RuntimeError>;
  }
>()("@patchy/runtime/Invocation") {}

interface Options {
  readonly callbackUrl: string;
  readonly dev?: { readonly observe: (settlement: DevSettlement) => Effect.Effect<void> };
}

interface PlatformBehavior {
  readonly actionLimits: (
    companyId: string
  ) => Effect.Effect<ActionSlots.Limits, Runtime.RuntimeError>;
  /** The company's model pool limits, read when one of its actions first calls a model. */
  readonly modelLimits: (
    companyId: string
  ) => Effect.Effect<ActionSlots.Limits, Runtime.RuntimeError>;
  readonly settleQuietQuery: (record: QueryRollups.Record) => Effect.Effect<void>;
}

/** Its scope, not the HTTP request, owns admitted work and deadline settlement. */
const makeWithOptions = Effect.fn("Invocation.make")(function* (
  options: Options,
  platform?: PlatformBehavior
) {
  const cryptography = yield* Cryptography.Cryptography;
  const scope = yield* Effect.scope;
  const executor = yield* Executor.Executor;
  const lifecycle = yield* Effect.serviceOption(ExecutionLifecycle.ExecutionLifecycle);
  const bundles = yield* ServerBundles.ServerBundles;
  const capabilities = yield* InvocationCapabilities.InvocationCapabilities;
  const log = yield* InvocationLog.InvocationLog;
  const snapshots = yield* QuerySnapshot.QuerySnapshot;
  const mutations = yield* MutationTransaction.MutationTransaction;
  const deployment = yield* DeploymentConfig.load;
  const mutationRetryDelay = deployment.get("tier2.mutation.retryDelayMs");
  const bounds = yield* Effect.all({
    prepare: ContractLimits.get("tier2.prepare.deadline"),
    query: ContractLimits.get("tier2.query.deadline"),
    mutation: ContractLimits.get("tier2.mutation.deadline"),
    action: ContractLimits.get("tier2.action.deadline"),
    cleanup: ContractLimits.get("tier2.settlement.cleanup"),
    log: ContractLimits.get("tier2.log.bytes"),
    args: ContractLimits.get("tier2.args.bytes"),
    queryResult: ContractLimits.get("tier2.query.resultBytes"),
    mutationResult: ContractLimits.get("tier2.mutation.resultBytes"),
    mutationAttempts: ContractLimits.get("tier2.mutation.attempts"),
    actionResult: ContractLimits.get("tier2.action.resultBytes"),
    callbacks: ContractLimits.get("tier2.callbacks.count"),
    outstanding: ContractLimits.get("tier2.callbacks.outstanding"),
    callbackBytes: ContractLimits.get("tier2.callbacks.bytes"),
    fileBytes: ContractLimits.get("tier2.callbacks.fileBytes")
  });
  const codecs = new WeakMap<typeof Manifest.Type, Map<string, CompiledHandler>>();
  const slots = ActionSlots.make({
    replica: deployment.get("tier2.models.replica"),
    deploymentRevision: yield* deployment.revision
  });

  const call = Effect.fn("Invocation.call")(function* (
    args: unknown,
    binding: Binding.Binding["Service"],
    observation?: QueryObservation,
    parent?: Parent
  ): Effect.fn.Return<ServerCallReply, Runtime.RuntimeError> {
    if (binding.scope === "public") return yield* new Runtime.PublicUnavailable({});
    if (binding.identity === null || binding.manifest.tier !== 2)
      return yield* new Runtime.AccessDenied({});
    const viewer = binding.identity;
    const input = yield* decodeCall(args).pipe(
      Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
    );
    const descriptor = binding.manifest.handlers?.[input.handler];
    if (descriptor === undefined || !Object.hasOwn(binding.manifest.handlers!, input.handler))
      return yield* new Runtime.InvalidRequest({});
    if (
      observation !== undefined &&
      (descriptor.kind !== "query" || input.mutationKey !== undefined)
    )
      return yield* new Runtime.InvalidRequest({});
    if (parent === undefined)
      yield* WideEvents.enrich({ handler: input.handler, kind: descriptor.kind });
    // Agent tools are for agents only, at any depth; only the binding says who called.
    if (descriptor.agentTool === true && binding.agent === undefined)
      return yield* new Runtime.AccessDenied({});
    // An agent's call starts only an agent tool. Inside it, `ctx.run` reaches siblings as usual.
    if (binding.agent !== undefined && parent === undefined && descriptor.agentTool !== true)
      return yield* new Runtime.AccessDenied({});
    // A guest's call starts only a handler marked for guests, live queries included.
    if (viewer.guest === true && parent === undefined && descriptor.guest !== true)
      return yield* new Runtime.AccessDenied({});
    if (parent !== undefined) {
      yield* capabilities
        .resolve(parent.capability.token, parent.capability.attempt)
        .pipe(Effect.mapError((cause) => new Runtime.AccessDenied({ cause })));
      // An action never nests another, and a read-only action reaches queries only.
      if (
        descriptor.kind === "action" ||
        (parent.capability.readOnly && descriptor.kind === "mutation")
      )
        return yield* new Runtime.AccessDenied({});
    }
    let cached = codecs.get(binding.manifest);
    if (cached === undefined) {
      cached = new Map();
      codecs.set(binding.manifest, cached);
    }
    let codec = cached.get(input.handler);
    if (codec === undefined) {
      codec = compile(descriptor, binding.manifest);
      cached.set(input.handler, codec);
    }
    yield* codec
      .args(input.args)
      .pipe(Effect.mapError((cause) => new Runtime.InvalidRequest({ cause })));
    const argsBytes = encoder.encode(encodeJson(input.args)).byteLength;
    yield* WideEvents.enrich({
      limits: [
        {
          limitId: "tier2.args.bytes",
          value: bounds.args,
          peak: argsBytes,
          configRevision: { deploymentRevision: "contract", overrideRevision: "0" }
        }
      ]
    });
    if (argsBytes > bounds.args)
      return yield* new Runtime.TooLarge({ maxBytes: bounds.args, limitId: "tier2.args.bytes" });
    const mutationKey =
      descriptor.kind === "mutation"
        ? yield* MutationTransaction.key(
            parent === undefined
              ? input.mutationKey
              : yield* MutationTransaction.mint.pipe(
                  Effect.provideService(Cryptography.Cryptography, cryptography)
                ),
            binding,
            input.handler,
            input.args
          ).pipe(Effect.provideService(Cryptography.Cryptography, cryptography))
        : undefined;
    const actionLimits =
      descriptor.kind === "action" && platform !== undefined
        ? yield* platform.actionLimits(binding.companyId)
        : undefined;
    const resultCodec = codec.result;
    const invoke = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const admission =
          parent !== undefined
            ? parent.admission
            : Option.isSome(lifecycle)
              ? {
                  lease: yield* restore(
                    lifecycle.value.acquire(
                      binding.companyId,
                      binding.patchId,
                      binding.agent === undefined ? "page" : "agent"
                    )
                  ),
                  owners: 0
                }
              : undefined;
        const slot =
          actionLimits === undefined
            ? undefined
            : yield* slots
                .admit(
                  {
                    companyId: binding.companyId,
                    patchId: binding.patchId,
                    userId: viewer.user.id,
                    caller: binding.agent === undefined ? "page" : "agent"
                  },
                  actionLimits
                )
                .pipe(
                  Effect.tapError(() =>
                    parent === undefined && admission !== undefined
                      ? admission.lease.release
                      : Effect.void
                  )
                );
        if (admission !== undefined) admission.owners++;
        const releaseAdmission = Effect.suspend(() =>
          admission !== undefined && --admission.owners === 0
            ? admission.lease.release
            : Effect.void
        );
        // Until the owner fiber starts, nothing else lets go of what admission took: a step
        // that fails before the fork gives the slot and the task lease back itself.
        const abandon = Effect.suspend(() => slot?.release ?? Effect.void).pipe(
          Effect.andThen(releaseAdmission)
        );
        const startedAt = yield* Clock.currentTimeMillis;
        // A child already has its parent's process. Only a root can move from preparation
        // to execution, once, before issuing its first capability.
        let executionStartedAt = parent === undefined ? undefined : startedAt;
        let deadline =
          parent === undefined
            ? startedAt + bounds.prepare
            : Math.min(startedAt + bounds[descriptor.kind], parent.capability.attempt.deadline);
        const id = yield* cryptography.internalId("inv").pipe(Effect.onError(() => abandon));
        let replyDelivered = true;
        let capability: InvocationCapabilities.Capability | undefined;
        let counters: InvocationCapabilities.Counters | undefined;
        const tree = parent?.capability.tree ?? { bytes: 0 };
        let logStarted = false;
        let guestMs = 0;
        let resultBytes = 0;
        let attempts = 0;
        let rebound = false;
        let storedOutcome: MutationTransaction.StoredOutcome | undefined;
        const meter = yield* DatabaseMeter.make;
        let logs: Array<typeof Schema.Json.Type> | undefined;
        let observed = false;
        const begin = {
          id,
          companyId: binding.companyId,
          patchId: binding.patchId,
          versionId: binding.versionId,
          handler: input.handler,
          kind: descriptor.kind,
          initiatingViewerId: viewer.user.id,
          agent: binding.agent ?? null,
          parentId: parent?.capability.attempt.invocationId ?? null,
          correlationId: binding.correlationId,
          startedAt,
          argsBytes
        };
        const finish = Effect.fnUntraced(function* (
          outcome: InvocationLog.Finish["outcome"],
          outcomeCode: string | null,
          until: number
        ) {
          const settledAt = yield* Clock.currentTimeMillis;
          const settled: InvocationLog.Finish = {
            id,
            outcome,
            outcomeCode,
            settledAt,
            durationMs: settledAt - startedAt,
            guestMs: Math.round(guestMs),
            dbMs: Math.round(meter.snapshot()),
            callbacks: capability?.counters.callbacks ?? 0,
            resultBytes,
            attempts,
            logLines: capability?.logs ?? logs ?? [],
            replyDelivered
          };
          if (options.dev !== undefined && !observed) {
            observed = true;
            yield* options.dev.observe({
              ...begin,
              deadline,
              ...settled
            });
          }
          const written = yield* awaitUntil(log.finish(settled), until);
          if (Option.isNone(written))
            return yield* new UnsettledInvocation({ correlationId: binding.correlationId });
          return yield* written.value.pipe(
            Effect.mapError(
              (cause) => new Runtime.UnknownOutcome({ cause, correlationId: binding.correlationId })
            )
          );
        });
        const prepare = Effect.gen(function* () {
          if (!logStarted && (descriptor.kind !== "query" || parent !== undefined)) {
            yield* log
              .begin({ ...begin, deadline })
              .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
            logStarted = true;
          }
          if (mutationKey !== undefined) {
            const stored = yield* mutations.lookup(binding, mutationKey);
            if (stored !== undefined) return stored;
          }
          if ((yield* Clock.currentTimeMillis) >= deadline) return;
          const bundle = parent?.bundle ?? (yield* bundles.load(binding));
          if (
            bundle.companyId !== binding.companyId ||
            bundle.patchId !== binding.patchId ||
            bundle.versionId !== (binding.executionVersionId ?? binding.versionId)
          )
            return yield* new HandlerFailed({ correlationId: binding.correlationId });
          if ((yield* Clock.currentTimeMillis) >= deadline) return;
          const bound = parent?.bound ?? (yield* executor.bind(bundle, admission?.lease.binding));
          if (
            bound.processGeneration === undefined ||
            canonicalArgs(bound.binding) !==
              canonicalArgs({
                companyId: bundle.companyId,
                patchId: bundle.patchId,
                versionId: bundle.versionId,
                sha256: bundle.sha256
              })
          )
            return yield* new HandlerFailed({ correlationId: binding.correlationId });
          return { bundle, bound, processGeneration: bound.processGeneration };
        });
        const run = Effect.gen(function* () {
          type Attempt = Exit.Exit<
            ServerCallReply,
            Runtime.RuntimeError | Executor.ExecutionError | MutationTransaction.Failure
          >;
          const attempt = Effect.gen(function* (): Effect.fn.Return<Option.Option<Attempt>> {
            const prepared = yield* awaitUntil(prepare, deadline);
            if (Option.isNone(prepared)) return Option.none();
            if (Exit.isFailure(prepared.value)) {
              // The remote bind has its own transport timer. If both fire together, report
              // the call's exhausted budget whichever timer the host observed first.
              if ((yield* Clock.currentTimeMillis) >= deadline) return Option.none();
              return Option.some(Exit.failCause(prepared.value.cause));
            }
            const ready = prepared.value.value;
            if (ready === undefined) return Option.none();
            if ("reply" in ready) {
              storedOutcome = ready;
              return Option.some(Exit.succeed(ready.reply));
            }
            const now = yield* Clock.currentTimeMillis;
            if (now >= deadline) return Option.none();
            const firstBind = executionStartedAt === undefined;
            if (firstBind) {
              executionStartedAt = now;
              deadline = now + bounds[descriptor.kind];
            }
            const { bundle, bound, processGeneration } = ready;
            const dispatch = Effect.gen(function* () {
              if (firstBind && logStarted)
                yield* log
                  .ready(id, deadline)
                  .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
              if (parent === undefined)
                yield* WideEvents.enrich({
                  processGeneration,
                  ...(admission === undefined ? {} : { taskId: admission.lease.binding.taskId })
                });
              capability = yield* capabilities.issue({
                binding: { ...binding, invocationId: id, effectivePrincipal: "patch" },
                attempt: {
                  invocationId: id,
                  attemptId: yield* cryptography.internalId("attempt"),
                  processGeneration,
                  deadline
                },
                kind: descriptor.kind,
                readOnly: descriptor.readOnly === true,
                ...(observation === undefined ? {} : { onDependency: observation.onDependency }),
                tree,
                ...(counters === undefined ? {} : { counters }),
                ...(slot === undefined || platform === undefined
                  ? {}
                  : {
                      modelPool: platform.modelLimits(binding.companyId).pipe(
                        Effect.flatMap(slot.transfer),
                        Effect.catchTags({
                          SlotReleased: (cause) => Effect.fail(new Runtime.AccessDenied({ cause }))
                        })
                      )
                    }),
                ...(descriptor.kind !== "action"
                  ? {}
                  : {
                      run: (args: unknown) =>
                        Effect.flatMap(cryptography.internalId("call"), (correlationId) =>
                          call(args, { ...binding, correlationId }, undefined, {
                            capability: capability!,
                            bundle,
                            bound,
                            admission
                          })
                        )
                    })
              });
              counters = capability.counters;
              if (descriptor.kind === "query")
                capability.snapshot.value = yield* snapshots
                  .open(capability)
                  .pipe(
                    Effect.mapError((cause) =>
                      isCapabilityRefused(cause) ? new Runtime.AccessDenied({ cause }) : cause
                    )
                  );
              if (capability.snapshot.value !== undefined)
                observation?.onSnapshot(capability.snapshot.value.watermark);
              if (mutationKey !== undefined)
                capability.mutation.value = yield* MutationTransaction.make(
                  capability,
                  mutationKey,
                  scope
                ).pipe(
                  Effect.provideService(MutationTransaction.MutationTransaction, mutations),
                  Effect.provideService(
                    InvocationCapabilities.InvocationCapabilities,
                    capabilities
                  ),
                  Effect.mapError((cause) => new Runtime.AccessDenied({ cause }))
                );
              if ((yield* Clock.currentTimeMillis) >= deadline)
                return yield* new HandlerTimeout({ correlationId: binding.correlationId });
              attempts++;
              const observed = yield* executor
                .invoke(
                  {
                    wire: GuestProtocol.wireVersion,
                    binding: bound.binding,
                    ...capability.attempt,
                    handler: input.handler,
                    args: input.args,
                    viewer,
                    // Absent for a page, so its calls still reach a loader or guest built before
                    // agents. Nested calls keep their parent's binding, and so its agent.
                    ...(binding.agent === undefined ? {} : { agent: binding.agent }),
                    callback: { url: options.callbackUrl, capability: capability.token }
                  },
                  admission?.lease.binding
                )
                .pipe(
                  Effect.flatMap(decodeReply),
                  Effect.mapError((cause) =>
                    isExecutionError(cause)
                      ? cause
                      : new HandlerFailed({ correlationId: binding.correlationId, cause })
                  )
                );
              capability.mutation.value?.close();
              guestMs += observed.guestMs;
              const serializationConflict = capability.mutation.value?.conflict;
              if (serializationConflict !== undefined) return yield* serializationConflict;
              if (observed.outcome !== "returned")
                return yield* new HandlerFailed({ correlationId: binding.correlationId });
              const reply = observed.reply;
              if (!reply.ok) {
                if (reply.source === "handler") {
                  if (!descriptor.errors?.includes(reply.code))
                    return yield* new HandlerFailed({ correlationId: binding.correlationId });
                } else {
                  const relayed = canonicalArgs(reply);
                  const matches = capability.refusals.filter(
                    (entry) => canonicalArgs(entry.failure) === relayed
                  );
                  const trusted = matches[0];
                  // Identical refusals from two integrations can't say which one was relayed,
                  // so neither is named.
                  const operation = matches.every((entry) => entry.operation === trusted?.operation)
                    ? trusted?.operation
                    : undefined;
                  if (trusted !== undefined)
                    return yield* new CallbackRefusal({
                      failure: trusted.failure,
                      status: trusted.status,
                      ...(operation === undefined ? {} : { integrationOperation: operation })
                    });
                  // Or one the execution task itself gave this attempt's model or write call,
                  // from the record its loader and proxy keep, which the guest never writes; as
                  // above, the same refusal given two operations names neither.
                  const given = (observed.refusals ?? []).filter(
                    (entry) => canonicalArgs(entry.failure) === relayed
                  );
                  const first = given[0];
                  if (first !== undefined) {
                    const named = given.every((entry) => entry.operation === first.operation);
                    return yield* new CallbackRefusal({
                      failure: first.failure,
                      status: first.status,
                      ...(named ? { integrationOperation: first.operation } : {})
                    });
                  }
                  return yield* new HandlerFailed({ correlationId: binding.correlationId });
                }
              }
              if (reply.ok)
                yield* resultCodec(reply.value).pipe(
                  Effect.mapError(
                    (cause) => new HandlerFailed({ correlationId: binding.correlationId, cause })
                  )
                );
              const value = reply.ok
                ? reply.value
                : yield* decodeJson(reply).pipe(
                    Effect.mapError(
                      (cause) => new HandlerFailed({ correlationId: binding.correlationId, cause })
                    )
                  );
              resultBytes = encoder.encode(encodeJson(value)).byteLength;
              const maximum = bounds[`${descriptor.kind}Result`];
              if (resultBytes > maximum)
                return yield* new ResultTooLarge({
                  correlationId: binding.correlationId,
                  limitId: `tier2.${descriptor.kind}.resultBytes`,
                  value: maximum
                });
              const validated = reply.ok ? { ok: true as const, value } : reply;
              // Declared handler failures roll back writes; only validated success may commit.
              return mutationKey !== undefined && validated.ok
                ? yield* capability.mutation
                    .value!.complete(validated)
                    .pipe(
                      Effect.mapError((cause) =>
                        isCapabilityRefused(cause) ? new Runtime.AccessDenied({ cause }) : cause
                      )
                    )
                : validated;
            });
            return yield* awaitUntil(dispatch, deadline);
          });
          let outcome: Exit.Exit<ServerCallReply, Runtime.RuntimeError>;
          while (true) {
            const raced = yield* attempt;
            const timedOut = Option.isNone(raced);
            if (timedOut && executionStartedAt === undefined) {
              yield* WideEvents.enrich({ limitId: "tier2.prepare.deadline" });
              outcome = Exit.fail(
                new PrepareTimeout({
                  correlationId: binding.correlationId,
                  value: bounds.prepare
                })
              );
              break;
            }
            const raw: Attempt = timedOut
              ? Exit.fail(new HandlerTimeout({ correlationId: binding.correlationId }))
              : raced.value;
            const failure = Exit.isFailure(raw) ? Cause.findErrorOption(raw.cause) : Option.none();
            const conflict =
              capability?.mutation.value?.conflict !== undefined ||
              (Exit.isFailure(raw) && MutationTransaction.isSerializationCause(raw.cause));
            const reason: InvocationCapabilities.EndReason = timedOut
              ? "deadline"
              : conflict
                ? "superseded"
                : Option.isSome(failure) &&
                    isExecutionError(failure.value) &&
                    failure.value.reason === "process_killed"
                  ? "process_killed"
                  : "returned";
            if (timedOut && parent === undefined)
              yield* WideEvents.enrich({ limitId: `tier2.${descriptor.kind}.deadline` });
            const settled =
              capability === undefined
                ? true
                : yield* capabilities.settle(
                    capability.token,
                    reason,
                    Math.max(
                      0,
                      Math.min(
                        bounds.cleanup,
                        deadline + bounds.cleanup - (yield* Clock.currentTimeMillis)
                      )
                    )
                  );
            const committedReply = capability?.mutation.value?.committedReply;
            if (committedReply !== undefined) {
              outcome = Exit.succeed(committedReply);
              break;
            }
            const uncertain = !settled || capability?.mutation.value?.uncertain === true;
            const keyRace = Option.isSome(failure) && MutationTransaction.isKeyRace(failure.value);
            if (mutationKey !== undefined && (uncertain || keyRace || timedOut)) {
              const resolved = yield* awaitUntil(
                mutations.lookup(binding, mutationKey),
                deadline + bounds.cleanup
              );
              if (
                Option.isSome(resolved) &&
                Exit.isSuccess(resolved.value) &&
                resolved.value.value !== undefined
              ) {
                storedOutcome = resolved.value.value;
                outcome = Exit.succeed(storedOutcome.reply);
                break;
              }
              if (keyRace && Option.isSome(resolved) && Exit.isFailure(resolved.value)) {
                outcome = Exit.failCause(resolved.value.cause);
                break;
              }
            }
            if (uncertain)
              outcome = Exit.fail(
                new UnsettledInvocation({ correlationId: binding.correlationId })
              );
            else if (timedOut)
              outcome = Exit.fail(new HandlerTimeout({ correlationId: binding.correlationId }));
            else if (conflict) {
              if (
                attempts < bounds.mutationAttempts &&
                (yield* Clock.currentTimeMillis) < deadline
              ) {
                capability = undefined;
                // Retrying immediately makes the same hot-row writers collide again.
                // Jitter spreads retries without holding a connection or renewing the deadline.
                const backoff = mutationRetryDelay * 2 ** (attempts - 1);
                const wait = yield* Random.nextIntBetween(backoff, backoff * 4);
                yield* Effect.sleep(
                  Math.min(wait, Math.max(0, deadline - (yield* Clock.currentTimeMillis)))
                );
                continue;
              }
              if (parent === undefined)
                yield* WideEvents.enrich({ limitId: "tier2.mutation.attempts" });
              outcome = Exit.fail(
                new MutationTransaction.WriteConflict(
                  limitRefusal("tier2.mutation.attempts", bounds.mutationAttempts)
                )
              );
            } else if (
              parent === undefined &&
              !rebound &&
              Option.isSome(failure) &&
              isExecutionError(failure.value) &&
              failure.value.operation === "invoke" &&
              (failure.value.reason === "bundle_required" ||
                failure.value.reason === "stale_generation")
            ) {
              // The supervisor refused before dispatch: the bound process was reaped or replaced
              // after bind. Bind once more for the current generation, under a fresh attempt; the
              // next pass checks the deadline first, as every pass does. The handler never ran, so
              // this is not one of its attempts. A nested call keeps its parent's generation, so it
              // never rebinds.
              rebound = true;
              attempts--;
              capability = undefined;
              yield* WideEvents.enrich({ rebound: true });
              continue;
            } else if (Exit.isSuccess(raw)) outcome = Exit.succeed(raw.value);
            else if (Option.isSome(failure)) {
              const error = failure.value;
              if (isExecutionError(error)) {
                if (error.limits !== undefined) yield* WideEvents.enrich({ limits: error.limits });
                outcome = Exit.fail(
                  error.reason === "busy"
                    ? new ExecutorBusy({ ...error.limit, cause: error })
                    : new HandlerFailed({ correlationId: binding.correlationId, cause: error })
                );
              } else
                outcome = Exit.fail(
                  "code" in error ? error : new Runtime.SourceUnavailable({ cause: error })
                );
            } else
              outcome = Exit.fail(
                new HandlerFailed({
                  correlationId: binding.correlationId,
                  cause: Cause.squash(raw.cause)
                })
              );
            break;
          }
          // Another invocation's commit answered, so this one wrote nothing.
          if (
            parent === undefined &&
            storedOutcome !== undefined &&
            storedOutcome.invocationId !== id &&
            binding.onReplay !== undefined
          )
            yield* binding.onReplay;
          if (storedOutcome !== undefined) {
            // Journal failure or a stuck driver cannot invalidate a proven commit.
            // Leave cleanup time for this invocation's own settlement.
            yield* awaitUntil(
              log.reconcileMutation({
                companyId: binding.companyId,
                invocationId: storedOutcome.invocationId
              }),
              executionStartedAt === undefined
                ? Math.min(deadline, (yield* Clock.currentTimeMillis) + bounds.cleanup)
                : deadline
            );
          }
          const endedAt = yield* Clock.currentTimeMillis;
          const failure = Exit.isFailure(outcome)
            ? Cause.findErrorOption(outcome.cause)
            : Option.none();
          const outcomeCode =
            Option.isSome(failure) && "code" in failure.value ? failure.value.code : null;
          logs = capability?.logs ?? [];
          if (
            Option.isSome(failure) &&
            isHandlerFailed(failure.value) &&
            failure.value.cause !== undefined
          ) {
            const cause = failure.value.cause;
            const diagnostic = {
              message: "The host could not complete the handler.",
              details: { category: isExecutionError(cause) ? cause.reason : "host_failure" }
            };
            if (
              (capability?.counters.logBytes ?? 0) +
                encoder.encode(encodeJson(diagnostic)).byteLength <=
              bounds.log
            )
              logs.push(diagnostic);
          }
          if (
            // Quiet queries meter separately from attribution rows.
            options.dev !== undefined ||
            descriptor.kind !== "query" ||
            parent !== undefined ||
            Exit.isFailure(outcome) ||
            logs.length > 0 ||
            !outcome.value.ok
          ) {
            if (!logStarted && descriptor.kind === "query" && parent === undefined) {
              const admitted = yield* awaitUntil(
                log.begin({ ...begin, deadline }),
                deadline + bounds.cleanup
              );
              if (Option.isNone(admitted))
                return yield* new UnsettledInvocation({ correlationId: binding.correlationId });
              yield* admitted.value.pipe(
                Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
              );
              logStarted = true;
            }
            if (logStarted)
              yield* finish(
                outcomeCode === "unknown_outcome"
                  ? "unknown_outcome"
                  : outcomeCode === "handler_timeout"
                    ? "handler_timeout"
                    : Exit.isFailure(outcome)
                      ? "failure"
                      : outcome.value.ok
                        ? "success"
                        : "handler_error",
                Exit.isSuccess(outcome) && !outcome.value.ok ? outcome.value.code : outcomeCode,
                deadline + bounds.cleanup
              );
          } else if (platform !== undefined) {
            // Metering settlement belongs to the host, never to reply delivery.
            // Retrying an ambiguous write keeps the same run id.
            if (admission !== undefined) admission.owners++;
            yield* platform
              .settleQuietQuery({
                runId: id,
                companyId: binding.companyId,
                patchId: binding.patchId,
                versionId: binding.versionId,
                handler: input.handler,
                startedAt,
                reRun: observation !== undefined,
                failures: 0,
                guestMs: Math.round(guestMs),
                dbMs: Math.round(meter.snapshot()),
                callbacks: capability?.counters.callbacks ?? 0,
                argsBytes,
                resultBytes
              })
              .pipe(Effect.ensuring(releaseAdmission), Effect.forkIn(scope));
          }
          yield* WideEvents.add({
            callbacks: capability?.counters.callbacks ?? 0,
            attempts,
            argsBytes,
            resultBytes
          });
          for (const operation of capability?.counters.operations ?? [])
            yield* WideEvents.operation(operation);
          const peaks = [
            ...(parent === undefined
              ? [
                  [
                    "tier2.prepare.deadline",
                    bounds.prepare,
                    (executionStartedAt ?? endedAt) - startedAt
                  ] as const
                ]
              : []),
            [
              `tier2.${descriptor.kind}.deadline`,
              bounds[descriptor.kind],
              executionStartedAt === undefined ? 0 : endedAt - executionStartedAt
            ],
            ...(descriptor.kind === "mutation"
              ? [["tier2.mutation.attempts", bounds.mutationAttempts, attempts] as const]
              : []),
            [
              `tier2.${descriptor.kind}.resultBytes`,
              bounds[`${descriptor.kind}Result`],
              resultBytes
            ],
            ["tier2.callbacks.count", bounds.callbacks, capability?.counters.callbacks ?? 0],
            [
              "tier2.callbacks.outstanding",
              bounds.outstanding,
              capability?.counters.peakOutstanding ?? 0
            ],
            ["tier2.callbacks.bytes", bounds.callbackBytes, capability?.counters.peakBytes ?? 0],
            ["tier2.log.bytes", bounds.log, capability?.counters.peakLogBytes ?? 0],
            ["tier2.callbacks.fileBytes", bounds.fileBytes, capability?.counters.peakFileBytes ?? 0]
          ] as const;
          yield* WideEvents.enrich({
            ...(parent === undefined
              ? {
                  outcome:
                    outcomeCode === "unknown_outcome"
                      ? ("unknown_outcome" as const)
                      : Exit.isFailure(outcome)
                        ? ("failure" as const)
                        : outcome.value.ok
                          ? ("success" as const)
                          : ("handler_error" as const),
                  ...(outcomeCode === null ? {} : { code: outcomeCode })
                }
              : {}),
            limits: peaks.map(([limitId, value, peak]) => ({
              limitId,
              value,
              peak,
              configRevision: { deploymentRevision: "contract", overrideRevision: "0" }
            }))
          });
          if (parent === undefined) yield* WideEvents.enrich({ dbMs: meter.snapshot(), guestMs });
          return yield* outcome;
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              const until = Math.min(
                deadline + bounds.cleanup,
                (yield* Clock.currentTimeMillis) + bounds.cleanup
              );
              if (capability !== undefined) {
                yield* capabilities.end(capability.token, "process_killed");
                yield* capabilities.settle(
                  capability.token,
                  "process_killed",
                  Math.max(0, until - (yield* Clock.currentTimeMillis))
                );
              }
              if (logStarted)
                yield* finish("unknown_outcome", "unknown_outcome", until).pipe(Effect.ignore);
            })
          ),
          Effect.ensuring(slot?.release ?? Effect.void),
          Effect.ensuring(releaseAdmission)
        );
        // Taken with the fork, so whatever the caller holds for this work is let go when the
        // work settles, never before and never missed. Every run takes its own, nested ones
        // too: a child an action started through `ctx.run` can outlast the action.
        const held =
          binding.retain === undefined
            ? undefined
            : yield* binding.retain.pipe(Effect.onError(() => abandon));
        const owner = yield* Effect.forkIn(
          Effect.interruptible(run).pipe(
            Effect.provideService(DatabaseMeter.current, meter),
            Effect.ensuring(held ?? Effect.void)
          ),
          scope
        );
        return yield* restore(Fiber.join(owner)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              replyDelivered = false;
            })
          )
        );
      })
    );
    return yield* parent !== undefined && descriptor.kind === "mutation"
      ? capabilities
          .performEffect(parent.capability, invoke)
          .pipe(
            Effect.mapError((cause) =>
              isCapabilityRefused(cause) ? new Runtime.AccessDenied({ cause }) : cause
            )
          )
      : invoke;
  });
  return Invocation.of({ call });
});

export const make = Effect.fn("Invocation.makeProduction")(function* (options: {
  readonly callbackUrl: string;
}) {
  const operating = yield* OperatingLimits.OperatingLimits;
  const rollups = yield* QueryRollups.make;
  return yield* makeWithOptions(options, {
    actionLimits: (companyId) =>
      operating
        .getMany({
          companyId,
          limits: { company: "tier2.actions.company", viewer: "tier2.actions.viewer" }
        })
        .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))),
    modelLimits: (companyId) =>
      operating
        .getMany({
          companyId,
          limits: { company: "tier2.models.company", viewer: "tier2.models.viewer" }
        })
        .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))),
    settleQuietQuery: rollups.settle
  });
});

/** Dev skips both platform database services; all handler contract limits still apply. */
export const makeDev = (options: {
  readonly callbackUrl: string;
  readonly observe: (settlement: DevSettlement) => Effect.Effect<void>;
}) => makeWithOptions({ callbackUrl: options.callbackUrl, dev: { observe: options.observe } });

export const layer = (options: { readonly callbackUrl: string }) =>
  Layer.effect(Invocation, make(options));

/**
 * One call of an agent tool for a person's worker agent. Only Patchy's own agent callers make
 * one, the door and `patchy dev agent`; nothing a request supplies names an agent.
 */
export interface AgentCall {
  /**
   * The version the caller read the tool from, served when the call arrived. The call runs on
   * it, so the caller's own checks of the tool and the run agree.
   */
  readonly version: LoadedVersions.LoadedVersion;
  readonly person: NonNullable<RuntimeMe>;
  readonly agent: GuestProtocol.Agent;
  /** The tool's name, its export from `agent/`, which runs as the handler `agent.<tool>`. */
  readonly tool: string;
  readonly args: unknown;
  /** A mutation's key, as a page's call carries one, kept by the caller to retry the change. */
  readonly mutationKey?: string;
  /**
   * Told when the mutation answers with its key's outcome that an earlier invocation committed,
   * so this call wrote nothing: the caller's retry replayed the change.
   */
  readonly onReplay?: Effect.Effect<void>;
  /**
   * Run as each of the tool's runs is dispatched, its own and any it starts through `ctx.run`;
   * what it answers runs once that run settles, however it ends, even after the caller went
   * away. A call refused before dispatch never runs it, so the caller's own hold is all there is.
   */
  readonly retain?: Effect.Effect<Effect.Effect<void>>;
  /**
   * The caller's own condition, rechecked before each company callback at any depth, as a page's
   * session is. It answers the person's current identity or refuses the callback.
   */
  readonly recheck: Effect.Effect<NonNullable<RuntimeMe>, Runtime.RuntimeError>;
}

/**
 * Runs an agent tool as its person, through the same invocation as a page's call: the tool's
 * kind decides how it runs, and its writes reach open pages live. Every row it logs names the
 * agent, and handler code sees it as `ctx.agent`, nested calls included. Its actions take the
 * agent's own slots beside its person's pages, and share the company's.
 */
export const callAgent = Effect.fn("Invocation.callAgent")(function* (input: AgentCall) {
  const invocation = yield* Invocation;
  const cryptography = yield* Cryptography.Cryptography;
  if (input.person.company.id !== input.version.companyId)
    return yield* new Runtime.AccessDenied({});
  return yield* invocation.call(
    {
      handler: `agent.${input.tool}`,
      args: input.args,
      ...(input.mutationKey === undefined ? {} : { mutationKey: input.mutationKey })
    },
    Binding.Binding.of({
      ...input.version,
      identity: input.person,
      principal: { userId: input.person.user.id },
      reauthorize: input.recheck,
      correlationId: yield* cryptography.internalId("call"),
      agent: input.agent,
      ...(input.onReplay === undefined ? {} : { onReplay: input.onReplay }),
      ...(input.retain === undefined ? {} : { retain: input.retain })
    })
  );
});
