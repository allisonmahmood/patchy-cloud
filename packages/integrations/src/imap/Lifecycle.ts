import * as StoreCatalog from "../StoreCatalog.js";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  Connection,
  ConnectionChanged,
  ConnectionNotConnected,
  ConnectionRetargetUnavailable,
  ConnectionStorageFailed,
  type ConnectInput,
  type CredentialsInput,
  type Identity
} from "../ConnectionStore.js";
import * as ImapSource from "../imap/Source.js";
import { target } from "./Registration.js";
import * as Senders from "./Senders.js";
import * as Smtp from "./Smtp.js";
import * as Lifecycle from "../Lifecycle.js";

type StoredImap = Extract<Lifecycle.StoredConnection, { readonly integration: "imap" }>;

const encodeDisplay = StoreCatalog.encodeDisplay;
/**
 * Where an IMAP connection logs in after a login that worked, `logins` of them so far, with no
 * pause: what each saved success leaves.
 */
const working = (
  login: Pick<ImapSource.Display, "host" | "port" | "security" | "username">,
  logins: number
) => ({
  integration: "imap" as const,
  display: {
    host: login.host,
    port: login.port,
    security: login.security,
    username: login.username,
    logins
  } satisfies ImapSource.Display
});
/** Who the mailbox sends as, as its snapshot says it to builders' agents; nothing while it only reads. */
const sendingAs = (sending: Pick<Senders.Sending, "address" | "name"> | null) =>
  sending === null ? {} : { sending: { address: sending.address, name: sending.name } };
/** Whether two snapshots of sending say the same. */
const sameSender = (
  a: { readonly address: string; readonly name: string | null } | undefined,
  b: { readonly address: string; readonly name: string | null } | undefined
) => a?.address === b?.address && a?.name === b?.name;
/** The logins a connection has saved as working; absent is none. */
const loginsOf = (connection: Connection) =>
  connection.integration === "imap" ? (connection.display.logins ?? 0) : 0;
const safe = (operation: ConnectionStorageFailed["operation"]) => ({
  SqlError: (cause: SqlError) =>
    Effect.fail(new ConnectionStorageFailed({ operation, cause: Redacted.make(cause) })),
  SchemaError: (cause: Schema.SchemaError) =>
    Effect.fail(new ConnectionStorageFailed({ operation, cause: Redacted.make(cause) }))
});

export const make = Effect.gen(function* () {
  const {
    get,
    lock,
    snapshot: storedSnapshot,
    writeSnapshot,
    insert,
    claimed,
    reportedTransaction,
    audited,
    connectionRow,
    sql,
    keys,
    cryptography
  } = yield* Lifecycle.services;
  const imap = yield* ImapSource.Source;
  const smtp = yield* Smtp.Smtp;
  // ---------- IMAP: a mailbox login, paused when its server refuses it ----------

  const imapSecret = (current: StoredImap) =>
    keys.decrypt(current, current).pipe(Effect.flatMap(ImapSource.parseCredentials));
  const iso = (now: number) => DateTime.formatIso(DateTime.makeUnsafe(now));
  /**
   * Records a refused login on the connection, so no host process logs in with it again: once,
   * and only while what the attempt started under still stands. A refusal that arrives after
   * other credentials were saved (`credentialRevision`), or after a login with these ones worked
   * and was saved (`logins`), is stale and pauses nothing.
   */
  const imapPause = (
    input: { readonly companyId: string; readonly id: string },
    attempt: { readonly credentialRevision: number; readonly logins: number },
    paused: ImapSource.Paused
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* connectionRow({ ...input, locked: true });
        if (
          Option.isNone(locked) ||
          locked.value.integration !== "imap" ||
          locked.value.credentialRevision !== attempt.credentialRevision ||
          loginsOf(locked.value) !== attempt.logins ||
          locked.value.display.paused !== undefined
        )
          return;
        yield* sql`UPDATE connections SET display = ${encodeDisplay({
          integration: "imap",
          display: { ...locked.value.display, paused }
        })} WHERE id = ${input.id} AND company_id = ${input.companyId}`;
      })
    );
  /**
   * The stored login's Test on a fresh session, recorded in recent calls as the admin's. A login
   * the server refuses pauses the connection, and once the refusal is known the pause is saved
   * even if the request that asked goes away.
   */
  const imapCheck = (
    input: Identity,
    current: StoredImap,
    during: "test" | "refresh" | "reconnect"
  ) =>
    Effect.gen(function* () {
      const login = yield* imapSecret(current);
      return yield* Effect.uninterruptibleMask((restore) =>
        restore(
          audited(
            { ...input, integration: "imap" },
            `imap.${during}`,
            imap.inspect(ImapSource.settings(login))
          )
        ).pipe(
          Effect.catchTags({
            ImapLoginRefused: (error) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                yield* imapPause(
                  input,
                  {
                    credentialRevision: current.credentialRevision,
                    logins: current.display.logins ?? 0
                  },
                  { at: iso(now), reply: error.reply, during, by: input.userId }
                );
                return yield* error;
              })
          })
        )
      );
    });

  // ---------- sending: its own SMTP login, tested before it's saved ----------

  type Identified = Identity & { readonly integration: "imap" };
  /** The SMTP login a connection holds, or none while it only reads. */
  const storedSender = Effect.fnUntraced(function* (connection: Identified) {
    const row = yield* Senders.sealed(connection.id).pipe(
      Effect.provideService(SqlClient.SqlClient, sql)
    );
    return row === undefined
      ? undefined
      : yield* keys.decrypt(connection, row, "sending").pipe(Effect.flatMap(Smtp.unseal));
  });
  /**
   * The login an admin asked to send with. Without a password it's the stored one, and only for
   * the very server, port and username it was given for: no form can send it anywhere else.
   */
  const senderLogin = Effect.fnUntraced(function* (connection: Identified, input: Senders.Input) {
    const { host, port, username, password } = input;
    if (password !== undefined) return { host, port, username, password };
    const stored = yield* storedSender(connection);
    if (stored?.host !== host || stored.port !== port || stored.username !== username)
      return yield* new Senders.PasswordNeeded({});
    return stored;
  });
  /** The SMTP login's Test, recorded in recent calls as the admin's. */
  const checkSender = (connection: Identified, login: Smtp.Credentials) =>
    audited(connection, "imap.sending", smtp.check(Smtp.settings(login)));
  /** Saves sending with a login that worked, or `paused` with one that didn't. */
  const saveSender = Effect.fnUntraced(function* (
    connection: Identified,
    input: Omit<Senders.Input, "password">,
    login: Smtp.Credentials,
    paused: typeof Senders.Paused.Type | null = null
  ) {
    const sealed = yield* keys.encrypt(connection, Smtp.seal(login), "sending");
    const revision = yield* cryptography.internalId("snd");
    const { host, port, username, address, name, saveCopy } = input;
    const sender = { host, port, username, address, name, saveCopy, revision, paused };
    return Senders.save(connection.id, sender, sealed).pipe(
      Effect.provideService(SqlClient.SqlClient, sql)
    );
  });

  const imapConnect = Effect.fn("ConnectionStore.imapConnect")(function* (
    input: ConnectInput,
    report?: (connection: Connection) => Effect.Effect<void>
  ) {
    const submitted = yield* Senders.submitted(input.credentials);
    if (!("password" in submitted))
      return yield* new ImapSource.InvalidCredentials({ field: "password" });
    const { sending, ...login } = submitted;
    return yield* claimed(
      input,
      Effect.gen(function* () {
        const identity = {
          ...input,
          integration: "imap" as const,
          id: yield* cryptography.internalId("conn")
        };
        const snapshot = yield* audited(
          identity,
          "imap.connect",
          imap.inspect(ImapSource.settings(login))
        );
        const encrypted = yield* keys.encrypt(identity, ImapSource.credentials(login));
        let save: Effect.Effect<void, SqlError> = Effect.void;
        if (sending !== undefined) {
          const sender = yield* senderLogin(identity, sending);
          yield* checkSender(identity, sender);
          save = yield* saveSender(identity, sending, sender);
        }
        const now = yield* Clock.currentTimeMillis;
        return yield* reportedTransaction(
          Effect.gen(function* () {
            const connection = yield* insert(
              identity,
              input,
              working(login, 1),
              encrypted,
              { integration: "imap", snapshot: { ...snapshot, ...sendingAs(sending ?? null) } },
              now
            );
            if (sending === undefined) return connection;
            yield* save;
            return yield* get(input.companyId, identity.id);
          }),
          report
        );
      })
    );
  });

  /**
   * Test: the stored login on a fresh session, then the SMTP login where the mailbox sends. Logging
   * in is the way out of a pause, each login's own: reading is saved as working before sending is
   * tried, and a refused SMTP login pauses only sending.
   */
  const imapTest = Effect.fn("ConnectionStore.imapTest")(function* (
    input: Identity,
    current: StoredImap
  ) {
    yield* imapCheck(input, current, "test");
    const now = yield* Clock.currentTimeMillis;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* lock(input, current);
        yield* sql`UPDATE connections SET last_tested_at = to_timestamp(${now / 1_000}),
            display = ${encodeDisplay(working(current.display, loginsOf(locked) + 1))}
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
      })
    );
    const connection = { ...input, integration: "imap" as const };
    const sender = current.sending === null ? undefined : yield* storedSender(connection);
    if (current.sending !== null && sender !== undefined) {
      const { revision } = current.sending;
      yield* checkSender(connection, sender).pipe(
        Effect.catchTags({
          SmtpLoginRefused: (error) =>
            Effect.gen(function* () {
              const at = iso(yield* Clock.currentTimeMillis);
              yield* Senders.pause(input.id, revision, { at, reply: error.reply });
              return yield* error;
            })
        }),
        Effect.andThen(cryptography.internalId("snd")),
        Effect.flatMap((next) => Senders.worked(input.id, revision, next)),
        Effect.provideService(SqlClient.SqlClient, sql)
      );
    }
    return yield* get(input.companyId, input.id);
  });

  /**
   * The connection locked for a change to its sending, only while that is still what the change
   * was made from: one saved while this one's login was tried is never written over.
   */
  const lockSending = Effect.fnUntraced(function* (input: Identity, current: StoredImap) {
    const locked = yield* lock(input, current);
    const now = yield* Senders.sealed(input.id).pipe(
      Effect.provideService(SqlClient.SqlClient, sql)
    );
    if (now?.revision !== current.sending?.revision) return yield* new ConnectionChanged({});
    return locked;
  });

  /**
   * Change sending: turned on or changed with a login that works, or off, which forgets the login.
   * What builders' agents are told, whether it sends and as whom, is a new snapshot revision; the
   * mailbox's own login, folders and every declaration stay.
   */
  const imapSending = Effect.fn("ConnectionStore.imapSending")(function* (
    input: CredentialsInput,
    current: StoredImap,
    sending: Senders.Input | null
  ) {
    const connection = { ...input, integration: "imap" as const };
    let change = Senders.remove(input.id).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    if (sending !== null) {
      const login = yield* senderLogin(connection, sending);
      yield* checkSender(connection, login);
      change = yield* saveSender(connection, sending, login);
    }
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lockSending(input, current);
        yield* change;
        const metadata = yield* storedSnapshot(input.companyId, input.id, current.metadataRevision);
        if (metadata.integration !== "imap") return yield* new ConnectionChanged({});
        const { sending: before, ...snapshot } = metadata.snapshot;
        const { sending: after } = sendingAs(sending);
        if (!sameSender(before, after)) {
          const revision = current.metadataRevision + 1;
          yield* writeSnapshot(
            input,
            revision,
            { integration: "imap", snapshot: { ...snapshot, ...sendingAs(sending) } },
            now
          );
          yield* sql`UPDATE connections SET metadata_revision = ${revision}
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        }
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /**
   * Sending saved with the mailbox's new password, at the server, port and username it already has:
   * tried first, and saved whatever the SMTP server says, since the old one is on its way out. A
   * refusal pauses sending with its reason; reading never waits on it.
   */
  const sendWith = Effect.fnUntraced(function* (
    connection: Identified,
    sending: Senders.Sending,
    password: string
  ) {
    const { host, port, username } = sending;
    const login = { host, port, username, password };
    const paused = yield* checkSender(connection, login).pipe(
      Effect.as(null),
      Effect.catchTags({
        SmtpLoginRefused: (error) =>
          Effect.map(Clock.currentTimeMillis, (now) => ({ at: iso(now), reply: error.reply })),
        SmtpUnreachable: () => Effect.succeed(null)
      })
    );
    return yield* saveSender(connection, sending, login, paused);
  });

  /**
   * Replace password: the new password's Test, then saved in place of the old with the pause
   * cleared. The login stays where it was, and so does the snapshot: a new password changes
   * nothing patches read. A disconnected connection stays disconnected.
   *
   * The SMTP login takes the new password too only when the admin said so, on the form that names
   * its server; otherwise it stays as it is.
   */
  const imapReplace = Effect.fn("ConnectionStore.imapReplace")(function* (
    input: CredentialsInput,
    current: StoredImap
  ) {
    const submitted = yield* Senders.submitted(input.credentials);
    if (!("password" in submitted)) return yield* imapSending(input, current, submitted.sending);
    const { host, port, security, username, password } = submitted;
    const login = { host, port, security, username, password };
    if (target(login) !== target(current.display))
      return yield* new ConnectionRetargetUnavailable({});
    // Changed since the form named its server: the new password goes nowhere.
    const told = submitted.sendWithIt === undefined ? undefined : current.sending;
    if (told === null || (told !== undefined && told.revision !== submitted.sendWithIt))
      return yield* new ConnectionChanged({});
    yield* audited(
      { ...input, integration: "imap" },
      "imap.replace",
      imap.inspect(ImapSource.settings(login))
    );
    const encrypted = yield* keys.encrypt(current, ImapSource.credentials(login));
    const resend =
      told === undefined
        ? undefined
        : yield* sendWith({ ...input, integration: "imap" }, told, password);
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* resend === undefined
          ? lock(input, current)
          : lockSending(input, current);
        if (resend !== undefined) yield* resend;
        yield* sql`UPDATE connections SET display = ${encodeDisplay(working(login, loginsOf(locked) + 1))},
            credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId},
            credential_revision = credential_revision + 1,
            last_tested_at = to_timestamp(${now / 1_000})
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /** Refresh folders: a fresh session's folders as a new snapshot revision. Never while paused. */
  const imapRefresh = Effect.fn("ConnectionStore.imapRefresh")(function* (
    input: Identity,
    current: StoredImap
  ) {
    if (current.status !== "connected") return yield* new ConnectionNotConnected({});
    if (current.display.paused !== undefined)
      return yield* new ImapSource.ConnectionPaused({ at: current.display.paused.at });
    const snapshot = yield* imapCheck(input, current, "refresh");
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* lock(input, current);
        const revision = current.metadataRevision + 1;
        const sending = locked.integration === "imap" ? locked.sending : null;
        yield* writeSnapshot(
          input,
          revision,
          { integration: "imap", snapshot: { ...snapshot, ...sendingAs(sending) } },
          now
        );
        yield* sql`UPDATE connections SET metadata_revision = ${revision},
            display = ${encodeDisplay(working(current.display, loginsOf(locked) + 1))},
            last_tested_at = to_timestamp(${now / 1_000}),
            last_discovered_at = to_timestamp(${now / 1_000})
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /** Reconnect always logs in on a fresh session; one that works clears a pause too. */
  const imapReconnect = Effect.fn("ConnectionStore.imapReconnect")(function* (
    input: Identity,
    current: StoredImap
  ) {
    yield* imapCheck(input, current, "reconnect");
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* lock(input, current);
        yield* sql`UPDATE connections SET status = 'connected', credential_revision = credential_revision + 1,
            display = ${encodeDisplay(working(current.display, loginsOf(locked) + 1))},
            last_tested_at = to_timestamp(${now / 1_000})
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  const pauseLogin = Effect.fn("ConnectionStore.pauseLogin")(
    function* (input: {
      readonly companyId: string;
      readonly id: string;
      readonly credentialRevision: number;
      readonly logins: number;
      readonly reply: ImapSource.Paused["reply"];
    }) {
      const now = yield* Clock.currentTimeMillis;
      yield* imapPause(input, input, {
        at: iso(now),
        reply: input.reply,
        during: "call"
      });
    },
    Effect.catchTags(safe("pauseLogin"))
  );

  return Lifecycle.narrowed("imap", {
    connect: imapConnect,
    rotate: imapReplace,
    test: imapTest,
    discover: (input, current, credentials) =>
      credentials === undefined
        ? imapRefresh(input, current)
        : Effect.fail(new ConnectionRetargetUnavailable({})),
    reconnect: imapReconnect,
    pauseLogin
  });
});
