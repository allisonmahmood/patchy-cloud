import { runtimeByteLimits } from "@patchy/api";
import type { SdkCapability } from "../Capability.js";
import type * as Facets from "../IntegrationFacets.js";

export const capability = {
  id: "integrations.pidgeon",
  group: "Integrations",
  name: "Company email on Pidgeon",
  entrypoints: ["patchy/_generated/server.ts: ctx.connections"],
  runs: "Tier 2 actions. patchy dev reads the real address through the instance as the machine key's person and simulates every write, sending nothing",
  limits: `Declare a connected company inbox. Reads list conversations, read a thread a page at a time with nextCursor, search by words and list labels; message text is plain, cleaned by Pidgeon's firewall, with its verdict, and attachments are names, types and sizes only. With send access, reply, send and triage: Patchy sends each idempotencyKey's email at most once, a send answers sent or held, and each connection has a daily send budget, which its context names. ${runtimeByteLimits.pidgeonBytes / 1024 ** 2} MiB of arguments, ${runtimeByteLimits.resultBytes / 1024 ** 2} MiB results and a 15-second service deadline bounded by the action's remaining time. Queries and mutations cannot use ctx.connections; Pidgeon reads are not live-query dependencies.`
} satisfies SdkCapability;

export type Facet = Facets.Satisfies<Facets.Capability, typeof import("./Capability.js")>;
