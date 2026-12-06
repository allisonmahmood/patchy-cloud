import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  identity,
  projectSource as patchDetail,
  runCli,
  stubInstance,
  tempDir
} from "./test/cli.js";

const fixture = async () => {
  const instance = await stubInstance((request, respond) => {
    if (request.url === "/api/me") return respond(200, identity);
    if (request.url === "/api/personal-brain")
      return respond(200, {
        ok: true,
        brain: {
          patchId: "privatebrain",
          address: "http://instance.test/brain",
          state: "live",
          initialTemplateVersion: 4,
          versionNumber: 1
        }
      });
    if (request.url?.startsWith(`/api/patches/${patchDetail.id}`)) return respond(200, patchDetail);
    respond(500, { ok: false, error: "Unexpected route" });
  });
  const repo = tempDir();
  writeFileSync(
    path.join(repo, "patchy.json"),
    JSON.stringify({ instance: instance.url, patch: patchDetail.id, version: 1 })
  );
  const binary = path.join(repo, "invented-codex");
  copyFileSync(new URL("./test/codex-history-fixture.mjs", import.meta.url), binary);
  chmodSync(binary, 0o755);
  const trace = path.join(repo, "trace.json");
  writeFileSync(trace, "[]");
  const args = [
    "brain",
    "import",
    "--source",
    "codex",
    "--repo",
    repo,
    "--codex",
    binary,
    "--json"
  ];
  const env = {
    PATCHY_API_URL: instance.url,
    PATCHY_API_TOKEN: "pp_owner",
    PATCHY_TEST_API_URL: instance.url,
    PATCHY_TEST_REPO: repo,
    PATCHY_TEST_TRACE: trace,
    PATCHY_TEST_MEMORY: path.join(repo, "invented-memory.json")
  };
  return { args, env, trace };
};

it("scans metadata without reading messages, analyzing or writing lessons", async () => {
  const f = await fixture();
  const result = await runCli([...f.args, "--scan"], { env: f.env });
  expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toMatchObject({
    mode: "coverage",
    eligibleThreads: 1,
    created: 0
  });
  const calls = JSON.parse(readFileSync(f.trace, "utf8"));
  expect(calls).not.toContain("thread/items/list");
  expect(calls).not.toContain("analysis");
  expect(calls).not.toContain("agent.remember");
});

it("continues past unsupported, oversized and forgotten events and resolves captures before repeat analysis", async () => {
  const f = await fixture();
  const first = await runCli([...f.args, "--allow-history"], { env: f.env });
  expect(first, first.stderr).toMatchObject({ status: 0, stderr: "" });
  expect(JSON.parse(first.stdout)).toMatchObject({
    created: 2,
    suppressed: 1,
    unsupported: 1,
    oversized: 1,
    failed: 0
  });
  expect(first.stdout + first.stderr).not.toContain("PRIVATE SOURCE");
  const repeated = await runCli([...f.args, "--allow-history"], { env: f.env });
  expect(JSON.parse(repeated.stdout)).toMatchObject({
    created: 0,
    existing: 2,
    suppressed: 1,
    failed: 0
  });
  const calls = JSON.parse(readFileSync(f.trace, "utf8"));
  expect(calls.filter((call: string) => call === "analysis")).toHaveLength(2);
});

it("preserves an unsupported Brain and refuses history before reading messages", async () => {
  const f = await fixture();
  const result = await runCli([...f.args, "--allow-history"], {
    env: { ...f.env, PATCHY_TEST_UNSUPPORTED: "true" }
  });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({ code: "brain_import_unsupported" });
  expect(JSON.parse(readFileSync(f.trace, "utf8"))).not.toContain("thread/items/list");
});

it("reconciles known manual locators across overlapping histories before capturing either copy", async () => {
  const f = await fixture();
  const result = await runCli([...f.args, "--allow-history"], {
    env: { ...f.env, PATCHY_TEST_OVERLAP: "true" }
  });
  expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toMatchObject({
    created: 1,
    existing: 1,
    suppressed: 1,
    failed: 0
  });
});

it("refuses an ambiguous legacy item locator while continuing unrelated events", async () => {
  const f = await fixture();
  const result = await runCli([...f.args, "--allow-history"], {
    env: { ...f.env, PATCHY_TEST_OVERLAP: "true", PATCHY_TEST_LEGACY_ALIAS: "true" }
  });
  expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toMatchObject({
    created: 1,
    conflicts: 1,
    suppressed: 1,
    failed: 0,
    complete: false
  });
});

it("refuses unresolved manual suppression before reading history messages", async () => {
  const f = await fixture();
  const result = await runCli([...f.args, "--allow-history"], {
    env: { ...f.env, PATCHY_TEST_UNRESOLVED: "true" }
  });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({ code: "identity_unresolved" });
  expect(JSON.parse(readFileSync(f.trace, "utf8"))).not.toContain("thread/items/list");
});

it("continues past a bounded window without reanalyzing existing or suppressed events", async () => {
  const f = await fixture();
  const first = await runCli([...f.args, "--allow-history", "--max-events", "1"], {
    env: { ...f.env, PATCHY_TEST_OMIT: "true" }
  });
  const page = JSON.parse(first.stdout);
  expect(page).toMatchObject({ omitted: 1, created: 0, deferred: 1 });
  expect(page.next).toMatch(/^[a-f0-9]{64}$/);
  const second = await runCli(
    [...f.args, "--allow-history", "--max-events", "1", "--after-event", page.next],
    { env: { ...f.env, PATCHY_TEST_OMIT: "true" } }
  );
  expect(second, second.stderr).toMatchObject({ status: 0, stderr: "" });
  expect(JSON.parse(second.stdout)).toMatchObject({ created: 1, deferred: 0, next: null });
});
