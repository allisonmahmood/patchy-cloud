// Decides what a release's self-hosted image publishes, by the rules in `decide`, and publishes it
// (docs/OPERATIONS.md › Publishing the image). The Publish self-hosted image workflow runs
// `repository`, `before` and `plan` before anything is built, and `push` once the image is;
// scripts/self-hosted-publish-rules.mjs runs them against a throwaway local registry and lists of
// Deploy runs it makes up. It calls nothing of GitHub, runs nothing from the commit it publishes,
// and reaches only the registry `--repository` names.
//
//   repository
//         The registry repository releases go to: the one whose `latest` is the compose file's
//         default image, so a release goes where an install pulls from. Asks no registry.
//   before --runs FILE --run ID --attempt N --finished TIME [--json]
//         The commit of the deploy before the Deploy run attempt a run follows (`deployBefore`),
//         or none, and why. FILE is every attempt of every Deploy run on main, as the workflow
//         lists them; ID, N and TIME are the followed attempt's run id, attempt and finish time.
//   plan  --repository REPO --commit SHA --trigger deploy|hand [--before SHA|none] [--source DIR]
//         [--json]
//         What a run for the commit may write, and why. Writes nothing. `deploy` is a Deploy run
//         that released the commit, and `--before` the commit `before` found, or `none`; `hand`,
//         a run started by hand. DIR is a clone holding both commits, by default this script's.
//   push  --repository REPO --commit SHA --release RELEASE --tags TAGS --image TARBALL
//         Writes what is still due of TAGS, the plan's comma-separated tags for the commit's
//         RELEASE. The release's number, if the registry still lacks it: TARBALL, built without a
//         receiver, pushed by digest, given the receiver in PATCHY_RECEIVER_KEY and
//         PATCHY_RECEIVER_HOST, read back, and tagged from that digest only if it names the
//         planned commit and release (`publishNumber`). Then `latest`, if it still points at an
//         older release. The workflow runs it once for each tag, so its report can tell them apart.
//
// Needs git for `plan`, Docker with compose for `repository`, and crane, signed in to the
// registry, for `plan` and `push`. Exits 1, saying why, on anything it can't do; deciding to
// write nothing is not a failure.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
 * number, `latest`, both or neither, and `why`. For a Deploy run (`deploy`), `before` is the
 * release of the deploy before the one it follows (`deployBefore`), or undefined when that can't
 * be read. `registry()` reads what the registry holds now, `{ published, latest }`: the ids it
 * holds and the one `latest` points at, if it exists. A Deploy run that writes nothing because of
 * `before` never calls it.
 *
 * - A Deploy run writes only when its deploy took production to a newer release than the deploy
 *   before had: never for a rollback, nor for a deploy that leaves production on the release it
 *   ran, even when that release's own publish failed, nor when the deploy before can't be read.
 * - A Deploy run writes nothing until something is published: the first publish is started by
 *   hand.
 * - A number is written once: never while the registry holds it, whatever commit asks.
 * - `latest` moves only to a release newer than the one it points at, and never past a newer
 *   published one, so it stays the newest; the first publish creates it.
 * - A run started by hand (`hand`) is held only by the last two. It is how a release a Deploy run
 *   didn't publish is published: the first, one whose publish failed, or one missed.
 */
const decide = ({ trigger, release, before, registry }) => {
  if (trigger === "hand") return publishable({ release, ...registry() });
  const name = named(release);
  if (before === undefined)
    return {
      tags: [],
      why: `This run can't tell which release production ran before this deploy, so it publishes nothing. If ${name} is new to production, start this workflow by hand with this commit.`
    };
  if (release < before)
    return {
      tags: [],
      why: `Production ran ${named(before)} before this deploy, so this deploy of ${name} was a rollback, and this run publishes nothing.`
    };
  if (release === before)
    return {
      tags: [],
      why: `Production ran ${name} before this deploy too, so it brought no new release, and this run publishes nothing. If ${name}'s own publish failed, re-run that publish run, or start this workflow by hand with the commit whose deploy released it.`
    };
  const reached = `Production ran ${named(before)} before this deploy, so ${name} is a new release.`;
  const { published, latest } = registry();
  if (published.length === 0)
    return {
      tags: [],
      why: `${reached} Nothing is published yet, and the first publish is started by hand, so this run publishes nothing. Start one for this commit to publish ${name}.`
    };
  const { tags, why } = publishable({ release, published, latest });
  return { tags, why: `${reached} ${why}` };
};

/** What the registry still lacks of `release`, by the number and `latest` rules of `decide`. */
const publishable = ({ release, published, latest }) => {
  const name = named(release);
  const newest = published.length === 0 ? undefined : Math.max(...published);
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

/** A Deploy run's name, as deploy.yml writes it: the run's kind and the commit it deployed. */
const deployName = /^Deploy (release|overlap|seal) ([0-9a-f]{40})$/;

/**
 * The deploy before the one a Deploy-triggered run follows. `runs` is every attempt of every
 * Deploy run on main, each `{ databaseId, attempt, displayTitle, status, conclusion, updatedAt,
 * headBranch }` as `gh run list` names them, and untrusted text; `trigger` is the attempt the run
 * follows, `{ run, attempt, finished }`, `finished` in milliseconds.
 *
 * It is the attempt that succeeded on main and finished last before `trigger` did, other than
 * `trigger` itself, passing over rotation steps, which deploy no new release. Each attempt counts
 * when it finished, so a re-run counts when it did and its earlier attempts when they did, and a
 * publish run re-run later decides as it first did. Returns its `commit`, read from its name and
 * only as a full sha, and `why`; or only `why` when there is none, or its name doesn't say what it
 * deployed, as names from before deploy.yml set them don't. A name is never repeated.
 */
const deployBefore = (runs, trigger) => {
  if (!Array.isArray(runs)) throw new Error("The list of Deploy runs isn't a list.");
  const earlier = runs
    .map((entry, index) => {
      const { databaseId: id, attempt } = entry ?? {};
      if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(attempt) || attempt < 1)
        throw new Error(`Entry ${index} of the list of Deploy runs has no run id and attempt.`);
      return entry;
    })
    .filter(
      (entry) =>
        !(entry.databaseId === trigger.run && entry.attempt === trigger.attempt) &&
        entry.status === "completed" &&
        entry.conclusion === "success" &&
        entry.headBranch === "main"
    )
    .map((entry) => {
      const finished = typeof entry.updatedAt === "string" ? Date.parse(entry.updatedAt) : NaN;
      if (Number.isNaN(finished))
        throw new Error(`Deploy run ${entry.databaseId} is listed with no time it finished.`);
      return { ...entry, finished };
    })
    .filter(({ finished }) => finished < trigger.finished)
    .toSorted(
      (a, b) => b.finished - a.finished || b.databaseId - a.databaseId || b.attempt - a.attempt
    );
  for (const entry of earlier) {
    const which =
      entry.attempt === 1
        ? `Deploy run ${entry.databaseId}`
        : `attempt ${entry.attempt} of Deploy run ${entry.databaseId}`;
    const [, kind, commit] =
      deployName.exec(typeof entry.displayTitle === "string" ? entry.displayTitle : "") ?? [];
    if (kind === undefined)
      return {
        why: `The deploy before this one is ${which}, whose name doesn't say what it deployed, as runs from before deploy.yml named them don't.`
      };
    if (kind === "release")
      return { commit, why: `The deploy before this one is ${which}, of ${commit}.` };
  }
  return { why: "No Deploy run on main succeeded before this one." };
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

/**
 * crane's answer, or `undefined` when the registry says what it's asked for doesn't exist (`missing`
 * matches its error). `input` goes to it on stdin. A failure with `input` says only that it
 * failed: a registry can echo what it was sent, and what this sends holds the receiver key.
 */
const crane = (args, { missing, input } = {}) => {
  const result = spawnSync("crane", args, {
    input,
    encoding: "utf8",
    timeout: 300_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) throw new Error(`crane ${args[0]} couldn't run: ${result.error.message}`);
  if (result.status === 0) return result.stdout.trim();
  if (missing?.test(result.stderr)) return undefined;
  if (input !== undefined)
    throw new Error(`crane ${args.slice(0, 2).join(" ")} failed with exit code ${result.status}.`);
  throw new Error(`crane ${args[0]} failed: ${result.stderr.trim()}`);
};

/** The release ids `repository` holds and the one `latest` points at, read from its labels. */
const holdings = (repository) => {
  // A repository nothing was tagged in yet doesn't exist; anything else, such as a refusal, stops.
  const tags = crane(["ls", repository], { missing: /NAME_UNKNOWN/ })?.split("\n") ?? [];
  const published = tags.map(idOf).filter((id) => id !== undefined);
  if (!tags.includes("latest")) return { published, latest: undefined };
  // The config carries the image's environment, the receiver key among it: never print it.
  const config = JSON.parse(crane(["config", `${repository}:latest`]));
  const latest = idOf(config.config?.Labels?.["org.opencontainers.image.version"]);
  if (latest === undefined)
    throw new Error(`${repository}:latest names no release in its labels; fix it by hand.`);
  return { published, latest };
};

/**
 * The receiver a release's image is published with, from this process's environment, as
 * scripts/build-server-image.mjs reads and refuses it when it builds an image with one: the key,
 * one word, and the address, an http or https URL with no credentials, query or fragment, or none
 * for PostHog's US cloud. Refused without echoing either.
 */
const receiverOf = (env) => {
  const key = env.PATCHY_RECEIVER_KEY ?? "";
  const host = env.PATCHY_RECEIVER_HOST ?? "";
  if (key === "")
    throw new Error(
      "PATCHY_RECEIVER_KEY is unset, so this release's image would send Patchy no heartbeat, requests or feedback, and nothing is published. Set it to the project key of Patchy's PostHog, and PATCHY_RECEIVER_HOST to its address if that isn't https://us.i.posthog.com."
    );
  if (!/^\S+$/.test(key)) throw new Error("PATCHY_RECEIVER_KEY must be one word, with no spaces.");
  if (host === "") return { key, host, origin: "https://us.i.posthog.com" };
  if (!URL.canParse(host) || !["http:", "https:"].includes(new URL(host).protocol))
    throw new Error("PATCHY_RECEIVER_HOST must be an http or https URL.");
  const url = new URL(host);
  if (url.username !== "" || url.password !== "")
    throw new Error("PATCHY_RECEIVER_HOST must carry no credentials.");
  if (/[?#]/.test(host)) throw new Error("PATCHY_RECEIVER_HOST must carry no query or fragment.");
  return { key, host, origin: url.origin };
};

/**
 * The receiver's entries in an image's environment, named and formed as
 * scripts/build-server-image.mjs writes them after its own: the key, then the address only when
 * one is set.
 */
const receiverEntries = ({ key, host }) => [
  `PATCHY_RECEIVER_KEY=${key}`,
  ...(host === "" ? [] : [`PATCHY_RECEIVER_HOST=${host}`])
];

/** An image as the registry holds it, read with crane by its digest: its config and manifest. */
const held = (reference) => ({
  config: JSON.parse(crane(["config", reference])),
  manifest: JSON.parse(crane(["manifest", reference]))
});

/**
 * Publishes `tarball` as `release`'s number. Nothing is tagged until the image is final and has
 * been read back with crane, the tool that pushes it:
 *
 * 1. The archive is pushed by digest, untagged.
 * 2. Read back, it must carry neither receiver entry: it was built without one.
 * 3. Its config, with the receiver's entries after the rest, is pushed as a new image, untagged:
 *    the final image, which is exactly the archive but for those entries.
 * 4. Read back, the final image must be labelled with the planned commit and release, carry the
 *    archive's environment and exactly those entries, and have the archive's layers.
 * 5. The number is tagged from the final image's digest.
 *
 * A refusal at 2 or 4 leaves the images it pushed untagged, and writes no tag.
 */
const publishNumber = ({ repository, commit, release, tarball, receiver }) => {
  const built = crane(["digest", "--tarball", tarball]);
  crane(["push", tarball, `${repository}@${built}`]);
  const archived = held(`${repository}@${built}`);
  const env = archived.config.config?.Env ?? [];
  if (env.some((entry) => /^PATCHY_RECEIVER_(KEY|HOST)=/.test(entry)))
    throw new Error(
      `The built image, ${repository}@${built}, already carries a receiver key or address, so no tag is written: publishing adds Patchy's receiver to an image built without one.`
    );

  // Only the environment changes, in place, so every other field keeps its value and its order.
  const keyed = {
    ...archived.config,
    config: { ...archived.config.config, Env: [...env, ...receiverEntries(receiver)] }
  };
  // The config goes in on stdin, so the key is never on a command line.
  const final = /@(sha256:[0-9a-f]{64})$/.exec(
    crane(["edit", "config", `${repository}@${built}`], { input: JSON.stringify(keyed) })
  )?.[1];
  if (final === undefined) throw new Error("crane edit config named no digest for the image.");

  const published = held(`${repository}@${final}`);
  const at = `The image pushed as ${repository}@${final}`;
  const labels = published.config.config?.Labels ?? {};
  const revision = labels["org.opencontainers.image.revision"];
  const version = labels["org.opencontainers.image.version"];
  if (revision !== commit)
    throw new Error(
      `${at} is labelled with commit ${revision}, not ${commit}, so no tag is written.`
    );
  if (version !== release)
    throw new Error(
      `${at} is labelled as release ${version}, not ${release}, so no tag is written.`
    );
  // Compared whole and never printed: the entries carry the key.
  if (
    JSON.stringify(published.config.config?.Env) !==
    JSON.stringify([...env, ...receiverEntries(receiver)])
  )
    throw new Error(
      `${at} doesn't carry exactly the built image's environment and the receiver this run added, so no tag is written.`
    );
  // By value: crane writes the final manifest's fields in an order of its own.
  const layers = ({ config, manifest }) =>
    JSON.stringify([
      config.rootfs?.diff_ids,
      manifest.layers?.map(({ digest, size, mediaType }) => [digest, size, mediaType])
    ]);
  if (layers(published) !== layers(archived))
    throw new Error(
      `${at} doesn't have the layers of the built image, ${repository}@${built}, so no tag is written.`
    );

  crane(["tag", `${repository}@${final}`, release]);
  const tagged = crane(["digest", `${repository}:${release}`]);
  if (tagged !== final) throw new Error(`${release} holds ${tagged}, not this image's ${final}.`);
  say(
    `Published ${release} as ${repository}@${final}: the built image, ${built}, with the receiver key added, sending to ${receiver.origin}.`
  );
};

// --- The commands ------------------------------------------------------------------------------

const say = (message) => console.log(message);

const findBefore = ({ runs, run: id, attempt, finished, json }) => {
  let listed;
  try {
    listed = JSON.parse(readFileSync(runs, "utf8"));
  } catch (error) {
    // Not the parser's message, which quotes what it read.
    throw new Error(`${runs} isn't a readable JSON list of Deploy runs.`, { cause: error });
  }
  const found = deployBefore(listed, {
    run: Number(id),
    attempt: Number(attempt),
    finished: Date.parse(finished)
  });
  say(json ? JSON.stringify({ commit: found.commit ?? null, why: found.why }) : found.why);
};

const plan = ({ repository, commit, trigger, before, source, json }) => {
  const release = releaseOf(source, commit);
  const decision = decide({
    trigger,
    release,
    before: before === undefined || before === "none" ? undefined : releaseOf(source, before),
    registry: () => holdings(repository)
  });
  say(json ? JSON.stringify({ release: named(release), ...decision }) : decision.why);
};

const push = ({ repository, commit, release, tags, image }) => {
  const id = idOf(release);
  const due = tags.split(",");
  if (!due.every((tag) => tag === release || tag === "latest"))
    throw new Error(
      `--tags names ${tags}; a run for ${release} writes only ${release} and latest.`
    );
  // Before anything is read or written: the number is never published without the receiver.
  const receiver = due.includes(release) ? receiverOf(process.env) : undefined;
  // Publishes run one at a time (the workflow's concurrency group), so what the registry holds
  // now is what this run writes against.
  const now = holdings(repository);
  if (due.includes(release)) {
    if (now.published.includes(id))
      say(`${release} is already published, so this run leaves it as it is.`);
    else publishNumber({ repository, commit, release, tarball: image, receiver });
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
  before: ["runs", "run", "attempt", "finished"],
  plan: ["repository", "commit", "trigger"],
  push: ["repository", "commit", "release", "tags", "image"]
};

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repository: { type: "string" },
      runs: { type: "string" },
      run: { type: "string" },
      attempt: { type: "string" },
      finished: { type: "string" },
      commit: { type: "string" },
      trigger: { type: "string" },
      before: { type: "string" },
      source: { type: "string", default: root },
      release: { type: "string" },
      tags: { type: "string" },
      image: { type: "string" },
      json: { type: "boolean", default: false }
    }
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !Object.hasOwn(needs, command))
    throw new Error("Usage: node scripts/self-hosted-publish.mjs repository|before|plan|push ...");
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
  if (command === "plan" && (values.trigger === "deploy") !== (values.before !== undefined))
    throw new Error("plan takes --before with --trigger deploy, and only then.");
  if (values.before !== undefined && !/^([0-9a-f]{40}|none)$/.test(values.before))
    throw new Error("--before must be a full commit sha, or none.");
  if (values.run !== undefined && !/^[1-9]\d*$/.test(values.run))
    throw new Error("--run must be a run id.");
  if (values.attempt !== undefined && !/^[1-9]\d*$/.test(values.attempt))
    throw new Error("--attempt must be an attempt number.");
  if (
    values.finished !== undefined &&
    (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(values.finished) ||
      Number.isNaN(Date.parse(values.finished)))
  )
    throw new Error("--finished must be a UTC time such as 2026-12-01T19:12:25Z.");
  if (values.release !== undefined && idOf(values.release) === undefined)
    throw new Error(`--release is a release of the form 0.<id>.0, not ${values.release}.`);
  if (command === "repository") say(composeRepository());
  else if (command === "before") findBefore(values);
  else if (command === "plan") plan(values);
  else push(values);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
