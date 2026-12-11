import {
  validateWorkspaceStyle,
  workspaceStyleSchema,
  type WorkspaceStyle,
  type WorkspaceDesignIssue
} from "./workspaceStyle.js";
export {
  validateWorkspaceStyle,
  workspaceContrast,
  workspaceHover,
  workspaceDanger
} from "./workspaceStyle.js";
export type { WorkspaceStyle, WorkspacePalette, WorkspaceDesignIssue } from "./workspaceStyle.js";
export interface CatalogChoices {
  readonly presentation: "rows" | "grid" | "compact";
  readonly priority: ReadonlyArray<string>;
  readonly sort: "patch" | "opened" | "updated" | "visits";
  readonly direction: "ascending" | "descending";
}

export interface MembershipRule {
  readonly kind: "all" | "tools" | "pages";
  readonly owner?: "viewer" | { readonly userId: string };
}

export interface CatalogSection {
  readonly id: string;
  readonly title: string;
  readonly membership: {
    readonly patchIds: ReadonlyArray<string>;
    readonly rules: ReadonlyArray<MembershipRule>;
  };
  readonly view: CatalogChoices;
}

export type CatalogLayoutRow =
  | { readonly sections: readonly [CatalogSection] }
  | {
      readonly sections: readonly [CatalogSection, CatalogSection];
      readonly widths: "equal" | "wide-left" | "wide-right";
    };

export interface CatalogDesign extends CatalogChoices {
  readonly layout?: ReadonlyArray<CatalogLayoutRow>;
}

/** Supported composition and visuals. Destinations, actions and access checks remain product-owned. */
export interface WorkspaceDesign {
  readonly version: 1;
  readonly navigation: "left" | "right" | "top";
  readonly search: "navigation" | "main";
  readonly settings: "navigation" | "header";
  readonly navigationOrder: ReadonlyArray<string>;
  readonly catalog?: CatalogDesign;
  readonly style?: WorkspaceStyle;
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
    (Object.hasOwn(value, "catalog") && !validCatalog(value.catalog)) ||
    (Object.hasOwn(value, "style") && validateWorkspaceStyle(value.style).kind === "invalid")
  )
    return;
  return {
    version: 1,
    navigation: value.navigation,
    search: value.search,
    settings: value.settings,
    navigationOrder: [...value.navigationOrder],
    ...(value.style === undefined ? {} : { style: structuredClone(value.style as WorkspaceStyle) }),
    ...(value.catalog === undefined
      ? {}
      : {
          catalog: structuredClone(value.catalog as CatalogDesign)
        })
  };
}

const choicesSchema = {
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

function validChoices(input: unknown, withLayout = false): input is CatalogChoices {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  return (
    Object.keys(value).every(
      (key) => Object.hasOwn(choicesSchema.properties, key) || (withLayout && key === "layout")
    ) &&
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

const patchIdsSchema = choicesSchema.properties.priority;
const sectionIdPattern = "^[a-z][a-z0-9-]{0,63}$";
const ruleSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { enum: ["all", "tools", "pages"] },
    owner: {
      anyOf: [
        { const: "viewer" },
        {
          type: "object",
          additionalProperties: false,
          required: ["userId"],
          properties: { userId: { type: "string", minLength: 1, maxLength: 128, pattern: "\\S" } }
        }
      ]
    }
  }
} as const;
const sectionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title", "membership", "view"],
  properties: {
    id: { type: "string", pattern: sectionIdPattern },
    title: { type: "string", minLength: 1, maxLength: 100, pattern: "\\S" },
    membership: {
      description:
        "Union of selected patch IDs and matching rules, deduplicated within each section. Kind and owner within a rule both match. Rules filter current authorized live catalog data.",
      type: "object",
      additionalProperties: false,
      required: ["patchIds", "rules"],
      properties: {
        patchIds: patchIdsSchema,
        rules: { type: "array", maxItems: 20, items: ruleSchema }
      }
    },
    view: choicesSchema
  }
} as const;
const catalogSchema = {
  ...choicesSchema,
  properties: {
    ...choicesSchema.properties,
    layout: {
      description:
        "Ordered responsive rows, each containing one section or two side by side. Section IDs must be unique throughout the design. Phone order follows row then section order. Full catalog remains reachable.",
      type: "array",
      minItems: 1,
      maxItems: 12,
      items: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["sections"],
            properties: {
              sections: { type: "array", minItems: 1, maxItems: 1, items: sectionSchema }
            }
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["sections", "widths"],
            properties: {
              sections: { type: "array", minItems: 2, maxItems: 2, items: sectionSchema },
              widths: { enum: ["equal", "wide-left", "wide-right"] }
            }
          }
        ]
      }
    }
  }
} as const;

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function validRule(input: unknown): input is MembershipRule {
  if (!record(input) || Object.keys(input).some((key) => key !== "kind" && key !== "owner"))
    return false;
  const owner = input.owner;
  return (
    (input.kind === "all" || input.kind === "tools" || input.kind === "pages") &&
    (!Object.hasOwn(input, "owner") ||
      owner === "viewer" ||
      (record(owner) &&
        Object.keys(owner).length === 1 &&
        typeof owner.userId === "string" &&
        owner.userId.trim().length > 0 &&
        owner.userId.length <= 128))
  );
}

function validSection(input: unknown): input is CatalogSection {
  if (
    !record(input) ||
    Object.keys(input).some((key) => !Object.hasOwn(sectionSchema.properties, key))
  )
    return false;
  const membership = input.membership;
  return (
    typeof input.id === "string" &&
    /^[a-z][a-z0-9-]{0,63}$/.test(input.id) &&
    typeof input.title === "string" &&
    input.title.trim().length > 0 &&
    input.title.length <= 100 &&
    validChoices(input.view) &&
    record(membership) &&
    Object.keys(membership).every((key) => key === "patchIds" || key === "rules") &&
    Array.isArray(membership.patchIds) &&
    membership.patchIds.length <= 100 &&
    membership.patchIds.every((id) => typeof id === "string" && /^[a-z0-9]{12}$/.test(id)) &&
    new Set(membership.patchIds).size === membership.patchIds.length &&
    Array.isArray(membership.rules) &&
    membership.rules.length <= 20 &&
    membership.rules.every(validRule)
  );
}

function validCatalog(input: unknown): input is CatalogDesign {
  if (!validChoices(input, true)) return false;
  if (!Object.hasOwn(input, "layout")) return true;
  const layout = (input as CatalogDesign).layout;
  if (!Array.isArray(layout) || layout.length === 0 || layout.length > 12) return false;
  const ids = new Set<string>();
  return layout.every((row: unknown) => {
    if (
      !record(row) ||
      Object.keys(row).some((key) => key !== "sections" && key !== "widths") ||
      !Array.isArray(row.sections) ||
      !row.sections.every(validSection)
    )
      return false;
    if (
      row.sections.length === 1
        ? Object.hasOwn(row, "widths")
        : row.sections.length !== 2 ||
          !["equal", "wide-left", "wide-right"].includes(String(row.widths))
    )
      return false;
    for (const section of row.sections) {
      if (ids.has(section.id)) return false;
      ids.add(section.id);
    }
    return true;
  });
}

/** Description of the supported authoring interface; validation above remains authoritative. */
export const workspaceDesignSchema = {
  type: "object",
  default: standardWorkspace,
  additionalProperties: false,
  required: ["version", "navigation", "search", "settings", "navigationOrder"],
  properties: {
    catalog: catalogSchema,
    style: workspaceStyleSchema,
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

export function validateWorkspaceDesign(
  input: unknown
):
  | { readonly kind: "valid"; readonly design: WorkspaceDesign }
  | { readonly kind: "invalid"; readonly issues: ReadonlyArray<WorkspaceDesignIssue> } {
  const design = readWorkspaceDesign(input);
  if (design !== undefined) return { kind: "valid", design };
  if (record(input) && Object.hasOwn(input, "style")) {
    const result = validateWorkspaceStyle(input.style);
    if (result.kind === "invalid") return result;
  }
  return {
    kind: "invalid",
    issues: [
      {
        path: "design",
        code: "design",
        message: "Provide a complete design matching workspace context's supported schema."
      }
    ]
  };
}
