import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Addresses from "./IntegrationAddresses.js";
import * as Mail from "./imap/Network.js";
import * as Models from "./models/Network.js";
import * as Postgres from "./postgres/Source.js";
import * as SourceClient from "./postgres/SourceClient.js";
import * as SourceNetwork from "./postgres/SourceNetwork.js";

const settings = (overrides: Record<string, string>) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      DATABASE_URL: "postgres://platform@postgres/patchy",
      PATCHY_COMPANY_DB_ADMIN_URL: "postgres://provision@postgres/postgres",
      PATCHY_COMPANY_DB_URL: "postgres://data@db.example",
      ...overrides
    })
  );
const networks = Layer.mergeAll(Mail.layer, Models.layer, SourceNetwork.layer);
const allow = settings({ PATCHY_PRIVATE_ADDRESSES: "allow" });

it.effect("only the self-hosted opt-in admits company network addresses", () =>
  Effect.gen(function* () {
    for (const [deployment, enabled] of [
      [Layer.empty.pipe(Layer.provide(allow)), false],
      [Addresses.selfHosted.pipe(Layer.provide(settings({}))), false],
      [Addresses.selfHosted.pipe(Layer.provide(allow)), true]
    ] as const) {
      const checks = yield* Effect.gen(function* () {
        const postgres = yield* SourceNetwork.SourceNetwork;
        return [
          (yield* Mail.Network).admits,
          (yield* Models.Network).admits,
          (_host: string, address: string) => Addresses.admits(postgres.policy, address)
        ];
      }).pipe(Effect.provide(networks.pipe(Layer.provide(deployment))));
      for (const check of checks) {
        assert.isTrue(check("source.example", "8.8.8.8"));
        for (const address of ["10.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1", "fd01::1"])
          assert.strictEqual(check("source.example", address), enabled, address);
        for (const address of [
          "127.0.0.1",
          "169.254.169.254",
          "100.100.100.200",
          "168.63.129.16",
          "::1",
          "fe80::1",
          "fd00:ec2::254",
          "fd20:ce::254",
          "::ffff:10.1.1.1",
          "0.0.0.0",
          "bad"
        ])
          assert.isFalse(check("source.example", address), address);
      }
    }
  })
);

it.effect(
  "refuses database aliases, mixed DNS answers and private sources without opt-in before opening a socket",
  () =>
    Effect.gen(function* () {
      for (const enabled of [false, true]) {
        const policy = yield* Effect.provide(
          Addresses.policy,
          Addresses.selfHosted.pipe(Layer.provide(enabled ? allow : settings({})))
        );
        const source = yield* Postgres.make.pipe(
          Effect.provideService(SourceNetwork.SourceNetwork, {
            policy,
            resolve: (host) =>
              Effect.succeed(
                host === "postgres"
                  ? [{ address: "10.1.0.1" }]
                  : host === "db.example"
                    ? [{ address: "10.1.0.2" }]
                    : [{ address: "8.8.8.8" }, { address: "10.1.0.2" }]
              ),
            socket: Effect.die("unexpected connection")
          })
        );
        for (const host of ["10.1.0.1", "alias.example"]) {
          const failure = yield* source
            .test(Redacted.make(`postgres://reader:password@${host}/sales`))
            .pipe(Effect.flip);
          assert.instanceOf(failure, SourceClient.PublicAddressRequired);
          assert.include(
            failure.message,
            enabled ? "this Patchy" : "PATCHY_PRIVATE_ADDRESSES=allow"
          );
        }
      }
    })
);
