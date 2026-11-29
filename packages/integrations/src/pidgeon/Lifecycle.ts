import * as StoreCatalog from "../StoreCatalog.js";

import { Cryptography } from "@patchy/core";

import * as Clock from "effect/Clock";

import * as Effect from "effect/Effect";

import * as SqlClient from "effect/sql/SqlClient";

import {
  Connection,
  ConnectionNotConnected,
  ConnectionNotFound,
  ConnectionRetargetUnavailable,
  type ConnectInput,
  type CredentialsInput,
  type Identity
} from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";

import * as PidgeonKeys from "../pidgeon/Keys.js";

import * as PidgeonSource from "../pidgeon/Source.js";

import * as Lifecycle from "../Lifecycle.js";
import type * as Facets from "../IntegrationFacets.js";

type StoredPidgeon = Extract<Lifecycle.StoredConnection, { readonly integration: "pidgeon" }>;

const encodeDisplay = StoreCatalog.encodeDisplay;

export const make: Effect.Effect<
  Lifecycle.Lifecycle,
  never,
  | Lifecycle.Persistence
  | SqlClient.SqlClient
  | CredentialKeys.CredentialKeys
  | Cryptography.Cryptography
  | PidgeonSource.Source
> = Effect.gen(function* () {
  const storage = yield* Lifecycle.Persistence;
  const { get, lock, snapshot, writeSnapshot, insert, claimed, reportedTransaction, audited } =
    storage;
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* CredentialKeys.CredentialKeys;
  const cryptography = yield* Cryptography.Cryptography;
  const pidgeonSource = yield* PidgeonSource.Source;
  // ---------- Pidgeon: a pasted key, kept with the one inbox it serves here ----------

  const secretOf = (current: StoredPidgeon) =>
    keys
      .decrypt(current, current)
      .pipe(Effect.flatMap((value) => PidgeonSource.parseCredentials(value)));
  const sealed = (current: Identity, value: PidgeonSource.Credentials) =>
    keys.encrypt(
      { companyId: current.companyId, id: current.id, integration: "pidgeon" },
      PidgeonSource.credentials(value)
    );
  const withPidgeon = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(PidgeonSource.Source, pidgeonSource));

  /** Connect: the pasted key's checks and the snapshot it read, saved with the inbox's id. */
  const pidgeonConnect = Effect.fn("ConnectionStore.pidgeonConnect")(function* (
    input: ConnectInput,
    report?: (connection: Connection) => Effect.Effect<void>
  ) {
    const request = yield* PidgeonKeys.parseConnect(input.credentials);
    // An interrupted connect never keeps the name.
    return yield* claimed(
      input,
      Effect.gen(function* () {
        const identity = {
          ...input,
          integration: "pidgeon" as const,
          id: yield* cryptography.internalId("conn")
        };
        const checked = yield* audited(
          identity,
          "pidgeon.connect",
          withPidgeon(PidgeonKeys.connect(request))
        );
        const encrypted = yield* sealed(identity, checked.credentials);
        const now = yield* Clock.currentTimeMillis;
        return yield* reportedTransaction(
          insert(
            identity,
            input,
            { integration: "pidgeon", display: checked.display },
            encrypted,
            { integration: "pidgeon", snapshot: checked.snapshot },
            now
          ),
          report
        );
      })
    );
  });

  /**
   * Saves what a Pidgeon check found under the connection's lock, as a new snapshot revision:
   * its display, and its key when it brought a new one.
   */
  const pidgeonSave = (
    input: Identity,
    current: StoredPidgeon,
    checked: Omit<PidgeonKeys.Checked, "credentials"> & {
      readonly credentials?: PidgeonSource.Credentials;
    },
    tested: boolean
  ) =>
    Effect.gen(function* () {
      const encrypted =
        checked.credentials === undefined ? undefined : yield* sealed(input, checked.credentials);
      const now = yield* Clock.currentTimeMillis;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lock(input, current);
          const revision = current.metadataRevision + 1;
          yield* writeSnapshot(
            input,
            revision,
            { integration: "pidgeon", snapshot: checked.snapshot },
            now
          );
          yield* sql`UPDATE connections SET metadata_revision = ${revision},
              display = ${encodeDisplay({ integration: "pidgeon", display: checked.display })}
              ${encrypted === undefined ? sql`` : sql`, credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId}, credential_revision = credential_revision + 1`}
              ${tested ? sql`, last_tested_at = to_timestamp(${now / 1_000}), last_discovered_at = to_timestamp(${now / 1_000})` : sql``}
              WHERE id = ${input.id} AND company_id = ${input.companyId}`;
          return yield* get(input.companyId, input.id);
        })
      );
    });

  /**
   * Replace key: a new key, checked to reach the same inbox and do what patches may, saved with a
   * fresh snapshot. Change access: Patchy's own setting, so lowering it asks Pidgeon nothing;
   * raising it to send checks that the stored key can send.
   */
  const pidgeonChange = Effect.fn("ConnectionStore.pidgeonChange")(function* (
    input: CredentialsInput,
    current: StoredPidgeon
  ) {
    const change = yield* PidgeonKeys.parseChange(input.credentials);
    const identity = { ...input, integration: "pidgeon" as const };
    if ("key" in change)
      return yield* pidgeonSave(
        input,
        current,
        yield* audited(
          identity,
          "pidgeon.replace",
          withPidgeon(PidgeonKeys.replace(change.key, current.display))
        ),
        true
      );
    if (change.access === current.display.access) return yield* get(input.companyId, input.id);
    if (change.access === "send")
      return yield* pidgeonSave(
        input,
        current,
        yield* audited(
          identity,
          "pidgeon.access",
          withPidgeon(PidgeonKeys.inspect(yield* secretOf(current), current.display, "send"))
        ),
        true
      );
    const kept = yield* snapshot(input.companyId, input.id, current.metadataRevision);
    if (kept.integration !== "pidgeon")
      return yield* new ConnectionNotFound({
        companyId: input.companyId,
        lookup: { id: input.id }
      });
    return yield* pidgeonSave(
      input,
      current,
      {
        display: { ...current.display, access: "read" },
        snapshot: { ...kept.snapshot, access: "read" }
      },
      false
    );
  });

  /** Test connection: the stored key's checks at the connection's access. */
  const pidgeonTest = Effect.fn("ConnectionStore.pidgeonTest")(function* (
    input: Identity,
    current: StoredPidgeon
  ) {
    yield* withPidgeon(PidgeonKeys.test(yield* secretOf(current), current.display));
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(input, current);
        yield* sql`UPDATE connections SET last_tested_at = to_timestamp(${now / 1_000}) WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /** Refresh labels: the stored key's checks and a fresh snapshot, attributed to the admin. */
  const pidgeonRefresh = Effect.fn("ConnectionStore.pidgeonRefresh")(function* (
    input: Identity,
    current: StoredPidgeon
  ) {
    if (current.status !== "connected") return yield* new ConnectionNotConnected({});
    const credentials = yield* secretOf(current);
    const checked = yield* audited(
      { ...input, integration: "pidgeon" },
      "pidgeon.discover",
      withPidgeon(PidgeonKeys.inspect(credentials, current.display, current.display.access))
    );
    return yield* pidgeonSave(
      input,
      current,
      { display: checked.display, snapshot: checked.snapshot },
      true
    );
  });

  return {
    connect: pidgeonConnect,
    rotate: (input, current) =>
      Lifecycle.forConnection("pidgeon", current, (c) => pidgeonChange(input, c)),
    test: (input, current) =>
      Lifecycle.forConnection("pidgeon", current, (c) => pidgeonTest(input, c)),
    discover: (input, current, credentials) =>
      Lifecycle.forConnection("pidgeon", current, (c) =>
        credentials === undefined
          ? pidgeonRefresh(input, c)
          : Effect.fail(new ConnectionRetargetUnavailable({}))
      ),
    reconnect: (_input, current) =>
      Lifecycle.forConnection("pidgeon", current, (c) =>
        Effect.gen(function* () {
          yield* withPidgeon(PidgeonKeys.test(yield* secretOf(c), c.display));
        })
      )
  };
});

export type Facet = Facets.Satisfies<Facets.Lifecycle, typeof import("./Lifecycle.js")>;
