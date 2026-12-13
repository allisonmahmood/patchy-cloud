/**
 * A self-hosted instance's sign-in: email and password, checked by better-auth, with the browser
 * session held in the instance's own database rather than by Clerk (ADR-0006). better-auth is a
 * library here: its routes are never mounted, so it answers nothing on its own, and Patchy's
 * `/sign-in` page calls its API. It reads and writes `auth_users`, `auth_sessions`,
 * `auth_accounts` and `auth_verifications` through Patchy's own SQL client (`adapter`), and
 * neither its telemetry nor its logger is on.
 *
 * Only the self-hosted entrypoint imports this module, by its own subpath, so Patchy Cloud never
 * loads better-auth. A person's `users.clerk_user_id` is their `auth_users.id`.
 *
 * - `layer` is the `Session` the server reads people by, `PasswordSignIn`, which makes accounts,
 *   signs people in and sets their passwords, and the session's pages: `/sign-in`, titled with the
 *   instance's one company, its Forgot password? page, which says to ask an admin for a reset link,
 *   and `/password`, where a signed-in person changes their own. Accounts come only from first-run
 *   setup and invite links; nothing here offers one.
 * - Wrong passwords are limited by Patchy, per email and per address, since calling better-auth's
 *   API goes around its own HTTP limiter. Each attempt is counted before it is checked and given
 *   back unless its email and password didn't match, so overlapping attempts can't pass a limit.
 *   A wrong current password on `/password` counts the same way, under the same limits, on counts
 *   of its own per account and per address, so failed sign-ins for someone's email never stop
 *   them changing their password.
 * - Changing a password ends the person's other browser sessions and keeps the one they changed
 *   it from, under the person's row lock, and writes nothing once they are deactivated or that
 *   session has ended; setting one from a reset link (`setPassword`) ends every browser session,
 *   in the transaction that uses the link. The reset page also disconnects every computer
 *   and agent in that transaction. Changing a password leaves them connected.
 * - One email rule and one password length (core's `isAccountEmail`, `passwordLength`) hold where
 *   accounts are made and where people sign in, so every account made is one that can sign in.
 * - A new session is settled under the person's row lock, the one deactivation takes, and the
 *   password's row lock, the one a change and a reset take to replace it: a deactivated person
 *   keeps none, and neither does a sign-in with a password replaced since it was checked,
 *   whichever commits first.
 * - better-auth's failures other than a wrong email or password are logged as Patchy's typed
 *   errors, without the row values Postgres quotes in them, such as a session's token.
 * - The session secret signs the session cookie: `PATCHY_SESSION_SECRET`, which the self-hosted
 *   settings make and keep. Cookies are `HttpOnly`, `SameSite=Lax` and `Secure` on HTTPS only.
 */
import { createAdapterFactory, type CleanedWhere } from "better-auth/adapters";
import { isAPIError } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type { SqlError } from "effect/sql/SqlError";
import { capBody } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { Users } from "@patchy/companies";
import {
  button,
  Cryptography,
  field,
  input,
  InvalidEmail,
  isAccountEmail,
  linkButton,
  refusalNotice,
  secretInput
} from "@patchy/core";
import { DeploymentConfig, Limits } from "@patchy/limits";
import * as Receipt from "./Receipt.js";
import * as RequireSession from "./RequireSession.js";
import * as Session from "./Session.js";
import {
  accountFoot,
  deactivatedDoor,
  doorResponse,
  returnPath,
  unavailableDoor,
  withCookies
} from "./page.js";

/** The email and password don't match an account; a wrong email and a wrong password alike. */
export class SignInRefused extends Schema.TaggedError<SignInRefused>()("SignInRefused", {}) {
  override get message() {
    return "That email and password don’t match.";
  }
}

/** Too many wrong passwords for this email or from this address; nothing was checked. */
export class SignInLimited extends Schema.TaggedError<SignInLimited>()("SignInLimited", {
  limitId: Schema.Literals(["auth.signIn.failures.perAccount", "auth.signIn.failures.perAddress"]),
  retryAfterSeconds: Schema.Int
}) {
  override get message() {
    const minutes = Math.ceil(this.retryAfterSeconds / 60);
    return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  }
}

/**
 * The email and password are right, but the person is deactivated: no session was kept, and they
 * are told what a deactivated person is told anywhere else.
 */
export class SignInDeactivated extends Schema.TaggedError<SignInDeactivated>()(
  "SignInDeactivated",
  { company: Schema.String }
) {
  override get message() {
    return `Your account at ${this.company} is deactivated. Ask an admin to reactivate it.`;
  }
}

/** The current password given to change it isn't the account's. */
export class WrongCurrentPassword extends Schema.TaggedError<WrongCurrentPassword>()(
  "WrongCurrentPassword",
  {}
) {
  override get message() {
    return "That isn’t your current password.";
  }
}

/** The person was deactivated after their change was let in, before it was written. */
export class ChangeDeactivated extends Schema.TaggedError<ChangeDeactivated>()(
  "ChangeDeactivated",
  {}
) {
  override get message() {
    return "The account was deactivated before its password changed.";
  }
}

/** The session a change was made from ended after it was let in, before it was written. */
export class ChangeSessionEnded extends Schema.TaggedError<ChangeSessionEnded>()(
  "ChangeSessionEnded",
  {}
) {
  override get message() {
    return "The session ended before the password changed.";
  }
}

/** better-auth didn't start, or failed while signing someone in for a reason of its own. */
export class PasswordSignInFailed extends Schema.TaggedError<PasswordSignInFailed>()(
  "PasswordSignInFailed",
  { operation: Schema.Literals(["start", "sign-in"]), cause: Schema.Defect() }
) {
  override get message() {
    return `Password sign-in ${this.operation} failed.`;
  }
}

/** An account already signs in with this email. */
export class AccountExists extends Schema.TaggedError<AccountExists>()("AccountExists", {
  email: Schema.String
}) {
  override get message() {
    return `${this.email} already has an account.`;
  }
}

/** The password is shorter or longer than sign-in accepts (`passwordLength`). */
export class InvalidPasswordLength extends Schema.TaggedError<InvalidPasswordLength>()(
  "InvalidPasswordLength",
  { minimum: Schema.Int, maximum: Schema.Int }
) {
  override get message() {
    return `Use a password of ${this.minimum} to ${this.maximum} characters.`;
  }
}

/** At least 32 characters: the kept secret is 32 random bytes, and a setting must be as long. */
const SessionSecret = Schema.Redacted(Schema.String.check(Schema.isMinLength(32)));

/**
 * What this sign-in needs beyond the public address, which the launcher checks before Postgres:
 * a missing or short `PATCHY_SESSION_SECRET` is named before a database could hide it.
 */
export const settings = Config.schema(SessionSecret, "PATCHY_SESSION_SECRET");

/**
 * How long wrong passwords count against an email or an address; first-run setup counts wrong
 * codes against an address for as long.
 */
export const failureWindow = Duration.minutes(15);

/**
 * Where a signed-in person changes their own password, and where sign-in's Forgot password? opens:
 * one segment each, since two would be a company's patch address.
 */
const CHANGE_PATH = "/password";
const FORGOT_PATH = "/forgot-password";

/** A password's length in UTF-16 units, as better-auth counts it; better-auth is given the same. */
const passwordLength = { minimum: 8, maximum: 128 } as const;
const fitsLength = (password: string) =>
  password.length >= passwordLength.minimum && password.length <= passwordLength.maximum;

const normalized = (email: string) => email.trim().toLowerCase();

/**
 * Postgres's error fields that can quote values: `detail` holds a refused row or key, such as
 * "Failing row contains (…)" with a session's token or an account's password hash, and `hint`,
 * `where` and `internalQuery` can quote statements. Its message, code, table and constraint stay.
 */
const quoting = ["detail", "hint", "where", "internalQuery"] as const;

/** Drops `quoting`'s fields along a failed query's chain of causes, in place. */
const dropQuotedValues = (error: SqlError) =>
  Effect.sync(() => {
    const seen = new Set<unknown>();
    const pending: Array<unknown> = [error];
    while (pending.length > 0) {
      const next = pending.pop();
      if (typeof next !== "object" || next === null || seen.has(next)) continue;
      seen.add(next);
      for (const field of quoting) Reflect.deleteProperty(next, field);
      pending.push(Reflect.get(next, "cause"), Reflect.get(next, "reason"));
    }
  });

const dieOnSchemaError = { SchemaError: Effect.die } as const;
const PasswordRow = Schema.Struct({ password: Schema.NullOr(Schema.String) });
const CountRow = Schema.Struct({ count: Schema.Int });

/** better-auth's fields as `0052_password_sign_in` names their columns. */
const columns = {
  user: {
    modelName: "auth_users",
    fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" }
  },
  session: {
    modelName: "auth_sessions",
    fields: {
      expiresAt: "expires_at",
      ipAddress: "ip_address",
      userAgent: "user_agent",
      userId: "user_id",
      createdAt: "created_at",
      updatedAt: "updated_at"
    }
  },
  account: {
    modelName: "auth_accounts",
    fields: {
      accountId: "account_id",
      providerId: "provider_id",
      userId: "user_id",
      accessToken: "access_token",
      refreshToken: "refresh_token",
      idToken: "id_token",
      accessTokenExpiresAt: "access_token_expires_at",
      refreshTokenExpiresAt: "refresh_token_expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at"
    }
  },
  verification: {
    modelName: "auth_verifications",
    fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" }
  }
} as const;

type Row = Record<string, unknown>;

/** `%`, `_` and `\` matched as themselves inside a LIKE pattern. */
const likeEscaped = (value: string) => value.replace(/[\\%_]/g, (character) => `\\${character}`);

/**
 * better-auth's database: its calls as statements on Patchy's SQL client, run by `run` on fibers of
 * the layer's scope. The factory has already mapped models and fields to tables and columns, and
 * dates and booleans pass as they are. They run outside any caller's transaction, as better-auth
 * awaits each call itself; `createAccount` is the one write that joins one. `run` drops the values
 * a failed query quotes before better-auth sees it.
 */
const adapter = (
  sql: SqlClient.SqlClient,
  run: <A>(effect: Effect.Effect<A, SqlError>) => Promise<A>
) => {
  const condition = (where: CleanedWhere) => {
    const insensitive =
      where.mode === "insensitive" &&
      (typeof where.value === "string" ||
        (Array.isArray(where.value) && where.value.every((value) => typeof value === "string")));
    const column = insensitive ? sql`lower(${sql(where.field)})` : sql(where.field);
    const value = !insensitive
      ? where.value
      : Array.isArray(where.value)
        ? where.value.map((each) => String(each).toLowerCase())
        : String(where.value).toLowerCase();
    if (where.operator === "in" || where.operator === "not_in") {
      const list = Array.isArray(value) ? value : [value];
      if (list.length === 0) return where.operator === "in" ? sql`FALSE` : sql`TRUE`;
      return where.operator === "in"
        ? sql`${column} IN ${sql.in(list)}`
        : sql`${column} NOT IN ${sql.in(list)}`;
    }
    if (Array.isArray(value))
      throw new TypeError(`A list compares only with in and not_in, not ${where.operator}.`);
    const pattern = (before: string, after: string) =>
      sql`${column} LIKE ${`${before}${likeEscaped(String(value))}${after}`}`;
    switch (where.operator) {
      case "eq":
        return value === null ? sql`${column} IS NULL` : sql`${column} = ${value}`;
      case "ne":
        return value === null ? sql`${column} IS NOT NULL` : sql`${column} <> ${value}`;
      case "lt":
        return sql`${column} < ${value}`;
      case "lte":
        return sql`${column} <= ${value}`;
      case "gt":
        return sql`${column} > ${value}`;
      case "gte":
        return sql`${column} >= ${value}`;
      case "contains":
        return pattern("%", "%");
      case "starts_with":
        return pattern("", "%");
      case "ends_with":
        return pattern("%", "");
    }
  };
  /** better-auth's list: every AND condition, and at least one OR condition when there are any. */
  const whereClause = (where: ReadonlyArray<CleanedWhere> | undefined) => {
    const all = where ?? [];
    const and = all.filter((each) => each.connector !== "OR").map(condition);
    const or = all.filter((each) => each.connector === "OR").map(condition);
    const clauses = [...and, ...(or.length === 0 ? [] : [sql.or(or)])];
    return clauses.length === 0 ? sql`` : sql`WHERE ${sql.and(clauses)}`;
  };
  const columnsOf = (select: ReadonlyArray<string> | undefined) =>
    select === undefined || select.length === 0
      ? sql`*`
      : sql.csv(select.map((name) => sql`${sql(name)}`));
  const rows = (statement: Effect.Effect<ReadonlyArray<Row>, SqlError>) => run(statement);
  const first = (statement: Effect.Effect<ReadonlyArray<Row>, SqlError>) =>
    run(Effect.map(statement, (found) => found[0] ?? null));
  return createAdapterFactory({
    config: {
      adapterId: "patchy-sql",
      adapterName: "Patchy SQL",
      supportsDates: true,
      supportsBooleans: true,
      supportsJSON: true,
      supportsArrays: true,
      transaction: false
    },
    adapter: () => ({
      create: ({ model, data }) =>
        first(sql`INSERT INTO ${sql(model)} ${sql.insert(data)} RETURNING *`) as Promise<never>,
      findOne: ({ model, where, select }) =>
        first(
          sql`SELECT ${columnsOf(select)} FROM ${sql(model)} ${whereClause(where)} LIMIT 1`
        ) as Promise<never>,
      findMany: ({ model, where, select, limit, offset, sortBy }) =>
        rows(
          sql`SELECT ${columnsOf(select)} FROM ${sql(model)} ${whereClause(where)} ${
            sortBy === undefined
              ? sql``
              : sql`ORDER BY ${sql(sortBy.field)} ${sortBy.direction === "desc" ? sql`DESC` : sql`ASC`}`
          } LIMIT ${limit} OFFSET ${offset ?? 0}`
        ) as Promise<never>,
      update: ({ model, where, update }) =>
        first(
          sql`UPDATE ${sql(model)} SET ${sql.update(update as Row)} ${whereClause(where)} RETURNING *`
        ) as Promise<never>,
      updateMany: ({ model, where, update }) =>
        run(
          Effect.map(
            sql`UPDATE ${sql(model)} SET ${sql.update(update)} ${whereClause(where)} RETURNING 1`,
            (updated) => updated.length
          )
        ),
      delete: ({ model, where }) =>
        run(Effect.asVoid(sql`DELETE FROM ${sql(model)} ${whereClause(where)}`)),
      deleteMany: ({ model, where }) =>
        run(
          Effect.map(
            sql`DELETE FROM ${sql(model)} ${whereClause(where)} RETURNING 1`,
            (deleted) => deleted.length
          )
        ),
      count: ({ model, where }) =>
        run(
          SqlSchema.findAll({
            Request: Schema.Void,
            Result: CountRow,
            execute: () =>
              sql`SELECT count(*)::int AS count FROM ${sql(model)} ${whereClause(where)}`
          })(undefined).pipe(
            Effect.catchTags(dieOnSchemaError),
            Effect.map(([counted]) => counted?.count ?? 0)
          )
        )
    })
  });
};

export class PasswordSignIn extends Context.Service<
  PasswordSignIn,
  {
    /**
     * Makes an account that signs in with this email and password, on the caller's SQL client:
     * setup and invite acceptance call it inside `sql.withTransaction` beside the company rows,
     * so a rollback leaves neither the account nor its password. The password is hashed with
     * better-auth's own hasher. `userId` is what the person's `users.clerk_user_id` holds. Signing
     * in comes after the transaction commits, with `signIn`. The email and password must pass the
     * rules sign-in holds them to.
     */
    readonly createAccount: (account: {
      readonly email: string;
      readonly name: string;
      readonly password: Redacted.Redacted<string>;
    }) => Effect.Effect<
      { readonly userId: string },
      AccountExists | InvalidEmail | InvalidPasswordLength | SqlError
    >;
    /**
     * Checks the email and password and answers with the session's cookies. `address` is where
     * the attempt came from; wrong passwords count against it and against the email, and past
     * either limit an attempt is refused before anything is checked. An account without a person
     * is no account, and a deactivated person gets no session.
     */
    readonly signIn: (attempt: {
      readonly email: string;
      readonly password: Redacted.Redacted<string>;
      readonly address: string;
    }) => Effect.Effect<
      ReadonlyArray<string>,
      SignInRefused | SignInLimited | SignInDeactivated | PasswordSignInFailed
    >;
    /**
     * Sets the account's password and ends every session it has, on the caller's SQL client: the
     * reset page calls it inside the transaction that uses the reset link, so the password, the
     * sessions and the link change together or not at all. The password must pass sign-in's rule.
     */
    readonly setPassword: (input: {
      readonly accountId: string;
      readonly password: Redacted.Redacted<string>;
    }) => Effect.Effect<void, InvalidPasswordLength | SqlError>;
    /**
     * Changes a signed-in person's password from their current one, in one transaction that ends
     * every other session the account has and keeps `sessionId`, the one they changed it from.
     * It locks the person first, as deactivation, a reset and sign-in do, and writes nothing once
     * they are deactivated or that session has ended. Wrong current passwords count as wrong
     * passwords at sign-in do, under the same limits, against the account and `address` on counts
     * of their own, and past either limit nothing is checked.
     */
    readonly changePassword: (input: {
      readonly accountId: string;
      readonly sessionId: string;
      readonly current: Redacted.Redacted<string>;
      readonly password: Redacted.Redacted<string>;
      readonly address: string;
    }) => Effect.Effect<
      void,
      | WrongCurrentPassword
      | ChangeDeactivated
      | ChangeSessionEnded
      | SignInLimited
      | InvalidPasswordLength
      | SqlError
    >;
  }
>()("@patchy/auth/PasswordSignIn") {}

export const make = Effect.gen(function* () {
  const publicUrl = yield* Session.servedUrl;
  const secret = yield* settings;
  const sql = yield* SqlClient.SqlClient;
  const cryptography = yield* Cryptography.Cryptography;
  const limits = yield* Limits.Limits;
  const deployment = yield* DeploymentConfig.load;
  const users = yield* Users.make;
  const runPromise = yield* FiberSet.makeRuntimePromise<never, unknown, SqlError>();
  const run = <A>(effect: Effect.Effect<A, SqlError>) =>
    runPromise(Effect.tapError(effect, dropQuotedValues));
  const auth = betterAuth({
    baseURL: publicUrl.origin,
    secret: Redacted.value(secret),
    database: adapter(sql, run),
    // Nothing leaves the instance, and its lines would print beside Patchy's wide events.
    telemetry: { enabled: false },
    logger: { disabled: true },
    // Accounts come from `createAccount` alone: better-auth makes none of its own.
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: passwordLength.minimum,
      maxPasswordLength: passwordLength.maximum
    },
    ...columns,
    advanced: {
      cookiePrefix: "patchy",
      useSecureCookies: publicUrl.protocol === "https:",
      // Patchy knows the client's address past its trusted proxies; better-auth would not.
      ipAddress: { disableIpTracking: true },
      database: { validateSchema: false }
    }
  });
  const context = yield* Effect.tryPromise({
    try: () => auth.$context,
    catch: (cause) => new PasswordSignInFailed({ operation: "start", cause })
  });

  const createAccount = Effect.fn("PasswordSignIn.createAccount")(function* (account: {
    readonly email: string;
    readonly name: string;
    readonly password: Redacted.Redacted<string>;
  }) {
    const email = normalized(account.email);
    if (!isAccountEmail(email)) return yield* new InvalidEmail({ email });
    const password = Redacted.value(account.password);
    if (!fitsLength(password)) return yield* new InvalidPasswordLength(passwordLength);
    const hash = yield* Effect.promise(() => context.password.hash(password));
    const userId = yield* cryptography.internalId("auth_user");
    const made = yield* sql`INSERT INTO auth_users (id, name, email)
      VALUES (${userId}, ${account.name}, ${email})
      ON CONFLICT (email) DO NOTHING RETURNING id`.pipe(Effect.tapError(dropQuotedValues));
    if (made.length === 0) return yield* new AccountExists({ email });
    yield* sql`INSERT INTO auth_accounts (id, account_id, provider_id, user_id, password)
      VALUES (${yield* cryptography.internalId("auth_account")}, ${userId}, 'credential',
        ${userId}, ${hash})`.pipe(Effect.tapError(dropQuotedValues));
    return { userId };
  });

  /**
   * The stored hash of the password of the account with `email`, read before better-auth reads
   * the one it checks, so `settle` can tell whether that one is still the account's.
   */
  const byEmail = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: PasswordRow,
    execute: (email) => sql`
      SELECT c.password FROM auth_accounts c JOIN auth_users a ON a.id = c.user_id
      WHERE a.email = ${email} AND c.provider_id = 'credential'`
  });
  const signInPerson = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ deactivated: Schema.Boolean, company: Schema.String }),
    execute: (accountId) => sql`
      SELECT u.deactivated_at IS NOT NULL AS deactivated, c.name AS company
      FROM users u JOIN companies c ON c.id = u.company_id
      WHERE u.clerk_user_id = ${accountId} FOR SHARE OF u`
  });
  const changingPerson = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ deactivated: Schema.Boolean }),
    execute: (accountId) => sql`SELECT deactivated_at IS NOT NULL AS deactivated FROM users
      WHERE clerk_user_id = ${accountId} FOR NO KEY UPDATE`
  });
  const lockedPassword = SqlSchema.findOneOption({
    Request: Schema.Struct({ accountId: Schema.String, change: Schema.Boolean }),
    Result: PasswordRow,
    execute: ({ accountId, change }) => sql`
      SELECT password FROM auth_accounts WHERE user_id = ${accountId} AND provider_id = 'credential'
      ${change ? sql`FOR UPDATE` : sql`FOR SHARE`}`
  });
  const storedHash = (email: string) =>
    byEmail(email).pipe(
      Effect.catchTags(dieOnSchemaError),
      Effect.map((found) => Option.getOrNull(found)?.password ?? null),
      Effect.tapError(dropQuotedValues),
      Effect.mapError((cause) => new PasswordSignInFailed({ operation: "sign-in", cause }))
    );

  /**
   * Settles a session better-auth just made, under the person's row lock, which `Users.deactivate`
   * takes before it deletes their sessions, and then the password's, which a change and a reset
   * take before they replace it and delete sessions; each holds its lock until it commits. Read
   * before either commits, the person is active and `checked`, the hash read before better-auth
   * checked the password, is still the stored one, and their delete then sees the session; read
   * after, the session is deleted here, and the sign-in refused. A hash is salted, so a password
   * replaced since is never the hash it was. An account without a person can't outlive the
   * transaction that makes both, so it is no account.
   */
  const settle = (accountId: string, token: string, checked: string | null) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const person = yield* signInPerson(accountId).pipe(
            Effect.catchTags(dieOnSchemaError),
            Effect.map(Option.getOrUndefined)
          );
          const stored = yield* lockedPassword({ accountId, change: false }).pipe(
            Effect.catchTags(dieOnSchemaError),
            Effect.map(Option.getOrUndefined)
          );
          const current = checked !== null && stored?.password === checked;
          if (person === undefined || person.deactivated || !current)
            yield* sql`DELETE FROM auth_sessions WHERE token = ${token}`;
          return { person, current };
        })
      )
      .pipe(
        Effect.tapError(dropQuotedValues),
        Effect.mapError((cause) => new PasswordSignInFailed({ operation: "sign-in", cause }))
      );

  /** The email and password checked, and the session better-auth makes for them settled. */
  const check = Effect.fn("PasswordSignIn.check")(function* (
    email: string,
    password: Redacted.Redacted<string>
  ) {
    const plain = Redacted.value(password);
    // Neither could be an account's: answered as a wrong password, with nothing checked.
    if (!isAccountEmail(email) || !fitsLength(plain)) return yield* new SignInRefused();
    // A session better-auth makes is always settled, even if the request goes away meanwhile.
    const { signedIn, settled } = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const checked = yield* storedHash(email);
        const signedIn = yield* Effect.tryPromise({
          try: () =>
            auth.api.signInEmail({ body: { email, password: plain }, returnHeaders: true }),
          catch: (cause) =>
            isAPIError(cause) && cause.status === "UNAUTHORIZED"
              ? new SignInRefused()
              : new PasswordSignInFailed({ operation: "sign-in", cause })
        });
        const { user, token } = signedIn.response;
        return { signedIn, settled: yield* settle(user.id, token, checked) };
      })
    );
    const { person, current } = settled;
    // A password replaced since it was checked is no longer the account's.
    if (person === undefined || !current) return yield* new SignInRefused();
    if (person.deactivated) return yield* new SignInDeactivated({ company: person.company });
    return signedIn.headers.getSetCookie();
  });

  /**
   * One attempt spent from an account's and an address's counts of wrong passwords, keyed by
   * `counts`, before anything is checked, so overlapping attempts can't pass a limit together;
   * past either limit it is refused, spending nothing. Answers with what gives the attempt back,
   * for when it turns out not to have been a wrong password. Sign-in counts per email, a change
   * per account, each on keys of its own under sign-in's limits.
   */
  const spend = Effect.fnUntraced(function* (counts: {
    readonly account: string;
    readonly address: string;
  }) {
    const counted = [
      {
        limitId: "auth.signIn.failures.perAccount",
        key: counts.account,
        limit: deployment.get("auth.signIn.failures.perAccount")
      },
      {
        limitId: "auth.signIn.failures.perAddress",
        key: counts.address,
        limit: deployment.get("auth.signIn.failures.perAddress")
      }
    ] as const;
    const spent: Array<{ readonly key: string; readonly resetAt: number }> = [];
    const giveBack = Effect.suspend(() => Effect.forEach(spent, limits.refund, { discard: true }));
    for (const { limitId, key, limit } of counted) {
      const taken = yield* limits.consume({ key, limit, window: failureWindow });
      if (!taken.allowed) {
        yield* giveBack;
        return yield* new SignInLimited({ limitId, retryAfterSeconds: taken.retryAfterSeconds });
      }
      spent.push({ key, resetAt: taken.resetAt });
    }
    return giveBack;
  });

  const signIn = Effect.fn("PasswordSignIn.signIn")(function* (attempt: {
    readonly email: string;
    readonly password: Redacted.Redacted<string>;
    readonly address: string;
  }) {
    const email = normalized(attempt.email);
    // Given back unless the email and password didn't match.
    const giveBack = yield* spend({
      account: `sign-in-failures-account:${email}`,
      address: `sign-in-failures-address:${attempt.address}`
    });
    return yield* check(email, attempt.password).pipe(
      Effect.tap(() => giveBack),
      Effect.tapError((error) => (error._tag === "SignInRefused" ? Effect.void : giveBack)),
      // better-auth's own logger is off: what went wrong inside it is logged here.
      Effect.tapError((error) =>
        error._tag === "PasswordSignInFailed"
          ? Effect.logError("Password sign-in failed.", Cause.fail(error))
          : Effect.void
      )
    );
  });

  /** The account's password replaced by `hash`, on the caller's SQL client. */
  const storePassword = Effect.fnUntraced(function* (accountId: string, hash: string) {
    const stored = yield* sql`UPDATE auth_accounts SET password = ${hash},
      updated_at = clock_timestamp()
      WHERE user_id = ${accountId} AND provider_id = 'credential' RETURNING 1`;
    // `createAccount` makes every account with its password.
    if (stored.length === 0)
      return yield* Effect.die(new Error("The account has no password to replace."));
  });

  const setPassword = Effect.fn("PasswordSignIn.setPassword")(function* (input: {
    readonly accountId: string;
    readonly password: Redacted.Redacted<string>;
  }) {
    const password = Redacted.value(input.password);
    if (!fitsLength(password)) return yield* new InvalidPasswordLength(passwordLength);
    const hash = yield* Effect.promise(() => context.password.hash(password));
    yield* Effect.gen(function* () {
      yield* storePassword(input.accountId, hash);
      yield* sql`DELETE FROM auth_sessions WHERE user_id = ${input.accountId}`;
    }).pipe(Effect.tapError(dropQuotedValues));
  });

  const changePassword = Effect.fn("PasswordSignIn.changePassword")(function* (input: {
    readonly accountId: string;
    readonly sessionId: string;
    readonly current: Redacted.Redacted<string>;
    readonly password: Redacted.Redacted<string>;
    readonly address: string;
  }) {
    const password = Redacted.value(input.password);
    if (!fitsLength(password)) return yield* new InvalidPasswordLength(passwordLength);
    // Given back unless the current password was wrong; never sign-in's counts, which anyone can
    // spend for someone's email.
    const giveBack = yield* spend({
      account: `password-change-failures-account:${input.accountId}`,
      address: `password-change-failures-address:${input.address}`
    });
    const hash = yield* Effect.promise(() => context.password.hash(password));
    const changed = Effect.gen(function* () {
      // The person first, as deactivation, a reset and sign-in's settling lock them, so the
      // change waits for a deactivation or a reset under way and then sees what it did.
      const person = yield* changingPerson(input.accountId).pipe(
        Effect.catchTags(dieOnSchemaError)
      );
      if (Option.isNone(person) || person.value.deactivated) return yield* new ChangeDeactivated();
      // The session it was made from, held so a sign-out waits for the change, unless it went first.
      const session = yield* sql`SELECT 1 FROM auth_sessions
        WHERE id = ${input.sessionId} AND user_id = ${input.accountId} FOR KEY SHARE`;
      if (session.length === 0) return yield* new ChangeSessionEnded();
      // Checked under the account's lock, so two changes, or a change and a reset, never both
      // pass against the same current password.
      const stored = yield* lockedPassword({ accountId: input.accountId, change: true }).pipe(
        Effect.catchTags(dieOnSchemaError)
      );
      const current = Redacted.value(input.current);
      const hashed = Option.getOrNull(stored)?.password ?? null;
      // A current password no account could have is answered as a wrong one, with nothing checked.
      const right =
        hashed !== null &&
        fitsLength(current) &&
        (yield* Effect.promise(() => context.password.verify({ hash: hashed, password: current })));
      if (!right) return yield* new WrongCurrentPassword();
      yield* storePassword(input.accountId, hash);
      yield* sql`DELETE FROM auth_sessions
        WHERE user_id = ${input.accountId} AND id <> ${input.sessionId}`;
    });
    return yield* sql.withTransaction(changed).pipe(
      Effect.tapError((error) =>
        error._tag === "SqlError" ? dropQuotedValues(error) : Effect.void
      ),
      Effect.tap(() => giveBack),
      Effect.tapError((error) => (error._tag === "WrongCurrentPassword" ? Effect.void : giveBack))
    );
  });

  const signedOut = (reason: string, cookies: ReadonlyArray<string> = []) =>
    ({ status: "signed-out", reason, handshakeFailed: false, cookies }) as const;
  // Only the cookie reaches better-auth: the session is a browser-cookie boundary.
  const authenticate = Effect.fn("PasswordSignIn.authenticate")(function* (request: Request) {
    const cookie = request.headers.get("cookie");
    if (cookie === null) return signedOut("password-session-missing");
    const found = yield* Effect.tryPromise({
      try: () => auth.api.getSession({ headers: new Headers({ cookie }), returnHeaders: true }),
      catch: (cause) => new Session.SessionError({ operation: "authenticate", cause })
    }).pipe(
      Effect.tapError((error) =>
        Effect.logError("Password session check failed.", Cause.fail(error))
      )
    );
    const cookies = found.headers.getSetCookie();
    if (found.response === null) return signedOut("password-session-missing", cookies);
    const { session, user } = found.response;
    return {
      status: "signed-in",
      claims: {
        sub: user.id,
        email: user.email,
        name: user.name,
        sid: session.id,
        exp: Math.floor(session.expiresAt.getTime() / 1_000)
      },
      cookies
    } as const;
  });
  const isActive = Effect.fn("PasswordSignIn.isActive")(function* (identity: {
    readonly sid: string;
    readonly sub: string;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const live = yield* sql`SELECT 1 FROM auth_sessions WHERE id = ${identity.sid}
      AND user_id = ${identity.sub} AND expires_at > to_timestamp(${now / 1_000})`.pipe(
      Effect.tapError(dropQuotedValues),
      Effect.mapError((cause) => new Session.SessionError({ operation: "recheck", cause }))
    );
    return live.length === 1;
  });
  const revoke = Effect.fn("PasswordSignIn.revoke")(function* (sid: string) {
    yield* sql`DELETE FROM auth_sessions WHERE id = ${sid}`.pipe(
      Effect.tapError(dropQuotedValues),
      Effect.mapError((cause) => new Session.SessionError({ operation: "revoke", cause }))
    );
  });
  // better-auth's own cookies, under the names and attributes it sets them with.
  const cleared = Object.values(context.authCookies).map(
    ({ name, attributes }) =>
      `${name}=; Path=${attributes.path ?? "/"}; HttpOnly; SameSite=Lax${attributes.secure === true ? "; Secure" : ""}; Max-Age=0`
  );

  const passwords = PasswordSignIn.of({ createAccount, signIn, setPassword, changePassword });
  /**
   * The instance's company, once it has one, as a self-hosted instance holds one, made at first-run
   * setup. A failed read leaves it unnamed.
   */
  const company = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ name: Schema.String }),
    execute: () => sql`SELECT name FROM companies ORDER BY created_at, id LIMIT 1`
  })(undefined).pipe(
    Effect.catchTags(dieOnSchemaError),
    Effect.map((found) => Option.getOrUndefined(found)?.name),
    Effect.catchTags({ SqlError: () => Effect.succeed(undefined) })
  );
  /** The sign-in page's title, naming the company. */
  const title = Effect.map(company, (named) =>
    named === undefined ? "Sign in to Patchy" : `Sign in to ${named}`
  );
  /**
   * `app` for a signed-in person who is in the company, with who they are; a signed-out one gets
   * the sign-in door and a deactivated one the deactivated page.
   */
  const asViewer = <E, R>(
    app: (
      viewer: RequireSession.Viewer["Service"],
      claims: RequireSession.SignedIn["Service"]
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  ) =>
    RequireSession.withSession(
      Effect.gen(function* () {
        const claims = yield* RequireSession.SignedIn;
        const viewer = yield* RequireSession.resolveViewer;
        if (HttpServerResponse.isHttpServerResponse(viewer)) return viewer;
        // An account is made in the transaction that makes its person, so it always has one.
        if (viewer === null) return yield* Effect.die(new Error("An account has no person."));
        return yield* app(viewer, claims);
      }).pipe(Effect.provideService(Users.Users, users))
    );
  /**
   * `/sign-in` and its Forgot password? page, and `/password`; their forms answer only from this
   * origin.
   */
  const pages = (router: HttpRouter.HttpRouter) =>
    Effect.gen(function* () {
      yield* router.add(
        "GET",
        "/sign-in",
        Effect.map(title, (named) => page(named, ""))
      );
      yield* router.add("GET", FORGOT_PATH, Effect.map(company, forgotPage));
      // What a signed-in page answers when the session or the database fails.
      const unavailable = {
        SessionError: () => Effect.succeed(unavailableDoor("sign-in", { signOut: true })),
        SqlError: () => Effect.succeed(unavailableDoor("patchy", { signOut: true }))
      };
      yield* router.add(
        "GET",
        CHANGE_PATH,
        asViewer((viewer) => Effect.succeed(changePage(viewer.user.email))).pipe(
          Effect.catchTags(unavailable)
        )
      );
      yield* router.add(
        "POST",
        CHANGE_PATH,
        RequireSession.sameOrigin(asViewer(submitChange)).pipe(
          Effect.provideService(PasswordSignIn, passwords),
          Effect.catchTags({
            ...unavailable,
            HttpServerError: () =>
              Effect.succeed(
                doorResponse({
                  title: "Invalid form",
                  body: "<p>Go back and submit the form again.</p>",
                  status: 400
                })
              )
          })
        )
      );
      yield* router.add(
        "POST",
        "/sign-in",
        RequireSession.sameOrigin(submit(title)).pipe(
          Effect.provideService(PasswordSignIn, passwords),
          Effect.catchTags({
            HttpServerError: () =>
              Effect.succeed(
                doorResponse({
                  title: "Invalid form",
                  body: "<p>Go back and submit the form again.</p>",
                  status: 400
                })
              )
          })
        )
      );
    });

  return Context.make(
    Session.Session,
    Session.Session.of({
      publicBaseUrl: publicUrl.origin,
      clerk: undefined,
      signInUrl: (path) => new URL(`/sign-in?return=${encodeURIComponent(path)}`, publicUrl).href,
      waitlistUrl: undefined,
      changePasswordPath: CHANGE_PATH,
      authenticate,
      isActive,
      revoke,
      signOutCookies: () => cleared
    })
  ).pipe(Context.add(PasswordSignIn, passwords), Context.add(Session.Pages, pages));
});

/**
 * The `Session`, its `/sign-in` page and `PasswordSignIn`, on a limiter of their own for wrong
 * passwords.
 */
export const layer = Layer.effectContext(make).pipe(Layer.provide(Limits.layer));

/** An email and a password with room to spare; anything bigger is no form of this page's. */
const MAX_FORM_BYTES = 8_192;

/**
 * The sign-in form, under `title`. It posts to the page's own address, so where it returns to
 * stays in the URL. After a refusal it keeps the email, and focus starts on why.
 */
const page = (
  title: string,
  email: string,
  refused?: { readonly message: string; readonly status: number }
) =>
  doorResponse({
    title,
    status: refused?.status ?? 200,
    body: `<form id="sign-in" method="post"><div class="fields">${field({
      id: "email",
      label: "Email",
      control: (aria) =>
        input(aria, {
          name: "email",
          type: "email",
          value: email,
          required: true,
          autocomplete: "username",
          exact: true,
          autofocus: refused === undefined
        })
    })}${field({
      id: "password",
      label: "Password",
      control: (aria) =>
        secretInput(aria, { name: "password", required: true, autocomplete: "current-password" })
    })}</div></form>${refused === undefined ? "" : refusalNotice(refused.message)}`,
    actions: `${button("Sign in", {
      kind: "primary",
      block: true,
      form: "sign-in",
      pendingLabel: "Signing in…"
    })}${linkButton("Forgot password?", FORGOT_PATH, { kind: "quiet", block: true })}`
  });

/**
 * Forgot password?: an instance sends no email, so an admin of `company` makes a reset link, as
 * its title says.
 */
const forgotPage = (company: string | undefined) =>
  doorResponse({
    title:
      company === undefined
        ? "Ask an admin for a reset link"
        : `Ask an admin of ${company} for a reset link`,
    body: "",
    actions: linkButton("Back to sign in", "/sign-in", { block: true })
  });

/** A refusal on the change page, under the field it names, or above the button when it names none. */
interface ChangeRefused {
  readonly field?: "current" | "password" | "confirm";
  readonly message: string;
  readonly status: number;
}

/**
 * `/password`: the current password, then the new one twice, so a typo can't lock its owner out.
 * After a refusal focus starts on why; no password is ever drawn back into the form.
 */
const changePage = (email: string, refused?: ChangeRefused) => {
  const error = (name: NonNullable<ChangeRefused["field"]>) =>
    refused?.field === name ? { error: refused.message } : {};
  const focus = (name: NonNullable<ChangeRefused["field"]>) =>
    refused === undefined ? name === "current" : refused.field === name;
  return doorResponse({
    title: "Change your password",
    status: refused?.status ?? 200,
    body: `<form id="password" method="post" action="${CHANGE_PATH}"><div class="fields">${field({
      id: "current",
      label: "Current password",
      ...error("current"),
      control: (aria) =>
        secretInput(aria, {
          name: "current",
          required: true,
          autocomplete: "current-password",
          autofocus: focus("current")
        })
    })}${field({
      id: "new-password",
      label: "New password",
      ...error("password"),
      control: (aria) =>
        secretInput(aria, {
          name: "password",
          required: true,
          autocomplete: "new-password",
          autofocus: focus("password")
        })
    })}${field({
      id: "confirm-password",
      label: "Confirm new password",
      ...error("confirm"),
      control: (aria) =>
        secretInput(aria, {
          name: "confirm",
          required: true,
          autocomplete: "new-password",
          autofocus: focus("confirm")
        })
    })}</div></form>${refused !== undefined && refused.field === undefined ? refusalNotice(refused.message) : ""}`,
    actions: `${button("Change password", {
      kind: "primary",
      block: true,
      form: "password",
      pendingLabel: "Changing…"
    })}${linkButton("Cancel", "/", { kind: "quiet", block: true })}`,
    foot: accountFoot(email)
  });
};

/**
 * `POST /password`: the new password, its repeat and the current one checked in that order, then
 * Home with a receipt; or the page again with why not.
 */
const submitChange = Effect.fnUntraced(function* (
  viewer: RequireSession.Viewer["Service"],
  claims: RequireSession.SignedIn["Service"]
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const session = yield* Session.Session;
  const passwords = yield* PasswordSignIn;
  const form = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
  const sent = (name: string) => Option.getOrElse(UrlParams.getFirst(form, name), () => "");
  const email = viewer.user.email;
  const password = sent("password");
  if (!fitsLength(password))
    return changePage(email, {
      field: "password",
      message: new InvalidPasswordLength(passwordLength).message,
      status: 422
    });
  if (sent("confirm") !== password)
    return changePage(email, {
      field: "confirm",
      message: "The new passwords don’t match.",
      status: 422
    });
  return yield* passwords
    .changePassword({
      accountId: claims.sub,
      sessionId: claims.sid,
      current: Redacted.make(sent("current")),
      password: Redacted.make(password),
      address: Option.getOrElse(request.remoteAddress, () => "")
    })
    .pipe(
      Effect.map(() =>
        Receipt.set(
          HttpServerResponse.redirect("/", {
            status: 303,
            headers: { "cache-control": "private, no-store" }
          }),
          {
            userId: viewer.user.id,
            text: "Changed your password and signed you out of other browsers",
            publicBaseUrl: session.publicBaseUrl
          }
        )
      ),
      Effect.catchTags({
        InvalidPasswordLength: (refused) =>
          Effect.succeed(
            changePage(email, { field: "password", message: refused.message, status: 422 })
          ),
        WrongCurrentPassword: (refused) =>
          Effect.as(
            WideEvents.enrich({ code: "current_password_refused" }),
            changePage(email, { field: "current", message: refused.message, status: 422 })
          ),
        // What the request would have been answered had it come a moment later.
        ChangeDeactivated: () =>
          Effect.as(
            WideEvents.enrich({ code: "deactivated" }),
            deactivatedDoor(viewer.company.name, accountFoot(email), session)
          ),
        ChangeSessionEnded: () =>
          Effect.as(
            WideEvents.enrich({ code: "session_ended" }),
            RequireSession.door(session, CHANGE_PATH)
          ),
        SignInLimited: (limited) =>
          Effect.as(
            WideEvents.enrich({ code: "rate_limited", limitId: limited.limitId }),
            changePage(email, { message: limited.message, status: 429 }).pipe(
              HttpServerResponse.setHeader("retry-after", String(limited.retryAfterSeconds))
            )
          )
      })
    );
});

/**
 * `POST /sign-in`: the session's cookies and back to where the person was going, or the page again
 * under `title` with why not.
 */
const submit = Effect.fnUntraced(function* (title: Effect.Effect<string>) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const session = yield* Session.Session;
  const passwords = yield* PasswordSignIn;
  const target =
    returnPath(
      new URL(request.url, session.publicBaseUrl).searchParams.get("return"),
      session.publicBaseUrl
    ) ?? "/";
  const form = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
  const sent = (name: string) => Option.getOrElse(UrlParams.getFirst(form, name), () => "");
  const email = sent("email").trim();
  return yield* passwords
    .signIn({
      email,
      password: Redacted.make(sent("password")),
      address: Option.getOrElse(request.remoteAddress, () => "")
    })
    .pipe(
      Effect.map((cookies) =>
        withCookies(
          HttpServerResponse.redirect(target, {
            status: 303,
            headers: { "cache-control": "private, no-store" }
          }),
          cookies
        )
      ),
      Effect.catchTags({
        SignInRefused: (refused) =>
          Effect.andThen(
            WideEvents.enrich({ code: "sign_in_refused" }),
            Effect.map(title, (named) =>
              page(named, email, { message: refused.message, status: 401 })
            )
          ),
        SignInLimited: (limited) =>
          Effect.andThen(
            WideEvents.enrich({ code: "rate_limited", limitId: limited.limitId }),
            Effect.map(title, (named) =>
              page(named, email, { message: limited.message, status: 429 }).pipe(
                HttpServerResponse.setHeader("retry-after", String(limited.retryAfterSeconds))
              )
            )
          ),
        SignInDeactivated: (deactivated) =>
          Effect.as(
            WideEvents.enrich({ code: "deactivated" }),
            deactivatedDoor(deactivated.company)
          ),
        PasswordSignInFailed: () => Effect.succeed(unavailableDoor("sign-in"))
      })
    );
});
