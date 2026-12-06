import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { clerkEnv } from "@patchy/auth/testing";

const subprocessTimeout = 60_000;

/**
 * Starts the real entrypoint in a process of its own, refused before it serves anything, and
 * answers with every module it loaded: all of its static imports, and whatever it loaded on the way
 * to the refusal.
 */
const loaded = (entrypoint: string, env: NodeJS.ProcessEnv) => {
  const directory = mkdtempSync(join(tmpdir(), "patchy-entrypoint-"));
  const file = join(directory, "loaded-modules");
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--conditions=development",
        "--import",
        fileURLToPath(new URL("./test/loaded-modules.mjs", import.meta.url)),
        fileURLToPath(new URL(entrypoint, import.meta.url))
      ],
      {
        env: { ...env, PATCHY_LOADED_MODULES: file, PATCHY_DATA_DIR: directory },
        encoding: "utf8",
        timeout: subprocessTimeout
      }
    );
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(1);
    expect(`${result.stdout}${result.stderr}`).not.toContain("server listening");
    return readFileSync(file, "utf8").split("\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
const reaches = (modules: ReadonlyArray<string>, name: string) =>
  modules.some((url) => url.includes(`/node_modules/${name}/`));

it("Patchy Cloud's entrypoint never loads better-auth, even once Clerk signs people in", () => {
  // Every setting it checks, so it builds Clerk before the unreachable Postgres stops it.
  const modules = loaded("./start.ts", {
    ...clerkEnv(),
    PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
    PATCHY_S3_BUCKET: "patchy",
    PATCHY_S3_ENDPOINT: "https://storage.patchy.invalid",
    PATCHY_S3_REGION: "auto",
    PATCHY_S3_ACCESS_KEY_ID: "offline",
    PATCHY_S3_SECRET_ACCESS_KEY: "offline",
    DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/patchy",
    PATCHY_COMPANY_DB_ADMIN_URL: "postgresql://postgres:postgres@127.0.0.1:1/postgres",
    PATCHY_COMPANY_DB_URL: "postgresql://postgres:postgres@127.0.0.1:1/patchy",
    PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`
  });
  expect(reaches(modules, "@clerk/backend")).toBe(true);
  expect(reaches(modules, "better-auth")).toBe(false);
}, 75_000);

it("a self-hosted instance's entrypoint never loads Clerk's SDK", () => {
  // Refused at DATABASE_URL, once every module it imports has loaded.
  const modules = loaded("./selfhost.ts", { PATCHY_PUBLIC_BASE_URL: "http://localhost:8470" });
  expect(reaches(modules, "better-auth")).toBe(true);
  expect(reaches(modules, "@clerk/backend")).toBe(false);
}, 75_000);
