/** The maintained composition wire contract. Browser code imports workspace-design. */
import * as Schema from "effect/Schema";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import { readWorkspaceDesign, type WorkspaceDesign as Design } from "./workspaceDesign.js";
export { validateWorkspaceDesign, readWorkspaceDesign } from "./workspaceDesign.js";
export type WorkspaceDesign = Design;
export const WorkspaceDesign = Schema.declare<Design>(
  (input): input is Design => readWorkspaceDesign(input) !== undefined
);

export const WorkspaceRevision = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)
);
export const WorkspaceProposal = Schema.Struct({
  id: Schema.String,
  baseRevision: WorkspaceRevision,
  design: Schema.Unknown,
  status: Schema.Literals(["open", "applied", "discarded"]),
  appliedRevision: Schema.NullOr(WorkspaceRevision)
});
export type WorkspaceProposal = typeof WorkspaceProposal.Type;
export const WorkspaceContext = Schema.Struct({
  saved: Schema.Struct({ revision: WorkspaceRevision, design: Schema.Unknown }),
  proposal: Schema.NullOr(WorkspaceProposal),
  interface: Schema.Struct({
    version: Schema.Literal(1),
    schema: Schema.Unknown,
    destinations: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String }))
  }),
  problems: Schema.Array(
    Schema.Struct({ source: Schema.Literals(["saved", "proposal"]), message: Schema.String })
  )
});
export type WorkspaceContext = typeof WorkspaceContext.Type;
export const WorkspaceProposeRequest = Schema.Struct({
  requestId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/)),
  baseRevision: WorkspaceRevision,
  design: Schema.Unknown
});
export type WorkspaceProposeRequest = typeof WorkspaceProposeRequest.Type;
export const WorkspaceProposed = Schema.Struct({
  ok: Schema.Literal(true),
  proposal: WorkspaceProposal,
  reviewUrl: Schema.String
});

/** Stable machine refusal codes survive decoding, including stale-revision guidance. */
export const WorkspaceConflict = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.String,
  code: Schema.Literals(["workspace_request_conflict", "workspace_stale_revision"]),
  expectedRevision: Schema.optionalKey(WorkspaceRevision),
  actualRevision: Schema.optionalKey(WorkspaceRevision)
}).pipe(HttpApiSchema.status(409));
export const WorkspaceDesignIssue = Schema.Struct({
  path: Schema.String,
  code: Schema.Literals(["value", "contrast", "design"]),
  message: Schema.String
});
export const WorkspaceInvalid = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.String,
  issues: Schema.optionalKey(Schema.Array(WorkspaceDesignIssue)),
  code: Schema.Literal("workspace_invalid_design")
}).pipe(HttpApiSchema.status(400));
