import { runtimeByteLimits } from "@patchy/api";
import type { SdkCapability } from "../Capability.js";
import type * as Facets from "../IntegrationFacets.js";

export const capability = {
  id: "integrations.attio",
  group: "Integrations",
  name: "Company CRM reads on Attio",
  entrypoints: ["patchy/_generated/server.ts: ctx.connections"],
  runs: "Tier 2 actions. patchy dev reads the real workspace through the instance as the machine key's person",
  limits: `Declare a connected Attio workspace, read-only. objects.<slug>.list, get and getMany, lists.<slug>.list and get, and members.list, typed from the snapshot: eq, contains, range and orderBy by attribute slug, option titles exact, null for no value, limit 1–500 with a cursor. Each call checks the workspace's current attributes and fails shape_mismatch naming one that changed. At most 500 ids to getMany, ${runtimeByteLimits.attioBytes / 1024} KiB of arguments, ${runtimeByteLimits.resultBytes / 1024 ** 2} MiB results and a 15-second service deadline bounded by the action's remaining time. Attio's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; Attio reads are not live-query dependencies.`
} satisfies SdkCapability;

export type Facet = Facets.Satisfies<Facets.Capability, typeof import("./Capability.js")>;
