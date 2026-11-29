import type { ConnectionDetail } from "@patchy/api";
import type { Cli, Satisfies } from "../../integrationFacets.js";

export const label = "Notion";
export const skill = "patchy-notion";
export const detailLines = (
  connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "notion" }>,
  lines: string[]
): string[] => {
  if (connection.snapshot === null) return [...lines, "Snapshot: unavailable"];
  const snapshot = connection.snapshot;
  return [
    ...lines,
    `Workspace: ${snapshot.workspace.name}`,
    `Access: ${snapshot.access === "write" ? "read and write" : "read"}`,
    `Snapshot revision: ${snapshot.revision}`,
    `Taken at: ${snapshot.takenAt}`,
    snapshot.dataSources.length === 0 ? "Data sources: none shared" : "Data sources:",
    ...snapshot.dataSources.flatMap((source) => [
      `  ${source.key} — ${source.title}`,
      ...source.properties.map((property) => `    ${property.name}: ${property.type}`)
    ])
  ];
};

export type Facet = Satisfies<Cli<"notion">, typeof import("./Cli.js")>;
