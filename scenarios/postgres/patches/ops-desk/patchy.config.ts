import { defineConfig } from "patchy/config";

export default defineConfig({
  name: "ops-desk",
  tier: 2,
  tables: {},
  files: {},
  uses: { ops: { kind: "postgres", handle: "ops" } }
});
