import { PostHogSource } from "@patchy/integrations";
import type { OfflineConnection, Scenario } from "../scenario.js";
import type { Provider, Saved, Satisfies } from "./types.js";
export const saved = (
  scenario: Scenario,
  connection: OfflineConnection,
  secret: string
): Saved<"posthog"> => {
  const { handle } = connection;

  const apiKey = `phx_${secret}`;
  const projectId = 40_000 + handle.length;
  return {
    target: {
      integration: "posthog",
      display: { region: "eu", projectId, keyHint: `phx_…${apiKey.slice(-4)}` }
    },
    credentials: PostHogSource.credentials({ region: "eu", projectId, apiKey }),
    metadata: {
      integration: "posthog",
      snapshot: {
        version: 1,
        events: [
          { name: "$pageview" },
          { name: "enquiry_sent", description: "Someone sent the contact form" },
          { name: "case_study_opened" }
        ],
        eventProperties: [
          { name: "$current_url", type: "String" },
          { name: "case_study", type: "String" }
        ],
        personProperties: [
          { name: "email", type: "String" },
          { name: "company", type: "String" }
        ]
      }
    }
  };
};

export type Facet = Satisfies<Provider<"posthog">, typeof import("./posthog.js")>;
