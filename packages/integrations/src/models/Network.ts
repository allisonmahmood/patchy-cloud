// @effect-diagnostics nodeBuiltinImport:off -- DNS resolution and the pinned HTTPS agent are the native transport boundary.
/**
 * The pinned dial an OpenAI-compatible provider is reached through, the one place Patchy's host
 * dials an address a company chose, with its key attached. An address is admitted (`admit`) as
 * IMAP's mail servers are: `https` on port 443, by a name and never an IP address, the name
 * resolved once and every answer checked against the integration settings, IPv4 first. Its one client
 * (`client`) then connects to the address admitted and no other: Effect's Node HTTP client over an
 * `https.Agent` of its own, never pooled, whose `lookup` answers that address alone for that name,
 * with the name kept for TLS, its certificate and `Host`, and which sends nothing outside the
 * admitted base. Node's HTTP client follows no redirect, and an agent of its own takes no proxy
 * from the environment, `NODE_USE_ENV_PROXY` included, which only Node's global agent reads.
 *
 * The network under it, `Network`, mirrors IMAP's: resolving a name, which addresses may be
 * dialled, where an admitted one is dialled and which certificate authorities are trusted. Tests
 * and the dev runner replace only that, with their own gateway on loopback.
 */
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Addresses from "../IntegrationAddresses.js";
import { isPublicAddress } from "@patchy/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Models from "./Models.js";

/** The one port an OpenAI-compatible provider is dialled on. */
export const PORT = 443;

export class LookupFailed extends Schema.TaggedError<LookupFailed>()("ModelsLookupFailed", {
  host: Schema.String,
  /** Node's DNS error code, such as ENOTFOUND, when it gave one. */
  reason: Schema.optionalKey(Schema.String),
  /** The resolver's own error, when it gave one. */
  cause: Schema.optionalKey(Schema.Defect())
}) {
  override get message() {
    return `DNS lookup failed for ${this.host}.`;
  }
}

/** A checked address and the host it was resolved for. */
export interface Target {
  readonly host: string;
  readonly address: string;
  readonly port: typeof PORT;
}

export class Network extends Context.Service<
  Network,
  {
    /** Every address `host` resolves to. A dial asks once and connects only to the answer. */
    readonly resolve: (host: string) => Effect.Effect<ReadonlyArray<string>, LookupFailed>;
    /** Whether `address`, resolved for `host`, may be dialled: production admits public ones only. */
    readonly policy?: Addresses.Policy | undefined;
    readonly admits: (host: string, address: string) => boolean;
    /** Where an admitted address is dialled: production dials it on port 443. */
    readonly destination: (target: Target) => { readonly address: string; readonly port: number };
    /**
     * The certificate authorities trusted for `host`, in place of the system's; production gives
     * none, and the system's are trusted.
     */
    readonly ca: (host: string) => ReadonlyArray<string> | undefined;
  }
>()("@patchy/integrations/models/Network") {}

const system = Effect.fn("ModelsNetwork.lookup")((host: string) =>
  Effect.tryPromise({
    try: () => lookup(host, { all: true, verbatim: true }),
    catch: (cause) =>
      new LookupFailed({
        host,
        cause,
        ...(typeof cause === "object" && cause !== null && "code" in cause
          ? { reason: String(cause.code) }
          : {})
      })
  }).pipe(Effect.map((found) => found.map(({ address }) => address)))
);

/** Use the system resolver and CAs. Only self-hosting can allow private addresses. */
export const layer = Layer.effect(
  Network,
  Effect.map(Addresses.policy, (policy) =>
    Network.of({
      policy,
      resolve: system,
      admits: (_host, address) => Addresses.admits(policy, address),
      destination: ({ address, port }) => ({ address, port }),
      ca: () => undefined
    })
  )
);

/**
 * A gateway on this machine, under the host an admin types for it: the local port its TLS listener
 * answers on, and the PEM certificate authority that signed its certificate.
 */
export const LoopbackGateway = Schema.Struct({
  host: Schema.String,
  port: Schema.Int,
  ca: Schema.String
});
export type LoopbackGateway = typeof LoopbackGateway.Type;

const isLoopback = (address: string) =>
  address === "::1" || (isIP(address) === 4 && address.startsWith("127."));

/**
 * Dev's and tests' network: each of `gateways` resolves to loopback and is dialled at its own
 * local port, its CA the only one trusted for it. Every other name is refused as one that
 * doesn't resolve, never asked of the system's resolver, so nothing a dev instance or a test does
 * dials a real address. `gateways` is asked again for every dial.
 *
 * A layer, never configuration: production's entrypoint never provides it, and nothing a
 * production host reads can turn it on.
 */
export const loopback = (gateways: () => ReadonlyArray<LoopbackGateway>) => {
  const find = (host: string) => gateways().find((gateway) => gateway.host === host);
  return Layer.succeed(
    Network,
    Network.of({
      resolve: (host) =>
        find(host) === undefined
          ? Effect.fail(new LookupFailed({ host, reason: "ENOTFOUND" }))
          : Effect.succeed(["127.0.0.1"] as const),
      admits: (host, address) =>
        isPublicAddress(address) || (isLoopback(address) && find(host) !== undefined),
      destination: ({ host, address, port }) => {
        const local = find(host)?.port;
        return local !== undefined && isLoopback(address)
          ? { address, port: local }
          : { address, port };
      },
      ca: (host) => {
        const gateway = find(host);
        return gateway === undefined ? undefined : [gateway.ca];
      }
    })
  );
};

/**
 * Why an address isn't dialled; nothing was sent. `form`: not one Patchy keeps
 * (`Models.canonicalAddress`). `unresolved`: its name resolves to nothing. `unavailable`: its
 * name couldn't be resolved for now. `private`: it resolves, wholly or in part, to an address
 * the instance doesn't allow, such as loopback, link-local or a cloud's metadata.
 */
export class AddressRefused extends Schema.TaggedError<AddressRefused>()("ModelsAddressRefused", {
  privateDisabled: Schema.optionalKey(Schema.Boolean),
  reason: Schema.Literals(["form", "unresolved", "unavailable", "private"]),
  host: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    switch (this.reason) {
      case "form":
        return "Patchy dials an https address on port 443, by its name.";
      case "unresolved":
        return `${this.host ?? "The address"} doesn't resolve.`;
      case "unavailable":
        return `${this.host ?? "The address"} couldn't be resolved for now.`;
      case "private":
        if (this.privateDisabled) return Addresses.hint;
        return `${this.host ?? "The address"} resolves to an address this Patchy doesn't allow.`;
    }
  }
}

/** An address admitted for one dial: its name, where requests go, and what is connected to. */
export interface Admitted {
  /** The name typed: TLS's server name, the certificate's name and `Host`. */
  readonly host: string;
  /** The API's base requests are made under: the address, at the port it is dialled on. */
  readonly base: string;
  /** The one address and port connected to. */
  readonly dial: { readonly address: string; readonly port: number };
  /** The certificate authorities trusted in place of the system's, or none for the system's. */
  readonly ca: ReadonlyArray<string> | undefined;
}

/**
 * `address` admitted for one dial, or why not, before anything is sent: kept as Patchy keeps an
 * address, its name resolved once, every answer one `Network` admits, then the IPv4 one first,
 * so a host without IPv6 egress still reaches a dual-stack gateway.
 */
export const admit = Effect.fn("ModelsNetwork.admit")(function* (address: string) {
  const network = yield* Network;
  if (Models.canonicalAddress(address) !== address)
    return yield* new AddressRefused({ reason: "form" });
  const url = new URL(address);
  const host = url.hostname;
  const addresses = yield* network.resolve(host).pipe(
    Effect.mapError(
      (failed) =>
        new AddressRefused({
          reason: failed.reason === "EAI_AGAIN" ? "unavailable" : "unresolved",
          host
        })
    )
  );
  if (addresses.length === 0) return yield* new AddressRefused({ reason: "unresolved", host });
  const refused = addresses.find((found) => !network.admits(host, found));
  if (refused !== undefined)
    return yield* new AddressRefused({
      reason: "private",
      host,
      privateDisabled: network.policy?.privateAddresses === "deny" && Addresses.isPrivate(refused)
    });
  const picked = [...addresses].sort((a, b) => Number(isIP(a) !== 4) - Number(isIP(b) !== 4))[0]!;
  const dial = network.destination({ host, address: picked, port: PORT });
  return {
    host,
    base: `https://${host}${dial.port === PORT ? "" : `:${dial.port}`}${url.pathname === "/" ? "" : url.pathname}`,
    dial,
    ca: network.ca(host)
  } satisfies Admitted;
});

/**
 * A `lookup` that answers the admitted address for the admitted name and refuses every other, so
 * the connection is made to that address whatever the name would resolve to now. It answers a
 * list only when asked for all of them in an options object, as Node's `dns.lookup` does.
 */
export const pinned =
  (admitted: Admitted): LookupFunction =>
  (hostname, options, callback) => {
    if (hostname !== admitted.host) {
      callback(Object.assign(new Error(`${hostname} wasn't admitted.`), { code: "ENOTFOUND" }), "");
      return;
    }
    const answer: LookupAddress = {
      address: admitted.dial.address,
      family: isIP(admitted.dial.address)
    };
    // Node's own callers pass an object; anything else, such as a bare family, asks for one.
    const all: unknown = typeof options === "object" && options !== null ? options.all : false;
    if (all === true) callback(null, [answer]);
    else callback(null, answer.address, answer.family);
  };

/**
 * Whether `request` goes where `admitted` was admitted for: `https`, its name and the port it is
 * dialled on, under its base path, with no user, and no `Host` of the caller's, which Node would
 * otherwise send and take TLS's server name from. What the parser makes of the URL is what is
 * checked, so a dot segment that would climb out of the base is seen.
 */
const within = (admitted: Admitted, request: HttpClientRequest.HttpClientRequest) => {
  if (
    Object.keys(request.headers).some((name) => name.toLowerCase() === "host") ||
    !URL.canParse(request.url)
  )
    return false;
  const url = new URL(request.url);
  const base = new URL(admitted.base);
  const path = base.pathname.replace(/\/+$/, "");
  return (
    url.protocol === "https:" &&
    url.host === base.host &&
    url.username === "" &&
    url.password === "" &&
    (url.pathname === base.pathname || url.pathname.startsWith(`${path}/`))
  );
};

/**
 * The one HTTP client an OpenAI-compatible provider is reached through, for one admitted address:
 * Effect's Node HTTP client over an agent of its own, closed with the scope, never pooled, whose
 * `lookup` answers only that address. TLS's server name is the admitted name, whatever a request
 * says, and the certificate is checked against it whatever `NODE_TLS_REJECT_UNAUTHORIZED` says. It
 * looks at each request as it is about to be sent, after every caller's own changes to it: one
 * outside `admitted.base`, or carrying a `Host` of its own, is refused as an invalid URL before a
 * socket opens, and every other is asked uncompressed (`Accept-Encoding: identity`), so the bound
 * on an answer is on the bytes the gateway sent.
 */
export const client = (admitted: Admitted) =>
  NodeHttpClient.makeNodeHttp.pipe(
    Effect.provideServiceEffect(
      NodeHttpClient.HttpAgent,
      NodeHttpClient.makeAgent({
        keepAlive: false,
        rejectUnauthorized: true,
        servername: admitted.host,
        lookup: pinned(admitted),
        ...(admitted.ca === undefined ? {} : { ca: [...admitted.ca] })
      })
    ),
    Effect.map((http) =>
      HttpClient.makeWith<never, never, HttpClientError.HttpClientError, never>(
        (prepared) =>
          Effect.flatMap(prepared, (request) =>
            within(admitted, request)
              ? http.execute(HttpClientRequest.setHeader(request, "accept-encoding", "identity"))
              : Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.InvalidUrlError({
                      request,
                      description: `Patchy sends only under ${admitted.base}.`
                    })
                  })
                )
          ),
        Effect.succeed
      )
    )
  );
