import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string) =>
  readFileSync(new URL(`../self-hosted/${file}`, import.meta.url), "utf8");

// The part of self-hosted/compose.yaml this reads: its inline configs, before compose fills in
// variables.
type Compose = { readonly configs: Record<string, { readonly content: string }> };
const compose: Compose = parse(read("compose.yaml"));

// The compose file is the whole install, so it carries roles.sql, which a person runs on a Postgres
// of their own, as the config its Postgres runs on a new volume. Compose reads `$` in a config as
// a variable, so the file holds none for the copy to stay as written.
it("carries self-hosted/roles.sql as written as its Postgres's patchy-roles config", () => {
  const roles = read("roles.sql");
  expect(compose.configs["patchy-roles"]?.content).toBe(roles);
  expect(roles).not.toContain("$");
});

/**
 * The patchy-passwords config as Postgres's first start gets it, sourced into the entrypoint's bash
 * under `set -Eeo pipefail`, with psql a function that prints, one line a call, its arguments and
 * what it read, as `printf %q` writes it.
 */
const passwords = (env: {
  readonly POSTGRES_PASSWORD: string;
  readonly PATCHY_DB_PASSWORD: string;
}) => {
  const content = compose.configs["patchy-passwords"]?.content ?? "";
  // Compose fills in a lone `$` as a variable and reads `$$` as `$`.
  expect(content.replaceAll("$$", "")).not.toContain("$");
  const psql = `psql() { local read; read="$(cat; echo .)"; printf '%s\\t%q\\n' "$*" "\${read%.}"; }`;
  return spawnSync("bash", ["-c", `set -Eeo pipefail\n${psql}\n${content.replaceAll("$$", "$")}`], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8"
  });
};

it("gives the platform login its password last, each only through psql's prompt", () => {
  const password = "0123456789abcdef";
  const run = passwords({ POSTGRES_PASSWORD: "superuser-password", PATCHY_DB_PASSWORD: password });
  expect(run.status).toBe(0);
  expect(run.stdout.trimEnd().split("\n")).toEqual(
    ["patchy_provisioning", "patchy_data", "patchy_platform"].map(
      (login) =>
        `-v ON_ERROR_STOP=1 --no-psqlrc --username postgres --dbname postgres --command \\password ${login}\t$'${password}\\n${password}\\n'`
    )
  );
});
