import { midnightStyle } from "../../../test/workspace-styles.js";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type AppShell,
  escapeHtml,
  htmlPage,
  SWITCHER_RELAY_SOURCE,
  switcherRelay,
  switcherTag,
  tellPatchyForm
} from "./html.js";
import { icon } from "./ui/icons.js";
import { changesSince, latestRelease } from "./whatsNew.js";
import { entriesSince, permalink } from "./whatsNewLinks.js";
import { standardWorkspace, type WorkspaceDesign } from "./workspace/design.js";
import { places as maintainedPlaces } from "./places.js";
import { workspaceDesigns, styledDesigns } from "../../../test/workspace-designs.js";

describe("htmlPage app body", () => {
  const viewer = {
    user: { id: "usr_sam", name: "Sam", email: "sam@northwind.example" },
    company: { id: "cmp_northwind", name: "Northwind" },
    whatsNewSeen: latestRelease,
    singleKeyShortcuts: true
  };
  it("scopes personal styles to maintained shell, catalog and associated overlays", () => {
    const app: AppShell = {
      viewer,
      section: "people",
      design: { ...standardWorkspace, style: midnightStyle },
      overlay: '<section class="dialog">Settings</section>'
    };
    const settings = htmlPage({ title: "People", body: "<h1>People</h1>", app });
    expect(settings).toContain('<aside class="app-side" data-workspace-style');
    expect(settings).toContain('<main class="app-page">');
    expect(settings.slice(settings.indexOf("<body>"))).not.toContain("data-workspace-overlay");
    const catalog = htmlPage({
      title: "All patches",
      body: "Catalog",
      app: { ...app, section: "patches", contentStyle: "workspace", overlayStyle: "workspace" }
    });
    expect(catalog).toContain('<main class="app-page" data-workspace-style');
    expect(catalog).toContain("data-workspace-overlay");
    expect(catalog).toContain("--paper:#101820");
    expect(settings).not.toContain(":root {--paper:#101820");
  });
  it("moves Settings and search out of navigation while keeping their real destinations and search route", () => {
    const app = {
      viewer,
      section: "people",
      query: "Sam",
      design: {
        version: 1,
        navigation: "right",
        search: "main",
        settings: "header",
        navigationOrder: ["patches"]
      }
    } as const;
    const html = htmlPage({ title: "People", app, body: "<h1>People</h1>" });
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toContain('data-navigation="right"');
    const side = body.slice(body.indexOf("<aside"), body.indexOf("</aside>"));
    expect(side).not.toContain('role="search"');
    expect(side).not.toContain('href="/settings/people"');
    expect(side.indexOf('data-destination="patches"')).toBeLessThan(
      side.indexOf('data-destination="home"')
    );
    expect(body.match(/role="search"/g)).toHaveLength(1);
    expect(body).toContain('action="/patches" role="search"');
    expect(body).toContain('value="Sam"');
    expect(body).toContain('popovertarget="workspace-settings"');
    expect(body).toContain('href="/settings/people" aria-current="page"');
    for (const href of [
      "/settings/company/teams",
      "/settings/integrations",
      "/settings/agent-access"
    ])
      expect(body).toContain(`href="${href}"`);
    expect(body).toContain('action="/logout"');
  });
  it("keeps one maintained instance through all placements, and leaves unlisted destinations reachable", () => {
    for (const navigation of ["left", "right", "top"] as const)
      for (const search of ["navigation", "main"] as const)
        for (const settings of ["navigation", "header"] as const) {
          const html = htmlPage({
            title: "People",
            body: "",
            app: {
              viewer,
              section: "people",
              design: {
                ...standardWorkspace,
                navigation,
                search,
                settings,
                navigationOrder: ["patches", "future"]
              }
            }
          });
          const body = html.slice(html.indexOf("<body>"));
          expect(body.match(/role="search"/g)).toHaveLength(1);
          expect(body.match(/data-workspace-module="settings"/g)).toHaveLength(1);
          expect(body.match(/id="workspace-settings"/g)).toHaveLength(1);
          expect(
            [...body.matchAll(/data-destination="([^"]+)"/g)].map((match) => match[1])
          ).toEqual(["patches", "home", "agents", "settings"]);
          expect(body).not.toContain("workspace-controls");
        }
  });
  it("uses standard for unreadable designs without rendering unsupported markup or scripts", () => {
    for (const invalid of [
      null,
      {},
      { ...standardWorkspace, version: 2 },
      { ...standardWorkspace, navigation: "bottom" },
      { ...standardWorkspace, navigationOrder: ["home", "home"] },
      { ...standardWorkspace, script: "alert(1)" },
      { ...standardWorkspace, settings: "none" }
    ]) {
      const html = htmlPage({
        title: "Home",
        body: "",
        app: { viewer, section: "home", design: invalid as WorkspaceDesign }
      });
      const body = html.slice(html.indexOf("<body>"));
      expect(body).toContain(
        'data-navigation="left" data-search="navigation" data-settings="navigation"'
      );
      expect(body).not.toContain("alert(1)");
    }
  });
  it("delivers a maintained Settings update through the real renderer to unchanged frozen designs", () => {
    const teams = maintainedPlaces.find((place) => place.section === "settings")!.children[0];
    const original = teams.label;
    const render = (design: WorkspaceDesign) => {
      const html = htmlPage({
        title: "People",
        body: "",
        app: { viewer, section: "people", design }
      });
      return html.slice(html.indexOf("<body>"));
    };
    for (const design of [...workspaceDesigns, ...styledDesigns])
      expect(render(design)).toContain('href="/settings/company/teams">Teams</a>');
    try {
      // Evolve the maintained destination once, rather than editing any layout or rendered DOM.
      Object.assign(teams, { label: "Teams and memberships" });
      for (const design of [...workspaceDesigns, ...styledDesigns]) {
        const body = render(design);
        expect(
          body.match(/href="\/settings\/company\/teams">Teams and memberships<\/a>/g)
        ).toHaveLength(1);
        expect(body.match(/data-workspace-module="settings"/g)).toHaveLength(1);
        expect(body).toContain('href="/settings/people" aria-current="page"');
      }
    } finally {
      Object.assign(teams, { label: original });
    }
  });
  const places = (html: string) =>
    [
      ...html
        .replace(/<div class="app-subnav"[^>]* hidden>[\s\S]*?<\/div>/g, "")
        .matchAll(/<a class="app-place[^"]*" href="([^"]+)"[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]+)/g)
    ].map(([, href, label]) => [href, label]);

  it("keeps the sidebar of places and sign-out outside the page's main content", () => {
    const html = htmlPage({
      title: "Integrations",
      app: { viewer, section: "integrations" },
      body: '<h1 class="page-heading">Integrations</h1>'
    });
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toMatch(/<aside class="app-side">[\s\S]*<\/aside><main\b/);
    expect(body).toContain('<nav class="app-nav" aria-label="Primary">');
    // A Settings page opens Settings, with its pages under it and this one lit.
    expect(places(body)).toEqual([
      ["/", "Home"],
      ["/patches", "All patches"],
      ["/agents", "Your agents"],
      ["/settings/people", "Settings"],
      ["/settings/company/teams", "Teams"],
      ["/settings/people", "People"],
      ["/settings/integrations", "Integrations"],
      ["/settings/agent-access", "Agent access"]
    ]);
    expect(body).toContain('<a class="app-place app-place-open" href="/settings/people">');
    expect(body).toContain(
      '<div class="app-subnav" id="workspace-settings" role="group" aria-label="Settings">'
    );
    expect(body.match(/aria-current="page"/g)).toHaveLength(1);
    expect(body).toContain(
      '<a class="app-place" href="/settings/integrations" aria-current="page">'
    );
    expect(body).toContain('id="account-menu" popover');
    expect(body).toContain("sam@northwind.example");
    expect(body).toMatch(
      /<form method="post" action="\/logout"><button class="menu-item" type="submit"><svg[^>]*>[\s\S]*?<\/svg>Sign out<\/button>/
    );
    expect(body.slice(body.indexOf("<main"))).not.toContain("/logout");
  });

  it("folds Settings away off its pages, and gives every role the same places", () => {
    const html = htmlPage({ title: "Home", app: { viewer, section: "home" }, body: "" });
    const body = html.slice(html.indexOf("<body>"));
    expect(places(body)).toEqual([
      ["/", "Home"],
      ["/patches", "All patches"],
      ["/agents", "Your agents"],
      ["/settings/people", "Settings"]
    ]);
    expect(body).toContain('aria-label="Settings" hidden>');
  });

  it("switches single-key shortcuts from the account menu without script, back to the page", () => {
    const menu = (shell: Partial<typeof viewer> & { page?: string }) => {
      const html = htmlPage({
        title: "Home",
        app: { viewer: { ...viewer, ...shell }, section: "home" },
        body: ""
      });
      return html.slice(html.indexOf('id="account-menu"'), html.indexOf("/logout"));
    };
    // It posts the value it switches to, never a flip, with the page to come back to.
    expect(menu({ page: '/patches?q="a"&tab=tools' })).toContain(
      `<form method="post" action="/api/me/shortcuts"><input type="hidden" name="value" value="off"><input type="hidden" name="return" value="/patches?q=&quot;a&quot;&amp;tab=tools"><button class="menu-item" type="submit" role="switch" aria-checked="true">${icon("keyboard")}Single-key shortcuts<span class="switch" aria-hidden="true"></span></button></form>`
    );
    // A page that can't be opened again, such as a form's answer, lands the switch on Home.
    expect(menu({ singleKeyShortcuts: false })).toContain(
      `<form method="post" action="/api/me/shortcuts"><input type="hidden" name="value" value="on"><button class="menu-item" type="submit" role="switch" aria-checked="false">${icon("keyboard")}Single-key shortcuts<span class="switch" aria-hidden="true"></span></button></form>`
    );
  });

  it("lists the viewer's pins under the places, in the order given, each with its way out", () => {
    const pinned = (shell: Partial<AppShell["viewer"]>) => {
      const html = htmlPage({
        title: "Home",
        app: { viewer: { ...viewer, ...shell }, section: "home" },
        body: ""
      });
      return html.match(/<nav class="app-pins"[\s\S]*?<\/nav>/)?.[0] ?? "";
    };
    // No pins, no section.
    expect(pinned({})).toBe("");
    expect(pinned({ pins: [] })).toBe("");
    const pins = pinned({
      page: "/patches?show=tools",
      pins: [
        {
          id: "pat_2",
          name: "kudos",
          title: 'Kudos <b> & "co"',
          href: "/northwind/kudos",
          tier: 2
        },
        { id: "pat_1", name: "handbook", title: "Handbook", href: "/northwind/handbook", tier: 1 }
      ]
    });
    // A tool wears its monogram and a page its sheet, as everywhere else.
    expect(pins).toMatch(
      /^<nav class="app-pins" aria-labelledby="app-pins-label"><p class="app-pins-label" id="app-pins-label">Pinned<\/p><ul class="app-pin-list"><li class="app-pin"><a class="app-pin-link" href="\/northwind\/kudos"><span class="mono[^"]*" aria-hidden="true">KU<\/span><span class="app-pin-name">Kudos &lt;b&gt; &amp; &quot;co&quot;<\/span><\/a>/
    );
    expect(pins).toContain(
      '<a class="app-pin-link" href="/northwind/handbook"><span class="page-mark" aria-hidden="true"></span><span class="app-pin-name">Handbook</span></a>'
    );
    expect(pins.indexOf("/northwind/kudos")).toBeLessThan(pins.indexOf("/northwind/handbook"));
    // Unpin posts as this person and comes back to the page it was pressed on.
    expect(pins).toContain(
      '<form method="post" action="/patches/pat_1/unpin"><input type="hidden" name="user" value="usr_sam"><input type="hidden" name="return" value="/patches?show=tools"><button class="menu-item" type="submit" aria-label="Unpin patch, Handbook">Unpin patch</button></form>'
    );
  });

  it("searches patches from the sidebar, offers New patch under it, and lights Home on Home", () => {
    const html = htmlPage({ title: "Home", app: { viewer, section: "home" }, body: "<p>Home</p>" });
    const body = html.slice(html.indexOf("<body>"));
    expect(body).toContain('<a class="brand" href="/">');
    expect(body).toMatch(/<a class="app-place" href="\/" aria-current="page"><svg[^>]*>/);
    expect(body).toMatch(/<form class="app-search" method="get" action="\/patches" role="search">/);
    expect(body).toContain('aria-label="Search patches"');
    expect(body).toMatch(
      /<a class="btn btn-sm btn-block" href="\/\?new"><svg[^>]*>[\s\S]*?<\/svg>New patch<\/a>/
    );
    expect(body.indexOf("app-search")).toBeLessThan(body.indexOf("New patch"));
  });

  it("opens the same places and New patch from a Menu button on a phone, with one nav in the markup", () => {
    const html = htmlPage({ title: "Home", app: { viewer, section: "home" }, body: "<p>Home</p>" });
    expect(html).toContain('popovertarget="app-menu">');
    expect(html).toMatch(/<div class="app-menu" id="app-menu" popover><a [^>]*href="\/\?new"/);
    expect(html.match(/<nav /g)).toHaveLength(1);
    expect(html.match(/role="search"/g)).toHaveLength(1);
  });

  it("titles a page by its heading, its place and the company, naming each once", () => {
    const title = (heading: string, section: AppShell["section"]) =>
      htmlPage({ title: heading, app: { viewer, section }, body: "" }).match(
        /<title>([^<]*)<\/title>/
      )?.[1];
    expect(title("Home", "home")).toBe("Home – Northwind");
    expect(title("People", "people")).toBe("People – Northwind");
    expect(title("Kudos", "patches")).toBe("Kudos – All patches – Northwind");
    expect(title("attio/crm", "integrations")).toBe("attio/crm – Integrations – Northwind");
    expect(title("What’s new in Patchy", "whats-new")).toBe("What’s new in Patchy – Northwind");
    // A door has no frame, so its title is its own.
    expect(htmlPage({ title: "Sign in", body: "" })).toContain("<title>Sign in</title>");
  });

  it("leads the page with the viewer's receipt, escaped", () => {
    const html = htmlPage({
      title: "Your agents",
      app: { viewer: { ...viewer, receipt: "Revoked <b>Mac</b>" }, section: "agents" },
      body: "<h1>Your agents</h1>"
    });
    expect(html).toContain(
      '<main class="app-page"><div class="app-workspace-header"></div><div class="app-workspace-search"></div><p class="note note-ok app-receipt" role="status">Revoked &lt;b&gt;Mac&lt;/b&gt;</p><h1>Your agents</h1>'
    );
    const none = htmlPage({ title: "Home", app: { viewer, section: "home" }, body: "" });
    expect(none).not.toContain('class="note note-ok app-receipt"');
  });

  it("escapes viewer and company names without introducing shell markup", () => {
    const html = htmlPage({
      title: "People",
      app: {
        viewer: {
          user: {
            id: 'usr_"><b>',
            name: '<img src=x onerror="alert(1)">',
            email: "<b>x</b>@example.com"
          },
          company: { id: "cmp_'<b>", name: "R&D <script>alert(2)</script>" },
          whatsNewSeen: latestRelease,
          singleKeyShortcuts: true
        },
        section: "people"
      },
      body: "<p>Company details</p>"
    });
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("R&amp;D &lt;script&gt;alert(2)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;@example.com");
    // The switcher's tag names the viewer in attributes, escaped too.
    expect(html).toContain(
      'data-viewer="usr_&quot;&gt;&lt;b&gt;" data-company="cmp_&#39;&lt;b&gt;"'
    );
    expect(
      html
        .replace(switcherRelay, "")
        .replace(/<script defer src="\/~shell\/switcher\.js[^>]*><\/script>/, "")
        .replace('<script defer src="/feedback/tell.js"></script>', "")
    ).not.toMatch(/<(img|script|b)\b/);
    expect(html).toContain('<a class="app-place" href="/settings/people" aria-current="page">');
  });

  it("rings the bell for what shipped since the viewer's marker, and loads its script only then", () => {
    const page = (whatsNewSeen: number) =>
      htmlPage({
        title: "Patches",
        app: {
          viewer: { ...viewer, whatsNewSeen },
          section: "patches"
        },
        body: "<p>Patches</p>"
      });
    const headlines = (html: string) =>
      [
        ...html.matchAll(
          /<li><a class="app-headline" href="([^"]+)"><span class="app-headline-kind">([^<]+)<\/span><span>([^<]*)/g
        )
      ].map(([, href, kind, title]) => [kind, title, href]);
    const unseen = changesSince(0);
    const behind = page(0);
    expect(behind).toContain('class="whats-new-dot"');
    expect(behind).toContain(
      `${unseen.length} ${unseen.length === 1 ? "change" : "changes"} since your last visit`
    );
    // Five headlines at most, the newest first, each its change's permalink; See all changes has
    // the rest. Opening the panel raises the marker, so its links carry the one it was drawn with.
    expect(headlines(behind)).toEqual(
      entriesSince(0)
        .slice(0, 5)
        .map(({ release, n, change }) => [
          change.kind,
          escapeHtml(change.title),
          permalink(release, n, 0)
        ])
    );
    expect(behind).toMatch(/<a class="menu-item" href="\/whats-new\?since=0">See all changes<svg/);
    expect(behind).toContain(`data-through="${latestRelease}"`);
    expect(behind).toContain('<script defer src="/whats-new/bell.js"></script>');

    const caughtUp = page(latestRelease);
    expect(caughtUp).not.toContain('class="whats-new-dot"');
    expect(caughtUp).toContain("You’re all caught up");
    expect(headlines(caughtUp)).toEqual(
      entriesSince(0)
        .slice(0, 5)
        .map(({ release, n, change }) => [
          change.kind,
          escapeHtml(change.title),
          permalink(release, n)
        ])
    );
    expect(caughtUp).toMatch(/<a class="menu-item" href="\/whats-new">See all changes<svg/);
    expect(
      [...caughtUp.replace(switcherRelay, "").matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag)
    ).toEqual([
      expect.stringMatching(/^<script defer src="\/~shell\/switcher\.js\?v=/),
      '<script defer src="/feedback/tell.js">'
    ]);
  });

  it("opens Tell Patchy from the foot, between What's new and the account, in What's new's frame", () => {
    const html = htmlPage({ title: "Home", app: { viewer, section: "home" }, body: "" });
    const foot = html.slice(html.indexOf('<div class="app-foot">'));
    const at = (needle: string) => foot.indexOf(needle);
    expect(at('popovertarget="whats-new"')).toBeLessThan(at('popovertarget="tell-patchy">'));
    expect(at('popovertarget="tell-patchy">')).toBeLessThan(at('popovertarget="account-menu"'));
    // The panel sits outside the menu a narrow window folds away, so a page's own button opens it.
    const menu = html.slice(html.indexOf('id="app-menu"'), html.indexOf('id="tell-patchy"'));
    expect(menu).toContain('<div class="app-foot">');
    expect(html).toContain(
      '<div id="tell-patchy" class="menu app-foot-menu app-tell-patchy" popover role="dialog" aria-labelledby="tell-patchy-heading">'
    );
    expect(html).toContain(
      '<form class="app-tell-form" method="post" action="/feedback" novalidate'
    );
    expect(html).toContain('name="kind" value="request" checked>Request</label>');
    // Its field has no maxlength: it would count UTF-16 units and cut an emoji the store accepts.
    expect(html).toContain(
      '<label class="field-label sr-only" for="tell-patchy-text">What to tell Patchy</label><textarea class="field" id="tell-patchy-text" name="text" rows="4"></textarea>'
    );
    expect(html).toContain('<a class="menu-item" href="/feedback">What you sent<svg');
    // The note for a send it can't confirm waits inert in a template, beside the live slot it goes in.
    expect(html).toContain(
      '<div data-tell="unsure" aria-live="assertive"></div><template data-tell="unsure-note"><div class="notice notice-warning" role="status">'
    );
    expect(html.slice(html.indexOf("<body>"))).not.toContain('role="alert"');
    expect(html).toContain('<script defer src="/feedback/tell.js"></script>');
    // What you sent lights no place: Tell Patchy opens the panel, not the page.
    const sent = htmlPage({
      title: "What you sent",
      app: { viewer, section: "feedback" },
      body: ""
    });
    expect(sent.slice(sent.indexOf("<body>"))).not.toContain('aria-current="page"');
    expect(sent).toContain("<title>What you sent – Northwind</title>");
  });

  it("draws a refused Tell Patchy form with the field's error and the kind as sent, never the text", () => {
    const refused = tellPatchyForm({
      kind: "feedback",
      error: "Your feedback has a GitHub token in it."
    });
    expect(refused).toContain('name="kind" value="feedback" checked>Feedback</label>');
    expect(refused).toContain('aria-invalid="true"');
    expect(refused).toContain(
      '<p class="field-error" id="tell-patchy-text-error">Your feedback has a GitHub token in it.</p>'
    );
    expect(refused).toMatch(/<textarea[^>]* autofocus><\/textarea>/);
  });

  it("loads the switcher on app pages, ahead of the session's scripts, and never on doors", () => {
    const session = '<script defer src="/auth/session.js"></script>';
    const app = htmlPage({
      title: "Home",
      app: { viewer, section: "home" },
      head: session,
      body: ""
    });
    const tag = app.match(
      /<script defer src="\/~shell\/switcher\.js\?v=([0-9a-f]{64})"([^>]*)><\/script>/
    );
    expect(tag?.[2]).toBe(' data-viewer="usr_sam" data-company="cmp_northwind"');
    expect(app.indexOf(tag![0])).toBeLessThan(app.indexOf(session));
    // A notice about one patch names it too, escaped like the viewer.
    expect(
      switcherTag({ userId: "usr_sam", companyId: "cmp_northwind", patchId: 'pat_"<b>' })
    ).toMatch(/ data-company="cmp_northwind" data-patch="pat_&quot;&lt;b&gt;"><\/script>$/);
    expect(htmlPage({ title: "Sign in", head: session, body: "<main></main>" })).not.toContain(
      "/~shell/switcher.js"
    );
  });

  it("admits exactly the relay's text by its hash", () => {
    const text = switcherRelay.slice("<script>".length, -"</script>".length);
    expect(`<script>${text}</script>`).toBe(switcherRelay);
    expect(SWITCHER_RELAY_SOURCE).toBe(
      `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`
    );
  });

  it("puts the switcher relay first in every page's head, doors included", () => {
    for (const html of [
      htmlPage({ title: "Home", app: { viewer, section: "home" }, body: "" }),
      htmlPage({ title: "Sign in", body: "<main></main>" })
    ]) {
      expect(html.split(switcherRelay)).toHaveLength(2);
      expect(html).toMatch(
        /^<!doctype html>\s*<html lang="en">\s*<head>\s*<meta charset="utf-8">\s*<script>/
      );
    }
  });

  it("lights What's new, not a place, on the What's new page", () => {
    const html = htmlPage({ title: "What's new", app: { viewer, section: "whats-new" }, body: "" });
    expect(html).toContain(
      'class="app-place whats-new-bell" popovertarget="whats-new" aria-label="What’s new" aria-current="page"><svg'
    );
    expect(html.slice(html.indexOf("<body>")).match(/aria-current="page"/g)).toHaveLength(1);
  });
});
