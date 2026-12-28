/**
 * Sending from a mailbox an admin lets patches send from: `send` and `reply`. A key is one email,
 * by the ledger in `Senders.ts`: an earlier attempt answers first, so a repeat works even once the
 * message it replied to is gone; then the SMTP login; then the viewer and the connection again;
 * then the email is recorded and handed over, which nothing interrupts. An answer that never came
 * leaves the key unconfirmed for good, since sending it again could send it twice.
 */
import {
  ImapEmail,
  type ImapMessageRef,
  type ImapSend,
  type ImapSent,
  imapSends,
  type ImapSnapshot
} from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import { registry } from "@patchy/limits/registry";
import { Binding, Runtime, WriteDispatch } from "@patchy/runtime/core";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Call from "../Call.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as Compose from "./Compose.js";
import type * as Senders from "./Senders.js";
import * as Smtp from "./Smtp.js";
import type * as ImapSource from "./Source.js";
import { ForeignRef } from "./read/Errors.js";

// ---------- refusals a patch sees ----------

/** Asked again about a key that isn't free: nothing more was sent. */
export class SendConflict extends Schema.TaggedError<SendConflict>()("ImapSendConflict", {
  reason: Schema.Literals(["mismatch", "in_progress", "unconfirmed"]),
  retryAfterSeconds: Schema.optionalKey(Schema.Int)
}) {
  readonly code = "idempotency_conflict" as const;
  readonly status = 409;
  get details() {
    return { reason: this.reason };
  }
  override get message() {
    return {
      mismatch:
        "This idempotencyKey already went with a different email, so nothing was sent. Use a new key for each email a person writes.",
      in_progress:
        "This email is still being sent by another call, so nothing more was sent. Ask again with the same key.",
      unconfirmed:
        "The mail server never said whether it took this email, so it may have gone out. Patchy won't send it again with this key: check with the recipient or the Sent folder before sending it under a new one."
    }[this.reason];
  }
}

/** The SMTP server refused the connection's sending login, now or earlier: nothing was sent. */
export class SendingPaused extends Schema.TaggedError<SendingPaused>()("ImapSendingPaused", {}) {
  readonly code = "auth_failed" as const;
  readonly status = 409;
  override get message() {
    return "The mail server refused this connection's login for sending, so nothing was sent and Patchy stopped trying. Reading still works. An admin can change sending or test the connection at /settings/integrations.";
  }
}

/** The mail server said no to the email, or couldn't be reached: nothing was sent. */
export class NotSent extends Schema.TaggedError<NotSent>()("ImapNotSent", {
  reason: Schema.String,
  reply: Schema.optionalKey(Schema.String),
  permanent: Schema.Boolean
}) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  get details() {
    return {
      reason: this.reason,
      ...(this.reply === undefined ? {} : { reply: this.reply, permanent: this.permanent })
    };
  }
  override get message() {
    return this.reply === undefined
      ? "The mail server couldn't be reached or no longer meets what Patchy needs, so nothing was sent. An admin can Test the connection at /settings/integrations, which names what changed."
      : `The mail server refused this email, so nothing was sent. It said: ${this.reply}`;
  }
}

/** Sending was changed, paused or turned off after the call began. */
export class SendingChanged extends Schema.TaggedError<SendingChanged>()("ImapSendingChanged", {}) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  readonly details = { reason: "connection_changed" } as const;
  override get message() {
    return "This connection's sending changed while the call waited, so nothing was sent. Try again.";
  }
}

/** The connection's emails for the day are used up. */
export class BudgetSpent extends Schema.TaggedError<BudgetSpent>()("ImapBudgetSpent", {
  budget: Schema.Int,
  retryAfterSeconds: Schema.Int
}) {
  readonly code = "source_rate_limited" as const;
  readonly status = 429;
  readonly details = { limit: "budget" } as const;
  override get message() {
    return `This connection already sent its ${this.budget} emails for today, so nothing was sent. The count starts again at 00:00 UTC.`;
  }
}

/** More addresses than one email goes to, each counted once. */
export class TooManyRecipients extends Schema.TaggedError<TooManyRecipients>()(
  "ImapTooManyRecipients",
  {}
) {
  readonly code = "invalid_request" as const;
  readonly status = 400;
  override get message() {
    return `One email goes to at most ${MAX_RECIPIENTS} addresses, To and CC together. Nothing was sent.`;
  }
}

export const Errors = Schema.Union([
  SendConflict,
  SendingPaused,
  NotSent,
  SendingChanged,
  BudgetSpent,
  TooManyRecipients,
  Compose.CannotReply
]);

// ---------- one email ----------

const MAX_RECIPIENTS = registry["imap.send.recipients"].default;
/** Kept back from the call's deadline, so an answer is recorded and returned before it's cut off. */
const RESERVE_MS = 1_000;
/** The longest an answer waits for its record, within that reserve. */
const RECORD_MS = 700;
/** The longest a sent email's answer waits for its copy in the Sent folder. */
const COPY_MS = 5_000;

type Inputs = { readonly [K in ImapSend]: (typeof imapSends)[K]["input"]["Type"] };
type Connection = typeof ConnectionStore.ImapConnection.Type;
type Refusal = Runtime.RuntimeError;
type Needs =
  Smtp.Smtp | ConnectionStore.ConnectionStore | Cryptography.Cryptography | Binding.Binding;

/** What an email needs of the mailbox it's sent from, each through a session of the reads' pool. */
export interface Mailbox<R> {
  /** The caller and the connection, checked again after a wait. */
  readonly again: Effect.Effect<void, Refusal>;
  readonly original: (
    ref: typeof ImapMessageRef.Type
  ) => Effect.Effect<Compose.Original, Refusal, R>;
  /** Files a copy in the Sent folder, tried once: whether it's there. */
  readonly file: (message: Uint8Array) => Effect.Effect<boolean, Refusal, R>;
}
type Held<R> = Call.Held<Connection, ImapSource.Credentials, Mailbox<R>>;

const isEmail = Schema.is(ImapEmail);
/** To and CC with each address once, or a refusal past what one email goes to. */
const recipients = (to: ReadonlyArray<string>, cc: ReadonlyArray<string> = []) => {
  const main = Compose.distinct(to);
  const copied = Compose.distinct(cc, main);
  return main.length + copied.length > MAX_RECIPIENTS
    ? Effect.fail(new TooManyRecipients({}))
    : Effect.succeed({ to: main, cc: copied });
};

/** The email a call asked for: what its key stands for, never anything read from the mailbox. */
const asked = {
  send: ({ to, cc, subject, text }: Inputs["send"]) => ["send", to, cc ?? [], subject, text],
  reply: ({ ref, cc, text }: Inputs["reply"]) => [
    "reply",
    [ref.connection, ref.folder, ref.uidValidity, ref.uid],
    cc ?? [],
    text
  ]
};
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const ledgerKey = Effect.fnUntraced(function* <K extends ImapSend>(
  name: K,
  input: Inputs[K],
  context: { readonly companyId: string; readonly patchId: string | null },
  connectionId: string
) {
  const { sha256 } = yield* Cryptography.Cryptography;
  return {
    companyId: context.companyId,
    connectionId,
    key: yield* sha256(encodeJson(["imap.send", context.patchId, input.idempotencyKey])),
    digest: yield* sha256(encodeJson((asked[name] as (input: Inputs[K]) => unknown)(input)))
  } satisfies Senders.Key;
});

const unavailable = (cause: unknown) => new Runtime.SourceUnavailable({ cause });

/** What a key that was used before answers, or its refusal. */
const repeated = (found: Senders.Earlier): Effect.Effect<typeof ImapSent.Type, SendConflict> => {
  switch (found._tag) {
    case "Sent":
      return Effect.succeed({
        ok: true,
        messageId: found.messageId,
        refused: found.refused,
        savedToSent: found.savedToSent,
        replayed: true
      });
    case "Mismatch":
      return Effect.fail(new SendConflict({ reason: "mismatch" }));
    case "InProgress":
      return Effect.fail(
        new SendConflict({ reason: "in_progress", retryAfterSeconds: found.retryAfterSeconds })
      );
    case "Unconfirmed":
      return Effect.fail(new SendConflict({ reason: "unconfirmed" }));
  }
};

/** Seconds until the day's budget starts again, at 00:00 UTC. */
const untilTomorrow = (now: number) => Math.ceil((86_400_000 - (now % 86_400_000)) / 1_000);

/**
 * Records what became of an email. One that can't be saved never changes what the server answered,
 * and one that takes too long goes on by itself, so a slow database never holds the answer past
 * the call's deadline.
 */
const recorded = <E, R>(what: string, effect: Effect.Effect<void, E, R>) =>
  effect.pipe(
    Effect.retry({ times: 1 }),
    Effect.catch((error) => Effect.logError(`An email ${what}, and recording it failed.`, error)),
    Effect.forkDetach,
    Effect.flatMap((fiber) => Effect.timeoutOption(Fiber.await(fiber), RECORD_MS)),
    Effect.asVoid
  );

/** Marks the call's dispatch; a call with no binding has none to mark. */
const mark = (marking: Effect.Effect<void, never, Binding.Binding>) =>
  Effect.flatMap(Effect.serviceOption(Binding.Binding), (binding) =>
    Option.isSome(binding)
      ? marking.pipe(Effect.provideService(Binding.Binding, binding.value))
      : Effect.void
  );
/**
 * Asks the ledger about a key. Until it answers, nothing rules out that an earlier attempt sent the
 * email; and once it says one did, or may have, a refusal of this call never says nothing was sent.
 */
const asking = <A extends { readonly _tag: string } | undefined, E, R>(
  lookup: Effect.Effect<A, E, R>
) =>
  mark(WriteDispatch.unresolved).pipe(
    Effect.andThen(lookup),
    Effect.tap((found) =>
      mark(
        WriteDispatch.resolved(
          found?._tag === "Sent" || found?._tag === "InProgress" || found?._tag === "Unconfirmed"
        )
      )
    )
  );

type Prepared = Pick<Compose.Email, "to" | "cc" | "subject" | "thread">;
const deliver = Effect.fn("Imap.deliver")(function* <R>(
  held: Held<R>,
  key: Senders.Key,
  text: string,
  deadline: number,
  prepare: Effect.Effect<Prepared, Refusal, R>
) {
  const { mail } = yield* ConnectionStore.ConnectionStore;
  const sending = held.connection.sending;
  // `writable` admitted the call, so this is a connection changed since.
  if (sending === null) return yield* new SendingChanged({});
  const before = yield* asking(mail.look(key)).pipe(Effect.mapError(unavailable));
  if (before !== undefined) return yield* repeated(before);
  // Another call may send this very email while this one is still getting ready: a refusal asks the
  // ledger again before it says nothing was sent.
  return yield* attemptOnce(held, sending, key, text, deadline, prepare).pipe(
    Effect.tapError(() => asking(mail.look(key)).pipe(Effect.ignore))
  );
});

/** Sends an email whose key the ledger holds nothing for, unless it does by the time it's ready. */
const attemptOnce = Effect.fn("Imap.attemptOnce")(function* <R>(
  held: Held<R>,
  sending: Senders.Sending,
  key: Senders.Key,
  text: string,
  deadline: number,
  prepare: Effect.Effect<Prepared, Refusal, R>
) {
  const { mail } = yield* ConnectionStore.ConnectionStore;
  const smtp = yield* Smtp.Smtp;
  if (sending.paused !== null) return yield* new SendingPaused({});
  const prepared = yield* prepare;
  const { randomUUID } = yield* Cryptography.Cryptography;
  const ownId = `${yield* randomUUID}@${sending.address.slice(sending.address.lastIndexOf("@") + 1)}`;
  const message = yield* Compose.compose({
    ...prepared,
    from: { address: sending.address, name: sending.name },
    text,
    messageId: ownId,
    date: DateTime.toDateUtc(yield* DateTime.now)
  });
  const login = yield* mail.credentials(held.connection, sending.revision).pipe(
    Effect.flatMap(Smtp.unseal),
    Effect.mapError((error) =>
      error._tag === "ConnectionChanged" ? new SendingChanged({}) : unavailable(error)
    )
  );
  const attempt = { connectionId: key.connectionId, key: key.key, messageId: `<${ownId}>` };
  const budget = yield* ContractLimits.get("imap.sends.daily");
  const until = deadline - RESERVE_MS;
  const accepted = yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* smtp.open(Smtp.settings(login), until).pipe(
        Effect.catchTags({
          SmtpLoginRefused: (error) =>
            recorded(
              "wasn't sent as its login was refused",
              mail.pause(held.connection.id, sending.revision, error.reply)
            ).pipe(Effect.andThen(Effect.fail(new SendingPaused({})))),
          SmtpUnreachable: (error) =>
            Effect.fail(new NotSent({ reason: error.code, permanent: false }))
        })
      );
      yield* held.session.again;
      // Waiting for the claim can be cut off; from the claim to the recorded answer, nothing can. A
      // claim cut off as it was saved sent nothing, so its key is given back.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claim = yield* restore(
            asking(mail.claim({ ...key, ...attempt, revision: sending.revision, budget }))
          ).pipe(
            Effect.onError(() => recorded("was never sent", mail.settle(attempt, "refused"))),
            Effect.mapError(unavailable)
          );
          switch (claim._tag) {
            case "Claimed":
              break;
            case "Changed":
              return yield* new SendingChanged({});
            case "Spent":
              return yield* new BudgetSpent({
                budget,
                retryAfterSeconds: untilTomorrow(yield* Clock.currentTimeMillis)
              });
            default:
              return yield* repeated(claim);
          }
          const envelope = { from: sending.address, to: [...prepared.to, ...prepared.cc] };
          const answer = yield* WriteDispatch.once(session.send(envelope, message, until), {
            decided: (error) => error._tag !== "SmtpUnconfirmed"
          }).pipe(
            Effect.tapError((error) =>
              error._tag === "SmtpUnconfirmed"
                ? Effect.void
                : recorded("was refused", mail.settle(attempt, "refused"))
            ),
            Effect.catchTags({
              SmtpUnconfirmed: () => Effect.fail(new SendConflict({ reason: "unconfirmed" })),
              SmtpRefused: ({ reply, permanent }) =>
                Effect.fail(new NotSent({ reason: "refused", reply, permanent })),
              SmtpUnreachable: (error) =>
                Effect.fail(new NotSent({ reason: error.code, permanent: false }))
            })
          );
          // A server that puts its own Message-ID in place of Patchy's says which it is.
          const sent = {
            messageId: answer.messageId ?? attempt.messageId,
            refused: answer.refused
          };
          yield* recorded("was sent", mail.settle(attempt, sent));
          return { ok: true as const, ...sent, savedToSent: false, replayed: false };
        })
      );
    })
  );
  if (accepted.replayed || !sending.saveCopy) return accepted;
  // Best effort, once: the email is gone, whatever becomes of its copy.
  const left = Math.min(COPY_MS, until - (yield* Clock.currentTimeMillis));
  const savedToSent =
    left > 0 &&
    (yield* held.session.file(message).pipe(
      Effect.timeoutOrElse({ duration: left, orElse: () => Effect.succeed(false) }),
      Effect.catch(() => Effect.succeed(false))
    ));
  if (savedToSent) yield* recorded("was sent and filed", mail.saved(attempt));
  return { ...accepted, savedToSent };
});

/**
 * Whether this key's email may already have gone, found before anything can refuse the call: from
 * then on a refusal, such as a paused connection's, says `applied: "unknown"` and never `false`.
 */
const earlierSend = <K extends ImapSend>(name: K, input: Inputs[K], context: Call.PlanContext) =>
  Effect.gen(function* () {
    const { mail } = yield* ConnectionStore.ConnectionStore;
    const key = yield* ledgerKey(name, input, context, context.connectionId);
    yield* asking(mail.look(key));
  }).pipe(Effect.ignore);

// ---------- the rows ----------

/**
 * An email in recent calls as it was asked for, never its text: a send's subject and recipients,
 * and who a reply copies, since the call doesn't name who it answers.
 */
const recent = (name: ImapSend): Call.Recent => ({
  parts: (args) => {
    if (!Predicate.isObject(args)) return [name];
    const listed = (value: unknown) =>
      Array.isArray(value) ? value.filter((item): item is string => isEmail(item)) : [];
    const people = [...listed(args.to), ...listed(args.cc)];
    const subject =
      typeof args.subject === "string"
        ? args.subject.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, "").slice(0, 150)
        : "";
    return [
      name,
      subject === "" ? null : `“${subject}”`,
      people.length === 0
        ? null
        : `to ${people.slice(0, 3).join(", ")}${people.length > 3 ? ` +${people.length - 3} more` : ""}`
    ];
  },
  rows: () => null
});

const simulated = Effect.gen(function* () {
  const { internalId } = yield* Cryptography.Cryptography;
  return {
    ok: true as const,
    messageId: `<${yield* internalId("dev")}@patchy.invalid>`,
    refused: [],
    savedToSent: false,
    replayed: false
  };
});

/** `send` and `reply`, over a mailbox whose own operations read the original and file the copy. */
export const rows = <R>() => ({
  send: Call.write<
    Connection,
    ImapSource.Credentials,
    Mailbox<R>,
    Inputs["send"],
    Refusal,
    Needs | R,
    ImapSnapshot
  >({
    output: imapSends.send.output,
    check: (input, context) =>
      Effect.andThen(recipients(input.to, input.cc), earlierSend("send", input, context)),
    run: (held, input, context) =>
      Effect.gen(function* () {
        const key = yield* ledgerKey("send", input, context, held.connection.id);
        const { subject, text } = input;
        return yield* deliver(
          held,
          key,
          text,
          context.deadline,
          Effect.map(recipients(input.to, input.cc), (people) => ({ ...people, subject }))
        );
      }),
    failure: (error) => error,
    recent: recent("send"),
    simulate: (_snapshot, input) => Effect.andThen(recipients(input.to, input.cc), simulated)
  }),
  reply: Call.write<
    Connection,
    ImapSource.Credentials,
    Mailbox<R>,
    Inputs["reply"],
    Refusal,
    Needs | R,
    ImapSnapshot
  >({
    output: imapSends.reply.output,
    check: (input, context) =>
      input.ref.connection === context.connectionId
        ? earlierSend("reply", input, context)
        : Effect.fail(new ForeignRef({})),
    run: (held, input, context) =>
      Effect.gen(function* () {
        const key = yield* ledgerKey("reply", input, context, held.connection.id);
        const prepare = Effect.gen(function* () {
          const original = yield* held.session.original(input.ref);
          const own = held.connection.sending?.address ?? "";
          const answer = yield* Effect.fromResult(Compose.answering(original, own, isEmail));
          return { ...answer, ...(yield* recipients([answer.to], input.cc)) };
        });
        return yield* deliver(held, key, input.text, context.deadline, prepare);
      }),
    failure: (error) => error,
    recent: recent("reply"),
    simulate: () => simulated
  })
});
