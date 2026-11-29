import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import { Identity } from "@patchy/api";
import { Cryptography } from "@patchy/core";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

export class InvalidMachineName extends Schema.TaggedError<InvalidMachineName>()(
  "InvalidMachineName",
  { length: Schema.Int }
) {
  override get message() {
    return "A machine name must contain 1–64 characters.";
  }
}

export class UserUnavailable extends Schema.TaggedError<UserUnavailable>()("UserUnavailable", {
  userId: Schema.String
}) {
  override get message() {
    return `User ${this.userId} is missing or deactivated.`;
  }
}

export class MachineTokenNotFound extends Schema.TaggedError<MachineTokenNotFound>()(
  "MachineTokenNotFound",
  { id: Schema.String }
) {
  override get message() {
    return `Machine token ${this.id} was not found.`;
  }
}

const AuthenticationRow = Schema.Struct({
  identity: Identity,
  lastUsedAt: Schema.Date
});
const RevocationRow = Schema.Struct({ alreadyRevoked: Schema.Boolean });

const MachineRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.Date,
  lastUsedAt: Schema.Date,
  expiresAt: Schema.Date
});

export class MachineTokens extends Context.Service<
  MachineTokens,
  {
    readonly authenticate: (token: string) => Effect.Effect<Identity | null, SqlError>;
    /**
     * Whether machine `id` still authenticates `userId` in `companyId`, by `authenticate`'s rules,
     * read without stamping its use. Run inside a caller's transaction, it reads that
     * transaction's snapshot, so a caller can check the key and what it acts on at one moment.
     */
    readonly valid: (input: {
      readonly id: string;
      readonly userId: string;
      readonly companyId: string;
    }) => Effect.Effect<boolean, SqlError>;
    readonly mint: (input: { readonly userId: string; readonly name: string }) => Effect.Effect<
      {
        readonly token: string;
        readonly id: string;
        readonly name: string;
        readonly expiresAt: string;
      },
      InvalidMachineName | UserUnavailable | SqlError
    >;
    readonly revoke: (
      id: string
    ) => Effect.Effect<{ readonly alreadyRevoked: boolean }, MachineTokenNotFound | SqlError>;
    readonly list: (userId: string) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly createdAt: string;
        readonly lastUsedAt: string;
        readonly expiresAt: string;
      }>,
      SqlError
    >;
    /**
     * The user's computers whose key ended on its own in the last 30 days, by its 90 days or its
     * 30 idle days, newest ending first: Your agents' Access ended rows. One revoked isn't listed,
     * nor one with a newer key of the same name, whatever became of that one: the newest stands
     * for the computer.
     */
    readonly ended: (userId: string) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly lastUsedAt: string;
        readonly endedAt: string;
      }>,
      SqlError
    >;
    readonly revokeOwned: (input: {
      readonly id: string;
      readonly userId: string;
    }) => Effect.Effect<{ readonly alreadyRevoked: boolean }, MachineTokenNotFound | SqlError>;
    readonly revokeAll: (userId: string) => Effect.Effect<void, SqlError>;
  }
>()("@patchy/auth/MachineTokens") {}

export const validateMachineName = Effect.fn("MachineTokens.validateMachineName")(function* (
  name: string
) {
  let length = 0;
  for (let index = 0; index < name.length; length++) {
    index += name.codePointAt(index)! > 0xffff ? 2 : 1;
  }
  if (length < 1 || length > 64 || name.trim().length === 0) {
    return yield* new InvalidMachineName({ length });
  }
});

export const make = Effect.gen(function* () {
  const cryptography = yield* Cryptography.Cryptography;
  const sql = yield* SqlClient.SqlClient;

  // One join decides every bearer refusal; no credential state is cached.
  const findIdentity = SqlSchema.findOneOption({
    Request: Schema.Struct({ tokenHash: Schema.String, now: Schema.Number }),
    Result: AuthenticationRow,
    execute: ({ tokenHash, now }) => sql`
      SELECT json_build_object(
        'user', json_build_object('id', u.id, 'email', u.email, 'name', u.name),
        'company', json_build_object('id', c.id, 'handle', c.handle, 'name', c.name),
        'role', u.role,
        'machine', json_build_object('id', t.id, 'name', t.name)
      ) AS identity, t.last_used_at AS "lastUsedAt"
      FROM machine_tokens t
      JOIN users u ON u.id = t.user_id
      JOIN companies c ON c.id = u.company_id
      WHERE t.token_hash = ${tokenHash} AND t.revoked_at IS NULL
        AND t.expires_at >= to_timestamp(${now / 1_000})
        AND t.last_used_at >= to_timestamp(${(now - 30 * DAY_MS) / 1_000})
        AND u.deactivated_at IS NULL`
  });

  const revokeRow = SqlSchema.findOneOption({
    Request: Schema.Struct({
      id: Schema.String,
      userId: Schema.NullOr(Schema.String),
      now: Schema.Number
    }),
    Result: RevocationRow,
    execute: ({ id, userId, now }) => sql`
      WITH prior AS (
        SELECT id, revoked_at FROM machine_tokens
        WHERE id = ${id} AND (${userId}::text IS NULL OR user_id = ${userId}) FOR UPDATE
      ), revoked AS (
        UPDATE machine_tokens SET revoked_at = to_timestamp(${now / 1_000}) FROM prior
        WHERE machine_tokens.id = prior.id AND prior.revoked_at IS NULL
        RETURNING machine_tokens.id
      )
      SELECT prior.revoked_at IS NOT NULL AS "alreadyRevoked" FROM prior`
  });

  const liveMachines = SqlSchema.findAll({
    Request: Schema.Struct({ userId: Schema.String, now: Schema.Number }),
    Result: MachineRow,
    execute: ({ userId, now }) => sql`
      SELECT t.id, t.name, t.created_at AS "createdAt", t.last_used_at AS "lastUsedAt",
        t.expires_at AS "expiresAt" FROM machine_tokens t
      JOIN users u ON u.id = t.user_id
      WHERE t.user_id = ${userId} AND t.revoked_at IS NULL AND u.deactivated_at IS NULL
        AND t.expires_at >= to_timestamp(${now / 1_000})
        AND t.last_used_at >= to_timestamp(${(now - 30 * DAY_MS) / 1_000})
      ORDER BY t.created_at DESC, t.id`
  });

  // A key ends at its expiry or 30 days after its last use, whichever is first: exactly when
  // `liveMachines` stops listing it. Only the newest key of a name can be listed.
  const endedMachines = SqlSchema.findAll({
    Request: Schema.Struct({ userId: Schema.String, now: Schema.Number }),
    Result: Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      lastUsedAt: Schema.Date,
      endedAt: Schema.Date
    }),
    execute: ({ userId, now }) => sql`
      SELECT id, name, last_used_at AS "lastUsedAt", ended_at AS "endedAt" FROM (
        SELECT t.id, t.name, t.user_id, t.created_at, t.last_used_at,
          LEAST(t.expires_at, t.last_used_at + interval '720 hours') AS ended_at
        FROM machine_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.user_id = ${userId} AND t.revoked_at IS NULL AND u.deactivated_at IS NULL
      ) t
      WHERE t.ended_at < to_timestamp(${now / 1_000})
        AND t.ended_at >= to_timestamp(${(now - 30 * DAY_MS) / 1_000})
        AND NOT EXISTS (
          SELECT 1 FROM machine_tokens l
          WHERE l.user_id = t.user_id AND l.name = t.name
            AND (l.created_at, l.id) > (t.created_at, t.id))
      ORDER BY t.ended_at DESC, t.id`
  });

  const valid = Effect.fn("MachineTokens.valid")(function* (input: {
    readonly id: string;
    readonly userId: string;
    readonly companyId: string;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql`SELECT 1 AS valid FROM machine_tokens t
      JOIN users u ON u.id = t.user_id
      WHERE t.id = ${input.id} AND t.user_id = ${input.userId} AND u.company_id = ${input.companyId}
        AND t.revoked_at IS NULL
        AND t.expires_at >= to_timestamp(${now / 1_000})
        AND t.last_used_at >= to_timestamp(${(now - 30 * DAY_MS) / 1_000})
        AND u.deactivated_at IS NULL`;
    return rows.length === 1;
  });

  const authenticate = Effect.fn("MachineTokens.authenticate")(function* (token: string) {
    const now = yield* Clock.currentTimeMillis;
    const found = yield* findIdentity({ tokenHash: yield* cryptography.sha256(token), now }).pipe(
      Effect.catchTags({ SchemaError: Effect.die })
    );
    if (Option.isNone(found)) return null;
    const { identity, lastUsedAt } = found.value;
    if (lastUsedAt.getTime() <= now - HOUR_MS) {
      // Recheck the stamp under the UPDATE lock: racing lookups cannot stamp
      // twice within an hour, or let an older request move the clock backwards.
      yield* sql`
        UPDATE machine_tokens SET last_used_at = to_timestamp(${now / 1_000})
        WHERE id = ${identity.machine.id} AND revoked_at IS NULL
          AND last_used_at <= to_timestamp(${(now - HOUR_MS) / 1_000})`;
    }
    return identity;
  });

  const mint = Effect.fn("MachineTokens.mint")(function* (input: {
    readonly userId: string;
    readonly name: string;
  }) {
    yield* validateMachineName(input.name);
    const now = yield* Clock.currentTimeMillis;
    const expires = now + 90 * DAY_MS;
    const id = yield* cryptography.internalId("tok");
    const token = `pp_${yield* cryptography.token(32)}`;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Serialize against deactivation so it cannot leave a newly minted live key.
        const users = yield* sql`
        SELECT id FROM users WHERE id = ${input.userId} AND deactivated_at IS NULL FOR UPDATE`;
        if (users.length === 0) return yield* new UserUnavailable({ userId: input.userId });
        yield* sql`
        INSERT INTO machine_tokens (id, user_id, name, token_hash, created_at, expires_at, last_used_at)
        VALUES (${id}, ${input.userId}, ${input.name}, ${yield* cryptography.sha256(token)},
          to_timestamp(${now / 1_000}), to_timestamp(${expires / 1_000}), to_timestamp(${now / 1_000}))`;
        return {
          token,
          id,
          name: input.name,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expires))
        };
      })
    );
  });

  const revoke = Effect.fn("MachineTokens.revoke")(function* (id: string) {
    const result = yield* revokeRow({ id, userId: null, now: yield* Clock.currentTimeMillis }).pipe(
      Effect.catchTags({ SchemaError: Effect.die })
    );
    if (Option.isNone(result)) return yield* new MachineTokenNotFound({ id });
    return result.value;
  });

  const list = Effect.fn("MachineTokens.list")(function* (userId: string) {
    const rows = yield* liveMachines({ userId, now: yield* Clock.currentTimeMillis }).pipe(
      Effect.catchTags({ SchemaError: Effect.die })
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.createdAt)),
      lastUsedAt: DateTime.formatIso(DateTime.makeUnsafe(row.lastUsedAt)),
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(row.expiresAt))
    }));
  });

  const ended = Effect.fn("MachineTokens.ended")(function* (userId: string) {
    const rows = yield* endedMachines({ userId, now: yield* Clock.currentTimeMillis }).pipe(
      Effect.catchTags({ SchemaError: Effect.die })
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      lastUsedAt: DateTime.formatIso(DateTime.makeUnsafe(row.lastUsedAt)),
      endedAt: DateTime.formatIso(DateTime.makeUnsafe(row.endedAt))
    }));
  });

  const revokeOwned = Effect.fn("MachineTokens.revokeOwned")(function* (input: {
    readonly id: string;
    readonly userId: string;
  }) {
    const result = yield* revokeRow({ ...input, now: yield* Clock.currentTimeMillis }).pipe(
      Effect.catchTags({ SchemaError: Effect.die })
    );
    if (Option.isNone(result)) return yield* new MachineTokenNotFound({ id: input.id });
    return result.value;
  });

  // Disconnect everything, with or without a machine token. The stamp ends every device login
  // confirmed at or before it (DeviceLogins.poll) and every agent connection made at or before
  // it (AgentConnections), whichever release wrote it. It is the database's clock read under the
  // user lock that mint, confirmation and agent connections take, so it follows everything made
  // under that lock before it, and never moves back.
  const revokeAll = Effect.fn("MachineTokens.revokeAll")((userId: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE users SET credentials_ended_at = GREATEST(credentials_ended_at, clock_timestamp())
          WHERE id = ${userId}`;
        yield* sql`
          UPDATE machine_tokens SET revoked_at = to_timestamp(${now / 1_000})
          WHERE user_id = ${userId} AND revoked_at IS NULL`;
      })
    )
  );

  return MachineTokens.of({
    authenticate,
    valid,
    mint,
    revoke,
    list,
    ended,
    revokeOwned,
    revokeAll
  });
});

export const layer = Layer.effect(MachineTokens, make);
