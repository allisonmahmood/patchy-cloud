// Decides what a release's self-hosted image publishes, by the rules in `decide`, and publishes it
// (docs/OPERATIONS.md › Publishing the image). The Publish self-hosted image workflow runs
// `repository`, `ran-before` and `plan` before anything is built, and `push` once the image is;
// scripts/self-hosted-publish-rules.mjs runs them against a throwaway local registry and lists of
// Deploy runs it makes up. It calls nothing of GitHub, runs nothing from the commit it publishes,
// and reaches only the registry `--repository` names.
//
//   repository
//         The registry repository releases go to: the one whose `latest` is the compose file's
//         default image, so a release goes where an install pulls from. Asks no registry.
//   ran-before --history HISTORY --run ID --attempt N --finished TIME [--source DIR] [--json]
//         The newest release production ran before the Deploy run attempt a run follows
//         (`ranBefore`), or none, and why. HISTORY is the directory the workflow fetched every
//         Deploy run into (`historyIn`), and is refused unless it holds the whole list, the
//         followed attempt among it, and fewer runs than GitHub may cut a list off at; ID, N and
//         TIME are the followed attempt's run id, attempt and finish time. DIR is a clone whose
//         origin/main holds the commits deployed, by default this script's.
//   plan  --repository REPO --commit SHA --trigger deploy|hand [--ran-before RELEASE|none]
//         [--source DIR] [--json]
//         What a run for the commit may write, and why. Writes nothing. `deploy` is a Deploy run
//         that released the commit, and `--ran-before` the release `ran-before` found, or `none`;
//         `hand`, a run started by hand. DIR is a clone holding the commit, by default this
//         script's.
//   push  --repository REPO --commit SHA --release RELEASE --tags TAGS --image TARBALL
//         Writes what is still due of TAGS, the plan's comma-separated tags for the commit's
//         RELEASE. The release's number, if the registry still lacks it: TARBALL, built without a
//         receiver, pushed by digest, given the receiver in PATCHY_RECEIVER_KEY and
//         PATCHY_RECEIVER_HOST, read back, and tagged from that digest only if it names the
//         planned commit and release (`publishNumber`). Then `latest`, if it still points at an
//         older release. The workflow runs it once for each tag, so its report can tell them apart.
//
// Needs git for `ran-before` and `plan`, Docker with compose for `repository`, and crane, signed
// in to the registry, for `plan` and `push`. Exits 1, saying why, on anything it can't do;
// deciding to write nothing is not a failure.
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
 * number, `latest`, both or neither, and `why`. For a Deploy run (`deploy`), `ranBefore` is the
 * newest release production ran before the attempt it follows, as the function of that name finds
 * it, or undefined when that can't be read. `registry()` reads what the registry holds now, `{ published, latest }`: the
 * ids it holds and the one `latest` points at, if it exists. A Deploy run that writes nothing
 * because of `ranBefore` never calls it.
 *
 * - A Deploy run writes only when its deploy took production to a release newer than any it had
 *   run: never for a re-run, a rollback, a roll forward to a release it had run, or a release a
 *   rotation step brought first, even when that release's own publish failed, nor when what
 *   production ran can't be read.
 * - A Deploy run writes nothing until something is published: the first publish is started by
 *   hand.
 * - A number is written once: never while the registry holds it, whatever commit asks.
 * - `latest` moves only to a release newer than the one it points at, and never past a newer
 *   published one, so it stays the newest; the first publish creates it.
 * - A run started by hand (`hand`) is held only by the last two. It is how a release a Deploy run
 *   didn't publish is published: the first, one whose publish failed, one a rotation step brought
 *   first, or one missed.
 */
const decide = ({ trigger, release, ranBefore, registry }) => {
  if (trigger === "hand") return publishable({ release, ...registry() });
  const name = named(release);
  if (ranBefore === undefined)
    return {
      tags: [],
      why: `This run can't tell which release production ran before this deploy, so it publishes nothing. If ${name} is new to production, start this workflow by hand with this commit.`
    };
  if (release < ranBefore)
    return {
      tags: [],
      why: `Production has already run ${named(ranBefore)}, newer than ${name}, so this deploy brought no new release, and this run publishes nothing.`
    };
  if (release === ranBefore)
    return {
      tags: [],
      why: `Production has already run ${name}, so this deploy brought no new release, and this run publishes nothing. If ${name} isn't published, start this workflow by hand with the commit that first deployed it.`
    };
  const reached = `${name} is newer than ${named(ranBefore)}, so this deploy brought a release production had never run.`;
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
 * GitHub may cut a list of runs off at this many, and a list cut off there can count only the runs
 * it holds, so it looks whole: a history of this many Deploy runs or more is refused.
 */
const listCap = 1000;

/** Why a run decides nothing from a history of Deploy runs that may be missing some. */
const incomplete = (reason) =>
  new Error(
    `This run couldn't read the whole history of Deploy runs: ${reason}. It publishes nothing; re-run this run's failed jobs to read it again.`
  );

/** A file of a fetched history, parsed, or undefined when there is none. Never quotes it. */
const historyFile = (directory, name, what) => {
  let text;
  try {
    text = readFileSync(path.join(directory, name), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw incomplete(`${what} can't be read`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw incomplete(`${what} isn't JSON`);
  }
};

/**
 * Every attempt of every Deploy run, for `ranBefore`, from what the workflow fetched into
 * `directory` from GitHub's REST API: the Deploy workflow's runs, unfiltered, newest first and
 * each as its latest attempt, as the pages `page-1.json` on, and each earlier attempt of a re-run
 * as `attempt-<run>-<attempt>.json`.
 *
 * It is the whole list or nothing: every page must give the same count of runs, the pages must
 * hold exactly that many, each once, and every earlier attempt must be there. Paged by number, a
 * run that starts while the pages are read shifts the ones after it a place later, and one deleted
 * shifts them a place earlier, dropping one; either changes the count. It must hold `follows`, the
 * attempt the run follows, `{ run, attempt }`, as that attempt or a later one: the event that
 * started the run says it exists, so a list without it, empty or not, isn't whole or isn't current.
 * And it must count fewer than `listCap` runs.
 */
const historyIn = (directory, follows) => {
  const runs = [];
  let counted;
  for (let page = 1; ; page += 1) {
    const what = `page ${page} of the list`;
    const listed = historyFile(directory, `page-${page}.json`, what);
    if (listed === undefined) break;
    const { total_count: total, workflow_runs: held } = listed ?? {};
    if (!Number.isSafeInteger(total) || !Array.isArray(held))
      throw incomplete(`${what} isn't a page of runs`);
    counted ??= total;
    if (total !== counted)
      throw incomplete(
        `${what} counts ${total} runs and page 1 counted ${counted}, so the list changed while it was read`
      );
    for (const [index, run] of held.entries()) {
      if (
        !Number.isSafeInteger(run?.id) ||
        run.id < 1 ||
        !Number.isSafeInteger(run.run_attempt) ||
        run.run_attempt < 1
      )
        throw incomplete(`run ${index + 1} of ${what} has no run id and attempt`);
      runs.push(run);
    }
  }
  if (counted === undefined) throw incomplete("no page of the list was fetched");
  // Not worth a re-run: the list stays this long until its oldest runs expire.
  if (counted >= listCap)
    throw new Error(
      `This run can't be sure it read the whole history of Deploy runs: the list counts ${counted.toLocaleString("en-US")} runs, and GitHub may cut a list off at ${listCap.toLocaleString("en-US")}. It publishes nothing. If this deploy brought a release production had never run, start this workflow by hand with this commit to publish it.`
    );
  const ids = new Set();
  for (const { id } of runs) {
    if (ids.has(id))
      throw incomplete(`Deploy run ${id} is listed twice, so the list changed while it was read`);
    ids.add(id);
  }
  if (runs.length !== counted)
    throw incomplete(`the list's pages hold ${runs.length} runs, and GitHub counts ${counted}`);
  if (!runs.some(({ id, run_attempt }) => id === follows.run && run_attempt >= follows.attempt))
    throw incomplete(
      `the list doesn't hold attempt ${follows.attempt} of Deploy run ${follows.run}, which this run follows`
    );
  const attempts = runs.flatMap((run) => [
    ...Array.from({ length: run.run_attempt - 1 }, (_, index) => {
      const what = `attempt ${index + 1} of Deploy run ${run.id}`;
      const earlier = historyFile(directory, `attempt-${run.id}-${index + 1}.json`, what);
      if (earlier === undefined) throw incomplete(`${what} wasn't fetched`);
      if (earlier?.id !== run.id || earlier.run_attempt !== index + 1)
        throw incomplete(`${what} isn't that attempt`);
      return earlier;
    }),
    run
  ]);
  // The event that started this run says the attempt it follows succeeded. A list that shows it
  // any other way was read before GitHub caught up, and may be behind on other runs too.
  const followed = attempts.find(
    ({ id, run_attempt }) => id === follows.run && run_attempt === follows.attempt
  );
  if (followed?.status !== "completed" || followed.conclusion !== "success")
    throw incomplete(
      `the list shows attempt ${follows.attempt} of Deploy run ${follows.run}, which this run follows, as ${followed?.status === "completed" ? "not succeeded" : "not finished"}, so the list is out of date`
    );
  return attempts;
};

/**
 * The newest release production ran before the Deploy run attempt a Deploy-triggered run follows.
 * `runs` is every attempt of every Deploy run, as `historyIn` reads them, each `{ id,
 * run_attempt, display_title, status, conclusion, updated_at, head_branch }` as GitHub's REST API
 * names them, its id and attempt checked and the rest untrusted text;
 * `trigger` is the attempt the run follows, `{ run, attempt, finished }`, `finished` in
 * milliseconds. `read(commit)` is the release a commit on main carries, `{ release }`, or why it
 * can't say, `{ reason }`; it is asked once for each commit.
 *
 * Every attempt that succeeded on main and finished before `trigger` did counts, other than
 * `trigger` itself, of any kind: a rotation step puts its commit in production as a release does.
 * An attempt that didn't succeed doesn't count, since whether it reached production can't be
 * known. Each attempt counts when it finished, so a re-run counts when it did and its earlier
 * attempts when they did, and a publish run re-run later decides as it first did. An attempt's
 * commit comes from its name, only as a full sha; one whose name doesn't say what it deployed, as
 * names from before deploy.yml set them don't, or whose commit `read` can't place, is passed over.
 *
 * Returns the highest `release` among the rest, if any, and `why`, its lines saying what was
 * passed over and which attempt first deployed that release. A name is never repeated.
 */
const ranBefore = (runs, trigger, read) => {
  const counted = runs
    .filter(
      (entry) =>
        !(entry.id === trigger.run && entry.run_attempt === trigger.attempt) &&
        entry.status === "completed" &&
        entry.conclusion === "success" &&
        entry.head_branch === "main"
    )
    .map((entry) => {
      const finished = typeof entry.updated_at === "string" ? Date.parse(entry.updated_at) : NaN;
      if (Number.isNaN(finished))
        throw new Error(`Deploy run ${entry.id} is listed with no time it finished.`);
      return { ...entry, finished };
    })
    .filter(({ finished }) => finished < trigger.finished)
    .toSorted((a, b) => a.finished - b.finished || a.id - b.id || a.run_attempt - b.run_attempt);
  if (counted.length === 0) return { why: ["No Deploy run on main succeeded before this one."] };
  const why = [];
  const releases = new Map();
  let unnamed = 0;
  let newest;
  for (const entry of counted) {
    const which =
      entry.run_attempt === 1
        ? `Deploy run ${entry.id}`
        : `attempt ${entry.run_attempt} of Deploy run ${entry.id}`;
    const [, kind, commit] =
      deployName.exec(typeof entry.display_title === "string" ? entry.display_title : "") ?? [];
    if (kind === undefined) {
      unnamed += 1;
      continue;
    }
    if (!releases.has(commit)) {
      const { release, reason } = read(commit);
      releases.set(commit, release);
      if (release === undefined)
        why.push(`${which} deployed ${commit}, which ${reason}, so it is passed over.`);
    }
    const release = releases.get(commit);
    // In the order they finished, so the first to deploy the highest release is kept.
    if (release !== undefined && (newest === undefined || release > newest.release))
      newest = { release, which, kind, commit };
  }
  if (unnamed > 0)
    why.push(
      unnamed === 1
        ? "1 attempt whose name doesn't say what it deployed, as runs from before deploy.yml named them don't, is passed over."
        : `${unnamed} attempts whose names don't say what they deployed, as runs from before deploy.yml named them don't, are passed over.`
    );
  if (newest === undefined)
    return {
      why: [
        ...why,
        "None of the Deploy run attempts that succeeded on main before this one can be read."
      ]
    };
  const { release, which, kind, commit } = newest;
  const step = kind === "release" ? "" : `, a rotation step (${kind}),`;
  return {
    release,
    why: [
      ...why,
      `The newest release production ran before this deploy is ${named(release)}, first deployed by ${which}${step} of ${commit}.`
    ]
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

/**
 * `ranBefore`'s `read`: the release `commit` carries if it is on main, or why not, in words of its
 * own, never git's or the parser's, which can quote what they read.
 */
const releaseOnMain = (source) => (commit) => {
  try {
    run("git", ["merge-base", "--is-ancestor", commit, "origin/main"], { cwd: source });
  } catch {
    return { reason: "isn't a commit on main" };
  }
  try {
    return { release: releaseOf(source, commit) };
  } catch {
    return { reason: "carries no release that can be read" };
  }
};

const findRanBefore = ({ history, run: id, attempt, finished, source, json }) => {
  const follows = { run: Number(id), attempt: Number(attempt), finished: Date.parse(finished) };
  const found = ranBefore(historyIn(history, follows), follows, releaseOnMain(source));
  const why = found.why.join("\n");
  const release = found.release === undefined ? null : named(found.release);
  say(json ? JSON.stringify({ release, why }) : why);
};

const plan = ({ repository, commit, trigger, "ran-before": ran, source, json }) => {
  const release = releaseOf(source, commit);
  const decision = decide({
    trigger,
    release,
    ranBefore: ran === undefined || ran === "none" ? undefined : idOf(ran),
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
  "ran-before": ["history", "run", "attempt", "finished"],
  plan: ["repository", "commit", "trigger"],
  push: ["repository", "commit", "release", "tags", "image"]
};

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repository: { type: "string" },
      history: { type: "string" },
      run: { type: "string" },
      attempt: { type: "string" },
      finished: { type: "string" },
      commit: { type: "string" },
      trigger: { type: "string" },
      "ran-before": { type: "string" },
      source: { type: "string", default: root },
      release: { type: "string" },
      tags: { type: "string" },
      image: { type: "string" },
      json: { type: "boolean", default: false }
    }
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !Object.hasOwn(needs, command))
    throw new Error(
      "Usage: node scripts/self-hosted-publish.mjs repository|ran-before|plan|push ..."
    );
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
  const ran = values["ran-before"];
  if (command === "plan" && (values.trigger === "deploy") !== (ran !== undefined))
    throw new Error("plan takes --ran-before with --trigger deploy, and only then.");
  if (ran !== undefined && ran !== "none" && idOf(ran) === undefined)
    throw new Error("--ran-before is a release of the form 0.<id>.0, or none.");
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
  else if (command === "ran-before") findRanBefore(values);
  else if (command === "plan") plan(values);
  else push(values);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
