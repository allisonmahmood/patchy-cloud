import { runtimeByteLimits } from "@patchy/api";
import type { SdkCapability } from "../Capability.js";
import type * as Facets from "../IntegrationFacets.js";
export const capability = {
  id: "integrations.notion",
  group: "Integrations",
  name: "Company Notion reads and writes",
  entrypoints: ["patchy/_generated/server.ts: ctx.connections"],
  runs: "Tier 2 actions. patchy dev reads the real workspace through the instance as the machine key's person and simulates writes",
  limits: `Declare a connected Notion workspace. <data source>.list and get, pages.markdown, search and people.list, typed from the snapshot: list takes eq, contains, range and orderBy by property name, ANDed, option names exact, null for an empty property, select for the properties it returns, and limit 1–100 with Notion's own cursor. Properties resolve by id, so a rename keeps reading; a selected property deleted or retyped fails shape_mismatch naming it, a data source no longer shared fails not_found naming it, and a list past Notion's 10,000th row fails offset_exhausted. get answers null for a row that's missing, unshared or another data source's; markdown keeps Notion's <unknown> tags and its truncated mark; people, relations and mentions Notion cuts at 25 are read whole within the call's deadline: a page whose values take longer ends at the rows read whole, its cursor right after them, so page on while the cursor isn't null; a first row that can't be read whole fails too_large naming the property, so select fewer columns, and rows that moved while a page was read fail source_unavailable, so try again. A Read and write connection adds <data source>.create, update, trash and restore, typed from the snapshot: each sets the properties it names whole, options by id from the snapshot only, and update, trash and restore refuse another data source's row. Writes notify people and run automations as an edit in Notion does, are never retried, and fail unknown_outcome when Notion may have saved one; read before writing again. ${runtimeByteLimits.notionBytes / 1000} KB of arguments, ${runtimeByteLimits.resultBytes / 1024 ** 2} MiB results and a 15-second service deadline bounded by the action's remaining time. Notion's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; Notion reads are not live-query dependencies.`
} satisfies SdkCapability;

export type Facet = Facets.Satisfies<Facets.Capability, typeof import("./Capability.js")>;
