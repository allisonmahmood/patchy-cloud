import { brainAgent, brainHelpers, brainPage, brainReads } from "./personalBrainMemory.js";

/** Initial provenance, never an assertion about the owner's current code. */
export const PERSONAL_BRAIN_TEMPLATE_VERSION = 4;
export const PERSONAL_BRAIN_PURPOSE =
  "Private Personal Brain. Starts empty; retains only knowledge its owner chooses to keep.";

/** One maintained initial template, layered on the ordinary tier 2 starter before generation. */
export const personalBrainFiles = (
  instance: string,
  owner: { userId: string; companyId: string },
  name: string
) => ({
  "patchy.json":
    JSON.stringify(
      {
        instance,
        description: PERSONAL_BRAIN_PURPOSE,
        personalBrain: { ...owner, initialTemplateVersion: PERSONAL_BRAIN_TEMPLATE_VERSION }
      },
      null,
      2
    ) + "\n",
  "patchy.config.ts": `import { defineConfig, table, t } from "patchy/config";

export default defineConfig({
  name: ${JSON.stringify(name)},
  tier: 2,
  tables: {
    lessons: table("One current personal lesson per id, scoped to a patch. basis distinguishes stated preferences from agent interpretation; revision identifies the wording inspected.", {
      patchId: t.text(), guidance: t.text(), appliesWhen: t.text(), basis: t.text(), revision: t.integer(),
      recordedBy: t.text(), recordedVia: t.text().optional()
    }, { shared: false, indexes: { byPatch: ["patchId"] } }),
    observations: table("One explicit correction supporting a lesson. eventKey is stable source identity across retries; sourceReference locates the original where available. No transcript archive.", {
      lessonId: t.ref("lessons"), eventKey: t.text(), correction: t.text(), context: t.text(), sourceReference: t.text().optional(), sourceHash: t.text().optional(),
      recordedBy: t.text(), recordedVia: t.text().optional()
    }, { shared: false, indexes: { byEvent: { columns: ["eventKey"], unique: true } } }),
    events: table("Capture identity survives forgetting. Active records hold only fingerprints and references; forgotten records retain only an opaque identity fingerprint and state. Never expire suppression.", {
      keyHash: t.text(), state: t.text(), captureHash: t.text().optional(),
      lessonId: t.ref("lessons").optional(), observationId: t.ref("observations").optional()
    }, { shared: false, indexes: { byEvent: { columns: ["keyHash"], unique: true }, byState: ["state"] } }),
    controls: table("One memory write fence. Read it before preparing a change; correction and forgetting replace it to invalidate stale preparations.", {
      name: t.text(), writeFence: t.text()
    }, { shared: false, indexes: { byName: { columns: ["name"], unique: true } } })
  },
  files: {},
  uses: {}
});
`,
  "helpers/brain.ts": brainHelpers(owner),
  "server/brain.ts": brainReads,
  "agent/brain.ts": brainAgent,
  "src/App.tsx": brainPage
});
