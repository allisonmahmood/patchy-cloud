// Decides what a release's self-hosted image publishes, by the rules in `decide`, and publishes it
// (docs/OPERATIONS.md › Publishing the image). The Publish self-hosted image workflow runs
// `repository` and `plan` before anything is built, and `push` once the image is;
// scripts/self-hosted-publish-rules.mjs runs them against a throwaway local registry. It knows
// nothing of GitHub, runs nothing from the commit it publishes, and reaches only the registry
// `--repository` names.
//
//   repository
//         The registry repository releases go to: the one whose `latest` is the compose file's
//         default image, so a release goes where an install pulls from. Asks no registry.
//   plan  --repository REPO --commit SHA --trigger deploy|hand [--source DIR] [--json]
//         What a run for the commit may write, and why, from what the registry holds now. Writes
//         nothing. `deploy` is a Deploy run that released the commit; `hand`, a run started by
//         hand. DIR is a clone holding the commit, by default this script's.
//   push  --repository REPO --commit SHA --release RELEASE --tags TAGS --image TARBALL
//         Writes what is still due of TAGS, the plan's comma-separated tags for the commit's
//         RELEASE: the release's number if the registry still lacks it, pushed by digest and
//         tagged from that digest, and `latest` if it still points at an older release. It
//         refuses an image whose labels name another commit or release than the plan's, or that
//         carries no PATCHY_RECEIVER_KEY and so would send Patchy nothing. The workflow runs it
//         once for each tag, so its report can tell them apart.
//
// Needs git for `plan`, Docker with compose for `repository`, and crane, signed in to the
// registry, for `plan` and `push`. Exits 1, saying why, on anything it can't do; deciding to
// write nothing is not a failure.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A release id as it is published and as `/api/release` reports it. */
const named = (id) => `0.${id}.0`;
/** The release id a tag or label names, or undefined for anything else, `latest` among them. */
const idOf = (name) => {
  const id = /^0\.([1-9]\d*)\.0$/.exec(name ?? "")?.[1];
  return id === undefined ? undefined : Number(id);
};

/**
 * What a run may write for `release`, the id its commit carries: `tags`, holding the release's
 * number, `latest`, both or neither, and `why`, a sentence. `published` is the ids the registry
 * holds, `latest` the id `latest` points at, if it exists.
 *
 * - A number is written once: never while the registry holds it, whatever commit asks.
 * - `latest` moves only to a release newer than the one it points at, and never past a newer
 *   published one, so it stays the newest; the first publish creates it.
 * - A Deploy run (`deploy`) writes nothing for a release older than the newest published one: the
 *   registry can't tell a rollback from a late publish, so a rollback writes nothing. A release
 *   whose own publish failed is written by the next Deploy run that still carries it.
 * - A Deploy run writes nothing until something is published: the first publish is started by
 *   hand, so a rollback can't be the first.
 * - A run started by hand (`hand`) writes its release's number if it is missing, and moves
 *   `latest` only forward.
 */
const decide = ({ trigger, release, published, latest }) => {
  const name = named(release);
  const newest = published.length === 0 ? undefined : Math.max(...published);
  if (trigger === "deploy" && newest === undefined)
    return {
      tags: [],
      why: `Nothing is published yet, and the first publish is started by hand, so this run publishes nothing. Start one for this commit to publish ${name}.`
    };
  if (trigger === "deploy" && release < newest)
    return {
      tags: [],
      why: `${name} is older than ${named(newest)}, the newest published release, so a deploy of it publishes nothing${published.includes(release) ? "" : `. If ${name} was never published and this deploy wasn't a rollback, start a run by hand for this commit`}.`
    };
  const number = !published.includes(release);
  const moves = (latest === undefined || latest < release) && !(release < newest);
  const tags = [...(number ? [name] : []), ...(moves ? ["latest"] : [])];
  const newer = named(Math.max(newest ?? 0, latest ?? 0));
  if (number && moves)
    return {
      tags,
      why:
        newest === undefined
          ? `Nothing is published yet, so this run publishes ${name} and creates latest at it.`
          : `${name} is newer than ${named(newest)}, the newest published release, so this run publishes it and moves latest to it.`
    };
  if (number)
    return {
      tags,
      why: `${name} isn't published, and ${newer} is newer, so this run publishes ${name} and leaves latest where it is.`
    };
  if (moves)
    return {
      tags,
      why: `${name} is already published, but ${latest === undefined ? "latest doesn't exist" : `latest points at ${named(latest)}`}, so latest moves to it.`
    };
  return {
    tags,
    why: `${name} is already published and ${latest === release ? "latest points at it" : `${newer} is newer`}, so this run publishes nothing.`
  };
};

// --- The commit, the image and the registry ----------------------------------------------------

const run = (command, args, { cwd = root, env = process.env, timeout = 120_000 } = {}) =>
  execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024
  }).trim();

/**
 * The release id `commit` carries: its `patchy` package's version, which its server reports at
 * `/api/release` and which names its newest What's new release (ADR-0011). Read from git as data,
 * so nothing of the commit runs.
 */
const releaseOf = (source, commit) => {
  let text;
  try {
    text = run("git", ["show", `${commit}:packages/patchy/package.json`], { cwd: source });
  } catch (error) {
    throw new Error(`${commit} has no packages/patchy/package.json to read its release from.`, {
      cause: error
    });
  }
  const version = JSON.parse(text).version;
  const id = idOf(version);
  if (id === undefined)
    throw new Error(`${commit} carries patchy ${version}, not a release of the form 0.<id>.0.`);
  return id;
};

/** Docker's own connection settings and nothing else of the caller's environment. */
const dockerEnv = Object.fromEntries(
  [
    "PATH",
    "HOME",
    "XDG_RUNTIME_DIR",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY"
  ].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))
);

/**
 * The repository releases are published to: the compose file's default image, when PATCHY_IMAGE
 * is unset, must be its `latest`. That default is the one place the name lives.
 */
const composeRepository = () => {
  const empty = mkdtempSync(path.join(tmpdir(), "patchy-publish-env-"));
  try {
    writeFileSync(path.join(empty, ".env"), "");
    const config = run(
      "docker",
      [
        ...["compose", "--file", path.join(root, "self-hosted/compose.yaml")],
        ...["--env-file", path.join(empty, ".env"), "config", "--format", "json"]
      ],
      { env: { ...dockerEnv, POSTGRES_PASSWORD: "unused" } }
    );
    const image = JSON.parse(config).services?.patchy?.image;
    const repository = /^(.+\/[^:/]+):latest$/.exec(image ?? "")?.[1];
    if (repository === undefined)
      throw new Error(`The compose file's default image is ${image}, not a repository's latest.`);
    return repository;
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
};

/** crane's answer, or `undefined` when the registry says what it's asked for doesn't exist. */
const crane = (args, missing) => {
  const result = spawnSync("crane", args, {
    encoding: "utf8",
    timeout: 300_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) throw new Error(`crane ${args[0]} couldn't run: ${result.error.message}`);
  if (result.status === 0) return result.stdout.trim();
  if (missing?.test(result.stderr)) return undefined;
  throw new Error(`crane ${args[0]} failed: ${result.stderr.trim()}`);
};

/** The release ids `repository` holds and the one `latest` points at, read from its labels. */
const holdings = (repository) => {
  // A repository nothing was tagged in yet doesn't exist; anything else, such as a refusal, stops.
  const tags = crane(["ls", repository], /NAME_UNKNOWN/)?.split("\n") ?? [];
  const published = tags.map(idOf).filter((id) => id !== undefined);
  if (!tags.includes("latest")) return { published, latest: undefined };
  // The config carries the image's environment, the receiver key among it: never print it.
  const config = JSON.parse(crane(["config", `${repository}:latest`]));
  const latest = idOf(config.config?.Labels?.["org.opencontainers.image.version"]);
  if (latest === undefined)
    throw new Error(`${repository}:latest names no release in its labels; fix it by hand.`);
  return { published, latest };
};

/** The config of the one image in a Docker archive, as `docker load` reads it. */
const archivedConfig = (tarball) => {
  const entries = run("tar", ["--list", "--file", tarball]).split("\n");
  const read = (name) => {
    const entry = entries.find((candidate) => candidate === name || candidate === `./${name}`);
    if (entry === undefined) throw new Error(`${tarball} has no ${name}.`);
    return JSON.parse(run("tar", ["--extract", "--to-stdout", "--file", tarball, entry]));
  };
  const manifest = read("manifest.json");
  if (!Array.isArray(manifest) || manifest.length !== 1)
    throw new Error(`${tarball} should hold one image.`);
  return read(manifest[0].Config);
};

/** Refuses an image that isn't the planned commit's release, or that would send Patchy nothing. */
const requirePublishable = (tarball, { commit, release }) => {
  const config = archivedConfig(tarball).config ?? {};
  const labels = config.Labels ?? {};
  const revision = labels["org.opencontainers.image.revision"];
  const version = labels["org.opencontainers.image.version"];
  if (revision !== commit)
    throw new Error(`The image is labelled with commit ${revision}, not ${commit}.`);
  if (version !== named(release))
    throw new Error(`The image is labelled as release ${version}, not ${named(release)}.`);
  // Only whether it is set: the value never leaves this function.
  if (!(config.Env ?? []).some((entry) => /^PATCHY_RECEIVER_KEY=\S/.test(entry)))
    throw new Error(
      "The image carries no PATCHY_RECEIVER_KEY, so it would send Patchy no heartbeat, requests or feedback: build it with PATCHY_RECEIVER_KEY set."
    );
};

// --- The commands ------------------------------------------------------------------------------

const say = (message) => console.log(message);

const plan = ({ repository, commit, trigger, source, json }) => {
  const release = releaseOf(source, commit);
  const decision = decide({ trigger, release, ...holdings(repository) });
  say(json ? JSON.stringify({ release: named(release), ...decision }) : decision.why);
};

const push = ({ repository, commit, release, tags, image }) => {
  const id = idOf(release);
  requirePublishable(image, { commit, release: id });
  const due = tags.split(",");
  if (!due.every((tag) => tag === release || tag === "latest"))
    throw new Error(
      `--tags names ${tags}; a run for ${release} writes only ${release} and latest.`
    );
  // Publishes run one at a time (the workflow's concurrency group), so what the registry holds
  // now is what this run writes against.
  const now = holdings(repository);
  if (due.includes(release)) {
    if (now.published.includes(id))
      say(`${release} is already published, so this run leaves it as it is.`);
    else {
      const digest = crane(["digest", "--tarball", image]);
      crane(["push", image, `${repository}@${digest}`]);
      crane(["tag", `${repository}@${digest}`, release]);
      const tagged = crane(["digest", `${repository}:${release}`]);
      if (tagged !== digest)
        throw new Error(`${release} holds ${tagged}, not this image's ${digest}.`);
      say(`Published ${release} as ${repository}@${digest}.`);
    }
  }
  if (due.includes("latest")) {
    const newer = Math.max(now.latest ?? 0, ...now.published);
    if (newer > id) say(`${named(newer)} was published meanwhile, so latest stays where it is.`);
    else if (now.latest === id) say(`latest points at ${release} already.`);
    else {
      // From the number as the registry holds it, so latest is always a published release.
      const digest = crane(["digest", `${repository}:${release}`]);
      crane(["tag", `${repository}@${digest}`, "latest"]);
      say(`latest points at ${release}.`);
    }
  }
};

// --- Arguments ----------------------------------------------------------------------------------

const needs = {
  repository: [],
  plan: ["repository", "commit", "trigger"],
  push: ["repository", "commit", "release", "tags", "image"]
};

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repository: { type: "string" },
      commit: { type: "string" },
      trigger: { type: "string" },
      source: { type: "string", default: root },
      release: { type: "string" },
      tags: { type: "string" },
      image: { type: "string" },
      json: { type: "boolean", default: false }
    }
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !Object.hasOwn(needs, command))
    throw new Error("Usage: node scripts/self-hosted-publish.mjs repository|plan|push ...");
  const missing = needs[command].filter((name) => values[name] === undefined);
  if (missing.length > 0)
    throw new Error(`${command} needs ${missing.map((name) => `--${name}`).join(", ")}.`);
  if (
    values.repository !== undefined &&
    !/^[a-z0-9.-]+(:\d+)?\/[a-z0-9._/-]+$/.test(values.repository)
  )
    throw new Error(`--repository is a registry repository with no tag, not ${values.repository}.`);
  if (values.commit !== undefined && !/^[0-9a-f]{40}$/.test(values.commit))
    throw new Error("--commit must be a full commit sha.");
  if (values.trigger !== undefined && !["deploy", "hand"].includes(values.trigger))
    throw new Error(`--trigger is deploy or hand, not ${values.trigger}.`);
  if (values.release !== undefined && idOf(values.release) === undefined)
    throw new Error(`--release is a release of the form 0.<id>.0, not ${values.release}.`);
  if (command === "repository") say(composeRepository());
  else if (command === "plan") plan(values);
  else push(values);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
