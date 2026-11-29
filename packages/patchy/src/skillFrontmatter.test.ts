import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = new URL("../../../", import.meta.url);
const read = (file: string) => readFileSync(fileURLToPath(new URL(file, root)), "utf8");
const projectSkills = readdirSync(fileURLToPath(new URL("packages/sdk/skills/", root)));

it("gives every skill frontmatter a strict YAML parser reads, naming its folder", () => {
  for (const [path, name] of [
    ["skills/patchy/SKILL.md", "patchy"],
    ...projectSkills.map((skill) => [`packages/sdk/skills/${skill}/SKILL.md`, skill])
  ] as const) {
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(read(path))?.[1];
    expect(frontmatter, path).toBeDefined();
    expect(parse(frontmatter!, { strict: true, uniqueKeys: true }), path).toMatchObject({
      name,
      description: expect.any(String)
    });
  }
});
