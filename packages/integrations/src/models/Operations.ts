/**
 * The two calls patch code makes on a model role, `models.decide` and `models.generate`. Only an
 * action reaches them: the callback gateway refuses a query and a mutation, and a page's call is
 * refused `server_required` before any handler runs. A read-only action may call a model.
 * `patchy dev` makes the same calls for real through the instance's dev door (ADR-0013), which
 * hands them here as its machine token's person, and an admin's test call on the Models page makes
 * one as that admin.
 *
 * Each call is checked twice against one read of the role, its provider and its builder's
 * authority: the patch's current owner for a published call, the token's person for a dev one,
 * and for a test call whether its admin is still an active admin of the company.
 * First, before it takes any capacity: the alias declares a role, the role and its provider are
 * connected, the builder may build with it, it is of the call's kind and admits the caller, and
 * the arguments are ones Patchy can send. Then it takes what its door admits it by, the model pool
 * for a published action, the person's day for a dev call or the company's minute for a test call,
 * and waits in the host's admission
 * queue. Once the request is prepared, the final check asks the caller's door again, then reads
 * everything once more from one snapshot: the same provider, model and credential revision, both
 * still connected, the builder still allowed, the guest policy for the viewer as the door now
 * answers, and the provider's key from that read, which is the key sent. A mismatch sends nothing:
 * a remap or a replaced key answers `source_unavailable` with reason `connection_changed`, a pause
 * or lost access its own refusal. A change that lands after that read may still see the request
 * sent.
 *
 * Every refusal says in `details.sent` whether a request reached the transport. Every attempt the
 * host sees is one `model` event of its door, owned to its settlement apart from the request
 * that made it: the role, provider record and type, model, kind, outcome, whether a request was
 * sent, timing and tokens. Never the instructions, the input or the answer. The pool move's
 * limits land on the action's own event.
 */
import {
  ModelsDecide,
  ModelsDecided,
  ModelsGenerate,
  ModelsGenerated,
  type DevModelCall,
  type HandlerSchema,
  type ModelRoleKind,
  type ModelsDecideArgs,
  type ModelsGenerateArgs,
  type ModelUsage
} from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { registry } from "@patchy/limits/registry";
import { Binding, Runtime } from "@patchy/runtime/core";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ConnectionStore from "../ConnectionStore.js";
import { ViewerRefusal } from "../definition.js";
import * as Admission from "./Admission.js";
import * as Counts from "./Counts.js";
import * as Errors from "./Errors.js";
import * as Source from "./Source.js";

const FLOOR_MS = registry["models.send.floor"].default;
const CUTOFF_MS = registry["models.cutoff"].default;
const ACTION_MS = registry["tier2.action.deadline"].default;

const isAccessDenied = Schema.is(Runtime.AccessDenied);
const isInvalidRequest = Schema.is(Errors.InvalidRequest);
const isRefused = Schema.is(Errors.Refused);
const isViewerRefusal = Schema.is(ViewerRefusal);
const strict = { onExcessProperty: "error" } as const;
const decodeDecide = Schema.decodeUnknownEffect(ModelsDecide, strict);
const decodeGenerate = Schema.decodeUnknownEffect(ModelsGenerate, strict);
const encodeDecided = Schema.encodeEffect(ModelsDecided);
const encodeGenerated = Schema.encodeEffect(ModelsGenerated);

type Op = "decide" | "generate";
const kindOf: { readonly [K in Op]: ModelRoleKind } = { decide: "decision", generate: "text" };

/**
 * Who a call is checked as and what it may wait for, as its door gives them: a published action's
 * binding, or the machine token `patchy dev` called with.
 */
export interface Caller {
  readonly companyId: string;
  readonly builder: ConnectionStore.ModelBuilder;
  /** The caller is the patch's guest, by the door's first answer. */
  readonly guest: boolean;
  /**
   * The caller named the role itself, as `patchy dev`'s builder does, rather than a loaded
   * version: a role they may not build with refuses before anything else about it shows, so it
   * reads as a missing one.
   */
  readonly authorityFirst: boolean;
  /** The caller's door asked again in the final check: whether they are a guest now, or why not. */
  readonly reauthorize: Effect.Effect<{ readonly guest: boolean }, Runtime.RuntimeError>;
  /** What the call takes once its first check passes and before any capacity; its refusal sends nothing. */
  readonly admit: Effect.Effect<void, Runtime.RuntimeError>;
  /** When the call's time ends, in epoch milliseconds. */
  readonly deadline: number;
  /**
   * The target its door showed and the caller confirmed, as a test call's dialog does: compared
   * with the first check's read before the call takes anything, so a remap or a replaced key
   * since sends nothing and answers `connection_changed`.
   */
  readonly confirmed?: {
    readonly providerId: string;
    readonly model: string;
    readonly credentialRevision: number;
  };
  /**
   * The call counts on its role only once `admit` lets it in, as a door whose row in recent calls
   * begins there, as a test call's does: a count follows the row. Otherwise it counts from its
   * first read, under a row its door began before.
   */
  readonly countsOnceAdmitted?: true;
}

/** The role, its provider and the builder's authority as one read found them; refusals mapped. */
const read = (
  caller: Caller,
  declared: { readonly id: string; readonly handle: string },
  key: boolean
) =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore.ConnectionStore;
    return yield* store
      .modelCall({ companyId: caller.companyId, roleId: declared.id, key, ...caller.builder })
      .pipe(
        Effect.catchTags({
          ConnectionNotFound: (cause) => Effect.fail(new Runtime.AccessDenied({ cause })),
          ModelsUnavailable: (cause) => Effect.fail(new Runtime.AccessDenied({ cause }))
        }),
        Effect.mapError((error) =>
          isAccessDenied(error) ? error : new Runtime.SourceUnavailable({ cause: error })
        )
      );
  });

/**
 * Why a call can't go to the role as read, or nothing: gone or paused refuses as any connection
 * does, a provider this release doesn't know is unavailable, then the builder's authority, the
 * call's kind and the guest policy for `guest`, the viewer as the door last answered. A caller
 * who named the role itself is refused for authority before the provider shows.
 */
const refusalOf = (
  found: ConnectionStore.ModelRead,
  declared: { readonly handle: string },
  op: Op,
  guest: boolean,
  authorityFirst: boolean
): Runtime.RuntimeError | undefined => {
  const { role, provider } = found;
  if (role.handle !== declared.handle || role.status !== "connected")
    return new Runtime.AccessDenied({});
  if (authorityFirst && !found.builderCanUse) return new Runtime.AccessDenied({});
  if (role.role.provider === null || provider === undefined)
    return new Errors.Unavailable({ reason: "provider", sent: false });
  if (provider.status !== "connected" || !found.builderCanUse) return new Runtime.AccessDenied({});
  if (role.role.kind !== kindOf[op])
    return new Errors.InvalidRequest({ reason: "kind", sent: false, kind: role.role.kind });
  if (guest && role.blockGuests) return new Runtime.AccessDenied({});
  return undefined;
};

/** The viewer as the door answers now, the same person in the same company, or its refusal. */
const reauthorized = (binding: Binding.Binding["Service"]) =>
  binding.reauthorize.pipe(
    Effect.mapError((error) =>
      isViewerRefusal(error) ? error : new Runtime.SourceUnavailable({ cause: error })
    ),
    Effect.flatMap((viewer) =>
      viewer.user.id === binding.identity?.user.id && viewer.company.id === binding.companyId
        ? Effect.succeed(viewer)
        : Effect.fail(new Runtime.AccessDenied({}))
    )
  );

/** The usage a refusal kept, for the attempt record. */
const usageOf = (error: unknown) =>
  Predicate.isObject(error) && "usage" in error && Predicate.isObject(error.usage)
    ? (error.usage as ModelUsage)
    : undefined;

/** The provider request a call makes once both checks pass, on the role's model. */
type Send<A> = <E>(
  source: Source.Source["Service"],
  target: Source.Target,
  dispatch: Source.Dispatch<E>
) => Effect.Effect<A, Errors.CallError | E>;

/** What a call sends: a typed output to check before anything is queued, and its request. */
interface Plan<A> {
  readonly output?: HandlerSchema;
  readonly send: Send<A>;
}

/** Each operation's plan from its arguments. The source reads only the call's own fields. */
const plans: {
  readonly decide: (input: typeof ModelsDecideArgs.Type) => Plan<ModelsDecided>;
  readonly generate: (input: typeof ModelsGenerateArgs.Type) => Plan<ModelsGenerated>;
} = {
  decide: (input) => ({
    send: (source, target, dispatch) => source.decide(target, input, dispatch)
  }),
  generate: (input) => ({
    ...(input.output === undefined ? {} : { output: input.output }),
    send: (source, target, dispatch) => source.generate(target, input, dispatch)
  })
};

/**
 * One call to a role `declared` names, as `caller`: both checks, the caller's admit, the host's
 * queue and one provider request until `caller.deadline`.
 */
const call = <A extends { readonly usage: ModelUsage }>(
  op: Op,
  declared: { readonly id: string; readonly handle: string },
  caller: Caller,
  output: HandlerSchema | undefined,
  attempt: Source.Attempt,
  send: Send<A>
) =>
  Effect.gen(function* () {
    yield* WideEvents.enrich({ roleId: declared.id });
    // The first check, before the call takes any capacity.
    const first = yield* read(caller, declared, false);
    // A dev builder's key that stopped working answers first, whatever else is the case.
    if (first.credential === false) return yield* new Errors.DevKeyRefused();
    // The role as read, under the handle the call named, which its caller may build with: what
    // a dev call is counted against, a paused one's refusal included. A published call already
    // is, by its declaration. A dev call naming another connection, a deleted role, another
    // handle or a role outside its caller's audience counts nothing. One whose row begins at its
    // admission, a test call, counts once admitted.
    const counted =
      first.role.handle === declared.handle && first.builderCanUse ? first.role.id : undefined;
    if (counted !== undefined && caller.countsOnceAdmitted !== true) attempt.roleId = counted;
    const refused = refusalOf(first, declared, op, caller.guest, caller.authorityFirst);
    if (refused !== undefined) return yield* Effect.fail(refused);
    const provider = first.provider!;
    // What its door showed must be what it would send, before it takes anything.
    if (
      caller.confirmed !== undefined &&
      (caller.confirmed.providerId !== provider.id ||
        caller.confirmed.model !== first.role.role.model ||
        caller.confirmed.credentialRevision !== provider.credentialRevision)
    )
      return yield* new Errors.Unavailable({ reason: "connection_changed", sent: false });
    attempt.model = first.role.role.model;
    attempt.provider = { integration: provider.integration, handle: provider.handle };
    yield* WideEvents.enrich({
      providerId: provider.id,
      provider: provider.integration,
      model: first.role.role.model
    });
    const checked = output === undefined ? undefined : Source.outputSchema(output);
    if (isInvalidRequest(checked)) return yield* checked;
    // Too little time left to be sent takes nothing: no pool place, no day's call, no queue, and
    // the key stays sealed.
    const left = caller.deadline - (yield* Clock.currentTimeMillis);
    if (left < FLOOR_MS)
      return yield* new Errors.Timeout({ sent: false, milliseconds: Math.max(0, left) });
    yield* caller.admit;
    if (counted !== undefined && caller.countsOnceAdmitted === true) attempt.roleId = counted;
    const store = yield* ConnectionStore.ConnectionStore;
    const source = yield* Source.Source;
    const admission = yield* Admission.Admission;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const admitted = yield* admission.acquire(provider.id, caller.deadline - FLOOR_MS);
        yield* WideEvents.enrich({ admissionWaitMs: admitted.waitedMs });
        // The final check: the door first, then one read of everything, whose key is sent.
        const beforeSend = Effect.gen(function* () {
          const now = yield* caller.reauthorize;
          const found = yield* read(caller, declared, true);
          // A dev builder's key that stopped working answers first, whatever else changed.
          if (found.credential === false) return yield* new Errors.DevKeyRefused();
          if (
            found.provider?.id !== provider.id ||
            found.role.role.providerId !== provider.id ||
            found.role.role.model !== first.role.role.model ||
            found.provider.credentialRevision !== provider.credentialRevision
          ) {
            const paused = refusalOf(found, declared, op, now.guest, caller.authorityFirst);
            return yield* Effect.fail(
              paused !== undefined && isAccessDenied(paused)
                ? paused
                : new Errors.Unavailable({ reason: "connection_changed", sent: false })
            );
          }
          const refusal = refusalOf(found, declared, op, now.guest, caller.authorityFirst);
          if (refusal !== undefined) return yield* Effect.fail(refusal);
          return found.key!;
        }).pipe(Effect.provideService(ConnectionStore.ConnectionStore, store));
        // Where an OpenAI-compatible provider's calls go, read without the final check, so its
        // address is admitted before that check, which stays the last thing before the request.
        // It is read for the key the first check read: a provider rekeyed, moved or deleted since
        // answers `connection_changed` here, its new name never resolved.
        const changed = new Errors.Unavailable({ reason: "connection_changed", sent: false });
        const destination = store.providerDestination(caller.companyId, provider.id).pipe(
          Effect.map((found): Option.Option<string | undefined> =>
            found.credentialRevision === provider.credentialRevision
              ? Option.some(found.destination?.name)
              : Option.none()
          ),
          Effect.catchTag("ConnectionNotFound", () =>
            Effect.succeed(Option.none<string | undefined>())
          ),
          Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(changed),
              onSome: (name) => Effect.succeed(name)
            })
          )
        );
        return yield* send(
          source,
          { provider: provider.integration, model: first.role.role.model },
          {
            deadline: caller.deadline,
            attempt,
            beforeSend,
            ...(provider.integration === "openai-compatible" ? { destination } : {})
          }
        );
      })
    );
  });

/**
 * Offers an attempt's count to the host's lane once it settled: the call's outcome stands
 * whatever the count does, and nothing waits for it. A failure is an attempt that returned no
 * answer, refused before sending or after.
 */
const count = (
  companyId: string,
  roleId: string,
  exit: Exit.Exit<unknown, unknown>,
  usage: ModelUsage | undefined
) =>
  Effect.flatMap(Counts.Counts, (counts) =>
    counts.count({
      companyId,
      roleId,
      failed: Exit.isFailure(exit),
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null
    })
  );

/**
 * One attempt as the host records it: `work` within its cut-off, `models.cutoff` before
 * `deadline`, so even a slow store or door is answered with whether anything was sent; each
 * refusal saying so; and one `model` event of its door, `seed`, owned to its settlement.
 */
const recorded = <A, R>(
  seed: {
    readonly door: "published" | "dev" | "test";
    readonly modelKind: ModelRoleKind;
    readonly companyId: string;
    readonly patchId?: string;
    readonly versionId?: string;
    readonly viewerId?: string;
  },
  deadline: number,
  attempt: Source.Attempt,
  work: Effect.Effect<A, Runtime.RuntimeError, R>
) =>
  Effect.gen(function* () {
    const wide = yield* WideEvents.WideEvents;
    const started = yield* Clock.currentTimeMillis;
    const cutoff = Math.max(0, deadline - CUTOFF_MS - started);
    const bounded = work.pipe(
      Effect.timeoutOrElse({
        duration: cutoff,
        orElse: () => Effect.fail(new Errors.Timeout({ sent: attempt.sent, milliseconds: cutoff }))
      }),
      Effect.mapError((error) => Errors.withSent(error, attempt.sent))
    );
    return yield* wide.withEvent(
      { type: "model", ...seed },
      bounded.pipe(
        Effect.onExit((exit) => {
          const error = Exit.isFailure(exit)
            ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
            : undefined;
          const usage = attempt.usage ?? usageOf(error);
          // A refusal's count stays on the attempt, so its call's row keeps it too.
          if (usage !== undefined) attempt.usage = usage;
          const counted =
            attempt.roleId === undefined
              ? Effect.void
              : count(seed.companyId, attempt.roleId, exit, usage);
          // A failed attempt reads `failure`; `sent` says whether a request was sent.
          return Effect.andThen(
            counted,
            WideEvents.enrich({
              sent: attempt.sent,
              ...(Predicate.isObject(error) && typeof error.code === "string"
                ? { code: error.code }
                : {}),
              ...(isRefused(error) && error.stopReason !== undefined
                ? { outcomeDetail: error.stopReason }
                : {}),
              ...(usage === undefined
                ? {}
                : { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })
            })
          );
        })
      )
    );
  });

/**
 * One call as a loaded version's action made it: the alias its version declares, as the viewer
 * its binding names, on the patch owner's authority, moving the action into the model pool.
 */
const perform = <A extends { readonly usage: ModelUsage }>(
  op: Op,
  connection: string,
  output: HandlerSchema | undefined,
  attempt: Source.Attempt,
  send: Send<A>
) =>
  Effect.gen(function* () {
    const binding = yield* Binding.Binding;
    const declaration = Object.hasOwn(binding.manifest.uses, connection)
      ? binding.manifest.uses[connection]
      : undefined;
    if (declaration?.kind !== "models") return yield* new Errors.ConnectionNotDeclared();
    const { identity, principal } = binding;
    if (
      binding.scope === "public" ||
      identity === null ||
      principal === null ||
      identity.company.id !== binding.companyId ||
      identity.user.id !== principal.userId
    )
      return yield* new Runtime.AccessDenied({});
    return yield* call(
      op,
      declaration,
      {
        companyId: binding.companyId,
        builder: { patchId: binding.patchId },
        guest: identity.guest === true,
        authorityFirst: false,
        reauthorize: reauthorized(binding).pipe(
          Effect.map((viewer) => ({ guest: viewer.guest === true }))
        ),
        // The action leaves its ordinary slot for the model pool, once.
        admit: binding.modelPool ?? Effect.void,
        deadline: binding.deadline ?? (yield* Clock.currentTimeMillis) + ACTION_MS
      },
      output,
      attempt,
      send
    );
  });

/** The role a call names, for recent calls; never its input, questions or instructions. */
const connectionId = (args: unknown, binding: Binding.Binding["Service"]): string | null => {
  if (
    !Predicate.isObject(args) ||
    typeof args.connection !== "string" ||
    !Object.hasOwn(binding.manifest.uses, args.connection)
  )
    return null;
  const declaration = binding.manifest.uses[args.connection];
  return declaration?.kind === "models" ? declaration.id : null;
};

/**
 * The process's one Source, admission queue, count lane, store and event sink, which every call
 * is made with.
 */
const services = Effect.gen(function* () {
  return Context.make(Source.Source, yield* Source.Source).pipe(
    Context.add(Admission.Admission, yield* Admission.Admission),
    Context.add(Counts.Counts, yield* Counts.Counts),
    Context.add(ConnectionStore.ConnectionStore, yield* ConnectionStore.ConnectionStore),
    Context.add(WideEvents.WideEvents, yield* WideEvents.WideEvents)
  );
});

/**
 * Both handlers. Each takes what is left of its action (`fence: "action"`), not
 * `integration.deadline`. The process's one Source and admission queue serve them.
 */
export const makeHandlers = Effect.gen(function* () {
  const context = yield* services;
  /** One handler: decode, the call, encode, as one recorded attempt. */
  const handler = <
    I extends { readonly connection: string },
    A extends { readonly usage: ModelUsage }
  >(
    op: Op,
    decode: (args: unknown) => Effect.Effect<I, Schema.SchemaError>,
    encode: (value: A) => Effect.Effect<unknown, Schema.SchemaError>,
    plan: (input: I) => Plan<A>
  ): Runtime.JsonHandler => ({
    kind: "integration",
    fence: "action",
    connectionId,
    resource: () => null,
    run: (args) =>
      Effect.gen(function* () {
        const binding = yield* Binding.Binding;
        // The gateway's own record of the call's dispatch, when it gave one, so it knows as it
        // journals the call whether anything was sent.
        const attempt: Source.Attempt = binding.modelDispatch ?? { sent: false };
        // Counted against the role its alias declares, as the gateway journals it, before its
        // arguments are read: a call refused for them is still an attempt on the role.
        const declared = connectionId(args, binding);
        if (declared !== null) attempt.roleId = declared;
        const deadline = binding.deadline ?? (yield* Clock.currentTimeMillis) + ACTION_MS;
        // Captured here, inside the action's event, so the pool move records its limits there.
        const onAction = yield* WideEvents.capture;
        return yield* recorded(
          {
            door: "published",
            modelKind: kindOf[op],
            companyId: binding.companyId,
            patchId: binding.patchId,
            versionId: binding.versionId,
            ...(binding.identity === null ? {} : { viewerId: binding.identity.user.id })
          },
          deadline,
          attempt,
          Effect.gen(function* () {
            const input = yield* decode(args).pipe(
              Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
            );
            const { output, send } = plan(input);
            const value = yield* perform(op, input.connection, output, attempt, send).pipe(
              Effect.provideService(Binding.Binding, {
                ...binding,
                ...(binding.modelPool === undefined
                  ? {}
                  : { modelPool: onAction(binding.modelPool) })
              })
            );
            return yield* encode(value).pipe(
              Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
            );
          })
        );
      }).pipe(Effect.provideContext(context))
  });
  return {
    "models.decide": handler("decide", decodeDecide, encodeDecided, plans.decide),
    "models.generate": handler("generate", decodeGenerate, encodeGenerated, plans.generate)
  };
});

/**
 * `patchy dev`'s call as the instance's dev door decoded it (ADR-0013): the role its repo routed
 * to, checked twice as `caller`, the machine token's person, and recorded as the `dev` door's
 * attempt, in `attempt` where the door keeps its own record of the call. Answers the operation's
 * encoded value.
 */
export const makeDev = Effect.gen(function* () {
  const context = yield* services;
  /** One operation's call as `caller`, recorded and encoded. */
  const run = <A extends { readonly usage: ModelUsage }>(
    op: Op,
    input: DevModelCall,
    caller: DevCaller,
    plan: Plan<A>,
    encode: (value: A) => Effect.Effect<unknown, Schema.SchemaError>,
    attempt: Source.Attempt
  ) =>
    recorded(
      {
        door: "dev",
        modelKind: kindOf[op],
        companyId: caller.companyId,
        viewerId: caller.builder.userId
      },
      caller.deadline,
      attempt,
      call(op, input.connection, caller, plan.output, attempt, plan.send).pipe(
        Effect.flatMap((value) =>
          encode(value).pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })))
        )
      )
    ).pipe(Effect.provideContext(context));
  return (input: DevModelCall, caller: DevCaller, attempt: Source.Attempt = { sent: false }) =>
    input.op === "models.decide"
      ? run("decide", input, caller, plans.decide(input.args), encodeDecided, attempt)
      : run("generate", input, caller, plans.generate(input.args), encodeGenerated, attempt);
});

/**
 * A test call's decision, whose one question the model refused, answered `null`: for the test
 * call that is a refusal, sent, its usage kept. The published API's per-question `null` stands.
 */
const answered = (value: ModelsDecided) =>
  Object.values(value.answers).some((answer) => answer === null)
    ? Effect.fail(new Errors.Refused({ usage: value.usage }))
    : Effect.succeed(value);

/**
 * An admin's test call from the Models page: the fixed request the page shows, on the role the
 * admin chose and confirmed, checked twice as `caller`, the admin, whose authority the final
 * check reads again with the role, and recorded as the `test` door's attempt in `attempt`, where
 * the page keeps its own record of the call. Answers the operation's value.
 */
export const makeTest = Effect.gen(function* () {
  const context = yield* services;
  /** One operation's call as `caller`, recorded, its answer read by `check`. */
  const run = <A extends { readonly usage: ModelUsage }>(
    op: Op,
    role: { readonly id: string; readonly handle: string },
    caller: TestCaller,
    plan: Plan<A>,
    attempt: Source.Attempt,
    check: (value: A) => Effect.Effect<A, Runtime.RuntimeError>
  ) =>
    recorded(
      {
        door: "test",
        modelKind: kindOf[op],
        companyId: caller.companyId,
        viewerId: caller.builder.adminId
      },
      caller.deadline,
      attempt,
      call(op, role, caller, plan.output, attempt, plan.send).pipe(Effect.flatMap(check))
    ).pipe(Effect.provideContext(context));
  return (
    role: { readonly id: string; readonly handle: string },
    request: TestRequest,
    caller: TestCaller,
    attempt: Source.Attempt
  ): Effect.Effect<ModelsDecided | ModelsGenerated, Runtime.RuntimeError> =>
    request.op === "models.decide"
      ? run("decide", role, caller, plans.decide(request.args), attempt, answered)
      : run("generate", role, caller, plans.generate(request.args), attempt, (value) =>
          Effect.succeed(value)
        );
});

/** What a test call sends: one of the two operations with its arguments. */
export type TestRequest =
  | { readonly op: "models.decide"; readonly args: typeof ModelsDecideArgs.Type }
  | { readonly op: "models.generate"; readonly args: typeof ModelsGenerateArgs.Type };

/** A test call's caller: never a guest, on its admin's authority as the company's. */
export type TestCaller = Caller & {
  readonly builder: Extract<ConnectionStore.ModelBuilder, { readonly adminId: string }>;
};

/** A dev call's caller: never a guest, on its own person's authority and machine key. */
export type DevCaller = Caller & {
  readonly builder: Extract<ConnectionStore.ModelBuilder, { readonly userId: string }>;
};
