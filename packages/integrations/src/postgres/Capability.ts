import { runtimeByteLimits } from "@patchy/api";
import type { SdkCapability } from "../Capability.js";
import type * as Facets from "../IntegrationFacets.js";

export const capability = {
  id: "integrations.postgres",
  group: "Integrations",
  name: "Company Postgres reads",
  entrypoints: ["patchy/_generated/server.ts: ctx.connections"],
  runs: "Tier 2 actions; synthetic fixtures in patchy dev",
  limits: `Declare a connected company source. Read-only queries return at most 1,000 rows and ${runtimeByteLimits.resultBytes / 1024 ** 2} MiB, with a 10-second statement timeout and a 15-second service deadline bounded by the action's remaining time. Credentials stay with Patchy and access is checked on each call. Queries and mutations cannot use ctx.connections; Postgres reads are not live-query dependencies.`
} satisfies SdkCapability;

export type Facet = Facets.Satisfies<Facets.Capability, typeof import("./Capability.js")>;
