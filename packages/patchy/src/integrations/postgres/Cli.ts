import type { ConnectionDetail } from "@patchy/api";
import * as Output from "../../Output.js";
import type { Cli, Satisfies } from "../../integrationFacets.js";

export const label = "Postgres";
export const skill = "patchy-postgres";
export const detailLines = (
  connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "postgres" }>,
  lines: string[]
): string[] => {
  if (connection.snapshot === null) return [...lines, "Snapshot: unavailable"];
  const snapshot = connection.snapshot;
  lines.push(
    `Schema revision: ${snapshot.revision}`,
    `Taken at: ${snapshot.takenAt}`,
    "Relations:"
  );
  for (const relation of snapshot.relations) {
    lines.push(`  ${relation.schema}.${relation.name} (${relation.kind})`);
    for (const column of relation.columns) {
      lines.push(
        `    ${column.name}: ${column.type.sql}${column.nullable ? " optional" : " required"}`
      );
    }
    if (relation.primaryKey !== null) {
      lines.push(
        `    Primary key: ${relation.primaryKey.name} (${relation.primaryKey.columns.join(", ")})`
      );
    }
    for (const key of relation.foreignKeys) {
      lines.push(
        `    ${key.name} (${key.columns.join(", ")}) ref ${key.target.schema}.${key.target.relation} (${key.target.columns.join(", ")})`
      );
    }
  }
  for (const value of snapshot.enums)
    lines.push(
      `Enum ${value.schema}.${value.name}: ${value.labels.map((label) => Output.toJson(label)).join(", ")}`
    );
  for (const exclusion of snapshot.exclusions) {
    lines.push(
      `Excluded ${exclusion.schema}.${exclusion.relation}${exclusion.column === undefined ? "" : `.${exclusion.column}`}: ${exclusion.reason}`
    );
  }
  return lines;
};

export type Facet = Satisfies<Cli<"postgres">, typeof import("./Cli.js")>;
