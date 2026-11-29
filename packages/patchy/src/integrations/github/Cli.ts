import type { ConnectionDetail } from "@patchy/api";
import type { Cli, Satisfies } from "../../integrationFacets.js";

export const label = "GitHub";
export const skill = "patchy-github";
export const detailLines = (
  connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "github" }>,
  lines: string[]
): string[] => {
  if (connection.snapshot === null) return [...lines, "Snapshot: unavailable"];
  const snapshot = connection.snapshot;
  return [
    ...lines,
    `Account: ${snapshot.account.login} (${snapshot.account.type === "User" ? "personal account" : "organization"})`,
    `Snapshot revision: ${snapshot.revision}`,
    `Taken at: ${snapshot.takenAt}`,
    "Repositories:",
    ...snapshot.repositories.map(
      (repository) =>
        `  ${repository.name}  ${repository.private ? "private" : "public"}, default branch ${repository.defaultBranch || "unknown"}${repository.archived ? ", archived" : ""}${repository.left === true ? ", left the installation" : ""}`
    )
  ];
};

export type Facet = Satisfies<Cli<"github">, typeof import("./Cli.js")>;
