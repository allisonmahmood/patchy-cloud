// @effect-diagnostics nodeBuiltinImport:off -- real sockets stand in for the database's addresses.
import { Socket } from "node:net";
import { getCACertificates } from "node:tls";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { inject } from "vitest";
import * as SourceClient from "./SourceClient.js";
import * as SourceNetwork from "./SourceNetwork.js";
import { SUPABASE_ROOTS } from "./Supabase.js";

const settings = (host: string) => ({
  host,
  port: 5432,
  database: "postgres",
  role: "patchy",
  password: Redacted.make("secret")
});
const IPV6 = "2606:4700:4700::1111";

/**
 * A network answering `addresses` whose sockets record where they were dialled, then fail with
 * `code` the way an unreachable or refusing address does, or, with no code, reach `local`.
 */
const network = (
  addresses: ReadonlyArray<string>,
  outcome: { readonly code: string } | { readonly local: URL }
) => {
  const dialled: Array<string> = [];
  return {
    dialled,
    network: SourceNetwork.SourceNetwork.of({
      resolve: () => Effect.succeed(addresses.map((address) => ({ address }))),
      socket: Effect.sync(() => {
        const socket = new Socket();
        const connect = socket.connect.bind(socket);
        socket.connect = ((_port: number, host: string) => {
          dialled.push(host);
          if ("local" in outcome)
            return connect(Number(outcome.local.port), outcome.local.hostname);
          socket.destroy(Object.assign(new Error(`connect ${outcome.code}`), outcome));
          return socket;
        }) as typeof socket.connect;
        return socket;
      })
    })
  };
};
const open = (host: string, fixture: ReturnType<typeof network>) =>
  SourceClient.open(settings(host)).pipe(
    Effect.scoped,
    Effect.provideService(SourceNetwork.SourceNetwork, fixture.network),
    Effect.flip
  );

it.effect("dials an IPv4 address when DNS answers IPv6 first", () =>
  Effect.gen(function* () {
    const fixture = network([IPV6, "8.8.8.8"], { code: "ECONNREFUSED" });
    const failure = yield* open("warehouse.example", fixture);
    assert.deepStrictEqual(fixture.dialled, ["8.8.8.8"]);
    assert.instanceOf(failure, SourceClient.SourceUnavailable);
  })
);

it.effect("says IPv4 when a host's only addresses are IPv6 and none answers", () =>
  Effect.gen(function* () {
    for (const code of ["ENETUNREACH", "EHOSTUNREACH"]) {
      const failure = yield* open("warehouse.example", network([IPV6], { code }));
      assert.instanceOf(failure, SourceClient.Ipv4Required);
      assert.strictEqual(failure.code, "ipv4_required");
      assert.strictEqual(
        failure.message,
        "Patchy reaches databases over IPv4, and this host only has an IPv6 address."
      );
    }
    const direct = yield* open(
      "db.abcdefghijklmnopqrst.supabase.co",
      network([IPV6], { code: "ENETUNREACH" })
    );
    assert.strictEqual(
      direct.message,
      "Patchy reaches databases over IPv4, and this host only has an IPv6 address. In Supabase, copy the Session pooler connection string instead."
    );
  })
);

it.effect("keeps IPv6 that answers: a refusal or a database that replies is not about IPv4", () =>
  Effect.gen(function* () {
    const refused = yield* open("warehouse.example", network([IPV6], { code: "ECONNREFUSED" }));
    assert.instanceOf(refused, SourceClient.SourceUnavailable);
    // The test Postgres answers without TLS: the address worked, so TLS is what's refused.
    const local = new URL(inject("postgres").adminUrl);
    const answered = yield* open("warehouse.example", network([IPV6], { local }));
    assert.instanceOf(answered, SourceClient.TlsRequired);
  })
);

it("trusts Supabase's roots beside Node's for Supabase hosts only, and a test CA for its host", () => {
  const defaults = getCACertificates("default");
  const production = SourceNetwork.SourceNetwork.of({
    resolve: () => Effect.succeed([]),
    socket: Effect.sync(() => new Socket())
  });
  for (const host of [
    "aws-0-us-east-1.pooler.supabase.com",
    "DB.ABCDEFGHIJKLMNOPQRST.SUPABASE.CO"
  ]) {
    const options = SourceClient.tlsOptions(host, production);
    assert.deepStrictEqual(options.ca, [...defaults, ...SUPABASE_ROOTS], host);
    assert.isTrue(options.rejectUnauthorized);
    assert.strictEqual(options.minVersion, "TLSv1.2");
    assert.strictEqual(options.servername, host);
  }
  for (const host of ["warehouse.example", "notsupabase.co", "supabase.co.example.com"])
    assert.notProperty(SourceClient.tlsOptions(host, production), "ca", host);
  const testRoot = "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n";
  const seam = SourceNetwork.SourceNetwork.of({
    ...production,
    ca: (host) => (host === "db.supabase-live.test" ? [testRoot] : [])
  });
  assert.deepStrictEqual(SourceClient.tlsOptions("db.supabase-live.test", seam).ca, [
    ...defaults,
    testRoot
  ]);
  assert.notProperty(SourceClient.tlsOptions("warehouse.example", seam), "ca");
});
