// @effect-diagnostics nodeBuiltinImport:off -- Classify literal IP addresses at the network boundary.
import { BlockList, isIP } from "node:net";
import { isPublicAddress } from "@patchy/core";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

// Only company-supplied integration endpoints may opt in. In particular this does not
// change the public-only rule for MCP client documents or any fixed provider.
const v4 = new BlockList();
v4.addSubnet("10.0.0.0", 8);
v4.addSubnet("172.16.0.0", 12);
v4.addSubnet("192.168.0.0", 16);
v4.addSubnet("100.64.0.0", 10);
const v6 = new BlockList();
v6.addSubnet("fc00::", 7, "ipv6");
const metadata = new BlockList();
metadata.addAddress("fd00:ec2::254", "ipv6");
metadata.addAddress("fd20:ce::254", "ipv6");

export const isPrivate = (address: string) => {
  const family = isIP(address);
  if (family === 4) return address !== "100.100.100.200" && v4.check(address);
  return (
    family === 6 &&
    !address.includes("%") &&
    v6.check(address, "ipv6") &&
    !metadata.check(address, "ipv6")
  );
};

export interface Policy {
  readonly privateAddresses: "allow" | "deny";
  readonly databaseHosts: ReadonlyArray<string>;
}

export const policy = Context.Reference<Policy | undefined>("@patchy/integrations/addresses", {
  defaultValue: () => undefined
});

export const admits = (settings: Policy | undefined, address: string) =>
  isPublicAddress(address) || (settings?.privateAddresses === "allow" && isPrivate(address));

export const hint =
  "Ask the instance operator to set PATCHY_PRIVATE_ADDRESSES=allow to connect to private networks.";

const databaseHost = (secret: Redacted.Redacted<string>) => {
  const url = new URL(Redacted.value(secret));
  const host = url.searchParams.getAll("host").at(-1) || decodeURIComponent(url.hostname);
  return host.replace(/^\[|\]$/g, "").toLowerCase();
};
const DatabaseUrl = Schema.Redacted(Schema.String).check(
  Schema.makeFilter((value) => {
    try {
      return databaseHost(value).length > 0;
    } catch {
      return false;
    }
  })
);

/** Only the self-hosted entrypoint reads this setting. Keep just host names, never the URLs. */
export const selfHosted = Layer.effect(
  policy,
  Effect.gen(function* () {
    const privateAddresses = yield* Config.schema(
      Schema.Literals(["allow", "deny"]),
      "PATCHY_PRIVATE_ADDRESSES"
    ).pipe(Config.withDefault("deny" as const));
    const hosts = new Set<string>();
    for (const name of ["DATABASE_URL", "PATCHY_COMPANY_DB_ADMIN_URL", "PATCHY_COMPANY_DB_URL"]) {
      const host = databaseHost(yield* Config.schema(DatabaseUrl, name));
      if (!host.startsWith("/")) hosts.add(host);
    }
    return { privateAddresses, databaseHosts: [...hosts] };
  })
);
