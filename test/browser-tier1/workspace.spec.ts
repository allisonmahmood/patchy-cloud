import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.js";
import type { WorkspaceDesign } from "../../packages/core/src/workspace/design.js";

test.use({ serverEnvironment: { PATCHY_DEV_PERSONAS_SECRET: "workspace-preview" } });

const standard: WorkspaceDesign = {
  version: 1,
  navigation: "left",
  search: "navigation",
  settings: "navigation",
  navigationOrder: []
};
// Frozen before the maintained-control evolution exercised below. These are input data,
// independent of the renderer, and remain release compatibility cases.
const designs: ReadonlyArray<WorkspaceDesign> = [
  standard,
  {
    ...standard,
    navigation: "right",
    search: "main",
    settings: "header",
    navigationOrder: ["patches"]
  },
  { ...standard, navigation: "top", settings: "header", navigationOrder: ["agents", "patches"] }
];
const arrange = (page: Page, design: unknown) =>
  page.evaluate((detail) => {
    document.dispatchEvent(new CustomEvent("patchy:workspace-design", { detail }));
  }, design);

test("real modules move live with focus, selection, open Settings and unfinished form state", async ({
  page,
  instance
}) => {
  await page.goto(`${instance.origin}/dev/sign-in?as=dev@patchy.local&return=/patches`);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await expect(page.locator("[data-workspace-dev]")).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search patches" });
  await search.fill("unsent search");
  await search.evaluate((input: HTMLInputElement) => input.setSelectionRange(2, 7));
  for (const navigation of ["left", "right", "top"] as const)
    for (const placement of ["navigation", "main"] as const) {
      await arrange(page, { ...standard, navigation, search: placement, settings: "header" });
      await expect(search).toBeFocused();
      await expect(search).toHaveValue("unsent search");
      expect(
        await search.evaluate((input: HTMLInputElement) => [
          input.selectionStart,
          input.selectionEnd
        ])
      ).toEqual([2, 7]);
      await expect(page.locator('[data-workspace-module="settings"]')).toHaveCount(1);
      await expect(page.locator('.app-search[role="search"]')).toHaveCount(1);
      expect(
        await page.locator("[id]").evaluateAll((nodes) => {
          const ids = nodes.map((node) => node.id);
          return ids.filter((id, index) => ids.indexOf(id) !== index);
        })
      ).toEqual([]);
    }
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const people = page.locator('#workspace-settings a[href="/settings/people"]');
  await people.focus();
  await arrange(page, { ...standard, navigation: "right", settings: "header" });
  await expect(people).toBeFocused();
  await expect(page.locator("#workspace-settings")).toBeVisible();
  await arrange(page, standard);
  await expect(people).toBeFocused();
  await expect(page.locator('.app-nav [data-workspace-module="settings"]')).toHaveCount(1);
  await arrange(page, { ...standard, navigation: "top" });
  await expect(people).toBeVisible();
  await expect(people).toBeFocused();
  await page.goto(`${instance.origin}/settings/people?invite=1`);
  const emails = page.getByRole("textbox", { name: "Emails" });
  await emails.fill("unfinished@patchy.local");
  await arrange(page, designs[1]!);
  await expect(emails).toHaveValue("unfinished@patchy.local");
  await expect(emails).toBeFocused();
  expect(errors).toEqual([]);
});

test("arrangements survive real search, pin/unpin, Settings and account routes, and stay personal", async ({
  page,
  instance
}) => {
  await instance.publish(
    "company",
    "<!doctype html><title>Desk guide</title><h1>Desk guide</h1>",
    undefined,
    { tier: 1, tables: {}, files: {} }
  );
  await page.goto(`${instance.origin}/dev/sign-in?as=dev@patchy.local&return=/patches`);
  const moved = designs[1]!;
  await arrange(page, moved);
  await page.getByRole("searchbox", { name: "Search patches" }).fill("Desk guide");
  await page.getByRole("searchbox", { name: "Search patches" }).press("Enter");
  await expect(page).toHaveURL(/\/patches\?q=Desk\+guide$/);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "right");
  await page.getByRole("button", { name: "Actions for Desk guide" }).click();
  await page.getByRole("button", { name: "Pin patch, Desk guide", exact: true }).click();
  await expect(page.locator(".app-pins").getByRole("link", { name: "Desk guide" })).toBeVisible();
  await page.locator(".app-pins").getByRole("button", { name: "Actions for Desk guide" }).click();
  await page.getByRole("button", { name: "Unpin patch, Desk guide", exact: true }).click();
  await expect(page.locator(".app-pins")).toHaveCount(0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator("#workspace-settings").getByRole("link", { name: "Agent access" }).click();
  await expect(page).toHaveURL(/\/settings\/agent-access$/);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "right");
  await page.locator(".app-account").click();
  await expect(page.getByRole("switch", { name: "Single-key shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto(
    `${instance.origin}/dev/sign-in?as=colleague@patchy.local&return=/settings/agent-access`
  );
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
  await expect(page.getByRole("switch", { name: "Agents use patches" })).toHaveCount(0);
  await page.goto(`${instance.origin}/dev/sign-in?as=dev@patchy.local&return=/patches`);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "right");
  await page.locator(".workspace-dev > summary").click();
  await page.getByRole("button", { name: "Restore standard", exact: true }).click();
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
  await expect(page.locator(".app-nav > [data-destination]").first()).toHaveAttribute(
    "data-destination",
    "home"
  );
  await page.reload();
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
});

test("phone and keyboard keep the real controls reachable, including new maintained destinations", async ({
  page,
  instance
}) => {
  await page.goto(`${instance.origin}/dev/sign-in?as=dev@patchy.local&return=/patches`);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const design of designs) {
      await arrange(page, design);
      if (width === 390) {
        await page.getByRole("button", { name: "Menu", exact: true }).focus();
        await page.keyboard.press("Enter");
      }
      await expect(page.getByRole("link", { name: "All patches", exact: true })).toBeVisible();
      await expect(
        page.locator("#app-menu").getByRole("link", { name: "New patch", exact: true })
      ).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (width === 390) await page.keyboard.press("Escape");
      // The maintained module evolves once, after these design fixtures were frozen. The new
      // destination is ordinary product markup; a priority list must not turn into an allowlist.
      await page.evaluate(() => {
        const nav = document.querySelector(".app-nav")!;
        if (!nav.querySelector('[data-destination="next-release"]')) {
          const node = document.createElement("div");
          node.dataset.destination = "next-release";
          node.innerHTML =
            '<a class="app-place" href="/feedback">What you sent in the next release</a>';
          nav.append(node);
        }
      });
      await arrange(page, design);
      if (width === 390) await page.getByRole("button", { name: "Menu", exact: true }).click();
      await expect(
        page.getByRole("link", { name: "What you sent in the next release" })
      ).toBeVisible();
      await page.getByRole("link", { name: "What you sent in the next release" }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/feedback$/);
    }
  }
});

test("invalid local designs and blocked storage retain independent standard recovery", async ({
  page,
  instance
}) => {
  await page.goto(`${instance.origin}/dev/sign-in?as=dev@patchy.local&return=/patches`);
  await arrange(page, designs[1]!);
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((key) => key.startsWith("patchy:workspace:1:"))!;
    localStorage.setItem(key, '{"version":999}');
  });
  await page.reload();
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
  await page.locator(".workspace-dev > summary").click();
  await expect(page.locator("#workspace-status")).toContainText("could not be read");
  await page.getByRole("button", { name: "Restore standard", exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Blocked", "SecurityError");
      }
    });
  });
  await arrange(page, designs[1]!);
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "right");
  await expect(page.locator("#workspace-status")).toContainText("storage is unavailable");
  await page.getByRole("button", { name: "Restore standard", exact: true }).click();
  await expect(page.locator(".app")).toHaveAttribute("data-navigation", "left");
});
