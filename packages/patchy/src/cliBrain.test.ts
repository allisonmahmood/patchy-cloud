import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { workerdVersion } from "@patchy/api/guest";
import { sha256 } from "../../../test/crypto.js";
import { personalBrainFiles } from "./personalBrainTemplate.js";
import {
  decodePublishRequest,
  identity,
  packageDir,
  projectHandler,
  publish,
  publishTree,
  runCli,
  stubInstance,
  tempDir
} from "./test/cli.js";

const brain = {
  patchId: "abcdefghijkl",
  address: "http://instance.test/company/personal-brain",
  state: "live",
  initialTemplateVersion: 1,
  versionNumber: 4
};

describe("Personal Brain setup", () => {
  it("resolves the authenticated person's existing Brain without changing the current repo or setting it up again", async () => {
    const instance = await stubInstance((request, respond) => {
      if (request.url === "/api/me") return respond(200, identity);
      if (request.url === "/api/personal-brain") return respond(200, { ok: true, brain });
      respond(500, { ok: false, error: "Setup must not reach this route." });
    });
    const cwd = tempDir();
    const existing = path.join(cwd, "patchy.json");
    writeFileSync(existing, '{"instance":"https://other.example","patch":"other"}\n');
    const result = await runCli(["brain", "setup", "--json"], {
      cwd,
      env: { PATCHY_API_URL: instance.url, PATCHY_API_TOKEN: "pp_owner" }
    });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, outcome: "existing", brain });
    expect(readFileSync(existing, "utf8")).toBe(
      '{"instance":"https://other.example","patch":"other"}\n'
    );
    expect(instance.requests.map((request) => request.url)).toEqual([
      "/api/me",
      "/api/personal-brain"
    ]);
  });

  it("retains an unrelated obsolete pending publish rather than discarding it during setup", async () => {
    const instance = await stubInstance((request, respond) => {
      if (request.url === "/api/me") return respond(200, identity);
      if (request.url === "/api/personal-brain") return respond(200, { ok: true, brain: null });
      respond(500, { ok: false, error: "No publication allowed." });
    });
    const dir = tempDir();
    const files = personalBrainFiles(
      instance.url,
      { userId: identity.user.id, companyId: identity.company.id },
      "personal-brain-owner"
    );
    writeFileSync(path.join(dir, "patchy.json"), files["patchy.json"]);
    const attempt = path.join(
      dir,
      ".patchy/publish",
      sha256(instance.url),
      "attempt/obsolete.json"
    );
    mkdirSync(path.dirname(attempt), { recursive: true });
    const contents = '{"request":{"manifest":{"tier":0}}}';
    writeFileSync(attempt, contents);
    const result = await runCli(["brain", "setup", dir, "--json"], {
      env: { PATCHY_API_URL: instance.url, PATCHY_API_TOKEN: "pp_owner" }
    });
    expect(result).toMatchObject({ status: 1, stdout: "" });
    expect(readFileSync(attempt, "utf8")).toBe(contents);
    expect(instance.requests.map((request) => request.url)).toEqual([
      "/api/me",
      "/api/personal-brain"
    ]);
  });

  it.each(["retired", "deleted", "unavailable"])(
    "reports a retained %s Brain without creating a replacement",
    async (state) => {
      const instance = await stubInstance((request, respond) => {
        if (request.url === "/api/me") return respond(200, identity);
        if (request.url === "/api/personal-brain")
          return respond(200, {
            ok: true,
            brain: {
              ...brain,
              state,
              ...(state === "deleted" ? { purgeAt: "2027-01-01T00:00:00Z" } : {})
            }
          });
        respond(500, { ok: false, error: "No replacement allowed." });
      });
      const result = await runCli(["brain", "setup", "/missing/original-brain", "--json"], {
        env: { PATCHY_API_URL: instance.url, PATCHY_API_TOKEN: "pp_owner" }
      });
      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(JSON.parse(result.stderr)).toMatchObject({
        kind: "rejected",
        code: "personal_brain_unavailable",
        error: expect.stringContaining(
          state === "unavailable" ? "Contact Patchy" : `patchy restore --patch ${brain.patchId}`
        )
      });
      expect(instance.requests.map((request) => request.url)).toEqual([
        "/api/me",
        "/api/personal-brain"
      ]);
    }
  );

  it.each(["created", "existing"])(
    "replays a saved private template after a lost response and resolves the %s Brain",
    async (outcome) => {
      let created = false;
      let sends = 0;
      const instance = await stubInstance((request, respond, disconnect) => {
        if (request.url === "/api/personal-brain")
          return respond(200, { ok: true, brain: created ? { ...brain, versionNumber: 1 } : null });
        if (request.url === "/api/publish") {
          if (++sends === 1) return disconnect();
          created = true;
          if (outcome === "existing")
            return respond(409, {
              ok: false,
              code: "personal_brain_exists",
              patchId: brain.patchId,
              error: "Your Personal Brain already exists."
            });
          return respond(201, {
            ...publish(201, brain.patchId, 1),
            scope: "personal",
            audience: { kind: "personal" },
            tier: 2
          });
        }
        projectHandler(request, respond, disconnect);
      });
      const dir = publishTree(instance.url);
      const files = personalBrainFiles(
        instance.url,
        { userId: identity.user.id, companyId: identity.company.id },
        "personal-brain-owner"
      );
      for (const [file, contents] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), contents);
      }
      rmSync(path.join(dir, "server/notes.ts"), { force: true });
      const pkgPath = path.join(dir, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      writeFileSync(
        pkgPath,
        JSON.stringify({
          ...pkg,
          devDependencies: { ...pkg.devDependencies, workerd: workerdVersion }
        })
      );
      symlinkSync(
        path.resolve(packageDir, "../execution/node_modules/workerd"),
        path.join(dir, "node_modules/workerd"),
        "dir"
      );
      const options = {
        cwd: dir,
        env: { PATCHY_API_URL: instance.url, PATCHY_API_TOKEN: "pp_owner" },
        stateDir: tempDir()
      };
      expect((await runCli(["refresh", "--json"], options)).status).toBe(0);
      const args = ["brain", "setup", dir, "--json"];
      const lost = await runCli(args, options);
      expect(lost, lost.stderr).toMatchObject({ status: 3, stdout: "" });
      // Recovery uses saved artifacts even when today's source cannot build.
      writeFileSync(path.join(dir, "src/App.tsx"), "invalid TypeScript after the pending publish");
      const result = await runCli(args, options);
      expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: true,
        outcome,
        brain: { patchId: brain.patchId, initialTemplateVersion: 1, versionNumber: 1 },
        agentAccess: { verified: false }
      });
      const sent = decodePublishRequest(
        instance.requests.find((request) => request.url === "/api/publish")?.body
      );
      expect(sent).toMatchObject({
        personalBrain: { initialTemplateVersion: 4 },
        manifest: { tier: 2, files: {} }
      });
      expect(sent.patchId).toBeUndefined();
      expect(Object.keys(sent.manifest.handlers ?? {}).sort()).toEqual([
        "agent.brief",
        "agent.edit",
        "agent.forget",
        "agent.importSources",
        "agent.inspect",
        "agent.readSource",
        "agent.remember",
        "agent.resolveEvent",
        "agent.search",
        "agent.status",
        "brain.brief",
        "brain.inspect",
        "brain.listLessons",
        "brain.readSource",
        "brain.search",
        "brain.status"
      ]);
      expect(instance.requests.at(-1)?.url).toBe("/api/personal-brain");
      const attempts = instance.requests.filter((request) => request.url === "/api/publish");
      expect(attempts).toHaveLength(2);
      expect(attempts[1]!.body).toEqual(attempts[0]!.body);
    },
    120_000
  );
});

it("requires separate history permission before contacting Codex or reading source content", async () => {
  const result = await runCli(["brain", "import", "--source", "codex", "--json"], {
    env: { PATCHY_API_URL: "http://127.0.0.1:1", PATCHY_API_TOKEN: "pp_owner" }
  });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({ code: "history_permission_required" });
});
