import { editorialStyle, midnightStyle } from "./workspace-styles.js";
import type { WorkspaceDesign } from "../packages/core/src/workspace/design.js";

export const standardDesign: WorkspaceDesign = {
  version: 1,
  navigation: "left",
  search: "navigation",
  settings: "navigation",
  navigationOrder: []
};

/** Frozen in c34d0f89 before selecting the maintained Settings update. Shared input data
 * lets the renderer and browser exercise exactly the same arrangements across that update. */
export const workspaceDesigns: ReadonlyArray<WorkspaceDesign> = [
  standardDesign,
  {
    ...standardDesign,
    navigation: "right",
    search: "main",
    settings: "header",
    navigationOrder: ["patches"]
  },
  {
    ...standardDesign,
    navigation: "top",
    settings: "header",
    navigationOrder: ["agents", "patches"]
  }
];

/** Representative catalog designs, frozen before exercising new maintained action markup.
 * Kept separate so the original shell compatibility cases remain unchanged. */
export const catalogDesigns: ReadonlyArray<WorkspaceDesign> = [
  {
    ...standardDesign,
    catalog: { presentation: "rows", priority: [], sort: "opened", direction: "ascending" }
  },
  {
    ...workspaceDesigns[1]!,
    catalog: { presentation: "grid", priority: [], sort: "visits", direction: "descending" }
  },
  {
    ...workspaceDesigns[2]!,
    search: "main",
    catalog: { presentation: "compact", priority: [], sort: "patch", direction: "descending" }
  }
];

/** Mixed composition frozen before the section action and compatibility checks. */
export const sectionDesign: WorkspaceDesign = {
  ...workspaceDesigns[1]!,
  catalog: {
    presentation: "rows",
    priority: [],
    sort: "patch",
    direction: "ascending",
    layout: [
      {
        sections: [
          {
            id: "daily",
            title: "Daily work",
            membership: { patchIds: ["aaaaaaaaaaaa"], rules: [{ kind: "all", owner: "viewer" }] },
            view: { presentation: "grid", priority: [], sort: "opened", direction: "descending" }
          }
        ]
      },
      {
        widths: "wide-left",
        sections: [
          {
            id: "tools",
            title: "My tools",
            membership: { patchIds: [], rules: [{ kind: "tools", owner: "viewer" }] },
            view: { presentation: "rows", priority: [], sort: "opened", direction: "descending" }
          },
          {
            id: "pages",
            title: "Pages",
            membership: { patchIds: [], rules: [{ kind: "pages" }] },
            view: { presentation: "compact", priority: [], sort: "patch", direction: "ascending" }
          }
        ]
      }
    ]
  }
};

/** Styled compositions frozen before the shared Settings update is exercised. */
export const styledDesigns: ReadonlyArray<WorkspaceDesign> = [
  { ...sectionDesign, style: editorialStyle },
  { ...sectionDesign, navigation: "top", style: midnightStyle }
];
