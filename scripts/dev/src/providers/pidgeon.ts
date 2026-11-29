import { PidgeonSource } from "@patchy/integrations";
import type { OfflineConnection, Scenario } from "../scenario.js";
import type { Provider, Saved, Satisfies } from "./types.js";
export const saved = (
  scenario: Scenario,
  connection: OfflineConnection,
  secret: string
): Saved<"pidgeon"> => {
  const { handle } = connection;
  const domain = `${scenario.company.handle}.example`;

  const test = connection.test === true;
  const email = `${handle}@${domain}`;
  const inboxId = `inb_env_${handle}`;
  return {
    target: { integration: "pidgeon", display: { email, inboxId, access: "send", test } },
    credentials: PidgeonSource.credentials({
      inboxId,
      key: `pgn_${test ? "test_" : ""}${secret}`
    }),
    metadata: {
      integration: "pidgeon",
      snapshot: {
        version: 2,
        address: { email, displayName: scenario.company.name },
        access: "send",
        test,
        labels: [
          { id: "lbl-new", name: "New client", colour: "green" },
          { id: "lbl-billing", name: "Billing", colour: "amber" }
        ]
      }
    }
  };
};

export type Facet = Satisfies<Provider<"pidgeon">, typeof import("./pidgeon.js")>;
