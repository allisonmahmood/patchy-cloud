import { integrations } from "@patchy/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ConnectionStore from "./ConnectionStore.js";

export interface DevConnection {
  readonly connection: ConnectionStore.Connection;
  readonly snapshots: ReadonlyArray<{
    readonly revision: number;
    readonly metadata: ConnectionStore.Metadata;
    /** Absent when local generated metadata does not carry the immutable row's timestamp. */
    readonly takenAt?: string;
  }>;
}

/** Metadata only: no platform SQL, credential keyring, credentials or network source. */
export const layer = (metadata: ReadonlyArray<DevConnection> = []) => {
  const unavailable = () => Effect.fail(new ConnectionStore.ConnectionMutationUnavailable({}));
  // The developer owns the local patch, and generation handed them only the connections they
  // may build with, so those are the ones its calls reach.
  const builds = (companyId: string, id: string) =>
    Effect.succeed(
      metadata.some((item) => item.connection.id === id && item.connection.companyId === companyId)
    );
  const list = (companyId: string) =>
    Effect.succeed(
      metadata
        .filter((item) => item.connection.companyId === companyId)
        .map((item) => item.connection)
    );
  const detail: ConnectionStore.ConnectionStore["Service"]["detail"] = (
    companyId,
    integration,
    handle
  ) => {
    const item = metadata.find(
      (item) =>
        item.connection.companyId === companyId &&
        item.connection.integration === integration &&
        item.connection.handle === handle
    );
    if (item === undefined)
      return Effect.fail(
        new ConnectionStore.ConnectionNotFound({ companyId, lookup: { integration, handle } })
      );
    const { description, status, metadataRevision: revision } = item.connection;
    const found = item.snapshots.find((snapshot) => snapshot.revision === revision);
    const base = { handle, description, status };
    if (found?.takenAt === undefined)
      return Effect.succeed({ ...base, integration, snapshot: null });
    const stamp = { revision, takenAt: found.takenAt };
    const kept = found.metadata;
    switch (kept.integration) {
      case "postgres":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
      case "posthog":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
      case "pidgeon":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
      case "attio":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
      case "imap":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
      case "notion":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
      case "github":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
      case "models":
        return Effect.succeed({
          ...base,
          integration: kept.integration,
          snapshot: { ...kept.snapshot, ...stamp }
        });
    }
  };
  return Layer.succeed(
    ConnectionStore.ConnectionStore,
    ConnectionStore.ConnectionStore.of({
      integrations,
      list,
      get: (companyId, id) => {
        const item = metadata.find(
          (item) => item.connection.companyId === companyId && item.connection.id === id
        );
        return item === undefined
          ? Effect.fail(new ConnectionStore.ConnectionNotFound({ companyId, lookup: { id } }))
          : Effect.succeed(item.connection);
      },
      // Dev holds no stored patch versions, so it cannot say who declares a connection.
      usage: unavailable,
      versions: unavailable,
      detail,
      snapshot: (companyId, id, revision) => {
        const item = metadata.find(
          (item) => item.connection.companyId === companyId && item.connection.id === id
        );
        const snapshot = item?.snapshots.find((snapshot) => snapshot.revision === revision);
        return snapshot === undefined
          ? Effect.fail(
              new ConnectionStore.ConnectionNotFound({ companyId, lookup: { id, revision } })
            )
          : Effect.succeed(snapshot.metadata);
      },
      resolve: (companyId, declaration) => {
        const item = metadata.find(
          (item) =>
            item.connection.companyId === companyId &&
            item.connection.id === declaration.id &&
            item.connection.integration === declaration.kind &&
            item.connection.handle === declaration.handle
        );
        if (item === undefined || item.connection.status !== "connected")
          return Effect.fail(new ConnectionStore.ConnectionNotConnected({}));
        if (item.connection.metadataRevision !== declaration.revision)
          return Effect.fail(new ConnectionStore.StaleGenerated({}));
        return Effect.succeed({
          ...declaration,
          id: item.connection.id,
          revision: item.connection.metadataRevision
        });
      },
      // Dev declares no model role: Models are an admin's, on the instance.
      resolveProviders: (_companyId, roleIds) =>
        roleIds.length === 0
          ? Effect.void
          : Effect.fail(new ConnectionStore.ConnectionNotConnected({})),
      poolCredentials: unavailable,
      connect: unavailable,
      test: unavailable,
      rotate: unavailable,
      retarget: unavailable,
      refresh: unavailable,
      disconnect: unavailable,
      reconnect: unavailable,
      describe: unavailable,
      audience: () => Effect.succeed({ kind: "company" as const }),
      setAudience: unavailable,
      canUse: (companyId, id) => builds(companyId, id),
      ownerCanUse: (companyId, _patchId, id) => builds(companyId, id),
      blockGuests: unavailable,
      blockingGuests: (ids) =>
        Effect.succeed(
          new Set(
            metadata
              .filter((item) => item.connection.blockGuests && ids.includes(item.connection.id))
              .map((item) => item.connection.id)
          )
        ),
      delete: unavailable,
      // Dev simulates every Pidgeon send, so none reaches the ledger.
      claimDraft: unavailable,
      recordDraft: unavailable,
      releaseDraft: unavailable,
      readDraft: unavailable,
      unsettledSends: () => Effect.succeed(0),
      sends: () => Effect.succeed(0),
      // Dev reads a real mailbox through the instance's dev door, whose own store pauses it.
      pauseLogin: () => Effect.void,
      // Models are an admin's, on the instance.
      providers: unavailable,
      modelCall: unavailable,
      connectProvider: unavailable,
      createRole: unavailable,
      changeModels: unavailable,
      pauseReaches: unavailable,
      providerDestination: unavailable,
      countModelCall: unavailable,
      modelRoleWeek: unavailable,
      keyChecks: unavailable,
      providerKey: unavailable,
      recordKeyCheck: unavailable,
      stillAdmin: unavailable,
      roleForEdit: unavailable,
      editRole: unavailable
    })
  );
};
