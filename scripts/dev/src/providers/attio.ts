import type { ConnectionStore } from "@patchy/integrations";
import { AttioSource } from "@patchy/integrations";
import type { OfflineConnection, Scenario } from "../scenario.js";
import type { Provider, Saved, Satisfies } from "./types.js";
type SnapshotOf<I extends ConnectionStore.Metadata["integration"]> = Extract<
  ConnectionStore.Metadata,
  { readonly integration: I }
>["snapshot"];
type Attribute = SnapshotOf<"attio">["objects"][number]["attributes"][number];
const attribute = (slug: string, title: string, type: Attribute["type"]): Attribute => ({
  id: `att-${slug}`,
  slug,
  title,
  type,
  multiselect: false
});

export const saved = (
  scenario: Scenario,
  connection: OfflineConnection,
  secret: string
): Saved<"attio"> => {
  const workspace = {
    id: `wks_env_${scenario.company.handle}`,
    name: scenario.company.name,
    slug: scenario.company.handle
  };
  const scopes = [...AttioSource.requiredScopes];
  return {
    target: {
      integration: "attio",
      display: { workspace, keyHint: `…${secret.slice(-4)}`, scopes }
    },
    credentials: AttioSource.credentials({ key: secret, workspaceId: workspace.id }),
    metadata: {
      integration: "attio",
      snapshot: {
        version: 1,
        workspace,
        scopes,
        objects: [
          {
            id: "obj-companies",
            slug: "companies",
            name: "Companies",
            attributes: [attribute("name", "Name", "text"), attribute("domains", "Domains", "text")]
          },
          {
            id: "obj-people",
            slug: "people",
            name: "People",
            attributes: [
              attribute("name", "Name", "text"),
              attribute("email_addresses", "Email addresses", "email-address")
            ]
          },
          {
            id: "obj-deals",
            slug: "deals",
            name: "Deals",
            attributes: [
              attribute("name", "Deal name", "text"),
              attribute("stage", "Stage", "status"),
              attribute("value", "Value", "currency"),
              attribute("close_date", "Close date", "date")
            ]
          }
        ],
        lists: [
          {
            id: "lst-pipeline",
            slug: "pipeline",
            name: "Pipeline",
            parents: [{ id: "obj-deals", slug: "deals" }],
            attributes: [attribute("owner_note", "Owner's note", "text")]
          }
        ],
        excluded: []
      }
    }
  };
};

export type Facet = Satisfies<Provider<"attio">, typeof import("./attio.js")>;
