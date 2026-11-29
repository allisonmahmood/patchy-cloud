import { defineConfig, mergeConfig } from "vitest/config";
import development from "./test/vitest.development.config.js";

export default mergeConfig(
  development,
  defineConfig({
    test: {
      include: ["packages/integrations/src/notion/Writes.test.ts"],
      setupFiles: ["test/setup.ts"]
    }
  })
);
