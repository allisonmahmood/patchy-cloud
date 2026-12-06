// The self-hosted image as a person starts it: `self-hosted/compose.yaml` on new volumes, with only
// its two generated passwords set. CI's `self-hosted` job runs this after building the image with
// `--target self-hosted`; it needs Docker with compose. It checks that:
//
// 1. `/healthz/deep` answers `ok` with the build revision the image carries.
// 2. The server's logins are the three the `roles` service makes, none a superuser, and the
//    server's environment holds no superuser's password; the logins hold what docs/OPERATIONS.md
//    › Postgres roles lists and no more, and the superuser owns nothing in the platform database.
// 3. The credential key and session secret are made private on the data volume, and a stop and
//    start keeps both.
// 4. Under a container memory limit, the start-up line reports worker limits that follow it, and
//    `PATCHY_LIMITS_JSON`'s entries go over them.
// 5. A volume started as the compose file started one before the logins, the server signed in as
//    the superuser, which start-up says, moves onto them at its next start from the shipped file.
// 6. Against Postgres 16 the server exits with the message that names the minimum version.
//
// Each run makes its own compose projects, named from a random suffix after `--project`'s prefix,
// so two runs never share one. It takes down only those, volumes included, at the end. Every
// docker call has a timeout, so a hung one still reaches the cleanup, and the cleanup repeats
// until nothing carries the project's label, since a call that outlived its timeout can still be
// making things.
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
import { isDeepStrictEqual, parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    image: { type: "string", default: "patchy-self-hosted:ci" },
    project: { type: "string" }
  }
});
const base = `${values.project ?? "patchy-selfhost-smoke"}-${randomBytes(4).toString("hex")}`;
if (!/^[a-z0-9][a-z0-9_-]*$/.test(base))
  throw new Error(`--project must be lowercase letters, digits, dashes and underscores: ${base}`);
// The first project runs the compose file as it is, then under a memory limit; the second as it
// ran before Patchy's logins, then as it is; the third against Postgres 16.
const projects = { current: base, before: `${base}-before`, old: `${base}-pg16` };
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
const ports = {
  [projects.current]: await freePort(),
  [projects.before]: await freePort(),
  [projects.old]: await freePort()
};
const env = {
  ...process.env,
  POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
  PATCHY_DB_PASSWORD: randomBytes(24).toString("hex"),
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
// The compose file as it ran before Patchy's logins: the server signed in as the superuser for
// everything, and no `roles` service. YAML, for its `!override` tags.
const beforeLogins = path.join(overrides, "before-logins.yaml");
const superuserUrl = "postgres://patchy:${POSTGRES_PASSWORD}@postgres:5432/patchy";
writeFileSync(
  beforeLogins,
  `services:
  roles:
    profiles: [never]
  patchy:
    depends_on: !override
      postgres:
        condition: service_healthy
    environment:
      DATABASE_URL: ${superuserUrl}
      PATCHY_COMPANY_DB_ADMIN_URL: ${superuserUrl}
      PATCHY_COMPANY_DB_URL: ${superuserUrl}
`
);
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

/** One query's JSON answer, as the superuser on the platform database, over Postgres's socket. */
const asSuperuser = (project, query) =>
  JSON.parse(
    compose(
      project,
      [],
      ["exec", "-T", "postgres", "psql", "-U", "patchy", "-d", "patchy", "-AtX", "-c", query]
    ) || "null"
  );

/** What docs/OPERATIONS.md › Postgres roles says the logins hold, and nothing else. */
const plain = {
  login: true,
  superuser: false,
  createrole: false,
  replication: false,
  bypassrls: false
};
const documented = {
  roles: [
    { name: "patchy_data", ...plain, createdb: false, inherit: true },
    { name: "patchy_platform", ...plain, createdb: false, inherit: true },
    { name: "patchy_provisioning", ...plain, createdb: true, inherit: false }
  ],
  memberships: [
    { member: "patchy_provisioning", role: "patchy_data", admin: false, inherit: false, set: true }
  ],
  // The maintenance databases keep PUBLIC's CONNECT, and hold nothing.
  databases: [
    { name: "patchy", owner: "patchy_platform", platform: true, provisioning: false, data: false },
    { name: "postgres", owner: "patchy", platform: true, provisioning: true, data: true },
    { name: "template1", owner: "patchy", platform: true, provisioning: true, data: true }
  ],
  ownedBySuperuser: null
};

/**
 * The server's logins and what they hold: its three URLs name the logins `roles` makes, none a
 * superuser, its environment holds no superuser's password, and the logins, their memberships
 * (both ways) and the databases they reach are `documented`'s, with nothing in the platform database
 * left the superuser's.
 */
const logins = (project, files = []) => {
  const server = compose(project, files, ["exec", "-T", "patchy", "env"]);
  const users = ["DATABASE_URL", "PATCHY_COMPANY_DB_ADMIN_URL", "PATCHY_COMPANY_DB_URL"].map(
    (name) => {
      const line = server.split("\n").find((entry) => entry.startsWith(`${name}=`)) ?? "";
      return URL.canParse(line.slice(name.length + 1))
        ? new URL(line.slice(name.length + 1)).username
        : `no ${name}`;
    }
  );
  if (users.join(" ") !== "patchy_platform patchy_provisioning patchy_data")
    throw new Error(`The server signs in as ${users.join(", ")}, not Patchy's three logins.`);
  if (server.includes(env.POSTGRES_PASSWORD))
    throw new Error("The server's environment holds the superuser's password.");
  const held = {
    roles: asSuperuser(
      project,
      `SELECT json_agg(r ORDER BY name) FROM (SELECT rolname AS name, rolcanlogin AS login,
        rolsuper AS superuser, rolcreatedb AS createdb, rolcreaterole AS createrole,
        rolreplication AS replication, rolbypassrls AS bypassrls, rolinherit AS inherit
        FROM pg_roles WHERE rolname LIKE 'patchy\\_%') r`
    ),
    memberships: asSuperuser(
      project,
      `SELECT json_agg(m ORDER BY member, role) FROM (SELECT a.rolname AS member, b.rolname AS role,
        m.admin_option AS admin, m.inherit_option AS inherit, m.set_option AS set
        FROM pg_auth_members m JOIN pg_roles a ON a.oid = m.member JOIN pg_roles b ON b.oid = m.roleid
        WHERE a.rolname LIKE 'patchy\\_%' OR b.rolname LIKE 'patchy\\_%') m`
    ),
    databases: asSuperuser(
      project,
      `SELECT json_agg(d ORDER BY name) FROM (SELECT datname AS name, pg_get_userbyid(datdba) AS owner,
        has_database_privilege('patchy_platform', datname, 'CONNECT') AS platform,
        has_database_privilege('patchy_provisioning', datname, 'CONNECT') AS provisioning,
        has_database_privilege('patchy_data', datname, 'CONNECT') AS data
        FROM pg_database WHERE datallowconn) d`
    ),
    ownedBySuperuser: asSuperuser(
      project,
      `SELECT json_agg(name) FROM (
        SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relowner = to_regrole(current_user) AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        UNION ALL SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proowner = to_regrole(current_user) AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        UNION ALL SELECT nspname FROM pg_namespace
          WHERE nspowner = to_regrole(current_user) AND nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema') o`
    )
  };
  if (!isDeepStrictEqual(held, documented))
    throw new Error(
      `The logins hold\n${JSON.stringify(held, null, 2)}\nnot\n${JSON.stringify(documented, null, 2)}`
    );
  const roles = compose(project, files, [
    "ps",
    "--all",
    "--format",
    "{{.State}} {{.ExitCode}}",
    "roles"
  ]);
  if (roles !== "exited 0") throw new Error(`The roles service is ${roles}, not exited 0.`);
};

/** The compose file on new volumes: health, the revision, and secrets that last a restart. */
const fresh = async () => {
  compose(projects.current, [], ["up", "--detach", "--quiet-pull"], 300_000);
  const first = await healthy(projects.current);
  if (first.body.ok !== true || first.body.revision !== revision)
    throw new Error(
      `/healthz/deep answered ${JSON.stringify(first.body)}, not revision ${revision}`
    );
  say(`/healthz/deep answered ok with revision ${revision} ${first.ms} ms after compose up`);
  logins(projects.current);
  say(
    "the server signs in as patchy_platform, patchy_provisioning and patchy_data, none a superuser, holding what the docs list and no more"
  );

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

/**
 * A volume started as the compose file started one before Patchy's logins, then started from the
 * shipped file: the superuser made the platform database, and start-up said it signed in as one;
 * the next start's `roles` hands it over, and the server serves on the logins and says nothing.
 */
const beforeTheLogins = async () => {
  const project = projects.before;
  compose(project, [beforeLogins], ["up", "--detach", "--quiet-pull"], 300_000);
  await healthy(project, [beforeLogins]);
  const said = compose(
    project,
    [beforeLogins],
    ["logs", "--no-color", "--no-log-prefix", "patchy"]
  );
  const line = said
    .split("\n")
    .find((entry) => entry.startsWith("DATABASE_URL signs in as a Postgres superuser"));
  if (line === undefined)
    throw new Error(`Start-up never said it signed in as a superuser:\n${said}`);
  const owned = asSuperuser(
    project,
    "SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user"
  );
  if (!(owned > 0)) throw new Error("The superuser-run server's tables aren't the superuser's.");
  say(
    `started as before the logins, ${owned} platform tables were the superuser's, and start-up said: ${line}`
  );

  compose(project, [], ["up", "--detach"], 300_000);
  await healthy(project);
  logins(project);
  const after = compose(project, [], ["logs", "--no-color", "--no-log-prefix", "patchy"]);
  if (after.includes("DATABASE_URL signs in as a Postgres superuser"))
    throw new Error(`Start-up said the server signs in as a superuser:\n${after}`);
  say(
    "started from the shipped file, the roles service handed it over and the server serves on the logins"
  );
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
  made.set(projects.current, [limited]);
  await memoryLimited();
  made.set(projects.before, [beforeLogins]);
  await beforeTheLogins();
  made.set(projects.before, []);
  made.set(projects.old, [postgres16]);
  await tooOld();
  say("passed");
} catch (error) {
  failure = error;
  for (const [project, files] of made) console.error(logs(project, files));
} finally {
  for (const [project, files] of made)
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        compose(project, files, ["down", "--volumes", "--remove-orphans"], 120_000);
        if (leftovers(project) === "") break;
        await sleep(2_000);
      }
      if (leftovers(project) !== "")
        throw new Error(`${project} still has containers, volumes or networks.`);
    } catch (error) {
      console.error(`Taking down ${project} failed: ${error}`);
      failure ??= error;
    }
  rmSync(overrides, { recursive: true, force: true });
}
if (failure !== undefined) throw failure;
