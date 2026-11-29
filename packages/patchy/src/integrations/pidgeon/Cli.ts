import type { ConnectionDetail } from "@patchy/api";
import type { Cli, Satisfies } from "../../integrationFacets.js";

export const label = "Pidgeon";
export const skill = "patchy-pidgeon";
export const detailLines = (
  connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "pidgeon" }>,
  lines: string[]
): string[] => {
  if (connection.snapshot === null) return [...lines, "Snapshot: unavailable"];
  const snapshot = connection.snapshot;
  return [
    ...lines,
    `Address: ${snapshot.address.email}${snapshot.address.displayName === null ? "" : ` (${snapshot.address.displayName})`}`,
    `Access: ${snapshot.access === "send" ? "read and send" : "read"}`,
    ...(snapshot.test ? ["Mode: test · mail stays in Pidgeon"] : []),
    `Labels: ${snapshot.labels.length === 0 ? "none" : snapshot.labels.map((label) => label.name).join(", ")}`,
    `Snapshot revision: ${snapshot.revision}`,
    `Taken at: ${snapshot.takenAt}`
  ];
};

export type Facet = Satisfies<Cli<"pidgeon">, typeof import("./Cli.js")>;
