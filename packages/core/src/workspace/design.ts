/** Composition only. Destinations, actions and access checks remain product-owned. */
export interface WorkspaceDesign {
  readonly version: 1;
  readonly navigation: "left" | "right" | "top";
  readonly search: "navigation" | "main";
  readonly settings: "navigation" | "header";
  readonly navigationOrder: ReadonlyArray<string>;
}

export const standardWorkspace: WorkspaceDesign = {
  version: 1,
  navigation: "left",
  search: "navigation",
  settings: "navigation",
  navigationOrder: []
};

/** Both server rendering and local authoring reject unsupported contracts whole. */
export function readWorkspaceDesign(input: unknown): WorkspaceDesign | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).some((key) => !Object.hasOwn(standardWorkspace, key)) ||
    value.version !== 1 ||
    (value.navigation !== "left" && value.navigation !== "right" && value.navigation !== "top") ||
    (value.search !== "navigation" && value.search !== "main") ||
    (value.settings !== "navigation" && value.settings !== "header") ||
    !Array.isArray(value.navigationOrder) ||
    value.navigationOrder.length > 100 ||
    !value.navigationOrder.every(
      (id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(id)
    ) ||
    new Set(value.navigationOrder).size !== value.navigationOrder.length
  )
    return;
  return {
    version: 1,
    navigation: value.navigation,
    search: value.search,
    settings: value.settings,
    navigationOrder: [...value.navigationOrder]
  };
}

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
