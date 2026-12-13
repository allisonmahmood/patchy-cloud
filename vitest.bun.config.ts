import { defineConfig, mergeConfig } from "vitest/config";
import { directLoopback } from "./scripts/dev/src/directLoopback.js";
import base from "./vitest.config.js";

/**
 * The offline suite on Bun, the runtime production runs the server on:
 * `pnpm test:bun`, CI's `test (bun)`. The Node matrix still runs every file,
 * because the CLI ships these packages to people's Node.
 *
 * Left out, because they only ever run on Node:
 * - the CLI's process and dev-loop tests, which run the CLI as people do on their
 *   own Node: through `process.execPath` with Node-only flags such as
 *   `--input-type=module --eval`, Node's own HTTP dispatcher, and the repo's
 *   Vite resolved the way Node resolves it; and the CLI's failure reasons, which
 *   read that dispatcher's errors;
 * - the SDK's install tests, which spawn `process.execPath` the same way;
 * - the lint rules' tests, because Oxlint's RuleTester runs only on Node;
 * - the entrypoints' module test, which lists what each entrypoint loads through tsx's Node loader
 *   hooks; Bun loads the same static imports without them;
 * - the dev runner's tests, which need a real `node` first on PATH, as on a
 *   person's machine: the runner refuses a `node` that is Bun, and under
 *   `bun --bun` the `node` on PATH is Bun's shim. The Node lanes cover them,
 *   with `pnpm dev` itself on Bun.
 */
const nodeOnly = [
  "packages/patchy/src/Api.undici.test.ts",
  "packages/patchy/src/cli.test.ts",
  "packages/patchy/src/cliLifecycle.test.ts",
  "packages/patchy/src/cliLook.test.ts",
  "packages/patchy/src/cliPublish.test.ts",
  "packages/patchy/src/cliRepo.test.ts",
  "packages/patchy/src/cliRepoBuild.test.ts",
  "packages/patchy/src/cliRepoDescriptions.test.ts",
  "packages/patchy/src/cliRepoPublish.test.ts",
  "packages/patchy/src/cliRepoRecovery.test.ts",
  "packages/patchy/src/devLifecycle.test.ts",
  "packages/patchy/src/devServer.test.ts",
  "packages/patchy/src/devServerWatch.test.ts",
  "packages/patchy/src/help.test.ts",
  "packages/sdk/src/install.test.ts",
  "lint/rules.test.ts",
  "apps/server/src/entrypoints.test.ts",
  "scripts/dev/src/main.test.ts",
  "scripts/dev/src/runtimes.test.ts"
];

/**
 * Bun's fetch hands even a loopback request to a proxy the environment names, past the offline
 * fetch guard, so the suites' own servers and fakes are exempt, as the dev runner exempts them.
 */
export default mergeConfig(
  base,
  defineConfig({ test: { exclude: nodeOnly, env: { ...directLoopback } } })
);
