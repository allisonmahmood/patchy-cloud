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
