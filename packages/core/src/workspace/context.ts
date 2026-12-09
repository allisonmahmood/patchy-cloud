import type { WorkspaceProposal } from "@patchy/api/workspace";
import type { WorkspaceDesign } from "./design.js";
import { escapeAttribute } from "../escape.js";

export interface WorkspacePresentation {
  readonly kind: "saved" | "preview" | "fallback";
  readonly design: WorkspaceDesign;
  readonly revision?: number;
  readonly proposal?: WorkspaceProposal;
  readonly problem?: string;
}

export const workspacePreviewKey = "workspace-preview";

/** Published addresses, assets, APIs and external destinations never inherit a portal preview. */
export function isWorkspacePath(pathname: string): boolean {
  return (
    (pathname === "/" ||
      /^\/(?:patches|settings|agents|guide|whats-new|feedback|shared)(?:\/|$)/.test(pathname)) &&
    !/\.(?:js|css|zip|tgz)$/.test(pathname)
  );
}

/** One bounded reference, never an identity or an access grant. */
export function workspacePreviewId(url: URL): string | undefined {
  const ids = url.searchParams.getAll(workspacePreviewKey);
  return ids.length === 1 && /^[A-Za-z0-9_-]{1,128}$/.test(ids[0]!) ? ids[0] : undefined;
}

export function workspaceUrl(href: string, proposalId: string | undefined): string {
  if (
    !proposalId ||
    !href.startsWith("/") ||
    href.startsWith("//") ||
    /[\\\u0000-\u0020]/.test(href)
  )
    return href;
  const url = new URL(href, "https://workspace.invalid");
  if (!isWorkspacePath(url.pathname)) return href;
  url.searchParams.set(workspacePreviewKey, proposalId);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function withoutWorkspacePreview(href: string): string {
  const url = new URL(href, "https://workspace.invalid");
  url.searchParams.delete(workspacePreviewKey);
  return `${url.pathname}${url.search}${url.hash}`;
}

export const workspaceFields = (proposalId: string | undefined): string =>
  proposalId === undefined
    ? ""
    : `<input type="hidden" name="${workspacePreviewKey}" value="${escapeAttribute(proposalId)}">`;
