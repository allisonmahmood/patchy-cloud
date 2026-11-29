import { runtimeByteLimits } from "@patchy/api";
import type { SdkCapability } from "../Capability.js";
import type * as Facets from "../IntegrationFacets.js";

export const capability = {
  id: "integrations.github",
  group: "Integrations",
  name: "Company repositories' CI and pull requests on GitHub",
  entrypoints: ["patchy/_generated/server.ts: ctx.connections"],
  runs: "Tier 2 actions. patchy dev reads the real repositories through the instance as the machine key's person",
  limits: `Declare a connected GitHub connection, read-only: a set of repositories on one account, each named by its name in the connection. repos.list and get, workflows.list, runs.list (newest first, filtered by branch, sha, workflow, event, status and created), runs.get, runs.jobs (the latest attempt's), jobs.log (the end of a job's log, at most 1 MiB, with truncated when its start was cut), commits.checks, pulls.list, pulls.get (with Patchy's review count, not GitHub's merge rule), pulls.files and pulls.reviews. A repository outside the connection fails not_found before GitHub is asked. Every list answers complete; runs reach GitHub's first 1,000, a pull request's files its first 3,000, lists without a cursor 100; limit 1–100 with a cursor. ${runtimeByteLimits.githubBytes / 1024} KiB of arguments, ${runtimeByteLimits.resultBytes / 1024 ** 2} MiB results and a 15-second service deadline bounded by the action's remaining time. GitHub's own limits fail source_rate_limited and are never retried. Queries and mutations cannot use ctx.connections; GitHub reads are not live-query dependencies.`
} satisfies SdkCapability;

export type Facet = Facets.Satisfies<Facets.Capability, typeof import("./Capability.js")>;
