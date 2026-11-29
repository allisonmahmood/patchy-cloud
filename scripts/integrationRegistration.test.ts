import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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

it("removing Notion's entry and its own files leaves the packages that list integrations compiling", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const withoutNotion = await renderCatalogs(integrations.filter(({ name }) => name !== "notion"));
  // A copy of every package with workspace links copied as they are, so each resolves to its
  // sibling copies, and the real root node_modules for everything else.
  await mkdir(path.join(root, ".local"), { recursive: true });
  const tree = await mkdtemp(path.join(root, ".local", "removal-"));
  try {
    await symlink(path.join(root, "node_modules"), path.join(tree, "node_modules"));
    await cp(path.join(root, "tsconfig.base.json"), path.join(tree, "tsconfig.base.json"));
    for (const name of await readdir(path.join(root, "packages")))
      await cp(path.join(root, "packages", name), path.join(tree, "packages", name), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (source) =>
          !/[\\/](dist|artifacts|\.local)$/.test(source) && !source.endsWith(".test.ts")
      });
    for (const own of [
      "packages/api/src/notion.ts",
      "packages/api/src/notionSnapshot.ts",
      "packages/api/src/notionRegistration.ts",
      "packages/integrations/src/notion",
      "packages/patchy/src/integrations/notion",
      "packages/patchy/src/notion.ts"
    ])
      await rm(path.join(tree, own), { recursive: true });
    for (const [file, source] of withoutNotion)
      if (file.startsWith("packages/")) await writeFile(path.join(tree, file), source);
    const failures: string[] = [];
    for (const name of ["api", "integrations", "sdk", "patchy"]) {
      const config = path.join(tree, "packages", name, "tsconfig.removal.json");
      await writeFile(
        config,
        JSON.stringify({
          extends: "./tsconfig.json",
          compilerOptions: {
            customConditions: ["development"],
            // Service keys derive from the file's path, which the copy changes.
            plugins: [
              {
                name: "@effect/language-service",
                diagnosticSeverity: { deterministicKeys: "off" }
              }
            ]
          }
        })
      );
      await promisify(execFile)(
        path.join(root, "node_modules/.bin/effect-tsgo"),
        ["tsc", "-p", config, "--pretty", "false"],
        { cwd: tree }
      ).catch((failure: { readonly stdout: string }) => failures.push(failure.stdout));
    }
    expect(failures.join("\n")).toBe("");
  } finally {
    await rm(tree, { recursive: true, force: true });
  }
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
