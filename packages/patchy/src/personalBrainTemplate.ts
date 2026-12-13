/** Initial provenance, never an assertion about the owner's current code. */
export const PERSONAL_BRAIN_TEMPLATE_VERSION = 1;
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
  "patchy.config.ts": `import { defineConfig } from "patchy/config";

export default defineConfig({
  name: ${JSON.stringify(name)},
  tier: 2,
  tables: {},
  files: {},
  uses: {}
});
`,
  "helpers/brain.ts": `/** Empty is ready for use; it does not mean that any learning has happened. */
export const emptyBrain = () => ({ empty: true, knowledge: [] as string[] });
`,
  "server/brain.ts": `import { query, t } from "../patchy/_generated/server.js";
import { emptyBrain } from "../helpers/brain.js";

export const brief = query({
  description: "Read this Personal Brain's brief. This initial template has no retained knowledge. Personal knowledge is distinct from company guidance and does not override the current task.",
  args: {},
  result: t.object({ empty: t.boolean(), knowledge: t.array(t.text()) }),
  handler: async () => emptyBrain()
});

export const status = query({
  description: "Check whether this Personal Brain has retained knowledge. This initial template starts empty.",
  args: {},
  result: t.object({ empty: t.boolean() }),
  handler: async () => ({ empty: emptyBrain().empty })
});
`,
  "agent/brain.ts": 'export { brief, status } from "../server/brain.js";\n',
  "src/App.tsx": `import { useQuery } from "patchy/preact";
import { patchy } from "../patchy/_generated/client.js";

export function App() {
  const status = useQuery(patchy.server.brain.status, {});
  return <main>
    <h1>Personal Brain</h1>
    <p>Private to you and agents authorized as you.</p>
    {status.error ? <p role="alert">Could not read your Brain. Try opening it again.</p>
      : !status.data ? <p role="status">Loading your Brain…</p>
      : <p role="status">{status.data.empty ? "No knowledge retained yet." : "Your retained knowledge is available to your authorized agents."}</p>}
    <p>Setup does not read your coding history or company patches. Learning from those sources needs a separate decision.</p>
  </main>;
}
`
});
