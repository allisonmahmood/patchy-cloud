import { readFile } from "node:fs/promises";
import { expect, it } from "@effect/vitest";
import { integrations } from "./integration-manifest.mjs";
import { renderCatalogs } from "./generate-integration-catalogs.mjs";
import { typecheckTree } from "./integrationTree.js";

it("removing Notion's entry and its own files leaves the packages that list integrations compiling", async () => {
  const withoutNotion = renderCatalogs(integrations.filter(({ name }) => name !== "notion"));
  // Its limits go too: the registry is shared, and its integration limits bound the rows' own.
  const registry = await readFile(
    new URL("../packages/limits/src/registry.ts", import.meta.url),
    "utf8"
  );
  const registryWithoutNotion = registry.replace(
    /^ {2}"(?:notion\.[\w.]+|runtime\.notion\.bytes)": \{\n[\s\S]*?^ {2}\},?\n/gm,
    ""
  );
  expect(registryWithoutNotion).not.toMatch(/"(?:runtime\.)?notion\./);
  // Each package's `src` is checked as it ships. Tests and `packages/integrations/src/test/**`
  // aren't, so `test/pages.ts`, which imports `NotionSource`, needs its own edit unseen here.
  const diagnostics = await typecheckTree({
    files: [...withoutNotion, ["packages/limits/src/registry.ts", registryWithoutNotion] as const],
    remove: [
      "packages/api/src/notion.ts",
      "packages/api/src/notionSnapshot.ts",
      "packages/api/src/notionRegistration.ts",
      "packages/integrations/src/notion",
      "packages/patchy/src/integrations/notion",
      "packages/patchy/src/notion.ts"
    ],
    packages: ["api", "integrations", "sdk", "patchy"]
  });
  expect(diagnostics).toBe("");
}, 120_000);
