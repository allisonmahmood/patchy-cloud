// The self-hosted image as a person starts it: `self-hosted/compose.yaml` on new volumes, with only
// a generated Postgres password set. CI's `self-hosted` job runs this after building the image with
// `--target self-hosted`, and publishing runs it on each release's image, with PATCHY_TELEMETRY and
// PATCHY_FEEDBACK off, before pushing it; it needs Docker with compose. It checks that:
//
// 1. `/healthz/deep` answers `ok` with the build revision the image carries, and `/api/release`
//    reports the release its version label names, as publishing it requires.
// 2. The credential key and session secret are made private on the data volume, and a stop and
//    start keeps both.
// 3. Under a container memory limit, the start-up line reports worker limits that follow it, and
//    `PATCHY_LIMITS_JSON`'s entries go over them.
// 4. Against Postgres 16 the server exits with the message that names the minimum version.
//
// Each run makes its own compose projects, named from a random suffix after `--project`'s prefix,
// so two runs never share one. It takes down only those, volumes included, at the end. Every
// docker call has a timeout, so a hung one still reaches the cleanup, and the cleanup repeats
// until nothing carries the project's label (scripts/self-hosted-compose.mjs).
//
// Usage: node scripts/self-hosted-smoke.mjs [--image patchy-self-hosted:ci] [--project PREFIX]
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { leftovers, takeDown } from "./self-hosted-compose.mjs";

const { values } = parseArgs({
  options: {
    image: { type: "string", default: "patchy-self-hosted:ci" },
    project: { type: "string" }
  }
});
const base = `${values.project ?? "patchy-selfhost-smoke"}-${randomBytes(4).toString("hex")}`;
if (!/^[a-z0-9][a-z0-9_-]*$/.test(base))
  throw new Error(`--project must be lowercase letters, digits, dashes and underscores: ${base}`);
// The first project runs the compose file as it is, then under a memory limit; the second
// against Postgres 16.
const projects = { current: base, old: `${base}-pg16` };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const say = (message) => console.log(`[self-hosted] ${message}`);
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const MiB = 1024 ** 2;
// Each project publishes the server on a port of its own.
const ports = { [projects.current]: await freePort(), [projects.old]: await freePort() };
const env = {
  ...process.env,
  POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
  PATCHY_IMAGE: values.image
};
// Compose files over the shipped one, each a case's change to it. JSON is YAML.
const overrides = mkdtempSync(path.join(tmpdir(), "patchy-self-hosted-smoke-"));
const override = (name, services) => {
  const file = path.join(overrides, `${name}.yaml`);
  writeFileSync(file, JSON.stringify({ services }));
  return file;
};
const limited = override("limited", {
  patchy: {
    mem_limit: "1g",
    environment: { PATCHY_LIMITS_JSON: JSON.stringify({ "execution.process.rss": 256 * MiB }) }
  }
});
const postgres16 = override("postgres-16", {
  postgres: { image: "postgres:16-alpine" },
  // Exited, it stays exited, for its exit code and log to be read.
  patchy: { restart: "no" }
});

const docker = (args, timeout = 60_000, port) =>
  execFileSync("docker", args, {
    cwd: root,
    env: port === undefined ? env : { ...env, PATCHY_PORT: String(port) },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL"
  }).trim();
const compose = (project, files, args, timeout) =>
  docker(
    [
      "compose",
      "--project-name",
      project,
      ...["self-hosted/compose.yaml", ...files].flatMap((file) => ["--file", file]),
      ...args
    ],
    timeout,
    ports[project]
  );
const logs = (project, files = []) => {
  try {
    return compose(project, files, ["logs", "--no-color", "--tail", "60"]);
  } catch (error) {
    return String(error);
  }
};
const label = (name) =>
  docker(["image", "inspect", "--format", `{{ index .Config.Labels "${name}" }}`, values.image]);
const revision = label("org.opencontainers.image.revision");
const release = label("org.opencontainers.image.version");

/** Waits for `/healthz/deep` to answer 200, failing early if the server's container exits. */
const healthy = async (project, files = []) => {
  const started = Date.now();
  for (const deadline = started + 180_000; Date.now() < deadline; await sleep(500)) {
    const state = compose(project, files, ["ps", "--all", "--format", "{{.State}}", "patchy"]);
    // The compose file restarts a server that exits, so restarting is exiting too.
    if (state === "exited" || state === "dead" || state === "restarting")
      throw new Error(`The server's container stopped before it served:\n${logs(project, files)}`);
    const response = await fetch(`http://127.0.0.1:${ports[project]}/healthz/deep`, {
      signal: AbortSignal.timeout(2_000)
    }).catch(() => undefined);
    if (response?.status === 200) return { body: await response.json(), ms: Date.now() - started };
  }
  throw new Error(`/healthz/deep did not answer 200 within 180 s:\n${logs(project, files)}`);
};
const secrets = () =>
  compose(
    projects.current,
    [],
    [
      "exec",
      "-T",
      "patchy",
      "sh",
      "-c",
      "cd /data/secrets && stat -c '%a %n' credential-keys session-secret && sha256sum credential-keys session-secret"
    ]
  );

/** The compose file on new volumes: health, the revision, and secrets that last a restart. */
const fresh = async () => {
  compose(projects.current, [], ["up", "--detach", "--quiet-pull"], 300_000);
  const first = await healthy(projects.current);
  if (first.body.ok !== true || first.body.revision !== revision)
    throw new Error(
      `/healthz/deep answered ${JSON.stringify(first.body)}, not revision ${revision}`
    );
  say(`/healthz/deep answered ok with revision ${revision} ${first.ms} ms after compose up`);
  const reported = await fetch(`http://127.0.0.1:${ports[projects.current]}/api/release`, {
    signal: AbortSignal.timeout(5_000)
  }).then((response) => (response.ok ? response.json() : undefined));
  if (reported?.release !== release)
    throw new Error(`/api/release reports release ${reported?.release}, not ${release}`);
  say(`/api/release reports release ${release}`);

  const kept = secrets();
  if (!/^600 credential-keys\n600 session-secret\n/.test(kept))
    throw new Error(`The secrets should be mode 600:\n${kept}`);
  compose(projects.current, [], ["stop"], 120_000);
  compose(projects.current, [], ["start"], 120_000);
  const again = await healthy(projects.current);
  if (secrets() !== kept) throw new Error(`A stop and start changed the secrets:\n${secrets()}`);
  say(`a stop and start kept both secrets; /healthz/deep answered ${again.ms} ms after start`);
};

/** The server recreated under a 1 GiB limit, with one worker limit set by hand. */
const memoryLimited = async () => {
  compose(projects.current, [limited], ["up", "--detach", "patchy"], 120_000);
  await healthy(projects.current, [limited]);
  const lines = compose(
    projects.current,
    [limited],
    ["logs", "--no-color", "--no-log-prefix", "patchy"]
  );
  const line = lines.split("\n").find((entry) => entry.startsWith("Worker limits"));
  // From 1 GiB the server keeps 512 MiB, the workers get 4 processes in 512 MiB
  // (SelfHosted.workerLimits), and the setting's 256 MiB goes over the derived 512 MiB per process.
  const expected =
    "Worker limits from the container's 1024 MiB memory limit, with PATCHY_LIMITS_JSON's entries over them: " +
    JSON.stringify({
      "execution.residency.processes": 4,
      "execution.residency.bytes": 512 * MiB,
      "execution.process.rss": 256 * MiB
    });
  if (line !== expected)
    throw new Error(
      `Start-up reported\n  ${line}\nnot\n  ${expected}\n${logs(projects.current, [limited])}`
    );
  say(`under a 1 GiB limit, start-up reported: ${line}`);
};

/** The compose file over Postgres 16, which the server must refuse by naming the minimum. */
const tooOld = async () => {
  compose(projects.old, [postgres16], ["up", "--detach", "--quiet-pull"], 300_000);
  const deadline = Date.now() + 120_000;
  let state = "";
  for (; Date.now() < deadline; await sleep(500)) {
    state = compose(
      projects.old,
      [postgres16],
      ["ps", "--all", "--format", "{{.State}} {{.ExitCode}}", "patchy"]
    );
    if (state.startsWith("exited")) break;
  }
  const output = compose(
    projects.old,
    [postgres16],
    ["logs", "--no-color", "--no-log-prefix", "patchy"]
  );
  const refusal = output
    .split("\n")
    .find((entry) => entry.includes("Patchy needs Postgres 17 or newer"));
  if (!state.startsWith("exited") || state === "exited 0" || refusal === undefined)
    throw new Error(
      `Against Postgres 16 the server should exit naming the minimum (${state}):\n${output}`
    );
  say(
    `against Postgres 16 the server ${state.replace("exited", "exited with code")}: ${refusal.trim()}`
  );
};

/** The projects this run started, each with the files it was last started from. */
const made = new Map();
let failure;
try {
  for (const project of Object.values(projects))
    if (leftovers(docker, project) !== "")
      throw new Error(`Compose project ${project} already exists; this run makes its own.`);
  made.set(projects.current, []);
  await fresh();
  made.set(projects.current, [limited]);
  await memoryLimited();
  made.set(projects.old, [postgres16]);
  await tooOld();
  say("passed");
} catch (error) {
  failure = error;
  for (const [project, files] of made) console.error(logs(project, files));
} finally {
  for (const [project, files] of made)
    try {
      await takeDown(docker, project, () =>
        compose(project, files, ["down", "--volumes", "--remove-orphans"], 120_000)
      );
    } catch (error) {
      console.error(`Taking down ${project} failed: ${error}`);
      failure ??= error;
    }
  rmSync(overrides, { recursive: true, force: true });
}
if (failure !== undefined) throw failure;
