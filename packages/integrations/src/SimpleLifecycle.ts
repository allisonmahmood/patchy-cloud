import type { Integration } from "@patchy/api";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { Cryptography } from "@patchy/core";
import * as CredentialKeys from "./CredentialKeys.js";
import * as Store from "./ConnectionStore.js";
import * as Catalog from "./StoreCatalog.js";
import * as Lifecycle from "./Lifecycle.js";

const decodeMetadata = Schema.decodeUnknownEffect(Store.Metadata);

/** The unchanged lifecycle for providers whose credentials can be retargeted separately. */
export const make = (
  integration: Exclude<Integration, "models">,
  source: {
    readonly test: (
      credentials: Redacted.Redacted<string>
    ) => Effect.Effect<Store.Target, Lifecycle.Failure>;
    readonly inspect: (credentials: Redacted.Redacted<string>) => Effect.Effect<
      {
        readonly target: Store.Target;
        readonly metadata: Store.Metadata;
      },
      Lifecycle.Failure
    >;
  }
): Effect.Effect<
  Lifecycle.Lifecycle,
  never,
  | Lifecycle.Persistence
  | SqlClient.SqlClient
  | CredentialKeys.CredentialKeys
  | Cryptography.Cryptography
> =>
  Effect.gen(function* () {
    const storage = yield* Lifecycle.Persistence;
    const sql = yield* SqlClient.SqlClient;
    const keys = yield* CredentialKeys.CredentialKeys;
    const cryptography = yield* Cryptography.Cryptography;
    const { get, lock, insert, reportedTransaction, audited, writeSnapshot } = storage;
    const inspect = (input: Store.Identity, credentials: Redacted.Redacted<string>) =>
      audited(
        { ...input, integration },
        `${integration}.discover`,
        source
          .inspect(credentials)
          .pipe(
            Effect.flatMap((result) =>
              decodeMetadata(result.metadata).pipe(
                Effect.map((metadata) => ({ target: result.target, metadata }))
              )
            )
          )
      );
    return {
      connect: Effect.fnUntraced(function* (input, report) {
        const identity = { ...input, integration, id: yield* cryptography.internalId("conn") };
        const inspected = yield* inspect(identity, input.credentials);
        const encrypted = yield* keys.encrypt(identity, input.credentials);
        const now = yield* Clock.currentTimeMillis;
        return yield* reportedTransaction(
          insert(identity, input, inspected.target, encrypted, inspected.metadata, now),
          report
        );
      }),
      rotate: Effect.fnUntraced(function* (input, current) {
        const target = yield* source.test(input.credentials);
        if (
          current.integration === "models" ||
          target.integration === "models" ||
          current.integration !== target.integration ||
          Catalog.target(current) !== Catalog.target(target)
        )
          return yield* new Store.ConnectionRetargetRequired({});
        const encrypted = yield* keys.encrypt(current, input.credentials);
        const now = yield* Clock.currentTimeMillis;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* lock(input, current);
            yield* sql`UPDATE connections SET display = ${Catalog.encodeDisplay(target)}, credentials = ${encrypted.credentials},
          key_id = ${encrypted.keyId}, credential_revision = credential_revision + 1,
          last_tested_at = to_timestamp(${now / 1_000}) WHERE id = ${input.id} AND company_id = ${input.companyId}`;
            return yield* get(input.companyId, input.id);
          })
        );
      }),
      test: Effect.fnUntraced(function* (_input, current) {
        yield* source.test(yield* keys.decrypt(current, current));
      }),
      reconnect: Effect.fnUntraced(function* (_input, current) {
        yield* source.test(yield* keys.decrypt(current, current));
      }),
      discover: Effect.fnUntraced(function* (input, current, credentials) {
        if (credentials === undefined && current.status !== "connected")
          return yield* new Store.ConnectionNotConnected({});
        const secret = credentials ?? (yield* keys.decrypt(current, current));
        const inspected = yield* inspect(input, secret);
        const encrypted =
          credentials === undefined ? undefined : yield* keys.encrypt(current, secret);
        const now = yield* Clock.currentTimeMillis;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* lock(input, current);
            const revision = current.metadataRevision + 1;
            yield* writeSnapshot(input, revision, inspected.metadata, now);
            yield* sql`UPDATE connections SET metadata_revision = ${revision},
          display = ${inspected.target.integration === "models" ? "{}" : Catalog.encodeDisplay(inspected.target)}, last_tested_at = to_timestamp(${now / 1_000}),
          last_discovered_at = to_timestamp(${now / 1_000})
          ${encrypted === undefined ? sql`` : sql`, credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId}, credential_revision = credential_revision + 1`}
          WHERE id = ${input.id} AND company_id = ${input.companyId}`;
            return yield* get(input.companyId, input.id);
          })
        );
      })
    };
  });
