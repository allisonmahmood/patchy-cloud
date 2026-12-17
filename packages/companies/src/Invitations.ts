import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import { registry } from "@patchy/limits/registry";
import * as Companies from "./Companies.js";
import * as InviteMail from "./InviteMail.js";
import type { AlreadyInCompany } from "./Users.js";

export interface InviteReference {
  readonly companyId: string;
  readonly inviteId: string;
}

export interface DeliveryResult {
  readonly invite: Companies.Invite;
  readonly mailFailed: boolean;
}

/** A resend, and the expiry its form showed when it came from one. */
export interface ResendInput extends InviteReference {
  /**
   * The expiry the admin's form showed, in epoch milliseconds. A resend that emails moves it, so
   * a repeat of the same form, such as a second press, finds it moved and sends nothing more.
   */
  readonly shownExpiry?: number;
}

export interface ResendResult extends DeliveryResult {
  /** Another resend emailed it since the form was shown, so this one sent nothing. */
  readonly repeated: boolean;
}

const lockPendingRow = SqlSchema.findOneOption({
  Request: Schema.Struct({ companyId: Schema.String, inviteId: Schema.String }),
  Result: Companies.Invite,
  execute: Effect.fn("Invitations.lockPendingRow")(function* ({ companyId, inviteId }) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`
      SELECT id, company_id AS "companyId", email, role, invited_by AS "invitedBy",
        clerk_invitation_id AS "clerkInvitationId", created_at AS "createdAt", expires_at AS "expiresAt",
        revoked_at AS "revokedAt", consumed_at AS "consumedAt"
      FROM invites WHERE id = ${inviteId} AND company_id = ${companyId}
        AND revoked_at IS NULL AND consumed_at IS NULL FOR UPDATE`;
  })
});

const lockPending = Effect.fn("Invitations.lockPending")(function* (input: InviteReference) {
  const row = yield* lockPendingRow(input).pipe(Effect.catchTags({ SchemaError: Effect.die }));
  if (Option.isNone(row))
    return yield* new Companies.InviteUnavailable({ inviteId: input.inviteId });
  return row.value;
});

const sendsPerHour = registry["invites.sends.perHour"].default;

export class InviteSendBusy extends Schema.TaggedError<InviteSendBusy>()("InviteSendBusy", {
  cause: Schema.Defect()
}) {
  override get message() {
    return "Another invitation is still sending. Try again in a moment.";
  }
}

export class InviteSendLimited extends Schema.TaggedError<InviteSendLimited>()(
  "InviteSendLimited",
  {
    retryAfterMinutes: Schema.Int
  }
) {
  override get message() {
    const minutes = this.retryAfterMinutes;
    return `Your company reached its limit of ${sendsPerHour} invite emails per hour. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  }
}

// When the window is full, the oldest of the last N attempts determines the next opening.
const nextSend = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: Schema.Struct({ retryAfterMinutes: Schema.Int }),
  execute: Effect.fn("Invitations.nextSend")(function* (companyId) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`
      SELECT ceil(extract(epoch FROM attempted_at + interval '1 hour' - statement_timestamp()) / 60)::int
        AS "retryAfterMinutes"
      FROM invite_send_attempts
      WHERE company_id = ${companyId} AND attempted_at > statement_timestamp() - interval '1 hour'
      ORDER BY attempted_at DESC OFFSET ${sendsPerHour - 1} LIMIT 1`;
  })
});

// Serialize only this company's sends across hosts. Check before revoking a previous link,
// then hold the lock through delivery so nobody else can spend the last slot in between.
const checkSend = Effect.fn("Invitations.checkSend")(function* (companyId: string) {
  const sql = yield* SqlClient.SqlClient;
  // A slow delivery should not tie up other admins' connections indefinitely.
  yield* sql`SET LOCAL lock_timeout = '3s'`;
  yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`invite-send:${companyId}`}, 0))`.pipe(
    Effect.mapError((cause) =>
      cause.reason._tag === "LockTimeoutError" ? new InviteSendBusy({ cause }) : cause
    )
  );
  yield* sql`SET LOCAL lock_timeout TO DEFAULT`;
  const limited = yield* nextSend(companyId).pipe(Effect.catchTags({ SchemaError: Effect.die }));
  if (Option.isSome(limited)) return yield* new InviteSendLimited(limited.value);
});

const deliver = Effect.fn("Invitations.deliver")(function* (
  invite: Companies.Invite,
  expiresAt: Date
) {
  const sql = yield* SqlClient.SqlClient;
  const mail = yield* InviteMail.InviteMail;
  // Use the database clock on every host. Failed creates count, failed revocations do not.
  yield* sql`DELETE FROM invite_send_attempts WHERE company_id = ${invite.companyId}
    AND attempted_at <= statement_timestamp() - interval '1 hour'`;
  yield* sql`INSERT INTO invite_send_attempts (company_id) VALUES (${invite.companyId})`;
  const id = yield* mail
    .create(invite.email)
    .pipe(Effect.catchTags({ InviteMailError: () => Effect.succeed(null) }));
  if (id === null) return { invite, mailFailed: true };
  yield* sql`
    UPDATE invites SET clerk_invitation_id = ${id},
      expires_at = to_timestamp(${expiresAt.getTime() / 1_000}) WHERE id = ${invite.id}`;
  return {
    invite: new Companies.Invite({ ...invite, clerkInvitationId: id, expiresAt }),
    mailFailed: false
  };
});

// Hold the invite's row lock through delivery and commit. Consumption, revoke and
// resend cannot replace each other's Clerk id; interruption cannot roll back an
// invitation after the external request has already sent its email.
export const create = Effect.fn("Invitations.create")(function* (
  input: Companies.InviteInput
): Effect.fn.Return<
  DeliveryResult,
  | Companies.CompanyNotFound
  | AlreadyInCompany
  | Companies.AlreadyInvited
  | InviteSendBusy
  | InviteSendLimited
  | SqlError,
  Companies.Companies | SqlClient.SqlClient | InviteMail.InviteMail
> {
  const sql = yield* SqlClient.SqlClient;
  const companies = yield* Companies.Companies;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const invite = yield* companies.createInvite(input);
      yield* checkSend(invite.companyId);
      return yield* deliver(invite, invite.expiresAt);
    })
  );
}, Effect.uninterruptible);

export const revoke = Effect.fn("Invitations.revoke")(function* (
  input: InviteReference
): Effect.fn.Return<
  DeliveryResult,
  Companies.InviteUnavailable | SqlError,
  Companies.Companies | SqlClient.SqlClient | InviteMail.InviteMail
> {
  const sql = yield* SqlClient.SqlClient;
  const companies = yield* Companies.Companies;
  const mail = yield* InviteMail.InviteMail;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockPending(input);
      const invite = yield* companies.revokeInvite(input);
      const mailFailed =
        invite.clerkInvitationId === null
          ? false
          : yield* mail.revoke(invite.clerkInvitationId).pipe(
              Effect.as(false),
              Effect.catchTags({
                InvitationNotPending: () => Effect.succeed(false),
                InviteMailError: () => Effect.succeed(true)
              })
            );
      return { invite, mailFailed };
    })
  );
}, Effect.uninterruptible);

export const resend = Effect.fn("Invitations.resend")(function* (
  input: ResendInput
): Effect.fn.Return<
  ResendResult,
  Companies.InviteUnavailable | InviteSendBusy | InviteSendLimited | SqlError,
  SqlClient.SqlClient | InviteMail.InviteMail
> {
  const sql = yield* SqlClient.SqlClient;
  const mail = yield* InviteMail.InviteMail;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      let invite = yield* lockPending(input);
      // Checked under the row lock, so of two presses of one form only the first emails.
      if (input.shownExpiry !== undefined && invite.expiresAt.getTime() !== input.shownExpiry)
        return { invite, mailFailed: false, repeated: true };
      yield* checkSend(invite.companyId);
      if (invite.clerkInvitationId !== null) {
        const revokeFailed = yield* mail.revoke(invite.clerkInvitationId).pipe(
          Effect.as(false),
          // Clerk can commit a revoke whose response never reaches us.
          Effect.catchTags({
            InvitationNotPending: () => Effect.succeed(false),
            InviteMailError: () => Effect.succeed(true)
          })
        );
        if (revokeFailed) return { invite, mailFailed: true, repeated: false };
        yield* sql`UPDATE invites SET clerk_invitation_id = NULL WHERE id = ${invite.id}`;
        invite = new Companies.Invite({ ...invite, clerkInvitationId: null });
      }
      const now = yield* Clock.currentTimeMillis;
      const delivered = yield* deliver(
        invite,
        DateTime.toDateUtc(DateTime.makeUnsafe(now + Companies.INVITATION_LIFETIME_MS))
      );
      return { ...delivered, repeated: false };
    })
  );
}, Effect.uninterruptible);
