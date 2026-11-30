// @effect-diagnostics nodeBuiltinImport:off -- Copies the workspace to check another integration list.
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as Effect from "effect/Effect";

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
 * A copy of every package beside the repo, with the repo directories in `copy` beside them,
 * `remove` deleted and then `files` written over the copy by repo path, deleted when its scope
 * closes. Workspace links are copied as they are, so each package resolves its siblings' copies;
 * the real root node_modules and test helpers serve the rest.
 */
export const tree = Effect.fn("IntegrationTree.tree")(function* (options: {
  readonly files: Iterable<readonly [string, string]>;
  readonly copy?: ReadonlyArray<string>;
  readonly remove?: ReadonlyArray<string>;
}) {
  const tree = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      await mkdir(path.join(root, ".local"), { recursive: true });
      return mkdtemp(path.join(root, ".local", "tree-"));
    }),
    (tree) => Effect.promise(() => rm(tree, { recursive: true, force: true }))
  );
  yield* Effect.promise(async () => {
    await symlink(path.join(root, "node_modules"), path.join(tree, "node_modules"));
    // Package test fixtures import the root test helpers.
    await symlink(path.join(root, "test"), path.join(tree, "test"));
    for (const config of ["tsconfig.base.json", "tsconfig.test.json"])
      await cp(path.join(root, config), path.join(tree, config));
    for (const name of await readdir(path.join(root, "packages")))
      await cp(path.join(root, "packages", name), path.join(tree, "packages", name), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (source) =>
          !/[\\/](dist|artifacts|\.local)$/.test(source) && !source.endsWith(".test.ts")
      });
    for (const directory of options.copy ?? [])
      await cp(path.join(root, directory), path.join(tree, directory), { recursive: true });
    for (const file of options.remove ?? []) await rm(path.join(tree, file), { recursive: true });
    for (const [file, source] of options.files) {
      await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
      await writeFile(path.join(tree, file), source);
    }
  });
  return tree;
});

/**
 * Typechecks each project directory in `tree`, such as `packages/api`, with its own tsconfig: the
 * diagnostics, empty only when all exit cleanly.
 */
export const typecheck = (tree: string, projects: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const failures: string[] = [];
    for (const name of projects) {
      const config = path.join(tree, name, "tsconfig.tree.json");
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
  });
