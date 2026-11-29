// @effect-diagnostics nodeBuiltinImport:off -- Copies the workspace to typecheck another integration list.
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));

/**
 * A run that exited non-zero, as text: the error itself, then all it wrote. A checker killed,
 * missing or panicking may write nothing to stdout, and still never reads as clean.
 */
const failed = (name: string, failure: unknown) => {
  const parts = [`${name}: ${failure instanceof Error ? failure.message : String(failure)}`];
  if (typeof failure === "object" && failure !== null) {
    if ("stdout" in failure && typeof failure.stdout === "string") parts.push(failure.stdout);
    if ("stderr" in failure && typeof failure.stderr === "string") parts.push(failure.stderr);
  }
  return parts.filter((part) => part !== "").join("\n");
};

/**
 * Typechecks `packages` in a copy of every package beside the repo, with `files` written over the
 * copy by repo path (only those under `packages/`) and `remove` deleted first. Workspace links are
 * copied as they are, so each package resolves its siblings' copies, and the real root
 * node_modules serves the rest. Answers the diagnostics, empty only when every package's check
 * exited cleanly.
 */
export const typecheckTree = async (options: {
  readonly files: Iterable<readonly [string, string]>;
  readonly remove?: ReadonlyArray<string>;
  readonly packages: ReadonlyArray<string>;
}): Promise<string> => {
  await mkdir(path.join(root, ".local"), { recursive: true });
  const tree = await mkdtemp(path.join(root, ".local", "tree-"));
  try {
    await symlink(path.join(root, "node_modules"), path.join(tree, "node_modules"));
    await cp(path.join(root, "tsconfig.base.json"), path.join(tree, "tsconfig.base.json"));
    for (const name of await readdir(path.join(root, "packages")))
      await cp(path.join(root, "packages", name), path.join(tree, "packages", name), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (source) =>
          !/[\\/](dist|artifacts|\.local)$/.test(source) && !source.endsWith(".test.ts")
      });
    for (const file of options.remove ?? []) await rm(path.join(tree, file), { recursive: true });
    for (const [file, source] of options.files)
      if (file.startsWith("packages/")) {
        await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
        await writeFile(path.join(tree, file), source);
      }
    const failures: string[] = [];
    for (const name of options.packages) {
      const config = path.join(tree, "packages", name, "tsconfig.tree.json");
      await writeFile(
        config,
        JSON.stringify({
          extends: "./tsconfig.json",
          compilerOptions: {
            customConditions: ["development"],
            // Service keys derive from the file's path, which the copy changes.
            plugins: [
              { name: "@effect/language-service", diagnosticSeverity: { deterministicKeys: "off" } }
            ]
          }
        })
      );
      await promisify(execFile)(
        path.join(root, "node_modules/.bin/effect-tsgo"),
        ["tsc", "-p", config, "--pretty", "false"],
        { cwd: tree }
      ).catch((failure: unknown) => failures.push(failed(name, failure)));
    }
    return failures.join("\n");
  } finally {
    await rm(tree, { recursive: true, force: true });
  }
};
