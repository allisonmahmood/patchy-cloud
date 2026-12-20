import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Receiver, WideEvents, WideEventsPostHog } from "@patchy/analytics";
import * as RecordingReceiver from "@patchy/analytics/testing";
import { Deployment, NodeCryptography } from "@patchy/core";
import { CredentialKeys } from "@patchy/integrations";
import * as DeploymentConfig from "@patchy/limits/deployment-config";
import { registry } from "@patchy/limits/registry";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { TestConsole } from "effect/testing";
import { inject } from "vitest";
import * as Sql from "@patchy/sql";
import * as Testing from "@patchy/sql/testing";
import * as SelfHosted from "./SelfHosted.js";

const MiB = 1024 ** 2;
const isLimitSetting = Schema.is(DeploymentConfig.LimitSetting);
const databaseUrl = "postgres://patchy:secret@postgres:5432/patchy";

/** Runs `read` through the self-hosted settings over `environment`, with a scratch data dir. */
const throughSettings = <A, E, R>(
  environment: Record<string, string>,
  read: Effect.Effect<A, E, R>,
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
        expect(yield* SelfHosted.keep(data, SelfHosted.kept.sessionSecret)).toBe(before);
      })
    );

    it.effect("starts racing to make a secret all read the one complete value", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const data = yield* scratch;
        const values = yield* Effect.all(
          Array.from({ length: 16 }, () => SelfHosted.keep(data, SelfHosted.kept.sessionSecret)),
          { concurrency: "unbounded" }
        );
        expect(new Set(values).size).toBe(1);
        expect(values[0]).toMatch(SelfHosted.kept.sessionSecret.shape);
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
        expect(refused).toBeInstanceOf(SelfHosted.KeptFileMalformed);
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

    it.effect(
      "sends under the install id it keeps beside the secrets, whatever the environment says",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const data = yield* scratch;
          const receiver = yield* RecordingReceiver.make("accept");
          // Two starts, each sending one event, with an install id in the environment that is ignored.
          const start = throughSettings(
            {
              PATCHY_DATA_DIR: data,
              PATCHY_INSTALL_ID: "admin@example.com",
              PATCHY_RECEIVER_KEY: "phc_test",
              PATCHY_RECEIVER_HOST: receiver.url
            },
            Effect.flatMap(Receiver.Receiver, (sender) =>
              sender.send({
                event: "instance.heartbeat",
                key: "2026-12-01",
                timestamp: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
                fields: {}
              })
            ).pipe(Effect.provide(SelfHosted.receiver))
          );
          yield* start;
          yield* start;
          const installId = (yield* fs.readFileString(`${data}/install-id`)).trim();
          expect(installId).toMatch(SelfHosted.kept.installId.shape);
          expect(receiver.received.map(({ distinctId }) => distinctId)).toEqual([
            installId,
            installId
          ]);
          // A private host umask may also remove group and other read access.
          const mode = (yield* fs.stat(`${data}/install-id`)).mode & 0o777;
          expect(mode & ~0o044).toBe(0o600);
        })
    );

    it.effect(
      "says at start whether telemetry is on, and DO_NOT_TRACK or PATCHY_TELEMETRY=off win",
      () =>
        Effect.gen(function* () {
          const data = yield* scratch;
          const key = { PATCHY_RECEIVER_KEY: "phc_test" };
          /** The telemetry line start-up logs with `environment` set. */
          const line = (environment: Record<string, string>) =>
            Effect.gen(function* () {
              const lines: Array<string> = [];
              const stdout = yield* Console.Console;
              yield* throughSettings({ PATCHY_DATA_DIR: data, ...environment }, Effect.void).pipe(
                Effect.provideService(Console.Console, {
                  ...stdout,
                  log: (text: string) => {
                    lines.push(text);
                  }
                })
              );
              return lines.filter((text) => text.startsWith("Telemetry"));
            });
          const off = "Set PATCHY_TELEMETRY=off or DO_NOT_TRACK=1 to turn it off.";

          expect(yield* line(key)).toEqual([
            expect.stringMatching(/^Telemetry is on: .* never who uses it\./)
          ]);
          expect(yield* line(key)).toEqual([expect.stringContaining(off)]);
          expect(yield* line({ ...key, PATCHY_TELEMETRY: "full" })).toEqual([
            expect.stringMatching(
              /^Telemetry is full: .* business events, with the ids of people, .* Set PATCHY_TELEMETRY=off/
            )
          ]);
          for (const doNotTrack of ["1", "true"])
            for (const setting of ["on", "full", "neither"])
              expect(
                yield* line({ ...key, DO_NOT_TRACK: doNotTrack, PATCHY_TELEMETRY: setting })
              ).toEqual([
                "Telemetry is off, as DO_NOT_TRACK is set: this instance sends Patchy no heartbeat."
              ]);
          expect(yield* line({ ...key, PATCHY_TELEMETRY: "off", DO_NOT_TRACK: "0" })).toEqual([
            "Telemetry is off, as PATCHY_TELEMETRY=off: this instance sends Patchy no heartbeat."
          ]);
          const keyless: ReadonlyArray<Record<string, string>> = [{}, { PATCHY_TELEMETRY: "full" }];
          for (const setting of keyless)
            expect(yield* line(setting)).toEqual([
              "Telemetry is off, as this instance has no receiver key: it sends Patchy nothing."
            ]);
          // A value it doesn't know stops the start, naming the setting, rather than guess.
          const refused = yield* Effect.flip(line({ ...key, PATCHY_TELEMETRY: "of" }));
          expect(String(refused)).toContain("PATCHY_TELEMETRY");
        })
    );

    it.effect(
      "names its address at start, and warns once when it is plain HTTP away from this computer",
      () =>
        Effect.gen(function* () {
          const data = yield* scratch;
          /** What start-up logs and warns about the address, with `PATCHY_PUBLIC_BASE_URL` set. */
          const said = (address?: string) =>
            Effect.gen(function* () {
              const logged: Array<string> = [];
              const warned: Array<string> = [];
              const stdout = yield* Console.Console;
              yield* throughSettings(
                {
                  PATCHY_DATA_DIR: data,
                  ...(address === undefined ? {} : { PATCHY_PUBLIC_BASE_URL: address })
                },
                Effect.void
              ).pipe(
                Effect.provideService(Console.Console, {
                  ...stdout,
                  log: (text: string) => {
                    logged.push(text);
                  },
                  warn: (text: string) => {
                    warned.push(text);
                  }
                })
              );
              return { address: logged.filter((text) => text.startsWith("This Patchy")), warned };
            });
          const at = (origin: string) => [
            `This Patchy's address is ${origin}, as PATCHY_PUBLIC_BASE_URL says. Patchy MCP answers only there, so a proxy in front must pass the Host header through.`
          ];

          // The port is part of the address; a scheme's default one isn't written.
          expect(yield* said("https://patchy.home.arpa:8443")).toEqual({
            address: at("https://patchy.home.arpa:8443"),
            warned: []
          });
          expect(yield* said("https://patchy.home.arpa:443")).toEqual({
            address: at("https://patchy.home.arpa"),
            warned: []
          });
          for (const loopback of [
            "http://127.0.0.1:8470",
            "http://127.0.0.2:8470",
            "http://localhost:8470",
            "http://patchy.localhost",
            "http://[::1]:8470"
          ])
            expect(yield* said(loopback)).toEqual({ address: at(loopback), warned: [] });
          for (const away of ["http://patchy.home.arpa:8470", "http://192.168.1.20"])
            expect(yield* said(away)).toEqual({
              address: at(away),
              warned: [
                "PATCHY_PUBLIC_BASE_URL is plain HTTP on an address other than this computer's. Passwords and sessions cross the network unencrypted, nothing copies to the clipboard, a patch that uses a browser feature reserved for HTTPS fails, and some MCP clients refuse to connect. Put an HTTPS proxy in front and set PATCHY_PUBLIC_BASE_URL to its https:// address."
              ]
            });
          // Left out, the server's own check refuses the start, naming it; nothing is said here.
          expect(yield* said()).toEqual({ address: [], warned: [] });
          const refused = yield* Effect.flip(said("ftp://patchy.home.arpa"));
          expect(String(refused)).toContain("PATCHY_PUBLIC_BASE_URL");
        })
    );

    it.effect(
      "reaches Patchy's team with requests and feedback unless PATCHY_FEEDBACK=off or there is no key, whatever telemetry says",
      () =>
        Effect.gen(function* () {
          const key = { PATCHY_RECEIVER_KEY: "phc_test" };
          /** Whether the deployment reaches Patchy's team over `environment`, and the line it logs. */
          const started = (environment: Record<string, string>) =>
            Effect.gen(function* () {
              const lines: Array<string> = [];
              const stdout = yield* Console.Console;
              const { reachesPatchysTeam } = yield* Deployment.Deployment.pipe(
                Effect.provide(SelfHosted.deployment),
                Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
                Effect.provideService(Console.Console, {
                  ...stdout,
                  log: (text: string) => {
                    lines.push(text);
                  }
                })
              );
              return { reachesPatchysTeam, lines };
            });
          const on = {
            reachesPatchysTeam: true,
            lines: [
              "Requests and feedback are on: what people and their agents send to Patchy goes to Patchy's team. Set PATCHY_FEEDBACK=off to turn them off."
            ]
          };
          expect(yield* started(key)).toEqual(on);
          expect(yield* started({ ...key, PATCHY_FEEDBACK: "on" })).toEqual(on);
          // Telemetry's switches stop the heartbeat, never these.
          expect(yield* started({ ...key, PATCHY_TELEMETRY: "off" })).toEqual(on);
          expect(yield* started({ ...key, DO_NOT_TRACK: "1" })).toEqual(on);
          expect(yield* started({ ...key, PATCHY_FEEDBACK: "off" })).toEqual({
            reachesPatchysTeam: false,
            lines: ["Requests and feedback are off, as PATCHY_FEEDBACK=off."]
          });
          const keyless: ReadonlyArray<Record<string, string>> = [
            {},
            { PATCHY_RECEIVER_KEY: "  " },
            { PATCHY_FEEDBACK: "on" }
          ];
          for (const environment of keyless)
            expect(yield* started(environment)).toEqual({
              reachesPatchysTeam: false,
              lines: ["Requests and feedback are off, as this instance has no receiver key."]
            });
          // A value it doesn't know stops the start, naming the setting, rather than guess.
          const refused = yield* Effect.flip(started({ ...key, PATCHY_FEEDBACK: "false" }));
          expect(String(refused)).toContain("PATCHY_FEEDBACK");
        })
    );

    it.effect(
      "reports wide events to the receiver only under full, never by the environment's PostHog settings, and to the log under every setting",
      () =>
        Effect.gen(function* () {
          const data = yield* scratch;
          const key = { PATCHY_RECEIVER_KEY: "phc_test" };
          const settings: ReadonlyArray<Record<string, string>> = [
            key,
            { ...key, PATCHY_TELEMETRY: "off" },
            { ...key, PATCHY_TELEMETRY: "full", DO_NOT_TRACK: "1" },
            { PATCHY_TELEMETRY: "full" },
            { ...key, PATCHY_TELEMETRY: "full" }
          ];
          const seen = yield* Effect.forEach(settings, (setting) =>
            Effect.gen(function* () {
              const receiver = yield* RecordingReceiver.make("accept");
              // Where Patchy Cloud's own reporting settings point, set in every environment here.
              const elsewhere = yield* RecordingReceiver.make("accept");
              const lines: Array<string> = [];
              const stdout = yield* Console.Console;
              const logged = () => lines.filter((text) => text.includes('"type":"request"'));
              // One request event. Its delivery is detached, so the scope stays open until the log
              // has it; closing the scope then runs PostHog's shutdown flush.
              yield* throughSettings(
                {
                  PATCHY_DATA_DIR: data,
                  PATCHY_RECEIVER_HOST: receiver.url,
                  PATCHY_POSTHOG_API_KEY: "phc_elsewhere",
                  PATCHY_POSTHOG_HOST: elsewhere.url,
                  ...setting
                },
                Effect.gen(function* () {
                  const events = yield* WideEvents.WideEvents;
                  yield* events.withEvent(
                    { type: "request", viewerId: "usr_1", companyId: "cmp_1" },
                    Effect.void
                  );
                  yield* TestClock.withLive(
                    Effect.sleep("10 millis").pipe(
                      Effect.repeat({ until: () => logged().length > 0 }),
                      Effect.timeout("5 seconds"),
                      Effect.andThen(Effect.sleep("50 millis"))
                    )
                  );
                }).pipe(Effect.provide(WideEventsPostHog.layer))
              ).pipe(
                Effect.provideService(Console.Console, {
                  ...stdout,
                  log: (text: string) => {
                    lines.push(text);
                  }
                })
              );
              return {
                logged: logged().length,
                received: receiver.received.map(
                  ({ key, event, distinctId, properties, answer }) => ({
                    key,
                    event,
                    distinctId,
                    companyId: properties.companyId,
                    answer
                  })
                ),
                elsewhere: elsewhere.received.length
              };
            })
          );
          const nothing = { logged: 1, received: [], elsewhere: 0 };
          expect(seen).toEqual([
            nothing,
            nothing,
            nothing,
            nothing,
            {
              logged: 1,
              received: [
                {
                  key: "phc_test",
                  event: "wide.request",
                  distinctId: "usr_1",
                  companyId: "cmp_1",
                  answer: "accept"
                }
              ],
              elsewhere: 0
            }
          ]);
        }),
      30_000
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

it.effect(
  "finds the test database's Postgres new enough, and says when its login is a superuser",
  () =>
    Effect.gen(function* () {
      // The platform login self-hosted/roles.sql makes, and the cluster's superuser.
      yield* checkAt(inject("postgres").logins.platformUrl);
      expect(yield* TestConsole.logLines).toEqual([]);
      yield* checkAt(inject("postgres").adminUrl);
      expect(yield* TestConsole.logLines).toEqual([SelfHosted.superuserLine]);
    }).pipe(Effect.provide(TestConsole.layer))
);

it.effect("says so of a superuser whose sessions start as the platform login", () =>
  // Scoped inside the client, so the role is dropped before the client closes.
  Effect.scoped(
    Effect.gen(function* () {
      const { adminUrl, logins } = inject("postgres");
      const sql = yield* SqlClient.SqlClient;
      const name = "patchy_test_switching_superuser";
      yield* Effect.acquireRelease(
        Effect.andThen(
          sql.unsafe(`CREATE ROLE ${name} LOGIN SUPERUSER PASSWORD '${logins.password}'`),
          sql.unsafe(`ALTER ROLE ${name} SET role = 'patchy_platform'`)
        ),
        () => Effect.orDie(sql.unsafe(`DROP ROLE ${name}`))
      );
      const url = new URL(adminUrl);
      url.username = name;
      url.password = logins.password;
      yield* checkAt(url.toString());
      expect(yield* TestConsole.logLines).toEqual([SelfHosted.superuserLine]);
    })
  ).pipe(
    Effect.provide([
      TestConsole.layer,
      Sql.layerFromUrl(Redacted.make(inject("postgres").adminUrl))
    ])
  )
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
    // As a volume from before Patchy's logins is refused.
    expect(refusals[1]?.message).toContain("start from a new volume");
    for (const [index, refusal] of refusals.entries()) {
      const printed = Cause.pretty(Cause.fail(refusal));
      expect(printed).not.toMatch(/sentinel/);
      expect(printed).not.toContain(urls[index]);
    }
  })
);

it.effect(
  "tells a refused password, a user turned away, a refused CONNECT and a refused query apart",
  () =>
    // Scoped inside the clone's client, so the role is dropped before the client closes.
    Effect.scoped(
      Effect.gen(function* () {
        const { logins } = inject("postgres");
        const sql = yield* SqlClient.SqlClient;
        const at = (user: string, database: string, password = logins.password) => {
          const url = new URL(logins.platformUrl);
          url.username = user;
          url.password = password;
          url.pathname = `/${database}`;
          return url.toString();
        };
        const platform = new URL(logins.platformUrl).pathname.slice(1);
        const [clone] = yield* sql<{ readonly name: string }>`SELECT current_database() AS name`;
        // A user whose password is right and who may not log in.
        const nologin = "patchy_test_nologin";
        yield* Effect.acquireRelease(
          sql.unsafe(`CREATE ROLE ${nologin} NOLOGIN PASSWORD '${logins.password}'`),
          () => Effect.orDie(sql.unsafe(`DROP ROLE ${nologin}`))
        );
        // In this clone alone, PUBLIC may no longer read what start-up's query reads.
        yield* sql`REVOKE SELECT ON pg_catalog.pg_roles FROM PUBLIC`;
        const refusals = yield* Effect.forEach(
          [
            at("patchy_platform", platform, "wrong-password"),
            at(nologin, platform),
            at("patchy_data", platform),
            at("patchy_platform", clone?.name ?? "")
          ],
          (url) => checkAt(url).pipe(Effect.flip)
        );
        expect(
          refusals.map((refusal) => [refusal._tag, "code" in refusal ? refusal.code : undefined])
        ).toEqual([
          ["DatabaseLoginRefused", "28P01"],
          ["DatabaseLoginRefused", "28000"],
          ["DatabaseLoginRefused", "42501"],
          ["DatabaseQueryRefused", undefined]
        ]);
        expect(refusals[0]?.message).toContain("put it back");
        expect(refusals[1]?.message).toContain("pg_hba.conf");
        expect(refusals[1]?.message).not.toContain("PATCHY_DB_PASSWORD");
        expect(refusals[2]?.message).toContain("grant the user CONNECT");
        expect(refusals[3]?.message).toContain("PUBLIC's access to them has been taken away");
      })
    ).pipe(Effect.provide(Testing.layer()))
);
