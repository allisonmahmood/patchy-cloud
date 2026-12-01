/**
 * The operations patch code calls on one Pidgeon inbox. Each is a request Patchy builds, with the
 * connection's inbox filled in, and a result decoded from Pidgeon's answer into the wire's fields
 * and nothing else. Reads travel as `pidgeon.read`; replies, sends and triage as `pidgeon.write`,
 * which needs a connection that may send, whatever the key could. Message text comes cleaned by
 * Pidgeon's firewall, with its verdict beside it.
 *
 * The boundary. The stored key reaches every inbox of the Pidgeon account, so nothing is returned
 * or changed unless Patchy has established that it is the connection's inbox's, and anything it
 * can't establish answers `not_found`, as an id that doesn't exist does. Lists and search name the
 * inbox and refuse an answer carrying a row of another; a thread or message read by id is shown
 * only when it says it's the inbox's; a held message read by id says nothing about its inbox, so
 * it answers `not_found`; triage reads the thread first, and checks a label against the inbox's own
 * list; replies and sends are drafts in the inbox, sent only by Patchy and only once.
 *
 * Sending once. Pidgeon doesn't dedupe sends, so Patchy's ledger (`Ledger.ts`) remembers which
 * draft is which draft key's email and how far it got, and Patchy sends a draft at most once. When
 * Pidgeon hasn't said whether an email left, the answer says so, rather than send it again.
 */
import {
  type DeclarationMetadata,
  encodeRecent,
  pidgeonWire,
  PidgeonDevRead,
  type PidgeonSnapshot,
  type PidgeonWriteInput,
  PidgeonEmail,
  PidgeonId,
  PidgeonThreadStatus,
  pidgeonFolders,
  pidgeonReads,
  pidgeonThreadStatuses,
  pidgeonWrites,
  type PidgeonLabel,
  type PidgeonMessage,
  type PidgeonReadOperation,
  type PidgeonSent,
  type PidgeonThread,
  type PidgeonWriteOperation
} from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import { registry } from "@patchy/limits/registry";
import { Binding, Runtime, WriteDispatch } from "@patchy/runtime/core";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as ConnectionStore from "../ConnectionStore.js";
import { type DevRead } from "../definition.js";
import type * as DevDoor from "../DevDoor.js";
import * as DevHandlers from "../DevHandlers.js";
import * as Call from "../Call.js";
import * as Access from "../Access.js";
import type * as Ledger from "./Ledger.js";
import * as Source from "./Source.js";
import { target } from "./Registration.js";

/** Marks the call's write dispatch; a call with no binding has none to mark. */
const mark = (marking: Effect.Effect<void, never, Binding.Binding>) =>
  Effect.flatMap(Effect.serviceOption(Binding.Binding), (binding) =>
    Option.isSome(binding)
      ? marking.pipe(Effect.provideService(Binding.Binding, binding.value))
      : Effect.void
  );
const uncertain = mark(WriteDispatch.uncertain);
/**
 * Each ledger lookup of an earlier attempt under the draft key runs between these: until it
 * answers, the call can't rule that attempt out, however it ends meanwhile.
 */
const unresolved = mark(WriteDispatch.unresolved);
const resolved = (mayHaveSent: boolean) => mark(WriteDispatch.resolved(mayHaveSent));

export class ConnectionNotDeclared extends Schema.TaggedError<ConnectionNotDeclared>()(
  "PidgeonConnectionNotDeclared",
  {}
) {
  readonly code = "connection_not_declared" as const;
  readonly status = 400;
  override get message() {
    return "This Pidgeon connection is not declared by this version.";
  }
}
/** The connection's key stopped working after connect; only an admin can replace it. */
export class ConnectionRefused extends Schema.TaggedError<ConnectionRefused>()(
  "PidgeonConnectionRefused",
  { cause: Source.KeyRejected }
) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  override get message() {
    return "Pidgeon didn't accept this connection's key: it was revoked. Ask a company administrator to replace it at /settings/integrations.";
  }
}
/**
 * Pidgeon's own limits said no: the key's request rate or the account's sending limit, or its
 * plan. Nothing was done, and Patchy never retries. `details.message` is Pidgeon's explanation.
 */
export class RateLimited extends Schema.TaggedError<RateLimited>()("PidgeonOperationRateLimited", {
  limit: Source.RateLimited.fields.limit,
  retryAfterSeconds: Schema.optionalKey(Schema.Int),
  cause: Source.RateLimited
}) {
  readonly code = "source_rate_limited" as const;
  readonly status = 429;
  get details() {
    return { limit: this.limit, message: this.cause.details.message };
  }
  override get message() {
    const again =
      this.retryAfterSeconds === undefined ? "" : ` in ${this.retryAfterSeconds} seconds`;
    switch (this.limit) {
      case "plan":
        return "Pidgeon's plan for this account doesn't allow that right now, so nothing was done.";
      case "requests":
        return `Pidgeon is limiting this account for now, so nothing was done.${again === "" ? "" : ` Try again${again}.`}`;
    }
  }
}
/** The connection wrote its emails for the UTC day; nothing reached Pidgeon. */
export class BudgetSpent extends Schema.TaggedError<BudgetSpent>()("PidgeonBudgetSpent", {
  budget: Schema.Int,
  /** Until the UTC day ends, when the budget starts again. */
  retryAfterSeconds: Schema.Int
}) {
  readonly code = "source_rate_limited" as const;
  readonly status = 429;
  readonly limitId = "pidgeon.sends.daily" as const;
  readonly scope = registry["pidgeon.sends.daily"].scope;
  readonly details = { limit: "budget" } as const;
  get value() {
    return this.budget;
  }
  override get message() {
    return `This connection has written its ${this.budget} emails for today, so nothing was sent. The budget starts again at 00:00 UTC.`;
  }
}
/** The draft key already went with a different email; this attempt did nothing. */
export class DraftMismatch extends Schema.TaggedError<DraftMismatch>()("PidgeonDraftMismatch", {}) {
  readonly code = "idempotency_conflict" as const;
  readonly status = 409;
  readonly details = { reason: "mismatch" } as const;
  override get message() {
    return "This draft key already went with a different email, so this attempt did nothing. Send the draft as it was, or start a new email with a new key.";
  }
}
/**
 * Another call is still working on this draft key's email; this attempt did nothing. The same
 * draft sent again after `retryAfterSeconds` answers what became of it.
 */
export class DraftInProgress extends Schema.TaggedError<DraftInProgress>()(
  "PidgeonDraftInProgress",
  { retryAfterSeconds: Schema.Int }
) {
  readonly code = "idempotency_conflict" as const;
  readonly status = 409;
  readonly details = { reason: "in_progress" } as const;
  override get message() {
    return `Another call is still sending this draft, so this attempt did nothing. Send the same draft again in ${this.retryAfterSeconds} ${this.retryAfterSeconds === 1 ? "second" : "seconds"} for its answer.`;
  }
}
/**
 * Pidgeon hasn't said whether this email left: Patchy issued its one send and never heard back,
 * or found it neither sent nor held. Patchy never sends it again. The same draft key asks again;
 * a new one writes a new email, which may mean two.
 */
export class Unconfirmed extends Schema.TaggedError<Unconfirmed>()("PidgeonUnconfirmed", {}) {
  readonly code = "idempotency_conflict" as const;
  readonly status = 409;
  readonly details = { reason: "unconfirmed" } as const;
  override get message() {
    return "Pidgeon hasn't said whether this email left, and Patchy never sends it twice. Send the same draft again later to ask again; a new draft key writes a new email, which may mean two.";
  }
}

export const Errors = Schema.Union([
  ConnectionNotDeclared,
  ConnectionRefused,
  ...Access.Errors.members,
  RateLimited,
  BudgetSpent,
  DraftMismatch,
  DraftInProgress,
  Unconfirmed,
  Source.Forbidden,
  Source.ExfiltrationBlocked,
  Source.NotFound,
  Source.Invalid,
  Source.MailRefused,
  Source.Unavailable,
  Source.Timeout,
  Source.Busy,
  Runtime.InvalidRequest,

  Runtime.TooLarge
]);
const isError = Schema.is(Errors);
const MAX_LABELS = registry["pidgeon.snapshot.labels"].default;
/** How long a send's claim outlives its call's deadline, after which no call of it can send. */
const CLAIM_MARGIN_MS = 30_000;
type Json = typeof Schema.Json.Type;

// ---------- Pidgeon's answers, as far as Patchy reads them ----------

const LabelRef = Schema.Struct({ id: Schema.String, name: Schema.String, colour: Schema.String });
const LabelRow = Schema.Struct({ ...LabelRef.fields, inbox_id: Schema.String });
const ThreadRow = Schema.Struct({
  id: Schema.String,
  inbox_id: Schema.String,
  subject: Schema.NullOr(Schema.String),
  folder: Schema.Literals(pidgeonFolders),
  status: Schema.Literals(pidgeonThreadStatuses),
  labels: Schema.Array(LabelRef),
  message_count: Schema.Int,
  unread_count: Schema.Int,
  last_message_at: Schema.NullOr(Schema.String),
  created_at: Schema.String
});
const MessageRow = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  inbox_id: Schema.String,
  direction: Schema.Literals(["in", "out"]),
  status: Schema.String,
  from: Schema.Struct({
    address: Schema.String,
    name: Schema.optionalKey(Schema.NullOr(Schema.String))
  }),
  to: Schema.Array(Schema.String),
  cc: Schema.optionalKey(Schema.Array(Schema.String)),
  subject: Schema.NullOr(Schema.String),
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  test: Schema.Boolean,
  is_held: Schema.Boolean,
  created_at: Schema.String,
  attachments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        filename: Schema.String,
        content_type: Schema.String,
        size: Schema.Int
      })
    )
  ),
  firewall: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        verdict: Schema.optionalKey(Schema.Literals(["clean", "suspicious"])),
        signals: Schema.Array(Schema.Struct({ kind: Schema.String }))
      })
    )
  )
});
type MessageRow = typeof MessageRow.Type;
const page = <Row extends Schema.Top>(row: Row) =>
  Schema.Struct({
    data: Schema.Array(row),
    has_more: Schema.Boolean,
    next_cursor: Schema.NullOr(Schema.String)
  });
const ThreadWithMessages = Schema.Struct({ ...ThreadRow.fields, messages: page(MessageRow) });
const DraftRow = Schema.Struct({
  id: Schema.String,
  inbox_id: Schema.String,
  thread_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.String
});
const SentRow = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  status: Schema.String
});

/** Pidgeon's answer read through `schema`, its other fields dropped; unreadable is unavailable. */
const reader = <A>(schema: Schema.Decoder<A>) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (answer: Source.Answer) =>
    decode(answer.body).pipe(Effect.mapError(() => new Source.Unavailable({ stage: "response" })));
};
const read = {
  thread: reader(ThreadRow),
  threads: reader(page(ThreadRow)),
  conversation: reader(ThreadWithMessages),
  message: reader(MessageRow),
  messages: reader(page(MessageRow)),
  labels: reader(Schema.Struct({ data: Schema.Array(LabelRow) })),
  draft: reader(DraftRow),
  sent: reader(SentRow)
};

// ---------- what a patch sees ----------

const label = (row: typeof LabelRef.Type): typeof PidgeonLabel.Type => ({
  id: row.id,
  name: row.name,
  colour: row.colour
});
const thread = (row: typeof ThreadRow.Type): typeof PidgeonThread.Type => ({
  id: row.id,
  subject: row.subject,
  status: row.status,
  folder: row.folder,
  labels: row.labels.map(label),
  messageCount: row.message_count,
  unreadCount: row.unread_count,
  lastMessageAt: row.last_message_at,
  createdAt: row.created_at
});
const firewall = (value: MessageRow["firewall"]) =>
  value === undefined || value === null
    ? null
    : {
        verdict: value.verdict ?? (value.signals.length === 0 ? "clean" : "suspicious"),
        // The kinds it found, once each; never a signal's detail, which quotes the hidden text.
        kinds: [...new Set(value.signals.map((signal) => signal.kind))]
      };
const party = (email: string, name: string | null = null) => ({ email, name });
/** A message as a patch sees it; a held one keeps only who sent it, when, and the verdict. */
const message = (row: MessageRow): typeof PidgeonMessage.Type => ({
  id: row.id,
  threadId: row.thread_id,
  from: party(row.from.address, row.from.name ?? null),
  to: row.to.map((email) => party(email)),
  cc: (row.cc ?? []).map((email) => party(email)),
  subject: row.is_held ? null : row.subject,
  createdAt: row.created_at,
  test: row.test,
  held: row.is_held,
  text: row.is_held ? "" : (row.text ?? ""),
  firewall: firewall(row.firewall),
  attachments: row.is_held
    ? []
    : (row.attachments ?? []).map((file) => ({
        id: file.id,
        filename: file.filename,
        contentType: file.content_type,
        size: file.size
      }))
});

// ---------- the boundary ----------

/** What one operation knows beyond its input: the connection's inbox as the call found it. */
interface Context {
  readonly inbox: Call.Held<Connection, Source.Credentials, Sender>;
}
/** A write knows the patch too, whose draft keys are its own, and its call's deadline. */
interface Drafting extends Context {
  readonly patchId: string;
  readonly deadline: number;
}
const inboxId = ({ inbox }: Context) => inbox.connection.display.inboxId;
const segment = (value: string) => encodeURIComponent(value);

/**
 * Refuses a whole answer that carries anything of another inbox: Pidgeon answered more than it
 * was asked, so none of it is shown.
 */
const ours = (context: Context, rows: ReadonlyArray<{ readonly inbox_id: string }>) =>
  rows.every((row) => row.inbox_id === inboxId(context))
    ? Effect.void
    : Effect.fail(new Source.Unavailable({ stage: "response" }));

/** The inbox's own labels, up to what a snapshot keeps; one of another inbox fails the call. */
const labelsOf = Effect.fn("PidgeonOperations.labelsOf")(function* (context: Context) {
  const listed = yield* context.inbox.session
    .call({ method: "GET", path: `/email/inboxes/${segment(inboxId(context))}/labels` })
    .pipe(Effect.flatMap(read.labels));
  yield* ours(context, listed.data);
  return listed.data.slice(0, MAX_LABELS).map(label);
});
/** A label id the inbox has; any other answers `not_found`, as an unknown one does. */
const ownLabel = Effect.fn("PidgeonOperations.ownLabel")(function* (
  context: Context,
  labelId: string
) {
  if (!(yield* labelsOf(context)).some((item) => item.id === labelId))
    return yield* new Source.NotFound({});
});
/** The conversation, when it says it's the inbox's; any other answers `not_found`. */
const ownThread = Effect.fn("PidgeonOperations.ownThread")(function* (
  context: Context,
  id: string,
  query: Source.Request["query"] = { limit: 1 }
) {
  const found = yield* context.inbox.session
    .call({ method: "GET", path: `/email/threads/${segment(id)}`, query })
    .pipe(Effect.flatMap(read.conversation));
  if (found.inbox_id !== inboxId(context) || found.id !== id) return yield* new Source.NotFound({});
  return found;
});
/**
 * A message read by id, when it says it's the inbox's. A held one's 403 says nothing about where
 * it is, so it answers `not_found` like any message Patchy can't show is the inbox's.
 */
const ownMessage = Effect.fn("PidgeonOperations.ownMessage")(function* (
  context: Context,
  id: string
) {
  const found = yield* context.inbox.session
    .call({ method: "GET", path: `/email/messages/${segment(id)}`, query: { body: "clean" } })
    .pipe(
      Effect.catchTags({ PidgeonHeld: () => Effect.fail(new Source.NotFound({})) }),
      Effect.flatMap(read.message)
    );
  if (found.inbox_id !== inboxId(context) || found.id !== id) return yield* new Source.NotFound({});
  return found;
});

/** What an operation can fail with before its refusal is put as the wire says. */
export type Failure =
  | Source.CallError
  | BudgetSpent
  | DraftMismatch
  | DraftInProgress
  | Unconfirmed
  | ConnectionStore.ConnectionStorageFailed
  | ConnectionStore.ConnectionMutationUnavailable
  | ConnectionStore.ConnectionNotFound
  | Schema.SchemaError
  | Runtime.SourceUnavailable
  | ChangeUnconfirmed;
export type Needs = ConnectionStore.ConnectionStore | Cryptography.Cryptography;
type Step<In, C extends Context = Context> = (
  context: C,
  input: In
) => Effect.Effect<Json, Failure, Needs>;
/** One operation and its result, encoded through its own wire schema: nothing else leaves. */
const step = <In, A, I extends Json, C extends Context = Context>(
  output: Schema.Codec<A, I>,
  run: (context: C, input: In) => Effect.Effect<A, Failure, Needs>
): Step<In, C> => {
  const encode = Schema.encodeEffect(output);
  return (context, input) => run(context, input).pipe(Effect.flatMap(encode));
};

type Reads = typeof pidgeonReads;
type ReadInputs = { readonly [K in PidgeonReadOperation]: Reads[K]["input"]["Type"] };
const reads: { readonly [K in PidgeonReadOperation]: Step<ReadInputs[K]> } = {
  "threads.list": step(
    pidgeonReads["threads.list"].output,
    Effect.fnUntraced(function* (context: Context, input: ReadInputs["threads.list"]) {
      if (input.labelId !== undefined) yield* ownLabel(context, input.labelId);
      const listed = yield* context.inbox.session
        .call({
          method: "GET",
          path: "/email/threads",
          query: {
            inbox_id: inboxId(context),
            status: input.status,
            folder: input.folder,
            label_id: input.labelId,
            limit: input.limit,
            cursor: input.cursor
          }
        })
        .pipe(Effect.flatMap(read.threads));
      yield* ours(context, listed.data);
      return { threads: listed.data.map(thread), nextCursor: listed.next_cursor };
    })
  ),
  "threads.get": step(
    pidgeonReads["threads.get"].output,
    Effect.fnUntraced(function* (context: Context, input: ReadInputs["threads.get"]) {
      const limit = yield* ContractLimits.get("pidgeon.thread.messages");
      const found = yield* ownThread(context, input.id, {
        body: "clean",
        limit,
        cursor: input.cursor
      });
      // Every message must be this conversation's, on the inbox: anything else fails it whole.
      yield* ours(context, found.messages.data);
      if (found.messages.data.some((row) => row.thread_id !== found.id))
        return yield* new Source.Unavailable({ stage: "response" });
      const shown = thread(found);
      return {
        thread: shown,
        labels: shown.labels,
        messages: found.messages.data.map(message),
        nextCursor: found.messages.next_cursor
      };
    })
  ),
  "messages.get": step(
    pidgeonReads["messages.get"].output,
    Effect.fnUntraced(function* (context: Context, input: ReadInputs["messages.get"]) {
      return message(yield* ownMessage(context, input.id));
    })
  ),
  "messages.search": step(
    pidgeonReads["messages.search"].output,
    Effect.fnUntraced(function* (context: Context, input: ReadInputs["messages.search"]) {
      const listed = yield* context.inbox.session
        .call({
          method: "GET",
          path: "/email/search",
          query: {
            q: input.text,
            inbox_id: inboxId(context),
            body: "clean",
            limit: input.limit,
            cursor: input.cursor
          }
        })
        .pipe(Effect.flatMap(read.messages));
      yield* ours(context, listed.data);
      return {
        hits: listed.data.map((row) => ({
          messageId: row.id,
          threadId: row.thread_id,
          from: party(row.from.address, row.from.name ?? null),
          to: row.to,
          subject: row.is_held ? null : row.subject,
          preview:
            row.is_held || row.text === undefined || row.text === null
              ? null
              : row.text.slice(0, 200),
          hasAttachments: !row.is_held && (row.attachments ?? []).length > 0,
          held: row.is_held,
          createdAt: row.created_at
        })),
        nextCursor: listed.next_cursor
      };
    })
  ),
  "labels.list": step(pidgeonReads["labels.list"].output, (context) =>
    labelsOf(context).pipe(Effect.map((labels) => ({ labels })))
  )
};

// ---------- sending once ----------

/**
 * The ledger's name for a draft: the connection, the patch and the draft key, hashed, so two
 * patches' drafts never collide and the draft key itself never leaves Patchy. Not the key's
 * revision, so Replace key between attempts changes nothing.
 */
export const draftKey = (connectionId: string, patchId: string, draft: string) =>
  Cryptography.Cryptography.use((cryptography) =>
    cryptography.sha256(JSON.stringify(["pidgeon.send", connectionId, patchId, draft]))
  );

/** The states in which no attempt under a draft key has issued its send. */
const unsent: ReadonlySet<Ledger.State> = new Set(["writing", "drafted", "refused"]);
/**
 * A send or reply that an earlier attempt under its draft key may have sent is marked before
 * anything can refuse it, so every refusal on the call says the email may have left. That is a row
 * of the same email past `drafted`, or one another attempt holds under a live claim, which may send
 * it at any moment. A row of another email says nothing of this one. The row is only read; one that
 * can't be read leaves the call unresolved, as it can't rule an earlier send out.
 */
const earlierSend = (write: PidgeonWriteInput, context: Call.PlanContext) => {
  const { companyId, patchId, connectionId } = context;
  if (
    (write.operation !== "messages.send" && write.operation !== "messages.reply") ||
    patchId === null
  )
    return Effect.void;
  return Effect.gen(function* () {
    const store = yield* ConnectionStore.ConnectionStore;
    const draft = yield* draftKey(connectionId, patchId, write.input.idempotencyKey);
    const digest = yield* digestOf(write);
    const now = yield* Clock.currentTimeMillis;
    yield* unresolved;
    const found = yield* store.readDraft({ companyId, connectionId, draft, now });
    yield* resolved(
      found !== undefined && found.digest === digest && (found.live || !unsent.has(found.state))
    );
  }).pipe(Effect.ignore);
};

const DAY_MS = 86_400_000;
/** Pidgeon's refusals of a send that say nothing left, so the draft key is free again. */
const nothingLeft = (error: Source.CallError | Runtime.SourceUnavailable) =>
  error._tag === "PidgeonInvalid" ||
  error._tag === "PidgeonRateLimited" ||
  error._tag === "PidgeonForbidden" ||
  error._tag === "PidgeonExfiltrationBlocked" ||
  error._tag === "PidgeonMailRefused";
/**
 * The send's refusals that left nothing, exactly those that free its draft key: Pidgeon's own
 * "nothing left", and a 401, refused before anything ran. Any other failure of the send may have
 * sent the email, a 404 or 409 included, so its answer is `Unconfirmed`.
 */
const sendRefused = (error: Source.CallError) =>
  nothingLeft(error) || error._tag === "PidgeonKeyRejected";

/** One email as a patch asked for it: the operation and its validated input, never its key. */
type Email =
  | { readonly operation: "messages.reply"; readonly input: WriteInputs["messages.reply"] }
  | { readonly operation: "messages.send"; readonly input: WriteInputs["messages.send"] };

/** The email's digest: what was asked, never anything read back from Pidgeon. */
const digestOf = (email: Email) =>
  Cryptography.Cryptography.use((cryptography) =>
    cryptography.sha256(
      JSON.stringify(
        email.operation === "messages.reply"
          ? [email.operation, email.input.id, email.input.text, email.input.cc ?? []]
          : [
              email.operation,
              email.input.to,
              email.input.cc ?? [],
              email.input.subject,
              email.input.text
            ]
      )
    )
  );

/** `Re: <subject>`, once. */
const reply = (subject: string | null) =>
  subject === null || subject.trim() === ""
    ? undefined
    : /^re:/i.test(subject.trim())
      ? subject
      : `Re: ${subject}`;

/**
 * The draft Pidgeon is to write for this email, in the connection's inbox. A reply reads its
 * target first: the new API needs `to`, so it comes from the target, a received message's sender
 * or the recipients of one the inbox sent, with its subject and `reply_to` naming it. A held
 * target or another inbox's answers `not_found`, as Pidgeon itself does for a foreign one.
 */
const draftBody = Effect.fn("PidgeonOperations.draftBody")(function* (
  context: Context,
  email: Email
) {
  if (email.operation === "messages.send")
    return {
      to: email.input.to,
      ...(email.input.cc === undefined ? {} : { cc: email.input.cc }),
      subject: email.input.subject,
      text: email.input.text
    };
  const target = yield* ownMessage(context, email.input.id);
  const subject = reply(target.subject);
  return {
    to: target.direction === "in" ? [target.from.address] : target.to,
    ...(email.input.cc === undefined ? {} : { cc: email.input.cc }),
    ...(subject === undefined ? {} : { subject }),
    text: email.input.text,
    reply_to: target.id
  };
});

/**
 * One attempt at one email, by the state its draft key's row is in. A worker claims the row
 * before it talks to Pidgeon and changes it only while the claim is its own; it issues a draft's
 * one send only after recording `sending`, and never sends a draft found `sending` or `held`. It
 * looks instead: a held email Pidgeon still keeps, or the sent message, both in the inbox.
 * Anything else is `Unconfirmed`, and the row is left as it is.
 */
const sendOnce = Effect.fn("PidgeonOperations.sendOnce")(function* (
  context: Drafting,
  email: Email
) {
  const { connection } = context.inbox;
  const store = yield* ConnectionStore.ConnectionStore;
  const cryptography = yield* Cryptography.Cryptography;
  const now = yield* Clock.currentTimeMillis;
  const key: Ledger.Key = {
    companyId: connection.companyId,
    connectionId: connection.id,
    draft: yield* draftKey(connection.id, context.patchId, email.input.idempotencyKey),
    now
  };
  const owner = yield* cryptography.randomUUID;
  const budget = yield* ContractLimits.get("pidgeon.sends.daily");
  const digest = yield* digestOf(email);
  yield* unresolved;
  const claim = yield* store
    .claimDraft({
      ...key,
      digest,
      owner,
      until: context.deadline + CLAIM_MARGIN_MS,
      day: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(now)),
      budget
    })
    .pipe(
      // A claim whose answer was lost is read back: the row with this attempt's token and email
      // is this attempt's to carry on with. Anything else is the storage's failure, and unless
      // the ledger shows no row, an earlier attempt under this key may have sent the email. A
      // read that fails too leaves the call unresolved.
      Effect.catchTags({
        ConnectionStorageFailed: (failed) =>
          store
            .readDraft(key)
            .pipe(
              Effect.flatMap((found) =>
                found !== undefined && found.owner === owner && found.digest === digest
                  ? Effect.succeed<Ledger.Claim>({ _tag: "Claimed", row: found, discard: null })
                  : resolved(found !== undefined).pipe(Effect.andThen(Effect.fail(failed)))
              )
            )
      })
    );
  // Another worker's live claim, a sent row, or a row of this email past `drafted`: an earlier
  // attempt may have sent it, and every failure from here on says so.
  yield* resolved(
    claim._tag === "Busy" ||
      claim._tag === "Sent" ||
      (claim._tag === "Claimed" && !unsent.has(claim.row.state))
  );
  switch (claim._tag) {
    case "Gone":
      return yield* new ConnectionStore.ConnectionNotFound({
        companyId: connection.companyId,
        lookup: { id: connection.id }
      });
    case "Spent":
      return yield* new BudgetSpent({
        budget,
        retryAfterSeconds: Math.ceil((DAY_MS - (now % DAY_MS)) / 1_000)
      });
    case "Busy":
      return yield* new DraftInProgress({ retryAfterSeconds: claim.retryAfterSeconds });
    case "Mismatch":
      return yield* new DraftMismatch({});
    case "Sent":
      return {
        status: "sent",
        messageId: claim.messageId,
        threadId: claim.threadId,
        replayed: true
      } satisfies typeof PidgeonSent.Type;
    case "Claimed":
      break;
  }

  /**
   * Records `change` while the claim is this worker's: whether it still was. A change whose answer
   * was lost is read back: done if the row shows it with this worker's claim (or, released, with
   * its state), lost if another worker holds it, and otherwise the storage's failure.
   */
  const commit = Effect.fnUntraced(function* (
    change: Omit<Ledger.Change, keyof Ledger.Key | "owner">
  ): Effect.fn.Return<
    boolean,
    ConnectionStore.ConnectionStorageFailed | ConnectionStore.ConnectionMutationUnavailable
  > {
    const at = yield* Clock.currentTimeMillis;
    const done = yield* store
      .recordDraft({ ...key, now: at, owner, ...change })
      .pipe(Effect.result);
    if (done._tag === "Success") return done.success;
    const failed = done.failure;
    if (failed._tag !== "ConnectionStorageFailed") return yield* failed;
    const found = yield* store.readDraft(key).pipe(Effect.catch(() => Effect.fail(failed)));
    if (
      found !== undefined &&
      found.state === change.state &&
      (found.owner === owner || (change.release === true && found.owner === null))
    )
      return true;
    if (found !== undefined && found.owner !== null && found.owner !== owner) return false;
    return yield* failed;
  });
  /** A claim this worker lost: it stops, sending nothing more. */
  const lost = uncertain.pipe(
    Effect.andThen(Effect.fail(new DraftInProgress({ retryAfterSeconds: 1 })))
  );
  /** Throws away a draft Patchy won't send; one already gone is fine, and so is a failure. */
  const discard = (id: string) =>
    context.inbox.session
      .call({ method: "DELETE", path: `/email/drafts/${segment(id)}` })
      .pipe(Effect.ignore);
  const sent = (
    status: "sent" | "held",
    answer: { readonly id: string; readonly thread_id: string },
    replayed: boolean
  ): typeof PidgeonSent.Type => ({
    status,
    messageId: answer.id,
    threadId: answer.thread_id,
    replayed
  });

  /** `sending` or `held`: never send; look at what Pidgeon kept of the draft. */
  const look = Effect.fnUntraced(function* (draftId: string) {
    const draft = yield* context.inbox.session
      .call({ method: "GET", path: `/email/drafts/${segment(draftId)}` })
      .pipe(Effect.flatMap(read.draft), Effect.option);
    if (Option.isSome(draft)) {
      const threadId = draft.value.thread_id ?? null;
      if (
        draft.value.id !== draftId ||
        draft.value.inbox_id !== inboxId(context) ||
        draft.value.status !== "held" ||
        threadId === null
      )
        return yield* new Unconfirmed({});
      yield* commit({ state: "held", messageId: draftId, threadId, release: true });
      return sent("held", { id: draftId, thread_id: threadId }, true);
    }
    const message = yield* context.inbox.session
      .call({ method: "GET", path: `/email/messages/${segment(draftId)}` })
      .pipe(Effect.flatMap(read.message), Effect.option);
    if (
      Option.isNone(message) ||
      message.value.id !== draftId ||
      message.value.inbox_id !== inboxId(context) ||
      message.value.direction !== "out" ||
      message.value.status !== "sent"
    )
      return yield* new Unconfirmed({});
    yield* commit({
      state: "sent",
      messageId: draftId,
      threadId: message.value.thread_id,
      release: true
    });
    return sent("sent", { id: draftId, thread_id: message.value.thread_id }, true);
  });

  /** `drafted`: record `sending`, then issue the draft's one send. */
  const issue = Effect.fnUntraced(function* (draftId: string) {
    // The key is opened before `sending` is recorded: one that won't open leaves the draft
    // `drafted`, never `sending` with nothing sent, so the next attempt can still send it.
    yield* context.inbox.credentials.pipe(
      Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
    );
    if (!(yield* commit({ state: "sending" }))) return yield* lost;
    const answer = yield* context.inbox.session
      .call({ method: "POST", path: `/email/drafts/${segment(draftId)}/send` }, sendRefused)
      .pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            // Pidgeon said no in its own words, and nothing left: the key is free again.
            if (nothingLeft(error)) {
              yield* commit({ state: "refused", release: true });
              yield* discard(draftId);
              return yield* error;
            }
            // A 401 is refused before anything runs, so nothing left and the key is free; this
            // draft is never sent again. The next attempt, once the key is replaced, takes the row
            // over and writes a new draft, and the takeover deletes this one, which the row keeps.
            if (error._tag === "PidgeonKeyRejected") {
              yield* commit({ state: "refused", release: true });
              return yield* error;
            }
            return yield* new Unconfirmed({});
          })
        )
      );
    const row = yield* read.sent(answer).pipe(Effect.option);
    if (
      Option.isNone(row) ||
      row.value.id !== draftId ||
      (answer.status !== 201 && answer.status !== 202)
    )
      return yield* new Unconfirmed({});
    const status =
      answer.status === 201 && row.value.status === "sent"
        ? "sent"
        : answer.status === 202 && row.value.status === "held"
          ? "held"
          : undefined;
    if (status === undefined) return yield* new Unconfirmed({});
    // Pidgeon has answered: what it said is the answer, recorded or not.
    yield* commit({
      state: status,
      messageId: draftId,
      threadId: row.value.thread_id,
      release: true
    }).pipe(Effect.ignore);
    return sent(status, row.value, false);
  });

  /** `writing`: write the draft in the inbox and record it, then issue its send. */
  const write = Effect.fnUntraced(function* () {
    // Refused in Pidgeon's own words, or a reply target Patchy can't show is the inbox's:
    // nothing was written, and the key is free again. A 401 waits for a key that works.
    const refused = (error: Source.CallError | Runtime.SourceUnavailable) =>
      error._tag !== "SourceUnavailable" &&
      Source.isDecided(error) &&
      error._tag !== "PidgeonKeyRejected"
        ? commit({ state: "refused", release: true }).pipe(Effect.ignore)
        : Effect.void;
    const body = yield* draftBody(context, email).pipe(Effect.tapError(refused));
    const answer = yield* context.inbox.session
      .call({
        method: "POST",
        path: `/email/inboxes/${segment(inboxId(context))}/drafts`,
        body
      })
      .pipe(Effect.tapError(refused));
    const draft = yield* read.draft(answer);
    // A draft Patchy hasn't shown is the inbox's is never touched, not even to delete it.
    if (draft.inbox_id !== inboxId(context))
      return yield* new Source.Unavailable({ stage: "response" });
    if (!(yield* commit({ state: "drafted", draftId: draft.id }))) {
      yield* discard(draft.id);
      return yield* lost;
    }
    return yield* issue(draft.id);
  });

  const row = claim.row;
  if (claim.discard !== null) yield* discard(claim.discard);
  return yield* Effect.gen(function* () {
    switch (row.state) {
      case "writing":
      case "refused":
        return yield* write();
      case "drafted":
        return row.draftId === null ? yield* write() : yield* issue(row.draftId);
      case "sending":
      case "held":
        return row.draftId === null ? yield* new Unconfirmed({}) : yield* look(row.draftId);
      case "sent":
        return row.messageId === null || row.threadId === null
          ? yield* new Unconfirmed({})
          : sent("sent", { id: row.messageId, thread_id: row.threadId }, true);
    }
  }).pipe(
    // However the attempt ends, a claim it still holds ends with it; the row stays as it is.
    Effect.ensuring(store.releaseDraft({ ...key, owner }).pipe(Effect.ignore))
  );
});

type Writes = typeof pidgeonWrites;
type WriteInputs = { readonly [K in PidgeonWriteOperation]: Writes[K]["input"]["Type"] };
const writes: { readonly [K in PidgeonWriteOperation]: Step<WriteInputs[K], Drafting> } = {
  "messages.reply": step(
    pidgeonWrites["messages.reply"].output,
    (context: Drafting, input: WriteInputs["messages.reply"]) =>
      sendOnce(context, { operation: "messages.reply", input })
  ),
  "messages.send": step(
    pidgeonWrites["messages.send"].output,
    (context: Drafting, input: WriteInputs["messages.send"]) =>
      sendOnce(context, { operation: "messages.send", input })
  ),
  "threads.update": step(
    pidgeonWrites["threads.update"].output,
    Effect.fnUntraced(function* (context: Drafting, input: WriteInputs["threads.update"]) {
      yield* ownThread(context, input.id);
      const changed = yield* context.inbox.session
        .call(
          {
            method: "PATCH",
            path: `/email/threads/${segment(input.id)}`,
            body: { status: input.status }
          },
          Source.isDecided
        )
        .pipe(
          Effect.flatMap(read.thread),
          Effect.catchTags({
            PidgeonUnavailable: (cause) => Effect.fail(new ChangeUnconfirmed({ cause }))
          })
        );
      yield* ours(context, [changed]);
      return thread(changed);
    })
  ),
  "threads.label": step(
    pidgeonWrites["threads.label"].output,
    Effect.fnUntraced(function* (context: Drafting, input: WriteInputs["threads.label"]) {
      yield* ownThread(context, input.id);
      yield* ownLabel(context, input.labelId);
      const changed = yield* context.inbox.session
        .call(
          {
            method: "POST",
            path: `/email/threads/${segment(input.id)}/labels`,
            body: { label_id: input.labelId }
          },
          Source.isDecided
        )
        .pipe(
          Effect.flatMap(read.thread),
          Effect.catchTags({
            PidgeonUnavailable: (cause) => Effect.fail(new ChangeUnconfirmed({ cause }))
          })
        );
      yield* ours(context, [changed]);
      return { labels: changed.labels.map(label) };
    })
  ),
  "threads.unlabel": step(
    pidgeonWrites["threads.unlabel"].output,
    Effect.fnUntraced(function* (context: Drafting, input: WriteInputs["threads.unlabel"]) {
      yield* ownThread(context, input.id);
      yield* ownLabel(context, input.labelId);
      const changed = yield* context.inbox.session
        .call(
          {
            method: "DELETE",
            path: `/email/threads/${segment(input.id)}/labels/${segment(input.labelId)}`
          },
          Source.isDecided
        )
        .pipe(
          Effect.flatMap(read.thread),
          Effect.catchTags({
            PidgeonUnavailable: (cause) => Effect.fail(new ChangeUnconfirmed({ cause }))
          })
        );
      yield* ours(context, [changed]);
      return { labels: changed.labels.map(label) };
    })
  )
};

const readOne = <K extends PidgeonReadOperation>(context: Context, name: K, input: ReadInputs[K]) =>
  reads[name](context, input);
const writeOne = <K extends PidgeonWriteOperation>(
  context: Drafting,
  name: K,
  input: WriteInputs[K]
) => writes[name](context, input);

const MAX_RECORD = 500;
const isPidgeonId = Schema.is(PidgeonId);
const isAddress = Schema.is(PidgeonEmail);
const isStatus = Schema.is(PidgeonThreadStatus);
/** Each part of a Recent calls line is checked on its own: a bad one is null, and dropped. */
const operationName = (value: unknown) =>
  typeof value === "string" &&
  (Object.hasOwn(pidgeonReads, value) || Object.hasOwn(pidgeonWrites, value))
    ? value
    : null;
const idOf = (value: unknown) => (isPidgeonId(value) ? value : null);
const addresses = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter(isAddress) : [];
/** At most `max` characters, cut by code point, with an ellipsis when cut. */
const clipped = (value: string, max: number) => {
  const characters = Array.from(value);
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : value;
};
export type Connection = Extract<ConnectionStore.Connection, { readonly integration: "pidgeon" }>;
export interface Sender {
  /**
   * One request to Pidgeon. `decided` marks the request that changes something, as it reaches the
   * transport, and names Pidgeon's refusals of it that leave nothing changed.
   */
  readonly call: (
    request: Source.Request,
    decided?: (error: Source.CallError) => boolean
  ) => Effect.Effect<Source.Answer, Source.CallError | Runtime.SourceUnavailable>;
}
const project = (error: Failure): Runtime.RuntimeError => {
  switch (error._tag) {
    case "PidgeonKeyRejected":
      return new ConnectionRefused({ cause: error });
    case "PidgeonRateLimited":
      return new RateLimited({
        limit: error.limit,
        ...(error.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: error.retryAfterSeconds }),
        cause: error
      });
    case "PidgeonHeld":
      return new Source.NotFound({});
    case "PidgeonConflict":
      return new Source.Invalid({ details: error.details });
    case "PidgeonTooLarge":
      return new Runtime.TooLarge({ maxBytes: error.maxBytes, limitId: "runtime.result.bytes" });
    default:
      return isError(error) ||
        error._tag === "SourceUnavailable" ||
        error._tag === "PidgeonChangeUnconfirmed"
        ? error
        : new Runtime.SourceUnavailable({ cause: error });
  }
};
const recent: Call.Recent = {
  parts: (args) => {
    if (!Predicate.isObject(args)) return [];
    const name = operationName(args.operation);
    if (name === null) return [];
    const input = Predicate.isObject(args.input) ? args.input : {};
    const id = idOf(input.id);
    if (name === "messages.send" || name === "messages.reply") {
      const second =
        name === "messages.send"
          ? typeof input.subject === "string"
            ? `“${clipped(input.subject, 150)}”`
            : null
          : id;
      const recipients = [
        ...addresses(name === "messages.send" ? input.to : []).map((address, index) => ({
          address,
          first: index === 0,
          group: "to"
        })),
        ...addresses(input.cc).map((address, index) => ({
          address,
          first: index === 0,
          group: "cc"
        }))
      ];
      const listed: Array<string> = [];
      let length = name.length + (second === null ? 0 : second.length + 1);
      for (const [index, recipient] of recipients.entries()) {
        const separator = recipient.first ? ` ${recipient.group} ` : ", ";
        const left = recipients.length - index - 1;
        if (
          length +
            separator.length +
            recipient.address.length +
            (left === 0 ? 0 : ` +${left} more`.length) >
          MAX_RECORD
        ) {
          listed.push(`+${recipients.length - index} more`);
          break;
        }
        if (recipient.first) listed.push(recipient.group);
        else listed[listed.length - 1] += ",";
        listed.push(recipient.address);
        length += separator.length + recipient.address.length;
      }
      return [name, second, ...listed];
    }
    switch (name) {
      case "threads.update":
        return [name, id, isStatus(input.status) ? input.status : null];
      case "threads.label":
      case "threads.unlabel":
        return [name, id, idOf(input.labelId)];
      case "threads.list": {
        const label = idOf(input.labelId);
        return [name, label === null ? null : `label ${label}`];
      }
      case "threads.get":
      case "messages.get":
        return [name, id];
      default:
        return [name];
    }
  },
  rows: (value) => {
    if (!Predicate.isObject(value)) return null;
    for (const key of ["threads", "messages", "hits", "labels"] as const) {
      const items = value[key];
      if (Array.isArray(items)) return items.length;
    }
    return null;
  }
};
class ChangeUnconfirmed extends Schema.TaggedError<ChangeUnconfirmed>()(
  "PidgeonChangeUnconfirmed",
  { cause: Source.Unavailable }
) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  override get message() {
    return "Pidgeon didn't confirm the change; making it again is safe.";
  }
}
const encodeSimulated = {
  "messages.send": Schema.encodeUnknownEffect(pidgeonWrites["messages.send"].output),
  "messages.reply": Schema.encodeUnknownEffect(pidgeonWrites["messages.reply"].output),
  "threads.update": Schema.encodeUnknownEffect(pidgeonWrites["threads.update"].output),
  "threads.label": Schema.encodeUnknownEffect(pidgeonWrites["threads.label"].output),
  "threads.unlabel": Schema.encodeUnknownEffect(pidgeonWrites["threads.unlabel"].output)
};
const decodeDevRead = Schema.decodeUnknownEffect(PidgeonDevRead, { onExcessProperty: "error" });
const simulate = Effect.fn("Pidgeon.simulate")(function* (
  snapshot: PidgeonSnapshot,
  write: PidgeonWriteInput
) {
  const cryptography = yield* Cryptography.Cryptography;
  const value =
    write.operation === "messages.send" || write.operation === "messages.reply"
      ? {
          status: "sent" as const,
          messageId: yield* cryptography.internalId("dev"),
          threadId: yield* cryptography.internalId("dev"),
          replayed: false
        }
      : write.operation === "threads.update"
        ? {
            id: write.input.id,
            subject: null,
            status: write.input.status,
            folder: "inbox" as const,
            labels: [],
            messageCount: 0,
            unreadCount: 0,
            lastMessageAt: null,
            createdAt: DateTime.formatIso(yield* DateTime.now)
          }
        : {
            labels:
              write.operation === "threads.label"
                ? snapshot.labels.filter((label) => label.id === write.input.labelId)
                : []
          };
  return yield* encodeSimulated[write.operation](value);
});
export const operations: Call.Rows<
  typeof pidgeonWire,
  Connection,
  Source.Credentials,
  Sender,
  Failure,
  Needs,
  PidgeonSnapshot
> = {
  read: Call.read<
    Connection,
    Source.Credentials,
    Sender,
    typeof PidgeonDevRead.Type,
    Failure,
    Needs
  >({
    output: Schema.Json,
    run: (held, args) => readOne({ inbox: held }, args.operation, args.input),
    failure: project,
    recent
  }),
  write: Call.write<
    Connection,
    Source.Credentials,
    Sender,
    PidgeonWriteInput,
    Failure,
    Needs,
    PidgeonSnapshot
  >({
    output: Schema.Json,
    check: earlierSend,
    run: (held, args, context) =>
      writeOne(
        { inbox: held, patchId: context.patchId!, deadline: context.deadline },
        args.operation,
        args.input
      ),
    failure: project,
    recent,
    simulate
  })
};
export const callDefinition: Call.Integration<
  typeof pidgeonWire,
  Connection,
  Source.Credentials,
  Sender,
  Failure,
  Needs,
  Source.Source,
  PidgeonSnapshot
> = {
  wire: pidgeonWire,
  operations,
  target,
  writable: (connection) => connection.display.access === "send",
  parseCredentials: (secret) =>
    Source.parseCredentials(secret).pipe(
      Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
    ),
  ...Call.slotted<Connection, Source.Credentials, Sender, Source.Busy, Source.Source>(
    (display) => display.inboxId,
    Effect.gen(function* () {
      const source = yield* Source.Source;
      // Live dev reads carry no Binding. Only the published write sender needs it.
      const binding = yield* Effect.serviceOption(Binding.Binding);
      return {
        withSlot: source.withSlot,
        session: (held, until) => ({
          call: (request, decided) =>
            Effect.gen(function* () {
              const credentials = yield* held.credentials.pipe(
                Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
              );
              return yield* source.call(
                Redacted.make(credentials.key),
                request,
                until,
                decided !== undefined && Option.isSome(binding)
                  ? (attempt) =>
                      WriteDispatch.once(attempt, { decided }).pipe(
                        Effect.provideService(Binding.Binding, binding.value)
                      )
                  : undefined
              );
            })
        })
      };
    })
  )
};
export const devReads: {
  readonly [pidgeonWire.operations.read.op]: DevRead<Source.Source | Cryptography.Cryptography>;
} = {
  "pidgeon.read": {
    resource: (args) => encodeRecent(recent.parts(args)),
    rowCount: recent.rows,
    run: (target, args) =>
      decodeDevRead(args).pipe(
        Effect.mapError((cause) => new Runtime.InvalidRequest({ cause })),
        Effect.flatMap((input) =>
          Call.run(callDefinition, "read", target, input, {
            companyId: target.companyId,
            patchId: null,
            deadline: target.deadline,
            door: "dev",
            alias: target.alias ?? target.connection.handle
          })
        )
      )
  }
};
export const makeHandlers = Effect.gen(function* () {
  const source = yield* Source.Source;
  const connections = yield* ConnectionStore.ConnectionStore;
  const cryptography = yield* Cryptography.Cryptography;
  return Call.handlers(
    callDefinition,
    (effect) =>
      effect.pipe(
        Effect.provideService(Source.Source, source),
        Effect.provideService(ConnectionStore.ConnectionStore, connections),
        Effect.provideService(Cryptography.Cryptography, cryptography)
      ),
    () => new ConnectionNotDeclared({})
  );
});

const answers: {
  readonly [K in PidgeonReadOperation]: (value: unknown) => Option.Option<typeof Schema.Json.Type>;
} = {
  "threads.list": Schema.decodeUnknownOption(pidgeonReads["threads.list"].output),
  "threads.get": Schema.decodeUnknownOption(pidgeonReads["threads.get"].output),
  "messages.get": Schema.decodeUnknownOption(pidgeonReads["messages.get"].output),
  "messages.search": Schema.decodeUnknownOption(pidgeonReads["messages.search"].output),
  "labels.list": Schema.decodeUnknownOption(pidgeonReads["labels.list"].output)
};
/** What `patchy dev` runs: reads through the instance's dev door, sends simulated. */
export const devHandlers = Effect.fn("PidgeonDev.handlers")(function* (
  instance: DevDoor.Instance,
  connections: (typeof DeclarationMetadata.Type)["pidgeon"],
  simulated: (write: DevHandlers.Simulated) => Effect.Effect<void>
): Effect.fn.Return<
  { readonly "pidgeon.read": Runtime.JsonHandler; readonly "pidgeon.write": Runtime.JsonHandler },
  never,
  Cryptography.Cryptography | HttpClient.HttpClient
> {
  return yield* DevHandlers.handlers(callDefinition, {
    instance,
    connections,
    simulated,
    writable: (snapshot) => snapshot.access === "send",
    notDeclared: () => new ConnectionNotDeclared({}),
    decode: (args, value) =>
      answers[(args as { readonly operation: PidgeonReadOperation }).operation](value)
  });
});
