// @effect-diagnostics nodeBuiltinImport:off -- Buffer counts UTF-8 bytes without allocating another encoded body.
import { Buffer } from "node:buffer";
import {
  FilePutUpload,
  limitRefusal,
  runtimeBodyLimitId,
  type HandlerKind,
  type RuntimeFailure
} from "@patchy/api";
import * as GuestProtocol from "@patchy/api/guest";
import * as WideEvents from "@patchy/analytics/wide-events";
import { Cryptography } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Binding from "./Binding.js";
import * as InvocationCapabilities from "./InvocationCapabilities.js";
import * as Runtime from "./Runtime.js";
import * as RuntimeLog from "./RuntimeLog.js";

export class CallbackJournalTimeout extends Schema.TaggedError<CallbackJournalTimeout>()(
  "CallbackJournalTimeout",
  {
    correlationId: Schema.String,
    deadline: Schema.Number
  }
) {
  readonly code = "unknown_outcome" as const;
  readonly status = 503;
  override get message() {
    return "The callback outcome could not be recorded before cleanup ended.";
  }
}

const strict = { onExcessProperty: "error" } as const;
const decodeCallback = Schema.decodeUnknownEffect(GuestProtocol.Callback, strict);
const decodeJson = Schema.decodeUnknownEffect(Schema.Json);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const Log = Schema.Struct({ message: Schema.String, details: Schema.optionalKey(Schema.Json) });
const decodeLog = Schema.decodeUnknownEffect(Log, strict);
const decodeAdoption = Schema.decodeUnknownEffect(FilePutUpload, strict);
const isCapabilityRefused = Schema.is(InvocationCapabilities.CapabilityRefused);
const isHoldRefused = Schema.is(InvocationCapabilities.HoldRefused);
const readTable: Readonly<Record<string, true>> = {
  "tables.get": true,
  "tables.getMany": true,
  "tables.list": true
};
const writeTable: Readonly<Record<string, true>> = {
  "tables.insert": true,
  "tables.insertMany": true,
  "tables.update": true,
  "tables.delete": true
};
const members: Readonly<Record<string, true>> = {
  "members.list": true,
  "members.search": true,
  "members.get": true,
  "members.getMany": true
};
const shared: Readonly<Record<string, true>> = {
  "shared.get": true,
  "shared.getMany": true,
  "shared.list": true,
  "shared.files.list": true,
  "shared.files.stat": true
};
const readFile: Readonly<Record<string, true>> = { "files.list": true, "files.stat": true };
const actionFile: Readonly<Record<string, true>> = {
  "files.get": true,
  "files.put": true,
  "files.delete": true,
  "files.inspectUpload": true
};
const connections: Readonly<Record<string, true>> = {
  "postgres.list": true,
  "postgres.get": true,
  "postgres.getMany": true,
  "postgres.query": true,
  "posthog.query": true,
  "pidgeon.read": true,
  "pidgeon.write": true,
  "attio.listRecords": true,
  "attio.getRecord": true,
  "attio.getManyRecords": true,
  "attio.listEntries": true,
  "attio.getEntry": true,
  "attio.listMembers": true,
  "imap.listFolders": true,
  "imap.folderStatus": true,
  "imap.scanMessages": true,
  "imap.listMessages": true,
  "imap.searchMessages": true,
  "imap.getMessages": true,
  "imap.stageAttachment": true,
  "github.listRepos": true,
  "github.getRepo": true,
  "github.listWorkflows": true,
  "github.listRuns": true,
  "github.getRun": true,
  "github.listJobs": true,
  "github.getJobLog": true,
  "github.listChecks": true,
  "github.listPulls": true,
  "github.getPull": true,
  "github.listPullFiles": true,
  "github.listPullReviews": true,
  // A model call is an action's alone, read-only ones included: it writes nothing.
  "models.decide": true,
  "models.generate": true
};
const isModelCall = (op: unknown) => op === "models.decide" || op === "models.generate";
/** A model call's refusal given before its handler ran: nothing was sent. */
const unsent = (reply: GuestProtocol.CallbackReply): GuestProtocol.CallbackReply =>
  reply.ok || reply.source !== "patchy" || (reply.details !== undefined && "sent" in reply.details)
    ? reply
    : { ...reply, details: { ...reply.details, sent: false } };
const allowed = (kind: HandlerKind, op: string) =>
  op === "log" ||
  Object.hasOwn(readTable, op) ||
  Object.hasOwn(members, op) ||
  (kind !== "query" && Object.hasOwn(writeTable, op)) ||
  (kind !== "mutation" && (Object.hasOwn(shared, op) || Object.hasOwn(readFile, op))) ||
  (kind === "action" &&
    (op === "server.call" ||
      op === "shared.files.get" ||
      Object.hasOwn(actionFile, op) ||
      Object.hasOwn(connections, op)));
/** What a read-only action may not do; everything else an action may stays open to it. */
const writes = (op: string) =>
  Object.hasOwn(writeTable, op) ||
  op === "files.put" ||
  op === "files.delete" ||
  op === "pidgeon.write";
const viewerAuthority = (op: string) =>
  Object.hasOwn(shared, op) ||
  op === "shared.files.get" ||
  Object.hasOwn(members, op) ||
  Object.hasOwn(connections, op);
const refused = (
  code: "access_denied" | "invalid_request" | "source_unavailable",
  error: string
): RuntimeFailure => ({ ok: false, source: "patchy", code, error });
const bounded = (
  id:
    | "tier2.callbacks.fileBytes"
    | "tier2.log.bytes"
    | "runtime.postgres.bytes"
    | "runtime.posthog.bytes"
    | "runtime.pidgeon.bytes"
    | "runtime.attio.bytes"
    | "runtime.imap.bytes"
    | "runtime.github.bytes",
  value: number
): RuntimeFailure => ({
  ok: false,
  source: "patchy",
  error: `Invocation callback exceeds ${id}.`,
  ...limitRefusal(id, value)
});

/**
 * What the private listener read with a callback from an execution task, which charged its count
 * and bytes. In-process callers, which have no execution task between them and the host, pass none.
 */
export interface Wire {
  /**
   * The model operation the task's loader marked the call as, which its proxy forwards only
   * while it holds a model permit for the call. Loader and proxy ship in one image, so the mark
   * also says the loader reads every reply a model call can get.
   */
  readonly modelCall: string | undefined;
  /** The action's model place the listener took for a marked call before reading it. */
  readonly place?: ModelPlace;
}

/** A marked call's admission: the place it took, or the refusal it was given instead. */
export type ModelAdmission =
  { readonly place: ModelPlace } | { readonly refused: GuestProtocol.CallbackReply };

/**
 * One of an action's places for a running model call, taken before its callback is read. The
 * request holds it until it hands it to the call's work as that work is forked; the work's exit
 * gives it back then, and the request does if it ends first. It is given back once.
 */
export interface ModelPlace {
  /** The work takes it over; from then only the work's exit gives it back. */
  readonly handOff: () => true;
  /** Given back once, by whichever holds it. */
  readonly give: () => void;
  /** The request's own end: gives it back unless the work took it over. */
  readonly release: () => void;
}

export class CallbackGateway extends Context.Service<
  CallbackGateway,
  {
    readonly callback: (
      token: string,
      attempt: InvocationCapabilities.AttemptIdentity,
      input: GuestProtocol.Callback,
      wire?: Wire
    ) => Effect.Effect<GuestProtocol.CallbackReply>;
    /**
     * A marked model call's admission at the private listener, before the call is read: it is
     * counted as one of its action's attempts, then takes one of its places for a running call.
     * Past either limit it is refused, said unsent and kept once, as `refuseModelCall` keeps it.
     */
    readonly admitModelCall: (
      capability: InvocationCapabilities.Capability,
      operation: string
    ) => Effect.Effect<ModelAdmission>;
    /**
     * A marked model call's refusal given before the gateway sees the call, as the private
     * listener's: said unsent, kept once with its status and operation, and recorded.
     */
    readonly refuseModelCall: (
      capability: InvocationCapabilities.Capability,
      operation: string,
      failure: RuntimeFailure,
      status: number
    ) => Effect.Effect<GuestProtocol.CallbackReply>;
  }
>()("@patchy/runtime/CallbackGateway") {}

export const make = Effect.fn("CallbackGateway.make")(function* (
  handlers: Readonly<Record<string, Runtime.Handler>>
) {
  const cryptography = yield* Cryptography.Cryptography;
  const capabilities = yield* InvocationCapabilities.InvocationCapabilities;
  const log = yield* RuntimeLog.RuntimeLog;
  const limits = yield* Effect.all({
    cleanup: ContractLimits.get("tier2.settlement.cleanup"),
    fileBytes: ContractLimits.get("tier2.callbacks.fileBytes"),
    logBytes: ContractLimits.get("tier2.log.bytes"),
    mutationDeadline: ContractLimits.get("runtime.mutation.deadline"),
    integrationDeadline: ContractLimits.get("integration.deadline"),
    postgresBytes: ContractLimits.get("runtime.postgres.bytes"),
    posthogBytes: ContractLimits.get("runtime.posthog.bytes"),
    pidgeonBytes: ContractLimits.get("runtime.pidgeon.bytes"),
    attioBytes: ContractLimits.get("runtime.attio.bytes"),
    imapBytes: ContractLimits.get("runtime.imap.bytes"),
    githubBytes: ContractLimits.get("runtime.github.bytes"),
    modelIngress: ContractLimits.get("models.ingress.bytes"),
    modelsInFlight: ContractLimits.get("models.calls.inFlight"),
    modelCalls: ContractLimits.get("models.calls.perAction"),
    modelCutoff: ContractLimits.get("models.cutoff")
  });
  /**
   * Counts one of an action's model call attempts, refused ones included, and says whether it is
   * past `models.calls.perAction`.
   */
  const countAttempt = (capability: InvocationCapabilities.Capability) =>
    ++capability.counters.modelCalls > limits.modelCalls;
  // Each refused call gets its own: the host keeps refusals by identity, so two calls sharing
  // one would leave the second's operation unrecorded.
  const attemptsRefusal = (): RuntimeFailure => ({
    ok: false,
    source: "patchy",
    error: "This action made the model calls it may, so nothing was sent.",
    ...limitRefusal("models.calls.perAction", limits.modelCalls),
    details: { sent: false }
  });
  const placesRefusal = (): RuntimeFailure => ({
    ok: false,
    source: "patchy",
    error: "This action has the model calls running it may, so nothing was sent.",
    ...limitRefusal("models.calls.inFlight", limits.modelsInFlight, 1)
  });
  const wide = yield* Effect.serviceOption(WideEvents.WideEvents);
  /** What one callback did, which its model call's record and refusal follow. */
  interface Call {
    capability?: InvocationCapabilities.Capability;
    /** The handler was given the call; before that, nothing was sent. */
    started: boolean;
    /**
     * A model call's refusal as prepared, with the status and operation it is stored under,
     * carried unchanged through byte charging: `callback` stores the final one once, as the
     * guest receives it. Only a new reply, such as the byte limit's, takes new ones.
     */
    refusal?: GuestProtocol.CallbackReply;
    status?: number;
    operation?: string;
  }
  const respond = Effect.fn("CallbackGateway.respond")(function* (
    token: string,
    attempt: InvocationCapabilities.AttemptIdentity,
    input: GuestProtocol.Callback,
    wire: Wire | undefined,
    call: Call
  ): Effect.fn.Return<GuestProtocol.CallbackReply> {
    const transportCharged = wire !== undefined;
    // Classified first: a model call whose attempt is fenced after the listener read it still
    // says nothing was sent.
    const modelCall = isModelCall(input.op);
    const resolved = yield* Effect.result(capabilities.resolve(token, attempt));
    if (resolved._tag === "Failure")
      return modelCall ? unsent(resolved.failure.failure) : resolved.failure.failure;
    const capability = resolved.success;
    call.capability = capability;
    // An integration's refusal is recorded with its operation, so a handler that relays it keeps
    // that integration's details. The record stays with the host: published guests decode
    // replies strictly and predate the field. Only actions use integrations, and actions never
    // nest, so no guest needs it.
    let integration: string | undefined;
    const remember = (
      given: GuestProtocol.CallbackReply,
      status: number
    ): GuestProtocol.CallbackReply => {
      // A model call refused before its handler ran says nothing was sent, recorded as it is said.
      const reply = modelCall && !call.started ? unsent(given) : given;
      if (reply.ok || reply.source !== "patchy") return reply;
      // A model call's refusal may yet be replaced by the call tree's byte limit, so it is stored
      // once, by `callback`, when the reply the guest receives is known.
      if (modelCall) {
        // The journal path hands its prepared refusal back as a result, which comes here again
        // with the default status: the one prepared keeps its own.
        if (call.refusal === reply) return reply;
        const { operation, ...failure } = reply;
        const given = operation === undefined ? reply : failure;
        call.refusal = given;
        call.status = status;
        call.operation = operation ?? integration;
        return given;
      }
      // The same refusal can pass twice; only a copy that names an operation is new.
      if (reply.operation === undefined)
        return capabilities.rememberRefusal(capability, reply, status, integration);
      const { operation, ...failure } = reply;
      return capabilities.rememberRefusal(capability, failure, status, operation);
    };
    if (!transportCharged) {
      // A model call's refusal is remembered once, as it is given, marked unsent.
      const refusal = capabilities.chargeCallback(capability, { stored: !modelCall });
      if (refusal !== undefined) return modelCall ? remember(refusal, 429) : refusal;
    }
    const decoded = yield* Effect.result(decodeCallback(input));
    if (decoded._tag === "Failure")
      return remember(refused("invalid_request", "Malformed callback."), 400);
    const request = decoded.success;
    // Record the canonical owner before kind, live-viewer or resource access checks.
    if (capability.kind === "query" && capability.onDependency !== undefined) {
      const { binding } = capability;
      if (request.op.startsWith("tables.") && typeof request.args.table === "string")
        capability.onDependency(`table:${binding.patchId}:${request.args.table}`);
      else if (request.op.startsWith("files.") && typeof request.args.store === "string")
        capability.onDependency(`store:${binding.patchId}:${request.args.store}`);
      else if (Object.hasOwn(members, request.op))
        capability.onDependency(`members:${binding.companyId}`);
      else if (request.op.startsWith("shared.") && typeof request.args.alias === "string") {
        const declaration = Object.hasOwn(binding.manifest.uses, request.args.alias)
          ? binding.manifest.uses[request.args.alias]
          : undefined;
        if (declaration?.kind === "sharedTable") {
          capability.onDependency(`table:${declaration.patchId}:${declaration.table}`);
          capability.onDependency(`patch:${declaration.patchId}`);
          capability.onDependency(`members:${binding.companyId}`);
        } else if (declaration?.kind === "sharedStore") {
          capability.onDependency(`store:${declaration.patchId}:${declaration.store}`);
          capability.onDependency(`patch:${declaration.patchId}`);
          capability.onDependency(`members:${binding.companyId}`);
        }
      }
    }
    if (request.op === "log" || request.op === "server.call" || Object.hasOwn(handlers, request.op))
      capability.counters.operations.add(request.op);
    if (request.body !== undefined)
      capability.counters.peakFileBytes = Math.max(
        capability.counters.peakFileBytes,
        request.body.bytes.byteLength
      );
    const requestBytes = transportCharged
      ? 0
      : Buffer.byteLength(encodeJson({ op: request.op, args: request.args })) +
        (request.body?.bytes.byteLength ?? 0);
    if (request.body !== undefined && request.body.bytes.byteLength > limits.fileBytes)
      return remember(bounded("tier2.callbacks.fileBytes", limits.fileBytes), 413);
    const bytesRefusal = capabilities.chargeBytes(capability, requestBytes, {
      stored: !modelCall
    });
    if (bytesRefusal !== undefined) return modelCall ? remember(bytesRefusal, 429) : bytesRefusal;
    if (!allowed(capability.kind, request.op))
      return remember(
        refused("access_denied", "The handler kind cannot use this callback operation."),
        403
      );
    if (capability.readOnly && writes(request.op))
      return remember(refused("access_denied", "A read-only action cannot write."), 403);
    const operation = Object.hasOwn(handlers, request.op) ? handlers[request.op] : undefined;
    if (request.op !== "log" && request.op !== "server.call" && operation === undefined)
      return remember(refused("invalid_request", "Unknown callback operation."), 400);
    if (operation?.kind === "integration") integration = request.op;
    if (capability.kind === "query" && operation?.transport !== undefined)
      return remember(refused("access_denied", "Queries cannot transfer file bytes."), 403);
    // A model call's own bounds, before anything is queued for it: its arguments and the
    // action's attempts across every role alias, refused ones included. The four it may have
    // running are a place its work takes as it is handed off, below. The patch's client holds the
    // rest, so a refusal here means a client past its contract.
    const model = isModelCall(request.op);
    // A model call from an execution task must carry the task's mark for it. One that arrives
    // without came through a task of an older release, whose proxy holds no model permit and whose
    // loader can't read every reply a model call gets, so it is refused in words that loader reads,
    // nothing sent; the task is replaced as Patchy updates. A mark naming another operation is a
    // fault in the task.
    if (wire !== undefined && wire.modelCall !== (model ? request.op : undefined))
      return model && wire.modelCall === undefined
        ? remember(
            {
              ok: false,
              source: "patchy",
              code: "source_unavailable",
              error:
                "This patch runs on an execution task from an older release, which can't call models, so nothing was sent. Try again shortly.",
              details: { sent: false, reason: "execution" }
            },
            503
          )
        : remember(refused("invalid_request", "Malformed callback."), 400);
    if (model) {
      if (
        Buffer.byteLength(encodeJson({ op: request.op, args: request.args })) > limits.modelIngress
      )
        return remember(
          {
            ok: false,
            source: "patchy",
            error: "The model call exceeds models.ingress.bytes, so nothing was sent.",
            ...limitRefusal("models.ingress.bytes", limits.modelIngress),
            details: { sent: false }
          },
          413
        );
      // A call from an execution task was counted as the listener admitted it; one from in
      // process is counted here.
      if (wire === undefined && countAttempt(capability)) return remember(attemptsRefusal(), 429);
    }
    // Integration arguments keep the caps they have on tier 1; nothing past them is sent.
    const argsLimitId = runtimeBodyLimitId(request.op);
    if (
      argsLimitId === "runtime.postgres.bytes" ||
      argsLimitId === "runtime.posthog.bytes" ||
      argsLimitId === "runtime.pidgeon.bytes" ||
      argsLimitId === "runtime.attio.bytes" ||
      argsLimitId === "runtime.imap.bytes" ||
      argsLimitId === "runtime.github.bytes"
    ) {
      const maxBytes =
        argsLimitId === "runtime.postgres.bytes"
          ? limits.postgresBytes
          : argsLimitId === "runtime.posthog.bytes"
            ? limits.posthogBytes
            : argsLimitId === "runtime.pidgeon.bytes"
              ? limits.pidgeonBytes
              : argsLimitId === "runtime.attio.bytes"
                ? limits.attioBytes
                : argsLimitId === "runtime.imap.bytes"
                  ? limits.imapBytes
                  : limits.githubBytes;
      if (Buffer.byteLength(encodeJson({ op: request.op, args: request.args })) > maxBytes)
        return remember(bounded(argsLimitId, maxBytes), 413);
    }
    const run = Effect.gen(function* (): Effect.fn.Return<
      GuestProtocol.CallbackReply,
      Runtime.RuntimeError | InvocationCapabilities.CapabilityRefused
    > {
      if (request.op === "server.call") {
        if (request.body !== undefined || capability.run === undefined)
          return remember(refused("access_denied", "Nested handlers are unavailable."), 403);
        return yield* capability.run(request.args);
      }
      if (request.op === "log") {
        if (request.body !== undefined)
          return remember(refused("invalid_request", "Log callbacks require JSON."), 400);
        const line = yield* decodeLog(request.args).pipe(
          Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
        );
        const bytes = Buffer.byteLength(encodeJson(line));
        capability.counters.peakLogBytes = Math.max(
          capability.counters.peakLogBytes,
          capability.counters.logBytes + bytes
        );
        if (capability.counters.logBytes + bytes > limits.logBytes)
          return remember(bounded("tier2.log.bytes", limits.logBytes), 429);
        capability.counters.logBytes += bytes;
        capability.logs.push(line);
        return { ok: true, value: null };
      }
      const handler = operation!;
      // An effect the action's outcome depends on: a write, or an integration call that may
      // change what it reaches, interrupted, leaves the action's outcome unknown. A model call
      // changes nothing in Patchy or the company's systems; how it ended, and whether it was sent
      // and may be charged, is its own, on its attempt record and journal row. Left open when its
      // action ends, it is closed with the action and leaves the action's outcome as it was.
      const perform = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        handler.kind === "read" || capability.kind === "mutation" || modelCall
          ? effect
          : capabilities.performEffect(capability, effect);
      const now = yield* Clock.currentTimeMillis;
      // A model call takes what's left of its action; every other integration call 15 seconds.
      const deadlineMs = Math.max(
        0,
        Math.min(
          capability.attempt.deadline - now,
          handler.kind === "integration" && handler.fence !== "action"
            ? limits.integrationDeadline
            : handler.kind === "mutation"
              ? limits.mutationDeadline
              : Infinity
        )
      );
      // A model call's dispatch, which its source marks as the request reaches the transport.
      const dispatch: NonNullable<Binding.Binding["Service"]["modelDispatch"]> = { sent: false };
      const effectivePrincipal = viewerAuthority(request.op)
        ? capability.binding.identity!.user.id
        : "patch";
      let binding = Binding.Binding.of({
        ...capability.binding,
        effectivePrincipal,
        invocationId: attempt.invocationId,
        correlationId: yield* cryptography.internalId("call"),
        ...(handler.kind === "read" ? {} : { deadline: now + deadlineMs }),
        ...(handler.fence === "action" && capability.modelPool !== undefined
          ? { modelPool: capability.modelPool }
          : {}),
        ...(modelCall ? { modelDispatch: dispatch } : {})
      });
      /**
       * The handler's work, marking the call started as it is entered: past every check, the
       * effect's own included, so a call fenced before it still reads as unsent.
       */
      const entered = <A, E, R>(work: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          call.started = true;
          return work;
        });
      const execute = Effect.gen(function* (): Effect.fn.Return<
        GuestProtocol.CallbackReply,
        Runtime.RuntimeError | InvocationCapabilities.CapabilityRefused
      > {
        if (viewerAuthority(request.op)) {
          // A model call's door is asked within its cut-off, as the rest of the call is: what is
          // left is measured as the door is entered, and nothing is left refuses at once.
          const cutoff = () =>
            Effect.fail(new Runtime.Timeout({ deadlineMs, limitId: "models.cutoff" }));
          const identity = yield* handler.fence === "action"
            ? Effect.flatMap(Clock.currentTimeMillis, (entered) => {
                const left = capability.attempt.deadline - limits.modelCutoff - entered;
                return left <= 0
                  ? cutoff()
                  : capability.binding.reauthorize.pipe(
                      Effect.timeoutOrElse({ duration: left, orElse: cutoff })
                    );
              })
            : capability.binding.reauthorize;
          if (
            identity.company.id !== binding.companyId ||
            identity.user.id !== capability.binding.identity?.user.id
          )
            return yield* new Runtime.AccessDenied({});
          binding = { ...binding, identity };
        }
        // Reauthorization may have waited past return or deadline.
        yield* capabilities.resolve(token, attempt);
        if (handler.transport === "bytes-put") {
          const args =
            request.body === undefined
              ? request.op === "files.put"
                ? yield* decodeAdoption(request.args).pipe(
                    Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
                  )
                : yield* new Runtime.InvalidRequest({})
              : { ...request.args, contentType: request.body.contentType };
          const value = yield* perform(
            entered(
              handler
                .run(args, request.body?.bytes)
                .pipe(Effect.provideService(Binding.Binding, binding))
            )
          );
          return {
            ok: true,
            value: yield* decodeJson(value).pipe(
              Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
            )
          };
        }
        if (request.body !== undefined) return yield* new Runtime.InvalidRequest({});
        if (handler.transport === "bytes-get") {
          const body = yield* perform(
            entered(handler.run(request.args).pipe(Effect.provideService(Binding.Binding, binding)))
          );
          capability.counters.peakFileBytes = Math.max(
            capability.counters.peakFileBytes,
            body.bytes.byteLength
          );
          if (body.bytes.byteLength > limits.fileBytes)
            return remember(bounded("tier2.callbacks.fileBytes", limits.fileBytes), 413);
          return { ok: true, body };
        }
        const value = yield* perform(
          entered(handler.run(request.args).pipe(Effect.provideService(Binding.Binding, binding)))
        );
        return {
          ok: true,
          value: yield* decodeJson(value).pipe(
            Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
          )
        };
      });
      const withDeadline =
        handler.kind === "read"
          ? execute
          : execute.pipe(
              Effect.timeoutOrElse({
                duration: deadlineMs,
                orElse: () =>
                  Effect.fail(
                    new Runtime.Timeout({
                      deadlineMs,
                      limitId:
                        handler.fence === "action"
                          ? "tier2.action.deadline"
                          : handler.kind === "integration"
                            ? "integration.deadline"
                            : "runtime.mutation.deadline"
                    })
                  )
              })
            );
      if (handler.kind === "read") return yield* withDeadline;
      yield* log
        .begin({
          companyId: binding.companyId,
          patchId: binding.patchId,
          versionId: binding.versionId,
          userId: effectivePrincipal === "patch" ? null : effectivePrincipal,
          effectivePrincipal,
          invocationId: attempt.invocationId,
          // An agent's call came through its person's agent connection, never their session.
          ...(binding.agent === undefined
            ? { credentialKind: "session" as const }
            : { credentialKind: "agent" as const, agent: binding.agent }),
          op: request.op,
          resource: handler.resource?.(request.args) ?? null,
          connectionId: handler.connectionId?.(request.args, binding) ?? null,
          ...(handler.sql === undefined ? {} : { sql: handler.sql(request.args) }),
          correlationId: binding.correlationId,
          deadlineMs
        })
        .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* Effect.exit(restore(withDeadline));
          const failure = Exit.isFailure(result)
            ? Cause.findErrorOption(result.cause)
            : Option.none();
          const reply = Exit.isSuccess(result) ? result.value : undefined;
          if (Exit.isFailure(result)) capability.mutation.value?.abort(result.cause);
          // A model call refused before its handler ran, one that says it sent nothing, or one
          // ended before its request reached the transport, such as while it waited at the host,
          // has a known outcome: it failed, and no provider was asked.
          const unsent =
            modelCall &&
            (!call.started ||
              (Option.isSome(failure) &&
                "details" in failure.value &&
                failure.value.details?.sent === false) ||
              (Exit.isFailure(result) && Option.isNone(failure) && !dispatch.sent));
          // A model call sent and then cut off with no answer is the design's lost reply: bytes
          // left, and whether the provider acted on them is unknown.
          const lost =
            modelCall &&
            Option.isSome(failure) &&
            "details" in failure.value &&
            failure.value.details?.sent === true &&
            failure.value.details.reason === "unreachable";
          // An unsent model call interrupted because its action ended was told `access_denied`.
          const fenced =
            unsent &&
            Option.isNone(failure) &&
            Exit.isFailure(result) &&
            Cause.hasInterrupts(result.cause) &&
            (yield* Effect.result(capabilities.resolve(token, attempt)))._tag === "Failure";
          const uncertain =
            lost ||
            (!unsent &&
              Exit.isFailure(result) &&
              (Cause.hasInterrupts(result.cause) ||
                Cause.hasDies(result.cause) ||
                (Option.isSome(failure) &&
                  !isCapabilityRefused(failure.value) &&
                  (failure.value.code === "unknown_outcome" || failure.value.code === "timeout"))));
          const cleanupDeadline =
            Math.min(now + deadlineMs, capability.attempt.deadline) + limits.cleanup;
          const remaining = Math.max(0, cleanupDeadline - (yield* Clock.currentTimeMillis));
          if (remaining === 0)
            return yield* new CallbackJournalTimeout({
              correlationId: binding.correlationId,
              deadline: cleanupDeadline
            });
          const journal = yield* log
            .finish({
              correlationId: binding.correlationId,
              outcome: uncertain ? "unknown" : reply?.ok === true ? "success" : "failure",
              outcomeCode: uncertain
                ? "unknown_outcome"
                : reply !== undefined && !reply.ok
                  ? reply.code
                  : Option.isSome(failure)
                    ? isCapabilityRefused(failure.value)
                      ? "access_denied"
                      : failure.value.code
                    : reply?.ok
                      ? null
                      : fenced
                        ? "access_denied"
                        : "source_unavailable",
              durationMs: (yield* Clock.currentTimeMillis) - now,
              rowCount:
                reply?.ok && "value" in reply ? (handler.rowCount?.(reply.value) ?? null) : null,
              bytes: reply?.ok && "value" in reply ? (handler.bytes?.(reply.value) ?? null) : null,
              // A model call keeps the model it was for and what its provider counted, answered
              // or refused, as the call noted them; never what was sent or what came back.
              ...(modelCall
                ? {
                    model: dispatch.model ?? null,
                    inputTokens: dispatch.usage?.inputTokens ?? null,
                    outputTokens: dispatch.usage?.outputTokens ?? null
                  }
                : {})
            })
            .pipe(Effect.interruptible, Effect.forkDetach);
          // Await only the fiber handle: a stuck SQL finalizer must not extend cleanup.
          const recorded = yield* Fiber.await(journal).pipe(Effect.timeoutOption(remaining));
          if (Option.isNone(recorded)) {
            journal.interruptUnsafe();
            return yield* new CallbackJournalTimeout({
              correlationId: binding.correlationId,
              deadline: cleanupDeadline
            });
          }
          yield* recorded.value.pipe(
            Effect.mapError(
              (cause) => new Runtime.UnknownOutcome({ cause, correlationId: binding.correlationId })
            )
          );
          if (Exit.isFailure(result)) {
            // A refusal relayed from elsewhere keeps the row it names: `patchy dev` journals
            // nothing locally, and its live reads are logged on the instance.
            if (Option.isSome(failure) && !isCapabilityRefused(failure.value))
              return remember(
                { correlationId: binding.correlationId, ...Runtime.toFailure(failure.value) },
                failure.value.status
              );
            return yield* Effect.failCause(result.cause);
          }
          return result.value;
        })
      );
    });
    const operationRun =
      capability.kind === "query" && request.op !== "log"
        ? capability.snapshot.value === undefined
          ? Effect.fail(new Runtime.InvocationUnavailable())
          : capability.snapshot.value.run(run)
        : capability.kind === "mutation"
          ? capability.mutation.value === undefined
            ? Effect.fail(new Runtime.InvocationUnavailable())
            : capability.mutation.value
                .run(run)
                .pipe(
                  Effect.mapError((cause) =>
                    isCapabilityRefused(cause) || "code" in cause
                      ? cause
                      : new Runtime.SourceUnavailable({ cause })
                  )
                )
          : run;
    // A model call holds one of the action's places for running calls from the moment its work
    // is handed off until that work's fiber exits, not until the page's request stops waiting.
    // One the listener took before reading the call is handed off as it is.
    const place = wire?.place;
    const result = yield* Effect.exit(
      capabilities.execute(
        capability,
        operationRun,
        !model
          ? undefined
          : place !== undefined
            ? { take: place.handOff, give: place.give }
            : {
                take: () => {
                  if (capability.counters.modelsInFlight >= limits.modelsInFlight) return false;
                  capability.counters.modelsInFlight++;
                  return true;
                },
                give: () => {
                  capability.counters.modelsInFlight--;
                }
              }
      )
    );
    let reply: GuestProtocol.CallbackReply;
    let status = 200;
    if (Exit.isSuccess(result)) reply = result.value;
    else {
      const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
      if (error !== undefined && isHoldRefused(error))
        return remember(
          {
            ok: false,
            source: "patchy",
            error: "This action has the model calls running it may, so nothing was sent.",
            ...limitRefusal("models.calls.inFlight", limits.modelsInFlight, 1)
          },
          429
        );
      if (error !== undefined) {
        status = isCapabilityRefused(error) ? 403 : error.status;
        reply = isCapabilityRefused(error) ? error.failure : Runtime.toFailure(error);
      } else {
        const live = yield* Effect.result(capabilities.resolve(token, attempt));
        status = live._tag === "Failure" ? 403 : 503;
        reply =
          live._tag === "Failure"
            ? live.failure.failure
            : refused("source_unavailable", "The callback could not complete.");
      }
    }
    const responseBytes =
      reply.ok && "body" in reply
        ? reply.body.bytes.byteLength
        : Buffer.byteLength(encodeJson(reply));
    // A model call that reached its handler has an outcome a provider may have charged for, so
    // its reply is counted against the call tree's bytes but never replaced by that limit.
    const responseRefusal = capabilities.chargeBytes(capability, responseBytes, {
      counted: modelCall && call.started,
      stored: !modelCall
    });
    // A model call's final refusal, whatever produced it, says nothing was sent before it is
    // stored for relaying.
    if (responseRefusal !== undefined)
      return modelCall ? remember(responseRefusal, 429) : responseRefusal;
    return remember(reply, status);
  });
  const callback = Effect.fn("CallbackGateway.callback")(function* (
    token: string,
    attempt: InvocationCapabilities.AttemptIdentity,
    input: GuestProtocol.Callback,
    wire?: Wire
  ): Effect.fn.Return<GuestProtocol.CallbackReply> {
    const call: Call = { started: false };
    const reply = yield* respond(token, attempt, input, wire, call);
    const capability = call.capability;
    // A model call's one stored refusal is the reply the guest receives, so a handler that
    // relays it is matched with its status and operation.
    if (isModelCall(input.op) && capability !== undefined && !reply.ok && reply.source === "patchy")
      capabilities.rememberRefusal(capability, reply, call.status ?? 503, call.operation);
    // A model call refused before its handler ran is still an attempt the host saw: one record.
    if (!isModelCall(input.op) || reply.ok || call.started || capability === undefined)
      return reply;
    yield* recordUnsent(capability, input.op, input.args?.connection, reply);
    return reply;
  });
  /** The record of a model call refused before its handler ran: nothing was sent. */
  const recordUnsent = (
    capability: InvocationCapabilities.Capability,
    op: string,
    connection: unknown,
    reply: GuestProtocol.CallbackReply
  ) => {
    if (Option.isNone(wide) || reply.ok) return Effect.void;
    const { binding } = capability;
    const declared =
      typeof connection === "string" && Object.hasOwn(binding.manifest.uses, connection)
        ? binding.manifest.uses[connection]
        : undefined;
    return capability.observe(
      wide.value.withEvent(
        {
          type: "model",
          companyId: binding.companyId,
          patchId: binding.patchId,
          versionId: binding.versionId,
          door: "published",
          modelKind: op === "models.decide" ? "decision" : "text",
          sent: false,
          outcome: "failure",
          ...(reply.source === "patchy" ? { code: reply.code } : {}),
          ...(declared?.kind === "models" ? { roleId: declared.id } : {}),
          ...(binding.identity === null ? {} : { viewerId: binding.identity.user.id })
        },
        Effect.void
      )
    );
  };
  const modelPlace = (capability: InvocationCapabilities.Capability): ModelPlace | undefined => {
    if (capability.counters.modelsInFlight >= limits.modelsInFlight) return undefined;
    capability.counters.modelsInFlight++;
    let given = false;
    let handedOff = false;
    const give = () => {
      if (given) return;
      given = true;
      capability.counters.modelsInFlight--;
    };
    return {
      handOff: () => {
        handedOff = true;
        return true;
      },
      give,
      release: () => {
        if (!handedOff) give();
      }
    };
  };
  const refuseModelCall = Effect.fn("CallbackGateway.refuseModelCall")(function* (
    capability: InvocationCapabilities.Capability,
    operation: string,
    failure: RuntimeFailure,
    status: number
  ): Effect.fn.Return<GuestProtocol.CallbackReply> {
    const given = unsent(failure);
    if (!given.ok && given.source === "patchy")
      capabilities.rememberRefusal(capability, given, status, operation);
    yield* recordUnsent(capability, operation, undefined, given);
    return given;
  });
  const admitModelCall = Effect.fn("CallbackGateway.admitModelCall")(function* (
    capability: InvocationCapabilities.Capability,
    operation: string
  ): Effect.fn.Return<ModelAdmission> {
    if (countAttempt(capability))
      return { refused: yield* refuseModelCall(capability, operation, attemptsRefusal(), 429) };
    const place = modelPlace(capability);
    if (place === undefined)
      return { refused: yield* refuseModelCall(capability, operation, placesRefusal(), 429) };
    return { place };
  });
  return CallbackGateway.of({ callback, admitModelCall, refuseModelCall });
});

export const layer = (handlers: Readonly<Record<string, Runtime.Handler>>) =>
  Layer.effect(CallbackGateway, make(handlers));
