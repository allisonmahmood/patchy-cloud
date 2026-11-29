import { runtimeByteLimits } from "@patchy/api";
import type { SdkCapability } from "../Capability.js";
import type * as Facets from "../IntegrationFacets.js";

export const capability = {
  id: "integrations.posthog",
  group: "Integrations",
  name: "Company PostHog reads",
  entrypoints: ["patchy/_generated/server.ts: ctx.connections"],
  runs: "Tier 2 actions. patchy dev reads the real project through the instance as the machine key's person",
  limits: `Declare a connected company PostHog Cloud project. query({ name, query, values, shape }) runs one named, read-only HogQL query; values are constants for its placeholders. At most 1,000 rows and ${runtimeByteLimits.resultBytes / 1024 ** 2} MiB, ${runtimeByteLimits.posthogBytes / 1024} KiB of arguments and a 15-second service deadline bounded by the action's remaining time. A result PostHog cut short fails too_large; PostHog's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; PostHog reads are not live-query dependencies.`
} satisfies SdkCapability;

export type Facet = Facets.Satisfies<Facets.Capability, typeof import("./Capability.js")>;
