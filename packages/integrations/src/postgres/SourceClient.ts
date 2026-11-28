// @effect-diagnostics nodeBuiltinImport:off -- IP classification and certificate hostname checks require Node's network APIs.
import { isIP } from "node:net";
import {
  checkServerIdentity,
  connect as connectTls,
  getCACertificates,
  type TLSSocket
} from "node:tls";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Pg from "pg";
import { MAX_SNAPSHOT_BYTES } from "@patchy/api/postgres-snapshot";
import { isPublicAddress } from "@patchy/core";
import * as SourceNetwork from "./SourceNetwork.js";
import {
  isSupabaseDirectHost,
  isSupabaseHost,
  isSupabasePooler,
  SUPABASE_ROOTS
} from "./Supabase.js";

const SecretCause = Schema.Redacted(Schema.Unknown, { disallowJsonEncode: true });

export class TlsRequired extends Schema.TaggedError<TlsRequired>()("TlsRequired", {
  cause: Schema.optionalKey(SecretCause)
}) {
  readonly code = "tls_required";
  readonly status = 422;
  override get message() {
    return "The database must support TLS with certificate and hostname verification; use sslmode=verify-full.";
  }
}
export class PublicAddressRequired extends Schema.TaggedError<PublicAddressRequired>()(
  "PublicAddressRequired",
  {}
) {
  readonly code = "public_address_required";
  readonly status = 422;
  override get message() {
    return "The database must be reachable from the internet over TLS.";
  }
}

/** Only IPv6 addresses, none of which answered: Patchy's hosts reach the internet over IPv4. */
export class Ipv4Required extends Schema.TaggedError<Ipv4Required>()("Ipv4Required", {
  host: Schema.String,
  cause: SecretCause
}) {
  readonly code = "ipv4_required";
  readonly status = 422;
  override get message() {
    return `Patchy reaches databases over IPv4, and this host only has an IPv6 address.${
      isSupabaseDirectHost(this.host)
        ? " In Supabase, copy the Session pooler connection string instead."
        : ""
    }`;
  }
}

/** Supabase's shared pooler knows no project and role by the username it was given. */
export class SupabaseLoginUnknown extends Schema.TaggedError<SupabaseLoginUnknown>()(
  "SupabaseLoginUnknown",
  { cause: SecretCause }
) {
  readonly code = "supabase_login_unknown";
  readonly status = 422;
  override get message() {
    return "Supabase's pooler has no project and role by this username. Use the role, a dot and the project ref, such as patchy.abcdefghijklmnopqrst.";
  }
}

export class SourceUnavailable extends Schema.TaggedError<SourceUnavailable>()(
  "SourceUnavailable",
  {
    stage: Schema.Literals(["dns", "connect", "query", "metadata"]),
    cause: SecretCause
  }
) {
  readonly code = "source_unavailable";
  readonly status = 503;
  override get message() {
    return "The database could not be reached or inspected. Check the connection and the role's access.";
  }
}

export class DiscoveryTooLarge extends Schema.TaggedError<DiscoveryTooLarge>()(
  "DiscoveryTooLarge",
  {}
) {
  readonly code = "too_large";
  readonly status = 422;
  override get message() {
    return "Discovery is limited to 500 relations, 200 columns per relation, 10,000 named exclusions and 8 MiB of metadata.";
  }
}
export type SourceError =
  | TlsRequired
  | PublicAddressRequired
  | Ipv4Required
  | SupabaseLoginUnknown
  | SourceUnavailable
  | DiscoveryTooLarge;

export const Settings = Schema.Struct({
  host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
  port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65_535)),
  database: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(63)),
  role: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(63)),
  password: Schema.Redacted(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
    { disallowJsonEncode: true }
  )
});
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A scoped connection to the source; discovery tests can supply a real, isolated Postgres client. */
export class SourceClient extends Context.Service<
  SourceClient,
  {
    readonly query: (
      statement: string,
      parameters?: ReadonlyArray<unknown>
    ) => Effect.Effect<ReadonlyArray<unknown>, SourceError>;
  }
>()("@patchy/integrations/postgres/SourceClient") {}

const resolve = Effect.fn("Postgres.resolve")(function* (host: string) {
  const network = yield* SourceNetwork.SourceNetwork;
  const addresses =
    isIP(host) !== 0
      ? [{ address: host }]
      : yield* network
          .resolve(host)
          .pipe(
            Effect.mapError(
              (cause) => new SourceUnavailable({ stage: "dns", cause: Redacted.make(cause) })
            )
          );
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    return yield* new PublicAddressRequired({});
  }
  // Patchy's hosts reach the internet over IPv4: dial an IPv4 address when DNS gives one.
  return (addresses.find(({ address }) => isIP(address) === 4) ?? addresses[0]!).address;
});

const withCode = Schema.is(Schema.Struct({ code: Schema.String }));
/**
 * Supabase's pooler, Supavisor, refusing a startup whose username names no project and role it
 * has, as `FATAL XX000`: `(ENOTFOUND) tenant/user <username> not found` in November 2026, and
 * `Tenant or user not found` in earlier releases.
 */
const unknownPoolerLogin =
  /^(?:\(ENOTFOUND\) tenant\/user .+ not found|Tenant or user not found)$/u;
/**
 * Verified TLS for `host`, on connect and cancel alike: Node's default roots, plus Supabase's for
 * Supabase's hosts and whatever the network adds for a test host.
 */
export const tlsOptions = (host: string, network: SourceNetwork.SourceNetwork["Service"]) => {
  const extra = [...(isSupabaseHost(host) ? SUPABASE_ROOTS : []), ...(network.ca?.(host) ?? [])];
  return {
    rejectUnauthorized: true,
    minVersion: "TLSv1.2" as const,
    ...(isIP(host) === 0 ? { servername: host } : {}),
    // A `ca` replaces Node's roots rather than adding to them, so it carries the defaults too.
    ...(extra.length === 0 ? {} : { ca: [...getCACertificates("default"), ...extra] }),
    checkServerIdentity: (_: string, certificate: Parameters<typeof checkServerIdentity>[1]) =>
      checkServerIdentity(host, certificate)
  };
};

const backendKey = Schema.is(Schema.Struct({ processID: Schema.Int, secretKey: Schema.Int }));
/** CancelRequest has no login or pooled SQL session, but still requires fresh DNS admission and verified TLS. */
export const cancel = Effect.fn("Postgres.cancel")(
  function* (settings: typeof Settings.Type, client: Pg.Client) {
    if (!backendKey(client)) return;
    const address = yield* resolve(settings.host);
    const network = yield* SourceNetwork.SourceNetwork;
    const socket = yield* Effect.acquireRelease(network.socket, (socket) =>
      Effect.sync(() => {
        socket.destroy();
      })
    );
    const request = Buffer.alloc(16);
    request.writeInt32BE(16, 0);
    request.writeInt32BE(80877102, 4);
    request.writeInt32BE(client.processID, 8);
    request.writeInt32BE(client.secretKey, 12);
    yield* Effect.callback<void, SourceError>((resume) => {
      let secure: TLSSocket | undefined;
      let settled = false;
      const fail = (cause: unknown) => {
        if (settled) return;
        settled = true;
        resume(
          Effect.fail(new SourceUnavailable({ stage: "connect", cause: Redacted.make(cause) }))
        );
      };
      socket.on("error", fail);
      socket.once("connect", () => {
        const sslRequest = Buffer.alloc(8);
        sslRequest.writeInt32BE(8, 0);
        sslRequest.writeInt32BE(80877103, 4);
        socket.write(sslRequest);
      });
      socket.once("data", (data) => {
        if (data.length !== 1 || data[0] !== 83) {
          fail(new TlsRequired({}));
          return;
        }
        secure = connectTls({ socket, ...tlsOptions(settings.host, network) });
        secure.on("error", fail);
        secure.once("secureConnect", () => {
          secure!.write(request);
        });
        // PostgreSQL closes the cancellation socket after processing the request.
        secure.once("end", () => {
          if (settled) return;
          settled = true;
          resume(Effect.void);
        });
      });
      socket.connect(settings.port, address);
      return Effect.sync(() => {
        settled = true;
        secure?.destroy();
        socket.destroy();
      });
    });
  },
  Effect.scoped,
  Effect.timeoutOrElse({ duration: 2_000, orElse: () => Effect.void })
);

/** Every physical connection, including pool replacements, repeats DNS admission and verified TLS. */
export const open = Effect.fn("Postgres.open")(function* (
  settings: typeof Settings.Type,
  applicationName: "patchy-discovery" | "patchy-runtime" = "patchy-discovery"
) {
  const address = yield* resolve(settings.host);
  const network = yield* SourceNetwork.SourceNetwork;
  const socket = yield* Effect.acquireRelease(network.socket, (socket) =>
    Effect.sync(() => {
      socket.destroy();
    })
  );
  // Whether TCP reached the address: an IPv6 address that never answered is IPv4's to explain.
  let reached = false;
  socket.once("connect", () => {
    reached = true;
  });
  const client = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const client = new Pg.Client({
        host: address,
        port: settings.port,
        stream: () => socket,
        database: settings.database,
        user: settings.role,
        password: Redacted.value(settings.password),
        ssl: tlsOptions(settings.host, network),
        connectionTimeoutMillis: 5_000,
        ...(applicationName === "patchy-discovery"
          ? { statement_timeout: 10_000, query_timeout: 10_000 }
          : {}),
        application_name: applicationName
      });
      // An idle socket error must neither crash Node nor expose a driver diagnostic.
      client.on("error", () => {});
      return client;
    }),
    (client) =>
      Effect.sync(() => {
        // Destroy immediately even when acquisition or a query has been interrupted.
        client.connection.stream.destroy();
        void client.end().catch(() => {});
      })
  );
  yield* Effect.tryPromise({
    try: () => client.connect(),
    catch: (cause) => {
      if (
        !reached &&
        isIP(address) === 6 &&
        // A refusal is an answer: IPv6 reached the host, and the port is closed.
        !(withCode(cause) && cause.code === "ECONNREFUSED")
      ) {
        return new Ipv4Required({ host: settings.host, cause: Redacted.make(cause) });
      }
      if (
        (withCode(cause) &&
          /^(?:ERR_TLS_|CERT_|DEPTH_|SELF_SIGNED_|UNABLE_TO_|ERR_SSL_)/u.test(cause.code)) ||
        (cause instanceof Error && cause.message === "The server does not support SSL connections")
      ) {
        return new TlsRequired({ cause: Redacted.make(cause) });
      }
      if (
        isSupabasePooler(settings.host) &&
        withCode(cause) &&
        cause.code === "XX000" &&
        cause instanceof Error &&
        unknownPoolerLogin.test(cause.message)
      ) {
        return new SupabaseLoginUnknown({ cause: Redacted.make(cause) });
      }
      return new SourceUnavailable({ stage: "connect", cause: Redacted.make(cause) });
    }
  });
  return client;
});

export const make = Effect.fn("Postgres.sourceClient")(function* (settings: typeof Settings.Type) {
  const client = yield* open(settings);
  const query = Effect.fn("Postgres.query")(
    (statement: string, parameters: ReadonlyArray<unknown> = []) =>
      Effect.callback<ReadonlyArray<unknown>, SourceError>((resume) => {
        const rows: Array<unknown> = [];
        let bytes = 0;
        let settled = false;
        const query = new Pg.Query({
          text: statement,
          values: [...parameters],
          queryMode: "extended"
        } as Pg.QueryConfig);
        query.on("row", (row: unknown) => {
          if (settled) return;
          bytes += Buffer.byteLength(encodeJson(row));
          if (bytes > MAX_SNAPSHOT_BYTES || rows.length >= 110_000) {
            settled = true;
            client.connection.stream.destroy();
            resume(Effect.fail(new DiscoveryTooLarge({})));
          } else rows.push(row);
        });
        query.on("error", (cause) => {
          if (settled) return;
          settled = true;
          resume(
            Effect.fail(new SourceUnavailable({ stage: "query", cause: Redacted.make(cause) }))
          );
        });
        query.on("end", () => {
          if (settled) return;
          settled = true;
          resume(Effect.succeed(rows));
        });
        client.query(query);
        return Effect.sync(() => {
          if (!settled) client.connection.stream.destroy();
        });
      })
  );
  return SourceClient.of({ query });
});
