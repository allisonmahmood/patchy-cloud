import { editorialStyle, midnightStyle } from "../workspace-styles.js";
import type { BrowserContext, Page } from "@playwright/test";
import type {
  WorkspaceContext,
  WorkspaceDesign,
  WorkspaceProposal
} from "../../packages/api/src/workspace.js";
import { test, expect, prepare } from "./fixtures.js";
import type { Instance } from "./instance.js";
import {
  standardDesign as standard,
  workspaceDesigns as designs,
  catalogDesigns,
  sectionDesign
} from "../workspace-designs.js";

const machineHeaders = {
  authorization: "Bearer patchy-dev-token",
  "content-type": "application/json"
};
const owner = { user: "usr_dev", company: "cmp_dev" };
const preview = (page: Page, id: string) =>
  expect.poll(() => new URL(page.url()).searchParams.get("workspace-preview")).toBe(id);

async function context(instance: Instance, proposal?: string): Promise<WorkspaceContext> {
  const response = await fetch(
    `${instance.origin}/api/workspace/context${proposal ? `?proposal=${encodeURIComponent(proposal)}` : ""}`,
    { headers: machineHeaders }
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

async function propose(
  instance: Instance,
  design: WorkspaceDesign,
  baseRevision = 0,
  requestId = crypto.randomUUID()
): Promise<{ proposal: WorkspaceProposal; reviewUrl: string }> {
  const response = await fetch(`${instance.origin}/api/workspace/proposals`, {
    method: "POST",
    headers: machineHeaders,
    body: JSON.stringify({ requestId, baseRevision, design })
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const result = await response.json();
  expect(new URL(result.reviewUrl).origin).toBe(instance.origin);
  return result;
}

async function post(
  browser: BrowserContext,
  instance: Instance,
  path: string,
  form: Record<string, string> = owner
) {
  return browser.request.post(`${instance.origin}${path}`, {
    headers: { origin: instance.origin },
    form,
    maxRedirects: 0
  });
}

test("agent revisions preserve immutable snapshots and preview navigation; Discard keeps real actions", async ({
  page,
  instance
}) => {
  await instance.publish(
    "company",
    "<!doctype html><title>Desk guide</title><h1>Desk guide</h1>",
    undefined,
    {
      tier: 1,
      tables: {},
      files: {}
    }
  );
  const initial = await context(instance);
  expect(initial.saved).toEqual({ revision: 0, design: null });
  expect(initial.interface.destinations.map((entry) => entry.id)).toContain("patches");
  const requestId = crypto.randomUUID();
  const first = await propose(instance, designs[1]!, 0, requestId);
  expect((await propose(instance, designs[1]!, 0, requestId)).proposal).toEqual(first.proposal);
  await page.goto(first.reviewUrl);
  await preview(page, first.proposal.id);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "right");
  await page.getByRole("link", { name: "Request revision", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/workspace\\?proposal=${first.proposal.id}$`));
  await expect(page.locator('code[aria-label="Workspace request"]')).toContainText(
    new RegExp(`workspace context --proposal ${first.proposal.id} --json`)
  );
  const revised = { ...designs[1]!, navigation: "top" as const };
  const second = await propose(instance, revised);
  expect(second.proposal.id).not.toBe(first.proposal.id);
  expect((await context(instance, first.proposal.id)).proposal?.design).toEqual(designs[1]);
  expect((await context(instance, second.proposal.id)).proposal?.design).toEqual(revised);
  await page.goto(second.reviewUrl);
  await page.getByRole("link", { name: "All patches", exact: true }).click();
  await preview(page, second.proposal.id);
  const search = page.getByRole("searchbox", { name: "Search patches" });
  await search.fill("Desk guide");
  await search.press("Enter");
  await preview(page, second.proposal.id);
  await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("Desk guide");
  await page.getByRole("button", { name: "Actions for Desk guide" }).click();
  await page.getByRole("button", { name: "Pin patch, Desk guide", exact: true }).click();
  await preview(page, second.proposal.id);
  await expect(page.locator(".app-pins").getByRole("link", { name: "Desk guide" })).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator("#workspace-settings").getByRole("link", { name: "Agent access" }).click();
  await preview(page, second.proposal.id);
  await page.locator(".app-account").click();
  await expect(page.getByRole("switch", { name: "Single-key shortcuts" })).toBeVisible();
  await page
    .locator("#account-menu")
    .getByRole("link", { name: "Your agents", exact: true })
    .click();
  await preview(page, second.proposal.id);
  await page.goto(
    `${instance.origin}/patches?q=Desk+guide&workspace-preview=${second.proposal.id}`
  );
  await page.getByRole("button", { name: "Actions for Desk guide" }).last().click();
  await page.getByRole("link", { name: "Share…, Desk guide", exact: true }).click();
  await preview(page, second.proposal.id);
  await page.getByRole("textbox", { name: "Invite a guest" }).fill("dev@patchy.local");
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  await preview(page, second.proposal.id);
  await expect(page.getByRole("textbox", { name: "Invite a guest" })).toHaveValue(
    "dev@patchy.local"
  );
  await expect(page.getByRole("dialog")).toContainText("already at");
  await page.getByRole("dialog").getByRole("link", { name: "Close", exact: true }).last().click();
  await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("Desk guide");
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(page).not.toHaveURL(/workspace-preview=/);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
  await expect(page.locator(".app-pins").getByRole("link", { name: "Desk guide" })).toBeVisible();
  expect((await context(instance, second.proposal.id)).proposal?.status).toBe("discarded");
  expect((await context(instance)).saved).toEqual(initial.saved);
  await page.goBack();
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
});

test("Apply persists the exact proposal across fresh browser contexts and stays personal", async ({
  page,
  browser,
  instance
}) => {
  const styled = { ...designs[1]!, style: midnightStyle };
  const selected = await propose(instance, styled);
  await page.goto(selected.reviewUrl);
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page).not.toHaveURL(/workspace-preview=/);
  expect((await context(instance)).saved).toEqual({ revision: 1, design: styled });
  expect((await context(instance, selected.proposal.id)).proposal).toEqual({
    ...selected.proposal,
    status: "applied",
    appliedRevision: 1
  });
  await page.goBack();
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "right");
  const anotherDevice = await browser.newContext();
  try {
    await prepare(anotherDevice, instance);
    await anotherDevice.addInitScript((design) => {
      localStorage.setItem('patchy:workspace:1:["cmp_dev","usr_dev"]', JSON.stringify(design));
    }, designs[2]);
    const other = await anotherDevice.newPage();
    await other.goto(`${instance.origin}/patches`);
    await expect(other.locator(".app")).toHaveAttribute("data-navigation", "right");
    await expect(other.locator(".app-side")).toHaveCSS("color", "rgb(237, 244, 250)");
    await expect(other.locator('.app-workspace-search [role="search"]')).toHaveCount(1);
    await instance.session(anotherDevice, "colleague");
    await other.reload();
    await expect(other.locator(".app")).toHaveAttribute("data-navigation", "left");
    await expect(other.locator("[data-workspace-style]")).toHaveCount(0);
    expect((await other.goto(selected.reviewUrl))?.status()).toBe(404);
    await instance.session(anotherDevice, "guest");
    expect((await other.goto(selected.reviewUrl))?.status()).toBe(404);
    await instance.session(anotherDevice, "owner");
    await other.goto(`${instance.origin}/settings/people`);
    await expect(other.locator(".app")).toHaveAttribute("data-navigation", "right");
    await other.goto(selected.reviewUrl);
    await expect(other.getByRole("heading", { name: "Preview closed" })).toBeVisible();
    await expect(other.locator("body")).toContainText("was applied");
  } finally {
    await anotherDevice.close();
  }
});

test("competing approval, stale restore, changed accounts and bearer-only requests cannot overwrite a newer save", async ({
  page,
  context: browserContext,
  instance
}) => {
  await page.goto(`${instance.origin}/workspace/restore`);
  await expect(page.locator('input[name="revision"]')).toHaveValue("0");
  const first = await propose(instance, designs[1]!);
  const second = await propose(instance, designs[2]!);
  const results = await Promise.all(
    [first, second].map((entry) =>
      post(browserContext, instance, `/workspace/proposals/${entry.proposal.id}/apply`)
    )
  );
  expect(results.map((result) => result.status()).sort()).toEqual([303, 409]);
  const winner = results[0]!.status() === 303 ? first : second;
  const loser = winner === first ? second : first;
  const saved = (await context(instance)).saved;
  expect(saved).toEqual({ revision: 1, design: winner.proposal.design });
  await page.getByRole("button", { name: "Restore standard", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your saved workspace changed" })).toBeVisible();
  expect((await context(instance)).saved).toEqual(saved);
  await page.goto(loser.reviewUrl);
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Workspace preview" })).toContainText(
    "saved workspace changed"
  );
  await instance.session(browserContext, "colleague");
  const switched = await post(
    browserContext,
    instance,
    `/workspace/proposals/${loser.proposal.id}/discard`
  );
  expect(switched.status()).toBe(409);
  expect(await switched.text()).toContain("Signed in as someone else");
  const foreign = await post(
    browserContext,
    instance,
    `/workspace/proposals/${loser.proposal.id}/apply`,
    {
      user: "usr_colleague",
      company: "cmp_dev"
    }
  );
  expect(foreign.status()).toBe(404);
  const bearer = await fetch(`${instance.origin}/workspace/proposals/${loser.proposal.id}/apply`, {
    method: "POST",
    headers: { ...machineHeaders, origin: instance.origin },
    body: new URLSearchParams(owner),
    redirect: "manual"
  });
  expect(bearer.status).not.toBe(200);
  expect(bearer.status).not.toBe(303);
  await instance.session(browserContext, "owner");
  const crossSite = await browserContext.request.post(`${instance.origin}/workspace/restore`, {
    headers: { origin: "https://other.example" },
    form: { ...owner, revision: "1" },
    maxRedirects: 0
  });
  expect(crossSite.status()).toBe(403);
  expect((await context(instance)).saved).toEqual(saved);
  await page.goto(`${instance.origin}/workspace/restore`);
  await page.getByRole("button", { name: "Restore standard", exact: true }).click();
  expect((await context(instance)).saved).toEqual({ revision: 2, design: null });
  expect(
    (
      await post(browserContext, instance, `/workspace/proposals/${winner.proposal.id}/apply`)
    ).status()
  ).toBe(303);
  expect(
    (
      await post(browserContext, instance, `/workspace/proposals/${loser.proposal.id}/apply`)
    ).status()
  ).toBe(409);
  expect((await context(instance)).saved).toEqual({ revision: 2, design: null });
});

test("incompatible stored designs preserve repair context and independent Restore standard", async ({
  page,
  context: browserContext,
  instance
}) => {
  const selected = await propose(instance, designs[1]!);
  const closed = await propose(instance, designs[2]!);
  expect(
    (
      await post(browserContext, instance, `/workspace/proposals/${closed.proposal.id}/discard`)
    ).status()
  ).toBe(303);
  const unreadable = { version: 999, future: { keep: "original bytes" } };
  await instance.platform.query(
    "UPDATE workspace_designs SET revision = 7, design = $1::jsonb WHERE company_id = 'cmp_dev' AND user_id = 'usr_dev'",
    [JSON.stringify(unreadable)]
  );
  await page.goto(`${instance.origin}/patches`);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
  await expect(page.getByRole("complementary", { name: "Workspace recovery" })).toContainText(
    "could not be read"
  );
  expect((await context(instance)).saved).toEqual({ revision: 7, design: unreadable });
  await page.goto(`${instance.origin}/patches?workspace-preview=${closed.proposal.id}`);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
  await expect(page.getByRole("complementary", { name: "Workspace recovery" })).toContainText(
    "could not be read"
  );
  expect((await context(instance)).saved).toEqual({ revision: 7, design: unreadable });
  await page.getByRole("link", { name: "Repair or restore your workspace" }).click();
  await expect(page.locator("body")).toContainText("revision 7");
  const repaired = await propose(instance, { ...designs[1]!, search: "navigation" }, 7);
  await page.goto(repaired.reviewUrl);
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  expect((await context(instance)).saved).toEqual({
    revision: 8,
    design: repaired.proposal.design
  });
  await instance.platform.query("UPDATE workspace_proposals SET design = $1::jsonb WHERE id = $2", [
    JSON.stringify(unreadable),
    selected.proposal.id
  ]);
  await page.goto(selected.reviewUrl);
  await expect(page.getByRole("complementary", { name: "Workspace recovery" })).toContainText(
    "incompatible"
  );
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await page.goto(`${instance.origin}/workspace/restore`);
  await page.getByRole("button", { name: "Restore standard", exact: true }).click();
  expect((await context(instance)).saved).toEqual({ revision: 9, design: null });
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
});

test("phone keyboard and no-JavaScript forms retain preview context and approval controls", async ({
  browser,
  instance
}) => {
  const selected = await propose(instance, {
    ...standard,
    navigation: "top",
    search: "main",
    settings: "header"
  });
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    javaScriptEnabled: false
  });
  try {
    await prepare(phone, instance);
    const page = await phone.newPage();
    await page.goto(selected.reviewUrl);
    await preview(page, selected.proposal.id);
    await expect(page.getByRole("button", { name: "Apply", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Menu", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("link", { name: "All patches", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/patches\?/);
    await preview(page, selected.proposal.id);
    await expect(page.locator(".app")).toHaveAttribute("data-navigation", "top");
    const search = page.getByRole("searchbox", { name: "Search patches" });
    await search.fill("no script query");
    await search.press("Enter");
    await preview(page, selected.proposal.id);
    await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("no script query");
    await expect(search).toHaveValue("no script query");
    await page.getByRole("button", { name: "Settings", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.locator("#workspace-settings").getByRole("link", { name: "People" }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/settings\/people\?/);
    await preview(page, selected.proposal.id);
    await page.getByRole("button", { name: "Apply", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page).not.toHaveURL(/workspace-preview=/);
    expect((await context(instance)).saved).toEqual({
      revision: 1,
      design: selected.proposal.design
    });
    await page.goto(`${instance.origin}/workspace/restore`);
    await page.getByRole("button", { name: "Restore standard", exact: true }).click();
    expect((await context(instance)).saved).toEqual({ revision: 2, design: null });
  } finally {
    await phone.close();
  }
});

test("catalog combinations retain real controls on desktop and phone by keyboard", async ({
  page,
  instance
}) => {
  await instance.publish(
    "company",
    "<!doctype html><title>Catalog guide</title><h1>Catalog guide</h1>",
    undefined,
    { tier: 1, tables: {}, files: {} }
  );
  await instance.publish(
    "company",
    "<!doctype html><title>Catalog notes</title><h1>Catalog notes</h1>",
    undefined,
    { tier: 1, tables: {}, files: {} }
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const design of catalogDesigns) {
      const selected = await propose(instance, design);
      const url = `${instance.origin}/patches?workspace-preview=${selected.proposal.id}`;
      await page.goto(url);
      const records = page.locator(
        design.catalog!.presentation === "rows" ? 'table[aria-label="Patches"]' : ".catalog"
      );
      await expect(records.getByRole("link", { name: "Catalog guide", exact: true })).toBeVisible();
      await expect(records.getByRole("link", { name: "Catalog notes", exact: true })).toBeVisible();
      const title = records.getByRole("link", { name: "Catalog guide", exact: true });
      await title.focus();
      await expect(title).toBeFocused();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      const menu = records.getByRole("button", { name: "Actions for Catalog guide" });
      await menu.focus();
      await menu.press("Enter");
      await page
        .getByRole("button", { name: "Pin patch, Catalog guide", exact: true })
        .press("Enter");
      await preview(page, selected.proposal.id);
      await expect(page.locator(".app-pins")).toContainText("Catalog guide");
      await records.getByRole("button", { name: "Actions for Catalog guide" }).click();
      await records
        .getByRole("button", { name: "Unpin patch, Catalog guide", exact: true })
        .click();
      await records.getByRole("button", { name: "Actions for Catalog guide" }).click();
      await records
        .getByRole("link", { name: "Share…, Catalog guide", exact: true })
        .press("Enter");
      await expect(page.getByRole("dialog")).toBeVisible();
      await page
        .getByRole("dialog")
        .getByRole("link", { name: "Close", exact: true })
        .last()
        .click();
      await preview(page, selected.proposal.id);
      const ordering = page.locator("summary").filter({ hasText: "Order patches" });
      await ordering.focus();
      await ordering.press("Enter");
      await page
        .getByRole("navigation", { name: "Catalog order" })
        .getByRole("link", { name: "Updated", exact: true })
        .press("Enter");
      expect(new URL(page.url()).searchParams.get("sort")).toBe("updated");
      expect((await context(instance)).saved).toEqual({ revision: 0, design: null });
      expect(
        await page.locator("[id]").evaluateAll((nodes) => {
          const ids = nodes.map((node) => node.id);
          return ids.filter((id, index) => ids.indexOf(id) !== index);
        })
      ).toEqual([]);
      await page.getByRole("button", { name: "Discard", exact: true }).click();
    }
  }
  expect(errors).toEqual([]);
});

test("personal mixed sections preserve shared actions, preview approval and phone keyboard use", async ({
  page,
  instance
}) => {
  await instance.publish(
    "company",
    "<!doctype html><title>Section guide</title><h1>Section guide</h1>",
    undefined,
    { tier: 1, tables: {}, files: {} }
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const selected = await propose(instance, sectionDesign);
  const url = `${instance.origin}/patches?workspace-preview=${selected.proposal.id}`;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(url);
    const daily = page.getByRole("region", { name: "Daily work", exact: true });
    const pages = page.getByRole("region", { name: "Pages", exact: true });
    await expect(daily.getByRole("link", { name: "Section guide", exact: true })).toBeVisible();
    await expect(pages.getByRole("link", { name: "Section guide", exact: true })).toBeVisible();
    expect(
      await page.locator("[id]").evaluateAll((nodes) => {
        const ids = nodes.map((node) => node.id);
        return ids.filter((id, index) => ids.indexOf(id) !== index);
      })
    ).toEqual([]);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    const menu = daily.getByRole("button", { name: "Actions for Section guide" });
    await menu.focus();
    await menu.press("Enter");
    await daily
      .getByRole("button", { name: "Pin patch, Section guide", exact: true })
      .press("Enter");
    await preview(page, selected.proposal.id);
    await pages.getByRole("button", { name: "Actions for Section guide" }).click();
    await expect(
      pages.getByRole("button", { name: "Unpin patch, Section guide", exact: true })
    ).toBeVisible();
    await pages.getByRole("link", { name: "Share…, Section guide", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("dialog").getByRole("link", { name: "Close", exact: true }).last().click();
    await expect(daily).toBeVisible();
    await daily.getByRole("button", { name: "Actions for Section guide" }).click();
    await daily.getByRole("button", { name: "Unpin patch, Section guide", exact: true }).click();
    await daily.locator("summary").filter({ hasText: "Order patches" }).click();
    await daily.getByRole("link", { name: "Updated", exact: true }).click();
    expect(new URL(page.url()).searchParams.get("section.daily.sort")).toBe("updated");
    await page.getByRole("link", { name: "View full catalog", exact: true }).click();
    await expect(page.getByRole("link", { name: "Section guide", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Your arrangement", exact: true }).click();
    await expect(daily).toBeVisible();
    expect(new URL(page.url()).searchParams.get("section.daily.sort")).toBe("updated");
    expect((await context(instance)).saved).toEqual({ revision: 0, design: null });
    await page.screenshot({
      path: test.info().outputPath(`sections-${width}.png`),
      fullPage: true
    });
  }
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.reload();
  await expect(page.getByRole("region", { name: "Daily work", exact: true })).toBeVisible();
  expect((await context(instance)).saved.design).toEqual(sectionDesign);
  await page.goto(`${instance.origin}/workspace/restore`);
  await page.getByRole("button", { name: "Restore standard", exact: true }).click();
  await page.goto(`${instance.origin}/patches`);
  await expect(page.getByRole("region", { name: "Daily work", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const [direction, style] of [
  ["editorial", editorialStyle],
  ["midnight", midnightStyle]
] as const) {
  test(`personal ${direction} styling scopes real controls and survives composition revisions`, async ({
    page,
    instance
  }) => {
    await instance.publish(
      "company",
      "<!doctype html><title>Styled guide</title><h1>Styled guide</h1>",
      undefined,
      { tier: 1, tables: {}, files: {} }
    );
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const design = { ...sectionDesign, style };
    const selected = await propose(instance, design);
    const url = `${instance.origin}/patches?workspace-preview=${selected.proposal.id}`;
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(url);
      const main = page.locator("main.app-page");
      await expect(main).toHaveCSS(
        "background-color",
        direction === "midnight" ? "rgb(16, 24, 32)" : "rgb(255, 253, 244)"
      );
      await expect(main).toHaveCSS("font-size", `${style.typography.bodySize}px`);
      const review = page.getByRole("complementary", { name: "Workspace preview" });
      await expect(review).toHaveCSS("font-size", "14px");
      const daily = page.getByRole("region", { name: "Daily work", exact: true });
      const menu = daily.getByRole("button", { name: "Actions for Styled guide" });
      await menu.focus();
      await menu.press("Enter");
      await expect(
        daily.getByRole("button", { name: "Pin patch, Styled guide", exact: true })
      ).toBeVisible();
      await daily
        .getByRole("button", { name: "Pin patch, Styled guide", exact: true })
        .press("Enter");
      await daily.getByRole("button", { name: "Actions for Styled guide" }).click();
      await daily.getByRole("link", { name: "Share…, Styled guide", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveCSS(
        "background-color",
        direction === "midnight" ? "rgb(23, 35, 47)" : "rgb(255, 254, 250)"
      );
      await dialog.getByRole("link", { name: "Close", exact: true }).last().click();
      await daily.getByRole("button", { name: "Actions for Styled guide" }).click();
      await daily.getByRole("button", { name: "Unpin patch, Styled guide", exact: true }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
      await page.screenshot({
        path: test.info().outputPath(`style-${direction}-${width}.png`),
        fullPage: true
      });
    }
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    expect((await context(instance)).saved.design).toEqual(design);
    const moved = { ...design, navigation: "top" as const, search: "navigation" as const };
    const revision = await propose(instance, moved, 1);
    await page.goto(`${instance.origin}/patches?workspace-preview=${revision.proposal.id}`);
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await page.reload();
    expect((await context(instance)).saved.design).toEqual(moved);
    await page.goto(`${instance.origin}/settings/people`);
    await expect(page.locator("main.app-page")).not.toHaveAttribute("data-workspace-style");
    await expect(page.locator("main.app-page")).toHaveCSS("font-size", "14px");
    await expect(page.locator(".app-side")).toHaveAttribute("data-workspace-style", "");
    const onlyStyle = {
      ...moved,
      style: direction === "midnight" ? editorialStyle : midnightStyle
    };
    const restyled = await propose(instance, onlyStyle, 2);
    await page.goto(`${instance.origin}/patches?workspace-preview=${restyled.proposal.id}`);
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    expect((await context(instance)).saved.design).toEqual(onlyStyle);
    await page.goto(`${instance.origin}/workspace/restore`);
    await page.getByRole("button", { name: "Restore standard", exact: true }).click();
    await page.goto(`${instance.origin}/patches`);
    await expect(page.locator("[data-workspace-style]")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("styled Share remains operable without JavaScript on a touch phone", async ({
  browser,
  instance
}) => {
  await instance.publish(
    "company",
    "<!doctype html><title>Touch guide</title><h1>Touch guide</h1>",
    undefined,
    { tier: 1, tables: {}, files: {} }
  );
  const selected = await propose(instance, { ...sectionDesign, style: midnightStyle });
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    javaScriptEnabled: false
  });
  try {
    await prepare(phone, instance);
    const page = await phone.newPage();
    await page.goto(`${instance.origin}/patches?workspace-preview=${selected.proposal.id}`);
    const search = page.getByRole("searchbox", { name: "Search patches" });
    await expect(search).toHaveCSS("font-size", "16px");
    expect(
      await page
        .locator(".app-workspace-search .field-group")
        .evaluate((node) => node.getBoundingClientRect().height)
    ).toBeGreaterThanOrEqual(44);
    const daily = page.getByRole("region", { name: "Daily work", exact: true });
    await daily.getByRole("button", { name: "Actions for Touch guide" }).click();
    await daily.getByRole("link", { name: "Share…, Touch guide", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.locator(".modal-scrim")).not.toBeVisible();
    await page.getByRole("dialog").getByRole("link", { name: "Close", exact: true }).last().click();
    await expect(daily).toBeVisible();
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    expect((await context(instance)).saved).toEqual({ revision: 0, design: null });
  } finally {
    await phone.close();
  }
});
