import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { NodeCryptography } from "@patchy/core";
import { CredentialKeys } from "@patchy/integrations";
import * as DeploymentConfig from "@patchy/limits/deployment-config";
import { registry } from "@patchy/limits/registry";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { inject } from "vitest";
import * as SelfHosted from "./SelfHosted.js";

const MiB = 1024 ** 2;
const isLimitSetting = Schema.is(DeploymentConfig.LimitSetting);
const databaseUrl = "postgres://patchy:secret@postgres:5432/patchy";

/** Runs `read` through the self-hosted settings over `environment`, with a scratch data dir. */
const throughSettings = <A, E>(
  environment: Record<string, string>,
  read: Effect.Effect<A, E>,
  cgroups: SelfHosted.Cgroups = { root: "/nonexistent", self: "/nonexistent" }
) =>
  read.pipe(
    Effect.provide(
      SelfHosted.settings(cgroups).pipe(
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
          const cgroups = { root: data, self: `${data}/no-cgroup` };
          const limits = Effect.map(DeploymentConfig.load, (loaded) => ({
            processes: loaded.get("execution.residency.processes"),
            bytes: loaded.get("execution.residency.bytes"),
            rss: loaded.get("execution.process.rss")
          }));
          const environment = { PATCHY_DATA_DIR: data };

          yield* fs.writeFileString(memoryMax, `${1024 * MiB}\n`);
          expect(yield* throughSettings(environment, limits, cgroups)).toEqual({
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
            cgroups
          );
          expect(overridden).toEqual({ processes: 4, bytes: 512 * MiB, rss: 256 * MiB });

          yield* fs.writeFileString(memoryMax, "max\n");
          expect(yield* throughSettings(environment, limits, cgroups)).toEqual({
            processes: registry["execution.residency.processes"].default,
            bytes: registry["execution.residency.bytes"].default,
            rss: registry["execution.process.rss"].default
          });
        })
    );

    it.effect("takes the smallest memory limit among the process's cgroup and its ancestors", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* scratch;
        // Nested below a 1 GiB limit, under a 4 GiB one, with none of its own.
        yield* fs.makeDirectory(`${root}/limited/nested`, { recursive: true });
        yield* fs.writeFileString(`${root}/memory.max`, `${4096 * MiB}\n`);
        yield* fs.writeFileString(`${root}/limited/memory.max`, `${1024 * MiB}\n`);
        yield* fs.writeFileString(`${root}/limited/nested/memory.max`, "max\n");
        yield* fs.writeFileString(
          `${root}/self`,
          "1:name=systemd:/elsewhere\n0::/limited/nested\n"
        );
        expect(yield* SelfHosted.memoryLimit({ root, self: `${root}/self` })).toEqual(
          Option.some(1024 * MiB)
        );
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
});

it("keeps the worker limits consistent with each other and the registry at every size", () => {
  const minimum = SelfHosted.workerLimits(SelfHosted.minimumMemoryBytes);
  expect(minimum).toEqual({
    "execution.residency.processes": 2,
    "execution.residency.bytes": 256 * MiB,
    "execution.process.rss": 256 * MiB
  });
  for (let memory = 1; memory <= 8192 * MiB; memory += 7 * MiB + 4321) {
    const limits = SelfHosted.workerLimits(memory);
    // One process at its RSS limit fits in the aggregate, as many typical ones as the count says.
    expect(limits["execution.process.rss"]).toBeLessThanOrEqual(
      limits["execution.residency.bytes"]
    );
    expect(limits["execution.residency.processes"] * 128 * MiB).toBeLessThanOrEqual(
      limits["execution.residency.bytes"]
    );
    for (const [limitId, value] of Object.entries(limits))
      expect(isLimitSetting({ limitId, value })).toBe(true);
    if (memory >= SelfHosted.minimumMemoryBytes)
      // The server keeps its 512 MiB.
      expect(memory - limits["execution.residency.bytes"]).toBeGreaterThanOrEqual(512 * MiB);
    else expect(limits).toEqual(minimum);
  }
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

const checkAt = (url: string) =>
  SelfHosted.checkDatabase.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ DATABASE_URL: url })))
  );

it.effect("finds the test database's Postgres new enough", () =>
  checkAt(inject("postgres").adminUrl)
);

it.effect("ends a first attempt that never answers at the deadline, its pool closed", () =>
  Effect.gen(function* () {
    // A server that accepts a connection and never says a word. It reads what it's sent, so it
    // sees the client hang up.
    const accepted = yield* Deferred.make<void>();
    const hungUp = yield* Deferred.make<void>();
    const sockets = new Set<Socket>();
    const silent = yield* Effect.acquireRelease(
      Effect.callback<Server>((resume) => {
        const server = createServer((socket) => {
          sockets.add(socket);
          socket.on("close", () => Deferred.doneUnsafe(hungUp, Effect.void)).resume();
          Deferred.doneUnsafe(accepted, Effect.void);
        });
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.callback<void>((resume) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resume(Effect.void));
        })
    );
    const { port } = silent.address() as AddressInfo;
    const checking = yield* checkAt(
      `postgres://patchy:secret@127.0.0.1:${port}/patchy?connect_timeout=0`
    ).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(accepted);
    yield* TestClock.adjust("60 seconds");
    const failed = yield* Fiber.join(checking);
    expect(failed).toBeInstanceOf(SelfHosted.DatabaseUnavailable);
    expect(failed.message).toBe("Postgres at DATABASE_URL did not answer within 60 seconds.");
    yield* Deferred.await(hungUp);
  })
);

it.effect("fails at once, naming why, on what waiting can't fix, and prints no secret", () =>
  Effect.gen(function* () {
    const at = (change: (url: URL) => void) => {
      const url = new URL(inject("postgres").adminUrl);
      url.searchParams.set("application_name", "option-sentinel");
      change(url);
      return url.toString();
    };
    const urls = [
      at((url) => (url.pathname = "/missing_database")),
      at((url) => {
        url.username = "missing_role";
        url.password = "password-sentinel";
      }),
      at((url) => url.searchParams.set("sslmode", "sslmode-sentinel"))
    ];
    // Under the TestClock a retry would wait forever: each case answers without one.
    const refusals = yield* Effect.forEach(urls, (url) => checkAt(url).pipe(Effect.flip));
    expect(refusals.map((refusal) => refusal._tag)).toEqual([
      "DatabaseMissing",
      "DatabaseLoginRefused",
      "DatabaseUrlUnusable"
    ]);
    expect(refusals[0]?.message).toContain("does not exist");
    for (const [index, refusal] of refusals.entries()) {
      const printed = Cause.pretty(Cause.fail(refusal));
      expect(printed).not.toMatch(/sentinel/);
      expect(printed).not.toContain(urls[index]);
    }
  })
);
