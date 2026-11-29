import type { ConnectionDetail } from "@patchy/api";
import * as Output from "../../Output.js";
import type { Cli, Satisfies } from "../../integrationFacets.js";

export const label = "Attio";
export const skill = "patchy-attio";
export const detailLines = (
  connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "attio" }>,
  lines: string[]
): string[] => {
  if (connection.snapshot === null) return [...lines, "Snapshot: unavailable"];
  const snapshot = connection.snapshot;
  const attributes = (items: (typeof snapshot.objects)[number]["attributes"]) =>
    items.map(
      (item) =>
        `    ${item.slug}: ${item.type}${item.multiselect ? " multiselect" : ""}${item.targets === undefined ? "" : ` to ${item.targets.map((target) => target.slug).join(", ") || "nothing Patchy reads"}`}${item.optionsSkipped === true ? " options not read" : item.options === undefined ? "" : ` options ${item.options.map((option) => Output.toJson(option)).join(", ")}`}`
    );
  return [
    ...lines,
    `Workspace: ${snapshot.workspace.name} (${snapshot.workspace.slug})`,
    `Snapshot revision: ${snapshot.revision}`,
    `Taken at: ${snapshot.takenAt}`,
    "Objects:",
    ...snapshot.objects.flatMap((object) => [
      `  ${object.slug} (${object.name})`,
      ...attributes(object.attributes)
    ]),
    "Lists:",
    ...snapshot.lists.flatMap((list) => [
      `  ${list.slug} (${list.name}) of ${list.parents.map((parent) => parent.slug).join(", ")}`,
      ...attributes(list.attributes)
    ]),
    ...snapshot.excluded.map(
      (item) =>
        `Excluded ${item.kind} ${item.name}${item.in === undefined ? "" : ` on ${item.in.kind} ${item.in.slug}`}: ${item.reason}`
    )
  ];
};

export type Facet = Satisfies<Cli<"attio">, typeof import("./Cli.js")>;
