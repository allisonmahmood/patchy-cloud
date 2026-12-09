import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  readWorkspaceDesign,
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
