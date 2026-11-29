import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "@effect/vitest";
import { integrations } from "./integration-manifest.mjs";
import { generateCatalogs, renderCatalogs } from "./generate-integration-catalogs.mjs";

it("one manifest entry controls every environment's registration", async () => {
  const withNotion = await renderCatalogs(integrations);
  const withoutNotion = await renderCatalogs(integrations.filter(({ name }) => name !== "notion"));
  expect([...withoutNotion.keys()]).toEqual([...withNotion.keys()]);
  for (const [file, source] of withoutNotion) {
    expect(source, file).not.toMatch(/\b[Nn]otion\b/);
  }
  expect([...withNotion.values()].some((source) => /\b[Nn]otion\b/.test(source))).toBe(true);
});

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
