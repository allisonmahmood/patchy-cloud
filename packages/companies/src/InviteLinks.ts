/**
 * Invite links: how a self-hosted instance's invitations reach people, beside Clerk's email and
 * development's recording (`InviteMail.ts`). Inviting sends nothing; it makes a link the admin
 * copies and hands over. Where the server is given this service, People makes links instead of
 * sending invitations; Patchy Cloud and development are never given it.
 *
 * - A link carries a random token, 32 bytes as base64url, which is shown once, when it is made,
 *   as `Made.link`. The invite keeps only the token's SHA-256, in `invites.link_token_hash`,
 *   unique when present, and nothing reads the token back.
 * - A link is made only for an address an account can be made for (core's `isAccountEmail`, the
 *   rule sign-in holds accounts to), so every link made is one that can be accepted.
 * - A pending invite's New link (`renew`) replaces the hash, so the earlier link stops working,
 *   and moves the expiry on, so an expired invite works again. It is checked under the invite's
 *   row lock against the expiry its form showed, so a repeat of the same form, such as a reload of
 *   the page showing the new link, makes no other and leaves that link working.
 * - Accepting is the invite page's, in the server (`InvitePage.ts`), which opens a link by its
 *   token (`open`), shows its form from a read that takes no lock (`pending`), and accepts it
 *   under the invite's row lock (`lockPending`), inside the transaction that makes the account
 *   and the person. Expiry, revocation, use and replacement are all checked there, when the link
 *   is used.
 */
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import { Cryptography, InvalidEmail, isAccountEmail } from "@patchy/core";
import * as Companies from "./Companies.js";
import * as Invitations from "./Invitations.js";
import type { AlreadyInCompany } from "./Users.js";

/** Where an invite link opens: the server's invite page, with the token in its query. */
export const path = "/invite";

/** A token as `Cryptography.token` makes one: 32 bytes as unpadded base64url. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * The link doesn't open a pending invite: it was used, revoked or replaced, its invite expired,
 * or it never was one. The hash it carries can't tell these apart, so neither does this.
 */
export class InviteLinkUnavailable extends Schema.TaggedError<InviteLinkUnavailable>()(
  "InviteLinkUnavailable",
  {}
) {
  override get message() {
    return "This invite link doesn't work.";
  }
}

/** A link just made: its invite, and the address carrying its token, shown this once. */
export interface Made {
  readonly invite: Companies.Invite;
  readonly link: Redacted.Redacted<string>;
}

/**
 * New link's answer: the link it made, or, when the invite's expiry had already moved from the
 * one its form showed, nothing made, since another New link made one since.
 */
export type Renewed =
  | ({ readonly repeated: false } & Made)
  | { readonly repeated: true; readonly invite: Companies.Invite };

/** A pending invite a link opens, with what its page shows and the hash its token has now. */
export interface Opened {
  readonly invite: Companies.Invite;
  readonly linkHash: string;
  readonly company: string;
  /** The inviter's name, or null once their user is gone. */
  readonly inviter: string | null;
}

class OpenedRow extends Schema.Class<OpenedRow>("InviteLinks.OpenedRow")({
  ...Companies.Invite.fields,
  linkHash: Schema.String,
  company: Schema.String,
  inviter: Schema.NullOr(Schema.String)
}) {}

export class InviteLinks extends Context.Service<
  InviteLinks,
  {
    /** An invite to `input.email` and its first link, in one transaction. */
    readonly create: (
      input: Companies.InviteInput
    ) => Effect.Effect<
      Made,
      | InvalidEmail
      | Companies.CompanyNotFound
      | AlreadyInCompany
      | Companies.AlreadyInvited
      | SqlError
    >;
    /**
     * A new link for a pending invite, expired or not, ending the earlier one. `shownExpiry` is
     * the expiry, in epoch milliseconds, the form showed; when the invite's has moved since,
     * nothing is made.
     */
    readonly renew: (
      input: Invitations.InviteReference & { readonly shownExpiry?: number }
    ) => Effect.Effect<Renewed, Companies.InviteUnavailable | SqlError>;
    /** The pending, unexpired invite whose link carries `token`, if there is one. */
    readonly open: (token: string) => Effect.Effect<Option.Option<Opened>, SqlError>;
    /** The pending, unexpired invite `inviteId`, while it has a link, read without a lock. */
    readonly pending: (inviteId: string) => Effect.Effect<Opened, InviteLinkUnavailable | SqlError>;
    /**
     * `pending`, locked until the caller's transaction ends, so accepting it, a New link and a
     * revoke wait for each other. Only inside a transaction.
     */
    readonly lockPending: (
      inviteId: string
    ) => Effect.Effect<Opened, InviteLinkUnavailable | SqlError>;
  }
>()("@patchy/companies/InviteLinks") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cryptography = yield* Cryptography.Cryptography;
  const companies = yield* Companies.Companies;
  const base = yield* Config.String("PATCHY_PUBLIC_BASE_URL");
  const dieOnSchemaError = { SchemaError: Effect.die } as const;

  /** Pending invites matching `where`, with their company's and inviter's names. */
  const opened = (where: Statement.Fragment) => sql`
    SELECT i.id, i.company_id AS "companyId", i.email, i.role, i.invited_by AS "invitedBy",
      i.clerk_invitation_id AS "clerkInvitationId", i.created_at AS "createdAt",
      i.expires_at AS "expiresAt", i.revoked_at AS "revokedAt", i.consumed_at AS "consumedAt",
      i.link_token_hash AS "linkHash", c.name AS company, u.name AS inviter
    FROM invites i JOIN companies c ON c.id = i.company_id
      LEFT JOIN users u ON u.id = i.invited_by
    WHERE ${where} AND i.revoked_at IS NULL AND i.consumed_at IS NULL`;
  const byHash = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: OpenedRow,
    execute: (hash) => opened(sql`i.link_token_hash = ${hash}`)
  });
  const byId = (id: string) => opened(sql`i.id = ${id} AND i.link_token_hash IS NOT NULL`);
  const findById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: OpenedRow,
    execute: byId
  });
  const lockedById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: OpenedRow,
    execute: (id) => sql`${byId(id)} FOR UPDATE OF i`
  });
  /** The row as `Opened`, while its invite hasn't expired. */
  const live = Effect.fnUntraced(function* (row: Option.Option<OpenedRow>) {
    const now = yield* Clock.currentTimeMillis;
    if (Option.isNone(row) || row.value.expiresAt.getTime() <= now) return Option.none<Opened>();
    const { linkHash, company, inviter, ...invite } = row.value;
    return Option.some<Opened>({
      invite: new Companies.Invite(invite),
      linkHash,
      company,
      inviter
    });
  });

  /** A new token for `invite`, its hash kept and its expiry set to `expiresAt`, in epoch ms. */
  const attach = Effect.fnUntraced(function* (invite: Companies.Invite, expiresAt: number) {
    const token = yield* cryptography.token();
    yield* sql`UPDATE invites SET link_token_hash = ${yield* cryptography.sha256(token)},
      expires_at = to_timestamp(${expiresAt / 1_000}) WHERE id = ${invite.id}`;
    return {
      invite: new Companies.Invite({
        ...invite,
        expiresAt: DateTime.toDateUtc(DateTime.makeUnsafe(expiresAt))
      }),
      link: Redacted.make(new URL(`${path}?token=${token}`, base).href)
    } satisfies Made;
  });

  const create = Effect.fn("InviteLinks.create")(function* (input: Companies.InviteInput) {
    const email = input.email.trim().toLowerCase();
    if (!isAccountEmail(email)) return yield* new InvalidEmail({ email });
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const invite = yield* companies.createInvite({ ...input, email });
        return yield* attach(invite, invite.expiresAt.getTime());
      })
    );
  });

  const renew = Effect.fn("InviteLinks.renew")(
    (input: Invitations.InviteReference & { readonly shownExpiry?: number }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const invite = yield* Invitations.lockPending(input).pipe(
            Effect.provideService(SqlClient.SqlClient, sql)
          );
          if (input.shownExpiry !== undefined && invite.expiresAt.getTime() !== input.shownExpiry)
            return { repeated: true, invite } satisfies Renewed;
          const now = yield* Clock.currentTimeMillis;
          // Always later than the expiry it replaces, so a repeat finds it moved even when it
          // comes within the same millisecond.
          const expiresAt = Math.max(
            now + Companies.INVITATION_LIFETIME_MS,
            invite.expiresAt.getTime() + 1
          );
          return { repeated: false, ...(yield* attach(invite, expiresAt)) } satisfies Renewed;
        })
      )
  );

  const open = Effect.fn("InviteLinks.open")(function* (token: string) {
    if (!TOKEN_SHAPE.test(token)) return Option.none<Opened>();
    const row = yield* byHash(yield* cryptography.sha256(token)).pipe(
      Effect.catchTags(dieOnSchemaError)
    );
    return yield* live(row);
  });

  /** The row's invite, while its link works. */
  const working = Effect.fnUntraced(function* (row: Option.Option<OpenedRow>) {
    const found = yield* live(row);
    if (Option.isNone(found)) return yield* new InviteLinkUnavailable();
    return found.value;
  });
  const pending = Effect.fn("InviteLinks.pending")(function* (inviteId: string) {
    return yield* working(yield* findById(inviteId).pipe(Effect.catchTags(dieOnSchemaError)));
  });
  const lockPending = Effect.fn("InviteLinks.lockPending")(function* (inviteId: string) {
    return yield* working(yield* lockedById(inviteId).pipe(Effect.catchTags(dieOnSchemaError)));
  });

  return InviteLinks.of({ create, renew, open, pending, lockPending });
});

export const layer = Layer.effect(InviteLinks, make);
