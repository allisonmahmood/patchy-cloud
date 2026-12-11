/** Machine context/proposal transport. Human approval is available only on browser pages. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  BadRequest,
  CurrentIdentity,
  NotFound,
  PatchyApi,
  PayloadTooLarge,
  WorkspaceConflict,
  WorkspaceInvalid,
  WorkspaceProposeRequest,
  readBody,
  refuse
} from "@patchy/api";
import { Session } from "@patchy/auth";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";

const decodeRequest = Schema.decodeUnknownEffect(WorkspaceProposeRequest, {
  onExcessProperty: "error"
});
const noStore = { headers: { "cache-control": "private, no-store" } };
const notFound = (error: { readonly message: string }) =>
  Effect.succeed(refuse(NotFound, { ok: false, error: error.message }, noStore.headers));
const invalidRequest = (error: { readonly message: string }) =>
  Effect.succeed(refuse(BadRequest, { ok: false, error: error.message }, noStore.headers));
const failures = {
  WorkspaceAccessDenied: notFound,
  WorkspaceInvalidDesign: (error: WorkspaceDesigns.WorkspaceInvalidDesign) =>
    Effect.succeed(
      refuse(
        WorkspaceInvalid,
        {
          ok: false,
          code: "workspace_invalid_design",
          error: error.message,
          ...(error.issues === undefined ? {} : { issues: error.issues })
        },
        noStore.headers
      )
    ),
  WorkspaceInvalidRequest: invalidRequest,
  WorkspaceStaleRevision: (error: WorkspaceDesigns.WorkspaceStaleRevision) =>
    Effect.succeed(
      refuse(
        WorkspaceConflict,
        {
          ok: false,
          code: "workspace_stale_revision",
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision,
          error: error.message
        },
        noStore.headers
      )
    ),
  WorkspaceRequestConflict: (error: WorkspaceDesigns.WorkspaceRequestConflict) =>
    Effect.succeed(
      refuse(
        WorkspaceConflict,
        {
          ok: false,
          code: "workspace_request_conflict",
          error: error.message
        },
        noStore.headers
      )
    )
};

export const layer = HttpApiBuilder.group(PatchyApi, "workspace", (handlers) =>
  Effect.gen(function* () {
    const designs = yield* WorkspaceDesigns.WorkspaceDesigns;
    const session = yield* Session.Session;
    return handlers
      .handle("workspaceContext", ({ query }) =>
        Effect.gen(function* () {
          const identity = yield* CurrentIdentity;
          const context = yield* designs.context(
            { companyId: identity.company.id, userId: identity.user.id },
            query.proposal
          );
          return HttpServerResponse.jsonUnsafe(context, noStore);
        }).pipe(
          Effect.catchTags({
            WorkspaceAccessDenied: notFound,
            WorkspaceProposalNotFound: notFound
          }),
          Effect.orDie
        )
      )
      .handleRaw("proposeWorkspace", () =>
        Effect.gen(function* () {
          const identity = yield* CurrentIdentity;
          const parsed = yield* readBody(32_768);
          const input = yield* decodeRequest(parsed).pipe(
            Effect.mapError(() => new WorkspaceDesigns.WorkspaceInvalidRequest())
          );
          const proposal = yield* designs.propose(
            { companyId: identity.company.id, userId: identity.user.id },
            input
          );
          const reviewUrl = new URL(
            `/workspace/proposals/${encodeURIComponent(proposal.id)}`,
            session.publicBaseUrl
          ).href;
          return HttpServerResponse.jsonUnsafe({ ok: true, proposal, reviewUrl }, noStore);
        }).pipe(
          Effect.catchTags({
            WorkspaceAccessDenied: failures.WorkspaceAccessDenied,
            WorkspaceInvalidDesign: failures.WorkspaceInvalidDesign,
            WorkspaceInvalidRequest: failures.WorkspaceInvalidRequest,
            WorkspaceStaleRevision: failures.WorkspaceStaleRevision,
            WorkspaceRequestConflict: failures.WorkspaceRequestConflict,
            MalformedBody: invalidRequest,
            BodyTooLarge: () =>
              Effect.succeed(
                refuse(
                  PayloadTooLarge,
                  { ok: false, error: "Request body is too large." },
                  noStore.headers
                )
              )
          }),
          Effect.orDie
        )
      );
  })
);
