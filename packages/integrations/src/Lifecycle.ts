import type { Integration } from "@patchy/api";
import { Cryptography } from "@patchy/core";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as CredentialKeys from "./CredentialKeys.js";
import * as Store from "./ConnectionStore.js";
import type * as Replacement from "./Replacement.js";

export type StoredConnection = Store.Connection & {
  readonly credentials: string;
  readonly keyId: string;
};
export type Failure = Store.ConnectionError | SqlError | Schema.SchemaError;
/** SQL persistence strategies, shared by provider-owned connection lifecycles. */
export class Persistence extends Context.Service<
  Persistence,
  {
    readonly get: (companyId: string, id: string) => Effect.Effect<Store.Connection, Failure>;
    readonly stored: (
      input: Store.Identity,
      locked?: boolean
    ) => Effect.Effect<StoredConnection, Failure>;
    readonly lock: (
      input: Store.Identity,
      expected?: Pick<StoredConnection, "credentialRevision" | "metadataRevision">
    ) => Effect.Effect<Store.Connection, Failure>;
    readonly snapshot: (
      companyId: string,
      id: string,
      revision: number
    ) => Effect.Effect<Store.Metadata, Failure>;
    readonly writeSnapshot: (
      input: Store.Identity,
      revision: number,
      metadata: Store.Metadata,
      now: number
    ) => Effect.Effect<void, SqlError>;
    readonly insert: (
      identity: Store.Identity & { readonly integration: Integration },
      input: Store.ConnectInput,
      target: Store.Target,
      encrypted: CredentialKeys.EncryptedCredentials,
      metadata: Store.Metadata,
      now: number
    ) => Effect.Effect<Store.Connection, Failure>;
    readonly claimed: <A, E, R>(
      input: Store.ConnectInput,
      effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | Store.ConnectInProgress, R>;
    readonly reportedTransaction: <A, E>(
      change: Effect.Effect<A, E>,
      report?: (value: A) => Effect.Effect<void>
    ) => Effect.Effect<A, E | SqlError>;
    readonly audited: <A, E, R>(
      input: Store.Identity & { readonly integration: Integration },
      op: string,
      effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | SqlError, R>;
    readonly liveOwners: (input: {
      readonly companyId: string;
      readonly id: string;
    }) => Effect.Effect<
      ReadonlyArray<{ readonly name: string; readonly ownerId: string }>,
      SqlError | Schema.SchemaError
    >;
    readonly connectionRow: (input: {
      readonly companyId: string;
      readonly id: string;
      readonly locked: boolean;
    }) => Effect.Effect<Option.Option<Store.Connection>, SqlError | Schema.SchemaError>;
  }
>()("@patchy/integrations/Lifecycle/Persistence") {}

export interface Lifecycle {
  readonly connect: (
    input: Store.ConnectInput,
    report?: (connection: Store.Connection) => Effect.Effect<void>
  ) => Effect.Effect<Store.Connection, Failure>;
  readonly rotate: (
    input: Store.CredentialsInput,
    current: StoredConnection
  ) => Effect.Effect<Store.Connection, Failure>;
  readonly test: (
    input: Store.Identity,
    current: StoredConnection
  ) => Effect.Effect<Store.Connection | void, Failure>;
  readonly discover: (
    input: Store.Identity,
    current: StoredConnection,
    credentials?: Redacted.Redacted<string>
  ) => Effect.Effect<Store.Connection, Failure>;
  readonly reconnect: (
    input: Store.Identity,
    current: StoredConnection
  ) => Effect.Effect<Store.Connection | void, Failure>;
  readonly confirmed?: (
    input: Store.Identity,
    current: StoredConnection,
    confirmation: Replacement.Confirmation
  ) => Effect.Effect<Store.Connection, Failure>;
  readonly deleting?: (input: Store.Identity) => Effect.Effect<
    {
      readonly check: (connection: Store.Connection) => Effect.Effect<void, Failure>;
      readonly deleted: (connection: Store.Connection) => Effect.Effect<void, Failure>;
    },
    Failure
  >;
  readonly deleted?: (input: Store.Identity) => Effect.Effect<void, Failure>;
  readonly pauseLogin?: Store.ConnectionStore["Service"]["pauseLogin"];
}
/** What every lifecycle reads from its environment: persistence, SQL, keys and cryptography. */
export const services = Effect.gen(function* () {
  return {
    ...(yield* Persistence),
    sql: yield* SqlClient.SqlClient,
    keys: yield* CredentialKeys.CredentialKeys,
    cryptography: yield* Cryptography.Cryptography
  };
});

type Of<K extends Integration> = Extract<StoredConnection, { readonly integration: K }>;
/** A lifecycle written for one integration's stored connections, as `narrowed` takes it. */
export interface Narrowed<K extends Integration> extends Pick<
  Lifecycle,
  "connect" | "deleting" | "deleted" | "pauseLogin"
> {
  readonly rotate: (
    input: Store.CredentialsInput,
    current: Of<K>
  ) => Effect.Effect<Store.Connection, Failure>;
  readonly test: (
    input: Store.Identity,
    current: Of<K>
  ) => Effect.Effect<Store.Connection | void, Failure>;
  readonly discover: (
    input: Store.Identity,
    current: Of<K>,
    credentials?: Redacted.Redacted<string>
  ) => Effect.Effect<Store.Connection, Failure>;
  readonly reconnect: (
    input: Store.Identity,
    current: Of<K>
  ) => Effect.Effect<Store.Connection | void, Failure>;
  readonly confirmed?: (
    input: Store.Identity,
    current: Of<K>,
    confirmation: Replacement.Confirmation
  ) => Effect.Effect<Store.Connection, Failure>;
}
/** A catalog dispatches only to its matching connection; keep that assertion at the adapter. */
const forConnection = <const K extends Integration, A, E, R>(
  kind: K,
  current: StoredConnection,
  run: (current: Of<K>) => Effect.Effect<A, E, R>
) =>
  current.integration === kind
    ? run(current as Of<K>)
    : Effect.fail(new Store.ConnectionChanged({}));
/** `kind`'s lifecycle as the catalog calls it: another integration's connection is a changed one. */
export const narrowed = <const K extends Integration>(
  kind: K,
  { rotate, test, discover, reconnect, confirmed, ...rest }: Narrowed<K>
): Lifecycle => ({
  ...rest,
  rotate: (input, current) => forConnection(kind, current, (c) => rotate(input, c)),
  test: (input, current) => forConnection(kind, current, (c) => test(input, c)),
  discover: (input, current, credentials) =>
    forConnection(kind, current, (c) => discover(input, c, credentials)),
  reconnect: (input, current) => forConnection(kind, current, (c) => reconnect(input, c)),
  ...(confirmed === undefined
    ? {}
    : {
        confirmed: (input, current, confirmation) =>
          forConnection(kind, current, (c) => confirmed(input, c, confirmation))
      })
});
