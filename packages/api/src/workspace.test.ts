import { sectionDesign } from "../../../test/workspace-designs.js";
import { editorialStyle, midnightStyle } from "../../../test/workspace-styles.js";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  readWorkspaceDesign,
  validateWorkspaceDesign,
  WorkspaceDesign,
  WorkspaceProposeRequest,
  WorkspaceRevision
} from "./workspace.js";

it("uses one strict canonical design validator and safe wire revisions", () => {
  const valid: WorkspaceDesign = {
    version: 1,
    navigation: "left",
    search: "navigation",
    settings: "navigation",
    navigationOrder: []
  };
  assert.deepStrictEqual(readWorkspaceDesign(valid), valid);
  assert.isTrue(Schema.is(WorkspaceDesign)(valid));
  for (const invalid of [
    null,
    {},
    { ...valid, version: 2 },
    { ...valid, script: "x" },
    { ...valid, navigationOrder: ["home", "home"] },
    { ...valid, navigationOrder: ["bad id"] },
    { ...valid, navigationOrder: Array(101).fill("home") }
  ]) {
    assert.isUndefined(readWorkspaceDesign(invalid));
    assert.isFalse(Schema.is(WorkspaceDesign)(invalid));
  }
  for (const invalid of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.isFalse(Schema.is(WorkspaceRevision)(invalid));
  assert.isTrue(Schema.is(WorkspaceRevision)(Number.MAX_SAFE_INTEGER));
  assert.isTrue(
    Schema.is(WorkspaceProposeRequest)({
      requestId: "agent-request-1",
      baseRevision: 0,
      design: valid
    })
  );
  assert.isFalse(
    Schema.is(WorkspaceProposeRequest)({ requestId: "short", baseRevision: 0, design: valid })
  );
});

it("accepts personal catalog choices without changing older shell designs", () => {
  const shell = {
    version: 1,
    navigation: "right",
    search: "main",
    settings: "header",
    navigationOrder: ["patches"]
  } as const;
  const catalog = {
    presentation: "grid",
    priority: ["cccccccccccc", "aaaaaaaaaaaa"],
    sort: "opened",
    direction: "ascending"
  } as const;
  assert.deepStrictEqual(readWorkspaceDesign({ ...shell, catalog }), { ...shell, catalog });
  assert.deepStrictEqual(readWorkspaceDesign(shell), shell);
  for (const invalid of [
    { ...catalog, priority: ["aaaaaaaaaaaa", "aaaaaaaaaaaa"] },
    { ...catalog, priority: ["<script>"] },
    { ...catalog, priority: Array.from({ length: 101 }, (_, i) => String(i).padStart(12, "0")) },
    { ...catalog, presentation: "html" },
    { ...catalog, direction: "sideways" },
    { ...catalog, sort: "owner" },
    { ...catalog, script: "alert(1)" },
    { presentation: "grid" },
    null
  ])
    assert.isUndefined(readWorkspaceDesign({ ...shell, catalog: invalid }));
});

it("accepts mixed catalog sections and rejects ambiguous or nested compositions", () => {
  const view = {
    presentation: "grid",
    priority: [],
    sort: "opened",
    direction: "descending"
  } as const;
  const section = {
    id: "daily",
    title: "Daily work",
    membership: {
      patchIds: ["aaaaaaaaaaaa"],
      rules: [{ kind: "tools" as const, owner: "viewer" as const }]
    },
    view
  };
  const design = {
    version: 1 as const,
    navigation: "left" as const,
    search: "main" as const,
    settings: "header" as const,
    navigationOrder: [],
    catalog: { ...view, layout: [{ sections: [section] as const }] }
  };
  assert.deepStrictEqual(readWorkspaceDesign(design), design);
  for (const layout of [
    [{ sections: [section, section], widths: "equal" }],
    [{ sections: [{ ...section, view: { ...view, layout: [] } }] }],
    [
      {
        sections: [
          {
            ...section,
            membership: { patchIds: [], rules: [{ kind: "tools", owner: { userId: "" } }] }
          }
        ]
      }
    ],
    [{ sections: [section, { ...section, id: "pages" }] }],
    [{ sections: [section], script: "x" }],
    []
  ])
    assert.isUndefined(readWorkspaceDesign({ ...design, catalog: { ...view, layout } }));
});

it("preserves authored visual choices alongside mixed composition and refuses unreadable styles", () => {
  assert.deepStrictEqual(readWorkspaceDesign({ ...sectionDesign, style: editorialStyle }), {
    ...sectionDesign,
    style: editorialStyle
  });
  const design = { ...sectionDesign, style: midnightStyle };
  assert.deepStrictEqual(readWorkspaceDesign(design), design);
  assert.isTrue(Schema.is(WorkspaceDesign)(design));
  assert.isUndefined(
    readWorkspaceDesign({
      ...design,
      style: {
        ...midnightStyle,
        colors: { ...midnightStyle.colors, text: "#17232f" }
      }
    })
  );
  assert.isUndefined(
    readWorkspaceDesign({
      ...design,
      style: {
        ...midnightStyle,
        spacing: Infinity
      }
    })
  );
});

it("reports actionable visual bounds and rejects CSS payloads without changing caller-owned designs", () => {
  const good = { ...sectionDesign, style: midnightStyle };
  const before = structuredClone(good);
  for (const style of [
    { ...midnightStyle, spacing: 0.5 },
    { ...midnightStyle, density: "invisible" },
    { ...midnightStyle, typography: { ...midnightStyle.typography, bodySize: 8 } },
    { ...midnightStyle, typography: { ...midnightStyle.typography, lineHeight: Number.NaN } },
    {
      ...midnightStyle,
      typography: { ...midnightStyle.typography, font: "url(https://example.com)" }
    },
    {
      ...midnightStyle,
      colors: { ...midnightStyle.colors, background: "#000;}body{display:none}" }
    },
    {
      ...midnightStyle,
      colors: { ...midnightStyle.colors, accentText: midnightStyle.colors.accent }
    },
    {
      ...midnightStyle,
      colors: { ...midnightStyle.colors, focus: midnightStyle.colors.background }
    },
    null
  ]) {
    const result = validateWorkspaceDesign({ ...good, style });
    assert.strictEqual(result.kind, "invalid");
    if (result.kind === "invalid") {
      assert.isAbove(result.issues.length, 0);
      assert.isTrue(result.issues.every((issue) => issue.path.startsWith("style.")));
    }
  }
  const read = readWorkspaceDesign(good)!;
  assert.notStrictEqual(read.style, midnightStyle);
  assert.deepStrictEqual(good, before);
});

it("refuses a palette whose maintained danger labels lose contrast on hover", () => {
  const colors = {
    background: "#c2c2c2",
    surface: "#c2c2c2",
    recessed: "#c2c2c2",
    heading: "#000000",
    text: "#000000",
    muted: "#000000",
    border: "#000000",
    controlBorder: "#000000",
    accent: "#000000",
    accentText: "#ffffff",
    link: "#000000",
    selection: "#c2c2c2",
    selectionText: "#000000",
    focus: "#000000"
  };
  const result = validateWorkspaceDesign({ ...sectionDesign, style: { ...midnightStyle, colors } });
  assert.strictEqual(result.kind, "invalid");
  if (result.kind === "invalid")
    assert.isTrue(result.issues.some((issue) => issue.message.includes("danger")));
});
