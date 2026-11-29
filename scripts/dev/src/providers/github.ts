import { GithubConnection } from "@patchy/integrations";
import type { OfflineConnection, Scenario } from "../scenario.js";
import type { Provider, Satisfies } from "./types.js";
export const installationOf = (scenario: Scenario, connection: OfflineConnection) =>
  [...`${scenario.company.handle}/${connection.handle}`].reduce(
    (sum, char) => (sum * 31 + char.charCodeAt(0)) % 9_000_000,
    0
  ) + 1_000_000;

export const saved: Provider<"github">["saved"] = (scenario, connection) => {
  const account = {
    id: installationOf(scenario, connection) + 7,
    login: `${scenario.company.handle}-labs`,
    type: "Organization" as const
  };
  // A repository gone from the installation is marked left from the start, as a mint's
  // reconciliation marks it, and the connection stays connected.
  const repositories = [
    { id: 1, name: "api", private: true },
    { id: 2, name: "web", private: true },
    { id: 3, name: "docs", private: false }
  ].map((item) => ({
    ...item,
    id: account.id * 10 + item.id,
    ...(connection.reason === "left" && item.name === "docs" ? { left: true as const } : {})
  }));
  const installationId = installationOf(scenario, connection);
  return {
    target: {
      integration: "github",
      display: { installationId, account, repositories, successes: 1 }
    },
    credentials: GithubConnection.credentials({
      installationId,
      repositoryIds: repositories.map((item) => item.id)
    }),
    metadata: {
      integration: "github",
      snapshot: {
        version: 1,
        account,
        repositories: repositories.map((item) => ({
          ...item,
          defaultBranch: "main",
          archived: false,
          disabled: false
        }))
      }
    }
  };
};

export type Facet = Satisfies<Provider<"github">, typeof import("./github.js")>;
