import { parse } from "@babel/parser";
import { expect, it } from "vitest";
import { htmlNavigationWarnings, navigationWarnings } from "./pageNavigation.js";

const warnings = (code: string) =>
  navigationWarnings(
    parse(code, { sourceType: "module", plugins: ["typescript", "jsx"] }).program,
    "src/App.tsx"
  );

it("warns where a script opens a window or navigates its frame, by file and line", () => {
  const found = warnings(`const post = (url: string) => {
  window.open(url, "_blank");
  globalThis.open?.(url);
  window["open"](url);
  window.location.href = url;
  location.href = url;
  document.location = url;
  location.assign(url);
  window.location.replace(url);
};`);
  expect(found.map((warning) => warning.split(": ")[0])).toEqual(
    [2, 3, 4, 5, 6, 7, 8, 9].map((line) => `src/App.tsx:${line}`)
  );
  expect(found[0]).toContain("window.open() does nothing in a patch");
  expect(found[0]).toContain("openLink(url)");
  expect(found[3]).toContain("route.set(path)");
});

it("leaves alone what only shares a name with them", () => {
  expect(
    warnings(`const dialog = { open() {} };
dialog.open();
open("menu");
const location = lead.location.replace(",", "");
location.replace(/ /g, "-");
const here = window.location.href + location.hash;
location.hash = "#top";
location.reload();
const link = <a href="https://example.com" target="_blank">Post</a>;`)
  ).toEqual([]);
});

it("reads a single HTML file's inline scripts, and nothing a browser wouldn't run", () => {
  const found = htmlNavigationWarnings(`<!doctype html><title>Leads</title>
<script type="application/json">{"window.open(url)": true}</script>
<script src="data:text/javascript,window.open(url)"></script>
<a href="https://example.com/post" target="_blank">Post</a>
<script>
  document.querySelector("button").onclick = () => window.open("https://example.com");
</script>
<script type="module">location.href = "https://example.com";</script>
<script>this is not javascript (</script>`);
  expect(found).toHaveLength(2);
  expect(found[0]).toMatch(/^inline <script> 1:2: window\.open\(\)/);
  expect(found[1]).toMatch(/^inline <script> 2:1: navigating with location/);
});
