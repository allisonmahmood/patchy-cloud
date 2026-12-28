// @effect-diagnostics nodeBuiltinImport:off
// Temporary config repos exercise the actual Node child-process boundary.
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Manifest } from "@patchy/api";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import { executeConfig } from "./config.js";
import * as ConfigExecution from "./executeConfig.js";
import { MANIFEST_VERSION, RELEASE } from "./release.js";
import { guestAliases } from "./serverBuild.js";

const builders = new URL("./config.ts", import.meta.url).href;
const encodeManifest = Schema.encodeSync(Manifest);
const decodeManifest = Schema.decodeUnknownSync(Manifest);
const directories: string[] = [];
const fixture = async (
  source: string,
  index: unknown = { release: RELEASE, manifestVersion: MANIFEST_VERSION, uses: [] }
) => {
  const directory = await mkdtemp(join(tmpdir(), "patchy-config-"));
  directories.push(directory);
  const path = join(directory, "patchy.config.ts");
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  await writeFile(
    path,
    `import { defineConfig, table, t, files, members, models, postgres, sharedTable, sharedStore } from ${JSON.stringify(builders)};\n${source}`
  );
  if (index !== null) {
    await mkdir(join(directory, "patchy/_generated"), { recursive: true });
    await writeFile(join(directory, "patchy/_generated/index.json"), JSON.stringify(index));
  }
  return path;
};
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe("executeConfig", () => {
  it("executes TypeScript locally and round-trips all definitions and real stamps through the API schema", async () => {
    const path = await fixture(
      `
      import { title } from "./values.ts";
      const tier: 2 = 2;
      console.log("config output is not the result channel");
      export default defineConfig({ name: "config-test", tier, tables: {
        notes: table("Notes identified by id; count is a whole-number tally.", {
          title: t.text().default(title), body: t.text().optional(),
          count: t.integer().default(0), score: t.number().default(1.5),
          active: t.boolean().default(false), at: t.timestamp().default("now"),
          data: t.json().default({ nested: [null, true] }),
          parent: t.ref("notes").optional()
        }, { indexes: { byCount: ["count"], byTitle: { columns: ["title"], unique: true } }, shared: true })
      }, files: { attachments: files("Note attachments keyed by filename.", { shared: true }) }, uses: {
        sales: postgres("warehouse"), contacts: sharedTable("abcdefghijkl", "contacts"),
        assets: sharedStore("abcdefghijkl", "logos")
      } });
    `,
      {
        release: RELEASE,
        manifestVersion: MANIFEST_VERSION,
        uses: [
          {
            alias: "sales",
            id: "connection-real",
            revision: 7,
            declaration: {
              kind: "postgres",
              handle: "warehouse",
              id: "connection-real",
              revision: 7
            }
          },
          {
            alias: "assets",
            id: "abcdefghijkl/logos",
            revision: 3,
            declaration: {
              kind: "sharedStore",
              patchId: "abcdefghijkl",
              store: "logos",
              id: "abcdefghijkl/logos",
              revision: 3
            }
          },
          {
            alias: "contacts",
            id: "abcdefghijkl/contacts",
            revision: 12,
            declaration: {
              kind: "sharedTable",
              patchId: "abcdefghijkl",
              table: "contacts",
              id: "abcdefghijkl/contacts",
              revision: 12
            }
          }
        ]
      }
    );
    await writeFile(join(path, "..", "values.ts"), 'export const title: string = "hello";');
    const manifest = await executeConfig(path);
    expect(encodeManifest(decodeManifest(manifest))).toEqual(manifest);
    expect(manifest).toEqual({
      manifestVersion: MANIFEST_VERSION,
      release: RELEASE,
      // What every manifest this CLI writes records: its patchy/hotkeys obeys the setting.
      shortcutSetting: 1,
      name: "config-test",
      tier: 2,
      tables: {
        notes: {
          description: "Notes identified by id; count is a whole-number tally.",
          columns: {
            title: { kind: "text", default: "hello" },
            body: { kind: "text", optional: true },
            count: { kind: "integer", default: 0 },
            score: { kind: "number", default: 1.5 },
            active: { kind: "boolean", default: false },
            at: { kind: "timestamp", default: "now" },
            data: { kind: "json", default: { nested: [null, true] } },
            parent: { kind: "ref", table: "notes", optional: true }
          },
          indexes: {
            byCount: { columns: ["count"] },
            byTitle: { columns: ["title"], unique: true }
          },
          shared: true
        }
      },
      files: { attachments: { description: "Note attachments keyed by filename.", shared: true } },
      uses: {
        sales: { kind: "postgres", handle: "warehouse", id: "connection-real", revision: 7 },
        assets: {
          kind: "sharedStore",
          patchId: "abcdefghijkl",
          store: "logos",
          id: "abcdefghijkl/logos",
          revision: 3
        },
        contacts: {
          kind: "sharedTable",
          patchId: "abcdefghijkl",
          table: "contacts",
          id: "abcdefghijkl/contacts",
          revision: 12
        }
      }
    });
  });

  it("refuses uses that aren't declarations by alias", async () => {
    const path = await fixture(
      'export default { name: "listed-uses", tier: 2, tables: {}, files: {}, uses: [] };'
    );
    await expect(ConfigExecution.executeConfig(path, { resolve: false })).rejects.toThrow();
  });

  it("resolves member columns with an unstamped directory declaration", async () => {
    const path = await fixture(`export default defineConfig({
      name: "assignments", tier: 2,
      uses: { members: members() },
      tables: { tasks: table("Tasks assigned to a company user.", {
        owner: t.member(), previous: t.member().optional()
      }) }
    });`);
    const manifest = await executeConfig(path);
    expect(manifest.uses).toEqual({ members: { kind: "members" } });
    expect(manifest.tables.tasks?.columns).toEqual({
      owner: { kind: "member" },
      previous: { kind: "member", optional: true }
    });
  });

  it.each([
    't.member().default("usr_owner")',
    'Object.assign(t.member(), { hasDefault: true, defaultValue: "usr_owner" })',
    '{ kind: "member", default: "usr_owner" }',
    '{ kind: "member", default: undefined }'
  ])("refuses member defaults through config execution: %s", async (owner) => {
    const path = await fixture(`export default defineConfig({
      name: "invalid-member-default", tier: 2,
      uses: { members: members() },
      tables: { tasks: table("Tasks assigned to company users.", { owner: ${owner} }) }
    });`);
    await expect(ConfigExecution.executeConfig(path, { resolve: false })).rejects.toThrow();
  });

  it.each([
    'tables: { tasks: table("Tasks.", { owner: t.member() }) }',
    "uses: { people: members() }"
  ])("refuses invalid member declarations: %s", async (definition) => {
    const path = await fixture(
      `export default defineConfig({ name: "invalid-members", tier: 2, ${definition} });`
    );
    await expect(ConfigExecution.executeConfig(path, { resolve: false })).rejects.toThrow();
  });

  it("reports a thrown config locally without leaking process state into the caller", async () => {
    const before = process.title;
    const path = await fixture(
      'process.title = "patchy-config-child"; throw new Error("config exploded");'
    );
    await expect(executeConfig(path)).rejects.toThrow("config exploded");
    expect(process.title).toBe(before);
  });

  it("does not execute cached config exports from an earlier attempt", async () => {
    const path = await fixture('export default defineConfig({ name: "first-name", tier: 1 });');
    expect((await executeConfig(path)).name).toBe("first-name");
    await writeFile(
      path,
      'export default { name: "second-name", tier: 1, tables: {}, files: {}, uses: {} };'
    );
    expect((await executeConfig(path)).name).toBe("second-name");
  });

  it("rejects a process exit that never returns a config", async () => {
    const path = await fixture("process.exit(0);");
    await expect(executeConfig(path)).rejects.toThrow();
  });

  it.each([
    '{ id: { kind: "text" } }',
    '{ count: { kind: "integer", default: 1.5 } }',
    '{ title: { kind: "text", optional: true, default: "bad" } }',
    '{ title: { kind: "text", default: undefined } }',
    '{ data: { kind: "json", default: { hidden: undefined } } }',
    '{ score: { kind: "number", default: Infinity } }'
  ])("refuses invalid definitions instead of silently changing them: %s", async (columns) => {
    const path = await fixture(
      `export default { name: "invalid-config", tier: 1, tables: { notes: { description: "Notes identified by id.", columns: ${columns}, indexes: {} } }, files: {}, uses: {} };`
    );
    await expect(executeConfig(path)).rejects.toThrow();
  });

  it.each([
    'tables: { notes: table("", { title: t.text() }) }',
    'files: { attachments: files(" \\t\\n") }',
    "tables: { notes: { columns: {}, indexes: {} } }"
  ])("refuses missing or blank descriptions during config execution: %s", async (definition) => {
    const path = await fixture(
      `export default defineConfig({ name: "invalid-description", tier: 1, ${definition} });`
    );
    await expect(executeConfig(path)).rejects.toThrow(/description/i);
  });

  it.each([true, false])(
    "refuses table/store name collisions with resolution %s",
    async (resolve) => {
      const path = await fixture(
        `export default defineConfig({ name: "name-collision", tier: 1,
        tables: { notes: table("Notes identified by id.", { title: t.text() }) },
        files: { notes: files("Note attachments keyed by filename.") }
      });`
      );
      const result = resolve
        ? executeConfig(path)
        : ConfigExecution.executeConfig(path, { resolve: false });
      // Refresh and publish report this through configFailure, naming both primitives.
      const failure = await result.then(() => undefined, ConfigExecution.configFailure);
      expect(failure).toMatchObject({
        code: "invalid_manifest",
        message: expect.stringMatching(/(?=.*table)(?=.*file)(?=.*notes)/i)
      });
    }
  );

  it("refuses a described table column, saying how to fix it", async () => {
    const path = await fixture(
      `export default defineConfig({ name: "described-column", tier: 1,
        tables: { notes: table("Notes identified by id.", { title: t.text().optional().describe("The title.") }) }
      });`
    );
    const failure = await executeConfig(path).then(() => undefined, ConfigExecution.configFailure);
    expect(failure).toMatchObject({
      code: "invalid_manifest",
      message:
        'Column "title" of table "notes" has .describe(), but table columns take no description. Remove .describe(), and say what the column holds in the table\'s description.'
    });
  });

  it("refuses uses below tier 2 before reading generated stamps, but evaluates it for removal", async () => {
    const path = await fixture(
      'export default defineConfig({ name: "own-patch", tier: 1, uses: { members: members(), sales: postgres("warehouse") } });',
      null
    );
    const refusal = await executeConfig(path).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConfigExecution.LowerTierUses);
    expect(ConfigExecution.configFailure(refusal)).toMatchObject({
      code: "tier_mismatch",
      message: expect.stringContaining('cannot declare "members", "sales"')
    });
    expect((await ConfigExecution.executeConfig(path, { resolve: false })).uses).toEqual({
      members: { kind: "members" },
      sales: { kind: "postgres", handle: "warehouse" }
    });
  });

  it.each([true, false])(
    "refuses a config still at tier 0, saying how to move it, with resolution %s",
    async (resolve) => {
      const path = await fixture(
        // Execution strips types without checking them, so a config written before still runs.
        'export default { name: "old-page", tier: 0, tables: {}, files: {}, uses: {} };'
      );
      const result = resolve
        ? executeConfig(path)
        : ConfigExecution.executeConfig(path, { resolve: false });
      const failure = await result.then(() => undefined, ConfigExecution.configFailure);
      expect(failure).toMatchObject({
        code: "tier_mismatch",
        message: "Tier 0 is now tier 1. Set `tier: 1` and run `patchy refresh`."
      });
    }
  );

  it("stamps a model role only with its kind, which the build hands the guest", async () => {
    const source =
      'export default defineConfig({ name: "sorter", tier: 2, uses: { triage: models("triage"), writer: models("writer") } });';
    const stamp = (alias: string, modelKind?: "decision" | "text") => ({
      alias,
      id: `conn_${alias}`,
      revision: 1,
      declaration: { kind: "models", handle: alias, id: `conn_${alias}`, revision: 1 },
      ...(modelKind === undefined ? {} : { modelKind })
    });
    const index = (writer?: "decision" | "text") => ({
      release: RELEASE,
      manifestVersion: MANIFEST_VERSION,
      uses: [stamp("triage", "decision"), stamp("writer", writer)]
    });
    // The stamps and the kinds come from one read of the index, so they can't disagree.
    const { manifest: stamped, modelKinds: kinds } = await ConfigExecution.executeStamped(
      await fixture(source, index("text"))
    );
    expect(stamped.uses).toEqual({
      triage: { kind: "models", handle: "triage", id: "conn_triage", revision: 1 },
      writer: { kind: "models", handle: "writer", id: "conn_writer", revision: 1 }
    });
    expect(kinds).toEqual({ triage: "decision", writer: "text" });
    expect(guestAliases(stamped.uses, kinds).models).toEqual({
      triage: "decision",
      writer: "text"
    });
    // An index from before kinds were stamped is stale: the guest couldn't give it a client.
    await expect(executeConfig(await fixture(source, index()))).rejects.toThrow(
      ConfigExecution.StaleGenerated
    );
  });

  it("refuses declarations without generated stamps instead of inventing ids or revisions", async () => {
    const path = await fixture(
      'export default defineConfig({ name: "missing-stamps", tier: 2, uses: { sales: postgres("warehouse") } });'
    );
    await expect(executeConfig(path)).rejects.toThrow();
  });

  it.each([
    {
      label: "a different release",
      release: `${RELEASE}-stale`,
      manifestVersion: MANIFEST_VERSION
    },
    {
      label: "a different manifest version",
      release: RELEASE,
      manifestVersion: MANIFEST_VERSION + 1
    },
    { label: "a missing release", release: undefined, manifestVersion: MANIFEST_VERSION },
    { label: "a missing manifest version", release: RELEASE, manifestVersion: undefined }
  ])("refuses generated declarations with $label", async ({ release, manifestVersion }) => {
    const path = await fixture(
      'export default defineConfig({ name: "stale-generation", tier: 2, uses: { sales: postgres("warehouse") } });',
      {
        release,
        manifestVersion,
        uses: [
          {
            alias: "sales",
            id: "real",
            revision: 1,
            declaration: { kind: "postgres", handle: "warehouse", id: "real", revision: 1 }
          }
        ]
      }
    );
    await expect(executeConfig(path)).rejects.toMatchObject({ code: "stale_generated" });
  });

  it.each([
    { label: "missing", index: null },
    {
      label: "stale",
      index: { release: `${RELEASE}-stale`, manifestVersion: MANIFEST_VERSION + 1, uses: [] }
    }
  ])("evaluates unresolved declarations for generation with a $label index", async ({ index }) => {
    const path = await fixture(
      'export default defineConfig({ name: "first-generation", tier: 2, uses: { sales: postgres("warehouse") } });',
      index
    );
    expect(await ConfigExecution.executeConfig(path, { resolve: false })).toEqual({
      name: "first-generation",
      tier: 2,
      tables: {},
      files: {},
      uses: { sales: { kind: "postgres", handle: "warehouse" } },
      release: RELEASE,
      manifestVersion: MANIFEST_VERSION,
      shortcutSetting: 1
    });
  });

  it.each([
    {
      label: "removed alias",
      config: "{}",
      stamps: [{ alias: "sales", id: "real", revision: 1 }]
    },
    {
      label: "rebound postgres handle",
      config: '{ sales: postgres("other") }',
      stamps: [{ alias: "sales", id: "real", revision: 1 }]
    },
    {
      label: "ambiguous alias",
      config: '{ sales: postgres("warehouse") }',
      stamps: [
        { alias: "sales", id: "real", revision: 1 },
        { alias: "sales", id: "real", revision: 1 }
      ]
    },
    {
      label: "inconsistent revision",
      config: '{ sales: postgres("warehouse") }',
      stamps: [{ alias: "sales", id: "real", revision: 2 }]
    }
  ])("refuses $label without borrowing stale generated authority", async ({ config, stamps }) => {
    const path = await fixture(
      `export default defineConfig({ name: "changed-uses", tier: 2, uses: ${config} });`,
      {
        release: RELEASE,
        manifestVersion: MANIFEST_VERSION,
        uses: stamps.map((stamp) => ({
          ...stamp,
          declaration: { kind: "postgres", handle: "warehouse", id: "real", revision: 1 }
        }))
      }
    );
    await expect(executeConfig(path)).rejects.toMatchObject({ code: "stale_generated" });
  });

  it.each([
    { builder: "sharedTable", kind: "sharedTable", field: "table" },
    { builder: "sharedStore", kind: "sharedStore", field: "store" }
  ])(
    "does not rebind a changed $kind declaration to its old generated identity",
    async ({ builder, kind, field }) => {
      const path = await fixture(
        `export default defineConfig({ name: "changed-shared", tier: 2, uses: { contacts: ${builder}("abcdefghijkl", "contacts") } });`,
        {
          release: RELEASE,
          manifestVersion: MANIFEST_VERSION,
          uses: [
            {
              alias: "contacts",
              id: "abcdefghijkl/other",
              revision: 1,
              declaration: {
                kind,
                patchId: "abcdefghijkl",
                [field]: "other",
                id: "abcdefghijkl/other",
                revision: 1
              }
            }
          ]
        }
      );
      await expect(executeConfig(path)).rejects.toMatchObject({ code: "stale_generated" });
    }
  );

  it("evaluates staged edits with relative imports without replacing the author's config", async () => {
    const path = await fixture('export default defineConfig({ name: "original-name", tier: 1 });');
    const original = await readFile(path, "utf8");
    await writeFile(join(path, "..", "name.ts"), 'export const name = "staged-name";');
    const source = `import { name } from "./name.ts";\n${original.replace('"original-name"', "name")}`;
    const manifest = await ConfigExecution.executeConfig(path, { resolve: false, source });
    expect(manifest.name).toBe("staged-name");
    expect(await readFile(path, "utf8")).toBe(original);
    await expect(
      ConfigExecution.executeConfig(path, {
        resolve: false,
        source: `${source}\nthrow new Error("staged config refused");`
      })
    ).rejects.toThrow("staged config refused");
    expect(await readFile(path, "utf8")).toBe(original);
    expect(
      (await readdir(join(path, ".."))).filter((name) => name.startsWith(".patchy-config-"))
    ).toEqual([]);
  });
});
