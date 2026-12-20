// Updating, checked as a person updates (docs/OPERATIONS.md › Updating): an instance the previous
// release made and used, updated to `--image` with that release's own self-hosted/update.sh, then
// read by this commit's journey; and the backup that update took, put into a new instance by this
// commit's update.sh, read the same way. CI's `self-hosted-update` jobs run it.
//
// 1. Use one explicit source: a local image, a required published version or a base build.
//    Check out the image revision so that we exercise that version's installer and updater.
// 2. That checkout's journey makes the company's things on the previous image and keeps it running
//    (`--keep`), in a folder laid out as a person's: compose.yaml and update.sh from that checkout.
//    A release whose journey can't keep its instance, from before updating, has this commit's
//    journey and update.sh stand in for its own.
// 3. update.sh in that folder updates it to `--image`, which must leave a backup with a manifest, a
//    dump of each database and an archive of the data volume under backups/.
// 4. This commit's journey resumes at the steps that read (`--resume`): the CLI updated with the
//    instance's own installer, both people signing in, both patches holding what they held, the
//    patch's log and an agent reading a row. Then it takes that instance down.
// 5. Restore the backup in a fresh project on the original image with new credentials.
//    Repeat the reads on that image, using the CLI state kept before the upgrade.
//
// Needs what the journey needs, crane for `--published`, and for a base build what
// scripts/build-server-image.mjs needs.
//
// Usage: node scripts/self-hosted-upgrade.mjs --image patchy-self-hosted:ci
//          [--previous IMAGE | --published REPOSITORY | --base REF] [--artifacts DIR]
//          [--client-document URL]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    image: { type: "string", default: "patchy-self-hosted:ci" },
    previous: { type: "string" },
    published: { type: "string" },
    base: { type: "string" },
    artifacts: { type: "string", default: path.join(root, ".local", "self-hosted-journey") },
    "client-document": { type: "string" }
  }
});
if ([values.previous, values.published, values.base].filter(Boolean).length > 1)
  throw new Error("Choose one previous image source.");
const say = (line) => console.log(`[update] ${line}`);
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 1_200_000,
    killSignal: "SIGKILL",
    ...options
  }).trim();
/** Runs a child that prints as it goes, failing with `what` if it fails. */
const visibly = (what, command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: "inherit", timeout: 1_800_000, ...options });
  if (result.status !== 0)
    throw new Error(`${what} failed (${result.error?.message ?? `exit ${result.status}`})`);
};
const label = (name) => (image) =>
  run("docker", ["image", "inspect", "--format", `{{ index .Config.Labels "${name}" }}`, image]);
const revisionOf = label("org.opencontainers.image.revision");
const releaseOf = label("org.opencontainers.image.version");
/** Negative when release `a` is older than `b`, by their numbers. */
const compareReleases = (a, b) => {
  const [x, y] = [a, b].map((release) => release.split(".").map(Number));
  for (let part = 0; part < 3; part++) if (x[part] !== y[part]) return x[part] - y[part];
  return 0;
};
/**
 * The newest release `repository` publishes that is older than `target`, by its tags, or undefined
 * when none is older. `latest` may be ahead of the commit under test, as
 * on main once its own release is out, so it is never taken as the previous release.
 */
const publishedBefore = (repository, target) => {
  const listed = spawnSync("crane", ["ls", repository], { encoding: "utf8", timeout: 120_000 });
  if (listed.status !== 0) throw new Error(`Cannot list published images in ${repository}.`);
  return listed.stdout
    .split("\n")
    .filter((tag) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag))
    .filter((tag) => compareReleases(tag, target) < 0)
    .sort(compareReleases)
    .at(-1);
};
/** Copies `from` to `to`, a new folder, with each link into `from` pointing into `to` instead. */
const copyAway = (from, to) => {
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  const relink = (dir) => {
    for (const name of readdirSync(dir)) {
      const at = path.join(dir, name);
      const stat = lstatSync(at);
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(at);
        if (target === from || target.startsWith(`${from}${path.sep}`)) {
          unlinkSync(at);
          symlinkSync(path.join(to, path.relative(from, target)), at);
        }
      } else if (stat.isDirectory()) relink(at);
    }
  };
  relink(to);
};
/** Docker's own connection settings, all update.sh is given of this run's environment. */
const docker = Object.fromEntries(
  [
    "PATH",
    "HOME",
    "XDG_RUNTIME_DIR",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY"
  ].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))
);

const scratch = mkdtempSync(path.join(tmpdir(), "patchy-selfhost-update-"));
const source = path.join(scratch, "previous");
const kept = path.join(scratch, "journey");
const keptForRestore = path.join(scratch, "journey-restored");
/** The compose projects this run made, for a failure to take down. */
const projects = [];
let worktree = false;
let failure;
try {
  // --- 1. The previous release --------------------------------------------------------------------
  const after = releaseOf(values.image);
  let previous = values.previous;
  if (previous === undefined && values.published !== undefined) {
    const tag = publishedBefore(values.published, after);
    if (tag === undefined) throw new Error(`No published release before ${after}.`);
    previous = `${values.published}:${tag}`;
    run("docker", ["pull", "--quiet", previous]);
    say(`the previous release is ${previous}`);
  }
  const commit =
    previous === undefined
      ? run("git", ["-C", root, "rev-parse", values.base ?? "HEAD^"])
      : revisionOf(previous);
  // A shallow checkout may lack the commit; it is fetched by itself.
  if (spawnSync("git", ["-C", root, "cat-file", "-e", `${commit}^{commit}`]).status !== 0)
    run("git", ["-C", root, "fetch", "--quiet", "--depth", "1", "origin", commit]);
  run("git", ["-C", root, "worktree", "add", "--quiet", "--detach", source, commit]);
  worktree = true;
  visibly(
    "installing the previous release's checkout",
    "pnpm",
    ["install", "--frozen-lockfile", "--silent"],
    { cwd: source }
  );
  if (previous === undefined) {
    previous = `patchy-self-hosted:previous-${commit.slice(0, 12)}`;
    const tarball = path.join(scratch, "previous.tar");
    visibly(
      "building the base commit's image",
      "node",
      [
        ...["scripts/build-server-image.mjs", "--target", "self-hosted"],
        ...["--tag", previous, "--output", tarball]
      ],
      { cwd: source }
    );
    run("docker", ["load", "--quiet", "--input", tarball]);
    say(
      `the previous release is ${previous}, ${releaseOf(previous)}, built from the base commit ${commit.slice(0, 12)}`
    );
  }
  const before = releaseOf(previous);

  // --- 2. Its journey makes the company's things ---------------------------------------------------
  const own = readFileSync(path.join(source, "scripts/self-hosted-journey.mjs"), "utf8").includes(
    'keep: { type: "string" }'
  );
  const maker = own ? source : root;
  const shipped = path.join(own ? source : root, "self-hosted");
  if (!own)
    say(
      "the previous release's journey can't keep its instance, so this commit's journey and update.sh stand in for its own"
    );
  else
    visibly(
      "installing the previous journey's browser",
      "pnpm",
      ["exec", "playwright", "install", "chromium"],
      { cwd: source }
    );
  visibly(
    "the previous release's making steps",
    "node",
    [
      "scripts/self-hosted-journey.mjs",
      ...["--image", previous, "--keep", kept, "--artifacts", path.resolve(values.artifacts)]
    ],
    { cwd: maker }
  );
  const journey = JSON.parse(readFileSync(path.join(kept, "journey.json"), "utf8"));
  const { project } = journey;
  projects.push(project);

  // --- 3. update.sh, from a folder laid out as a person's ------------------------------------------
  const folder = path.join(kept, "install");
  mkdirSync(folder);
  for (const file of ["compose.yaml", "install.sh", "update.sh"])
    copyFileSync(path.join(shipped, file), path.join(folder, file));
  copyFileSync(path.join(kept, "compose.env"), path.join(folder, ".env"));
  copyFileSync(path.join(kept, ".env.instance"), path.join(folder, ".env.instance"));
  visibly(`update.sh from ${before} to ${after}`, "sh", [path.join(folder, "update.sh")], {
    cwd: folder,
    env: {
      ...docker,
      COMPOSE_PROJECT_NAME: project,
      PATCHY_IMAGE: values.image
    }
  });
  const backups = existsSync(path.join(folder, "backups"))
    ? readdirSync(path.join(folder, "backups"))
    : [];
  if (backups.length !== 1)
    throw new Error(`expected update.sh to leave one backup; found ${backups.length}`);
  const [backupName] = backups;
  const backup = path.join(folder, "backups", backupName);
  const files = readdirSync(backup).sort();
  const dumps = files.filter((file) => file.endsWith(".dump"));
  // The platform database and the one company's, the archive and the manifest written last.
  if (
    dumps.length !== 2 ||
    !files.includes("data.tar.gz") ||
    !files.includes("manifest") ||
    files.some((file) => statSync(path.join(backup, file)).size === 0)
  )
    throw new Error(
      `expected the backup to hold a manifest, two database dumps and data.tar.gz; it holds ${files.join(", ")}`
    );
  say(
    `update.sh moved ${project} from ${before} to ${after}, leaving ${backupName}: ${files.join(", ")}`
  );
  // What step 5 needs outlives the instance step 4 takes down: the backup, and what the CLI kept.
  const savedBackup = path.join(scratch, "backup");
  cpSync(backup, savedBackup, { recursive: true });
  copyAway(kept, keptForRestore);

  // --- 4. This commit's journey reads ---------------------------------------------------------------
  const reads = (from, image) =>
    visibly(
      "this commit's reading steps",
      "node",
      [
        "scripts/self-hosted-journey.mjs",
        ...["--image", image, "--resume", from, "--artifacts", path.resolve(values.artifacts)],
        ...(values["client-document"] === undefined
          ? []
          : ["--client-document", values["client-document"]])
      ],
      { cwd: root }
    );
  reads(kept, values.image);
  projects.shift();

  // --- 5. The backup, put into a new instance by this commit's update.sh ---------------------------
  const restored = path.join(scratch, "restored");
  mkdirSync(path.join(restored, "backups"), { recursive: true, mode: 0o700 });
  for (const file of ["compose.yaml", "install.sh", "update.sh"])
    copyFileSync(path.join(root, "self-hosted", file), path.join(restored, file));
  cpSync(savedBackup, path.join(restored, "backups", backupName), { recursive: true });
  // Restore generates both passwords. Keep the port the CLI login names.
  writeFileSync(
    path.join(restored, ".env.instance"),
    "PATCHY_UPDATE_CHECK=off\nPATCHY_TELEMETRY=off\nPATCHY_FEEDBACK=off\n"
  );
  const manifest = readFileSync(path.join(savedBackup, "manifest"));
  const restoredProject = `patchy-restore-${createHash("sha256").update(manifest).digest("hex").slice(0, 12)}`;
  if (
    run("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${restoredProject}`])
  )
    throw new Error("The restore project already exists.");
  const restore = ["update.sh", "--restore", `backups/${backupName}`];
  const options = { cwd: restored, env: { ...docker, PATCHY_PORT: String(journey.port) } };
  const archive = path.join(restored, "backups", backupName, "data.tar.gz");
  writeFileSync(archive, "truncated");
  const invalid = spawnSync("sh", restore, { ...options, encoding: "utf8", timeout: 60000 });
  if (
    invalid.status !== 1 ||
    !invalid.stderr.includes("checksums do not match") ||
    existsSync(path.join(restored, restoredProject))
  )
    throw new Error("A corrupt backup must be refused before creating the restore project.");
  copyFileSync(path.join(savedBackup, "data.tar.gz"), archive);
  visibly(`restore ${before} to a fresh project`, "sh", restore, options);
  projects.push(restoredProject);
  const target = path.join(restored, restoredProject);
  copyFileSync(path.join(target, ".env"), path.join(keptForRestore, "compose.env"));
  if (spawnSync("sh", restore, { ...options, timeout: 60000 }).status !== 1)
    throw new Error("Restoring over an existing target should fail.");
  writeFileSync(
    path.join(keptForRestore, "journey.json"),
    `${JSON.stringify({ ...journey, project: restoredProject }, null, 2)}\n`,
    { mode: 0o600 }
  );
  reads(keptForRestore, previous);
  projects.shift();
  say(
    `passed: ${before} made and used, updated and read on ${after}; its backup put into a new instance by this commit's update.sh and read there too`
  );
} catch (error) {
  failure = error;
  console.error(`[update] FAILED: ${error.message ?? error}`);
  // A journey that failed took its project down; one that kept it, then failed later, didn't.
  for (const name of projects)
    spawnSync(
      "docker",
      [
        "compose",
        "--project-name",
        name,
        "--file",
        path.join(root, "self-hosted/compose.yaml"),
        "down",
        "--volumes",
        "--remove-orphans"
      ],
      {
        stdio: "inherit",
        env: { ...docker, POSTGRES_PASSWORD: "unused", PATCHY_DB_PASSWORD: "unused2" },
        timeout: 120_000
      }
    );
} finally {
  if (worktree)
    spawnSync("git", ["-C", root, "worktree", "remove", "--force", source], { stdio: "inherit" });
  rmSync(scratch, { recursive: true, force: true });
}
if (failure !== undefined) process.exit(1);
