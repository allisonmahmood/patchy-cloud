import { assert, it } from "@effect/vitest";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

it("keeps provider services out of API, shell, config and guest dependency graphs", async () => {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [
      "packages/api/src/index.ts",
      "packages/api/src/guest.ts",
      "packages/serving/src/broker.ts",
      "packages/patchy/src/integrationConfig.generated.ts",
      "packages/patchy/src/guest.ts"
    ],
    outdir: "unused",
    bundle: true,
    write: false,
    metafile: true,
    platform: "browser",
    format: "esm",
    conditions: ["development"],
    logLevel: "silent"
  });
  const services = Object.keys(result.metafile.inputs).filter(
    (path) =>
      /(?:^|\/)packages\/(?:integrations|runtime|sql|auth|company-database)\//.test(path) ||
      /(?:^|\/)apps\/server\//.test(path)
  );
  assert.deepEqual(services, []);
});
