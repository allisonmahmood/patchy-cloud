import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import development from "./test/vitest.development.config.js";

// Not on test/vitest.config.ts on purpose: its offline setup rejects external requests, and this
// tier reaches Supabase's real poolers and Supabase's own Postgres image in Docker. It keeps that
// config's Postgres template, which a connection store under test saves into.
export default defineConfig({
  ...development,
  test: {
    ...development.test,
    include: ["packages/integrations/live/Supabase*.live.ts"],
    globalSetup: [
      fileURLToPath(new URL("./test/postgres.ts", import.meta.url)),
      fileURLToPath(new URL("./packages/integrations/live/supabaseHarness.ts", import.meta.url))
    ],
    fileParallelism: false,
    // The tier's output is its evidence: what the pooler and discovery said.
    silent: false,
    testTimeout: 120_000,
    hookTimeout: 240_000
  }
});
