export { readWorkspaceDesign, standardWorkspace } from "@patchy/api/workspace-design";
export type {
  WorkspaceDesign,
  CatalogDesign,
  CatalogChoices,
  CatalogSection,
  MembershipRule,
  CatalogLayoutRow
} from "@patchy/api/workspace-design";

/** Priority is never an allowlist: new destinations follow in maintained order. */
export function workspaceOrder(
  destinations: ReadonlyArray<string>,
  priority: ReadonlyArray<string>
): ReadonlyArray<string> {
  return [
    ...priority.filter((id) => destinations.includes(id)),
    ...destinations.filter((id) => !priority.includes(id))
  ];
}
