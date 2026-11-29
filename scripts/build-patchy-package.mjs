// Bundle all dependencies: the release installs offline, without registry access or scripts.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  access,
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import * as esbuild from "esbuild";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = path.join(repoRoot, "packages/patchy");
const distDir = path.join(packageDir, "dist");
const packageJson = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
const rootSkillDir = path.join(repoRoot, "skills/patchy");
// pnpm 12.11+ reads a dependency's `skills/<name>/SKILL.md` as agent skills awaiting approval and
// says so on every install in a patch repo. `patchy setup` installs this one, so it sits elsewhere.
const packageSkillDir = path.join(packageDir, "global-skill");
const uiEntries = ["preact", "preact/jsx-runtime", "preact/jsx-dev-runtime"];
const publicEntries = ["config", "client", "server", "csv", "hotkeys", "dev", ...uiEntries];

/** A source file's top-level string and number constants, by name. */
const literals = async (file) => {
  const { program } = parse(await readFile(file, "utf8"), {
    sourceType: "module",
    plugins: ["typescript"]
  });
  const values = {};
  for (const statement of program.body) {
    const variable =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (variable?.type !== "VariableDeclaration") continue;
    for (const declaration of variable.declarations) {
      const value = declaration.init;
      if (
        declaration.id.type === "Identifier" &&
        (value?.type === "StringLiteral" || value?.type === "NumericLiteral")
      ) {
        values[declaration.id.name] = value.value;
      }
    }
  }
  return values;
};
const api = await literals(path.join(repoRoot, "packages/api/src/schemas.ts"));
const runtime = await literals(path.join(packageDir, "src/release.ts"));
// API cannot depend on patchy (the CLI bundles API). Fail the build rather than
// let its independent wire constants or current release drift from the artifact.
if (
  api.CURRENT_RELEASE !== packageJson.version ||
  api.MANIFEST_VERSION !== runtime.MANIFEST_VERSION ||
  api.WIRE_VERSION !== runtime.WIRE_VERSION
) {
  throw new Error("Patchy package version and API/runtime release constants disagree.");
}

// Every test run and dev start stages this package, and a full build takes
// ~15s. A packing build records what it read; the next one skips straight to
// staging when none of those files changed and every output is still there.
// Dependencies count through the lockfile. PATCHY_PACKAGE_REBUILD=1 forces it.
const packing = !process.argv.includes("--bundle-only");
const artifactsDir = path.join(packageDir, "artifacts");
const stampFile = path.join(artifactsDir, "build-inputs.json");
const relative = (file) => path.relative(repoRoot, path.resolve(file)).split(path.sep).join("/");
const filesUnder = async (dir) =>
  (await readdir(path.join(repoRoot, dir), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(path.join(entry.parentPath, entry.name)));
// Workspace manifests steer module resolution through their exports maps.
const fixedInputs = async () => [
  "scripts/build-patchy-package.mjs",
  "scripts/copy-sdk-artifact.mjs",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
  "LICENSE",
  "packages/patchy/README.md",
  "packages/patchy/tsconfig.json",
  "packages/patchy/tsconfig.build.json",
  "packages/patchy/src/toolchain.json",
  "packages/api/src/schemas.ts",
  ...(await filesUnder("skills")),
  ...(
    await Promise.all(
      ["apps", "packages"].map(async (dir) =>
        (await readdir(path.join(repoRoot, dir))).map((name) => `${dir}/${name}/package.json`)
      )
    )
  ).flat()
];
const hashInputs = async (files) => {
  const hashes = {};
  for (const file of [...new Set(files)].sort()) {
    const bytes = await readFile(path.join(repoRoot, file)).catch(() => undefined);
    hashes[file] = bytes ? createHash("sha256").update(bytes).digest("hex") : null;
  }
  return hashes;
};
/** Everything a packing build leaves behind: bundles, declarations, skills, license and release. */
const builtOutputs = async () => [
  ...(await filesUnder("packages/patchy/dist")),
  ...(await filesUnder("packages/patchy/global-skill")),
  "packages/patchy/LICENSE",
  ...(await filesUnder("packages/patchy/artifacts")).filter((file) => file !== relative(stampFile))
];
const unchanged = async () => {
  if (!packing || process.env.PATCHY_PACKAGE_REBUILD === "1") return false;
  const stamp = await readFile(stampFile, "utf8").then(JSON.parse, () => undefined);
  if (!stamp) return false;
  const current = await hashInputs([...Object.keys(stamp.inputs), ...(await fixedInputs())]);
  if (JSON.stringify(current) !== JSON.stringify(stamp.inputs)) return false;
  const present = await Promise.all(
    stamp.outputs.map((file) =>
      access(path.join(repoRoot, file)).then(
        () => true,
        () => false
      )
    )
  );
  return present.every(Boolean);
};

if (await unchanged()) {
  process.stdout.write("patchy: inputs unchanged since the last build; reusing its artifacts.\n");
  if (process.argv.includes("--stage-for-server")) await import("./copy-sdk-artifact.mjs");
  process.exit(0);
}

// The module graph the bundles and declarations actually read, outside node_modules.
const graph = new Set();
const record = (files) => {
  for (const file of files) {
    const name = relative(file);
    if (!name.startsWith("..") && !name.split("/").includes("node_modules")) graph.add(name);
  }
};
const bundle = async (options) => {
  const result = await esbuild.build({ ...options, metafile: true });
  record(Object.keys(result.metafile.inputs));
};

const startedAt = Date.now();
await rm(stampFile, { force: true });
await rm(distDir, { recursive: true, force: true });
const common = {
  bundle: true,
  format: "esm",
  sourcemap: true,
  tsconfig: path.join(packageDir, "tsconfig.json"),
  conditions: ["development"],
  // Its WASM/data and worker-relative imports must remain a real package. npm packs it with Patchy.
  external: ["@electric-sql/pglite", "@electric-sql/pglite/*", "esbuild"],
  // CSSTree's Node entry reads JSON at runtime; its standalone build embeds that data.
  alias: { "css-tree": path.join(packageDir, "node_modules/css-tree/dist/csstree.esm.js") }
};
const requireBanner =
  "import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __dirnameOf } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameOf(__filename);";
await bundle({
  ...common,
  entryPoints: [path.join(packageDir, "src/index.ts")],
  outfile: path.join(distDir, "index.js"),
  platform: "node",
  target: "node22",
  banner: { js: `#!/usr/bin/env node\n${requireBanner}` }
});
// The executable checks the running Node before it loads the CLI bundle.
await bundle({
  entryPoints: [path.join(packageDir, "src/bin.ts")],
  outfile: path.join(distDir, "bin.js"),
  bundle: true,
  format: "esm",
  platform: "node",
  // Old Node must parse it to reach the check.
  target: "es2020",
  external: ["./index.js"],
  banner: { js: "#!/usr/bin/env node" }
});
await bundle({
  ...common,
  entryPoints: ["config", "server", "csv"].map((name) => path.join(packageDir, `src/${name}.ts`)),
  outdir: distDir,
  platform: "browser",
  target: "es2022",
  // Config builders stay lightweight; executeConfig loads the separate Node bundle on demand.
  external: ["./executeConfig.js"]
});
await bundle({
  entryPoints: ["client", "hotkeys", ...uiEntries].map((name) =>
    path.join(packageDir, `src/${name}.ts`)
  ),
  outdir: distDir,
  outbase: path.join(packageDir, "src"),
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  sourcemap: true,
  conditions: common.conditions,
  // Client and hooks share the document port; all UI entries share one physical Preact stack.
  external: ["preact", "preact/*", "@preact/signals", "@preact/signals-core"]
});
await bundle({
  ...common,
  external: [...common.external, "./dev.js"],
  entryPoints: ["dev", "devChild", "executeConfig", "executeConfigChild", "toolchainChild"].map(
    (name) => path.join(packageDir, `src/${name}.ts`)
  ),
  outdir: distDir,
  platform: "node",
  target: "node22",
  banner: { js: requireBanner }
});
await bundle({
  entryPoints: [path.join(repoRoot, "packages/execution/src/loader.ts")],
  outfile: path.join(distDir, "loader.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  conditions: common.conditions,
  external: ["cloudflare:workers"],
  minify: true,
  legalComments: "none"
});
// TypeScript 7 emits the public entries' declarations, reading workspace packages from source;
// Rolldown bundles them, so private workspace types stay out of the release. The emit also
// lists the files it read, which is how a later build knows they changed. Only the files the
// bundle publishes must emit cleanly: the dev runtime's internals infer types TypeScript can't
// name in a declaration, and no published type reaches them.
const declarationDir = await mkdtemp(path.join(tmpdir(), "patchy-declarations-"));
try {
  const emit = spawnSync(
    process.execPath,
    [
      path.join(repoRoot, "node_modules/typescript/bin/tsc"),
      "-p",
      path.join(packageDir, "tsconfig.build.json"),
      "--rootDir",
      repoRoot,
      "--outDir",
      declarationDir,
      "--pretty",
      "false",
      "--listFiles"
    ],
    { cwd: repoRoot, encoding: "utf8" }
  );
  const lines = emit.stdout.split("\n").filter((line) => line.trim() !== "");
  const diagnostics = lines.filter((line) => /: error TS\d+:/.test(line));
  if (emit.status !== 0 && diagnostics.length === 0)
    throw new Error(`Declaration emit failed: ${emit.stderr || emit.stdout}`);
  record(lines.filter((line) => path.isAbsolute(line)));
  // Authored declaration companions (for service-free JS config helpers) are inputs, not tsc
  // outputs. Keep them beside the emitted declarations before bundling the public surface.
  for (const source of lines.filter(
    (line) =>
      path.isAbsolute(line) &&
      line.endsWith(".d.ts") &&
      line.startsWith(path.join(packageDir, "src") + path.sep)
  )) {
    const target = path.join(declarationDir, path.relative(repoRoot, source));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
  }

  const declarations = await rolldown({
    // Temporary emitter paths must not leak into published declarations or chunk hashes.
    experimental: { attachDebugInfo: "none" },
    input: Object.fromEntries(
      publicEntries.map((name) => [
        name,
        path.join(declarationDir, `packages/patchy/src/${name}.d.ts`)
      ])
    ),
    // The release's own dependencies ship beside it, so consumers read their types; every other
    // type is inlined, whatever the shell's NODE_PATH resolves.
    external: (id) =>
      Object.keys(packageJson.dependencies).some(
        (name) => id === name || id.startsWith(`${name}/`)
      ),
    // This bundles existing declarations; it loads no compiler API.
    plugins: [dts({ dtsOnly: true, tsconfig: false, generator: "oxc" })]
  });
  try {
    const { output } = await declarations.write({
      dir: distDir,
      format: "es",
      entryFileNames: "[name].d.ts",
      chunkFileNames: "_types/[name]-[hash].d.ts"
    });
    const published = new Set(
      output
        .flatMap((chunk) => (chunk.type === "chunk" ? chunk.moduleIds : []))
        .map((id) => path.relative(declarationDir, id).replace(/\.d\.ts$/, ""))
    );
    const blocking = diagnostics.filter((line) => {
      const file = /^(.+?)\(\d+,\d+\)/.exec(line)?.[1];
      return file === undefined || published.has(file.replace(/\.tsx?$/, ""));
    });
    if (blocking.length > 0)
      throw new Error(`Published declarations failed to emit:\n${blocking.join("\n")}`);
    // A workspace type the bundler couldn't inline reaches consumers as an import they can't
    // resolve (TS2307), so the release refuses it here instead.
    const leaked = output.filter(
      (chunk) => chunk.type === "chunk" && /(?:from|import\()\s*["']@patchy\//.test(chunk.code)
    );
    if (leaked.length > 0)
      throw new Error(
        `Published declarations import a workspace package:\n${leaked.map((chunk) => chunk.fileName).join("\n")}`
      );
  } finally {
    await declarations.close();
  }
} finally {
  await rm(declarationDir, { recursive: true, force: true });
}
for (const executable of ["bin.js", "index.js"]) await chmod(path.join(distDir, executable), 0o755);
await mkdir(path.join(distDir, "licenses"), { recursive: true });
await copyFile(
  path.join(packageDir, "node_modules/papaparse/LICENSE"),
  path.join(distDir, "licenses/papaparse-LICENSE")
);
await copyFile(
  path.join(packageDir, "node_modules/ignore/LICENSE-MIT"),
  path.join(distDir, "licenses/ignore-LICENSE")
);
await copyFile(
  path.join(packageDir, "node_modules/yaml/LICENSE"),
  path.join(distDir, "licenses/yaml-LICENSE")
);
// The hotkeys bundle carries TanStack Hotkeys, its core and Preact adapter under one notice.
const tanstackHotkeys = await realpath(
  path.join(packageDir, "node_modules/@tanstack/preact-hotkeys")
);
await copyFile(
  path.join(tanstackHotkeys, "LICENSE"),
  path.join(distDir, "licenses/tanstack-hotkeys-LICENSE")
);
await access(path.join(rootSkillDir, "SKILL.md"));
// Earlier builds copied the skill to `skills/`; that copy is no longer packed or ignored.
await rm(path.join(packageDir, "skills"), { recursive: true, force: true });
await rm(packageSkillDir, { recursive: true, force: true });
await cp(rootSkillDir, packageSkillDir, { recursive: true });
await copyFile(path.join(repoRoot, "LICENSE"), path.join(packageDir, "LICENSE"));

if (!process.argv.includes("--bundle-only")) {
  await mkdir(artifactsDir, { recursive: true });
  // npm's bundled-dependency traversal cannot pack pnpm's Preact peer links.
  // Materialize the exact installed packages into one node_modules before packing.
  const staging = await mkdtemp(path.join(artifactsDir, ".pack-"));
  try {
    for (const file of ["package.json", "LICENSE", ...packageJson.files]) {
      await cp(path.join(packageDir, file), path.join(staging, file), { recursive: true });
    }
    for (const dependency of packageJson.bundledDependencies) {
      await cp(
        await realpath(path.join(packageDir, "node_modules", dependency)),
        path.join(staging, "node_modules", dependency),
        { recursive: true }
      );
    }
    execFileSync(
      process.execPath,
      [
        path.join(repoRoot, "node_modules/npm/bin/npm-cli.js"),
        "pack",
        "--ignore-scripts",
        "--pack-destination",
        artifactsDir
      ],
      { cwd: staging, stdio: "inherit" }
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  const name = `patchy-${packageJson.version}.tgz`;
  const tarball = await readFile(path.join(artifactsDir, name));
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  const digest = createHash("sha256").update(tarball).digest("hex");
  const filename = `patchy-${packageJson.version}-${digest}.tgz`;
  await rename(path.join(artifactsDir, name), path.join(artifactsDir, filename));
  const toolchain = JSON.parse(await readFile(path.join(packageDir, "src/toolchain.json"), "utf8"));
  await writeFile(
    path.join(artifactsDir, "release.json"),
    JSON.stringify(
      {
        release: packageJson.version,
        digest,
        toolchain,
        integrity,
        manifestVersion: api.MANIFEST_VERSION,
        wireVersion: api.WIRE_VERSION
      },
      null,
      2
    ) + "\n"
  );
  for (const entry of await readdir(artifactsDir, { withFileTypes: true })) {
    if (
      entry.isFile() &&
      entry.name !== filename &&
      /^patchy-[A-Za-z0-9][A-Za-z0-9.+-]*-[a-f0-9]{64}\.tgz$/.test(entry.name)
    ) {
      await rm(path.join(artifactsDir, entry.name));
    }
  }
  // An input edited mid-build may not be what the artifact holds: leave no stamp.
  const files = [...graph, ...(await fixedInputs())];
  const mtimes = await Promise.all(
    files.map((file) =>
      stat(path.join(repoRoot, file)).then(
        (info) => info.mtimeMs,
        () => 0
      )
    )
  );
  if (mtimes.every((mtime) => mtime < startedAt)) {
    const inputs = await hashInputs(files);
    const outputs = await builtOutputs();
    await writeFile(stampFile, JSON.stringify({ inputs, outputs }, null, 2) + "\n");
  }
}
if (process.argv.includes("--stage-for-server")) {
  await import("./copy-sdk-artifact.mjs");
}
