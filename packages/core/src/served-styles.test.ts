import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fontPreload } from "./fonts.js";
import { appStyles, htmlPage } from "./html.js";
import { servedStyles } from "./served-styles.js";

describe("a running patch's shell styles", () => {
  // Every running patch's shell carries these bytes. A change here is a change to every patch's
  // shell, so it is made on purpose: update the digest in the same change, and say so.
  it("stay byte for byte as running patches have them", () => {
    expect(createHash("sha256").update(servedStyles).digest("hex")).toBe(
      "06b575db6a0622ad6090621b7e1e20f206c5876b82d348862860baa0ea87c997"
    );
  });

  it("load no font of the app's: a patch's shell keeps its system fonts", () => {
    expect(servedStyles).not.toMatch(/@font-face|Geist|Cabinet|\/assets\/fonts\//);
  });
});

describe("a first-party page", () => {
  it("draws in Geist, fetched with the document", () => {
    const html = htmlPage({ title: "Sign in", body: "<main>Hello</main>" });
    expect(html).toContain(fontPreload);
    // One stylesheet, fetched once by the address that names its bytes, never in the page.
    const digest = createHash("sha256").update(appStyles).digest("hex");
    expect(html).toContain(`<link rel="stylesheet" href="/~shell/app.css?v=${digest}">`);
    expect(html).not.toContain("<style");
    expect(appStyles).toMatch(/--font-ui: "Geist", "Geist Fallback"/);
    expect(appStyles).toMatch(/--font-mono: "Geist Mono"/);
    expect(appStyles).toContain('@font-face { font-family: "Geist";');
  });
});
