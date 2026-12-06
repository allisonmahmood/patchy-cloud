import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Manifest } from "@patchy/api";
import { CompanyDatabases } from "@patchy/company-database";
import * as CompanyTesting from "@patchy/company-database/testing";
import { Cryptography } from "@patchy/core";
import { Tables } from "@patchy/primitives";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Context from "effect/Context";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlTesting from "../../sql/src/testing.js";
import { inject } from "vitest";
import { executeConfig } from "./executeConfig.js";
import * as Recovery from "../../../scripts/brain-recovery/Recovery.js";
import { personalBrainFiles } from "./personalBrainTemplate.js";

const decodeManifest = Schema.decodeUnknownSync(Manifest);
const memoryLayer = Tables.layer.pipe(
  Layer.provideMerge(CompanyTesting.layer()),
  Layer.provideMerge(CompanyTesting.resourceChangesLayer),
  Layer.provideMerge(NodeServices.layer)
);

it.layer(memoryLayer)("Personal Brain stopped recovery", (it) => {
  it.effect(
    "preserves latest corrections and forgetting after an older memory snapshot is restored",
    () =>
      Effect.gen(function* () {
        const companyId = "brainrecovery";
        const patchId = "recoverybrain";
        const platform = yield* SqlClient.SqlClient;
        yield* platform`INSERT INTO companies (id, handle, name) VALUES (${companyId}, ${companyId}, 'Recovery')`;
        const databases = yield* CompanyDatabases.CompanyDatabases;
        const tables = yield* Tables.Tables;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-brain-recovery-" });
        const files = personalBrainFiles(
          "http://instance.test",
          { userId: "owner", companyId },
          "brain"
        );
        yield* fs.writeFileString(`${root}/patchy.config.ts`, files["patchy.config.ts"]);
        yield* fs.makeDirectory(`${root}/node_modules`, { recursive: true });
        yield* fs.symlink(new URL("..", import.meta.url).pathname, `${root}/node_modules/patchy`);
        const manifest = decodeManifest(
          yield* Effect.promise(() => executeConfig(`${root}/patchy.config.ts`, { resolve: false }))
        );
        yield* databases.claim(companyId);
        yield* databases.ensureReady(companyId);
        yield* databases.withCompany(companyId)(
          CompanyDatabases.withPatchLock(patchId)(tables.provision(patchId, manifest))
        );
        yield* databases.withCompany(companyId)(
          Effect.gen(function* () {
            const sql = yield* CompanyDatabases.CompanyConnection;
            const crypto = yield* Cryptography.Cryptography;
            const hashes = yield* Effect.forEach(["manual:one", "manual:two"], (eventKey) =>
              crypto.sha256(Recovery.eventIdentity(eventKey))
            );
            for (const n of [1, 2]) {
              yield* sql.unsafe(
                `INSERT INTO p_recoverybrain.lessons (id, "patchId", guidance, "appliesWhen", basis, revision, "recordedBy", "recordedVia") VALUES ($1, 'workingpatch', $2, 'Triage screens', 'inferred', 1, 'owner', NULL)`,
                [`lesson${n}`, `Invented old guidance ${n}`]
              );
              yield* sql.unsafe(
                `INSERT INTO p_recoverybrain.observations (id, "lessonId", "eventKey", correction, context, "sourceReference", "recordedBy", "recordedVia") VALUES ($1, $2, $3, 'Invented original correction', 'Invented context', 'manual:source', 'owner', NULL)`,
                [`observation${n}`, `lesson${n}`, n === 1 ? "manual:one" : "manual:two"]
              );
              yield* sql.unsafe(
                `INSERT INTO p_recoverybrain.events (id, "keyHash", state, "captureHash", "lessonId", "observationId") VALUES ($1, $2, 'active', $3, $4, $5)`,
                [`event${n}`, hashes[n - 1]!, "a".repeat(64), `lesson${n}`, `observation${n}`]
              );
            }
            for (const n of [1, 2]) {
              const aliasHash = yield* crypto.sha256(Recovery.eventIdentity(`codex:alias${n}`));
              yield* sql.unsafe(
                `INSERT INTO p_recoverybrain.events (id, "keyHash", state, "captureHash", "lessonId", "observationId") VALUES ($1, $2, 'active', $3, $4, $5)`,
                [`event${n}-alias`, aliasHash, "a".repeat(64), `lesson${n}`, `observation${n}`]
              );
            }
            yield* sql.unsafe(
              `INSERT INTO p_recoverybrain.controls (id, name, "writeFence") VALUES ('control', 'memory', 'before')`
            );
            const older = yield* Recovery.readSnapshot(patchId).pipe(
              Effect.provideService(SqlClient.SqlClient, sql)
            );
            yield* sql.unsafe(
              `UPDATE p_recoverybrain.lessons SET guidance = 'Invented latest corrected guidance', revision = 2 WHERE id = 'lesson2'`
            );
            yield* sql.unsafe(
              `UPDATE p_recoverybrain.events SET state = 'manual_forgotten', "captureHash" = NULL, "lessonId" = NULL, "observationId" = NULL WHERE "lessonId" = 'lesson1'`
            );
            yield* sql.unsafe(`DELETE FROM p_recoverybrain.observations WHERE id = 'observation1'`);
            yield* sql.unsafe(`DELETE FROM p_recoverybrain.lessons WHERE id = 'lesson1'`);
            yield* sql.unsafe(`UPDATE p_recoverybrain.controls SET "writeFence" = 'after'`);
            const latest = yield* Recovery.readSnapshot(patchId).pipe(
              Effect.provideService(SqlClient.SqlClient, sql)
            );
            yield* Recovery.restoreSnapshot(older).pipe(
              Effect.provideService(SqlClient.SqlClient, sql)
            );
            const restoredOlder = yield* Recovery.readSnapshot(patchId).pipe(
              Effect.provideService(SqlClient.SqlClient, sql)
            );
            assert.strictEqual(restoredOlder.lessons.length, 2);
            assert.strictEqual(restoredOlder.lessons[1]!.guidance, "Invented old guidance 2");
            yield* sql.unsafe(
              `ALTER TABLE p_recoverybrain.lessons ADD CONSTRAINT interrupted_recovery CHECK (guidance <> 'Invented latest corrected guidance') NOT VALID`
            );
            const interrupted = yield* Recovery.restoreSnapshot(latest).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.exit
            );
            assert.isTrue(Exit.isFailure(interrupted));
            const unchanged = yield* Recovery.readSnapshot(patchId).pipe(
              Effect.provideService(SqlClient.SqlClient, sql)
            );
            assert.strictEqual(unchanged.lessons.length, 2);
            assert.strictEqual(unchanged.lessons[1]!.guidance, "Invented old guidance 2");
            yield* sql.unsafe(
              `ALTER TABLE p_recoverybrain.lessons DROP CONSTRAINT interrupted_recovery`
            );
            for (let attempt = 0; attempt < 2; attempt++) {
              yield* Recovery.restoreSnapshot(latest).pipe(
                Effect.provideService(SqlClient.SqlClient, sql)
              );
              const recovered = yield* Recovery.readSnapshot(patchId).pipe(
                Effect.provideService(SqlClient.SqlClient, sql)
              );
              assert.strictEqual(recovered.lessons.length, 1);
              assert.strictEqual(
                recovered.lessons[0]!.guidance,
                "Invented latest corrected guidance"
              );
              assert.strictEqual(recovered.lessons[0]!.revision, 2);
              assert.strictEqual(recovered.observations.length, 1);
              assert.strictEqual(recovered.events[0]!.state, "manual_forgotten");
              assert.strictEqual(recovered.events[0]!.captureHash, null);
              assert.strictEqual(
                recovered.events.filter((event) => event.state === "manual_forgotten").length,
                2
              );
              assert.strictEqual(
                recovered.events.filter((event) => event.state === "active").length,
                2
              );
              assert.notStrictEqual(recovered.controls[0]!.writeFence, "before");
              assert.notStrictEqual(recovered.controls[0]!.writeFence, "after");
            }
            // Two platform copies point to separate company databases, as stopped branches do.
            const targetCompanyId = "brainrecoverytarget";
            yield* platform`INSERT INTO companies (id, handle, name) VALUES (${targetCompanyId}, ${targetCompanyId}, 'Restored fixture')`;
            yield* databases.claim(targetCompanyId);
            const targetPlacement = yield* databases.ensureReady(targetCompanyId);
            yield* databases.withCompany(targetCompanyId)(
              CompanyDatabases.withPatchLock(patchId)(tables.provision(patchId, manifest))
            );
            yield* databases.withCompany(targetCompanyId)(
              Effect.gen(function* () {
                const targetSql = yield* CompanyDatabases.CompanyConnection;
                yield* Recovery.restoreSnapshot(older).pipe(
                  Effect.provideService(SqlClient.SqlClient, targetSql)
                );
              })
            );
            const sourcePlacement = yield* databases.ensureReady(companyId);
            const targetContext = yield* Layer.build(SqlTesting.layer());
            const targetPlatform = Context.get(targetContext, SqlClient.SqlClient);
            const metadata = (client: SqlClient.SqlClient, databaseName: string) =>
              Effect.gen(function* () {
                yield* client`INSERT INTO companies (id, handle, name) VALUES (${companyId}, ${companyId}, 'Recovery') ON CONFLICT (id) DO NOTHING`;
                yield* client`INSERT INTO users (id, clerk_user_id, company_id, email, name, role) VALUES ('usr_recovery_owner', 'clerk_recovery', ${companyId}, 'recovery@example.test', 'Recovery Owner', 'admin')`;
                yield* client`INSERT INTO patches (id, company_id, owner_user_id, scope, title, name, personal_brain_template_version) VALUES (${patchId}, ${companyId}, 'usr_recovery_owner', 'personal', 'Recovery Brain', 'recovery-brain', 3)`;
                yield* client`INSERT INTO company_databases (company_id, database_name, status, ready_at) VALUES (${companyId}, ${databaseName}, 'ready', now()) ON CONFLICT (company_id) DO UPDATE SET database_name = EXCLUDED.database_name`;
              });
            yield* metadata(platform, sourcePlacement.databaseName);
            yield* metadata(targetPlatform, targetPlacement.databaseName);
            const sourceDatabase = (yield* platform<{
              name: string;
            }>`SELECT current_database() AS name`)[0]!.name;
            const targetDatabase = (yield* targetPlatform<{
              name: string;
            }>`SELECT current_database() AS name`)[0]!.name;
            const url = (name: string) => {
              const value = new URL(inject("postgres").adminUrl);
              value.pathname = `/${name}`;
              return Redacted.make(value.toString());
            };
            const report = yield* Recovery.recover({
              sourceUrl: url(sourceDatabase),
              targetUrl: url(targetDatabase)
            });
            assert.deepEqual(report, {
              brains: 1,
              lessons: 1,
              observations: 1,
              suppressedEvents: 2
            });
            yield* databases.withCompany(targetCompanyId)(
              Effect.gen(function* () {
                const targetSql = yield* CompanyDatabases.CompanyConnection;
                const recovered = yield* Recovery.readSnapshot(patchId).pipe(
                  Effect.provideService(SqlClient.SqlClient, targetSql)
                );
                assert.strictEqual(
                  recovered.lessons[0]!.guidance,
                  "Invented latest corrected guidance"
                );
                assert.strictEqual(recovered.events[0]!.state, "manual_forgotten");
              })
            );
            yield* targetPlatform`UPDATE patches SET personal_brain_template_version = 4 WHERE id = ${patchId}`;
            const mismatch = yield* Recovery.recover({
              sourceUrl: url(sourceDatabase),
              targetUrl: url(targetDatabase)
            }).pipe(Effect.flip);
            assert.strictEqual(mismatch._tag, "BrainRecoveryRejected");
            yield* targetPlatform`UPDATE patches SET personal_brain_template_version = 3 WHERE id = ${patchId}`;
            // A missing placement must refuse recovery, never disappear from the inventory.
            yield* targetPlatform`DELETE FROM company_databases WHERE company_id = ${companyId}`;
            yield* platform`DELETE FROM company_databases WHERE company_id = ${companyId}`;
            const missingPlacement = yield* Recovery.recover({
              sourceUrl: url(sourceDatabase),
              targetUrl: url(targetDatabase)
            }).pipe(Effect.flip);
            assert.strictEqual(missingPlacement._tag, "BrainRecoveryFailed");
          })
        );
      }).pipe(Effect.scoped),
    30_000
  );
  it.effect("refuses a missing or malformed authoritative source with body-free diagnostics", () =>
    Effect.gen(function* () {
      const result = yield* Recovery.recover({
        sourceUrl: Redacted.make("invented private content is not a database URL"),
        targetUrl: Redacted.make("postgresql://localhost/target")
      }).pipe(Effect.flip);
      assert.strictEqual(result._tag, "BrainRecoveryFailed");
      assert.notInclude(result.message, "invented private content");
      assert.include(result.message, "Keep memory serving stopped");
    })
  );
});
