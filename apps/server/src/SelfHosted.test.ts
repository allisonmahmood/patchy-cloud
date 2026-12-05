import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { NodeCryptography } from "@patchy/core";
import { CredentialKeys } from "@patchy/integrations";
import * as DeploymentConfig from "@patchy/limits/deployment-config";
import { registry } from "@patchy/limits/registry";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { inject } from "vitest";
import * as SelfHosted from "./SelfHosted.js";

const MiB = 1024 ** 2;
const databaseUrl = "postgres://patchy:secret@postgres:5432/patchy";

/** Runs `read` through the self-hosted settings over `environment`, with a scratch data dir. */
const throughSettings = <A, E>(
  environment: Record<string, string>,
  read: Effect.Effect<A, E>,
  memoryMax = "/nonexistent/memory.max"
) =>
  read.pipe(
    Effect.provide(
      SelfHosted.settings(memoryMax).pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment)))
      )
    )
  );

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "patchy-selfhost-" });
});

const kept = Config.all({
  credentialKeys: Config.String("PATCHY_CREDENTIAL_KEYS"),
  sessionSecret: Config.String("PATCHY_SESSION_SECRET"),
  storage: Config.String("PATCHY_STORAGE_DIR"),
  adminUrl: Config.String("PATCHY_COMPANY_DB_ADMIN_URL"),
  dataUrl: Config.String("PATCHY_COMPANY_DB_URL")
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCryptography.layer))(
  "self-hosted settings",
  (it) => {
    it.effect("makes the credential key and session secret once, private, and keeps them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const data = yield* scratch;
        const environment = { PATCHY_DATA_DIR: data, DATABASE_URL: databaseUrl };
        const first = yield* throughSettings(environment, kept);
        // The keyring the server checks at start accepts the key it made.
        const keys = yield* throughSettings(environment, CredentialKeys.config);
        expect(Redacted.value(keys)).toBe(first.credentialKeys);
        expect(first.credentialKeys).toMatch(/^k1:/);
        expect(first).toMatchObject({
          storage: `${data}/patches`,
          adminUrl: databaseUrl,
          dataUrl: databaseUrl
        });
        expect((yield* fs.stat(`${data}/secrets`)).mode & 0o777).toBe(0o700);
        for (const file of ["credential-keys", "session-secret"])
          expect((yield* fs.stat(`${data}/secrets/${file}`)).mode & 0o777).toBe(0o600);
        // A restart reads what the first start made.
        expect(yield* throughSettings(environment, kept)).toEqual(first);
        expect(first.credentialKeys).not.toBe(first.sessionSecret);
      })
    );

    it.effect("takes a setting over a kept secret and makes no file for it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const data = yield* scratch;
        const credentialKeys = `mine:${Buffer.alloc(32, 7).toString("base64")}`;
        const read = yield* throughSettings(
          {
            PATCHY_DATA_DIR: data,
            DATABASE_URL: databaseUrl,
            PATCHY_CREDENTIAL_KEYS: credentialKeys,
            PATCHY_SESSION_SECRET: "set by hand"
          },
          kept
        );
        expect(read).toMatchObject({ credentialKeys, sessionSecret: "set by hand" });
        expect(yield* fs.exists(`${data}/secrets`)).toBe(false);
      })
    );

    it.effect("never overwrites a kept secret", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const data = yield* scratch;
        const before = "b".repeat(43);
        yield* fs.makeDirectory(`${data}/secrets`, { mode: 0o700 });
        yield* fs.writeFileString(`${data}/secrets/session-secret`, `${before}\n`, {
          mode: 0o600
        });
        expect(yield* SelfHosted.keptSecret(data, SelfHosted.keptSecrets.sessionSecret)).toBe(
          before
        );
      })
    );

    it.effect("starts racing to make a secret all read the one complete value", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const data = yield* scratch;
        const values = yield* Effect.all(
          Array.from({ length: 16 }, () =>
            SelfHosted.keptSecret(data, SelfHosted.keptSecrets.sessionSecret)
          ),
          { concurrency: "unbounded" }
        );
        expect(new Set(values).size).toBe(1);
        expect(values[0]).toMatch(SelfHosted.keptSecrets.sessionSecret.shape);
        // No temporary file outlives its start.
        expect(yield* fs.readDirectory(`${data}/secrets`)).toEqual(["session-secret"]);
      })
    );

    it.effect("refuses an empty kept file by name rather than use it as the secret", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const data = yield* scratch;
        yield* fs.makeDirectory(`${data}/secrets`, { mode: 0o700 });
        yield* fs.writeFileString(`${data}/secrets/credential-keys`, "", { mode: 0o600 });
        const refused = yield* throughSettings({ PATCHY_DATA_DIR: data }, kept).pipe(Effect.flip);
        expect(refused).toBeInstanceOf(SelfHosted.KeptSecretMalformed);
        expect(refused.message).toContain(`${data}/secrets/credential-keys`);
      })
    );

    it.effect(
      "sets worker limits from the container's memory limit, under PATCHY_LIMITS_JSON",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const data = yield* scratch;
          const memoryMax = `${data}/memory.max`;
          const limits = Effect.map(DeploymentConfig.load, (loaded) => ({
            processes: loaded.get("execution.residency.processes"),
            bytes: loaded.get("execution.residency.bytes"),
            rss: loaded.get("execution.process.rss")
          }));
          const environment = { PATCHY_DATA_DIR: data };

          yield* fs.writeFileString(memoryMax, `${1024 * MiB}\n`);
          expect(yield* throughSettings(environment, limits, memoryMax)).toEqual({
            processes: 4,
            bytes: 512 * MiB,
            rss: 512 * MiB
          });
          const overridden = yield* throughSettings(
            {
              ...environment,
              PATCHY_LIMITS_JSON: JSON.stringify({ "execution.process.rss": 256 * MiB })
            },
            limits,
            memoryMax
          );
          expect(overridden).toEqual({ processes: 4, bytes: 512 * MiB, rss: 256 * MiB });

          yield* fs.writeFileString(memoryMax, "max\n");
          expect(yield* throughSettings(environment, limits, memoryMax)).toEqual({
            processes: registry["execution.residency.processes"].default,
            bytes: registry["execution.residency.bytes"].default,
            rss: registry["execution.process.rss"].default
          });
        })
    );
  }
);

it("gives a 2 GiB container the registry's defaults and scales others by their memory", () => {
  expect(SelfHosted.workerLimits(2048 * MiB)).toEqual({
    "execution.residency.processes": registry["execution.residency.processes"].default,
    "execution.residency.bytes": registry["execution.residency.bytes"].default,
    "execution.process.rss": registry["execution.process.rss"].default
  });
  expect(SelfHosted.workerLimits(4096 * MiB)).toEqual({
    "execution.residency.processes": 28,
    "execution.residency.bytes": 3584 * MiB,
    "execution.process.rss": 512 * MiB
  });
  // Below 1 GiB the server keeps half, and a process may use what the workers have.
  expect(SelfHosted.workerLimits(768 * MiB)).toEqual({
    "execution.residency.processes": 3,
    "execution.residency.bytes": 384 * MiB,
    "execution.process.rss": 384 * MiB
  });
});

it.effect("refuses Postgres 16 by naming the minimum, and accepts 17", () =>
  Effect.gen(function* () {
    const refused = yield* SelfHosted.requirePostgres({
      versionNumber: 160004,
      version: "16.4 (Debian 16.4-1.pgdg120+2)"
    }).pipe(Effect.flip);
    expect(refused.message).toBe(
      "Patchy needs Postgres 17 or newer; the server at DATABASE_URL runs 16.4 (Debian 16.4-1.pgdg120+2)."
    );
    yield* SelfHosted.requirePostgres({ versionNumber: 170000, version: "17.0" });
  })
);

it.effect("finds the test database's Postgres new enough", () =>
  SelfHosted.checkDatabase.pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          DATABASE_URL: inject("postgres").adminUrl
        })
      )
    )
  )
);
