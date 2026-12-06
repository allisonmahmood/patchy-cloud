import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { inject } from "vitest";
import { layerFromUrl } from "@patchy/sql";
import * as Testing from "@patchy/sql/testing";
import { registry } from "@patchy/limits/registry";
import * as CompanyDatabases from "./CompanyDatabases.js";
import * as Inventory from "./Inventory.js";
import * as PgCompanyDatabases from "./PgCompanyDatabases.js";
import * as ResourceChanges from "./ResourceChanges.js";
import { NodeCryptography } from "@patchy/core";

/** Tests which do not observe delivery still install the port explicitly. */
export const resourceChangesLayer = Layer.succeed(
  ResourceChanges.ResourceChanges,
  ResourceChanges.ResourceChanges.of({ publish: () => Effect.void })
);

/**
 * Companies remain lazy; every test block owns its platform claims and their random database names.
 * Company databases are made and used by the provisioning and data logins `self-hosted/roles.sql`
 * makes, so every case runs on the privileges docs/OPERATIONS.md lists for them and no more.
 */
export const layer = (options?: {
  readonly maxBackends?: number;
  readonly capacity?: number;
  readonly adminLayer?: typeof PgCompanyDatabases.adminLayer;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const platform = yield* SqlClient.SqlClient;
      const { adminUrl, logins } = inject("postgres");
      const url = Redacted.make(adminUrl);
      // Registered before child layers: company pools drain before their databases are dropped.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const placements = yield* platform<{
            database_name: string;
          }>`SELECT database_name FROM company_databases`;
          yield* Effect.gen(function* () {
            const admin = yield* SqlClient.SqlClient;
            for (const placement of placements) {
              yield* admin.unsafe(
                `DROP DATABASE IF EXISTS "${placement.database_name.replaceAll('"', '""')}" WITH (FORCE)`
              );
            }
          }).pipe(Effect.provide(layerFromUrl(url), { local: true }));
        }).pipe(Effect.orDie)
      );
      const settings = Layer.succeed(PgCompanyDatabases.CompanyDatabaseConfig, {
        adminUrl: Redacted.make(logins.provisioningUrl),
        dataUrl: Redacted.make(logins.dataUrl),
        maxBackends: options?.maxBackends ?? registry["company.connections.hostBackends"].default,
        capacity: options?.capacity ?? 100
      });
      return Layer.mergeAll(
        Layer.effect(CompanyDatabases.CompanyDatabases, PgCompanyDatabases.make).pipe(
          Layer.provide(PgCompanyDatabases.placementLayer),
          Layer.provide(options?.adminLayer ?? PgCompanyDatabases.adminLayer),
          Layer.provide(Reactivity.layer),
          Layer.provide(settings)
        ),
        Inventory.layer
      );
    })
  ).pipe(
    Layer.provideMerge(Testing.layer()),
    // The host's cryptography, Effect's and Patchy's, for everything a test builds on this layer.
    Layer.provideMerge(NodeCryptography.layer)
  );
