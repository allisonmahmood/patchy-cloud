import * as StoreCatalog from "../StoreCatalog.js";

import { NotionSnapshot } from "@patchy/api";

import { Cryptography } from "@patchy/core";

import * as Clock from "effect/Clock";

import * as Effect from "effect/Effect";

import * as Redacted from "effect/Redacted";

import * as SqlClient from "effect/sql/SqlClient";

import * as ConnectionStore from "../ConnectionStore.js";

import {
  Connection,
  ConnectionChanged,
  ConnectionNotConnected,
  ConnectionNotFound,
  ConnectionRetargetUnavailable,
  type ConnectInput,
  type CredentialsInput,
  type Identity
} from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";

import { reaches as notionReaches } from "../notion/index.js";

import * as Replacement from "../Replacement.js";

import * as NotionSource from "../notion/Source.js";

import * as Lifecycle from "../Lifecycle.js";
import type * as Facets from "../IntegrationFacets.js";

type StoredNotion = Extract<Lifecycle.StoredConnection, { readonly integration: "notion" }>;

const encodeDisplay = StoreCatalog.encodeDisplay;

export const make: Effect.Effect<
  Lifecycle.Lifecycle,
  never,
  | Lifecycle.Persistence
  | SqlClient.SqlClient
  | CredentialKeys.CredentialKeys
  | Cryptography.Cryptography
  | NotionSource.Source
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
  const notion = yield* NotionSource.Source;
  // ---------- Notion: a workspace's internal connection, its access Patchy's own setting ----------

  const notionSecret = (current: StoredNotion) =>
    keys.decrypt(current, current).pipe(Effect.flatMap(NotionSource.parseCredentials));
  /** What a snapshot says about its connection, as the connection shows it. */
  const notionDisplay = (snapshot: NotionSnapshot, keyHint: string): NotionSource.Display => ({
    workspace: snapshot.workspace,
    botId: snapshot.botId,
    access: snapshot.access,
    keyHint
  });

  /** Connect: the token's check and discovery at the access chosen, saved together or not at all. */
  const notionConnect = Effect.fn("ConnectionStore.notionConnect")(function* (
    input: ConnectInput,
    report?: (connection: Connection) => Effect.Effect<void>
  ) {
    const request = yield* NotionSource.parseConnect(input.credentials);
    // An interrupted connect never keeps the name.
    return yield* claimed(
      input,
      Effect.gen(function* () {
        const identity = {
          ...input,
          integration: "notion" as const,
          id: yield* cryptography.internalId("conn")
        };
        const key = Redacted.make(request.key);
        const snapshot = yield* audited(
          identity,
          "notion.discover",
          notion.inspect(key, request.access)
        );
        const encrypted = yield* keys.encrypt(
          identity,
          NotionSource.credentials({ key: request.key, workspaceId: snapshot.workspace.id })
        );
        const now = yield* Clock.currentTimeMillis;
        return yield* reportedTransaction(
          insert(
            identity,
            input,
            {
              integration: "notion",
              display: notionDisplay(snapshot, NotionSource.keyHint(key))
            },
            encrypted,
            { integration: "notion", snapshot },
            now
          ),
          report
        );
      })
    );
  });

  /**
   * Saves a snapshot as the connection's next revision under its lock, with the display it
   * implies and a replacement token when there is one; a discovery also stamps when it ran.
   */
  const notionSave = (
    input: Identity,
    current: StoredNotion,
    saved: {
      readonly snapshot: NotionSnapshot;
      readonly keyHint: string;
      readonly encrypted?: CredentialKeys.EncryptedCredentials | undefined;
    },
    discovered: boolean,
    confirmed?: Replacement.Confirmation
  ) =>
    Effect.gen(function* () {
      const { snapshot, keyHint, encrypted } = saved;
      const now = yield* Clock.currentTimeMillis;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lock(input, current);
          if (confirmed !== undefined) yield* Replacement.checkExpiry(confirmed);
          const revision = current.metadataRevision + 1;
          yield* writeSnapshot(input, revision, { integration: "notion", snapshot }, now);
          yield* sql`UPDATE connections SET metadata_revision = ${revision},
              display = ${encodeDisplay({ integration: "notion", display: notionDisplay(snapshot, keyHint) })}
              ${encrypted === undefined ? sql`` : sql`, credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId}, credential_revision = credential_revision + 1`}
              ${discovered ? sql`, last_tested_at = to_timestamp(${now / 1_000}), last_discovered_at = to_timestamp(${now / 1_000})` : sql``}
              WHERE id = ${input.id} AND company_id = ${input.companyId}`;
          return yield* get(input.companyId, input.id);
        })
      );
    });

  /**
   * Refresh with the stored token, or Replace token with a new one from the same workspace: the
   * check and a fresh discovery, attributed to the admin. A failed check keeps the working token.
   */
  const snapshotOfNotion = Effect.fnUntraced(function* (input: Identity, current: StoredNotion) {
    const previous = yield* snapshot(input.companyId, input.id, current.metadataRevision);
    if (previous.integration !== "notion") return yield* new ConnectionChanged({});
    return previous.snapshot;
  });
  const notionDiscover = Effect.fn("ConnectionStore.notionDiscover")(function* (
    input: Identity,
    current: StoredNotion,
    replacement?: string,
    confirmed?: Replacement.Confirmation
  ) {
    if (replacement === undefined && current.status !== "connected")
      return yield* new ConnectionNotConnected({});
    const token = replacement ?? (yield* notionSecret(current)).key;
    const key = Redacted.make(token);
    const snapshot = yield* audited(
      { ...input, integration: "notion" },
      "notion.discover",
      notion.inspect(key, current.display.access, current.display.workspace.id)
    );
    if (replacement !== undefined) {
      const previous = yield* snapshotOfNotion(input, current);
      if (confirmed !== undefined) yield* Replacement.checkExpiry(confirmed);
      const before = notionReaches(previous);
      const after = notionReaches(snapshot);
      const afterIds = new Set(after.map(({ id }) => id));
      const missing = before.filter(({ id }) => !afterIds.has(id));
      const allowed = new Set(confirmed?.missing);
      if (missing.some(({ id }) => !allowed.has(id))) {
        const patches = (yield* liveOwners(input)).map(({ name }) => name);
        const confirmation = yield* Replacement.seal(keys, current, {
          key: replacement,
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
    }
    const encrypted =
      replacement === undefined
        ? undefined
        : yield* keys.encrypt(
            current,
            NotionSource.credentials({ key: token, workspaceId: snapshot.workspace.id })
          );
    return yield* notionSave(
      input,
      current,
      { snapshot, keyHint: NotionSource.keyHint(key), encrypted },
      true,
      confirmed
    );
  });

  /**
   * Replace token or Change access, as their dialogs submit them. Access is Patchy's own
   * setting, so changing it asks Notion nothing; the kept schema takes a new revision either
   * way, so generation follows the access.
   */
  const notionChange = Effect.fn("ConnectionStore.notionChange")(function* (
    input: CredentialsInput,
    current: StoredNotion
  ) {
    const change = yield* NotionSource.parseChange(input.credentials);
    if ("key" in change) return yield* notionDiscover(input, current, change.key);
    if (change.access === current.display.access) return yield* get(input.companyId, input.id);
    const kept = yield* snapshot(input.companyId, input.id, current.metadataRevision);
    if (kept.integration !== "notion")
      return yield* new ConnectionNotFound({
        companyId: input.companyId,
        lookup: { id: input.id }
      });
    return yield* notionSave(
      input,
      current,
      { snapshot: { ...kept.snapshot, access: change.access }, keyHint: current.display.keyHint },
      false
    );
  });

  /** Test and Reconnect: the stored token's check, recorded in recent calls as the admin's. */
  const notionCheck = Effect.fn("ConnectionStore.notionCheck")(function* (
    input: Identity,
    current: StoredNotion
  ) {
    const { key, workspaceId } = yield* notionSecret(current);
    yield* audited(
      { ...input, integration: "notion" },
      "notion.check",
      notion.check(Redacted.make(key), workspaceId)
    );
  });

  return {
    connect: notionConnect,
    rotate: (input, current) =>
      Lifecycle.forConnection("notion", current, (c) => notionChange(input, c)),
    test: (input, current) =>
      Lifecycle.forConnection("notion", current, (c) => notionCheck(input, c)),
    discover: (input, current, credentials) =>
      Lifecycle.forConnection("notion", current, (c) =>
        credentials === undefined
          ? notionDiscover(input, c)
          : Effect.fail(new ConnectionRetargetUnavailable({}))
      ),
    reconnect: (input, current) =>
      Lifecycle.forConnection("notion", current, (c) => notionCheck(input, c)),
    confirmed: (input, current, confirmed) =>
      Lifecycle.forConnection("notion", current, (c) =>
        notionDiscover(input, c, confirmed.key, confirmed)
      )
  };
});

export type Facet = Facets.Satisfies<Facets.Lifecycle, typeof import("./Lifecycle.js")>;
