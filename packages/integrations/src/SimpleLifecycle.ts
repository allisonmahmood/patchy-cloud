import type { Integration } from "@patchy/api";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Redacted from "effect/Redacted";
import * as Store from "./ConnectionStore.js";
import * as Catalog from "./StoreCatalog.js";
import * as Lifecycle from "./Lifecycle.js";

const decodeMetadata = Schema.decodeUnknownEffect(Store.Metadata);
const decodeTarget = Schema.decodeUnknownEffect(Catalog.targets);

type Display<K> = Extract<typeof Catalog.targets.Type, { readonly integration: K }>["display"];
type Snapshot<K> = Extract<Store.Metadata, { readonly integration: K }>["snapshot"];

/**
 * The lifecycle of an integration whose Source tests a credential for its display and inspects it
 * for a snapshot, and whose credentials can be replaced while they point at the same target. The
 * Source must report `integration`'s own display and snapshot.
 */
export const make = <const K extends Exclude<Integration, "models">, Identifier>(
  integration: K,
  Source: Context.Key<
    Identifier,
    {
      readonly test: (
        credentials: Redacted.Redacted<string>
      ) => Effect.Effect<Display<K>, Lifecycle.Failure>;
      readonly inspect: (
        credentials: Redacted.Redacted<string>
      ) => Effect.Effect<
        { readonly display: Display<K>; readonly snapshot: Snapshot<K> },
        Lifecycle.Failure
      >;
    }
  >
) =>
  Effect.gen(function* () {
    const {
      get,
      lock,
      insert,
      reportedTransaction,
      audited,
      writeSnapshot,
      sql,
      keys,
      cryptography
    } = yield* Lifecycle.services;
    const source = yield* Source;
    const test = (credentials: Redacted.Redacted<string>) =>
      source
        .test(credentials)
        .pipe(Effect.flatMap((display) => decodeTarget({ integration, display })));
    const inspect = (input: Store.Identity, credentials: Redacted.Redacted<string>) =>
      audited(
        { ...input, integration },
        `${integration}.discover`,
        source.inspect(credentials).pipe(
          Effect.flatMap(({ display, snapshot }) =>
            Effect.all({
              target: decodeTarget({ integration, display }),
              metadata: decodeMetadata({ integration, snapshot })
            })
          )
        )
      );
    return Lifecycle.narrowed<Exclude<Integration, "models">>(integration, {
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
        const target = yield* test(input.credentials);
        if (Catalog.target(current) !== Catalog.target(target))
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
        yield* test(yield* keys.decrypt(current, current));
      }),
      reconnect: Effect.fnUntraced(function* (_input, current) {
        yield* test(yield* keys.decrypt(current, current));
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
          display = ${Catalog.encodeDisplay(inspected.target)}, last_tested_at = to_timestamp(${now / 1_000}),
          last_discovered_at = to_timestamp(${now / 1_000})
          ${encrypted === undefined ? sql`` : sql`, credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId}, credential_revision = credential_revision + 1`}
          WHERE id = ${input.id} AND company_id = ${input.companyId}`;
            return yield* get(input.companyId, input.id);
          })
        );
      })
    });
  });
