import { describe, expect, it } from "vitest";
import type { RequireSession } from "@patchy/auth";
import type { Patches } from "@patchy/patches";
import { renderAgentAside, renderSettings } from "./render.js";
import { renderShareDialog } from "./share.js";

const viewer = (role: "admin" | "member") =>
  ({
    user: { id: "usr_jordan", email: "jordan@brightline.example", name: "Jordan Lee" },
    company: { id: "cmp_brightline", handle: "brightline", name: "Bright & <Co>" },
    role,
    whatsNewSeen: 0,
    singleKeyShortcuts: true
  }) satisfies RequireSession.Viewer["Service"];

const card = (kind: "personal" | "company"): Patches.PortalCard => ({
  patch: {
    id: "personalbrain",
    companyId: "cmp_brightline",
    companyHandle: "brightline",
    name: "personal-brain",
    ownerUserId: "usr_jordan",
    audience: { kind },
    title: "Personal Brain",
    currentVersionId: "version_one",
    repoOrg: null,
    repoName: null,
    createdAt: "2026-12-05T00:00:00Z",
    updatedAt: "2026-12-05T00:00:00Z",
    lifecycleRevision: "1",
    state: "live",
    retiredAt: null,
    retiredBy: null,
    deletedAt: null,
    deletedBy: null,
    purgeAt: null,
    reassignedAt: null,
    reassignedBy: null,
    description: "Private guidance",
    descriptionUpdatedAt: null,
    descriptionUpdatedBy: null,
    lastChangedAt: null,
    lastChangedBy: null,
    disabledAt: null,
    disabledReason: null
  },
  audience: { kind },
  access: { canOpen: true, canManage: true, ownerCanOpen: true },
  owner: { id: "usr_jordan", name: "Jordan Lee", deactivated: false },
  currentVersion: 1,
  tier: 2,
  publishedAt: "2026-12-05T00:00:00Z",
  visits: 0,
  reads: [],
  dependants: [],
  hiddenDependants: [],
  versions: [],
  offSources: [],
  actorNames: { description: null, retired: null, deleted: null, lastChanged: null },
  lastChangedAction: null
});

describe("personal access controls", () => {
  it("shows personal access as read-only while ordinary patches retain sharing controls", () => {
    const render = (kind: "personal" | "company") =>
      renderShareDialog({
        row: card(kind),
        teams: [],
        viewer: viewer("admin"),
        publicBaseUrl: "https://cloud.example",
        back: "/patches",
        guests: [],
        suggestions: [],
        reach: []
      });
    const personal = render("personal");
    expect(personal).toContain("Only you and agents authorized as you");
    expect(personal).toContain("Its audience and owner cannot be changed");
    expect(personal).not.toContain("<form");
    expect(personal).not.toContain("Reassign");
    expect(personal).not.toContain("Change owner");
    const ordinary = render("company");
    expect(ordinary).toContain('name="scope"');
    expect(ordinary).toContain('name="email"');
    expect(ordinary).toContain("Change owner…");
  });

  it("offers View access without reassignment for personal settings", () => {
    const render = (kind: "personal" | "company") =>
      renderSettings({
        card: card(kind),
        viewer: viewer("admin"),
        here: "/patches/personal-brain/settings"
      });
    const personal = render("personal");
    expect(personal).toContain("View access");
    expect(personal).not.toContain("Reassign…");
    expect(personal).not.toContain("Change…");
    const ordinary = render("company");
    expect(ordinary).toContain("Reassign…");
    expect(ordinary).toContain("Change…");
  });
});

describe("renderAgentAside", () => {
  const tools = [
    { name: "findDeals", kind: "read" as const, description: "Search <b>open</b> deals." },
    { name: "moveDeal", kind: "change" as const, description: "Move one deal." }
  ];
  const admins = [
    { id: "usr_allison", name: "Allison <A>" },
    { id: "usr_jordan", name: "Jordan Lee" },
    { id: "usr_priya", name: "Priya Shah" }
  ];

  it("lists each tool with the first clause of what it does, escaped, then the way to use them", () => {
    const html = renderAgentAside({ tools, viewer: viewer("member"), admins: null, apps: [] });
    expect(html).toContain('<h2 class="section-title">Your agent can, as you</h2>');
    expect(html).toContain(
      '<span class="row-name code">findDeals</span><span class="row-desc">Search &lt;b&gt;open&lt;/b&gt; deals</span></div><div class="row-end"><span class="meta">Reads</span>'
    );
    expect(html).toContain('<span class="row-name code">moveDeal</span>');
    expect(html).toContain('<span class="meta">Changes</span>');
    expect(html).toContain('href="/agents/connect">Use with your agent</a>');
  });

  it("says which of the viewer's own apps are connected in place of the way to connect one", () => {
    const html = renderAgentAside({
      tools,
      viewer: viewer("member"),
      admins: null,
      apps: ["Claude <Code>", "Codex", "Claude <Code>"]
    });
    expect(html).toContain(
      '<span class="dot dot-success">Claude &lt;Code&gt; and Codex are connected</span> · <a href="/agents">Your agents</a>'
    );
    expect(html).not.toContain("Use with your agent");
  });

  it("names every admin while access is off, the viewer first as you, and lets an admin turn it on", () => {
    const html = renderAgentAside({ tools, viewer: viewer("admin"), admins, apps: [] });
    expect(html).toContain(
      "Agent access is off at Bright &amp; &lt;Co&gt;, so no agent can use these yet. Only admins can turn it on: you, Allison &lt;A&gt; and Priya Shah."
    );
    expect(html).toContain('href="/settings/agent-access">Turn it on</a>');
    expect(html).not.toContain("Use with your agent");
  });

  it("gives a member the admins' names without the way to turn it on", () => {
    const html = renderAgentAside({
      tools,
      viewer: viewer("member"),
      admins: admins.filter((admin) => admin.id !== "usr_jordan"),
      apps: []
    });
    expect(html).toContain("Only admins can turn it on: Allison &lt;A&gt; and Priya Shah.");
    expect(html).not.toContain("Turn it on</a>");
    expect(html).not.toContain("Use with your agent");
  });
});
