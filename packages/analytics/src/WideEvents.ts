import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

export const Outcome = Schema.Literals([
  "success",
  "refused",
  "failure",
  "interrupted",
  "handler_error",
  "unknown_outcome"
]);
export type Outcome = typeof Outcome.Type;

/** The configured bound and the highest observed use under that configuration. */
export const LimitPeak = Schema.Struct({
  limitId: Schema.String,
  value: Schema.Number,
  peak: Schema.Number,
  configRevision: Schema.Struct({
    deploymentRevision: Schema.String,
    overrideRevision: Schema.String
  })
});
export type LimitPeak = typeof LimitPeak.Type;

const attribution = {
  companyId: Schema.optionalKey(Schema.String),
  patchId: Schema.optionalKey(Schema.String),
  versionId: Schema.optionalKey(Schema.String),
  viewerId: Schema.optionalKey(Schema.String),
  handler: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.Literals(["query", "mutation", "action"])),
  tier: Schema.optionalKey(Schema.Literals([1, 2, 3])),
  taskId: Schema.optionalKey(Schema.String),
  processGeneration: Schema.optionalKey(Schema.Number)
};
const outcomeFields = {
  outcome: Schema.optionalKey(Outcome),
  code: Schema.optionalKey(Schema.String),
  limitId: Schema.optionalKey(Schema.String),
  closestLimitId: Schema.optionalKey(Schema.String),
  limits: Schema.optionalKey(Schema.Array(LimitPeak))
};
const invocationMetrics = {
  queueWaitMs: Schema.optionalKey(Schema.Number),
  connectionWaitMs: Schema.optionalKey(Schema.Number),
  guestMs: Schema.optionalKey(Schema.Number),
  dbMs: Schema.optionalKey(Schema.Number),
  callbacks: Schema.optionalKey(Schema.Number),
  attempts: Schema.optionalKey(Schema.Number),
  argsBytes: Schema.optionalKey(Schema.Number),
  resultBytes: Schema.optionalKey(Schema.Number),
  requestBytes: Schema.optionalKey(Schema.Number),
  responseBytes: Schema.optionalKey(Schema.Number),
  commitOutcome: Schema.optionalKey(
    Schema.Literals(["committed", "rolled_back", "unknown_outcome"])
  ),
  /**
   * Where a tier 2 call's last load to reach the bundle cache got its server bundle: memory, a
   * read it started, or waiting on a read another call started.
   * A mutation retry that passes the retained-version checks loads again; one refused before
   * the cache leaves the field as it was.
   */
  bundleLoad: Schema.optionalKey(Schema.Literals(["cached", "read", "joined"])),
  /**
   * Whether an IMAP read borrowed a session idle in the pool or opened one; a read retried on a
   * fresh session after its first broke says `opened`, and counts both in `attempts`.
   */
  imapSession: Schema.optionalKey(Schema.Literals(["pooled", "opened"])),
  /** The mail server refused an IMAP login, and saving the connection's pause failed twice. */
  imapPauseFailed: Schema.optionalKey(Schema.Boolean),
  /**
   * How a GitHub call got its installation token: from this host's cache, a mint, or a mint after
   * reconciling the connection's repositories with its installation.
   */
  githubMint: Schema.optionalKey(Schema.Literals(["cached", "minted", "reconciled"])),
  /** A GitHub limit answer set the installation's cooldown during the request. */
  githubCooldown: Schema.optionalKey(Schema.Boolean),
  /** GitHub refused a cached installation token, and the read ran once more with one minted then. */
  githubTokenReplaced: Schema.optionalKey(Schema.Boolean),
  /**
   * How a job's log was read: empty, whole, or only its end; `refused` when its redirect or its
   * store answered other than Patchy reads. Never its text or its URL.
   */
  githubLog: Schema.optionalKey(Schema.Literals(["empty", "whole", "end", "refused"])),
  /** The bytes of every IMAP attachment the request staged, summed; a refused stage adds none. */
  stagedBytes: Schema.optionalKey(Schema.Number),
  /**
   * The tier 2 call or re-run went back to bind once more after its invoke was refused before
   * dispatch, its process reaped or replaced since bind. Set whatever came of that.
   */
  rebound: Schema.optionalKey(Schema.Boolean),
  /**
   * How a tier 2 call or stream startup bind found its company's server: already `bound`, a ready
   * `spare` bound to it, or a `launch` it waited for because the pool was empty, and how long
   * admission waited for it, a wait refused at `execution.pool.wait` included. On a `stream` event
   * this records the initial startup bind only; background re-holds after idling leave it as it was.
   */
  companyBind: Schema.optionalKey(Schema.Literals(["bound", "spare", "launch"])),
  bindWaitMs: Schema.optionalKey(Schema.Number)
};
/**
 * How a content URL's document reached its reader: from the host's memory, a read it started,
 * or a read another request started, and the `Content-Encoding` it was sent in.
 */
const contentFields = {
  contentLoad: Schema.optionalKey(Schema.Literals(["cached", "read", "joined"])),
  contentEncoding: Schema.optionalKey(Schema.Literals(["br", "gzip", "identity"]))
};
/** A routed request's matched template, never its path, and the status the client received. */
const routeFields = {
  route: Schema.optionalKey(Schema.String),
  method: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number)
};
/** What a `patchy` CLI request's `Patchy-Cli` header named, each field only once it parsed. */
const cliFields = {
  cliVersion: Schema.optionalKey(Schema.String),
  cliCommand: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String)
};
/**
 * A Patchy MCP request: the agent connection and its client, what the client says it is, the
 * revision it spoke, its JSON-RPC method, the door's tool it called, the patch's agent tool a
 * read or change named and what a catalogue call found. What a client sends is cut short;
 * arguments, results, tokens, change keys and instructions are never recorded.
 */
const mcpFields = {
  agentConnectionId: Schema.optionalKey(Schema.String),
  /** The name shown at consent and its metadata document's site. */
  clientName: Schema.optionalKey(Schema.String),
  clientSite: Schema.optionalKey(Schema.String),
  /** `clientInfo` from `initialize` or a modern request's `_meta`, where sent. */
  clientInfoName: Schema.optionalKey(Schema.String),
  clientInfoVersion: Schema.optionalKey(Schema.String),
  protocolEra: Schema.optionalKey(Schema.Literals(["modern", "legacy"])),
  protocolVersion: Schema.optionalKey(Schema.String),
  mcpMethod: Schema.optionalKey(Schema.String),
  /** One of the door's tools; an unknown name is recorded as its code alone. */
  mcpTool: Schema.optionalKey(Schema.String),
  /** The request's `Origin`, cut to 256 characters. */
  origin: Schema.optionalKey(Schema.String),
  /** How `open_patch`'s, `read_patch`'s or `change_patch`'s `patch` named the patch it reached. */
  patchRef: Schema.optionalKey(Schema.Literals(["name", "id", "address"])),
  /**
   * The agent tool `read_patch` or `change_patch` named, cut short, unknown ones included, and
   * its kind on the version the call read, once it is one of the patch's tools.
   */
  agentTool: Schema.optionalKey(Schema.String),
  agentToolKind: Schema.optionalKey(Schema.Literals(["read", "change"])),
  /**
   * Whether a `change_patch` answered its change key's first result again, running nothing, or
   * ran the change. Unset when the key refused the try.
   */
  replayed: Schema.optionalKey(Schema.Boolean),
  /**
   * A `find_patches` answer: its matches in all and on this page, whether the page ended early
   * for the read cap, and whether it was searched, detailed or continued from a cursor. Never
   * the words or the cursor.
   */
  catalogueTotal: Schema.optionalKey(Schema.Number),
  catalogueListed: Schema.optionalKey(Schema.Number),
  catalogueEndedEarly: Schema.optionalKey(Schema.Boolean),
  catalogueSearched: Schema.optionalKey(Schema.Boolean),
  catalogueDetail: Schema.optionalKey(Schema.Boolean),
  catalogueContinued: Schema.optionalKey(Schema.Boolean)
};
/** The request or feedback a request sent, linked, unlinked or withdrew: its id, never its text. */
const feedbackFields = { submissionId: Schema.optionalKey(Schema.String) };
/**
 * What a call did in the Company Brain: how many notes a search found, or the note it saved, what
 * it did to it, and who can read it now and could before. Never a word of the note or the query.
 */
const brainFields = {
  brainFound: Schema.optionalKey(Schema.Number),
  brainNoteId: Schema.optionalKey(Schema.String),
  brainDid: Schema.optionalKey(Schema.Literals(["saved", "changed", "removed", "brought back"])),
  brainAudience: Schema.optionalKey(Schema.Literals(["company", "team", "personal"])),
  brainAudienceWas: Schema.optionalKey(Schema.Literals(["company", "team", "personal"]))
};
/** Why a subscription ran: what made it dirty first, while it waited for a slot. */
export const RerunTrigger = Schema.Literals([
  "initial",
  "replace",
  "invalidation",
  "retry",
  "periodic",
  "rebind",
  "ready"
]);
export type RerunTrigger = typeof RerunTrigger.Type;
/** What a run's result became: a snapshot, an up-to-date answer, or nothing. */
export const RerunDisposition = Schema.Literals(["delivered", "unchanged", "discarded"]);
export type RerunDisposition = typeof RerunDisposition.Type;
/** The shell's document nonce, which outlives each stream generation. */
const documentFields = { documentId: Schema.optionalKey(Schema.String) };
const rerunFields = {
  streamId: Schema.optionalKey(Schema.String),
  causedByEventId: Schema.optionalKey(Schema.String),
  trigger: Schema.optionalKey(RerunTrigger),
  disposition: Schema.optionalKey(RerunDisposition),
  /**
   * From the oldest pending dirty transition (a recoverable failure is one) to taking a slot,
   * less the time before execution was ready and any retry backoff, recorded in the next two.
   */
  slotWaitMs: Schema.optionalKey(Schema.Number),
  /** Time spent dirty before the document's execution was ready. */
  readyWaitMs: Schema.optionalKey(Schema.Number),
  /** Time a retry backoff held the run back, until it ended or a wake, replace or rebind ended it. */
  backoffMs: Schema.optionalKey(Schema.Number),
  /** From taking the slot to releasing it, including the checks before the read. */
  slotOccupancyMs: Schema.optionalKey(Schema.Number)
};
const streamMetrics = {
  peakSubscriptions: Schema.optionalKey(Schema.Number),
  reruns: Schema.optionalKey(Schema.Number),
  checks: Schema.optionalKey(Schema.Number),
  checkMs: Schema.optionalKey(Schema.Number),
  bytes: Schema.optionalKey(Schema.Number),
  closeReason: Schema.optionalKey(Schema.String),
  /**
   * Times during this generation a tier 2 document beside the fleet went idle, letting go of its
   * company task and version process, and times its activity took them back.
   */
  idled: Schema.optionalKey(Schema.Number),
  reactivated: Schema.optionalKey(Schema.Number)
};
/**
 * A subscription POST's desired-set change and what this host knew of its document.
 * The load balancer's cookie is recorded as a boolean, never its value.
 */
const subscriptionRequestFields = {
  subscriptionRequest: Schema.optionalKey(Schema.Literals(["subscribe", "unsubscribe", "replace"])),
  sequence: Schema.optionalKey(Schema.Number),
  currentSequence: Schema.optionalKey(Schema.Number),
  streamId: rerunFields.streamId,
  currentStreamId: Schema.optionalKey(Schema.String),
  documentConnected: Schema.optionalKey(Schema.Boolean),
  refusal: Schema.optionalKey(Schema.Literals(["stream_replaced", "stale_sequence"])),
  balancerCookie: Schema.optionalKey(Schema.Boolean)
};
const processMetrics = {
  cause: Schema.optionalKey(Schema.String),
  cpuSeconds: Schema.optionalKey(Schema.Number),
  peakRssBytes: Schema.optionalKey(Schema.Number),
  callsServed: Schema.optionalKey(Schema.Number),
  /** From spawn until the process was ready for its first call. Unset when it never was. */
  startMs: Schema.optionalKey(Schema.Number),
  /** The first process its company task started since being bound to the company. */
  firstOnTask: Schema.optionalKey(Schema.Boolean)
};
/**
 * The company box a call, process or binding ran on: its CPU units, 512 for a full box and 256 for
 * a one-member company's small one. They were 1024 and 512 before half-size boxes.
 */
const boxFields = { cpu: Schema.optionalKey(Schema.Number) };
const bindingMetrics = {
  spareWaitMs: Schema.optionalKey(Schema.Number),
  peakProcesses: Schema.optionalKey(Schema.Number),
  releaseCause: Schema.optionalKey(Schema.String),
  /** No document held the binding and no page's work ran on it: only agents' calls kept it. */
  agentOnly: Schema.optionalKey(Schema.Boolean)
};
const count = Schema.optionalKey(Schema.Number);
/** How long one host kept an open tier 2 version's process warm, and what that took. */
const keepaliveMetrics = {
  /** The most active documents connected to the version on this host at once. */
  peakDocuments: Schema.optionalKey(Schema.Number),
  /** Portal views' prewarms that held the version; unset for none. */
  prewarms: count,
  /**
   * Whether the last holder's document went idle or left, or its prewarm ended. Unset when the
   * host shut down first.
   */
  endReason: Schema.optionalKey(Schema.Literals(["idle", "left", "prewarm"])),
  /** Touches by what each found: a ready process, one loading, none, or why none was sent. */
  touches: Schema.optionalKey(
    Schema.Struct({
      touched: count,
      loading: count,
      absent: count,
      unsupported: count,
      paused: count,
      unbound: count,
      failed: count
    })
  ),
  /**
   * Warmups by what each came to: the process was `resident` or `loading` already, a bind
   * `loaded` it, a supervisor without touches was `bound` normally, residency had no room for
   * it (`full`; a prewarm's never evicts), or none was tried.
   */
  warmups: Schema.optionalKey(
    Schema.Struct({
      resident: count,
      loading: count,
      loaded: count,
      bound: count,
      full: count,
      paused: count,
      unbound: count,
      failed: count
    })
  )
};

/**
 * A member's portal view readying their company's task and likeliest tier 2 versions: what it
 * came to, how it found the task, as `companyBind` (`bound` or a `spare` it claimed), the
 * versions it held, and whether anyone's work then ran the company's idle clocks.
 */
const prewarmMetrics = {
  /**
   * `warmed`, or why it was skipped: the company was prewarmed on this host moments ago
   * (`cooldown`), taking a spare would have left none ready or no room to replace it (`full`),
   * or none of its versions serves tier 2 any more (`none`).
   */
  prewarm: Schema.optionalKey(Schema.Literals(["warmed", "cooldown", "full", "none"])),
  versions: count,
  followed: Schema.optionalKey(Schema.Boolean)
};

/**
 * One model call as the host saw it: the role, its provider record and type, the model, the
 * call's kind and door, whether a request was dispatched (absent when that's unknown), how long it
 * waited for admission, what the provider counted, and, for a refusal whose provider tells its
 * stops apart, which one it was (`outcomeDetail`, such as Bedrock's `guardrail_intervened`).
 * Never the instructions, the input, the questions or the answer.
 */
const modelFields = {
  roleId: Schema.optionalKey(Schema.String),
  providerId: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  modelKind: Schema.optionalKey(Schema.Literals(["decision", "text"])),
  door: Schema.optionalKey(Schema.Literals(["published", "dev", "test"])),
  sent: Schema.optionalKey(Schema.Boolean),
  admissionWaitMs: Schema.optionalKey(Schema.Number),
  inputTokens: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  outputTokens: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  outcomeDetail: Schema.optionalKey(Schema.Literals(["guardrail_intervened", "content_filtered"]))
};

const integrationFields = {
  integration: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.String),
  access: Schema.optionalKey(Schema.Literals(["read", "write"])),
  placeWaitMs: Schema.optionalKey(Schema.Number),
  applied: Schema.optionalKey(Schema.Union([Schema.Literal(false), Schema.Literal("unknown")]))
};

/** Enrichment is local to the current event. Each emitter retains only its own fields. */
export const EventFields = Schema.Struct({
  ...attribution,
  ...outcomeFields,
  ...invocationMetrics,
  ...contentFields,
  ...routeFields,
  ...cliFields,
  ...mcpFields,
  ...feedbackFields,
  ...brainFields,
  ...documentFields,
  ...rerunFields,
  ...subscriptionRequestFields,
  ...streamMetrics,
  ...processMetrics,
  ...boxFields,
  ...bindingMetrics,
  ...keepaliveMetrics,
  ...prewarmMetrics,
  ...modelFields,
  ...integrationFields
});
export type EventFields = typeof EventFields.Type;

const common = {
  ...outcomeFields,
  eventId: Schema.String,
  traceId: Schema.String,
  parentId: Schema.optionalKey(Schema.String),
  replica: Schema.String,
  deploymentRevision: Schema.String,
  startedAt: Schema.Number,
  durationMs: Schema.Number,
  outcome: Outcome,
  sampleProbability: Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1))
};
const operations = { operations: Schema.optionalKey(Schema.Array(Schema.String)) };
export const RequestEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("request"),
  ...attribution,
  ...boxFields,
  ...invocationMetrics,
  ...contentFields,
  ...routeFields,
  ...cliFields,
  ...mcpFields,
  ...feedbackFields,
  ...brainFields,
  ...documentFields,
  ...subscriptionRequestFields,
  ...operations
});
export type RequestEvent = typeof RequestEvent.Type;
export const RerunEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("re-run"),
  ...attribution,
  ...boxFields,
  ...invocationMetrics,
  ...documentFields,
  ...rerunFields,
  ...operations
});
export type RerunEvent = typeof RerunEvent.Type;
export const StreamEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("stream"),
  companyId: attribution.companyId,
  patchId: attribution.patchId,
  versionId: attribution.versionId,
  viewerId: attribution.viewerId,
  tier: attribution.tier,
  companyBind: invocationMetrics.companyBind,
  bindWaitMs: invocationMetrics.bindWaitMs,
  ...documentFields,
  ...streamMetrics
});
export type StreamEvent = typeof StreamEvent.Type;
export const ProcessEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("process"),
  companyId: attribution.companyId,
  patchId: attribution.patchId,
  versionId: attribution.versionId,
  tier: attribution.tier,
  taskId: attribution.taskId,
  processGeneration: attribution.processGeneration,
  ...boxFields,
  ...processMetrics
});
export type ProcessEvent = typeof ProcessEvent.Type;
export const BindingEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("binding"),
  companyId: attribution.companyId,
  taskId: attribution.taskId,
  ...boxFields,
  ...bindingMetrics
});
export type BindingEvent = typeof BindingEvent.Type;
export const KeepaliveEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("keepalive"),
  companyId: attribution.companyId,
  patchId: attribution.patchId,
  versionId: attribution.versionId,
  tier: attribution.tier,
  ...keepaliveMetrics
});
export type KeepaliveEvent = typeof KeepaliveEvent.Type;
export const PrewarmEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("prewarm"),
  companyId: attribution.companyId,
  viewerId: attribution.viewerId,
  companyBind: invocationMetrics.companyBind,
  ...prewarmMetrics
});
export type PrewarmEvent = typeof PrewarmEvent.Type;
/**
 * One model call attempt, its own event beside the request that made it and linked to it, so an
 * attempt that settles after its action's event closed still lands.
 */
export const ModelEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("model"),
  companyId: attribution.companyId,
  patchId: attribution.patchId,
  versionId: attribution.versionId,
  viewerId: attribution.viewerId,
  ...modelFields
});
export type ModelEvent = typeof ModelEvent.Type;
export const IntegrationEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("integration"),
  companyId: attribution.companyId,
  patchId: attribution.patchId,
  versionId: attribution.versionId,
  viewerId: attribution.viewerId,
  door: Schema.optionalKey(Schema.Literals(["published", "dev"])),
  ...integrationFields
});
export type IntegrationEvent = typeof IntegrationEvent.Type;
/**
 * A model role's day count that didn't land, or may not have: dropped for a full backlog or a
 * stopping host (`code` `dropped`), past its deadline (`timeout`), refused by the database
 * (`failed`), or cut off mid-write when its host stopped (`interrupted`), which may have
 * committed. Counts only, never content; the call it counted had already settled.
 */
export const ModelCountEvent = Schema.Struct({
  ...common,
  type: Schema.Literal("model_count"),
  companyId: attribution.companyId,
  roleId: modelFields.roleId
});
export type ModelCountEvent = typeof ModelCountEvent.Type;
export const WideEvent = Schema.Union([
  RequestEvent,
  RerunEvent,
  StreamEvent,
  ProcessEvent,
  BindingEvent,
  KeepaliveEvent,
  PrewarmEvent,
  ModelEvent,
  IntegrationEvent,
  ModelCountEvent
]);
export type WideEvent = typeof WideEvent.Type;

type Seed<E extends WideEvent> = E extends WideEvent
  ? { readonly type: E["type"]; readonly endedAt?: number } & Partial<
      Omit<E, "type" | "durationMs" | "sampleProbability" | "operations">
    >
  : never;
export type EventSeed = Seed<WideEvent>;

/** An injectable delivery attempt. Caller finalizers never wait for it. */
export class Sink extends Context.Service<
  Sink,
  {
    readonly write: (event: WideEvent) => Effect.Effect<void>;
  }
>()("@patchy/analytics/WideEvents/Sink") {}

export class WideEvents extends Context.Service<
  WideEvents,
  {
    /** Finalizes once on exit, links nested hops, and leaves the caller's Scope open. */
    readonly withEvent: <A, E, R>(
      seed: EventSeed,
      work: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E, R>;
    /** Deliver an already-finalized remote hop without rewriting its identity or timing. */
    readonly emit: (event: WideEvent) => Effect.Effect<void>;
  }
>()("@patchy/analytics/WideEvents") {}

const metadata = Context.Reference<{
  readonly replica: string;
  readonly deploymentRevision: string;
}>("@patchy/analytics/WideEvents/metadata", {
  defaultValue: () => ({ replica: "local", deploymentRevision: "development" })
});
interface Accumulator {
  readonly eventId: string;
  readonly traceId: string;
  readonly fields: Record<string, unknown>;
  readonly operations: Set<string>;
  readonly limits: Map<string, LimitPeak>;
  closed: boolean;
}
const current = Context.Reference<Accumulator | undefined>("@patchy/analytics/WideEvents/current", {
  defaultValue: () => undefined
});

const encodeLimitKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, LimitPeak.fields.configRevision]))
);

const addFields = (event: Accumulator, fields: EventFields) => {
  if (event.closed) return;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key !== "limits") event.fields[key] = value;
  }
  for (const measurement of fields.limits ?? []) {
    const key = encodeLimitKey([measurement.limitId, measurement.configRevision]);
    const previous = event.limits.get(key);
    event.limits.set(key, {
      ...measurement,
      peak: Math.max(previous?.peak ?? measurement.peak, measurement.peak)
    });
  }
};

/** Links a resource wake to its write without copying request arguments or results. */
export const currentEventId: Effect.Effect<string | undefined> = Effect.map(
  current,
  (event) => event?.eventId
);

export const enrich = (fields: EventFields): Effect.Effect<void> =>
  Effect.map(current, (event) => {
    if (event) addFields(event, fields);
  });

/** Carry only the event accumulator across the private callback transport. */
export const capture = Effect.map(
  current,
  (event) =>
    <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.provideService(work, current, event)
);

/** Run work outside any enclosing wide event, so its enrichments never land on the caller's. */
export const detach = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(work, current, undefined);

/** Add disjoint measurements; elapsed invocation time is never additive. */
export const add = (
  fields: Partial<
    Record<
      | "queueWaitMs"
      | "connectionWaitMs"
      | "dbMs"
      | "callbacks"
      | "attempts"
      | "argsBytes"
      | "resultBytes"
      | "requestBytes"
      | "responseBytes"
      | "stagedBytes",
      number
    >
  >
): Effect.Effect<void> =>
  Effect.map(current, (event) => {
    if (!event || event.closed) return;
    for (const [key, value] of Object.entries(fields))
      event.fields[key] = Number(event.fields[key] ?? 0) + value;
  });

export const operation = (name: string): Effect.Effect<void> =>
  Effect.map(current, (event) => {
    if (event && !event.closed) event.operations.add(name);
  });

const eventId = Effect.gen(function* () {
  let id = "";
  for (let index = 0; index < 4; index++) {
    id += (yield* Random.nextIntBetween(0, 0xffff_ffff)).toString(16).padStart(8, "0");
  }
  return id;
});
const schemas = {
  request: RequestEvent,
  "re-run": RerunEvent,
  stream: StreamEvent,
  process: ProcessEvent,
  binding: BindingEvent,
  keepalive: KeepaliveEvent,
  prewarm: PrewarmEvent,
  model: ModelEvent,
  integration: IntegrationEvent,
  model_count: ModelCountEvent
};
const bestEffort = (work: Effect.Effect<void>) =>
  work.pipe(
    Effect.interruptible,
    Effect.timeout("3 seconds"),
    Effect.catchCause(() => Effect.void)
  );

export const make = Effect.gen(function* () {
  const sink = yield* Sink;
  const identity = yield* metadata;
  const emit: WideEvents["Service"]["emit"] = (event) =>
    Effect.forkDetach(bestEffort(Effect.suspend(() => sink.write(event))), {
      startImmediately: false
    }).pipe(Effect.asVoid);
  const withEvent: WideEvents["Service"]["withEvent"] = (seed, work) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const parent = yield* current;
        const id = seed.eventId ?? (yield* eventId);
        const startedAt = seed.startedAt ?? (yield* Clock.currentTimeMillis);
        const event: Accumulator = {
          eventId: id,
          traceId: seed.traceId ?? parent?.traceId ?? id,
          fields: {},
          operations: new Set(),
          limits: new Map(),
          closed: false
        };
        addFields(event, seed);
        return yield* restore(work).pipe(
          Effect.provideService(current, event),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              event.closed = true;
              const finishedAt = seed.endedAt ?? (yield* Clock.currentTimeMillis);
              const draft: Record<string, unknown> = {
                ...event.fields,
                type: seed.type,
                eventId: id,
                traceId: event.traceId,
                parentId: seed.parentId ?? parent?.eventId,
                replica: seed.replica ?? identity.replica,
                deploymentRevision: seed.deploymentRevision ?? identity.deploymentRevision,
                startedAt,
                durationMs: Math.max(0, finishedAt - startedAt),
                sampleProbability: 1,
                outcome: Exit.isFailure(exit)
                  ? Exit.hasInterrupts(exit)
                    ? "interrupted"
                    : "failure"
                  : (event.fields.outcome ?? "success")
              };
              if (event.operations.size > 0) draft.operations = [...event.operations];
              if (event.limits.size > 0) draft.limits = [...event.limits.values()];
              if (event.limits.size > 0) {
                let closest: LimitPeak | undefined;
                for (const limit of event.limits.values())
                  if (
                    limit.value > 0 &&
                    (closest === undefined ||
                      limit.peak / limit.value > closest.peak / closest.value)
                  )
                    closest = limit;
                if (closest !== undefined) draft.closestLimitId = closest.limitId;
              }
              const record: Record<string, unknown> = {};
              for (const key of Object.keys(schemas[seed.type].fields)) {
                if (draft[key] !== undefined) record[key] = draft[key];
              }
              // Scheduling is the only sink work done in the caller's finalizer. A
              // detached, bounded delivery does not close or wait on the request Scope.
              yield* emit(record as WideEvent);
            })
          )
        );
      })
    );
  return WideEvents.of({ withEvent, emit });
});

/** Tests can record through Sink and await their own Queue or Deferred. */
export const layerWithSink = Layer.effect(WideEvents, make);
export const layerNoop = Layer.succeed(
  WideEvents,
  WideEvents.of({ withEvent: (_seed, work) => work, emit: () => Effect.void })
);

export const formatJson = Schema.encodeSync(Schema.fromJsonString(WideEvent));

/** One line for dev; --json callers receive the complete record instead. */
export const formatDev = (event: WideEvent, options: { readonly json?: boolean } = {}): string => {
  if (options.json) return formatJson(event);
  const viewer = "viewerId" in event ? event.viewerId : undefined;
  const handler = "handler" in event ? event.handler : undefined;
  const used = "operations" in event ? event.operations?.join(",") : undefined;
  return [
    viewer,
    handler ?? used ?? event.type,
    event.outcome,
    `${event.durationMs}ms`,
    event.code,
    event.limitId
  ]
    .filter((value) => value !== undefined)
    .join(" ");
};

/** PATCHY_REPLICA overrides a generated boot id; revision defaults to development. */
export const layerMetadata = Layer.effect(
  metadata,
  Effect.gen(function* () {
    const configuredReplica = yield* Config.option(Config.String("PATCHY_REPLICA"));
    return {
      replica: Option.isSome(configuredReplica) ? configuredReplica.value : yield* eventId,
      deploymentRevision: yield* Config.String("PATCHY_DEPLOYMENT_REVISION").pipe(
        Config.withDefault("development")
      )
    };
  })
);

/** The dev runner selects JSON without changing which event is collected. */
export const layerDev = (options: { readonly json?: boolean } = {}) =>
  layerWithSink.pipe(
    Layer.provide(
      Layer.effect(
        Sink,
        Effect.gen(function* () {
          const stdout = yield* Console.Console;
          return Sink.of({
            write: (event) => Effect.sync(() => stdout.log(formatDev(event, options)))
          });
        })
      )
    )
  );
