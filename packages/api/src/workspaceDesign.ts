export interface CatalogDesign {
  readonly presentation: "rows" | "grid" | "compact";
  readonly priority: ReadonlyArray<string>;
  readonly sort: "patch" | "opened" | "updated" | "visits";
  readonly direction: "ascending" | "descending";
}

/** Composition only. Destinations, actions and access checks remain product-owned. */
export interface WorkspaceDesign {
  readonly version: 1;
  readonly navigation: "left" | "right" | "top";
  readonly search: "navigation" | "main";
  readonly settings: "navigation" | "header";
  readonly navigationOrder: ReadonlyArray<string>;
  readonly catalog?: CatalogDesign;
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
    Object.keys(value).some((key) => !Object.hasOwn(workspaceDesignSchema.properties, key)) ||
    value.version !== 1 ||
    (value.navigation !== "left" && value.navigation !== "right" && value.navigation !== "top") ||
    (value.search !== "navigation" && value.search !== "main") ||
    (value.settings !== "navigation" && value.settings !== "header") ||
    !Array.isArray(value.navigationOrder) ||
    value.navigationOrder.length > 100 ||
    !value.navigationOrder.every(
      (id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(id)
    ) ||
    new Set(value.navigationOrder).size !== value.navigationOrder.length ||
    (Object.hasOwn(value, "catalog") && !validCatalog(value.catalog))
  )
    return;
  return {
    version: 1,
    navigation: value.navigation,
    search: value.search,
    settings: value.settings,
    navigationOrder: [...value.navigationOrder],
    ...(value.catalog === undefined
      ? {}
      : {
          catalog: {
            ...(value.catalog as CatalogDesign),
            priority: [...(value.catalog as CatalogDesign).priority]
          }
        })
  };
}

const catalogSchema = {
  type: "object",
  additionalProperties: false,
  required: ["presentation", "priority", "sort", "direction"],
  properties: {
    presentation: {
      description:
        "The same maintained catalog information and actions, arranged as rows, tiles or compact records.",
      enum: ["rows", "grid", "compact"]
    },
    priority: {
      description:
        "Up to 100 stable patch IDs in priority order. Only matching authorized records render; unlisted/new patches follow. Separate from pins.",
      type: "array",
      maxItems: 100,
      uniqueItems: true,
      items: { type: "string", pattern: "^[a-z0-9]{12}$" }
    },
    sort: {
      description:
        "Order the remainder: patch is displayed title, opened is your last open (never-opened last), updated is the served version publication time, visits is requests across everyone. Ties use title then unique patch name.",
      enum: ["patch", "opened", "updated", "visits"]
    },
    direction: {
      description:
        "Direction for the selected field. Needs attention and Retired and deleted retain their existing A–Z order. Explicit interactive sorts override personal order without saving. New searches start A–Z; My order restores personal order within matching results.",
      enum: ["ascending", "descending"]
    }
  }
} as const;

function validCatalog(input: unknown): input is CatalogDesign {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  return (
    Object.keys(value).every((key) => Object.hasOwn(catalogSchema.properties, key)) &&
    (value.presentation === "rows" ||
      value.presentation === "grid" ||
      value.presentation === "compact") &&
    (value.sort === "patch" ||
      value.sort === "opened" ||
      value.sort === "updated" ||
      value.sort === "visits") &&
    (value.direction === "ascending" || value.direction === "descending") &&
    Array.isArray(value.priority) &&
    value.priority.length <= 100 &&
    value.priority.every((id) => typeof id === "string" && /^[a-z0-9]{12}$/.test(id)) &&
    new Set(value.priority).size === value.priority.length
  );
}

/** Description of the supported authoring interface; validation above remains authoritative. */
export const workspaceDesignSchema = {
  type: "object",
  default: standardWorkspace,
  additionalProperties: false,
  required: ["version", "navigation", "search", "settings", "navigationOrder"],
  properties: {
    catalog: catalogSchema,
    version: { const: 1 },
    navigation: { enum: ["left", "right", "top"] },
    search: { enum: ["navigation", "main"] },
    settings: { enum: ["navigation", "header"] },
    navigationOrder: {
      type: "array",
      maxItems: 100,
      uniqueItems: true,
      items: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" }
    }
  }
} as const;
