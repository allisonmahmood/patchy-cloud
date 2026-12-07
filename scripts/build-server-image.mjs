// Shared runtime assembly for Dockerfile and the daemonless CI/export path.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    output: { type: "string", default: ".local/server-image.tar" },
    tag: { type: "string", default: "patchy-server:local" },
    target: { type: "string", default: "hosted" },
    stage: { type: "string" },
    help: { type: "boolean", default: false }
  }
});
if (values.help) {
  console.log(`Usage: node scripts/build-server-image.mjs [--target hosted|self-hosted] [--output FILE] [--tag TAG]
       node scripts/build-server-image.mjs [--target hosted|self-hosted] --stage DIRECTORY

Requires Linux x64, Node 24.22.3, pnpm from packageManager, GNU tar and crane v0.22.1.
Run pnpm install --frozen-lockfile first. Builds all server source dependencies.
Exports a Docker-loadable image tar and FILE.json without a daemon or registry push.
The default output is .local/server-image.tar; --stage only assembles the runtime.
SOURCE_DATE_EPOCH and REVISION default to the current git commit's time and hash.
VERSION defaults to the server package version, and for a self-hosted image to its release,
the patchy package version that /api/release reports. No credentials enter the image.
The display font goes in only when packages/core/fonts holds it with the digest
packages/core/fonts/display-font.json pins, as a production deploy puts it there.
The server runs on the Bun the root package.json pins ("bun": "runtime:<version>").
Host: bun dist/start.js (default, user bun, uid 1000). Exec: bun dist/exec.js.
Fleet operations, such as a deploy's promote: bun dist/fleet.js.
--target self-hosted builds a self-hosted instance's image instead: the same runtime with
bun dist/selfhost.js as its command and its build revision in PATCHY_DEPLOYMENT_REVISION,
never with the display font, and with patch files under the data directory it picks.
bun dist/reset-password.js <email> run in it prints a reset link for that account. Both images
carry both entry files; a hosted image never runs either.
PATCHY_RECEIVER_KEY, the project key of Patchy's analytics, and PATCHY_RECEIVER_HOST, its
address (default https://us.i.posthog.com, with no credentials, query or fragment), go into a
self-hosted image for its heartbeat and its requests and feedback; built without the key, it
sends Patchy nothing. A hosted image never reads either.`);
  process.exit(0);
}
if (values.target !== "hosted" && values.target !== "self-hosted")
  throw new Error(`--target is hosted or self-hosted, not ${values.target}.`);
const selfHosted = values.target === "self-hosted";
// Where a self-hosted image's heartbeat and its requests and feedback go (docs/OPERATIONS.md › The
// heartbeat, Requests and feedback): Patchy's analytics, by the project key the image is built
// with, which the repository never holds.
const receiver = selfHosted
  ? { key: process.env.PATCHY_RECEIVER_KEY ?? "", host: process.env.PATCHY_RECEIVER_HOST ?? "" }
  : { key: "", host: "" };
if (receiver.key !== "" && !/^\S+$/.test(receiver.key))
  throw new Error("PATCHY_RECEIVER_KEY must be one word, with no spaces.");
if (receiver.host !== "" && receiver.key === "")
  throw new Error(
    "PATCHY_RECEIVER_HOST needs PATCHY_RECEIVER_KEY: an image without a key sends nothing."
  );
// Parsed as Receiver.host parses it at start (packages/analytics/src/Receiver.ts), and refused
// without echoing it: credentials would be printed, and a query or fragment would carry the capture
// path inside it. Only its origin is ever printed.
const receiverOrigin = (() => {
  if (receiver.host === "") return "https://us.i.posthog.com";
  if (!URL.canParse(receiver.host))
    throw new Error("PATCHY_RECEIVER_HOST must be an http or https URL.");
  const url = new URL(receiver.host);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("PATCHY_RECEIVER_HOST must be an http or https URL.");
  if (url.username !== "" || url.password !== "")
    throw new Error("PATCHY_RECEIVER_HOST must carry no credentials.");
  if (/[?#]/.test(receiver.host))
    throw new Error("PATCHY_RECEIVER_HOST must carry no query or fragment.");
  return url.origin;
})();
if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("The server image recipe requires Linux x64 (the ECS X86_64 target).");
}
// The image records this Node. scripts/image-builder-node.sh reads the version from this line, so
// Deploy builds each commit, a rollback's included, on its own Node: keep the line's shape.
if (process.version !== "v24.22.3") {
  throw new Error("Use Node 24.22.3, matching the Dockerfile's builder and CI.");
}

const run = (command, args, options = {}) =>
  execFileSync(command, args, { cwd: root, stdio: "inherit", ...options });
const capture = (command, args) =>
  run(command, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" }).trim();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const rootPackage = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const serverPackage = JSON.parse(
  await readFile(path.join(root, "apps/server/package.json"), "utf8")
);
// A release is the patchy package's version, which `/api/release` reports (ADR-0011).
const patchyPackage = JSON.parse(
  await readFile(path.join(root, "packages/patchy/package.json"), "utf8")
);
const pnpmVersion = rootPackage.packageManager.slice("pnpm@".length);
if (capture("pnpm", ["--version"]) !== pnpmVersion) {
  throw new Error(`Use pnpm ${pnpmVersion}, as pinned in packageManager.`);
}
const dockerfile = await readFile(path.join(root, "apps/server/Dockerfile"), "utf8");
if (!/^FROM node:24-slim@sha256:[a-f0-9]{64} AS builder$/m.test(dockerfile))
  throw new Error("Dockerfile must pin the node:24-slim builder by digest.");
// One Bun version: the root devDependency, which pnpm installs and CI tests on. The
// runner's tag must name it; the export below also checks the binary itself.
const bun = /^runtime:(\S+)$/.exec(rootPackage.devDependencies?.bun ?? "")?.[1];
if (!bun) throw new Error('The root package.json must pin Bun as "bun": "runtime:<version>".');
const runner = /^FROM (oven\/bun:([^@\s]+)-slim@sha256:[a-f0-9]{64}) AS runner$/m.exec(dockerfile);
if (!runner) throw new Error("Dockerfile must pin the oven/bun slim runner by digest.");
const [, base, baseBun] = runner;
if (baseBun !== bun) {
  throw new Error(`Dockerfile runs Bun ${baseBun}, but the root package.json pins Bun ${bun}.`);
}
const epoch = Number(
  process.env.SOURCE_DATE_EPOCH ?? capture("git", ["show", "-s", "--format=%ct", "HEAD"])
);
if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > 253402300799) {
  throw new Error("SOURCE_DATE_EPOCH must be a nonnegative Unix timestamp before year 10000.");
}
const revision = process.env.REVISION ?? capture("git", ["rev-parse", "HEAD"]);
const created = new Date(epoch * 1000).toISOString();
const metadata = {
  base,
  platform: "linux/amd64",
  sourceDateEpoch: epoch,
  revision,
  // A self-hosted image is labelled with its release, which publishing tags it with
  // (docs/OPERATIONS.md › Publishing the image).
  version: process.env.VERSION ?? (selfHosted ? patchyPackage.version : serverPackage.version),
  node: process.version,
  pnpm: pnpmVersion,
  bun,
  // The deploy workflow promotes with fleetCommand, so a rollback to an image on
  // another runtime promotes with that image's own.
  hostCommand: selfHosted ? ["bun", "dist/selfhost.js"] : ["bun", "dist/start.js"],
  execCommand: ["bun", "dist/exec.js"],
  fleetCommand: ["bun", "dist/fleet.js"],
  user: "bun",
  // Only a self-hosted image says so, so a hosted image's record reads as it always has.
  ...(selfHosted ? { target: "self-hosted" } : {})
};
const buildEnv = { ...process.env, SOURCE_DATE_EPOCH: String(epoch), TZ: "UTC", LC_ALL: "C" };
// The display font isn't in the repo (docs/OPERATIONS.md › The display font). A production deploy
// puts it in core's fonts/ before building; elsewhere, as in CI, it is absent and so is the face.
// Present, it must be the pinned bytes, and pnpm's package files carry it into a hosted image beside
// the committed fonts. A self-hosted image never carries it: its pages fall back to Geist.
const displayFont = JSON.parse(
  await readFile(path.join(root, "packages/core/fonts/display-font.json"), "utf8")
);
const displayFontBytes = await readFile(
  path.join(root, "packages/core/fonts", displayFont.file)
).catch((error) => {
  if (error.code === "ENOENT") return undefined;
  throw error;
});
if (displayFontBytes !== undefined && digest(displayFontBytes) !== displayFont.sha256)
  throw new Error(`packages/core/fonts/${displayFont.file} is not the pinned display font.`);
const temporary = await mkdtemp(path.join(tmpdir(), "patchy-image-"));

// pnpm's package files allowlists retain SDK archives/skills and native platform
// packages. Never copy the checkout, its .env files or home/config directories.
async function stageRuntime(destination) {
  await mkdir(destination);
  run("pnpm", ["--config.verify-deps-before-run=false", "--filter", "@patchy/server...", "build"], {
    env: buildEnv
  });
  const app = path.join(destination, "app");
  run(
    "pnpm",
    [
      "--filter",
      "@patchy/server",
      "deploy",
      "--prod",
      "--legacy",
      "--ignore-scripts",
      "--config.package-import-method=copy",
      // Workspace patches for test-only dependencies go unused in a production deploy.
      "--config.allow-unused-patches=true",
      app
    ],
    { env: buildEnv }
  );
  await copyFile(path.join(root, "LICENSE"), path.join(app, "LICENSE"));
  await mkdir(path.join(destination, "data"));
  await writeFile(path.join(app, "image-build.json"), JSON.stringify(metadata, null, 2) + "\n");

  // Installation bookkeeping and generated command shims contain timestamps and
  // absolute staging paths. Runtime uses package-resolved binaries, not .bin.
  async function normalize(directory) {
    await chmod(directory, 0o755);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (
        path.basename(directory) === "node_modules" &&
        [".bin", ".modules.yaml", ".pnpm-workspace-state-v1.json"].includes(entry.name)
      ) {
        await rm(file, { recursive: true, force: true });
      } else if (path.basename(directory) === ".pnpm" && entry.name === "lock.yaml") {
        await rm(file);
      } else if (entry.isDirectory()) {
        await normalize(file);
      } else if (entry.isFile()) {
        const stat = await lstat(file);
        await chmod(file, stat.mode & 0o111 ? 0o755 : 0o644);
      }
    }
  }
  await normalize(destination);

  for (const file of [
    "dist/start.js",
    "dist/selfhost.js",
    "dist/reset-password.js",
    "dist/exec.js",
    "dist/fleet.js"
  ])
    await access(path.join(app, file));
  const executionRoot = path.join(app, "node_modules/@patchy/execution");
  const execution = createRequire(await realpath(path.join(executionRoot, "package.json")));
  // Supervisors read the loader worker as built; the image carries no bundler to make one.
  const lexer = await import(
    createRequire(path.join(root, "packages/execution/package.json")).resolve("es-module-lexer")
  );
  await lexer.init;
  const [imports] = lexer.parse(await readFile(path.join(executionRoot, "dist/loader.js"), "utf8"));
  if (imports.some(({ specifier }) => specifier !== "cloudflare:workers"))
    throw new Error("The execution loader in dist/loader.js is not bundled.");
  const workerd = createRequire(execution.resolve("workerd/package.json"));
  await access(workerd.resolve("@cloudflare/workerd-linux-64/bin/workerd"));
  const sdkRoot = path.join(app, "node_modules/@patchy/sdk");
  const release = JSON.parse(await readFile(path.join(sdkRoot, "artifacts/release.json"), "utf8"));
  const sdkArchive = await readFile(
    path.join(sdkRoot, "artifacts", `patchy-${release.release}-${release.digest}.tgz`)
  );
  if (digest(sdkArchive) !== release.digest) throw new Error("Packed SDK content digest mismatch.");
  await access(path.join(sdkRoot, "front-door/install.mjs"));
  // The Patchy look stands in for a company with none; it never ships Patchy's logo.
  for (const file of ["look.css", "LOOK.md"])
    await access(path.join(app, "node_modules/@patchy/companies/looks/patchy", file));
  const stagedFont = path.join(app, "node_modules/@patchy/core/fonts", displayFont.file);
  if (selfHosted) {
    await rm(stagedFont, { force: true });
    if (
      await access(stagedFont).then(
        () => true,
        () => false
      )
    )
      throw new Error("The self-hosted runtime still holds the display font.");
  } else if (displayFontBytes !== undefined) {
    const staged = await readFile(stagedFont);
    if (digest(staged) !== displayFont.sha256)
      throw new Error("The staged runtime lacks the display font the checkout holds.");
  }
}

try {
  if (values.stage) {
    await stageRuntime(path.resolve(values.stage));
    console.log(`Staged server runtime at ${path.resolve(values.stage)}`);
  } else {
    if (capture("crane", ["version"]).replace(/^v/, "") !== "0.22.1")
      throw new Error("Use crane v0.22.1.");
    if (!capture("tar", ["--version"]).startsWith("tar (GNU tar)")) {
      throw new Error("GNU tar is required for deterministic archive metadata.");
    }
    // The image must run the very binary the lockfile pins, the one CI's tests run on.
    const baseFiles = path.join(temporary, "base");
    await mkdir(baseFiles);
    run("crane", ["export", "--platform", metadata.platform, base, path.join(baseFiles, "fs.tar")]);
    run("tar", ["--extract", "--file", "fs.tar", "usr/local/bin/bun"], { cwd: baseFiles });
    const [baseBinary, pinnedBinary] = await Promise.all([
      readFile(path.join(baseFiles, "usr/local/bin/bun")),
      readFile(path.join(root, "node_modules/bun/bun"))
    ]);
    if (digest(baseBinary) !== digest(pinnedBinary))
      throw new Error(`${base} does not carry the Bun binary pnpm-lock.yaml pins.`);
    await rm(baseFiles, { recursive: true });
    const rootfs = path.join(temporary, "rootfs");
    await stageRuntime(rootfs);
    const layer = path.join(temporary, "runtime.tar");
    const tarMetadata = [
      "--sort=name",
      "--format=gnu",
      `--mtime=@${epoch}`,
      "--numeric-owner",
      "--hard-dereference"
    ];
    run(
      "tar",
      [
        ...tarMetadata,
        "--owner=0",
        "--group=0",
        "--create",
        "--file",
        layer,
        "--directory",
        rootfs,
        "app"
      ],
      { env: buildEnv }
    );
    // /app stays root-owned; only the host's local content-store directory is writable.
    run(
      "tar",
      [
        ...tarMetadata,
        "--owner=1000",
        "--group=1000",
        "--append",
        "--file",
        layer,
        "--directory",
        rootfs,
        "data"
      ],
      { env: buildEnv }
    );
    const appended = path.join(temporary, "appended.tar");
    run("crane", [
      "append",
      "--platform",
      metadata.platform,
      "--base",
      base,
      "--new_layer",
      layer,
      "--new_tag",
      values.tag,
      "--output",
      appended
    ]);

    // crane mutate only accepts registry inputs. Change the local Docker archive
    // config directly instead of publishing a temporary image or starting a registry.
    const archive = path.join(temporary, "archive");
    await mkdir(archive);
    run("tar", ["--extract", "--file", appended, "--directory", archive, "--no-same-owner"]);
    const manifestPath = path.join(archive, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.length !== 1) throw new Error("Expected one image in the crane archive.");
    const oldConfig = path.join(archive, manifest[0].Config);
    const config = JSON.parse(await readFile(oldConfig, "utf8"));
    config.created = created;
    config.config = {
      ...config.config,
      User: metadata.user,
      WorkingDir: "/app",
      Cmd: metadata.hostCommand,
      Env: [
        ...config.config.Env,
        "NODE_ENV=production",
        "PORT=3000",
        // The self-hosted entrypoint keeps patch files under its data directory, and reports the
        // build in /healthz/deep, as a Patchy Cloud host reports the one its task definition names.
        ...(selfHosted
          ? [`PATCHY_DEPLOYMENT_REVISION=${revision}`]
          : ["PATCHY_STORAGE_DIR=/data/patches"]),
        // A self-hosted image's receiver, only when it was built with one. Publishing adds the same
        // two entries, after the rest, to a release's image built without them
        // (scripts/self-hosted-publish.mjs): keep the two in step.
        ...(receiver.key === "" ? [] : [`PATCHY_RECEIVER_KEY=${receiver.key}`]),
        ...(receiver.host === "" ? [] : [`PATCHY_RECEIVER_HOST=${receiver.host}`])
      ],
      ExposedPorts: { "3000/tcp": {} },
      Volumes: { "/data": {} },
      // The base's own labels describe Bun, not this image.
      Labels: {
        "org.opencontainers.image.source": "https://github.com/allisonmahmood/patchy-cloud",
        "org.opencontainers.image.licenses": "UNLICENSED",
        "org.opencontainers.image.version": metadata.version,
        "org.opencontainers.image.revision": revision,
        "org.opencontainers.image.created": created,
        "org.opencontainers.image.base.name": base,
        "io.patchy.source-date-epoch": String(epoch)
      }
    };
    const configBytes = JSON.stringify(config);
    const configName = `${digest(configBytes)}.json`;
    await rm(oldConfig);
    await writeFile(path.join(archive, configName), configBytes);
    manifest[0].Config = configName;
    await writeFile(manifestPath, JSON.stringify(manifest));
    const output = path.resolve(values.output);
    await mkdir(path.dirname(output), { recursive: true });
    run(
      "tar",
      [
        ...tarMetadata,
        "--owner=0",
        "--group=0",
        "--mode=u+rwX,go+rX,go-w",
        "--create",
        "--file",
        output,
        "--directory",
        archive,
        "."
      ],
      { env: buildEnv }
    );
    const imageDigest = capture("crane", ["digest", "--tarball", output]);
    await writeFile(
      `${output}.json`,
      JSON.stringify(
        { ...metadata, created, crane: "v0.22.1", tag: values.tag, imageDigest },
        null,
        2
      ) + "\n"
    );
    if (selfHosted)
      console.log(
        receiver.key === ""
          ? "Built without PATCHY_RECEIVER_KEY: the image sends Patchy no heartbeat, requests or feedback."
          : `The image sends its heartbeat, requests and feedback to ${receiverOrigin}.`
      );
    console.log(`Exported ${values.tag} (${imageDigest}) to ${output}`);
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
