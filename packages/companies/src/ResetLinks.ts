/**
 * Reset links: how someone on a self-hosted instance, which sends no email, gets back into an
 * account whose password they lost. An admin makes one for a person from their menu on People, and
 * when the only admin is locked out, `reset-password` in the container makes one for them
 * (`createFor`). Where the server is given this service, People offers them; Patchy Cloud and
 * development are never given it.
 *
 * - A link carries a random token, 32 bytes as base64url, which is shown once, when it is made, as
 *   `Made.link`. `reset_links` keeps only the token's SHA-256, one row per person, and nothing
 *   reads the token back.
 * - It works once, for 24 hours. Making another replaces the person's row, so the earlier link
 *   stops working; using it, revoking it or deactivating the person deletes the row.
 * - An admin makes one for anyone active in the company but themselves: they change their own
 *   password with their current one. A deactivated person gets none, since no link may sign them
 *   in, and their reactivation revives none. Make's form carries the expiry of the link its row
 *   showed, or none, and a link made since is never replaced by it: a repeat of the form, such as
 *   a reload of the page showing the link, makes no other and leaves that one working. Revoke's
 *   carries it too, and ends only that link.
 * - Making and revoking are checked under the admin's company lock and the person's row lock,
 *   which deactivation and `reset-password` take too, and read the person's link in a statement
 *   of its own once that lock is held, so they see a link made by whoever held it before.
 * - Using one is the reset page's, in the server (`ResetPage.ts`), which opens a link by its token
 *   (`open`), shows its form from a read that takes no lock (`pending`), and sets the password
 *   under the person's row lock (`lockPending`), deleting the link (`consume`) in the same
 *   transaction.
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
import { Cryptography } from "@patchy/core";
import * as Users from "./Users.js";

/** Where a reset link opens: the server's reset page, with the token in its query. */
export const path = "/reset";

/** How long a reset link works once it is made. */
export const LIFETIME_MS = 24 * 60 * 60 * 1_000;

/** A token as `Cryptography.token` makes one: 32 bytes as unpadded base64url. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * The link doesn't open a reset: it was used, revoked or replaced, it expired, its person was
 * deactivated, or it never was one. The hash it carries can't tell these apart, so neither does
 * this.
 */
export class ResetLinkUnavailable extends Schema.TaggedError<ResetLinkUnavailable>()(
  "ResetLinkUnavailable",
  {}
) {
  override get message() {
    return "This reset link doesn't work.";
  }
}

/** An admin asked for a reset link of their own; they change their password with their current one. */
export class OwnResetLink extends Schema.TaggedError<OwnResetLink>()("OwnResetLink", {
  userId: Schema.String
}) {
  override get message() {
    return "Change your own password from your account menu.";
  }
}

/** The person is deactivated: no reset link may sign them in. */
export class ResetDeactivated extends Schema.TaggedError<ResetDeactivated>()("ResetDeactivated", {
  email: Schema.String
}) {
  override get message() {
    return `${this.email} is deactivated. Reactivate them first.`;
  }
}

/**
 * The person `reset-password` was given has no password here to reset: their account signs in
 * some other way, as a person seeded for development or one Clerk holds does.
 */
export class ResetNoPassword extends Schema.TaggedError<ResetNoPassword>()("ResetNoPassword", {
  email: Schema.String
}) {
  override get message() {
    return `${this.email} has no password here.`;
  }
}

/** No person on this instance has the email `reset-password` was given. */
export class ResetAccountNotFound extends Schema.TaggedError<ResetAccountNotFound>()(
  "ResetAccountNotFound",
  { email: Schema.String }
) {
  override get message() {
    return `No one here has the email ${this.email}.`;
  }
}

/** Who a reset link is for, as People names them. */
export interface Person {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

/** A link just made: who it is for, when it stops working, and its address, shown this once. */
export interface Made {
  readonly person: Person;
  readonly expiresAt: Date;
  readonly link: Redacted.Redacted<string>;
  /** Whether it ended an earlier link that still worked. */
  readonly replaced: boolean;
}

/**
 * Make reset link's answer: the link it made, or, when a link was made for the person since the
 * form's row was drawn, nothing made.
 */
export type Created =
  ({ readonly repeated: false } & Made) | { readonly repeated: true; readonly person: Person };

/**
 * Revoke reset link's answer: the link its row showed ended, `revoked` while it still worked, or
 * nothing ended: `none` when no working link is out, `newer` when one was made since the row was
 * drawn, which keeps working.
 */
export interface Revoked {
  readonly person: Person;
  readonly outcome: "revoked" | "none" | "newer";
}

/** A person's reset link a token opens, with what its page shows and the hash it has now. */
export interface Opened {
  readonly userId: string;
  /** What the person's `users.clerk_user_id` holds: their account's id. */
  readonly accountId: string;
  readonly email: string;
  readonly company: string;
  readonly linkHash: string;
}

class PersonRow extends Schema.Class<PersonRow>("ResetLinks.PersonRow")({
  id: Schema.String,
  /** What the person's `users.clerk_user_id` holds: their account's id. */
  accountId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  deactivated: Schema.Boolean
}) {}

class OpenedRow extends Schema.Class<OpenedRow>("ResetLinks.OpenedRow")({
  userId: Schema.String,
  accountId: Schema.String,
  email: Schema.String,
  company: Schema.String,
  linkHash: Schema.String,
  expiresAt: Schema.Date
}) {}

class ExpiryRow extends Schema.Class<ExpiryRow>("ResetLinks.ExpiryRow")({
  expiresAt: Schema.Date
}) {}

class StoredRow extends Schema.Class<StoredRow>("ResetLinks.StoredRow")({
  userId: Schema.String,
  expiresAt: Schema.Date
}) {}

export class ResetLinks extends Context.Service<
  ResetLinks,
  {
    /**
     * When each person in the company with a stored reset link has it stop working, keyed by
     * their user id, including links that already stopped: People shows those still working, and
     * its forms carry what the row was drawn with.
     */
    readonly list: (companyId: string) => Effect.Effect<ReadonlyMap<string, Date>, SqlError>;
    /**
     * A new reset link for `userId`, made by the admin `actorId`, ending any earlier one.
     * `shown` is the expiry, in epoch milliseconds, of the link the form's row was drawn with, or
     * null for none; when another link was made since, nothing is made.
     */
    readonly create: (input: {
      readonly companyId: string;
      readonly actorId: string;
      readonly userId: string;
      readonly shown: number | null;
    }) => Effect.Effect<
      Created,
      Users.RoleForbidden | Users.UserNotFound | OwnResetLink | ResetDeactivated | SqlError
    >;
    /**
     * A new reset link for the person with this email, ending any earlier one: `reset-password`'s,
     * run in the container by whoever runs the instance, for anyone active with a password here,
     * admins included.
     */
    readonly createFor: (
      email: string
    ) => Effect.Effect<Made, ResetAccountNotFound | ResetDeactivated | ResetNoPassword | SqlError>;
    /**
     * Ends `userId`'s reset link, by the admin `actorId`, themselves included, when it is the one
     * whose expiry, in epoch milliseconds, the form's row showed as `shown`.
     */
    readonly revoke: (input: {
      readonly companyId: string;
      readonly actorId: string;
      readonly userId: string;
      readonly shown: number;
    }) => Effect.Effect<Revoked, Users.RoleForbidden | Users.UserNotFound | SqlError>;
    /** The working reset link whose token is `token`, if there is one. */
    readonly open: (token: string) => Effect.Effect<Option.Option<Opened>, SqlError>;
    /** `userId`'s working reset link, read without a lock. */
    readonly pending: (userId: string) => Effect.Effect<Opened, ResetLinkUnavailable | SqlError>;
    /**
     * `pending`, with the person's row and then their link locked until the caller's transaction
     * ends, so using it, a new link, a revoke and a deactivation wait for each other. Only inside a
     * transaction.
     */
    readonly lockPending: (
      userId: string
    ) => Effect.Effect<Opened, ResetLinkUnavailable | SqlError>;
    /** Deletes `userId`'s reset link, once it is used; inside the transaction that used it. */
    readonly consume: (userId: string) => Effect.Effect<void, SqlError>;
  }
>()("@patchy/companies/ResetLinks") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cryptography = yield* Cryptography.Cryptography;
  const base = yield* Config.String("PATCHY_PUBLIC_BASE_URL");
  const dieOnSchemaError = { SchemaError: Effect.die } as const;

  /** A person, locked until the transaction ends. */
  const person = (where: Statement.Fragment) => sql`
    SELECT u.id, u.clerk_user_id AS "accountId", u.name, u.email,
      u.deactivated_at IS NOT NULL AS deactivated
    FROM users u WHERE ${where} FOR UPDATE OF u`;
  const lockedInCompany = SqlSchema.findOneOption({
    Request: Schema.Struct({ companyId: Schema.String, userId: Schema.String }),
    Result: PersonRow,
    execute: ({ companyId, userId }) =>
      person(sql`u.company_id = ${companyId} AND u.id = ${userId}`)
  });
  const lockedByEmail = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: PersonRow,
    execute: (email) => person(sql`u.email = ${email}`)
  });
  const storedFor = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ExpiryRow,
    execute: (userId) =>
      sql`SELECT expires_at AS "expiresAt" FROM reset_links WHERE user_id = ${userId}`
  });
  const stored = SqlSchema.findAll({
    Request: Schema.String,
    Result: StoredRow,
    execute: (companyId) => sql`
      SELECT r.user_id AS "userId", r.expires_at AS "expiresAt"
      FROM reset_links r JOIN users u ON u.id = r.user_id WHERE u.company_id = ${companyId}`
  });
  /** Working links matching `where`, with their person's account and company. */
  const opened = (where: Statement.Fragment) => sql`
    SELECT r.user_id AS "userId", u.clerk_user_id AS "accountId", u.email, c.name AS company,
      r.token_hash AS "linkHash", r.expires_at AS "expiresAt"
    FROM reset_links r JOIN users u ON u.id = r.user_id JOIN companies c ON c.id = u.company_id
    WHERE ${where} AND u.deactivated_at IS NULL`;
  const byHash = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: OpenedRow,
    execute: (hash) => opened(sql`r.token_hash = ${hash}`)
  });
  const byUser = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: OpenedRow,
    execute: (userId) => opened(sql`r.user_id = ${userId}`)
  });
  const lockedByUser = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: OpenedRow,
    execute: (userId) => sql`${opened(sql`r.user_id = ${userId}`)} FOR UPDATE OF r`
  });

  const personOf = (row: PersonRow): Person => ({ id: row.id, name: row.name, email: row.email });

  /**
   * When the stored link of `row`'s person, locked by the caller, stops working, in epoch
   * milliseconds, ended or not, or null without one. It is read by a statement of its own once
   * the lock is held: the statement that waited for the lock reads what was stored before it
   * started, not a link made by whoever held the lock meanwhile.
   */
  const storedExpiry = Effect.fnUntraced(function* (row: PersonRow) {
    const found = yield* storedFor(row.id).pipe(Effect.catchTags(dieOnSchemaError));
    return Option.isSome(found) ? found.value.expiresAt.getTime() : null;
  });

  /**
   * A new token for the person in `row`, locked by the caller, its hash replacing any earlier
   * link's, whose expiry is `earlier`: always later than that, so a repeat finds it moved even
   * when it comes within the same millisecond.
   */
  const attach = Effect.fnUntraced(function* (row: PersonRow, earlier: number | null) {
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = Math.max(now + LIFETIME_MS, (earlier ?? 0) + 1);
    const token = yield* cryptography.token();
    yield* sql`INSERT INTO reset_links (user_id, token_hash, expires_at)
      VALUES (${row.id}, ${yield* cryptography.sha256(token)}, to_timestamp(${expiresAt / 1_000}))
      ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash,
        expires_at = EXCLUDED.expires_at, created_at = clock_timestamp()`;
    return {
      person: personOf(row),
      expiresAt: DateTime.toDateUtc(DateTime.makeUnsafe(expiresAt)),
      link: Redacted.make(new URL(`${path}?token=${token}`, base).href),
      replaced: earlier !== null && earlier > now
    } satisfies Made;
  });

  const list = Effect.fn("ResetLinks.list")(function* (companyId: string) {
    const rows = yield* stored(companyId).pipe(Effect.catchTags(dieOnSchemaError));
    return new Map(rows.map((row) => [row.userId, row.expiresAt]));
  });

  /** The company's person `userId`, locked under the admin `actorId`'s company lock. */
  const lockForAdmin = Effect.fnUntraced(function* (input: {
    readonly companyId: string;
    readonly actorId: string;
    readonly userId: string;
  }) {
    yield* Users.lockAdministrator(input).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const row = yield* lockedInCompany(input).pipe(Effect.catchTags(dieOnSchemaError));
    if (Option.isNone(row))
      return yield* new Users.UserNotFound({ companyId: input.companyId, userId: input.userId });
    return row.value;
  });

  const create = Effect.fn("ResetLinks.create")(
    (input: {
      readonly companyId: string;
      readonly actorId: string;
      readonly userId: string;
      readonly shown: number | null;
    }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (input.actorId === input.userId)
            return yield* new OwnResetLink({ userId: input.userId });
          const row = yield* lockForAdmin(input);
          if (row.deactivated) return yield* new ResetDeactivated({ email: row.email });
          // A link made since the row was drawn is one somebody may already have handed over.
          const stored = yield* storedExpiry(row);
          if (stored !== null && stored !== input.shown)
            return { repeated: true, person: personOf(row) } satisfies Created;
          return { repeated: false, ...(yield* attach(row, stored)) } satisfies Created;
        })
      )
  );

  const createFor = Effect.fn("ResetLinks.createFor")((email: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const normalized = email.trim().toLowerCase();
        const row = yield* lockedByEmail(normalized).pipe(Effect.catchTags(dieOnSchemaError));
        if (Option.isNone(row)) return yield* new ResetAccountNotFound({ email: normalized });
        if (row.value.deactivated) return yield* new ResetDeactivated({ email: row.value.email });
        // Auth owns the passwords. An account without one has nothing a link could replace.
        const password =
          yield* sql`SELECT 1 FROM auth_accounts WHERE user_id = ${row.value.accountId}
          AND provider_id = 'credential' AND password IS NOT NULL`;
        if (password.length === 0) return yield* new ResetNoPassword({ email: row.value.email });
        return yield* attach(row.value, yield* storedExpiry(row.value));
      })
    )
  );

  const revoke = Effect.fn("ResetLinks.revoke")(
    (input: {
      readonly companyId: string;
      readonly actorId: string;
      readonly userId: string;
      readonly shown: number;
    }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* lockForAdmin(input);
          const stored = yield* storedExpiry(row);
          const now = yield* Clock.currentTimeMillis;
          const working = stored !== null && stored > now;
          // A link made since the row was drawn is one somebody may already have handed over.
          if (stored !== input.shown)
            return { person: personOf(row), outcome: working ? "newer" : "none" } satisfies Revoked;
          yield* sql`DELETE FROM reset_links WHERE user_id = ${row.id}`;
          return { person: personOf(row), outcome: working ? "revoked" : "none" } satisfies Revoked;
        })
      )
  );

  /** The row as `Opened`, while its link works. */
  const live = Effect.fnUntraced(function* (row: Option.Option<OpenedRow>) {
    const now = yield* Clock.currentTimeMillis;
    if (Option.isNone(row) || row.value.expiresAt.getTime() <= now) return Option.none<Opened>();
    const { userId, accountId, email, company, linkHash } = row.value;
    return Option.some<Opened>({ userId, accountId, email, company, linkHash });
  });
  /** The row's link, while it works. */
  const working = Effect.fnUntraced(function* (row: Option.Option<OpenedRow>) {
    const found = yield* live(row);
    if (Option.isNone(found)) return yield* new ResetLinkUnavailable();
    return found.value;
  });

  const open = Effect.fn("ResetLinks.open")(function* (token: string) {
    if (!TOKEN_SHAPE.test(token)) return Option.none<Opened>();
    const row = yield* byHash(yield* cryptography.sha256(token)).pipe(
      Effect.catchTags(dieOnSchemaError)
    );
    return yield* live(row);
  });
  const pending = Effect.fn("ResetLinks.pending")(function* (userId: string) {
    return yield* working(yield* byUser(userId).pipe(Effect.catchTags(dieOnSchemaError)));
  });
  const lockPending = Effect.fn("ResetLinks.lockPending")(function* (userId: string) {
    // The person's row first, as deactivation and making a link take it, then their link.
    yield* sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    return yield* working(yield* lockedByUser(userId).pipe(Effect.catchTags(dieOnSchemaError)));
  });
  const consume = Effect.fn("ResetLinks.consume")(function* (userId: string) {
    yield* sql`DELETE FROM reset_links WHERE user_id = ${userId}`;
  });

  return ResetLinks.of({
    list,
    create,
    createFor,
    revoke,
    open,
    pending,
    lockPending,
    consume
  });
});

export const layer = Layer.effect(ResetLinks, make);
