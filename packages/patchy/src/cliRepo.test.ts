// Patch-repo declarations, refresh and init through the bundled CLI.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CURRENT_RELEASE, installCommand } from "@patchy/api";
import { patchChangesBetween } from "@patchy/core/whatsNew";
import { workerdVersion } from "@patchy/api/guest";
import {
  coreProjectSkills,
  exec,
  generateProjectResponse,
  identity,
  localPackageRegistry,
  packageDir,
  patchyLookFiles,
  projectConfig,
  projectConnections,
  projectHandler,
  projectSource,
  projectTree,
  tier2ProjectTree,
  publishTree,
  readJson,
  releaseArtifact,
  requestBarrier,
  require,
  runCli,
  stubInstance,
  tarballPath,
  tempDir,
  treeBytes
} from "./test/cli.js";
import { ManagedProject, ProjectLocked } from "./ManagedProject.js";
import { withWorkerdBuildDeclined } from "./workerdBuild.js";
import toolchain from "./toolchain.json" with { type: "json" };
import { lookRevision, readLookFixture } from "../../../test/look-fixtures.js";

describe("patch-repo commands", () => {
  const env = { PATCHY_API_TOKEN: "pp_project" };

  it.each([["init", "--purpose", "Synthetic notes"], ["refresh"], ["list"]])(
    "refuses %s without a key before making a request",
    async (...args) => {
      const instance = await stubInstance(projectHandler);
      const dir = projectTree(instance.url);
      const result = await runCli([...args, "--api-url", instance.url, "--json"], { cwd: dir });
      expect(result).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, kind: "local" });
      expect(JSON.parse(result.stderr).error).toContain("Run: patchy login");
      expect(instance.requests).toEqual([]);
    }
  );

  it("refuses ambiguous Postgres selection with discovered choices and leaves config unchanged", async () => {
    const connections = [
      projectConnections.connections[0],
      {
        ...projectConnections.connections[0],
        id: "conn-other",
        handle: "other-db",
        description: "Other database",
        hint: "patchy add postgres/other-db"
      }
    ];
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url.split("?")[0] === "/api/connections") return respond(200, { connections });
      projectHandler(request, respond, disconnect);
    });
    const dir = projectTree(instance.url);
    const result = await runCli(["add", "postgres", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 1, stdout: "" });
    const failure = JSON.parse(result.stderr);
    expect(failure.kind).toBe("local");
    expect(failure.error).toContain("patchy list connections");
    expect(failure.error).toContain("patchy add postgres/sales-db");
    expect(failure.error).toContain("patchy add postgres/other-db");
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(projectConfig);
    expect(instance.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);
  });

  it("refuses a disconnected Postgres target without modifying the project", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    const result = await runCli(["add", "postgres/archive-db", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      kind: "rejected",
      code: "connection_not_connected",
      error: `No connected Postgres connection named archive-db. Ask an admin at ${instance.url}/settings/integrations.`
    });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(projectConfig);
    expect(instance.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);
  });

  it.each([
    { status: 404, exit: 2, kind: "rejected", code: "patch_not_openable" },
    { status: 401, exit: 2, kind: "rejected", code: undefined },
    { status: 503, exit: 3, kind: "unreachable", code: undefined }
  ])(
    "preserves shared-source repair guidance without disguising HTTP $status",
    async ({ status, exit, kind, code }) => {
      const instance = await stubInstance((request, respond, disconnect) => {
        if (request.url.split("?")[0] === "/api/patches/directory")
          return respond(status, {
            ok: false,
            error: status === 401 ? "Missing or invalid API token." : "Patch not found."
          });
        projectHandler(request, respond, disconnect);
      });
      const dir = projectTree(instance.url);
      const result = await runCli(["add", "shared-table", "directory/people", "--json"], {
        cwd: dir,
        env
      });
      expect(result).toMatchObject({ status: exit, stdout: "" });
      const failure = JSON.parse(result.stderr);
      expect(failure).toMatchObject({ ok: false, kind });
      expect(failure.code).toBe(code);
      if (status === 404) expect(failure.error).toContain(`${instance.url}/settings/people`);
      expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(projectConfig);
    }
  );

  // Every declarable refusal shares one branch; an unavailable inventory is its own.
  it.each([
    {
      availability: "unshared",
      inventory: {
        tables: [
          {
            ...projectSource.inventory.tables[0],
            shared: false,
            declarable: false,
            reason: "not_shared"
          }
        ],
        stores: []
      },
      code: "patch_not_openable"
    },
    { availability: "unavailable", inventory: null, code: "source_unavailable" }
  ])(
    "refuses a $availability shared source without enumerating connections",
    async ({ inventory, code }) => {
      const instance = await stubInstance((request, respond, disconnect) => {
        if (request.url.split("?")[0] === "/api/patches/directory")
          return respond(200, {
            ...projectSource,
            inventory
          });
        projectHandler(request, respond, disconnect);
      });
      const dir = projectTree(instance.url);
      const result = await runCli(["add", "shared-table", "directory/people", "--json"], {
        cwd: dir,
        env
      });
      expect(result).toMatchObject({ status: inventory === null ? 3 : 2, stdout: "" });
      expect(JSON.parse(result.stderr)).toMatchObject({
        ok: false,
        kind: inventory === null ? "unreachable" : "rejected",
        code
      });
      expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(projectConfig);
      expect(instance.requests.map((request) => request.url)).toEqual([
        "/api/patches/directory?state=all"
      ]);
    }
  );

  it("refreshes the generated client and reports the managed changes as JSON", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    mkdirSync(path.join(dir, "patchy/_generated"), { recursive: true });
    writeFileSync(
      path.join(dir, "patchy/_generated/metadata.json"),
      '{"postgres":{},"shared":{}}\n'
    );
    // As after a rollback past the release that added it: this instance doesn't ship the skill.
    mkdirSync(path.join(dir, ".agents/skills/patchy-later"), { recursive: true });
    writeFileSync(
      path.join(dir, ".agents/skills/patchy-later/SKILL.md"),
      "A later release's skill"
    );
    writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "minimumReleaseAge: 1440\n");
    const result = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      release: { from: CURRENT_RELEASE, to: CURRENT_RELEASE },
      changed: {
        pin: false,
        generated: expect.arrayContaining([
          "patchy/_generated/client.ts",
          "patchy/_generated/index.json",
          "patchy/_generated/manifest.json",
          "patchy/_generated/metadata.json"
        ]),
        skills: [...coreProjectSkills, "patchy-later"].sort(),
        fixtures: []
      },
      warnings: ["Removed the patchy-later skill."]
    });
    expect(existsSync(path.join(dir, ".agents/skills/patchy-later"))).toBe(false);
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      release: CURRENT_RELEASE,
      tier: 1,
      tables: {
        notes: {
          description: "One note per id, with a title.",
          columns: { title: { kind: "text" } }
        }
      },
      uses: {}
    });
    expect(existsSync(path.join(dir, "patchy/_generated/metadata.json"))).toBe(false);
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(projectConfig);
    expect(withWorkerdBuildDeclined("minimumReleaseAge: 1440\n")).toEqual({
      source: readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8")
    });
  });

  // workerdBuild.test.ts owns which layouts are edited; this proves the notice reaches refresh.
  it("leaves a pnpm-workspace.yaml it can't safely edit as written, and says what to add", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    const workspace = "allowBuilds: { # keep me\n}\n";
    writeFileSync(path.join(dir, "pnpm-workspace.yaml"), workspace);
    const result = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout).warnings).toContainEqual(
      expect.stringContaining("Add `workerd: false` under `allowBuilds` in pnpm-workspace.yaml")
    );
    expect(readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8")).toBe(workspace);
  });

  it("swaps in the company's current look at each refresh and leaves an existing styled page alone", async () => {
    let look: Parameters<typeof generateProjectResponse>[1] = patchyLookFiles;
    let unavailable = false;
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url === "/api/sdk/generate" && unavailable)
        return respond(503, { ok: false, code: "source_unavailable", error: "Unavailable." });
      if (request.url === "/api/sdk/generate")
        return respond(200, generateProjectResponse(request.body, look));
      projectHandler(request, respond, disconnect);
    });
    // A repo from before the look: its page has its own style and never imported look.css.
    const dir = publishTree(instance.url);
    const main = path.join(dir, "src/main.tsx");
    writeFileSync(main, readFileSync(main, "utf8").replace(/^import "[^"]+look\.css";\n/, ""));
    writeFileSync(path.join(dir, "src/styles.css"), "body { background: #fff0f5; }\n");
    const page = () => ({
      src: treeBytes(path.join(dir, "src")),
      html: readFileSync(path.join(dir, "index.html"))
    });
    const before = page();
    const generated = (name: string) => path.join(dir, "patchy/_generated", name);
    const options = { cwd: dir, env, stateDir: tempDir() };

    expect(await runCli(["refresh", "--json"], options)).toMatchObject({ status: 0 });
    expect(readFileSync(generated("look.css"), "utf8")).toBe(patchyLookFiles["look.css"]);
    expect(existsSync(generated("logo.svg"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-look/SKILL.md"))).toBe(true);

    const logo =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';
    const company = { "look.css": readLookFixture("linear")["look.css"], "logo.svg": logo };
    look = company;
    const swapped = await runCli(["refresh", "--json"], options);
    expect(swapped, swapped.stderr).toMatchObject({ status: 0 });
    expect(JSON.parse(swapped.stdout).changed.generated).toEqual(
      expect.arrayContaining(["patchy/_generated/look.css", "patchy/_generated/logo.svg"])
    );
    expect(readFileSync(generated("look.css"), "utf8")).toBe(company["look.css"]);
    expect(readFileSync(generated("logo.svg"), "utf8")).toBe(logo);

    // An interrupted generation keeps the look the repo already had.
    look = patchyLookFiles;
    unavailable = true;
    expect((await runCli(["refresh", "--json"], options)).status).not.toBe(0);
    expect(readFileSync(generated("look.css"), "utf8")).toBe(company["look.css"]);
    expect(readFileSync(generated("logo.svg"), "utf8")).toBe(logo);

    // Back to no company look: the Patchy look returns and the company's logo goes.
    unavailable = false;
    expect(await runCli(["refresh", "--json"], options)).toMatchObject({ status: 0 });
    expect(readFileSync(generated("look.css"), "utf8")).toBe(patchyLookFiles["look.css"]);
    expect(existsSync(generated("logo.svg"))).toBe(false);
    expect(page()).toEqual(before);
  });

  it("tells a page that imports the look about the revision refresh brings in", async () => {
    const follow =
      "Colours and fonts follow; to restyle this tool's components, ask your agent to update it to the current look.";
    let look: Parameters<typeof generateProjectResponse>[1] = {
      ...patchyLookFiles,
      revision: lookRevision(7, "first green")
    };
    let identityRefused = false;
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url === "/api/sdk/generate")
        return respond(200, generateProjectResponse(request.body, look));
      if (request.url === "/api/me" && identityRefused)
        return respond(429, { ok: false, code: "rate_limited", error: "Too many requests." });
      projectHandler(request, respond, disconnect);
    });
    const dir = publishTree(instance.url);
    const options = { cwd: dir, env, stateDir: tempDir() };
    const refresh = async (args: string[] = []) => {
      const result = await runCli(["refresh", ...args], options);
      expect(result, result.stderr).toMatchObject({ status: 0 });
      return result.stdout;
    };
    const warnings = async () => JSON.parse(await refresh(["--json"])).warnings;
    await refresh();

    look = { ...patchyLookFiles, revision: lookRevision(8, "darker green") };
    expect(await warnings()).toEqual([
      `Patchy Dev's look changed, rev 7 → 8 by Sam: darker green. ${follow}`
    ]);
    // A restore credits whoever restored, not the revision's author.
    const restored = {
      by: { id: "usr_ada", name: "Ada" },
      at: "2026-10-08T10:00:00.000Z",
      note: "rev 8 failed dark mode"
    };
    look = { ...patchyLookFiles, revision: lookRevision(7, "first green"), restored };
    expect(await warnings()).toEqual([
      `Patchy Dev's look changed, rev 8 → 7, restored by Ada: rev 8 failed dark mode. ${follow}`
    ]);
    // The notice is advisory: without the company's name it still lands, and so does the look.
    identityRefused = true;
    look = { ...patchyLookFiles, revision: lookRevision(8, "darker green") };
    expect((await refresh()).split("\n")[0]).toBe(
      `The company's look changed, rev 7 → 8 by Sam: darker green. ${follow}`
    );

    // A page that swapped the import for its own stylesheet hears nothing.
    const main = path.join(dir, "src/main.tsx");
    writeFileSync(main, readFileSync(main, "utf8").replace(/^import "[^"]+look\.css";\n/, ""));
    writeFileSync(path.join(dir, "src/styles.css"), "body { background: #fff0f5; }\n");
    look = { ...patchyLookFiles, revision: lookRevision(9, "rebrand") };
    expect(await warnings()).toEqual([]);
  }, 60_000);

  it("announces newly available capabilities once without rewriting company source", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = publishTree(instance.url);
    const options = { cwd: dir, env, stateDir: tempDir() };
    const app = path.join(dir, "src/App.tsx");
    const source = readFileSync(app, "utf8");
    const first = await runCli(["refresh", "--json"], options);
    expect(first, first.stderr).toMatchObject({ status: 0 });
    expect(JSON.parse(first.stdout).addedCapabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "core.preact",
          runs: expect.any(String),
          limits: expect.any(String)
        })
      ])
    );
    const repeated = await runCli(["refresh", "--json"], options);
    expect(repeated, repeated.stderr).toMatchObject({ status: 0 });
    expect(JSON.parse(repeated.stdout).addedCapabilities).toEqual([]);
    const indexPath = path.join(dir, "patchy/_generated/index.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    index.capabilities = index.capabilities.filter(
      (entry: { id: string }) => entry.id !== "core.preact"
    );
    writeFileSync(indexPath, JSON.stringify(index));
    const upgrade = await runCli(["refresh", "--json"], options);
    expect(upgrade, upgrade.stderr).toMatchObject({ status: 0 });
    expect(JSON.parse(upgrade.stdout).addedCapabilities).toEqual([
      expect.objectContaining({ id: "core.preact", runs: "Page", limits: expect.any(String) })
    ]);
    expect(readFileSync(app, "utf8")).toBe(source);
  });

  it("lists what the releases a refresh crosses change for an existing patch, then nothing", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    mkdirSync(path.join(dir, "patchy/_generated"), { recursive: true });
    // The repo's last generation, as release 29 wrote it.
    writeFileSync(
      path.join(dir, "patchy/_generated/index.json"),
      JSON.stringify({ release: "0.29.0" })
    );
    const crossed = patchChangesBetween(29, Number(CURRENT_RELEASE.split(".")[1])).map(
      ({ release, change }) => `Changed in 0.${release}.0: ${change}`
    );
    expect(crossed.length).toBeGreaterThan(1);
    const upgrade = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(upgrade, upgrade.stderr).toMatchObject({ status: 0 });
    const { warnings } = JSON.parse(upgrade.stdout);
    expect(warnings.filter((line: string) => line.startsWith("Changed in "))).toEqual(crossed);
    const repeated = await runCli(["refresh"], { cwd: dir, env });
    expect(repeated, repeated.stderr).toMatchObject({ status: 0 });
    expect(repeated.stdout).not.toContain("Changed in ");
  });

  it("adds the sole connected Postgres declaration without overwriting fixtures", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    mkdirSync(path.join(dir, "fixtures"));
    const fixture = "-- Builder-owned synthetic rows.\n";
    writeFileSync(path.join(dir, "fixtures/postgres-sales-db.sql"), fixture);
    const result = await runCli(["add", "postgres", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      alias: "salesDb",
      declaration: { kind: "postgres", handle: "sales-db" },
      generated: expect.arrayContaining([
        "patchy/_generated/client.ts",
        "patchy/_generated/manifest.json",
        "patchy/_generated/uses/salesDb.ts",
        "patchy/_generated/context/salesDb.md"
      ]),
      skills: [...coreProjectSkills, "patchy-postgres", "patchy-server"].sort()
    });
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: {
        salesDb: { kind: "postgres", handle: "sales-db", id: "conn-sales", revision: 1 }
      }
    });
    expect(readFileSync(path.join(dir, "fixtures/postgres-sales-db.sql"), "utf8")).toBe(fixture);
  });

  it("adds a PostHog declaration with its client and skill, and no fixture", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const result = await runCli(["add", "posthog/product", "--as", "analytics", "--json"], {
      cwd: dir,
      env
    });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      alias: "analytics",
      declaration: { kind: "posthog", handle: "product" },
      generated: expect.arrayContaining([
        "patchy/_generated/uses/analytics.ts",
        "patchy/_generated/context/analytics.md"
      ]),
      skills: [...coreProjectSkills, "patchy-posthog", "patchy-server"].sort()
    });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toContain(
      '"analytics": { kind: "posthog", handle: "product" }'
    );
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: { analytics: { kind: "posthog", handle: "product", id: "conn-product", revision: 1 } }
    });
    expect(existsSync(path.join(dir, "fixtures"))).toBe(false);
    // Only a connected PostHog connection of that name is added; Postgres ones never are.
    const missing = await runCli(["add", "posthog/sales-db", "--json"], { cwd: dir, env });
    expect(missing).toMatchObject({ status: 2, stdout: "" });
    expect(JSON.parse(missing.stderr)).toMatchObject({ code: "connection_not_connected" });
  });

  it("adds a Pidgeon declaration with its client and skill, and removes them again", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const result = await runCli(["add", "pidgeon/support", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      alias: "support",
      declaration: { kind: "pidgeon", handle: "support" },
      generated: expect.arrayContaining([
        "patchy/_generated/uses/support.ts",
        "patchy/_generated/context/support.md"
      ]),
      skills: [...coreProjectSkills, "patchy-pidgeon", "patchy-server"].sort()
    });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toContain(
      '"support": { kind: "pidgeon", handle: "support" }'
    );
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: { support: { kind: "pidgeon", handle: "support", id: "conn-support", revision: 1 } }
    });
    expect(readFileSync(path.join(dir, "patchy/_generated/context/support.md"), "utf8")).toContain(
      "Address: <code>support@acme.example</code>"
    );
    expect(readFileSync(path.join(dir, "patchy/_generated/uses/support.ts"), "utf8")).toContain(
      'export const address = "support@acme.example";'
    );
    expect(existsSync(path.join(dir, ".agents/skills/patchy-pidgeon/SKILL.md"))).toBe(true);
    expect(existsSync(path.join(dir, "fixtures"))).toBe(false);
    // Only a connected Pidgeon connection of that name is added.
    const missing = await runCli(["add", "pidgeon/product", "--json"], { cwd: dir, env });
    expect(missing).toMatchObject({ status: 2, stdout: "" });
    expect(JSON.parse(missing.stderr)).toMatchObject({ code: "connection_not_connected" });
    const removed = await runCli(["remove", "support", "--json"], { cwd: dir, env });
    expect(removed).toMatchObject({ status: 0, stderr: "" });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).not.toContain("pidgeon");
    expect(existsSync(path.join(dir, "patchy/_generated/context/support.md"))).toBe(false);
    expect(existsSync(path.join(dir, "patchy/_generated/uses/support.ts"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-pidgeon"))).toBe(false);
  });

  it("adds an Attio declaration with its context and skill, and removes them again", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const result = await runCli(["add", "attio/crm", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      alias: "crm",
      declaration: { kind: "attio", handle: "crm" },
      generated: expect.arrayContaining([
        "patchy/_generated/uses/crm.ts",
        "patchy/_generated/context/crm.md"
      ]),
      skills: [...coreProjectSkills, "patchy-attio", "patchy-server"].sort()
    });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toContain(
      '"crm": { kind: "attio", handle: "crm" }'
    );
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: { crm: { kind: "attio", handle: "crm", id: "conn-crm", revision: 1 } }
    });
    const context = readFileSync(path.join(dir, "patchy/_generated/context/crm.md"), "utf8");
    expect(context).toContain("### <code>deals</code>: <code>Deals</code>");
    expect(context).toContain(
      "- <code>stage</code> (status): <code>Deal stage</code>. Options: <code>Lead</code>, <code>Won 🎉</code>"
    );
    expect(existsSync(path.join(dir, ".agents/skills/patchy-attio/SKILL.md"))).toBe(true);
    expect(existsSync(path.join(dir, "fixtures"))).toBe(false);
    const removed = await runCli(["remove", "crm", "--json"], { cwd: dir, env });
    expect(removed).toMatchObject({ status: 0, stderr: "" });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).not.toContain("attio");
    expect(existsSync(path.join(dir, "patchy/_generated/context/crm.md"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-attio"))).toBe(false);
  });

  it("adds an IMAP declaration with its context and skill, and removes them again", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const result = await runCli(["add", "email/invoices", "--as", "mail", "--json"], {
      cwd: dir,
      env
    });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      alias: "mail",
      declaration: { kind: "imap", handle: "invoices" },
      generated: expect.arrayContaining([
        "patchy/_generated/uses/mail.ts",
        "patchy/_generated/context/mail.md"
      ]),
      skills: [...coreProjectSkills, "patchy-email", "patchy-server"].sort()
    });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toContain(
      '"mail": { kind: "email", handle: "invoices" }'
    );
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: { mail: { kind: "imap", handle: "invoices", id: "conn-invoices", revision: 1 } }
    });
    const context = readFileSync(path.join(dir, "patchy/_generated/context/mail.md"), "utf8");
    expect(context).toContain(
      "Mailbox: <code>invoices@acme.example</code> at <code>imap.example.com</code>, port 993 (TLS)"
    );
    expect(context).toContain("- <code>Sent</code> (\\Sent)");
    expect(existsSync(path.join(dir, ".agents/skills/patchy-email/SKILL.md"))).toBe(true);
    expect(existsSync(path.join(dir, "fixtures"))).toBe(false);
    const removed = await runCli(["remove", "mail", "--json"], { cwd: dir, env });
    expect(removed).toMatchObject({ status: 0, stderr: "" });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).not.toContain("email");
    expect(existsSync(path.join(dir, "patchy/_generated/context/mail.md"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-email"))).toBe(false);
  });

  it("keeps a repo that calls email imap as it is, and takes either name typed", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    // As a release from before the name left it: the older kind, and the skill under the older name.
    const config = path.join(dir, "patchy.config.ts");
    const older = readFileSync(config, "utf8").replace(
      /uses: \{\}/,
      'uses: { mail: { kind: "imap", handle: "invoices" } }'
    );
    expect(older).toContain('kind: "imap"');
    writeFileSync(config, older);
    mkdirSync(path.join(dir, ".agents/skills/patchy-imap"), { recursive: true });
    writeFileSync(path.join(dir, ".agents/skills/patchy-imap/SKILL.md"), "An earlier release's.\n");
    const refreshed = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(refreshed).toMatchObject({ status: 0 });
    expect(JSON.parse(refreshed.stdout).warnings).toContain(
      "Removed the patchy-imap skill, which is now patchy-email. Update AGENTS.md if it names the old one."
    );
    expect(readFileSync(config, "utf8")).toBe(older);
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: { mail: { kind: "imap", handle: "invoices", id: "conn-invoices", revision: 1 } }
    });
    expect(existsSync(path.join(dir, ".agents/skills/patchy-imap"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-email/SKILL.md"))).toBe(true);
    const added = await runCli(["add", "imap/invoices", "--as", "inbox", "--json"], {
      cwd: dir,
      env
    });
    expect(added).toMatchObject({ status: 0 });
    expect(readFileSync(config, "utf8")).toContain(
      '"inbox": { kind: "email", handle: "invoices" }'
    );
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: { mail: { kind: "imap" }, inbox: { kind: "imap" } }
    });
  });

  it("adds a model role with the client its kind gives, and says why a paused one isn't added", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const config = readFileSync(path.join(dir, "patchy.config.ts"), "utf8");
    // A role whose provider is paused reads as paused, in the listing's own words, and nothing
    // is written; nor is one the instance doesn't list, as one outside the builder's audience.
    for (const [handle, said] of [
      ["writer", "models/writer isn't connected. Its model provider is paused."],
      ["nobody", "No connected model role named nobody."]
    ] as const) {
      const refused = await runCli(["add", `models/${handle}`, "--json"], { cwd: dir, env });
      expect(refused).toMatchObject({ status: 2, stdout: "" });
      const failure = JSON.parse(refused.stderr);
      expect(failure).toMatchObject({ kind: "rejected", code: "connection_not_connected" });
      expect(failure.error).toContain(said);
      expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(config);
    }
    expect(instance.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);

    const result = await runCli(["add", "models/triage", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      alias: "triage",
      declaration: { kind: "models", handle: "triage" },
      generated: expect.arrayContaining([
        "patchy/_generated/uses/triage.ts",
        "patchy/_generated/context/triage.md"
      ])
    });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toContain(
      '"triage": { kind: "models", handle: "triage" }'
    );
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: { triage: { kind: "models", handle: "triage", id: "conn-triage", revision: 1 } }
    });
    // A decision role's client has decide alone, and the build learns its kind from the index.
    expect(readFileSync(path.join(dir, "patchy/_generated/uses/triage.ts"), "utf8")).toContain(
      "export type Client = DecisionClient;"
    );
    expect(readJson(path.join(dir, "patchy/_generated/index.json"))).toMatchObject({
      uses: [expect.objectContaining({ alias: "triage", modelKind: "decision" })]
    });

    // In text, under another alias: the same declaration, with what it wrote.
    const text = await runCli(["add", "models/triage", "--as", "router"], { cwd: dir, env });
    expect(text).toMatchObject({ status: 0, stderr: "" });
    expect(text.stdout).toContain("Added router.");
    expect(text.stdout).toContain("patchy/_generated/uses/router.ts");
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toContain(
      '"router": { kind: "models", handle: "triage" }'
    );

    // Its alias is taken now, so adding it again without --as writes nothing.
    const added = readFileSync(path.join(dir, "patchy.config.ts"), "utf8");
    const again = await runCli(["add", "models/triage", "--json"], { cwd: dir, env });
    expect(again).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(again.stderr).error).toContain('alias "triage" already exists');
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(added);
  });

  it("installs the models skill with a role and removes it with the last one", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const skill = path.join(dir, ".agents/skills/patchy-models/SKILL.md");
    const added = await runCli(["add", "models/triage", "--json"], { cwd: dir, env });
    expect(added).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(added.stdout)).toMatchObject({
      skills: [...coreProjectSkills, "patchy-models", "patchy-server"].sort()
    });
    expect(readFileSync(skill, "utf8")).toContain("name: patchy-models");
    const second = await runCli(["add", "models/triage", "--as", "router", "--json"], {
      cwd: dir,
      env
    });
    expect(second).toMatchObject({ status: 0, stderr: "" });
    // Another role keeps it; the last one takes it along.
    const first = await runCli(["remove", "triage", "--json"], { cwd: dir, env });
    expect(first).toMatchObject({ status: 0, stderr: "" });
    expect(existsSync(skill)).toBe(true);
    const last = await runCli(["remove", "router", "--json"], { cwd: dir, env });
    expect(last).toMatchObject({ status: 0, stderr: "" });
    expect(existsSync(path.join(dir, ".agents/skills/patchy-models"))).toBe(false);
    expect(existsSync(path.join(dir, "patchy/_generated/uses/router.ts"))).toBe(false);
  });

  it("drops the models skill on refresh once the last role is edited out by hand", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const config = path.join(dir, "patchy.config.ts");
    const without = readFileSync(config, "utf8");
    const added = await runCli(["add", "models/triage", "--json"], { cwd: dir, env });
    expect(added).toMatchObject({ status: 0, stderr: "" });
    expect(existsSync(path.join(dir, ".agents/skills/patchy-models/SKILL.md"))).toBe(true);
    writeFileSync(config, without);
    const refreshed = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(refreshed).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(refreshed.stdout)).toMatchObject({
      ok: true,
      warnings: ["Removed the patchy-models skill."]
    });
    expect(existsSync(path.join(dir, ".agents/skills/patchy-models"))).toBe(false);
  });

  it("adds the one connected role for a bare patchy add models, and says why it can't otherwise", async () => {
    const role = (handle: string, status: "connected" | "disconnected", hint: string) => ({
      id: `conn-${handle}`,
      handle,
      integration: "models",
      description: `The ${handle} role`,
      status,
      ...(status === "connected" ? {} : { reason: "not_connected" }),
      kind: handle === "triage" ? "decision" : "text",
      hint
    });
    const listing = (connections: ReadonlyArray<unknown>) =>
      stubInstance((request, respond, disconnect) => {
        if (request.url?.startsWith("/api/connections?") === true)
          return respond(200, { connections });
        projectHandler(request, respond, disconnect);
      });
    const paused =
      "It's paused. Ask an administrator to resume it at /settings/integrations/models.";

    // One connected role among stopped ones is the one it takes.
    const one = await listing([
      role("triage", "connected", "patchy add models/triage"),
      role("writer", "disconnected", paused)
    ]);
    const oneDir = tier2ProjectTree(one.url);
    const taken = await runCli(["add", "models", "--json"], { cwd: oneDir, env });
    expect(taken).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(taken.stdout)).toMatchObject({
      alias: "triage",
      declaration: { kind: "models", handle: "triage" }
    });

    // Several are listed to choose from, and nothing is written.
    const several = await listing([
      role("triage", "connected", "patchy add models/triage"),
      role("writer", "connected", "patchy add models/writer")
    ]);
    const severalDir = tier2ProjectTree(several.url);
    const config = readFileSync(path.join(severalDir, "patchy.config.ts"), "utf8");
    const choose = await runCli(["add", "models", "--json"], { cwd: severalDir, env });
    expect(choose).toMatchObject({ status: 1, stdout: "" });
    const choices = JSON.parse(choose.stderr).error;
    expect(choices).toContain("Choose a model role from patchy list connections:");
    expect(choices).toContain("patchy add models/triage · The triage role");
    expect(choices).toContain("patchy add models/writer · The writer role");
    expect(readFileSync(path.join(severalDir, "patchy.config.ts"), "utf8")).toBe(config);

    // None to take: the only role listed says it's paused, and with none listed there's none.
    for (const [connections, said] of [
      [[role("writer", "disconnected", paused)], `models/writer isn't connected. ${paused}`],
      [[], "No connected model role. Ask an admin at "]
    ] as const) {
      const none = await listing(connections);
      const noneDir = tier2ProjectTree(none.url);
      const refused = await runCli(["add", "models", "--json"], { cwd: noneDir, env });
      expect(refused).toMatchObject({ status: 2, stdout: "" });
      expect(JSON.parse(refused.stderr)).toMatchObject({ code: "connection_not_connected" });
      expect(JSON.parse(refused.stderr).error).toContain(said);
      expect(none.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);
    }
  });

  it("names one admin address when a role's refusal names the Models page, as any other's two", async () => {
    const refusals = {
      triage:
        "Model role triage's model provider is paused. Ask an administrator to resume the provider at /settings/integrations/models.",
      // No admin page fixes a provider this server doesn't know, so none is named after it.
      unknown: "Model role triage's model provider isn't available on this server.",
      "sales-db":
        "Postgres connection sales-db is not connected. Ask an administrator at /settings/integrations."
    };
    for (const [target, refused] of [
      ["models/triage", refusals.triage],
      ["models/triage", refusals.unknown],
      ["postgres/sales-db", refusals["sales-db"]]
    ] as const) {
      const instance = await stubInstance((request, respond, disconnect) => {
        if (request.url === "/api/sdk/generate")
          return respond(422, { ok: false, code: "connection_not_connected", error: refused });
        projectHandler(request, respond, disconnect);
      });
      const dir = tier2ProjectTree(instance.url);
      const result = await runCli(["add", target, "--json"], { cwd: dir, env });
      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(JSON.parse(result.stderr).error).toBe(
        target === "models/triage"
          ? refused
          : `${refused}\nAsk an admin at ${instance.url}/settings/integrations.`
      );
    }
  });

  it("adds the unstamped member directory and refuses removal until member columns are gone", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const added = await runCli(["add", "members", "--json"], { cwd: dir, env });
    expect(added).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(added.stdout)).toMatchObject({
      alias: "members",
      declaration: { kind: "members" },
      skills: expect.arrayContaining(["patchy-members"])
    });
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toHaveProperty("uses", {
      members: { kind: "members" }
    });
    expect(readJson(path.join(dir, "patchy/_generated/index.json"))).toHaveProperty("uses", []);
    const configPath = path.join(dir, "patchy.config.ts");
    const memberColumns = `import { defineConfig, members, table, t } from "patchy/config";
export default defineConfig({ name: "member-assignments", tier: 2, uses: { members: members() },
tables: { tasks: table("Assigned tasks.", { owner: t.member().optional() }) } });`;
    writeFileSync(configPath, memberColumns);
    const refused = await runCli(["remove", "members", "--json"], { cwd: dir, env });
    expect(refused).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(refused.stderr)).toMatchObject({ kind: "local", code: "invalid_manifest" });
    expect(readFileSync(configPath, "utf8")).toBe(memberColumns);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-members/SKILL.md"))).toBe(true);
    writeFileSync(
      configPath,
      memberColumns.replace("t.member().optional()", "t.text().optional()")
    );
    const removed = await runCli(["remove", "members", "--json"], { cwd: dir, env });
    expect(removed).toMatchObject({ status: 0, stderr: "" });
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toHaveProperty("uses", {});
    expect(existsSync(path.join(dir, ".agents/skills/patchy-members"))).toBe(false);
    expect(instance.requests.some((request) => request.url.startsWith("/api/connections"))).toBe(
      false
    );
  });

  it("refuses a declaration on a tier 1 repo before generation, naming tier 2 handlers", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    for (const target of ["members", "posthog/product"]) {
      const result = await runCli(["add", target, "--json"], { cwd: dir, env });
      expect(result).toMatchObject({ status: 1, stdout: "" });
      const refusal = JSON.parse(result.stderr);
      expect(refusal).toMatchObject({ kind: "local", code: "tier_mismatch" });
      expect(refusal.error).toContain("uses requires tier 2");
      expect(refusal.error).toContain("server handlers");
      expect(refusal.error).toContain("patchy.config.ts is unchanged");
      expect(refusal.error).not.toContain("delete them all");
    }
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(projectConfig);
    expect(instance.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);
  });

  it("leads a tier 1 repo that already declares several uses out by editing its config", async () => {
    const instance = await stubInstance(projectHandler);
    const declared = projectConfig.replace(
      "uses: {}",
      'uses: { members: { kind: "members" }, analytics: { kind: "posthog", handle: "product" } }'
    );
    const dir = projectTree(instance.url, declared);
    // Removing one leaves the other, which tier 1 still can't declare.
    const removed = await runCli(["remove", "analytics", "--json"], { cwd: dir, env });
    expect(removed).toMatchObject({ status: 1, stdout: "" });
    const refusal = JSON.parse(removed.stderr);
    expect(refusal).toMatchObject({ kind: "local", code: "tier_mismatch" });
    expect(refusal.error).toContain('cannot declare "members"');
    expect(refusal.error).toContain("delete them all from uses in patchy.config.ts");
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(declared);
    // As the refusal says: delete them all from uses, then refresh.
    writeFileSync(path.join(dir, "patchy.config.ts"), projectConfig);
    const refreshed = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(refreshed, refreshed.stderr).toMatchObject({ status: 0 });
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toHaveProperty("uses", {});
  });

  it("refuses a renamed member directory before generation", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    const result = await runCli(["add", "members", "--as", "people", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 1, stdout: "" });
    expect(instance.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);
  });

  it("adds and stamps a shared store by canonical id, then removes it without touching fixtures", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = tier2ProjectTree(instance.url);
    const fixture = path.join(dir, "fixtures/shared-assets");
    mkdirSync(path.join(fixture, "nested"), { recursive: true });
    const invented = Buffer.from([0, 255, 10]);
    writeFileSync(path.join(fixture, "nested/photo.bin"), invented);
    const added = await runCli(
      ["add", "shared-store", "directory/photos", "--as", "assets", "--json"],
      { cwd: dir, env }
    );
    expect(added).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(added.stdout)).toMatchObject({
      alias: "assets",
      declaration: { kind: "sharedStore", patchId: "abcdefghijkl", store: "photos" }
    });
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({
      uses: {
        assets: {
          kind: "sharedStore",
          patchId: "abcdefghijkl",
          store: "photos",
          id: "abcdefghijkl/photos",
          revision: 3
        }
      }
    });
    expect(existsSync(path.join(fixture, "README.md"))).toBe(false);
    expect(readFileSync(path.join(fixture, "nested/photo.bin"))).toEqual(invented);
    const removed = await runCli(["remove", "assets", "--json"], { cwd: dir, env });
    expect(removed).toMatchObject({ status: 0, stderr: "" });
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({ uses: {} });
    expect(existsSync(path.join(dir, "patchy/_generated/uses/assets.ts"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-shared-stores"))).toBe(false);
    expect(readFileSync(path.join(fixture, "nested/photo.bin"))).toEqual(invented);
    expect(instance.requests.some((request) => request.url.startsWith("/api/connections"))).toBe(
      false
    );
  });

  it("refuses a shared but undeclarable store before generation", async () => {
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url.split("?")[0] === "/api/patches/directory")
        return respond(200, {
          ...projectSource,
          inventory: {
            tables: [],
            stores: [
              {
                ...projectSource.inventory.stores[0],
                shared: true,
                declarable: false,
                reason: "source_off"
              }
            ]
          }
        });
      projectHandler(request, respond, disconnect);
    });
    const dir = projectTree(instance.url);
    const result = await runCli(["add", "shared-store", "directory/photos", "--json"], {
      cwd: dir,
      env
    });
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(JSON.parse(result.stderr)).toMatchObject({ code: "patch_not_openable" });
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(projectConfig);
    expect(instance.requests.map((request) => request.url)).toEqual([
      "/api/patches/directory?state=all"
    ]);
  });

  it("removes the declaration, generated surface and last integration skill, but keeps its fixture", async () => {
    const instance = await stubInstance(projectHandler);
    const source = projectConfig.replace(
      "uses: {}",
      'uses: { salesDb: { kind: "postgres", handle: "sales-db" } }'
    );
    const dir = projectTree(instance.url, source);
    for (const name of ["patchy/_generated/uses", ".agents/skills/patchy-postgres", "fixtures"])
      mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, "patchy/_generated/uses/salesDb.ts"), "old generated surface");
    writeFileSync(path.join(dir, ".agents/skills/patchy-postgres/SKILL.md"), "old project skill");
    const fixture = "-- Builder-owned synthetic rows.\n";
    writeFileSync(path.join(dir, "fixtures/postgres-sales-db.sql"), fixture);
    const result = await runCli(["remove", "salesDb", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      alias: "salesDb",
      removed: ["salesDb"]
    });
    expect(readJson(path.join(dir, "patchy/_generated/manifest.json"))).toMatchObject({ uses: {} });
    expect(existsSync(path.join(dir, "patchy/_generated/uses/salesDb.ts"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-postgres"))).toBe(false);
    expect(readFileSync(path.join(dir, "fixtures/postgres-sales-db.sql"), "utf8")).toBe(fixture);
  });

  it.each([
    {
      args: ["postgres/sales-db"],
      declaration: '"salesDb": {"kind":"postgres","handle":"sales-db"},'
    },
    {
      args: ["shared-store", "directory/photos"],
      declaration: '"photos": {"kind":"sharedStore","patchId":"abcdefghijkl","store":"photos"},'
    },
    {
      args: ["shared-table", "directory/people"],
      declaration: '"people": {"kind":"sharedTable","patchId":"abcdefghijkl","table":"people"},'
    }
  ])(
    "refuses add $args on a spread with a canonical copy-ready insertion",
    async ({ args, declaration }) => {
      const instance = await stubInstance(projectHandler);
      const source =
        'import { defineConfig } from "patchy/config";\n' +
        "const existing = {};\n" +
        'export default defineConfig({ name: "cli-project", tier: 1, tables: {}, files: {},\n' +
        "  uses: {\n" +
        "    ...existing // Builder-owned declarations.\n" +
        "  }\n});\n";
      const dir = projectTree(instance.url, source);
      const result = await runCli(["add", ...args, "--json"], { cwd: dir, env });
      expect(result).toMatchObject({ status: 1, stdout: "" });
      const failure = JSON.parse(result.stderr);
      expect(failure).toMatchObject({ ok: false, kind: "local" });
      expect(failure.error).toContain("patchy.config.ts:5:");
      expect(failure.error.split("\n")).toContain("    ...existing // Builder-owned declarations.");
      expect(failure.error).toContain(declaration);
      expect(failure.error).toContain("patchy refresh");
      expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(source);
      expect(instance.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);
      if (args[0] === "shared-table" || args[0] === "shared-store")
        expect(
          instance.requests.some((request) => request.url.startsWith("/api/connections"))
        ).toBe(false);
    }
  );

  it.each([false, true])(
    "preserves generated bytes and concurrent author edits after refused refresh (pin changes: %s)",
    async (pinChanges) => {
      const barrier = requestBarrier();
      const tarball = readFileSync(
        path.join(packageDir, `artifacts/patchy-${CURRENT_RELEASE}-${releaseArtifact.digest}.tgz`)
      );
      const instance = await stubInstance(
        (request, respond, disconnect) => {
          if (request.url === "/api/sdk/generate")
            return barrier.handler(request, respond, disconnect);
          projectHandler(request, respond, disconnect);
        },
        () => CURRENT_RELEASE,
        tarball
      );
      const dir = projectTree(instance.url);
      const originalPin = `${instance.url}${pinChanges ? `/sdk/patchy-${CURRENT_RELEASE}-${"0".repeat(64)}.tgz` : tarballPath}`;
      const originalPackage = {
        name: "cli-project",
        private: true,
        type: "module",
        devDependencies: { patchy: originalPin }
      };
      writeFileSync(path.join(dir, "package.json"), JSON.stringify(originalPackage) + "\n");
      mkdirSync(path.join(dir, "patchy/_generated/uses"), { recursive: true });
      writeFileSync(path.join(dir, "patchy/_generated/client.ts"), "previous generated client\n");
      writeFileSync(
        path.join(dir, "patchy/_generated/uses/previous.ts"),
        Buffer.from([0, 255, 10])
      );
      const generatedBefore = treeBytes(path.join(dir, "patchy/_generated"));
      const running = runCli(["refresh", "--json"], {
        cwd: dir,
        env: {
          ...env,
          pnpm_config_registry: instance.url,
          pnpm_config_store_dir: path.join(tempDir(), "store"),
          pnpm_config_cache_dir: path.join(tempDir(), "cache"),
          pnpm_config_update_notifier: "false"
        }
      });
      const held = await barrier.wait(running);
      const authoredConfig = `${projectConfig}\n// A new author edit while generation is pending.\n`;
      writeFileSync(path.join(dir, "patchy.config.ts"), authoredConfig);
      const authoredPackage = {
        ...originalPackage,
        scripts: { typecheck: "tsc --noEmit", notes: "echo builder-owned" },
        description: "An author edit made after the release pin changed",
        devDependencies: { patchy: `${instance.url}${tarballPath}` }
      };
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify(authoredPackage, null, 2) + "\n"
      );
      held.respond(422, {
        ok: false,
        error: "Source access was revoked.",
        code: "patch_not_openable"
      });
      const result = await running;
      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(JSON.parse(result.stderr)).toMatchObject({
        ok: false,
        kind: "rejected",
        code: "patch_not_openable"
      });
      expect(treeBytes(path.join(dir, "patchy/_generated"))).toEqual(generatedBefore);
      expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(authoredConfig);
      expect(readJson(path.join(dir, "package.json"))).toEqual({
        ...authoredPackage,
        devDependencies: { patchy: originalPin }
      });
    }
  );

  it("relays why pnpm could not install the release when refresh fails", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    const originalPin = `${instance.url}/sdk/patchy-${CURRENT_RELEASE}-${"0".repeat(64)}.tgz`;
    const originalPackage = JSON.stringify({ devDependencies: { patchy: originalPin } }) + "\n";
    writeFileSync(path.join(dir, "package.json"), originalPackage);
    const result = await runCli(["refresh", "--json"], {
      cwd: dir,
      env: {
        ...env,
        pnpm_config_registry: instance.url,
        pnpm_config_store_dir: path.join(tempDir(), "store"),
        pnpm_config_cache_dir: path.join(tempDir(), "cache"),
        pnpm_config_update_notifier: "false"
      }
    });
    expect(result).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      kind: "local",
      error: expect.stringMatching(
        /^Dependency installation failed; the previous project set is preserved\.\npnpm: .*404/
      )
    });
    expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(originalPackage);
  });

  it("tells a refresh that another live command holds the repo, in text and JSON", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    const holder = await ManagedProject.begin(dir);
    try {
      const json = await runCli(["refresh", "--json"], { cwd: dir, env });
      expect(json).toMatchObject({ status: 1, stdout: "" });
      expect(JSON.parse(json.stderr)).toEqual({
        ok: false,
        kind: "local",
        error: new ProjectLocked({ holder: "live" }).message
      });
      const text = await runCli(["refresh"], { cwd: dir, env });
      expect(text.status).toBe(1);
      expect(text.stderr).toContain(new ProjectLocked({ holder: "live" }).message);
    } finally {
      await holder.finish(false);
    }
  });

  it("reinstalls matching pins after a killed refresh, then clears its lock and transaction", async () => {
    const instance = await stubInstance(
      projectHandler,
      () => CURRENT_RELEASE,
      readFileSync(
        path.join(packageDir, `artifacts/patchy-${CURRENT_RELEASE}-${releaseArtifact.digest}.tgz`)
      )
    );
    const dir = projectTree(instance.url);
    // This PID is alive, so only the birth mismatch proves the recorded owner gone.
    mkdirSync(path.join(dir, ".patchy/refresh-lock"), { recursive: true });
    writeFileSync(
      path.join(dir, ".patchy/refresh-lock/dead.json"),
      JSON.stringify({ pid: process.pid, birth: "stale", nonce: "dead" })
    );
    mkdirSync(path.join(dir, ".patchy/refresh-orphan/node_modules"), { recursive: true });
    // Roots the killed run had not swapped yet still hold the previous generation.
    const stale = ["patchy/_generated/client.ts", ".agents/skills/patchy-loop/SKILL.md"];
    for (const file of stale) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), "previous generation\n");
    }
    const store = tempDir();
    const result = await runCli(["refresh", "--json"], {
      cwd: dir,
      env: {
        ...env,
        pnpm_config_registry: instance.url,
        pnpm_config_store_dir: path.join(store, "store"),
        pnpm_config_cache_dir: path.join(store, "cache"),
        pnpm_config_update_notifier: "false"
      }
    });
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, changed: { pin: false } });
    expect(existsSync(path.join(dir, "pnpm-lock.yaml"))).toBe(true);
    expect(readdirSync(path.join(dir, ".patchy"))).toEqual([]);
    for (const file of stale)
      expect(readFileSync(path.join(dir, file), "utf8")).not.toBe("previous generation\n");
  }, 30_000); // One isolated pnpm install of the real release archive.

  // The refreshing CLI checks nothing itself: an older release's pinned CLI that relays the
  // installed release's toolchain reply, as every release's refresh does, hears the same warnings.
  it("warns with the newly installed release's checks, TypeScript and crossed releases included, whichever CLI refreshes from an older release", async () => {
    const required = {
      ...toolchain,
      vite: { testedAgainst: "99.0.0", accepted: "^99.0.0" },
      typescript: { testedAgainst: "99.0.0", accepted: "^99.0.0" }
    };
    const instance = await stubInstance(
      projectHandler,
      () => CURRENT_RELEASE,
      readFileSync(
        path.join(packageDir, `artifacts/patchy-${CURRENT_RELEASE}-${releaseArtifact.digest}.tgz`)
      ),
      required
    );
    const previousPin = `${instance.url}/sdk/patchy-0.21.0-${"1".repeat(64)}.tgz`;
    const linked = (name: string) =>
      `link:${path.dirname(require.resolve(`${name}/package.json`, { paths: [packageDir] }))}`;
    const store = tempDir();
    const pnpm = {
      pnpm_config_registry: instance.url,
      pnpm_config_store_dir: path.join(store, "store"),
      pnpm_config_cache_dir: path.join(store, "cache"),
      pnpm_config_update_notifier: "false"
    };
    const refreshed = async (cli: "installed" | "workspace") => {
      const dir = projectTree(instance.url);
      rmSync(path.join(dir, "node_modules"), { recursive: true });
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "cli-project",
          private: true,
          type: "module",
          devDependencies: {
            patchy: previousPin,
            vite: linked("vite"),
            typescript: linked("typescript")
          }
        }) + "\n"
      );
      await exec(
        "pnpm",
        ["install", "--ignore-workspace", "--ignore-scripts", "--loglevel=error"],
        {
          cwd: dir,
          env: { PATH: process.env.PATH, HOME: store, ...pnpm }
        }
      );
      mkdirSync(path.join(dir, "patchy/_generated"), { recursive: true });
      writeFileSync(
        path.join(dir, "patchy/_generated/index.json"),
        JSON.stringify({ release: "0.21.0" })
      );
      // pnpm names the installed CLI's real folder after the previous pin; refresh replaces it.
      const result = await runCli(["refresh", "--json"], {
        cwd: dir,
        env: { ...env, ...pnpm },
        ...(cli === "installed" ? { cli: path.join(dir, "node_modules/patchy/dist/index.js") } : {})
      });
      expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
      expect(readJson(path.join(dir, "package.json"))).toMatchObject({
        devDependencies: { patchy: `${instance.url}${tarballPath}` }
      });
      return JSON.parse(result.stdout);
    };
    const installed = await refreshed("installed");
    expect(installed).toMatchObject({
      ok: true,
      release: { from: "0.21.0", to: CURRENT_RELEASE },
      changed: { pin: true },
      warnings: expect.arrayContaining([
        expect.stringContaining(`Loaded vite ${toolchain.vite.testedAgainst} is unsupported`),
        expect.stringContaining(
          `This repo has TypeScript ${toolchain.typescript.testedAgainst}; this release publishes only TypeScript ^99.0.0`
        ),
        expect.stringMatching(/^Changed in 0\.22\.0: /)
      ])
    });
    expect(await refreshed("workspace")).toEqual(installed);
  }, 60_000); // Four isolated pnpm installs of the real release archive.

  it.each([
    {
      args: ["init", "new-project", "--purpose", "Synthetic notes"],
      route: "/api/me",
      status: 401,
      exit: 2,
      kind: "rejected"
    },
    {
      args: ["list", "connections"],
      route: "/api/connections",
      status: 403,
      exit: 2,
      kind: "rejected"
    },
    {
      args: ["add", "postgres/sales-db"],
      route: "/api/connections",
      status: 503,
      exit: 3,
      kind: "unreachable"
    },
    // Generation runs in the installed CLI, whose failure document the command relays.
    {
      args: ["remove", "salesDb"],
      route: "/api/sdk/generate",
      status: 503,
      exit: 3,
      kind: "unreachable"
    },
    {
      args: ["remove", "salesDb"],
      route: "/api/sdk/generate",
      status: 0,
      exit: 3,
      kind: "unreachable"
    }
  ])("reports $kind on $args's $route ($status)", async ({ args, route, status, exit, kind }) => {
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url.split("?")[0] === route) {
        if (status === 0) return disconnect();
        return respond(status, { ok: false, error: "Instance refused the request." });
      }
      projectHandler(request, respond, disconnect);
    });
    const dir = projectTree(
      instance.url,
      projectConfig.replace(
        "uses: {}",
        'uses: { salesDb: { kind: "postgres", handle: "sales-db" } }'
      )
    );
    const result = await runCli([...args, "--api-url", instance.url, "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: exit, stdout: "" });
    const failure = JSON.parse(result.stderr);
    expect(failure).toMatchObject({ ok: false, kind });
    // Only an answer Patchy may have gotten wrong offers `patchy feedback`.
    expect("feedbackHint" in failure).toBe(status >= 500);
    expect(instance.requests.some((request) => request.url.split("?")[0] === route)).toBe(true);
  });

  it("relays the installed CLI's Unexpected error with its feedback hint, still exit 1", async () => {
    const instance = await stubInstance(projectHandler);
    const dir = projectTree(instance.url);
    const failure = {
      ok: false,
      error: "Unexpected error: boom",
      kind: "local",
      feedbackHint: `If Patchy got this wrong, tell Patchy's team: patchy feedback "<what you ran and what happened>"`
    };
    // An installed CLI whose generation crashes, in place of the linked package.
    const installed = path.join(dir, "node_modules/patchy");
    unlinkSync(installed);
    mkdirSync(path.join(installed, "dist"), { recursive: true });
    writeFileSync(
      path.join(installed, "dist/index.js"),
      `process.stderr.write(${JSON.stringify(JSON.stringify(failure))});\nprocess.exitCode = 1;\n`
    );
    const result = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(result).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(result.stderr)).toMatchObject(failure);
  });

  it("refuses init from a CLI behind its instance before asking for a purpose or writing", async () => {
    const instance = await stubInstance(projectHandler, () => "9.9.9");
    const parent = tempDir();
    const result = await runCli(["init", "notes", "--api-url", instance.url, "--json"], {
      cwd: parent,
      env
    });
    expect(result).toMatchObject({ status: 1, stdout: "" });
    const failure = JSON.parse(result.stderr);
    expect(failure).toMatchObject({ kind: "local", code: "release_mismatch" });
    expect(failure.error).toContain(`curl -fsS '${instance.url}/install.mjs'`);
    expect(instance.requests.map(({ url }) => url)).toEqual(["/api/me", "/api/release"]);
    expect(existsSync(path.join(parent, "notes"))).toBe(false);
  });

  // The packed tier 2 e2e initializes tier 2; this owns the offline pin and both tier transitions.
  it("initializes a tier 1 typechecking tree offline, refuses reinitialization and preserves sources across tier changes", async () => {
    const registry = await localPackageRegistry();
    const instance = await stubInstance(
      projectHandler,
      () => CURRENT_RELEASE,
      readFileSync(
        path.join(packageDir, `artifacts/patchy-${CURRENT_RELEASE}-${releaseArtifact.digest}.tgz`)
      )
    );
    const parent = tempDir();
    const stateDir = tempDir();
    // Init targets the remembered instance, not the parent project's binding.
    writeFileSync(path.join(parent, "patchy.json"), '{"instance":"http://127.0.0.1:1"}\n');
    writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ apiUrl: instance.url }));
    const dir = path.join(parent, "notes-project");
    const options = { cwd: parent, stateDir, env: { ...env, ...registry } };
    const args = [
      "init",
      "notes-project",
      "--tier",
      "1",
      "--purpose",
      "Synthetic notes for CLI tests",
      "--json"
    ];
    const result = await runCli(args, options);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      dir,
      release: CURRENT_RELEASE,
      tier: 1,
      generated: expect.arrayContaining([
        "patchy/_generated/client.ts",
        "patchy/_generated/index.json",
        "patchy/_generated/manifest.json"
      ]),
      skills: coreProjectSkills,
      installed: true
    });
    const authoredPaths = [
      "patchy.config.ts",
      "package.json",
      "tsconfig.json",
      "vite.config.ts",
      "src/main.tsx",
      "src/App.tsx",
      "src/styles.css",
      "index.html",
      "AGENTS.md",
      "CLAUDE.md"
    ];
    const before = Object.fromEntries(
      authoredPaths.map((name) => [name, readFileSync(path.join(dir, name))])
    );
    const generatedBefore = treeBytes(path.join(dir, "patchy/_generated"));
    await exec("pnpm", ["typecheck"], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: stateDir, ...registry }
    });
    expect(readJson(path.join(dir, "patchy.json"))).toEqual({
      instance: instance.url,
      description: "Synthetic notes for CLI tests"
    });
    const repeated = await runCli(args, options);
    expect(repeated).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(repeated.stderr)).toMatchObject({ ok: false, kind: "local" });
    expect(treeBytes(path.join(dir, "patchy/_generated"))).toEqual(generatedBefore);
    for (const name of authoredPaths)
      expect(readFileSync(path.join(dir, name))).toEqual(before[name]);

    const refreshOptions = { ...options, cwd: dir };
    const compilerOptions = {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: stateDir, ...registry }
    };
    const config = before["patchy.config.ts"]!.toString("utf8");
    const upgradedConfig = config.replace("tier: 1", "tier: 2");
    writeFileSync(path.join(dir, "patchy.config.ts"), upgradedConfig);
    const upgraded = await runCli(["refresh", "--json"], refreshOptions);
    expect(upgraded).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(upgraded.stdout)).toMatchObject({
      ok: true,
      changed: { pin: true }
    });
    expect(readJson(path.join(dir, "package.json"))).toMatchObject({
      devDependencies: { workerd: workerdVersion }
    });
    expect(readJson(path.join(dir, "node_modules/workerd/package.json"))).toMatchObject({
      version: workerdVersion
    });
    expect(existsSync(path.join(dir, "patchy/_generated/server.ts"))).toBe(true);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-server/SKILL.md"))).toBe(true);
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(upgradedConfig);
    for (const name of authoredPaths.filter(
      (name) => name !== "patchy.config.ts" && name !== "package.json"
    ))
      expect(readFileSync(path.join(dir, name))).toEqual(before[name]);
    // TypeScript 7 exits 1 when it reports errors.
    await expect(exec("pnpm", ["typecheck"], compilerOptions)).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(/src\/App\.tsx\(\d+,\d+\): error TS2339: Property 'tables'/)
    });

    writeFileSync(path.join(dir, "patchy.config.ts"), config);
    const downgraded = await runCli(["refresh", "--json"], refreshOptions);
    expect(downgraded).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(downgraded.stdout)).toMatchObject({
      ok: true,
      changed: { pin: true }
    });
    expect(readJson(path.join(dir, "package.json"))).not.toHaveProperty("devDependencies.workerd");
    expect(existsSync(path.join(dir, "patchy/_generated/server.ts"))).toBe(false);
    expect(existsSync(path.join(dir, ".agents/skills/patchy-server"))).toBe(false);
    for (const name of authoredPaths)
      expect(readFileSync(path.join(dir, name))).toEqual(before[name]);
    await exec("pnpm", ["typecheck"], compilerOptions);

    const unchanged = await runCli(["refresh", "--json"], refreshOptions);
    expect(unchanged).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(unchanged.stdout)).toMatchObject({
      ok: true,
      changed: { pin: false }
    });
    expect(readFileSync(path.join(dir, "package.json"))).toEqual(before["package.json"]);
  }, 120_000); // Real archives, isolated pnpm installs and tier-transition typechecks can exceed 30 seconds.
});

// globalCli.test.ts owns when refresh acts; these run the instance's real installer through it.
describe.skipIf(process.platform === "win32")("refresh and this machine's global CLI", () => {
  /**
   * A machine signed in to `instance` with a managed install at `version`: its own home, temp
   * directory, npm prefix and cache, the default state dir, and the launcher's directory on PATH.
   */
  const machine = (instance: string, version: string) => {
    const dir = tempDir();
    const home = path.join(dir, "home");
    const cli = path.join(home, ".patchy/cli/node_modules/patchy");
    mkdirSync(cli, { recursive: true });
    writeFileSync(path.join(cli, "package.json"), JSON.stringify({ name: "patchy", version }));
    writeFileSync(path.join(home, ".patchy/config.json"), JSON.stringify({ apiUrl: instance }));
    for (const each of ["tmp", "npm prefix"]) mkdirSync(path.join(dir, each));
    const env = {
      PATCHY_API_TOKEN: "pp_project",
      HOME: home,
      PATCHY_STATE_DIR: "",
      TMPDIR: path.join(dir, "tmp"),
      npm_config_prefix: path.join(dir, "npm prefix"),
      npm_config_cache: path.join(dir, "npm cache"),
      npm_config_userconfig: path.join(dir, "npmrc"),
      npm_config_update_notifier: "false",
      // Node's directory carries npm; the shell npm runs under comes from the system's.
      PATH: [
        path.join(home, ".local/bin"),
        path.dirname(process.execPath),
        "/usr/bin",
        "/bin"
      ].join(path.delimiter)
    };
    return { home, cli, env };
  };
  const tarball = () =>
    readFileSync(path.join(packageDir, "artifacts", path.basename(tarballPath)));

  it("moves an older managed install to the instance's release, says where the skill is, then leaves it", async () => {
    const instance = await stubInstance(projectHandler, undefined, tarball());
    const dir = projectTree(instance.url);
    const { home, cli, env } = machine(instance.url, "0.1.0");
    const skill = path.join(home, ".patchy/skills/patchy/SKILL.md");
    const result = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      release: { to: CURRENT_RELEASE },
      globalCli: { from: "0.1.0", to: CURRENT_RELEASE, skill },
      warnings: []
    });
    expect(readJson(path.join(cli, "package.json"))).toMatchObject({ version: CURRENT_RELEASE });
    for (const link of [".agents/skills/patchy", ".claude/skills/patchy"])
      expect(readFileSync(path.join(home, link, "SKILL.md"), "utf8")).toBe(
        readFileSync(path.join(packageDir, "global-skill/SKILL.md"), "utf8")
      );
    const again = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(again, again.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(again.stdout)).not.toHaveProperty("globalCli");
    expect(JSON.parse(again.stdout).warnings).toEqual([]);

    const other = machine(instance.url, "0.2.0");
    const text = await runCli(["refresh"], { cwd: dir, env: other.env });
    expect(text, text.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(text.stdout).toContain(
      `Updated this machine's patchy CLI and skill 0.2.0 → ${CURRENT_RELEASE}. Skill: ${path.join(other.home, ".patchy/skills/patchy/SKILL.md")}`
    );
    expect(readJson(path.join(other.cli, "package.json"))).toMatchObject({
      version: CURRENT_RELEASE
    });
  }, 300_000);

  it("still refreshes when the installer stops, warning with its reason and the install line", async () => {
    const instance = await stubInstance(projectHandler, undefined, Buffer.from("not the release"));
    const dir = projectTree(instance.url);
    const { cli, env } = machine(instance.url, "0.1.0");
    const result = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    const document = JSON.parse(result.stdout);
    expect(document).toMatchObject({ ok: true, release: { to: CURRENT_RELEASE } });
    expect(document).not.toHaveProperty("globalCli");
    expect(document.warnings).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Updating this machine's patchy CLI and skill from 0\\.1\\.0 to ${CURRENT_RELEASE.replaceAll(".", "\\.")} stopped:\\nThe download from .* does not match the release's integrity, so nothing was installed\\.`
        )
      )
    ]);
    expect(document.warnings[0]).toContain(
      `\nInstall line: ${installCommand(instance.url, "posix")}`
    );
    expect(readJson(path.join(cli, "package.json"))).toMatchObject({ version: "0.1.0" });
  });

  // A rollback, say, between refresh's read of the release and the installer's own.
  it("installs nothing when the instance's release changes before the installer reads it", async () => {
    let reads = 0;
    const instance = await stubInstance(
      projectHandler,
      () => (reads++ === 0 ? CURRENT_RELEASE : "0.40.0"),
      tarball()
    );
    const dir = projectTree(instance.url);
    const { cli, env } = machine(instance.url, "0.1.0");
    const result = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    const document = JSON.parse(result.stdout);
    expect(document).not.toHaveProperty("globalCli");
    expect(document.warnings).toEqual([
      expect.stringContaining(
        `stopped:\n${instance.url} now serves patchy 0.40.0, not the ${CURRENT_RELEASE} this install was asked for, so nothing was installed.\n`
      )
    ]);
    expect(instance.requests.filter(({ url }) => url === "/api/release")).toHaveLength(2);
    expect(readJson(path.join(cli, "package.json"))).toMatchObject({ version: "0.1.0" });
  });
});

describe("patchy pull", () => {
  const env = { PATCHY_API_TOKEN: "pp_project" };
  const base64 = (text: string) => Buffer.from(text).toString("base64");
  const pulled = (overrides: Record<string, unknown>) => ({
    ok: true,
    patchId: "abcdefghijkl",
    name: "team-notes",
    state: "live",
    versionNumber: 3,
    tier: 1,
    owner: { id: identity.user.id, name: identity.user.name },
    description: "Team notes",
    descriptionUpdatedAt: null,
    kind: "repo",
    files: [],
    ...overrides
  });
  const serving = (route: string, status: number, body: unknown) =>
    stubInstance((request, respond) => {
      if (request.url === "/api/me") return respond(200, identity);
      if (request.url.split("?")[0] === route) return respond(status, body);
      respond(404, { ok: false, error: "Unexpected fixture route." });
    });

  it("writes a file-born page as its one file, with the publish line for it", async () => {
    const instance = await serving(
      "/api/patches/launch-plan/repo",
      200,
      pulled({
        name: "launch-plan",
        tier: 1,
        kind: "file",
        files: [{ path: "Launch Plan.html", contents: base64("<p>Plan</p>") }]
      })
    );
    const parent = tempDir();
    const result = await runCli(
      ["pull", `${instance.url}/acme/launch-plan`, "--api-url", instance.url],
      {
        cwd: parent,
        env
      }
    );
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    const file = path.join(parent, "launch-plan", "Launch Plan.html");
    expect(readFileSync(file, "utf8")).toBe("<p>Plan</p>");
    expect(result.stdout.split("\n")).toEqual([
      `Pulled launch-plan v3 into ${path.join(parent, "launch-plan")} (1 file).`,
      `It is one HTML file. Publish a change with: patchy publish '${file}' --patch abcdefghijkl --api-url ${instance.url}`,
      ""
    ]);
  });

  it("keeps a retired patch's files, names its owner, and leaves setup until it's restored", async () => {
    const instance = await serving(
      "/api/patches/team-notes/repo",
      200,
      pulled({
        state: "retired",
        owner: { id: "usr_colleague", name: "Colleague" },
        files: [
          { path: "patchy.json", contents: base64('{"instance":"https://old.example","extra":1}') },
          { path: "src/App.tsx", contents: base64("export const App = 1;") },
          { path: "scripts/check.sh", contents: base64("#!/bin/sh\n"), executable: true }
        ]
      })
    );
    const parent = tempDir();
    const result = await runCli(
      ["pull", "team-notes", "--state", "retired", "--api-url", instance.url, "--json"],
      { cwd: parent, env }
    );
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    const dir = path.join(parent, "team-notes");
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      dir,
      state: "retired",
      mine: false,
      setUp: false,
      warnings: [
        `team-notes is retired, so its dependencies and generated files weren't set up. Once it's restored, run patchy refresh in ${dir}.`
      ]
    });
    expect(readJson(path.join(dir, "patchy.json"))).toEqual({
      instance: instance.url,
      extra: 1,
      patch: "abcdefghijkl",
      version: 3,
      description: "Team notes",
      descriptionSyncedAt: null
    });
    expect(readFileSync(path.join(dir, "src/App.tsx"), "utf8")).toBe("export const App = 1;");
    expect(statSync(path.join(dir, "scripts/check.sh")).mode & 0o111).not.toBe(0);
    expect(statSync(path.join(dir, "src/App.tsx")).mode & 0o111).toBe(0);
    expect(instance.requests.find((request) => request.url.includes("/repo"))?.url).toBe(
      "/api/patches/team-notes/repo?state=retired"
    );
    expect(instance.requests.some((request) => request.url === "/api/sdk/generate")).toBe(false);
  });

  it("keeps the files and says how to finish when setup fails, leaving no staging behind", async () => {
    // The stub answers no patch detail, so refresh's description sync fails.
    const instance = await serving(
      "/api/patches/team-notes/repo",
      200,
      pulled({ files: [{ path: "src/App.tsx", contents: base64("export const App = 1;") }] })
    );
    const parent = tempDir();
    const result = await runCli(["pull", "team-notes", "--api-url", instance.url, "--json"], {
      cwd: parent,
      env
    });
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    const dir = path.join(parent, "team-notes");
    const document = JSON.parse(result.stdout);
    expect(document).toMatchObject({ ok: true, setUp: false });
    expect(document.warnings).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Its dependencies and generated files weren't set up: .+\\nFix that, then run patchy refresh in ${dir.replaceAll("/", "\\/")}\\.$`,
          "s"
        )
      )
    ]);
    expect(readFileSync(path.join(dir, "src/App.tsx"), "utf8")).toBe("export const App = 1;");
    expect(readdirSync(parent)).toEqual(["team-notes"]);
  });

  it("relays a version with nothing to pull, and refuses a version number below 1 first", async () => {
    const instance = await serving("/api/patches/team-notes/repo", 404, {
      ok: false,
      code: "no_repo",
      error: "Version 3 of team-notes was published without its repo, so there is nothing to pull.",
      versionNumber: 3,
      owner: { id: "usr_colleague", name: "Colleague" }
    });
    const parent = tempDir();
    const none = await runCli(["pull", "team-notes", "--api-url", instance.url, "--json"], {
      cwd: parent,
      env
    });
    expect(none).toMatchObject({ status: 2, stdout: "" });
    expect(JSON.parse(none.stderr)).toMatchObject({
      ok: false,
      kind: "rejected",
      code: "no_repo",
      versionNumber: 3,
      owner: { id: "usr_colleague", name: "Colleague" }
    });
    expect(readdirSync(parent)).toEqual([]);

    const sent = () =>
      instance.requests.filter((request) => request.url.startsWith("/api/")).length;
    const before = sent();
    const zero = await runCli(["pull", "team-notes", "--version", "0", "--json"], {
      cwd: parent,
      env
    });
    expect(zero).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(zero.stderr).error).toBe("--version must be a version number, from 1.");
    expect(sent()).toBe(before);
  });
});
