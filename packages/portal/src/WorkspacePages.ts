import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { capBody } from "@patchy/api";
import { Receipt, RequireSession, Session, pageResponse, returnPath } from "@patchy/auth";
import {
  button,
  copyLine,
  copyScriptPath,
  escapeAttribute,
  escapeHtml,
  isWorkspacePath,
  withoutWorkspacePreview,
  workspaceUrl
} from "@patchy/core";
import type * as Layer from "effect/Layer";
import type { PortalServices } from "./shared/handlers.js";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";

const isInvalidDesign = Schema.is(WorkspaceDesigns.WorkspaceInvalidDesign);
const headers = { "cache-control": "private, no-store" };
const message = (title: string, body: string, status = 200) =>
  pageResponse({
    title,
    status,
    body: `${body}<p><a href="/workspace">Your workspace</a> · <a href="/">Open saved workspace</a></p>`
  });
const errors = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  app.pipe(
    Effect.catchTags({
      WorkspaceProposalNotFound: () =>
        Effect.succeed(
          message(
            "Preview unavailable",
            "<p>This preview is unavailable for this account.</p>",
            404
          )
        ),
      WorkspaceAccessDenied: () =>
        Effect.succeed(
          message(
            "Workspace unavailable",
            "<p>Your company access changed. Sign in again to continue.</p>",
            403
          )
        ),
      WorkspaceStaleRevision: () =>
        Effect.gen(function* () {
          const { id } = yield* HttpRouter.params;
          const next =
            id === undefined
              ? "/workspace/restore"
              : `/workspace?proposal=${encodeURIComponent(id)}`;
          return message(
            "Your saved workspace changed",
            `<p>The newer saved workspace takes priority. Nothing was overwritten.</p><p><a href="${escapeAttribute(next)}">${id === undefined ? "Review the latest workspace before restoring" : "Ask your agent to reconcile this preview"}</a></p>`,
            409
          );
        }),
      WorkspaceProposalClosed: () =>
        Effect.succeed(
          message(
            "Preview already closed",
            "<p>This preview was already applied or discarded. Your saved workspace was not changed by this request.</p>",
            409
          )
        ),
      WorkspaceInvalidDesign: (error: unknown) =>
        Effect.succeed(
          message(
            "Design unsupported",
            `<p>${escapeHtml(isInvalidDesign(error) ? error.message : "Read current workspace context and submit a revised proposal.")}</p>`,
            422
          )
        ),
      WorkspaceInvalidRequest: () =>
        Effect.succeed(
          message("Request refused", "<p>Reopen this workspace action and try again.</p>", 400)
        ),
      WorkspaceRevisionExhausted: () =>
        Effect.succeed(
          message(
            "Workspace unavailable",
            "<p>This workspace cannot be changed. Contact Patchy.</p>",
            409
          )
        ),
      WorkspaceRequestConflict: () =>
        Effect.succeed(
          message("Request changed", "<p>Read the latest workspace and try again.</p>", 409)
        ),
      HttpServerError: () =>
        Effect.succeed(message("Request refused", "<p>Check the form and try again.</p>", 400)),
      SessionError: () =>
        Effect.succeed(message("Sign-in unavailable", "<p>Please try again.</p>", 502)),
      SqlError: () =>
        Effect.succeed(
          message(
            "Workspace unavailable",
            "<p>Patchy could not confirm the result. Reopen your workspace before retrying. No successful save or restore is being reported.</p>",
            503
          )
        )
    })
  );

const own = Effect.gen(function* () {
  const viewer = yield* RequireSession.Viewer;
  return {
    viewer,
    actor: { companyId: viewer.company.id, userId: viewer.user.id },
    designs: yield* WorkspaceDesigns.WorkspaceDesigns
  };
});

const home = Effect.gen(function* () {
  const { actor, designs } = yield* own;
  const session = yield* Session.Session;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.url, session.publicBaseUrl);
  const proposalId = url.searchParams.get("proposal") ?? undefined;
  const context = yield* designs.context(actor, proposalId);
  const selected = context.proposal;
  const command = `patchy workspace context${selected === null ? "" : ` --proposal ${selected.id}`} --json`;
  const prompt = `Customize my Patchy workspace on ${session.publicBaseUrl}. Read ${command}. ${selected === null ? "Start from my saved workspace." : "Revise the selected preview and reconcile with my newest saved workspace if needed."} Preserve unrelated choices. Use only the supported design interface; explain unsupported requests. Submit a new proposal using patchy workspace propose and return its review link. Do not apply it for me.`;
  const explanation =
    selected === null
      ? "Describe your change to your own agent and give it this context."
      : `You are revising a fixed preview${selected.status === "open" ? "" : ` that was ${selected.status}`}. Describe the next change to your agent; it will return a new review link.`;
  return pageResponse(
    {
      title: "Customize Patchy with your agent",
      body: `<p>${escapeHtml(explanation)}</p>${copyLine(prompt, "Workspace request", "the workspace request")}<script defer src="${copyScriptPath}"></script><p>Your saved workspace is at revision ${context.saved.revision}. ${selected !== null && selected.baseRevision !== context.saved.revision ? "Your saved workspace changed since this preview; the agent must reconcile it before proposing again." : "Only Apply changes your saved layout."}</p>${context.problems.map((problem) => `<p>${escapeHtml(problem.message)}</p>`).join("")}<p>Preview actions use real company data. Discarding a layout does not undo those actions.</p><p><a href="/workspace/restore">Restore standard Patchy</a> · <a href="/">Open saved workspace</a>${selected === null || selected.status !== "open" ? "" : ` · <a href="${escapeAttribute(workspaceUrl("/", selected.id))}">Return to preview</a>`}</p>`
    },
    session
  );
});

const review = Effect.gen(function* () {
  const { actor, designs } = yield* own;
  const { id = "" } = yield* HttpRouter.params;
  const context = yield* designs.context(actor, id);
  const proposal = context.proposal!;
  return proposal.status === "open"
    ? HttpServerResponse.redirect(workspaceUrl("/", proposal.id), { status: 303, headers })
    : message(
        "Preview closed",
        `<p>This preview was ${escapeHtml(proposal.status)}. Reopening it does not change your saved workspace.</p>`
      );
});

const restorePage = Effect.gen(function* () {
  const { actor, viewer, designs } = yield* own;
  const session = yield* Session.Session;
  const context = yield* designs.context(actor);
  return pageResponse(
    {
      title: "Restore standard Patchy?",
      body: `<p>This replaces your saved layout with standard Patchy and prevents older previews from undoing the restore. It does not undo actions taken in a preview.</p><form method="post" action="/workspace/restore"><input type="hidden" name="revision" value="${context.saved.revision}"><input type="hidden" name="user" value="${escapeAttribute(viewer.user.id)}"><input type="hidden" name="company" value="${escapeAttribute(viewer.company.id)}">${button("Restore standard", { kind: "primary" })}</form><p><a href="/workspace">Cancel</a></p>`
    },
    session
  );
});

const change = (action: "apply" | "discard" | "restore") =>
  Effect.gen(function* () {
    const { actor, viewer, designs } = yield* own;
    const session = yield* Session.Session;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const form = new URLSearchParams(yield* request.text.pipe(capBody(4096)));
    if (form.get("user") !== viewer.user.id || form.get("company") !== viewer.company.id)
      return message(
        "Signed in as someone else",
        "<p>This form was opened by another account. Nothing changed.</p>",
        409
      );
    const { id = "" } = yield* HttpRouter.params;
    let receipt =
      "Preview discarded. Actions taken while reviewing it retain their normal effects.";
    if (action === "restore") {
      const revision = Number(form.get("revision"));
      if (form.get("revision") === null || !Number.isSafeInteger(revision) || revision < 0)
        return message("Request refused", "<p>Reopen Restore standard and try again.</p>", 400);
      yield* designs.restore(actor, revision);
      receipt = "Standard workspace restored.";
    } else if (action === "apply") {
      const applied = yield* designs.apply(actor, id);
      receipt = `Preview approved at revision ${applied.revision}. Showing your latest saved workspace.`;
    } else yield* designs.discard(actor, id);
    const candidate = returnPath(form.get("return"), session.publicBaseUrl) ?? "/";
    const clean = withoutWorkspacePreview(candidate);
    const destination = isWorkspacePath(new URL(clean, session.publicBaseUrl).pathname)
      ? clean
      : "/";
    return Receipt.set(HttpServerResponse.redirect(destination, { status: 303, headers }), {
      userId: viewer.user.id,
      text: receipt,
      publicBaseUrl: session.publicBaseUrl
    });
  });

export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request.From<"Requires", PortalServices | WorkspaceDesigns.WorkspaceDesigns>
> = HttpRouter.use((router) =>
  Effect.gen(function* () {
    yield* router.add("GET", "/workspace", errors(RequireSession.withoutPins(home)));
    yield* router.add("GET", "/workspace/restore", errors(RequireSession.withoutPins(restorePage)));
    yield* router.add(
      "GET",
      "/workspace/proposals/:id",
      errors(RequireSession.withoutPins(review))
    );
    for (const action of ["apply", "discard", "restore"] as const)
      yield* router.add(
        "POST",
        action === "restore" ? "/workspace/restore" : `/workspace/proposals/:id/${action}`,
        errors(RequireSession.sameOrigin(RequireSession.withoutPins(change(action))))
      );
  })
);
