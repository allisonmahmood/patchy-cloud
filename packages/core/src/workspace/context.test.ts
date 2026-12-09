import { describe, expect, it } from "vitest";
import { htmlPage, type AppShell } from "../html.js";
import { standardWorkspace } from "./design.js";
import {
  workspaceFields,
  workspacePreviewId,
  workspaceUrl,
  withoutWorkspacePreview
} from "./context.js";

const viewer: AppShell["viewer"] = {
  user: { id: "person", name: "Ada", email: "ada@example.test" },
  company: { id: "company", name: "Acme" },
  whatsNewSeen: 0,
  singleKeyShortcuts: true
};

describe("portal review context", () => {
  it("keeps the exact preview and ordinary page state through navigation, without spreading it to patch content", () => {
    const href = workspaceUrl("/patches?q=desk&sort=updated&page=2#results", "wsp_one");
    expect(new URL(href, "https://patchy.test").searchParams.get("q")).toBe("desk");
    expect(new URL(href, "https://patchy.test").searchParams.get("workspace-preview")).toBe(
      "wsp_one"
    );
    expect(withoutWorkspacePreview(href)).toBe("/patches?q=desk&sort=updated&page=2#results");
    for (const excluded of [
      "/acme/desk",
      "/api/workspace/context",
      "/assets/copy.js",
      "/workspace/restore",
      "//elsewhere.test/patches",
      "https://elsewhere.test/patches",
      "/\\elsewhere.test/patches"
    ])
      expect(workspaceUrl(excluded, "wsp_one")).toBe(excluded);
    expect(
      workspacePreviewId(
        new URL("https://patchy.test/?workspace-preview=one&workspace-preview=two")
      )
    ).toBeUndefined();
    expect(workspaceFields('a"b')).toContain('value="a&quot;b"');
  });

  it("renders an account snapshot through the maintained controls and makes approval independent of placement", () => {
    const design = {
      ...standardWorkspace,
      navigation: "right" as const,
      search: "main" as const,
      settings: "header" as const,
      navigationOrder: ["patches"]
    };
    const html = htmlPage({
      title: "All patches",
      body: "<h1>Real content</h1>",
      app: {
        viewer: {
          ...viewer,
          workspaceDev: true,
          page: "/patches?workspace-preview=wsp_one",
          workspace: {
            kind: "preview",
            design,
            revision: 0,
            proposal: {
              id: "wsp_one",
              baseRevision: 0,
              design,
              status: "open",
              appliedRevision: null
            }
          }
        },
        section: "patches"
      }
    });
    expect(html).toContain('data-navigation="right"');
    expect(html).not.toContain("${escapeAttribute");
    expect(html).toContain('name="workspace-preview" value="wsp_one"');
    expect(html.match(/<div[^>]+data-workspace-module="settings"/g)).toHaveLength(1);
    expect(html).toContain('action="/workspace/proposals/wsp_one/apply"');
    expect(html).toContain('href="/workspace?proposal=wsp_one"');
    expect(html).not.toContain("data-workspace-dev=");
    expect(html.indexOf('aria-label="Workspace preview"')).toBeLessThan(
      html.indexOf('<div class="app"')
    );
  });

  it("keeps approval and recovery inert behind a product dialog", () => {
    const html = htmlPage({
      title: "Share",
      body: "",
      app: {
        section: "patches",
        overlay: '<dialog open aria-modal="true">Share</dialog>',
        viewer: {
          ...viewer,
          workspace: {
            kind: "preview",
            design: standardWorkspace,
            revision: 0,
            proposal: {
              id: "wsp_one",
              baseRevision: 0,
              design: standardWorkspace,
              status: "open",
              appliedRevision: null
            }
          }
        }
      }
    });
    expect(html).toContain('<div inert><aside class="workspace-review"');
    expect(html).toContain('class="app" data-navigation="left"');
    expect(html).toContain('data-workspace-preview="wsp_one" inert>');
  });

  it("keeps stale preview context for revision while removing approval of an outdated base", () => {
    const html = htmlPage({
      title: "All patches",
      body: "",
      app: {
        section: "patches",
        viewer: {
          ...viewer,
          workspace: {
            kind: "preview",
            design: standardWorkspace,
            revision: 2,
            proposal: {
              id: "wsp_old",
              baseRevision: 1,
              design: standardWorkspace,
              status: "open",
              appliedRevision: null
            }
          }
        }
      }
    });
    expect(html).toContain('href="/workspace?proposal=wsp_old"');
    expect(html).not.toContain("/wsp_old/apply");
    expect(html).toContain("/wsp_old/discard");
    expect(html).toContain("saved workspace changed");
  });
});
