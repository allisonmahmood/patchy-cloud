// The self-hosted image as a person starts it: `self-hosted/compose.yaml` on new volumes, with only
// a generated Postgres password set. CI's `self-hosted` job runs this after building the image with
// `--target self-hosted`; it needs Docker with compose. It checks that:
//
// 1. `/healthz/deep` answers `ok` with the build revision the image carries.
// 2. The credential key and session secret are made private on the data volume, and a stop and
//    start keeps both.
//
// Each run makes its own compose project, named from a random suffix unless `--project` names it,
// and refuses to start if it already exists. It takes down only that, volumes included, at the
// end. Every docker call has a timeout, so a hung one still reaches the cleanup.
//
// Usage: node scripts/self-hosted-smoke.mjs [--image patchy-self-hosted:ci] [--project NAME]
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    image: { type: "string", default: "patchy-self-hosted:ci" },
    project: { type: "string" }
  }
});
const base = values.project ?? `patchy-selfhost-smoke-${randomBytes(4).toString("hex")}`;
if (!/^[a-z0-9][a-z0-9_-]*$/.test(base))
  throw new Error(`--project must be lowercase letters, digits, dashes and underscores: ${base}`);
const projects = { current: base };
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

// Each project publishes the server on a port of its own.
const ports = { [projects.current]: await freePort() };
const env = {
  ...process.env,
  POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
  PATCHY_IMAGE: values.image
};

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
const revision = docker([
  "image",
  "inspect",
  "--format",
  '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
  values.image
]);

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

  const kept = secrets();
  if (!/^600 credential-keys\n600 session-secret\n/.test(kept))
    throw new Error(`The secrets should be mode 600:\n${kept}`);
  compose(projects.current, [], ["stop"], 120_000);
  compose(projects.current, [], ["start"], 120_000);
  const again = await healthy(projects.current);
  if (secrets() !== kept) throw new Error(`A stop and start changed the secrets:\n${secrets()}`);
  say(`a stop and start kept both secrets; /healthz/deep answered ${again.ms} ms after start`);
};

/** Anything compose labels as one of this run's projects, made by an earlier run. */
const leftovers = (project) =>
  ["ps --all", "volume ls", "network ls"]
    .map((list) =>
      docker([
        ...list.split(" "),
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${project}`
      ])
    )
    .join("");

/** The projects this run started, each with the files it was last started from. */
const made = new Map();
let failure;
try {
  for (const project of Object.values(projects))
    if (leftovers(project) !== "")
      throw new Error(`Compose project ${project} already exists; this run makes its own.`);
  made.set(projects.current, []);
  await fresh();
  say("passed");
} catch (error) {
  failure = error;
  for (const [project, files] of made) console.error(logs(project, files));
} finally {
  for (const [project, files] of made)
    try {
      compose(project, files, ["down", "--volumes", "--remove-orphans"], 120_000);
    } catch (error) {
      console.error(`Taking down ${project} failed: ${error}`);
      failure ??= error;
    }
}
if (failure !== undefined) throw failure;
