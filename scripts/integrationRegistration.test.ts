import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { readFile } from "node:fs/promises";
import { integrations } from "./integration-manifest.mjs";
import { renderCatalogs } from "./generate-integration-catalogs.mjs";
import { tree, typecheck } from "./integrationTree.js";

it.effect(
  "removing Notion's entry and its own files leaves the packages that list integrations compiling",
  () =>
    Effect.gen(function* () {
      const withoutNotion = renderCatalogs(integrations.filter(({ name }) => name !== "notion"));
      // Its limits go too: the registry is shared, and its integration limits bound the rows' own.
      const registry = yield* Effect.promise(() =>
        readFile(new URL("../packages/limits/src/registry.ts", import.meta.url), "utf8")
      );
      const registryWithoutNotion = registry.replace(
        /^ {2}"(?:notion\.[\w.]+|runtime\.notion\.bytes)": \{\n[\s\S]*?^ {2}\},?\n/gm,
        ""
      );
      expect(registryWithoutNotion).not.toMatch(/"(?:runtime\.)?notion\./);
      // Each package's `src` is checked as it ships. Tests and `packages/integrations/src/test/**`
      // aren't, so `test/pages.ts`, which imports `NotionSource`, needs its own edit unseen here.
      const copy = yield* tree({
        files: [...withoutNotion, ["packages/limits/src/registry.ts", registryWithoutNotion]],
        remove: [
          "packages/api/src/notion.ts",
          "packages/api/src/notionSnapshot.ts",
          "packages/integrations/src/notion",
          "packages/patchy/src/notion.ts",
          "packages/patchy/src/notionCli.ts",
          "packages/patchy/src/notionDetails.ts"
        ]
      });
      expect(
        yield* typecheck(copy, [
          "packages/api",
          "packages/integrations",
          "packages/sdk",
          "packages/patchy"
        ])
      ).toBe("");
    }).pipe(Effect.scoped),
  { timeout: 120_000 }
);
