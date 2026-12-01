// Patch-repo builds: what dev and publish refuse or accept from Vite.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { CURRENT_RELEASE } from "@patchy/api";
import toolchain from "./toolchain.json" with { type: "json" };
import {
  decodePublishRequest,
  embeddedFontLook,
  generateProjectResponse,
  patchyLookFiles,
  projectHandler,
  publish,
  publishTree,
  runCli,
  stubInstance,
  tempDir
} from "./test/cli.js";
import { lookRevision } from "../../../test/look-fixtures.js";

describe("patch-repo builds", () => {
  const env = { PATCHY_API_TOKEN: "pp_project" };

  // Module syntaxes and paths are pageImports.test.ts's; these rows prove the plugin is wired
  // into the production publish and dev builders, through a builder alias and authored HTML.
  it.each([
    { command: "publish", source: 'import "lodash";', aliased: false },
    { command: "dev", source: 'import "lodash";', aliased: false },
    { command: "publish", source: 'import "lodash";', aliased: true },
    { command: "publish", source: "vite/modulepreload-polyfill", htmlSrc: true }
  ])(
    "$command refuses off-SDK page imports ($source, aliased=$aliased)",
    async ({ command, source, aliased, htmlSrc }) => {
      const instance = await stubInstance(projectHandler);
      const dir = publishTree(instance.url);
      const entry = "src/refused.ts";
      writeFileSync(
        path.join(dir, "index.html"),
        `<!doctype html><html><body><script type="module" src="${htmlSrc ? source : `/${entry}`}"></script></body></html>`
      );
      writeFileSync(path.join(dir, entry), source);
      if (aliased) {
        writeFileSync(path.join(dir, "src/local.ts"), "export default 1;");
        const configPath = path.join(dir, "vite.config.ts");
        writeFileSync(
          configPath,
          readFileSync(configPath, "utf8").replace(
            "plugins:",
            `resolve: { alias: { lodash: ${JSON.stringify(path.join(dir, "src/local.ts"))} } }, plugins:`
          )
        );
      }
      const options = { cwd: dir, env, stateDir: tempDir() };
      expect((await runCli(["refresh", "--json"], options)).status).toBe(0);
      const result = await runCli([command, "--json"], options);
      expect(result).toMatchObject({ status: 1, stdout: "" });
      const failure = JSON.parse(result.stderr);
      expect(failure).toMatchObject({ kind: "local", code: "import_refused" });
      expect(failure.error).toContain(htmlSrc ? "vite" : "lodash");
      expect(failure.error).toContain(htmlSrc ? "index.html" : entry);
      expect(failure.error).toContain("patchy/preact");
      expect(failure.error).toContain("What the SDK gives you");
      expect(instance.requests.some((request) => request.url === "/api/publish")).toBe(false);
    }
  );

  it("builds the starter page in the company look, its embedded font included", async () => {
    const response = { ...publish(201, "abcdefghijkl", 1), tier: 1 };
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url === "/api/publish") return respond(201, response);
      if (request.url === "/api/sdk/generate")
        return respond(200, generateProjectResponse(request.body, embeddedFontLook));
      projectHandler(request, respond, disconnect);
    });
    const dir = publishTree(instance.url);
    const options = { cwd: dir, env, stateDir: tempDir() };
    expect((await runCli(["refresh", "--json"], options)).status).toBe(0);
    const result = await runCli(["publish", "--json"], options);
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    const { html } = decodePublishRequest(
      instance.requests.find((request) => request.url === "/api/publish")?.body
    );
    expect(html).toContain(embeddedFontLook.font);
    expect(html).toContain("--look-bg:#08090a");
    expect(html).toMatch(/main\{[^}]*max-width:960px/);
  });

  it("publishes a repo behind the company's look with its own revision, stamped only when its page imports it", async () => {
    const response = { ...publish(201, "abcdefghijkl", 1), tier: 1 };
    const behind =
      "This repo has Patchy Dev's look rev 7, but the current look is rev 8 by Sam: darker green. This version keeps the repo's look; run patchy refresh to bring it up to date.";
    const instance = await stubInstance((request, respond, disconnect) => {
      // The instance compares a stamp with the company's current look; this one is always behind.
      if (request.url === "/api/publish")
        return respond(201, {
          ...response,
          warnings: [
            ...response.warnings,
            ...(decodePublishRequest(request.body).metadata.look === undefined ? [] : [behind])
          ]
        });
      if (request.url === "/api/sdk/generate")
        return respond(
          200,
          generateProjectResponse(request.body, {
            ...patchyLookFiles,
            revision: lookRevision(7, "first green")
          })
        );
      projectHandler(request, respond, disconnect);
    });
    const dir = publishTree(instance.url);
    const options = { cwd: dir, env, stateDir: tempDir() };
    expect((await runCli(["refresh", "--json"], options)).status).toBe(0);
    const stamped = await runCli(["publish", "--json"], options);
    expect(stamped, stamped.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(stamped.stdout).warnings).toContain(behind);
    const sent = () =>
      decodePublishRequest(
        instance.requests.findLast((request) => request.url === "/api/publish")?.body
      );
    const { revision, createdAt } = lookRevision(7, "first green");
    expect(sent().metadata.look).toEqual({ revision, createdAt });
    expect(sent().html).toContain("--look-bg:#fffdf4");

    // A page with its own stylesheet sends no stamp, so nothing is checked.
    const main = path.join(dir, "src/main.tsx");
    writeFileSync(main, readFileSync(main, "utf8").replace(/^import "[^"]+look\.css";\n/, ""));
    writeFileSync(path.join(dir, "src/styles.css"), "body { background: #fff0f5; }\n");
    const own = await runCli(["publish", "--json"], options);
    expect(own, own.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(own.stdout).warnings).toEqual(response.warnings);
    expect(sent().metadata).not.toHaveProperty("look");
    expect(sent().html).not.toContain("--look-bg:#fffdf4");
    // Publish never reads the company's look itself.
    expect(instance.requests.some((request) => request.url === "/api/look")).toBe(false);
  });

  it("publishes a vanilla page with default Vite module preloading", async () => {
    const response = { ...publish(201, "abcdefghijkl", 1), tier: 1 };
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url === "/api/publish") return respond(201, response);
      projectHandler(request, respond, disconnect);
    });
    const dir = publishTree(instance.url);
    writeFileSync(
      path.join(dir, "vite.config.ts"),
      'import { defineConfig } from "vite";\nimport { viteSingleFile } from "vite-plugin-singlefile";\n\nexport default defineConfig({ plugins: [viteSingleFile()] });\n'
    );
    writeFileSync(path.join(dir, "src/main.tsx"), 'document.body.textContent = "Vanilla page";');
    const options = { cwd: dir, env, stateDir: tempDir() };
    expect((await runCli(["refresh", "--json"], options)).status).toBe(0);
    const result = await runCli(["publish", "--json"], options);
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    const request = instance.requests.find((request) => request.url === "/api/publish");
    expect(decodePublishRequest(request?.body).html).toContain("Vanilla page");
  });

  // The rules are pageNavigation.test.ts's; this proves a publish carries the build's warnings.
  it("publishes a page that opens a window, warning where its source does", async () => {
    const response = { ...publish(201, "abcdefghijkl", 1), tier: 1 };
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url === "/api/publish") return respond(201, response);
      projectHandler(request, respond, disconnect);
    });
    const dir = publishTree(instance.url);
    writeFileSync(
      path.join(dir, "src/main.tsx"),
      'document.body.onclick = () => window.open("https://example.com/post", "_blank");'
    );
    const options = { cwd: dir, env, stateDir: tempDir() };
    expect((await runCli(["refresh", "--json"], options)).status).toBe(0);
    const result = await runCli(["publish", "--json"], options);
    expect(result, result.stderr).toMatchObject({ status: 0 });
    expect(JSON.parse(result.stdout).warnings).toContainEqual(
      expect.stringMatching(/^src\/main\.tsx:1: window\.open\(\) does nothing in a patch/)
    );
  });

  // The CLI preloads config ahead of Vite; Vite's own NODE_ENV precedence is not restated here.
  it.each([
    { name: "an unset NODE_ENV", envFile: undefined, production: true },
    { name: "an env-file development override", envFile: "development", production: false }
  ])("publishes Vite's normal build environment with $name", async ({ envFile, production }) => {
    const response = { ...publish(201, "abcdefghijkl", 1), tier: 1 };
    const instance = await stubInstance((request, respond, disconnect) => {
      if (request.url === "/api/publish") return respond(201, response);
      projectHandler(request, respond, disconnect);
    });
    const dir = publishTree(instance.url);
    writeFileSync(
      path.join(dir, "vite.config.ts"),
      `import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
console.log("Builder config progress");
export default defineConfig({
  define: { __BUILDER_NODE_ENV__: JSON.stringify(process.env.NODE_ENV ?? "unset") },
  build: { modulePreload: false },
  plugins: [
    viteSingleFile(),
    {
      name: "builder-diagnostics",
      configResolved(config) { config.logger.info("Builder plugin progress"); }
    }
  ]
});
`
    );
    if (envFile !== undefined)
      writeFileSync(path.join(dir, ".env.production"), `NODE_ENV=${envFile}\n`);
    writeFileSync(
      path.join(dir, "src/main.tsx"),
      `declare const __BUILDER_NODE_ENV__: string;
document.body.textContent = JSON.stringify({
  configEnv: __BUILDER_NODE_ENV__,
  production: import.meta.env.PROD,
  mode: import.meta.env.MODE
});
`
    );
    const options = { cwd: dir, stateDir: tempDir(), env };
    const refreshed = await runCli(["refresh", "--json"], options);
    expect(refreshed, refreshed.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(refreshed.stdout)).toMatchObject({ ok: true, warnings: [] });
    const published = await runCli(["publish", "--json"], options);
    expect(published, published.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(published.stdout)).toEqual(response);
    const request = instance.requests.find((request) => request.url === "/api/publish");
    const { html } = decodePublishRequest(request?.body);
    const document = { body: { textContent: "" } };
    for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g))
      runInNewContext(script[1]!, { document }, { timeout: 1_000 });
    expect(JSON.parse(document.body.textContent)).toEqual({
      configEnv: "production",
      production,
      mode: "production"
    });
  });

  it.each([
    { name: "vite", delayed: false },
    { name: "vite-plugin-singlefile", delayed: false },
    { name: "vite-plugin-singlefile", delayed: true }
  ] as const)(
    "dev and publish refuse unsupported loaded $name with delayed=$delayed while refresh only warns",
    async ({ name, delayed }) => {
      const required = {
        ...toolchain,
        [name]: { testedAgainst: "99.0.0", accepted: "^99.0.0" }
      };
      const instance = await stubInstance(
        projectHandler,
        () => CURRENT_RELEASE,
        undefined,
        required
      );
      const dir = publishTree(instance.url);
      // Resolve the plugin through an imported config, not the root's declared range.
      const nested = path.join(dir, "builder");
      mkdirSync(path.join(nested, "node_modules"), { recursive: true });
      renameSync(path.join(dir, "vite.config.ts"), path.join(nested, "vite.config.ts"));
      renameSync(
        path.join(dir, "node_modules/vite-plugin-singlefile"),
        path.join(nested, "node_modules/vite-plugin-singlefile")
      );
      writeFileSync(
        path.join(dir, "vite.config.ts"),
        'export { default } from "./builder/vite.config";\n'
      );
      if (delayed) {
        writeFileSync(
          path.join(nested, "vite.config.ts"),
          `export default { plugins: [{
  then(resolve: (plugin: unknown) => void, reject: (cause: unknown) => void) {
    return import("vite-plugin-singlefile")
      .then(({ viteSingleFile }) => viteSingleFile())
      .then(resolve, reject);
  }
}] };\n`
        );
      }
      const file = path.join(dir, "package.json");
      const source = readFileSync(file, "utf8").replace(
        JSON.stringify(toolchain[name].accepted),
        JSON.stringify(required[name].accepted)
      );
      writeFileSync(file, source);
      for (const json of [false, true]) {
        const result = await runCli(["refresh", ...(json ? ["--json"] : [])], { cwd: dir, env });
        expect(result.status, result.stderr).toBe(0);
        const notice = json ? JSON.parse(result.stdout).warnings.join("\n") : result.stdout;
        expect(notice).toContain(`Loaded ${name} ${toolchain[name].testedAgainst} is unsupported`);
        expect(notice).toContain(`'${name}@^99.0.0'`);
        expect(notice).toContain("pnpm add --save-dev");
        expect(readFileSync(file, "utf8")).toBe(source);
      }
      for (const command of ["publish", "dev"]) {
        const result = await runCli([command, "--json"], { cwd: dir, env });
        expect(result).toMatchObject({ status: 1, stdout: "" });
        expect(JSON.parse(result.stderr)).toMatchObject({
          ok: false,
          kind: "local",
          code: "toolchain_unsupported",
          error: expect.stringContaining(`Loaded ${name} ${toolchain[name].testedAgainst}`)
        });
        expect(JSON.parse(result.stderr).error).toContain(`'${name}@^99.0.0'`);
      }
      expect(instance.requests.some((request) => request.url === "/api/publish")).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(source);
    }
  );

  it("publish refuses a TypeScript the release doesn't accept before any fresh work; refresh only warns", async () => {
    const required = { ...toolchain, typescript: { testedAgainst: "99.0.0", accepted: "^99.0.0" } };
    const instance = await stubInstance(projectHandler, () => CURRENT_RELEASE, undefined, required);
    const dir = publishTree(instance.url);
    const message = `This repo has TypeScript ${toolchain.typescript.testedAgainst}; this release publishes only TypeScript ^99.0.0`;
    const refreshed = await runCli(["refresh", "--json"], { cwd: dir, env });
    expect(refreshed.status, refreshed.stderr).toBe(0);
    expect(JSON.parse(refreshed.stdout).warnings.join("\n")).toContain(message);
    const config = readFileSync(path.join(dir, "patchy.config.ts"), "utf8");
    const before = instance.requests.length;
    const published = await runCli(["publish", "--json"], { cwd: dir, env });
    expect(published).toMatchObject({ status: 1, stdout: "" });
    const failure = JSON.parse(published.stderr);
    expect(failure).toMatchObject({ ok: false, kind: "local", code: "toolchain_unsupported" });
    expect(failure.error).toContain(message);
    expect(failure.error).toContain("pnpm add --save-dev 'typescript@^99.0.0'");
    expect(failure.error).toContain(".agents/skills/patchy-loop/SKILL.md");
    // Only identity and release were asked: no description sync, no build, no publish.
    expect(
      instance.requests
        .slice(before)
        .map((request) => request.url)
        .filter((url) => url.startsWith("/api/"))
        .sort()
    ).toEqual(["/api/me", "/api/release"]);
    expect(readFileSync(path.join(dir, "patchy.config.ts"), "utf8")).toBe(config);
  });

  // TypeScript comes before the description in both, so the first refusal is the same.
  it("refuses a dry run as publish does when TypeScript and the description are both wrong", async () => {
    const required = { ...toolchain, typescript: { testedAgainst: "99.0.0", accepted: "^99.0.0" } };
    const instance = await stubInstance(projectHandler, () => CURRENT_RELEASE, undefined, required);
    const dir = publishTree(instance.url);
    expect((await runCli(["refresh", "--json"], { cwd: dir, env })).status).toBe(0);
    const repoFile = path.join(dir, "patchy.json");
    const repo = JSON.parse(readFileSync(repoFile, "utf8"));
    delete repo.description;
    writeFileSync(repoFile, JSON.stringify(repo));
    const dry = await runCli(["publish", "--dry-run", "--json"], { cwd: dir, env });
    expect(dry).toMatchObject({ status: 1, stdout: "" });
    const real = await runCli(["publish", "--json"], { cwd: dir, env });
    expect(real).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(dry.stderr)).toEqual(JSON.parse(real.stderr));
    expect(JSON.parse(dry.stderr)).toMatchObject({ kind: "local", code: "toolchain_unsupported" });
  });
});
