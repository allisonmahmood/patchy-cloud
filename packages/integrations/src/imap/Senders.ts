/**
 * What lets a mailbox send, and Patchy's record of each email it sends. A row of `imap_senders` is
 * a connection's sending turned on: its own SMTP login, sealed, and who its mail comes from. It
 * goes with the connection, and no row means patches only read.
 *
 * SMTP has no idempotency, so `imap_sends` is what makes a key one email. A row is written once
 * the SMTP login worked and just before the server hears the email, and settled by its answer. A
 * row left `pending` past `PENDING_SECONDS` may have left: it is never sent again. Its times are
 * the database's, so every host process agrees on them and on the day a budget counts.
 *
 * The connection store runs these over its own database, as it does Pidgeon's ledger.
 */
import { ImapEmail } from "@patchy/api";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Smtp from "./Smtp.js";
import { Credentials, Host, InvalidCredentials, Password, Username } from "./Source.js";

/** The name mail comes from, beside its address. */
export const Name = Schema.String.check(Schema.isPattern(/^[^\x00-\x1f\x7f]{1,100}$/));

/** A login the SMTP server refused: nothing logs in to send until an admin's change or Test works. */
export const Paused = Schema.Struct({ at: Schema.String, reply: Schema.String });

const encodePaused = Schema.encodeSync(Schema.fromJsonString(Paused));
const encodeAddresses = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** Safe to show: where a mailbox sends through, as whom, and whether a refused login paused it. */
export const Sending = Schema.Struct({
  host: Host,
  port: Smtp.Port,
  username: Username,
  address: ImapEmail,
  name: Schema.NullOr(Name),
  /** Patchy files a copy of each email in the mailbox's Sent folder. */
  saveCopy: Schema.Boolean,
  /**
   * New with every change to the row and every login of an admin's that worked, so a call never
   * sends with a login changed under it, nor pauses one that has worked since it began.
   */
  revision: Schema.String,
  paused: Schema.NullOr(Paused)
});
export type Sending = typeof Sending.Type;

// ---------- what an admin submits ----------

/** Sending as an admin asks for it. No password keeps the one stored, for the same login only. */
export const Input = Schema.Struct({
  host: Host,
  port: Smtp.Port,
  username: Username,
  password: Schema.optionalKey(Password),
  address: ImapEmail,
  name: Schema.NullOr(Name),
  saveCopy: Schema.Boolean
});
export type Input = typeof Input.Type;
/**
 * What the mailbox's forms submit as one secret: the mailbox's login, with sending beside it when
 * connecting turns it on, or `sendWithIt` when Replace password was told the SMTP login takes the
 * new password too, by the revision of the sending it asked about; or sending alone, null to turn it off, from Change sending.
 */
const Submission = Schema.Union([
  Schema.Struct({
    ...Credentials.fields,
    sending: Schema.optionalKey(Input),
    sendWithIt: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ sending: Schema.NullOr(Input) })
]);
export type Submission = typeof Submission.Type;
const submissionJson = Schema.fromJsonString(Submission);
const encodeSubmission = Schema.encodeSync(submissionJson);
const decodeSubmission = Schema.decodeUnknownEffect(submissionJson, { onExcessProperty: "error" });
export const submit = (value: Submission) => Redacted.make(encodeSubmission(value));
export const submitted = (secret: Redacted.Redacted<string>) =>
  decodeSubmission(Redacted.value(secret)).pipe(
    Effect.mapError(
      (cause) => new InvalidCredentials({ field: "password", cause: Redacted.make(cause) })
    )
  );

/** A changed SMTP login without its password: the stored one is never sent somewhere new. */
export class PasswordNeeded extends Schema.TaggedError<PasswordNeeded>()(
  "ImapSendingPasswordNeeded",
  {}
) {
  readonly code = "smtp_password_needed";
  readonly status = 422;
  override get message() {
    return "Type the password for this SMTP login. Patchy keeps the stored one only for the server, port and username it was given for.";
  }
}

/** The connection query's `sending`: null for every connection that only reads. */
export const column = (sql: SqlClient.SqlClient) => sql`,
 (SELECT json_build_object('host', s.host, 'port', s.port, 'username', s.username,
    'address', s.address, 'name', s.name, 'saveCopy', s.save_copy, 'revision', s.revision,
    'paused', s.paused)
  FROM imap_senders s WHERE s.connection_id = connections.id) AS "sending"`;

export interface Sealed {
  readonly credentials: string;
  readonly keyId: string;
}

/** Turns sending on, or changes it, under a new revision. Runs in the caller's transaction. */
export const save = Effect.fn("ImapSenders.save")(function* (
  connectionId: string,
  sender: Sending,
  sealed: Sealed
) {
  const sql = yield* SqlClient.SqlClient;
  const paused = sender.paused === null ? null : encodePaused(sender.paused);
  yield* sql`INSERT INTO imap_senders
      (connection_id, host, port, username, address, name, save_copy, credentials, key_id, revision, paused)
    VALUES (${connectionId}, ${sender.host}, ${sender.port}, ${sender.username}, ${sender.address},
      ${sender.name}, ${sender.saveCopy}, ${sealed.credentials}, ${sealed.keyId},
      ${sender.revision}, ${paused}::jsonb)
    ON CONFLICT (connection_id) DO UPDATE SET host = EXCLUDED.host, port = EXCLUDED.port,
      username = EXCLUDED.username, address = EXCLUDED.address, name = EXCLUDED.name,
      save_copy = EXCLUDED.save_copy, credentials = EXCLUDED.credentials,
      key_id = EXCLUDED.key_id, revision = EXCLUDED.revision, paused = EXCLUDED.paused`;
});

/** Turns sending off and forgets its login. What it sent stays recorded, so no key sends twice. */
export const remove = Effect.fn("ImapSenders.remove")(function* (connectionId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM imap_senders WHERE connection_id = ${connectionId}`;
});

/**
 * The sealed login and the revision it is of, or none while sending is off. Asked under the
 * connection's lock, it's the login as it stands: a query that waited for that lock still answers
 * other tables' rows as they were when it began.
 */
export const sealed = Effect.fn("ImapSenders.sealed")(function* (connectionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Sealed & { readonly revision: string }>`SELECT credentials,
      key_id AS "keyId", revision FROM imap_senders WHERE connection_id = ${connectionId}`;
  return rows[0];
});

/** Pauses, only while `revision` is still the row's: a later change, or login that worked, stands. */
export const pause = Effect.fn("ImapSenders.pause")(function* (
  connectionId: string,
  revision: string,
  paused: typeof Paused.Type
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE imap_senders SET paused = ${encodePaused(paused)}::jsonb
    WHERE connection_id = ${connectionId} AND revision = ${revision}`;
});
/** A login that worked, as `next`: any pause is over, and a refusal still on its way is stale. */
export const worked = Effect.fn("ImapSenders.worked")(function* (
  connectionId: string,
  revision: string,
  next: string
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE imap_senders SET paused = NULL, revision = ${next}
    WHERE connection_id = ${connectionId} AND revision = ${revision}`;
});

// ---------- the ledger ----------

/**
 * How long a `pending` email may still be on its way: past an action's longest call, with room.
 * After it, the process that was sending is gone and nobody will learn what became of the email.
 */
export const PENDING_SECONDS = 60;

export interface Key {
  readonly companyId: string;
  readonly connectionId: string;
  /** The patch and its idempotency key, hashed. */
  readonly key: string;
  /** What was asked, hashed: the same key with another email is a mistake, never a resend. */
  readonly digest: string;
}
/** An email the server took, as every later answer to its key repeats it. */
export interface Sent {
  readonly messageId: string;
  readonly refused: ReadonlyArray<string>;
  readonly savedToSent: boolean;
}
/** What a key's row says of an email asked for again. */
export type Earlier =
  | ({ readonly _tag: "Sent" } & Sent)
  | { readonly _tag: "Mismatch" }
  | { readonly _tag: "InProgress"; readonly retryAfterSeconds: number }
  | { readonly _tag: "Unconfirmed" };
/** `Claimed` alone lets a call send. */
export type Claim =
  | { readonly _tag: "Claimed" }
  | Earlier
  /** Sending was turned off, changed or paused, or the connection was, since the call began. */
  | { readonly _tag: "Changed" }
  | { readonly _tag: "Spent" };

interface Row {
  readonly state: "pending" | "sent" | "refused";
  readonly digest: string;
  readonly messageId: string;
  readonly refused: ReadonlyArray<string>;
  readonly savedToSent: boolean;
  readonly age: number;
}
const earlier = (row: Row | undefined, digest: string): Earlier | undefined => {
  // A refused email left nothing, so its key is free, for the same email or another.
  if (row === undefined || row.state === "refused") return undefined;
  if (row.digest !== digest) return { _tag: "Mismatch" };
  if (row.state === "sent")
    return {
      _tag: "Sent",
      messageId: row.messageId,
      refused: row.refused,
      savedToSent: row.savedToSent
    };
  return row.age < PENDING_SECONDS
    ? { _tag: "InProgress", retryAfterSeconds: Math.max(1, PENDING_SECONDS - row.age) }
    : { _tag: "Unconfirmed" };
};
const rowOf = Effect.fnUntraced(function* (key: Key, locked: boolean) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    yield* sql<Row>`SELECT m.state, m.digest, COALESCE(m.sent_id, m.message_id) AS "messageId",
      m.refused, m.saved_to_sent AS "savedToSent",
      floor(extract(epoch FROM (now() - m.created_at)))::int AS age
    FROM imap_sends m JOIN connections c ON c.id = m.connection_id
    WHERE m.connection_id = ${key.connectionId} AND m.key = ${key.key}
      AND c.company_id = ${key.companyId}
    ${locked ? sql`FOR UPDATE OF m` : sql``}`;
  return rows[0];
});

/** What became of the email this key already sent, if it did, before anything else is asked. */
export const look = Effect.fn("ImapSenders.look")(function* (key: Key) {
  return earlier(yield* rowOf(key, false), key.digest);
});

/** One claim of a key: `messageId` is the one it claimed with, new for every attempt. */
export interface Attempt extends Pick<Key, "connectionId" | "key"> {
  readonly messageId: string;
}
const mine = (sql: SqlClient.SqlClient, { connectionId, key, messageId }: Attempt) =>
  sql`connection_id = ${connectionId} AND key = ${key} AND message_id = ${messageId}`;

const today = (sql: SqlClient.SqlClient) =>
  sql`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

/**
 * Records an email as about to go, in one transaction that holds the connection's row, then the
 * sender's, as an admin's changes take them: so sends of one mailbox are counted one at a time, and
 * a pause or a change to its sending lands before this email or after it. Every attempt counts
 * toward the day's budget, refused ones included, as each reached the mail server. Refused rows go
 * once their day is over; every other stays as long as its connection, since its key must never
 * send again.
 */
export const claim = Effect.fn("ImapSenders.claim")(function* (
  input: Key & { readonly revision: string; readonly messageId: string; readonly budget: number }
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* (): Effect.fn.Return<Claim, SqlError, SqlClient.SqlClient> {
      const connected = yield* sql`SELECT 1 FROM connections
        WHERE id = ${input.connectionId} AND company_id = ${input.companyId}
          AND status = 'connected' AND display->'paused' IS NULL FOR SHARE`;
      const senders = yield* sql`SELECT 1 FROM imap_senders
        WHERE connection_id = ${input.connectionId} AND revision = ${input.revision}
          AND paused IS NULL FOR UPDATE`;
      if (connected.length === 0 || senders.length === 0) return { _tag: "Changed" };
      yield* sql`DELETE FROM imap_sends WHERE connection_id = ${input.connectionId}
        AND state = 'refused' AND created_at < ${today(sql)}`;
      const before = earlier(yield* rowOf(input, true), input.digest);
      if (before !== undefined) return before;
      const counted = yield* sql<{ readonly attempts: number }>`SELECT
          COALESCE(sum(attempts), 0)::int AS attempts FROM imap_sends
        WHERE connection_id = ${input.connectionId} AND created_at >= ${today(sql)}`;
      if ((counted[0]?.attempts ?? 0) >= input.budget) return { _tag: "Spent" };
      yield* sql`INSERT INTO imap_sends (connection_id, key, digest, message_id, state, created_at)
        VALUES (${input.connectionId}, ${input.key}, ${input.digest}, ${input.messageId}, 'pending', now())
        ON CONFLICT (connection_id, key) DO UPDATE SET digest = EXCLUDED.digest,
          message_id = EXCLUDED.message_id, state = 'pending', created_at = now(),
          attempts = imap_sends.attempts + 1`;
      return { _tag: "Claimed" };
    })
  );
});

/**
 * What the server answered: it took the email, or nothing left and the key is free again. Only the
 * attempt that claimed the row settles it, by the Message-ID it claimed with: one settled already,
 * whose answer was lost, never touches the attempt that has the key now.
 */
export const settle = Effect.fn("ImapSenders.settle")(function* (
  attempt: Attempt,
  outcome: { readonly messageId: string; readonly refused: ReadonlyArray<string> } | "refused"
) {
  const sql = yield* SqlClient.SqlClient;
  yield* outcome === "refused"
    ? sql`UPDATE imap_sends SET state = 'refused'
        WHERE ${mine(sql, attempt)} AND state = 'pending'`
    : sql`UPDATE imap_sends SET state = 'sent', sent_id = ${outcome.messageId},
          refused = ${encodeAddresses(outcome.refused)}::jsonb
        WHERE ${mine(sql, attempt)} AND state = 'pending'`;
});

/** A copy is in the Sent folder, which later answers to the key say too. */
export const saved = Effect.fn("ImapSenders.saved")(function* (attempt: Attempt) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE imap_sends SET saved_to_sent = true
    WHERE ${mine(sql, attempt)} AND state = 'sent'`;
});

/** Emails the mailbox handed to its mail server today, as its budget counts them. */
export const sentToday = Effect.fn("ImapSenders.sentToday")(function* (
  companyId: string,
  connectionId: string
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly attempts: number }>`SELECT
      COALESCE(sum(m.attempts), 0)::int AS attempts
    FROM imap_sends m JOIN connections c ON c.id = m.connection_id
    WHERE m.connection_id = ${connectionId} AND c.company_id = ${companyId}
      AND m.created_at >= ${today(sql)}`;
  return rows[0]?.attempts ?? 0;
});
