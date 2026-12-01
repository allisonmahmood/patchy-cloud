import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { test, expect } from "./fixtures.js";

const packageRoot = fileURLToPath(new URL("../../packages/patchy", import.meta.url));
const outside = "https://outside.example";

test("a link out of a patch asks in Patchy's dialog, opens a tab that can't reach back, and is remembered only on Always", async ({
  page,
  context,
  instance
}) => {
  await context.route(`${outside}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Outside</title>outside" })
  );
  const built = await build({
    stdin: {
      contents: `import { createClient } from "patchy/client";
const client = createClient({tables:{},files:{},uses:{}},{shared:{},connections:{}});
document.getElementById("button").onclick = () => client.openLink("${outside}/from-button");
document.getElementById("routed").onclick = (event) => event.preventDefault();
// A router listening on the window, the last place a click reaches.
addEventListener("click", (event) => {
  if (event.target.id === "windowed") event.preventDefault();
});
// One that starts listening on the window only once the click is under way.
document.getElementById("late").onclick = () =>
  addEventListener("click", (event) => event.preventDefault(), { once: true });
// With no press behind it, as a page that loads and asks by itself.
client.openLink("${outside}/unasked");
console.log("asked unasked");`,
      resolveDir: packageRoot
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife"
  });
  const patch = await instance.publish(
    "company",
    `<!doctype html><html><head><title>Leads</title></head><body><h1 id="top">Leads</h1>
<a id="plain" href="${outside}/post?lead=7">Post</a>
<a id="blank" href="${outside}/blank" target="_blank" rel="noopener">Post in a tab</a>
<a id="routed" href="${outside}/routed">Handled by the page</a>
<a id="windowed" href="${outside}/windowed">Handled on the window</a>
<a id="late" href="${outside}/late">Handled on the window, late</a>
<a id="same" href="#top">Top</a>
<button id="button">Open post</button>
<script>${built.outputFiles[0]!.text.replaceAll("</script", "<\\/script")}</script></body></html>`
  );
  // Playwright reading a page counts as a press there, so nothing reads this one until what it
  // asked for as it loaded has reached the shell: the page says when, and `goto` doesn't wait for
  // load, which in WebKit looks for the frame.
  const asked = page.waitForEvent("console", (message) => message.text() === "asked unasked");
  await page.goto(patch.address, { waitUntil: "domcontentloaded" });
  await asked;
  await page.waitForTimeout(300);
  const frame = page.frameLocator("#patch");
  const heading = frame.getByRole("heading", { name: "Leads" });
  const dialog = page.getByRole("dialog", { name: "Open this link from Leads?" });
  // What Patchy's dialog ignores in its first moment, and how long a frame waits to raise another.
  const settled = () => page.waitForTimeout(600);

  // With no press, it raised nothing.
  await expect(dialog).toHaveCount(0);
  await expect(heading).toBeVisible();
  // Nor does a link the page handles itself: on the link, on the window, or on the window by a
  // listener it adds as the click goes.
  await frame.locator("#routed").click();
  await frame.locator("#windowed").click();
  await frame.locator("#late").click();
  await page.waitForTimeout(300);
  await expect(dialog).toHaveCount(0);

  // A plain click asks, and the patch is still there behind the dialog.
  await settled();
  await frame.locator("#plain").click();
  await expect(dialog.getByText("outside.example/post?lead=7", { exact: true })).toBeVisible();
  await expect(heading).toBeVisible();
  expect(context.pages()).toHaveLength(1);
  await settled();
  const [tab] = await Promise.all([
    context.waitForEvent("page"),
    dialog.getByRole("link", { name: "Open" }).click()
  ]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe(`${outside}/post?lead=7`);
  expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, ""]);
  await tab.close();
  await expect(dialog).toHaveCount(0);

  // Cancel opens nothing, for a link that asked for its own tab.
  await settled();
  await frame.locator("#blank").click();
  await expect(dialog.getByText("outside.example/blank", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(context.pages()).toHaveLength(1);

  // Always opens this one and every later link to the site, each under the chip.
  await settled();
  await frame.locator("#button").click();
  await expect(dialog.getByText("outside.example/from-button", { exact: true })).toBeVisible();
  await settled();
  const [always] = await Promise.all([
    context.waitForEvent("page"),
    dialog.getByRole("button", { name: "Always for outside.example" }).click()
  ]);
  await always.close();
  const chip = page.locator(".shell-bottom .status-chip", { hasText: "Opened outside.example" });
  await expect(chip).toBeVisible();
  await settled();
  const [direct] = await Promise.all([
    context.waitForEvent("page"),
    frame.locator("#plain").click()
  ]);
  await direct.waitForLoadState();
  expect(direct.url()).toBe(`${outside}/post?lead=7`);
  expect(await direct.evaluate(() => window.opener)).toBeNull();
  await direct.close();
  await expect(dialog).toHaveCount(0);

  // Ask each time is the way back.
  await chip.getByRole("button", { name: "Ask each time" }).click();
  await expect(chip).toHaveCount(0);
  await settled();
  await frame.locator("#plain").click();
  await expect(dialog).toBeVisible();
  expect(context.pages()).toHaveLength(1);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // A link within the page is the page's own. Last, because in WebKit it ends the frame's
  // session (#1668).
  await settled();
  await frame.locator("#same").click();
  await page.waitForTimeout(300);
  await expect(dialog).toHaveCount(0);
});
