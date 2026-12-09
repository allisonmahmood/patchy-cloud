import type { WorkspaceContext } from "@patchy/api/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RequireSession, Session, doorResponse } from "@patchy/auth";
import {
  isWorkspacePath,
  workspacePreviewId,
  workspacePreviewKey,
  type WorkspacePresentation
} from "@patchy/core";
import { readWorkspaceDesign, standardWorkspace } from "@patchy/core/workspace-design";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";

/** Saved compatibility is identical whether reached directly or through a closed review link. */
function savedPresentation(
  saved: WorkspaceContext["saved"],
  terminal?: string
): WorkspacePresentation {
  const design = saved.design === null ? standardWorkspace : readWorkspaceDesign(saved.design);
  if (design === undefined)
    return {
      kind: "fallback",
      design: standardWorkspace,
      revision: saved.revision,
      problem: `${terminal === undefined ? "" : `${terminal} `}Your saved design could not be read. Showing standard Patchy; your design is retained for repair.`
    };
  return {
    kind: "saved",
    design,
    revision: saved.revision,
    ...(terminal === undefined
      ? {}
      : { problem: `${terminal} Showing your current saved workspace.` })
  };
}

/** Only portal page admission reads a personal design; identity and patch serving stay independent. */
export const layer = Layer.effect(
  RequireSession.Workspace,
  Effect.gen(function* () {
    const designs = yield* WorkspaceDesigns.WorkspaceDesigns;
    const session = yield* Session.Session;
    return Effect.fn("WorkspacePresentation.read")(function* (
      viewer: RequireSession.Viewer["Service"],
      requestUrl: string
    ) {
      const url = new URL(requestUrl, session.publicBaseUrl);
      if (!isWorkspacePath(url.pathname)) return undefined;
      const proposalId = workspacePreviewId(url);
      if (url.searchParams.has(workspacePreviewKey) && proposalId === undefined)
        return doorResponse({
          title: "Preview unavailable",
          status: 404,
          body: '<p>This preview is unavailable.</p><p><a href="/workspace">Open your workspace</a></p>'
        });
      return yield* designs
        .context({ companyId: viewer.company.id, userId: viewer.user.id }, proposalId)
        .pipe(
          Effect.map((context): WorkspacePresentation => {
            const proposal = context.proposal;
            if (proposal !== null) {
              if (proposal.status !== "open")
                return savedPresentation(context.saved, `This preview was ${proposal.status}.`);
              const design = readWorkspaceDesign(proposal.design);
              return design === undefined
                ? {
                    kind: "fallback",
                    design: standardWorkspace,
                    revision: context.saved.revision,
                    proposal,
                    problem:
                      "This preview is incompatible with current Patchy. Ask your agent to revise it using the current supported interface."
                  }
                : { kind: "preview", design, revision: context.saved.revision, proposal };
            }
            return savedPresentation(context.saved);
          }),
          Effect.catchTags({
            WorkspaceProposalNotFound: () =>
              Effect.succeed(
                doorResponse({
                  title: "Preview unavailable",
                  status: 404,
                  body: '<p>This preview is unavailable for this account.</p><p><a href="/workspace">Open your workspace</a></p>'
                })
              ),
            WorkspaceAccessDenied: () =>
              Effect.succeed(
                doorResponse({
                  title: "Workspace unavailable",
                  status: 403,
                  body: "<p>Your company access changed. Sign in again to continue.</p>"
                })
              ),
            SqlError: () =>
              Effect.succeed<WorkspacePresentation>({
                kind: "fallback",
                design: standardWorkspace,
                problem:
                  "Your saved workspace is temporarily unavailable. Showing standard controls; retry before applying or restoring."
              })
          })
        );
    });
  })
);
