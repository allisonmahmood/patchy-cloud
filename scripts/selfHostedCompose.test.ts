import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string) =>
  readFileSync(new URL(`../self-hosted/${file}`, import.meta.url), "utf8");

// The part of self-hosted/compose.yaml this reads: its inline configs, before compose fills in
// variables.
type Compose = { readonly configs: Record<string, { readonly content: string }> };

// The compose file is the whole install, so it carries roles.sql, which a person runs on a Postgres
// of their own, as the config its Postgres runs on a new volume. Compose reads `$` in a config as
// a variable, so the file holds none for the copy to stay as written.
it("carries self-hosted/roles.sql as written as its Postgres's patchy-roles config", () => {
  const compose: Compose = parse(read("compose.yaml"));
  const roles = read("roles.sql");
  expect(compose.configs["patchy-roles"]?.content).toBe(roles);
  expect(roles).not.toContain("$");
});
