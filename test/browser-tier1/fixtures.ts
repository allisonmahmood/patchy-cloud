import { test as base, expect } from "@playwright/test";
import type { BrowserContext, Frame, Page } from "@playwright/test";
import { startCluster, startInstance } from "./instance.js";
import type { Cluster, Instance, Published } from "./instance.js";
import type { FixtureWindow } from "./fixture-client.js";

/**
 * Stops the page's clock at the present. Playwright refuses to pause at a moment the page's clock
 * has passed, which it can do before the pause reaches the browser, so the clock starts a minute
 * back and jumps to now.
 */
export async function freezeClock(page: Page) {
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
}

export const test = base.extend<
  {
    instance: Instance;
    preparedContext: void;
    serverEnvironment: Readonly<Record<string, string>>;
  },
  { tls: boolean; cluster: Cluster }
>({
  tls: [false, { option: true, scope: "worker" }],
  serverEnvironment: [{}, { option: true }],
  // Never a global setup shared by workers: a cluster must serve one test at a time.
  cluster: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this pattern.
    async ({}, use) => {
      const cluster = await startCluster();
      try {
        await use(cluster);
      } finally {
        await cluster.close();
      }
    },
    { scope: "worker", timeout: 120_000 }
  ],
  context: async ({ context, browserName }, use) => {
    if (browserName === "webkit") context.on("page", waitsForFrame);
    await use(context);
  },
  preparedContext: [
    async ({ context, instance }, use) => {
      await prepare(context, instance);
      await use();
    },
    { auto: true }
  ],
  instance: [
    async ({ cluster, tls, serverEnvironment }, use) => {
      const instance = await startInstance({ cluster, tls, environment: serverEnvironment });
      try {
        await use(instance);
      } finally {
        await instance.close();
      }
    },
    { timeout: 120_000 }
  ]
});
/**
 * WebKit fires a patch page's load before its frame's, where Chromium's and Firefox's wait for it,
 * so there a `goto` that waits for load also waits for the frame `iframe#patch` holds to load its
 * content. It waits for the shell `goto` loaded, and no further: a page without that frame
 * returns at once, and so does one whose shell takes the frame away as it leaves, for a notice or
 * a fresh load. A test that needs the next shell's patch waits for it, as the reload test in
 * tier1.spec does. A frame that stalls in place, or a page that closes or crashes, fails `goto`.
 */
function waitsForFrame(page: Page) {
  let crashed = false;
  page.on("crash", () => {
    crashed = true;
  });
  const goto = page.goto.bind(page);
  page.goto = async (url, options) => {
    const response = await goto(url, options);
    if ((options?.waitUntil ?? "load") !== "load") return response;
    let frame: Frame | null | undefined;
    try {
      frame = await (await page.$("iframe#patch"))?.contentFrame();
      await frame?.waitForURL(/\/~content\//, { waitUntil: "load" });
    } catch (error) {
      // A shell leaving takes its document, the lookup and the frame with it.
      if (page.isClosed() || crashed || frame?.isDetached() === false) throw error;
    }
    return response;
  };
}
/**
 * Every context stays offline, even with developer credentials in the invoking shell. WebKit
 * routes `blob:` and `data:` addresses too, which never leave the browser.
 */
export async function prepare(context: BrowserContext, instance: Instance) {
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (
      ["127.0.0.1", "localhost"].includes(url.hostname) ||
      ["blob:", "data:"].includes(url.protocol)
    )
      await route.continue();
    else await route.abort("blockedbyclient");
  });
  await instance.session(context);
}
/** Replace only Clerk's SDK boundary. The served session script and signed-cookie verification stay real. */
export async function installSessionRefreshBoundary(
  context: BrowserContext,
  refresh: (options: { skipCache: boolean }) => Promise<string | null>
) {
  await context.exposeFunction("__tier1RefreshSession", refresh);
  await context.addInitScript(() => {
    const host = window as unknown as {
      __tier1RefreshSession(options: { skipCache: boolean }): Promise<string | null>;
      Clerk: {
        load(): Promise<void>;
        session: { getToken(options: { skipCache: boolean }): Promise<string | null> };
      };
    };
    host.Clerk = {
      load: () => Promise.resolve(),
      session: { getToken: (options) => host.__tier1RefreshSession(options) }
    };
  });
}
export async function open(page: Page, patch: Published, suffix = ""): Promise<Frame> {
  expect((await page.goto(patch.address + suffix))?.status()).toBe(200);
  await expect(page.frameLocator("#patch").locator("#identity")).not.toHaveText("waiting");
  const frame = page
    .frames()
    .find((candidate) => candidate !== page.mainFrame() && candidate.url().includes("/~content/"));
  if (!frame) throw new Error("Tier one content frame was not loaded");
  expect(await frame.evaluate(() => (window as unknown as FixtureWindow).harness.ready)).toBe(true);
  return frame;
}
/**
 * Waits for the frame's stream to admit its first desired set. A tier 1 stream opens on ready,
 * which can be after `open` returns, so a test that next changes the session, pauses the clock
 * or snapshots requests waits for this first.
 */
export async function streamAdmitted(frame: Frame) {
  await frame.waitForFunction(
    () =>
      "harness" in window &&
      (window as unknown as FixtureWindow).harness.replies.some(
        (reply) => reply.event === "stream" && reply.data?.type === "admitted"
      )
  );
}
export async function notice(page: Page, code: string) {
  await expect(page).toHaveURL(new RegExp(`/~shell/notice/${code}\\?`));
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(page.locator("h1")).toBeVisible();
}
export { expect };
