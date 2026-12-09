import { describe, expect, it } from "vitest";
import * as ConnectFrame from "./ConnectFrame.js";
import * as AttioPage from "./attio/Page.js";
import * as ImapPage from "./imap/Page.js";
import * as PidgeonPage from "./pidgeon/Page.js";
import * as PostgresPage from "./postgres/Page.js";
import * as PostHogPage from "./posthog/Page.js";

const pages = [PostgresPage, PostHogPage, AttioPage, PidgeonPage, ImapPage] as const;
const draw = (
  page: (typeof pages)[number],
  options: Partial<Omit<Parameters<typeof ConnectFrame.render>[0], "integration" | "spec">> = {}
) =>
  ConnectFrame.render({
    integration: page.integration,
    spec: page.connect,
    submitted: {},
    back: { label: "Connect an integration", href: "/settings/integrations/connect" },
    ...options
  }).body;
/** Where each part first appears, which must be in task order. */
const inOrder = (html: string, parts: ReadonlyArray<string>) => {
  const at = parts.map((part) => html.indexOf(part));
  expect(at.every((index) => index > -1)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};

describe("the connect frame", () => {
  it("draws every integration in the same order, marking nothing done", () => {
    for (const page of pages) {
      const html = draw(page);
      inOrder(html, [
        '<a class="ph-parent" href="/settings/integrations/connect">',
        `<h1 class="title">Connect ${page.integration.label}</h1>`,
        '<span class="flow-number">1</span>',
        '<span class="flow-number">2</span>',
        "Name it",
        `<label class="field-prefix" for="connection-handle">${page.integration.key}/</label>`,
        "Once connected",
        '<ul class="can">',
        "Guests of those patches too, unless you block guests",
        '<button class="btn btn-primary" type="submit" data-pending="Testing…"><span>Test and connect</span></button>',
        ">Cancel</a>"
      ]);
      expect(html).not.toContain("step-done");
      expect(html).toContain(`action="/settings/integrations/connect/${page.integration.key}"`);
    }
  });

  it("says builders' agents read live only where the integration's dev binding does", () => {
    expect(draw(PostgresPage)).not.toContain("Builders' agents read it while they build");
    for (const page of [PostHogPage, AttioPage, PidgeonPage, ImapPage])
      expect(draw(page)).toContain("Builders' agents read it while they build");
  });

  it("locks nothing and carries no script of its own, Pidgeon's three fields included", () => {
    for (const page of pages) {
      const html = draw(page);
      expect(html).not.toContain("disabled>");
      expect(html).not.toContain("<script");
    }
    inOrder(draw(PidgeonPage), [
      'id="connection-key"',
      'id="connection-address"',
      'id="connection-access"'
    ]);
  });

  it("puts a field's refusal under it in focus, keeping what was typed but never the secret", () => {
    const html = draw(ImapPage, {
      submitted: { host: "mail.example.test", username: "ada", password: "hunter2", handle: "in" },
      notice: {
        message: "The server wasn't found.",
        code: "imap_host_not_found",
        status: 422,
        field: "host"
      }
    });
    expect(html).toMatch(
      /id="connection-host"[^>]*aria-invalid="true"[^>]*value="mail\.example\.test"[^>]*autofocus/
    );
    expect(html).toContain('<p class="field-error" id="connection-host-error">');
    expect(html).toContain('value="ada"');
    expect(html).toContain('value="in"');
    expect(html).not.toContain("hunter2");
    expect(html).not.toContain('class="notice ');
  });

  it("puts any other refusal right above Test and connect, in focus", () => {
    const html = draw(PostgresPage, {
      notice: { message: "The database didn't answer.", code: "source_unavailable", status: 503 }
    });
    inOrder(html, [
      "Once connected",
      '<div tabindex="-1" autofocus>',
      "The database didn",
      "Test and connect"
    ]);
    expect(html.match(/autofocus/g)).toHaveLength(1);
  });

  it("goes back to the page it names, Integrations itself while it lists the integrations", () => {
    const html = draw(AttioPage, {
      back: { label: "Integrations", href: "/settings/integrations" }
    });
    expect(html).toMatch(
      /<a class="ph-parent" href="\/settings\/integrations">.*Integrations<\/a>/
    );
    expect(html).toMatch(/href="\/settings\/integrations">Cancel<\/a>/);
  });

  it("draws an existing integration's connect page byte for byte as main did before its new slots", async () => {
    // Rendered by main's own frame files at 2d414f89 and kept as they came.
    for (const [name, page] of [
      ["attio", AttioPage],
      ["imap", ImapPage],
      ["postgres", PostgresPage]
    ] as const)
      await expect(draw(page)).toMatchFileSnapshot(`./__baseline__/connect-${name}.html`);
  });

  it("leaves out Name it where patches never name it, and says Connect where nothing is tested", () => {
    const spec: ConnectFrame.ConnectSpec = {
      paste: AttioPage.connect.paste,
      once: AttioPage.connect.once,
      checks: false
    };
    const html = ConnectFrame.render({
      integration: AttioPage.integration,
      spec,
      submitted: {},
      back: { label: "Models", href: "/settings/integrations/models" }
    }).body;
    expect(html).not.toContain("Name it");
    expect(html).not.toContain('id="connection-handle"');
    expect(html).not.toContain("Test and connect");
    inOrder(html, [
      "Once connected",
      '<button class="btn btn-primary" type="submit" data-pending="Connecting…"><span>Connect</span></button>',
      ">Cancel</a>"
    ]);
    expect(ConnectFrame.shows(spec)).toStrictEqual(["key"]);
  });

  it("names the handle that was typed, live as it is typed, and lays paired fields on one row", () => {
    const named = (handle: string) =>
      `Patches use it as posthog/<span data-echo="connection-handle" data-fallback="product">${handle}</span>.`;
    expect(draw(PostHogPage, { submitted: { handle: "revenue" } })).toContain(named("revenue"));
    expect(draw(PostHogPage)).toContain(named("product"));
    expect(draw(ImapPage)).toMatch(
      /<div class="field-row">.*id="connection-host".*id="connection-port".*<\/div>/s
    );
    // Scope tables are compact.
    expect(draw(AttioPage)).toContain('<table class="table table-compact"');
  });
});

it("keeps native connect, filter and Cancel navigation inside a preview after a refusal", () => {
  const html = ConnectFrame.render(
    {
      integration: ImapPage.integration,
      spec: ImapPage.connect,
      submitted: { host: "mail.example.test", username: "Ada", handle: "in" },
      notice: { message: "Try again", status: 422 },
      back: { label: "Connect an integration", href: "/settings/integrations/connect" }
    },
    "wsp_connect_preview"
  ).body;
  expect(html).toContain(
    'action="/settings/integrations/connect/imap?workspace-preview=wsp_connect_preview"'
  );
  expect(html).toContain(
    'href="/settings/integrations/connect?workspace-preview=wsp_connect_preview"'
  );
  expect(html).toContain('name="workspace-preview" value="wsp_connect_preview"');
  expect(html).toContain('value="Ada"');
});
