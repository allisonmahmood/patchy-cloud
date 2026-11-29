import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  renderLimitsMarkdown,
  renderModelsSkillLimits,
  renderServerSkillLimits
} from "../src/render.js";

/** Replaces a skill's marked generated section with `section`. */
const renderInto = (skill: URL, section: string) =>
  writeFileSync(
    skill,
    readFileSync(skill, "utf8").replace(
      /<!-- generated-limits:start -->[\s\S]*?<!-- generated-limits:end -->/,
      `<!-- generated-limits:start -->\n\n${section}\n<!-- generated-limits:end -->`
    )
  );

if (process.argv.includes("--skill")) {
  process.stdout.write(renderServerSkillLimits());
} else {
  const target = fileURLToPath(new URL("../../../docs/limits.md", import.meta.url));
  writeFileSync(target, renderLimitsMarkdown());
  const snapshot = new URL("../generated/server-skill-limits.md", import.meta.url);
  mkdirSync(new URL("../generated/", import.meta.url), { recursive: true });
  writeFileSync(snapshot, renderServerSkillLimits());
  renderInto(
    new URL("../../sdk/skills/patchy-server/SKILL.md", import.meta.url),
    renderServerSkillLimits()
  );
  renderInto(
    new URL("../../sdk/skills/patchy-models/SKILL.md", import.meta.url),
    renderModelsSkillLimits()
  );
  process.stdout.write(`Wrote ${fileURLToPath(snapshot)}\n`);
  process.stdout.write(`Wrote ${target}\n`);
}
