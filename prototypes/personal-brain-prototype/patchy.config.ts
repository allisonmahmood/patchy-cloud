import { defineConfig, table, t } from "patchy/config";
export default defineConfig({
  name: "personal-brain-prototype",
  tier: 2,
  tables: {
    memory: table(
      "PROTOTYPE: one private aggregate, including lessons, revisions, evidence and opaque suppression ids. Never shared.",
      { key: t.text(), state: t.json() },
      { indexes: { byKey: { columns: ["key"], unique: true } }, shared: false },
    ),
  },
  files: {},
  uses: {},
});
