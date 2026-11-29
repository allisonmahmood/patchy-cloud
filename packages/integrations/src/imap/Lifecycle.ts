import * as StoreCatalog from "../StoreCatalog.js";

import { Cryptography } from "@patchy/core";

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
  ConnectionNotConnected,
  ConnectionRetargetUnavailable,
  ConnectionStorageFailed,
  type ConnectInput,
  type CredentialsInput,
  type Identity
} from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";

import * as ImapSource from "../imap/Source.js";

import * as Lifecycle from "../Lifecycle.js";
import type * as Facets from "../IntegrationFacets.js";

type StoredImap = Extract<Lifecycle.StoredConnection, { readonly integration: "imap" }>;

const encodeDisplay = StoreCatalog.encodeDisplay;
/** One mailbox login: the same host, port, security and username. */
const sameLogin = (
  current: Pick<ImapSource.Display, "host" | "port" | "security" | "username">,
  next: Pick<ImapSource.Display, "host" | "port" | "security" | "username">
) =>
  next.host === current.host &&
  next.port === current.port &&
  next.security === current.security &&
  next.username === current.username;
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
/** The logins a connection has saved as working; absent is none. */
const loginsOf = (connection: Connection) =>
  connection.integration === "imap" ? (connection.display.logins ?? 0) : 0;
const safe = (operation: ConnectionStorageFailed["operation"]) => ({
  SqlError: (cause: SqlError) =>
    Effect.fail(new ConnectionStorageFailed({ operation, cause: Redacted.make(cause) })),
  SchemaError: (cause: Schema.SchemaError) =>
    Effect.fail(new ConnectionStorageFailed({ operation, cause: Redacted.make(cause) }))
});

export const make: Effect.Effect<
  Lifecycle.Lifecycle,
  never,
  | Lifecycle.Persistence
  | SqlClient.SqlClient
  | CredentialKeys.CredentialKeys
  | Cryptography.Cryptography
  | ImapSource.Source
> = Effect.gen(function* () {
  const storage = yield* Lifecycle.Persistence;
  const { get, lock, writeSnapshot, insert, claimed, reportedTransaction, audited, connectionRow } =
    storage;
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* CredentialKeys.CredentialKeys;
  const cryptography = yield* Cryptography.Cryptography;
  const imap = yield* ImapSource.Source;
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

  const imapConnect = Effect.fn("ConnectionStore.imapConnect")(function* (
    input: ConnectInput,
    report?: (connection: Connection) => Effect.Effect<void>
  ) {
    const login = yield* ImapSource.parseCredentials(input.credentials);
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
        const now = yield* Clock.currentTimeMillis;
        return yield* reportedTransaction(
          insert(
            identity,
            input,
            working(login, 1),
            encrypted,
            { integration: "imap", snapshot },
            now
          ),
          report
        );
      })
    );
  });

  /** Test: the stored login on a fresh session. Logging in is the way out of a pause. */
  const imapTest = Effect.fn("ConnectionStore.imapTest")(function* (
    input: Identity,
    current: StoredImap
  ) {
    yield* imapCheck(input, current, "test");
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* lock(input, current);
        yield* sql`UPDATE connections SET last_tested_at = to_timestamp(${now / 1_000}),
            display = ${encodeDisplay(working(current.display, loginsOf(locked) + 1))}
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /**
   * Replace password: the new password's Test, then saved in place of the old with the pause
   * cleared. The login stays where it was, and so does the snapshot: a new password changes
   * nothing patches read. A disconnected connection stays disconnected.
   */
  const imapReplace = Effect.fn("ConnectionStore.imapReplace")(function* (
    input: CredentialsInput,
    current: StoredImap
  ) {
    const login = yield* ImapSource.parseCredentials(input.credentials);
    if (!sameLogin(current.display, login)) return yield* new ConnectionRetargetUnavailable({});
    yield* audited(
      { ...input, integration: "imap" },
      "imap.replace",
      imap.inspect(ImapSource.settings(login))
    );
    const encrypted = yield* keys.encrypt(current, ImapSource.credentials(login));
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* lock(input, current);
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
        yield* writeSnapshot(input, revision, { integration: "imap", snapshot }, now);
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

  return {
    connect: imapConnect,
    rotate: (input, current) =>
      Lifecycle.forConnection("imap", current, (c) => imapReplace(input, c)),
    test: (input, current) => Lifecycle.forConnection("imap", current, (c) => imapTest(input, c)),
    discover: (input, current, credentials) =>
      Lifecycle.forConnection("imap", current, (c) =>
        credentials === undefined
          ? imapRefresh(input, c)
          : Effect.fail(new ConnectionRetargetUnavailable({}))
      ),
    reconnect: (input, current) =>
      Lifecycle.forConnection("imap", current, (c) => imapReconnect(input, c)),
    pauseLogin
  };
});

export type Facet = Facets.Satisfies<Facets.Lifecycle, typeof import("./Lifecycle.js")>;
