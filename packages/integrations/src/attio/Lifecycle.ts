import * as StoreCatalog from "../StoreCatalog.js";

import { Cryptography } from "@patchy/core";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Redacted from "effect/Redacted";

import * as SqlClient from "effect/sql/SqlClient";

import * as ConnectionStore from "../ConnectionStore.js";

import {
  Connection,
  ConnectionChanged,
  ConnectionNotConnected,
  ConnectionRetargetUnavailable,
  type ConnectInput,
  type CredentialsInput,
  type Identity
} from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";

import { reaches as attioReaches } from "../attio/index.js";
import * as Replacement from "../Replacement.js";
import * as AttioSource from "../attio/Source.js";

import * as Lifecycle from "../Lifecycle.js";
import type * as Facets from "../IntegrationFacets.js";

type StoredAttio = Extract<Lifecycle.StoredConnection, { readonly integration: "attio" }>;

const encodeDisplay = StoreCatalog.encodeDisplay;

export const make: Effect.Effect<
  Lifecycle.Lifecycle,
  never,
  | Lifecycle.Persistence
  | SqlClient.SqlClient
  | CredentialKeys.CredentialKeys
  | Cryptography.Cryptography
  | AttioSource.Source
> = Effect.gen(function* () {
  const storage = yield* Lifecycle.Persistence;
  const {
    get,
    lock,
    snapshot,
    writeSnapshot,
    insert,
    claimed,
    reportedTransaction,
    audited,
    liveOwners
  } = storage;
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* CredentialKeys.CredentialKeys;
  const cryptography = yield* Cryptography.Cryptography;
  const attio = yield* AttioSource.Source;
  // ---------- Attio: a read-only key, checked at every turn ----------

  const attioSecret = (current: StoredAttio) =>
    keys.decrypt(current, current).pipe(Effect.flatMap(AttioSource.parseCredentials));
  /** What a passing check found, with no write scope left to name. */
  const attioDisplay = (self: AttioSource.Self, keyHint: string): AttioSource.Display => ({
    workspace: self.workspace,
    keyHint,
    scopes: self.scopes
  });
  /** The key's workspace must be the connection's: a key never moves a connection. */
  const sameWorkspace = (current: StoredAttio, self: AttioSource.Self) =>
    self.workspace.id === current.display.workspace.id
      ? Effect.void
      : Effect.fail(
          new AttioSource.OtherWorkspace({
            expected: current.display.workspace.name,
            found: self.workspace.name
          })
        );
  /**
   * A check found the stored key can write: disconnect as an admin's Disconnect does, naming the
   * scopes and the admin whose check it was, but only while the key it checked is still the
   * connection's, so a Replace key that landed meanwhile keeps its connection. Patchy never keeps
   * using a key it knows can write.
   */
  const attioWritable = (
    input: Identity,
    checked: StoredAttio,
    during: "test" | "refresh" | "reconnect",
    error: AttioSource.WriteScopes
  ) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const locked = yield* lock(input);
          if (locked.credentialRevision !== checked.credentialRevision) return;
          const display: AttioSource.Display = {
            ...checked.display,
            writable: {
              scopes: error.scopes,
              by: input.userId,
              at: DateTime.formatIso(DateTime.makeUnsafe(now)),
              during
            }
          };
          yield* sql`UPDATE connections SET display = ${encodeDisplay({ integration: "attio", display })}
              ${locked.status === "connected" ? sql`, status = 'disconnected', credential_revision = credential_revision + 1` : sql``}
              WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        })
      );
      return yield* error;
    });
  /**
   * The stored key's check, recorded in recent calls as the admin's. Asking Attio may be
   * interrupted; once the check finds the key can write, the disconnect runs to its end even if
   * the request that asked goes away, so a writable key is never left connected.
   */
  const attioCheck = (input: Identity, current: StoredAttio, during: "test" | "reconnect") =>
    Effect.gen(function* () {
      const { key } = yield* attioSecret(current);
      const self = yield* Effect.uninterruptibleMask((restore) =>
        restore(
          audited(
            { ...input, integration: "attio" },
            "attio.check",
            attio.check(Redacted.make(key))
          )
        ).pipe(
          Effect.catchTags({
            AttioWriteScopes: (error) => attioWritable(input, current, during, error)
          })
        )
      );
      yield* sameWorkspace(current, self);
      return self;
    });

  const attioConnect = Effect.fn("ConnectionStore.attioConnect")(function* (
    input: ConnectInput,
    report?: (connection: Connection) => Effect.Effect<void>
  ) {
    // An interrupted connect never keeps the name.
    return yield* claimed(
      input,
      Effect.gen(function* () {
        const identity = {
          ...input,
          integration: "attio" as const,
          id: yield* cryptography.internalId("conn")
        };
        const { self, snapshot } = yield* audited(
          identity,
          "attio.discover",
          attio.inspect(input.credentials)
        );
        const encrypted = yield* keys.encrypt(
          identity,
          AttioSource.credentials({
            key: Redacted.value(input.credentials),
            workspaceId: self.workspace.id
          })
        );
        const now = yield* Clock.currentTimeMillis;
        return yield* reportedTransaction(
          insert(
            identity,
            input,
            {
              integration: "attio",
              display: attioDisplay(self, AttioSource.keyHint(input.credentials))
            },
            encrypted,
            { integration: "attio", snapshot },
            now
          ),
          report
        );
      })
    );
  });

  /** Test: the check, and what it found about the workspace and the key's scopes. */
  const attioTest = Effect.fn("ConnectionStore.attioTest")(function* (
    input: Identity,
    current: StoredAttio
  ) {
    const self = yield* attioCheck(input, current, "test");
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(input, current);
        const display = { ...current.display, workspace: self.workspace, scopes: self.scopes };
        yield* sql`UPDATE connections SET last_tested_at = to_timestamp(${now / 1_000}),
            display = ${encodeDisplay({ integration: "attio", display })}
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /** Replace key: the new key's check and discovery, saved together or not at all. */
  const attioReplace = Effect.fn("ConnectionStore.attioReplace")(function* (
    input: CredentialsInput,
    current: StoredAttio,
    confirmed?: Replacement.Confirmation
  ) {
    const { self, snapshot: discovered } = yield* audited(
      { ...input, integration: "attio" },
      "attio.discover",
      attio.inspect(input.credentials)
    );
    yield* sameWorkspace(current, self);
    const previous = yield* snapshot(input.companyId, input.id, current.metadataRevision);
    if (previous.integration !== "attio") return yield* new ConnectionChanged({});
    if (confirmed !== undefined) yield* Replacement.checkExpiry(confirmed);
    const before = attioReaches(previous.snapshot);
    const after = attioReaches(discovered);
    const afterIds = new Set(after.map(({ id }) => id));
    const missing = before.filter(({ id }) => !afterIds.has(id));
    const allowed = new Set(confirmed?.missing);
    if (missing.some(({ id }) => !allowed.has(id))) {
      const patches = (yield* liveOwners(input)).map(({ name }) => name);
      const confirmation = yield* Replacement.seal(keys, current, {
        key: Redacted.value(input.credentials),
        missing: missing.map(({ id }) => id),
        expires: confirmed?.expires ?? (yield* Clock.currentTimeMillis) + Replacement.lifetime,
        credentialRevision: current.credentialRevision
      });
      return yield* new ConnectionStore.ConnectionLosesReach({
        before,
        after,
        missing,
        patches,
        confirmation
      });
    }
    const encrypted = yield* keys.encrypt(
      current,
      AttioSource.credentials({
        key: Redacted.value(input.credentials),
        workspaceId: self.workspace.id
      })
    );
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(input, current);
        if (confirmed !== undefined) yield* Replacement.checkExpiry(confirmed);
        const revision = current.metadataRevision + 1;
        yield* writeSnapshot(input, revision, { integration: "attio", snapshot: discovered }, now);
        // A disconnected connection stays disconnected; the new key was checked read-only.
        const display = attioDisplay(self, AttioSource.keyHint(input.credentials));
        yield* sql`UPDATE connections SET metadata_revision = ${revision},
            display = ${encodeDisplay({ integration: "attio", display })},
            credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId},
            credential_revision = credential_revision + 1,
            last_tested_at = to_timestamp(${now / 1_000}),
            last_discovered_at = to_timestamp(${now / 1_000})
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /** Refresh: the stored key's check and a fresh discovery, attributed to the admin. */
  const attioRefresh = Effect.fn("ConnectionStore.attioRefresh")(function* (
    input: Identity,
    current: StoredAttio
  ) {
    if (current.status !== "connected") return yield* new ConnectionNotConnected({});
    const { key } = yield* attioSecret(current);
    // As for the check: once Refresh finds the key can write, the disconnect isn't interrupted.
    const { self, snapshot } = yield* Effect.uninterruptibleMask((restore) =>
      restore(
        audited(
          { ...input, integration: "attio" },
          "attio.discover",
          attio.inspect(Redacted.make(key))
        )
      ).pipe(
        Effect.catchTags({
          AttioWriteScopes: (error) => attioWritable(input, current, "refresh", error)
        })
      )
    );
    yield* sameWorkspace(current, self);
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(input, current);
        const revision = current.metadataRevision + 1;
        yield* writeSnapshot(input, revision, { integration: "attio", snapshot }, now);
        const display = attioDisplay(self, current.display.keyHint);
        yield* sql`UPDATE connections SET metadata_revision = ${revision},
            display = ${encodeDisplay({ integration: "attio", display })},
            last_tested_at = to_timestamp(${now / 1_000}),
            last_discovered_at = to_timestamp(${now / 1_000})
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /** Reconnect runs the check; a key that still writes keeps the connection disconnected. */
  const attioReconnect = Effect.fn("ConnectionStore.attioReconnect")(function* (
    input: Identity,
    current: StoredAttio
  ) {
    const self = yield* attioCheck(input, current, "reconnect");
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(input, current);
        const display = attioDisplay(self, current.display.keyHint);
        yield* sql`UPDATE connections SET status = 'connected', credential_revision = credential_revision + 1,
            display = ${encodeDisplay({ integration: "attio", display })},
            last_tested_at = to_timestamp(${now / 1_000}) WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  return {
    connect: attioConnect,
    rotate: (input, current) =>
      Lifecycle.forConnection("attio", current, (c) => attioReplace(input, c)),
    test: (input, current) => Lifecycle.forConnection("attio", current, (c) => attioTest(input, c)),
    discover: (input, current, credentials) =>
      Lifecycle.forConnection("attio", current, (c) =>
        credentials === undefined
          ? attioRefresh(input, c)
          : Effect.fail(new ConnectionRetargetUnavailable({}))
      ),
    reconnect: (input, current) =>
      Lifecycle.forConnection("attio", current, (c) => attioReconnect(input, c)),
    confirmed: (input, current, confirmed) =>
      Lifecycle.forConnection("attio", current, (c) =>
        attioReplace({ ...input, credentials: Redacted.make(confirmed.key) }, c, confirmed)
      )
  };
});

export type Facet = Facets.Satisfies<Facets.Lifecycle, typeof import("./Lifecycle.js")>;
