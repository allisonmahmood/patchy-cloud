import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  renderLimitsMarkdown,
  renderModelsSkillLimits,
  renderServerSkillLimits
} from "./render.js";

/** A skill's marked generated section, as committed. */
const generatedSection = (skill: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../sdk/skills/${skill}/SKILL.md`, import.meta.url)),
    "utf8"
  )
    .split("<!-- generated-limits:start -->\n")[1]
    ?.split("<!-- generated-limits:end -->")[0];

it("keeps docs/limits.md current (run pnpm --filter @patchy/limits render-docs)", () => {
  const committed = readFileSync(
    fileURLToPath(new URL("../../../docs/limits.md", import.meta.url)),
    "utf8"
  );
  expect(committed).toBe(renderLimitsMarkdown());
});

it("keeps the server-skill limits snapshot current (run pnpm --filter @patchy/limits render-docs)", () => {
  const committed = readFileSync(
    fileURLToPath(new URL("../generated/server-skill-limits.md", import.meta.url)),
    "utf8"
  );
  expect(committed).toBe(renderServerSkillLimits());
  expect(generatedSection("patchy-server")).toBe(`\n${renderServerSkillLimits()}\n`);
});

it("keeps the models skill's bounds current (run pnpm --filter @patchy/limits render-docs)", () => {
  expect(generatedSection("patchy-models")).toBe(`\n${renderModelsSkillLimits()}\n`);
});
