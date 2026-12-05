// The self-hosted image as a person starts it: `self-hosted/compose.yaml` on new volumes, with only
// a generated Postgres password set. CI's `self-hosted` job runs this after building the image with
// `--target self-hosted`; it needs Docker with compose. It checks that:
//
// 1. `/healthz/deep` answers `ok` with the build revision the image carries.
// 2. The credential key and session secret are made private on the data volume, and a stop and
//    start keeps both.
//
// Everything it makes belongs to the compose project it names, which it takes down with its
// volumes at the end.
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
    project: { type: "string", default: "patchy-selfhost-smoke" }
  }
});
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

const port = await freePort();
const env = {
  ...process.env,
  POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
  PATCHY_IMAGE: values.image,
  PATCHY_PORT: String(port)
};
const compose = (...args) =>
  execFileSync(
    "docker",
    ["compose", "--project-name", values.project, "--file", "self-hosted/compose.yaml", ...args],
    { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
const logs = () => {
  try {
    return compose("logs", "--no-color", "--tail", "60");
  } catch (error) {
    return String(error);
  }
};
const revision = execFileSync(
  "docker",
  [
    "image",
    "inspect",
    "--format",
    '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
    values.image
  ],
  { encoding: "utf8" }
).trim();

/** Waits for `/healthz/deep` to answer 200, failing early if the server's container exits. */
const healthy = async () => {
  const started = Date.now();
  for (const deadline = started + 180_000; Date.now() < deadline; await sleep(500)) {
    const state = compose("ps", "--all", "--format", "{{.State}}", "patchy");
    // The compose file restarts a server that exits, so restarting is exiting too.
    if (state === "exited" || state === "dead" || state === "restarting")
      throw new Error(`The server's container stopped before it served:\n${logs()}`);
    const response = await fetch(`http://127.0.0.1:${port}/healthz/deep`, {
      signal: AbortSignal.timeout(2_000)
    }).catch(() => undefined);
    if (response?.status === 200) return { body: await response.json(), ms: Date.now() - started };
  }
  throw new Error(`/healthz/deep did not answer 200 within 180 s:\n${logs()}`);
};
const secrets = () =>
  compose(
    "exec",
    "-T",
    "patchy",
    "sh",
    "-c",
    "cd /data/secrets && stat -c '%a %n' credential-keys session-secret && sha256sum credential-keys session-secret"
  );

try {
  compose("up", "--detach", "--quiet-pull");
  const first = await healthy();
  if (first.body.ok !== true || first.body.revision !== revision)
    throw new Error(
      `/healthz/deep answered ${JSON.stringify(first.body)}, not revision ${revision}`
    );
  say(`/healthz/deep answered ok with revision ${revision} ${first.ms} ms after compose up`);

  const made = secrets();
  if (!/^600 credential-keys\n600 session-secret\n/.test(made))
    throw new Error(`The secrets should be mode 600:\n${made}`);
  compose("stop");
  compose("start");
  const again = await healthy();
  if (secrets() !== made) throw new Error(`A stop and start changed the secrets:\n${secrets()}`);
  say(`a stop and start kept both secrets; /healthz/deep answered ${again.ms} ms after start`);
  say("passed");
} catch (error) {
  console.error(logs());
  throw error;
} finally {
  compose("down", "--volumes", "--remove-orphans");
}
