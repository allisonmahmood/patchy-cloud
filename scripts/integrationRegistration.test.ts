import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "@effect/vitest";
import { integrations } from "./integration-manifest.mjs";
import { generateCatalogs, renderCatalogs } from "./generate-integration-catalogs.mjs";
import { typecheckTree } from "./integrationTree.js";

it("one manifest entry controls every environment's registration", async () => {
  const withNotion = await renderCatalogs(integrations);
  const withoutNotion = await renderCatalogs(integrations.filter(({ name }) => name !== "notion"));
  expect([...withoutNotion.keys()]).toEqual([...withNotion.keys()]);
  for (const [file, source] of withoutNotion) {
    expect(source, file).not.toMatch(/\b[Nn]otion\b/);
  }
  expect([...withNotion.values()].some((source) => /\b[Nn]otion\b/.test(source))).toBe(true);
});

it("removing Notion's entry and its own files leaves the packages that list integrations compiling", async () => {
  const withoutNotion = await renderCatalogs(integrations.filter(({ name }) => name !== "notion"));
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

it("rejects duplicate registrations before generating any catalogs", async () => {
  await expect(renderCatalogs([...integrations, integrations[0]!])).rejects.toThrow(
    "Duplicate integration"
  );
});

it("checks actual catalog bytes even when formatting is cached", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "patchy-catalog-check-"));
  try {
    await generateCatalogs({ root });
    await generateCatalogs({ root, check: true });
    const file = path.join(root, "packages/api/src/integrationSchemas.generated.ts");
    await writeFile(file, (await readFile(file, "utf8")) + "// handwritten edit\n");
    await expect(generateCatalogs({ root, check: true })).rejects.toThrow(
      "Stale integration catalogs"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
