import type { ConnectionDetail } from "@patchy/api";

/** What `patchy list connections` says about a connection, after its shared `lines`. */
export const detailLines = (
  connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "posthog" }>,
  lines: string[]
): string[] => {
  if (connection.snapshot === null) return [...lines, "Snapshot: unavailable"];
  const snapshot = connection.snapshot;
  const described = (description: string | undefined) =>
    description === undefined ? "" : `  ${description.split(/\r?\n/, 1)[0]}`;
  const properties = (title: string, items: typeof snapshot.eventProperties) => [
    `${title}:`,
    ...items.map(
      (item) =>
        `  ${item.name}${item.type === null ? "" : ` (${item.type})`}${described(item.description)}`
    )
  ];
  return [
    ...lines,
    `Events revision: ${snapshot.revision}`,
    `Taken at: ${snapshot.takenAt}`,
    "Events:",
    ...snapshot.events.map((event) => `  ${event.name}${described(event.description)}`),
    ...properties("Event properties", snapshot.eventProperties),
    ...properties("Person properties", snapshot.personProperties)
  ];
};
