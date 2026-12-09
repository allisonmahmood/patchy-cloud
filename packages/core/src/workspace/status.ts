import type { AppShell } from "../html.js";
import { escapeAttribute, escapeHtml } from "../escape.js";
import { button, linkButton } from "../ui/controls.js";

/** Approval and recovery retain maintained appearance outside the person's composition. */
export function workspaceStatus(viewer: AppShell["viewer"]): string {
  const view = viewer.workspace;
  if (
    view === undefined ||
    (viewer.workspaceDev === true && view.kind === "saved" && view.revision === 0)
  )
    return "";
  const recovery = '<a class="workspace-recovery" href="/workspace">Workspace</a>';
  if (view.kind === "saved" && view.problem === undefined) return recovery;
  if (view.kind !== "preview")
    return `<aside class="workspace-review" aria-label="Workspace recovery"><p role="status">${escapeHtml(view.problem ?? "Showing standard Patchy.")}</p><a href="/workspace${view.proposal === undefined ? "" : `?proposal=${encodeURIComponent(view.proposal.id)}`}">Repair or restore your workspace</a></aside>`;
  const proposal = view.proposal!;
  const stale = view.revision !== proposal.baseRevision;
  const fields = `<input type="hidden" name="user" value="${escapeAttribute(viewer.user.id)}"><input type="hidden" name="company" value="${escapeAttribute(viewer.company.id)}"><input type="hidden" name="return" value="${escapeAttribute(viewer.page ?? "/")}">`;
  const action = (name: "apply" | "discard", label: string) =>
    `<form method="post" action="/workspace/proposals/${encodeURIComponent(proposal.id)}/${name}">${fields}${button(label, { kind: name === "apply" ? "primary" : "secondary", size: "sm" })}</form>`;
  return `<aside class="workspace-review" aria-label="Workspace preview"><div><strong>Preview</strong><p>${stale ? "Your saved workspace changed. Ask your agent to reconcile this preview before applying." : "Layout changes are not saved. Actions you take here change real data."}</p></div><div class="workspace-review-actions">${linkButton("Request revision", `/workspace?proposal=${encodeURIComponent(proposal.id)}`, { size: "sm" })}${stale ? "" : action("apply", "Apply")}${action("discard", "Discard")}${linkButton("Open saved workspace", "/", { size: "sm", kind: "quiet" })}</div></aside>`;
}
