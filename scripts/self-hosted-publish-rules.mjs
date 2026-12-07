// The publish rules of scripts/self-hosted-publish.mjs, run against a throwaway local registry and
// never a real one, and against lists of Deploy runs it makes up, never GitHub's. CI's
// `self-hosted` job runs it; it needs Docker with compose, crane, git and bash.
//
// First, that every `run:` block of the Publish self-hosted image workflow parses as bash: a step
// that doesn't, such as the failure report, fails only once it runs.
//
// Then `ran-before`, on histories of Deploy runs paged as the workflow fetches them from GitHub,
// over commits of a scratch repository: the newest release production ran before the attempt a
// run follows, for the first Deploy run after runs were named (none), a new release, rollbacks by
// a new run and by re-running an old one, re-runs with several attempts and ones whose earlier
// attempts failed, rotation steps on the same, an older and a newer commit, two deploys finishing
// close together with their publish runs in either order, runs that failed, were cancelled, are
// running or ran off main, a publish run re-run days later, and 999 runs over 10 pages, the
// newest release on the last. Names that don't say what a run deployed are passed over and never
// repeated, commits not on main or carrying no release are passed over once each, and none that
// can be read is none. A history that can't be shown whole stops it: a run started or deleted
// while the pages were read, a run listed twice, pages short of the count, an earlier attempt not
// fetched, a run with no id, a page that isn't JSON, no page, no runs, and runs without the attempt
// the run follows or with it only at an earlier one. So does a list of 1,000 runs, as a list cut
// off at 1,000 would give them, or more. Then that a Deploy run ruled out by what production ran
// reads nothing from the registry.
//
// Then a sequence of runs against the registry. Each Deploy run joins a made-up history of
// production's deploys, and its publish run asks `ran-before` from that history, then calls `plan`,
// then, as the Publish self-hosted image workflow's push job does, `push` once for the number with
// a made-up receiver when the plan writes it, and once for latest without one when the plan moves
// it, stopping at the first that fails. Then it checks every tag the registry holds, digest by
// digest, and that each published number is its archive, built without a receiver, with exactly
// the receiver's entries added as build-server-image.mjs writes them and the archive's layers:
//
// - the first Deploy run after runs were named writes nothing; the first publish, by hand, writes
//   the release's number and creates latest;
// - a Deploy run re-run, and a deploy with no new release, write nothing;
// - after rotation steps on the commit production runs, a new release writes its number and moves
//   latest to it, with only the key when no receiver address is set;
// - a rollback, by a new run, to a published release or to one never published, writes nothing,
//   and rolling forward again by re-running a release's Deploy run writes nothing;
// - a push without the receiver key is refused before it writes anything; an archive built with a
//   receiver key or address, of another commit, or labelled with another release is refused and
//   left untagged;
// - a later deploy that still carries that release writes nothing; re-running its failed publish
//   run after newer deploys decides as it first did, and publishes it from the commit deployed;
// - a run overtaken by a newer release's still writes its number, and leaves latest at the newer,
//   as does a run that plans only after the newer one published;
// - a run that wrote its number and failed before latest is left alone by a deploy with no new
//   release, and finished by re-running its push;
// - a number published by another commit's run meanwhile is left as it is;
// - two releases whose publishes failed, then a rollback to the earlier by re-running its Deploy
//   run, write nothing; runs started by hand publish both, latest at the newer;
// - another run that failed before latest is finished by a run started by hand once its archive is
//   gone, after a run by hand for an older release meanwhile left latest for it;
// - a release whose publish failed, a rollback, then its Deploy run re-run, write nothing; a run by
//   hand publishes it;
// - rotation steps on a newer commit, then a deploy carrying the release they brought, write
//   nothing; a run by hand with the rotation's commit publishes it;
// - rotation steps to a newer release, then a rollback to one between, write nothing; runs by hand
//   publish both, latest at the newer;
// - a deploy whose first attempt failed publishes when its re-run succeeds.
//
// Each commit is a commit of a scratch repository holding only its patchy package, its origin/main
// following them as the workflow's clone does, and each archive a tiny Docker archive carrying only
// the labels and environment the rules read. The registry container gets a random name and is
// removed with its volume at the end, whatever happened.
//
// Usage: node scripts/self-hosted-publish-rules.mjs
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts/self-hosted-publish.mjs");
const REGISTRY =
  "registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e";
// Made up, and an address nothing answers at: nothing here runs an image, and nothing is sent.
const KEY = "not-a-real-key";
const RECEIVER = { PATCHY_RECEIVER_KEY: KEY, PATCHY_RECEIVER_HOST: "http://127.0.0.1:9" };
const say = (message) => console.log(`[publish-rules] ${message}`);
const exec = (command, args, { cwd, env } = {}) =>
  execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    killSignal: "SIGKILL"
  }).trim();

const scratch = mkdtempSync(path.join(tmpdir(), "patchy-publish-rules-"));
const container = `patchy-publish-registry-${randomBytes(4).toString("hex")}`;

// A repository of commits, each carrying a release; no user or system git config applies.
const source = path.join(scratch, "source");
const gitEnv = {
  PATH: process.env.PATH,
  HOME: scratch,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1"
};
const git = (...args) => exec("git", args, { cwd: source, env: gitEnv });
mkdirSync(path.join(source, "packages/patchy"), { recursive: true });
git("init", "--quiet");

/**
 * A new commit whose patchy package has `version`, on main, which origin/main follows as in the
 * workflow's clone, or, with `side`, on no branch.
 */
const commitWith = (version, { side = false } = {}) => {
  writeFileSync(
    path.join(source, "packages/patchy/package.json"),
    JSON.stringify({ name: "patchy", version })
  );
  git("add", "--all");
  git(
    ...["-c", "user.name=rules", "-c", "user.email=rules@example.invalid"],
    ...["commit", "--quiet", "--allow-empty", "--message", version]
  );
  const commit = git("rev-parse", "HEAD");
  if (side) git("reset", "--quiet", "--soft", "HEAD~1");
  else git("update-ref", "refs/remotes/origin/main", commit);
  return commit;
};
/** A new commit on main whose patchy package is release `id`. */
const carrying = (id) => commitWith(`0.${id}.0`);

/**
 * A Docker archive of an image built from `commit` and labelled as release `id`, without a
 * receiver unless `carries` names entries of one. Its config is kept as written.
 */
const image = (commit, id, { carries = [] } = {}) => {
  const directory = path.join(scratch, `image-${randomBytes(4).toString("hex")}`);
  mkdirSync(directory);
  // Each image's layer differs, so each has a digest of its own.
  const layer = Buffer.concat([Buffer.from(commit), Buffer.alloc(1024)]);
  writeFileSync(path.join(directory, "layer.tar"), layer);
  const config = {
    architecture: "amd64",
    os: "linux",
    config: {
      Env: [
        "PATH=/usr/local/bin:/usr/bin:/bin",
        `PATCHY_DEPLOYMENT_REVISION=${commit}`,
        ...carries
      ],
      Labels: {
        "org.opencontainers.image.revision": commit,
        "org.opencontainers.image.version": `0.${id}.0`
      }
    },
    rootfs: {
      type: "layers",
      diff_ids: [`sha256:${createHash("sha256").update(layer).digest("hex")}`]
    }
  };
  writeFileSync(path.join(directory, "config.json"), JSON.stringify(config));
  writeFileSync(
    path.join(directory, "manifest.json"),
    JSON.stringify([{ Config: "config.json", RepoTags: [], Layers: ["layer.tar"] }])
  );
  const tarball = `${directory}.tar`;
  exec("tar", [
    ...["--create", "--file", tarball, "--directory", directory],
    ...["manifest.json", "config.json", "layer.tar"]
  ]);
  return { tarball, digest: exec("crane", ["digest", "--tarball", tarball]), config };
};

/** The config an archive is published with: its own, with the receiver's entries after the rest. */
const published = ({ config }, receiver) =>
  JSON.stringify({
    ...config,
    config: {
      ...config.config,
      Env: [
        ...config.config.Env,
        `PATCHY_RECEIVER_KEY=${receiver.PATCHY_RECEIVER_KEY}`,
        ...(receiver.PATCHY_RECEIVER_HOST === undefined
          ? []
          : [`PATCHY_RECEIVER_HOST=${receiver.PATCHY_RECEIVER_HOST}`])
      ]
    }
  });

// The caller's own receiver, if it has one, never reaches the script.
const quiet = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("PATCHY_RECEIVER_"))
);
/** The publish script's answer to one command, as the workflow's step gets it. */
const publish = (args, env = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...quiet, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) =>
      resolve({ status, stdout: stdout.trim(), stderr: stderr.trim() })
    );
  });

/** Every tag the registry holds, each with its digest; empty while nothing is tagged. */
const tags = (repository) => {
  let listed;
  try {
    listed = exec("crane", ["ls", repository]);
  } catch (error) {
    if (/NAME_UNKNOWN/.test(String(error.stderr))) return {};
    throw error;
  }
  return Object.fromEntries(
    listed
      .split("\n")
      .filter(Boolean)
      .map((tag) => [tag, exec("crane", ["digest", `${repository}:${tag}`])])
  );
};

/** Whether the registry holds the image `digest` names, tagged or not. */
const holdsImage = (repository, digest) => {
  try {
    exec("crane", ["manifest", `${repository}@${digest}`]);
    return true;
  } catch (error) {
    if (/MANIFEST_UNKNOWN/.test(String(error.stderr))) return false;
    throw error;
  }
};

const same = (actual, expected, what) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      `${what}:\n  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(actual)}`
    );
};

// --- Lists of Deploy runs ------------------------------------------------------------------------

/** A made-up commit, `n`'s, which no repository holds. */
const shaOf = (n) => createHash("sha1").update(`commit ${n}`).digest("hex");
/** A time on a made-up day, `minutes` and `seconds` after noon, as GitHub lists one. */
const clock = (minutes, seconds = 0) =>
  new Date(Date.UTC(2027, 0, 4, 12, minutes, seconds)).toISOString().replace(".000Z", "Z");
/**
 * An attempt of a Deploy run as GitHub's REST API gives it: by default one that succeeded on main.
 */
const listed = (id, run_attempt, display_title, minutes, differs = {}) => ({
  id,
  run_attempt,
  display_title,
  status: "completed",
  conclusion: "success",
  updated_at: clock(minutes),
  head_branch: "main",
  ...differs
});
/**
 * A directory holding `attempts`, every attempt of every Deploy run, as the workflow's step
 * fetches them from GitHub: each run's latest attempt in the list, newest run first, 100 to a page,
 * each page counting the runs, and each earlier attempt on its own.
 */
const historyOf = (attempts) => {
  const directory = path.join(scratch, `history-${randomBytes(4).toString("hex")}`);
  mkdirSync(directory);
  const latest = new Map();
  for (const attempt of attempts) {
    const listedYet = latest.get(attempt.id);
    if (listedYet === undefined || attempt.run_attempt > listedYet.run_attempt)
      latest.set(attempt.id, attempt);
  }
  const runs = [...latest.values()].toSorted((a, b) => b.id - a.id);
  for (let page = 1; page === 1 || (page - 1) * 100 <= runs.length; page += 1)
    writeFileSync(
      path.join(directory, `page-${page}.json`),
      JSON.stringify({
        total_count: runs.length,
        workflow_runs: runs.slice((page - 1) * 100, page * 100)
      })
    );
  for (const attempt of attempts)
    if (attempt !== latest.get(attempt.id))
      writeFileSync(
        path.join(directory, `attempt-${attempt.id}-${attempt.run_attempt}.json`),
        JSON.stringify(attempt)
      );
  return directory;
};
/**
 * `ran-before`'s answer for `history`, a directory as `historyOf` writes one, and the attempt a run
 * follows, `{ run, attempt, finished }` as the workflow's step gets them from the event.
 */
const ranBeforeIn = (history, { run, attempt, finished }) =>
  publish([
    ...["ran-before", "--history", history, "--run", String(run), "--attempt", String(attempt)],
    ...["--finished", finished, "--source", source, "--json"]
  ]);
/** `ran-before`'s answer for `attempts`, every attempt of every Deploy run, fetched whole. */
const findRanBefore = (attempts, follows) => ranBeforeIn(historyOf(attempts), follows);

/**
 * Every `run:` block of the publish workflow, with the line it starts on. A block is the lines
 * indented past its key; an alias (`run: *crane`) is its anchor's block, checked there.
 */
const runBlocks = () => {
  const lines = readFileSync(
    path.join(root, ".github/workflows/publish-self-hosted.yml"),
    "utf8"
  ).split("\n");
  return lines.flatMap((line, index) => {
    const [, key, inline] = /^(\s*(?:- )?)run: (?:&\S+ )?(.*)$/.exec(line) ?? [];
    if (key === undefined || inline.startsWith("*")) return [];
    if (!inline.startsWith("|")) return [{ line: index + 1, body: inline }];
    const end = lines.findIndex(
      (next, at) => at > index && next.trim() !== "" && next.search(/\S/) <= key.length
    );
    return [
      { line: index + 1, body: lines.slice(index + 1, end === -1 ? undefined : end).join("\n") }
    ];
  });
};

let failure;
try {
  const blocks = runBlocks();
  if (blocks.length === 0) throw new Error("The publish workflow has no run: block to check.");
  for (const { line, body } of blocks) {
    // GitHub's own expressions, which none of these use, are filled in before bash sees them.
    const parsed = spawnSync("bash", ["-n"], {
      input: body.replaceAll(/\$\{\{.*?\}\}/g, "x"),
      encoding: "utf8"
    });
    if (parsed.status !== 0)
      throw new Error(
        `The publish workflow's run: block at line ${line} doesn't parse as bash: ${parsed.stderr.trim()}`
      );
  }
  say(`all ${blocks.length} run: blocks of the publish workflow parse as bash`);

  const [r50, r51, r52, r52b, r53] = [50, 51, 52, 52, 53].map((id) => carrying(id));
  // Passed over: a commit on no branch, though it carries a release; one no repository holds; one
  // on main whose version isn't a release.
  const side = commitWith("0.99.0", { side: true });
  const gone = shaOf("gone");
  const unreleased = commitWith("0.0.0");
  const titled = (kind, commit) => `Deploy ${kind} ${commit}`;
  const release = (commit) => titled("release", commit);
  // Each: the list; the attempt a run follows, as its run id, attempt and the minute the event
  // says it finished; the newest release production ran before, or null; and what it must say,
  // `first` the attempt and commit it names as first deploying that release, `says` other text,
  // `hidden` text of a name it must not repeat and `once` a commit it names once.
  const cases = [
    {
      title: "the first Deploy run after runs were named",
      runs: [listed(1, 1, "Deploy", 0), listed(2, 1, "Deploy", 10), listed(3, 1, release(r52), 20)],
      follows: [3, 1, 20],
      ran: null,
      says: ["2 attempts whose names don't say", "None of the Deploy run attempts"]
    },
    {
      title: "no Deploy run before at all",
      runs: [listed(1, 1, release(r50), 0)],
      follows: [1, 1, 0],
      ran: null,
      says: ["No Deploy run on main succeeded before this one."]
    },
    {
      title: "a new release",
      runs: [listed(1, 1, release(r50), 0), listed(2, 1, release(r51), 10)],
      follows: [2, 1, 10],
      ran: 50,
      first: `Deploy run 1 of ${r50}`
    },
    {
      title: "names that don't say what they deployed among ones that do",
      runs: [
        listed(1, 1, "Deploy", 0),
        listed(2, 1, release(r50), 5),
        listed(3, 1, "Deploy", 8),
        listed(4, 1, release(r51), 10)
      ],
      follows: [4, 1, 10],
      ran: 50,
      first: `Deploy run 2 of ${r50}`,
      says: ["2 attempts whose names don't say"]
    },
    {
      title: "a rollback by a new run on an older commit",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r51), 10),
        listed(3, 1, release(r50), 20)
      ],
      follows: [3, 1, 20],
      ran: 51,
      first: `Deploy run 2 of ${r51}`
    },
    {
      title: "a rollback by re-running an old run",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r51), 10),
        listed(1, 2, release(r50), 20)
      ],
      follows: [1, 2, 20],
      ran: 51
    },
    {
      title: "a re-run of the latest deploy",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r51), 10),
        listed(2, 2, release(r51), 20)
      ],
      follows: [2, 2, 20],
      ran: 51,
      first: `Deploy run 2 of ${r51}`
    },
    {
      title: "a re-run whose earlier attempts failed and were cancelled",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r51), 10, { conclusion: "failure" }),
        listed(2, 2, release(r51), 20, { conclusion: "cancelled" }),
        listed(2, 3, release(r51), 30)
      ],
      follows: [2, 3, 30],
      ran: 50
    },
    {
      title: "re-runs with several attempts, rolled back and forward between them",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r51), 10),
        listed(3, 1, release(r50), 20),
        listed(2, 2, release(r51), 30),
        listed(3, 2, release(r50), 40),
        listed(2, 3, release(r51), 50)
      ],
      follows: [2, 3, 50],
      ran: 51,
      first: `Deploy run 2 of ${r51}`
    },
    {
      title: "a rotation's two steps on the same commit between two releases",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, titled("overlap", r50), 10),
        listed(3, 1, titled("seal", r50), 20),
        listed(4, 1, release(r51), 30)
      ],
      follows: [4, 1, 30],
      ran: 50,
      first: `Deploy run 1 of ${r50}`
    },
    {
      title:
        "a rotation's steps on a newer commit, then a deploy carrying the release they brought",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, titled("overlap", r52), 10),
        listed(3, 1, titled("seal", r52), 20),
        listed(4, 1, release(r52b), 30)
      ],
      follows: [4, 1, 30],
      ran: 52,
      first: `Deploy run 2, a rotation step (overlap), of ${r52}`
    },
    {
      title: "a rotation's steps on a newer commit, then a rollback to a release between",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, titled("overlap", r52), 10),
        listed(3, 1, titled("seal", r52), 20),
        listed(4, 1, release(r51), 30)
      ],
      follows: [4, 1, 30],
      ran: 52
    },
    {
      title: "a rotation's steps on an older commit, then a new release",
      runs: [
        listed(1, 1, release(r51), 0),
        listed(2, 1, titled("overlap", r50), 10),
        listed(3, 1, titled("seal", r50), 20),
        listed(4, 1, release(r52), 30)
      ],
      follows: [4, 1, 30],
      ran: 51,
      first: `Deploy run 1 of ${r51}`
    },
    {
      title: "a rotation step after a run from before runs were named",
      runs: [
        listed(1, 1, "Deploy", 0),
        listed(2, 1, titled("overlap", r50), 10),
        listed(3, 1, release(r51), 20)
      ],
      follows: [3, 1, 20],
      ran: 50,
      first: `Deploy run 2, a rotation step (overlap), of ${r50}`,
      says: ["1 attempt whose name doesn't say"]
    },
    ...[
      ["the later one's publish run", [3, 1, 11], 51, {}],
      ["the earlier one's, starting after the later one finished", [2, 1, 10], 50, {}],
      [
        "the earlier one's, starting while the later one runs",
        [2, 1, 10],
        50,
        { status: "in_progress", conclusion: "" }
      ]
    ].map(([which, follows, ran, later]) => ({
      title: `two deploys finishing close together, ${which}`,
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r51), 10),
        listed(3, 1, release(r52), 11, later)
      ],
      follows,
      ran
    })),
    {
      title: "runs that failed, were cancelled, are running or ran off main",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r53), 10, { conclusion: "failure" }),
        listed(3, 1, release(r53), 12, { conclusion: "cancelled" }),
        listed(4, 1, release(r53), 14, { head_branch: "feature" }),
        listed(5, 1, release(r53), 16, { status: "in_progress", conclusion: "" }),
        listed(6, 1, release(r51), 20)
      ],
      follows: [6, 1, 20],
      ran: 50
    },
    {
      title: "a publish run re-run days later, after newer deploys, rotation steps and re-runs",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(r51), 10),
        listed(3, 1, release(r52), 1440),
        listed(4, 1, titled("overlap", r53), 2880),
        listed(1, 2, release(r50), 2890),
        listed(2, 2, release(r51), 2900)
      ],
      follows: [2, 1, 10],
      ran: 50
    },
    {
      title: "the attempt it follows, listed as finishing a moment before the event says",
      runs: [
        listed(1, 1, release(r50), 0),
        { ...listed(2, 1, release(r51), 10), updated_at: clock(9, 59) }
      ],
      follows: [2, 1, 10],
      ran: 50
    },
    {
      title: "commits not on main or carrying no release, among ones that do",
      runs: [
        listed(1, 1, release(r50), 0),
        listed(2, 1, release(side), 5),
        listed(3, 1, release(gone), 6),
        listed(4, 1, release(unreleased), 7),
        listed(5, 1, titled("overlap", side), 8),
        listed(6, 1, release(r51), 10)
      ],
      follows: [6, 1, 10],
      ran: 50,
      first: `Deploy run 1 of ${r50}`,
      says: [
        `Deploy run 2 deployed ${side}, which isn't a commit on main, so it is passed over.`,
        `Deploy run 3 deployed ${gone}, which isn't a commit on main, so it is passed over.`,
        `Deploy run 4 deployed ${unreleased}, which carries no release that can be read, so it is passed over.`
      ],
      once: side
    },
    {
      title: "none that can be read",
      runs: [
        listed(1, 1, "Deploy", 0),
        listed(2, 1, release(side), 5),
        listed(3, 1, titled("seal", unreleased), 7),
        listed(4, 1, release(r51), 10)
      ],
      follows: [4, 1, 10],
      ran: null,
      says: ["None of the Deploy run attempts that succeeded on main before this one can be read."]
    },
    // Each a name that, read loosely, would deploy a newer release than the one beside it.
    ...[
      [`Deploy release ${r52.slice(0, 12)}`, r52.slice(0, 12)],
      [`Deploy release ${r52.toUpperCase()}`, r52.toUpperCase()],
      [`Deploy release ${r52} and more`, "and more"],
      [`Deploy rollback ${r52}`, "rollback"],
      [`deploy release ${r52}`, "deploy release"],
      [`Deploy release ${r52}\nDeploy release ${r53}`, r53],
      ["Deploy release $(touch pwned)", "touch"],
      [null, "null"]
    ].map(([name, hidden]) => ({
      title: `a name that doesn't say what it deployed: ${JSON.stringify(name)}`,
      runs: [listed(1, 1, release(r50), 0), listed(2, 1, name, 10), listed(3, 1, release(r51), 20)],
      follows: [3, 1, 20],
      ran: 50,
      says: ["1 attempt whose name doesn't say"],
      hidden
    })),
    // Just under the 1,000 runs at which a list is refused, below.
    {
      title:
        "999 runs over 10 pages, the newest release first deployed by an earlier attempt on the last",
      runs: [
        listed(1, 1, release(r52), 0),
        listed(2, 1, release(r53), 1),
        listed(2, 2, release(r53), 2, { conclusion: "failure" }),
        ...Array.from({ length: 996 }, (_, index) => listed(index + 3, 1, release(r50), index + 3)),
        listed(999, 1, release(r51), 999)
      ],
      follows: [999, 1, 999],
      ran: 53,
      first: `Deploy run 2 of ${r53}`
    }
  ];
  for (const { title, runs, follows, ran, first, says = [], hidden, once } of cases) {
    const [run, attempt, minutes] = follows;
    const found = await findRanBefore(runs, { run, attempt, finished: clock(minutes) });
    if (found.status !== 0) throw new Error(`${title}: ran-before failed: ${found.stderr}`);
    const { release: newest, why } = JSON.parse(found.stdout);
    same(newest, ran === null ? null : `0.${ran}.0`, `${title}: the newest release production ran`);
    for (const text of [...says, ...(first === undefined ? [] : [`first deployed by ${first}.`])])
      if (!why.includes(text))
        throw new Error(`${title}: ran-before didn't say "${text}":\n${why}`);
    if (hidden !== undefined && why.includes(hidden))
      throw new Error(`${title}: ran-before repeated the name: ${why}`);
    if (once !== undefined && why.split(once).length !== 2)
      throw new Error(`${title}: ran-before didn't name ${once} exactly once: ${why}`);
    say(`ran-before, ${title}: ${why.replaceAll("\n", " ")}`);
  }
  // Each a history of 250 runs, run 5 re-run, that can't be shown whole, changed in a file as a
  // fetch would leave it, and the attempt the run follows, by default run 250's first: ran-before
  // refuses it, saying why, rather than decide.
  const pageOf = (history, page) =>
    JSON.parse(readFileSync(path.join(history, `page-${page}.json`), "utf8"));
  const rewrite = (history, name, value) =>
    writeFileSync(
      path.join(history, name),
      typeof value === "string" ? value : JSON.stringify(value)
    );
  for (const [title, change, refused, follows = { run: 250, attempt: 1 }] of [
    [
      "a run started while the pages were read",
      (history) => {
        const [first, second] = [pageOf(history, 1), pageOf(history, 2)];
        const shifted = [first.workflow_runs.at(-1), ...second.workflow_runs.slice(0, -1)];
        rewrite(history, "page-2.json", { total_count: 251, workflow_runs: shifted });
      },
      "page 2 of the list counts 251 runs and page 1 counted 250, so the list changed while it was read"
    ],
    [
      "a run deleted while the pages were read, which drops the next page's first",
      (history) => {
        const [second, third] = [pageOf(history, 2), pageOf(history, 3)];
        rewrite(history, "page-2.json", {
          total_count: 249,
          workflow_runs: [...second.workflow_runs.slice(1), third.workflow_runs[0]]
        });
        rewrite(history, "page-3.json", {
          total_count: 249,
          workflow_runs: third.workflow_runs.slice(1)
        });
      },
      "page 2 of the list counts 249 runs and page 1 counted 250"
    ],
    [
      "a run listed twice and another missing, the count unchanged",
      (history) => {
        const [first, second] = [pageOf(history, 1), pageOf(history, 2)];
        const shifted = [first.workflow_runs.at(-1), ...second.workflow_runs.slice(0, -1)];
        rewrite(history, "page-2.json", { total_count: 250, workflow_runs: shifted });
      },
      "Deploy run 151 is listed twice, so the list changed while it was read"
    ],
    [
      "pages that stop short of the runs GitHub counts",
      (history) => rmSync(path.join(history, "page-3.json")),
      "the list's pages hold 200 runs, and GitHub counts 250"
    ],
    [
      "an earlier attempt not fetched",
      (history) => rmSync(path.join(history, "attempt-5-1.json")),
      "attempt 1 of Deploy run 5 wasn't fetched"
    ],
    [
      "a run with no id",
      (history) => {
        const { workflow_runs: runs } = pageOf(history, 1);
        rewrite(history, "page-1.json", {
          total_count: 250,
          workflow_runs: [{ ...runs[0], id: undefined }, ...runs.slice(1)]
        });
      },
      "run 1 of page 1 of the list has no run id and attempt"
    ],
    [
      "a page that isn't JSON",
      (history) => rewrite(history, "page-2.json", `{"workflow_runs": [{"unclosed-marker`),
      "page 2 of the list isn't JSON"
    ],
    [
      "no page fetched",
      (history) => rmSync(path.join(history, "page-1.json")),
      "no page of the list was fetched"
    ],
    // The event that started the run says the attempt it follows exists.
    [
      "a valid page with no runs at all",
      (history) => {
        for (const name of readdirSync(history)) rmSync(path.join(history, name));
        rewrite(history, "page-1.json", { total_count: 0, workflow_runs: [] });
      },
      "the list doesn't hold attempt 1 of Deploy run 250, which this run follows"
    ],
    [
      "runs that agree with their count, but not the run this run follows",
      () => {},
      "the list doesn't hold attempt 1 of Deploy run 251, which this run follows",
      { run: 251, attempt: 1 }
    ],
    // It also says that attempt succeeded, so a list showing it otherwise is behind.
    [
      "the run this run follows, listed as still queued",
      (history) => {
        const { workflow_runs: runs } = pageOf(history, 1);
        rewrite(history, "page-1.json", {
          total_count: 250,
          workflow_runs: [{ ...runs[0], status: "queued", conclusion: null }, ...runs.slice(1)]
        });
      },
      "the list shows attempt 1 of Deploy run 250, which this run follows, as not finished, so the list is out of date"
    ],
    [
      "the run this run follows, listed as failed",
      (history) => {
        const { workflow_runs: runs } = pageOf(history, 1);
        rewrite(history, "page-1.json", {
          total_count: 250,
          workflow_runs: [{ ...runs[0], conclusion: "failure" }, ...runs.slice(1)]
        });
      },
      "the list shows attempt 1 of Deploy run 250, which this run follows, as not succeeded, so the list is out of date"
    ],
    [
      "the run this run follows, listed only at an earlier attempt",
      () => {},
      "the list doesn't hold attempt 2 of Deploy run 250, which this run follows",
      { run: 250, attempt: 2 }
    ]
  ]) {
    const history = historyOf([
      ...Array.from({ length: 250 }, (_, index) => listed(index + 1, 1, release(r50), index)),
      listed(5, 2, release(r50), 300)
    ]);
    change(history);
    const found = await ranBeforeIn(history, { ...follows, finished: clock(400) });
    if (
      found.status !== 1 ||
      found.stdout !== "" ||
      !found.stderr.startsWith("This run couldn't read the whole history of Deploy runs: ") ||
      !found.stderr.includes(refused) ||
      !found.stderr.endsWith(
        "It publishes nothing; re-run this run's failed jobs to read it again."
      ) ||
      found.stderr.includes("marker")
    )
      throw new Error(`${title}: ran-before should refuse with "${refused}": ${found.stderr}`);
    say(`ran-before, ${title}: refused: ${found.stderr}`);
  }
  // A list of 1,000 runs or more is refused, whole or not: GitHub may cut a list off at 1,000, and
  // count only what it kept. Here 0.53.0, deployed by run 2, is left out of the newest 1,000.
  const longer = [
    listed(1, 1, release(r50), 0),
    listed(2, 1, release(r53), 1),
    ...Array.from({ length: 1047 }, (_, index) => listed(index + 3, 1, release(r50), index + 3)),
    listed(1050, 1, release(r51), 1050)
  ];
  for (const [title, runs, count] of [
    [
      "the newest 1,000 of 1,050 runs, as a list cut off at 1,000 gives them",
      longer.slice(50),
      "1,000"
    ],
    ["all 1,050 runs", longer, "1,050"]
  ]) {
    const found = await findRanBefore(runs, { run: 1050, attempt: 1, finished: clock(1050) });
    const refused = `This run can't be sure it read the whole history of Deploy runs: the list counts ${count} runs, and GitHub may cut a list off at 1,000. It publishes nothing. If this deploy brought a release production had never run, start this workflow by hand with this commit to publish it.`;
    if (found.status !== 1 || found.stdout !== "" || found.stderr !== refused)
      throw new Error(`${title}: ran-before should refuse with "${refused}": ${found.stderr}`);
    say(`ran-before, ${title}: refused: ${found.stderr}`);
  }

  // The one place the repository's name lives, read as the workflow reads it.
  const named = await publish(["repository"]);
  if (named.status !== 0 || named.stdout !== "ghcr.io/allisonmahmood/patchy-self-hosted")
    throw new Error(`repository answered ${named.stdout} ${named.stderr}`);
  say(`the compose file's default image is the latest of ${named.stdout}`);

  /** A run's plan, from the newest release production ran before when it follows a Deploy run. */
  const planIn = (repository, { commit }, follows, ran) =>
    publish([
      ...["plan", "--repository", repository, "--source", source, "--commit", commit, "--json"],
      ...(follows === undefined
        ? ["--trigger", "hand"]
        : ["--trigger", "deploy", "--ran-before", ran])
    ]);

  // Nothing answers at this address, so a plan that reads the registry fails.
  const nowhere = "127.0.0.1:9/patchy-self-hosted";
  for (const [title, commit, ran, refused] of [
    ["what production ran can't be read", r51, "none"],
    ["a rollback", r50, "0.51.0"],
    ["a deploy with no new release", r51, "0.51.0"],
    ["a new release", r52, "0.51.0", "crane ls failed"]
  ]) {
    const planned = await planIn(nowhere, { commit }, true, ran);
    if (refused === undefined ? planned.status !== 0 : !planned.stderr.includes(refused))
      throw new Error(`with no registry, ${title}: ${planned.stdout} ${planned.stderr}`);
    if (refused === undefined)
      same(JSON.parse(planned.stdout).tags, [], `with no registry, ${title}`);
    say(
      `with no registry, ${title}: ${refused === undefined ? JSON.parse(planned.stdout).why : `reads it: ${planned.stderr.split("\n")[0]}`}`
    );
  }

  exec("docker", [
    ...["run", "--detach", "--name", container, "--publish", "127.0.0.1::5000"],
    REGISTRY
  ]);
  const port = exec("docker", ["port", container, "5000/tcp"]).split("\n")[0].split(":").at(-1);
  const repository = `127.0.0.1:${port}/patchy-self-hosted`;
  for (let ready = false, tries = 0; !ready; tries += 1) {
    if (tries === 60) throw new Error(`The registry on port ${port} didn't answer within 30 s.`);
    ready = await fetch(`http://127.0.0.1:${port}/v2/`).then(
      (response) => response.ok,
      () => false
    );
    if (!ready) await sleep(500);
  }
  say(`a throwaway registry at ${repository}`);

  // Production's deploys as the workflow lists them, every attempt of every Deploy run on main,
  // from a run from before deploy.yml named them, as every run before this workflow is.
  const history = [listed(1, 1, "Deploy", 0)];
  let minute = 0;
  /**
   * A Deploy run of `kind` on `made`'s commit that succeeded, or, with `failed`, didn't; with
   * `again`, that run re-run.
   */
  const deploy = (made, { kind = "release", again, failed = false } = {}) => {
    minute += 10;
    const differs = failed ? { conclusion: "failure" } : {};
    const attempt =
      again === undefined
        ? listed(history.length + 1, 1, `Deploy ${kind} ${made.commit}`, minute, differs)
        : listed(
            again.id,
            Math.max(
              ...history.filter((entry) => entry.id === again.id).map((entry) => entry.run_attempt)
            ) + 1,
            again.display_title,
            minute,
            differs
          );
    history.push(attempt);
    return attempt;
  };

  /**
   * A run's plan: started by hand, or following the Deploy run attempt `follows`, when the newest
   * release production ran before it must be `ran`, or none for null. Its tags must be `writes`.
   */
  const plan = async (title, made, { follows, ran, writes }) => {
    let found = { release: null, why: "" };
    if (follows !== undefined) {
      const answer = await findRanBefore(history, {
        run: follows.id,
        attempt: follows.run_attempt,
        finished: follows.updated_at
      });
      if (answer.status !== 0) throw new Error(`${title}: ran-before failed: ${answer.stderr}`);
      found = JSON.parse(answer.stdout);
      same(found.release, ran === null ? null : `0.${ran}.0`, `${title}: the newest release ran`);
    }
    const planned = await planIn(repository, made, follows, found.release ?? "none");
    if (planned.status !== 0) throw new Error(`${title}: plan failed: ${planned.stderr}`);
    const result = JSON.parse(planned.stdout);
    same(result.tags, writes, `${title}: the plan's tags`);
    const ranWhy = found.why.replaceAll("\n", " ");
    return { ...result, why: `${ranWhy === "" ? "" : `${ranWhy} `}${result.why}` };
  };
  /**
   * A run's push job, as the workflow runs it: a step for each of the plan's tags, the number's
   * with the run's receiver and latest's with none, and a step that fails ends the job. It must
   * succeed, or a step must fail saying `refused`. `numberOnly` ends it after the number's step,
   * as a latest step that failed would.
   */
  const push = async (title, made, planned, { refused, numberOnly = false } = {}) => {
    const said = [];
    for (const tag of numberOnly ? planned.tags.filter((tag) => tag !== "latest") : planned.tags) {
      const pushed = await publish(
        [
          ...["push", "--repository", repository, "--commit", made.commit],
          ...["--release", planned.release, "--tags", tag, "--image", made.built.tarball]
        ],
        tag === "latest" ? {} : (made.receiver ?? RECEIVER)
      );
      if (pushed.status !== 0) {
        if (refused !== undefined && pushed.stderr.includes(refused))
          return [...said, `Refused: ${pushed.stderr}`].join(" ");
        throw new Error(`${title}: push --tags ${tag} failed: ${pushed.stderr}`);
      }
      said.push(pushed.stdout.replaceAll("\n", " "));
    }
    if (refused !== undefined)
      throw new Error(`${title}: push should refuse with "${refused}":\n${said.join("\n")}`);
    return said.join(" ");
  };
  /**
   * The registry must hold exactly the tags of `holds`, each pointing at the image its run
   * published. A run's image is checked the first time it is held: its config is, byte for byte,
   * its archive's with the run's receiver added, and its layers are the archive's as pushed.
   */
  const check = (title, holds) => {
    const actual = tags(repository);
    same(Object.keys(actual).toSorted(), Object.keys(holds).toSorted(), `${title}: the tags`);
    for (const [tag, made] of Object.entries(holds)) {
      if (made.published === undefined) {
        const config = exec("crane", ["config", `${repository}@${actual[tag]}`]);
        if (config !== published(made.built, made.receiver ?? RECEIVER))
          throw new Error(`${title}: ${tag}'s config isn't its archive's with the receiver added`);
        const layers = (digest) =>
          JSON.parse(exec("crane", ["manifest", `${repository}@${digest}`])).layers.map(
            ({ digest: layer, size, mediaType }) => [layer, size, mediaType]
          );
        same(layers(actual[tag]), layers(made.built.digest), `${title}: ${tag}'s layers`);
        made.published = actual[tag];
      }
      if (actual[tag] !== made.published)
        throw new Error(`${title}: ${tag} holds ${actual[tag]}, not ${made.published}`);
    }
  };
  /**
   * A whole run: plan, push when the plan writes anything, then the registry must hold `holds`.
   * It follows `follows`, a Deploy run attempt, or was started by hand without one.
   */
  const publishRun = async (title, made, { follows, ran, writes, holds, refused }) => {
    const planned = await plan(title, made, { follows, ran, writes });
    const pushed = writes.length === 0 ? "" : await push(title, made, planned, { refused });
    check(title, holds);
    say(`${title}: ${planned.why}${pushed === "" ? "" : ` ${pushed}`}`);
  };
  /** A new commit carrying release `id`, its archive, and the receiver its push is given. */
  const at = (id, { receiver } = {}) => {
    const commit = carrying(id);
    return { commit, built: image(commit, id), receiver };
  };

  const a52 = at(52);
  const a52Deploy = deploy(a52);
  await publishRun("the first Deploy run after runs were named", a52, {
    follows: a52Deploy,
    ran: null,
    writes: [],
    holds: {}
  });
  let holds = { "0.52.0": a52, latest: a52 };
  await publishRun("the first publish, started by hand", a52, {
    writes: ["0.52.0", "latest"],
    holds
  });
  await publishRun("its Deploy run re-run", a52, {
    follows: deploy(a52, { again: a52Deploy }),
    ran: 52,
    writes: [],
    holds
  });
  const b52 = at(52);
  await publishRun("a deploy with no new release", b52, {
    follows: deploy(b52),
    ran: 52,
    writes: [],
    holds
  });
  // A rotation's two steps on the commit production runs, whose publish runs end before the
  // script; what production ran is the same after them.
  deploy(b52, { kind: "overlap" });
  deploy(b52, { kind: "seal" });
  const c53 = at(53, { receiver: { PATCHY_RECEIVER_KEY: KEY } });
  const c53Deploy = deploy(c53);
  holds = { ...holds, "0.53.0": c53, latest: c53 };
  await publishRun("a new release after a rotation, with no receiver address set", c53, {
    follows: c53Deploy,
    ran: 52,
    writes: ["0.53.0", "latest"],
    holds
  });
  await publishRun("a rollback by a new run, to a published release", a52, {
    follows: deploy(a52),
    ran: 53,
    writes: [],
    holds
  });
  const d51 = at(51);
  await publishRun("a rollback to a release never published", d51, {
    follows: deploy(d51),
    ran: 53,
    writes: [],
    holds
  });
  await publishRun("rolling forward by re-running a release's Deploy run", c53, {
    follows: deploy(c53, { again: c53Deploy }),
    ran: 53,
    writes: [],
    holds
  });

  // Each is refused: the same publish run, re-run with each of these.
  const e54 = carrying(54);
  const e54Deploy = deploy({ commit: e54 });
  for (const [title, made, refused, pushes] of [
    [
      "a push without the receiver key",
      { commit: e54, built: image(e54, 54), receiver: {} },
      "PATCHY_RECEIVER_KEY is unset",
      false
    ],
    [
      "an archive built with a receiver key",
      { commit: e54, built: image(e54, 54, { carries: [`PATCHY_RECEIVER_KEY=${KEY}`] }) },
      "already carries a receiver key or address",
      true
    ],
    [
      "an archive built with a receiver address",
      {
        commit: e54,
        built: image(e54, 54, { carries: ["PATCHY_RECEIVER_HOST=http://127.0.0.1:9"] })
      },
      "already carries a receiver key or address",
      true
    ],
    [
      "an archive of another commit",
      { commit: e54, built: image(c53.commit, 54) },
      `is labelled with commit ${c53.commit}, not ${e54}, so no tag is written`,
      true
    ],
    [
      "an archive labelled with another release",
      { commit: e54, built: image(e54, 55) },
      "is labelled as release 0.55.0, not 0.54.0, so no tag is written",
      true
    ]
  ]) {
    await publishRun(title, made, {
      follows: e54Deploy,
      ran: 53,
      writes: ["0.54.0", "latest"],
      holds,
      refused
    });
    // Refused before anything is written, or after pushing it by digest, which leaves it untagged.
    if (holdsImage(repository, made.built.digest) !== pushes)
      throw new Error(`${title}: the registry ${pushes ? "lacks" : "holds"} the archive's image`);
  }
  const f54 = at(54);
  await publishRun("a later deploy that still carries a release whose publish failed", f54, {
    follows: deploy(f54),
    ran: 54,
    writes: [],
    holds
  });

  // Planned, then a newer release is published before this run's push.
  const g55 = at(55);
  const g55Title = "a run overtaken by a newer release";
  const g55Plan = await plan(g55Title, g55, {
    follows: deploy(g55),
    ran: 54,
    writes: ["0.55.0", "latest"]
  });
  const h56 = at(56);
  holds = { ...holds, "0.56.0": h56, latest: h56 };
  await publishRun("the newer release", h56, {
    follows: deploy(h56),
    ran: 55,
    writes: ["0.56.0", "latest"],
    holds
  });
  const g55Pushed = await push(g55Title, g55, g55Plan);
  holds = { ...holds, "0.55.0": g55 };
  check(g55Title, holds);
  say(`${g55Title}: ${g55Plan.why} ${g55Pushed}`);

  // After three newer deploys, as it would have the first time.
  const e54Rebuilt = { commit: e54, built: image(e54, 54) };
  holds = { ...holds, "0.54.0": e54Rebuilt };
  await publishRun("the failed publish run re-run after newer deploys", e54Rebuilt, {
    follows: e54Deploy,
    ran: 53,
    writes: ["0.54.0"],
    holds
  });

  // 57 deploys before 58, but its publish run plans only after 58's has published.
  const j57 = at(57);
  const j57Deploy = deploy(j57);
  const k58 = at(58);
  holds = { ...holds, "0.58.0": k58, latest: k58 };
  await publishRun("a release after one whose publish run hasn't planned yet", k58, {
    follows: deploy(k58),
    ran: 57,
    writes: ["0.58.0", "latest"],
    holds
  });
  holds = { ...holds, "0.57.0": j57 };
  await publishRun("the earlier release's publish run, planned after the newer published", j57, {
    follows: j57Deploy,
    ran: 56,
    writes: ["0.57.0"],
    holds
  });

  // 59's number step succeeds and its latest step fails, so latest stays at 58. Re-running the
  // failed job runs both steps again with the same plan.
  const l59 = at(59);
  const l59Title = "a run that published its number and failed before latest";
  const l59Plan = await plan(l59Title, l59, {
    follows: deploy(l59),
    ran: 58,
    writes: ["0.59.0", "latest"]
  });
  const l59Pushed = await push(l59Title, l59, l59Plan, { numberOnly: true });
  holds = { ...holds, "0.59.0": l59 };
  check(l59Title, holds);
  say(`${l59Title}: ${l59Plan.why} ${l59Pushed}`);
  const m59 = at(59);
  await publishRun("a deploy with no new release after it", m59, {
    follows: deploy(m59),
    ran: 59,
    writes: [],
    holds
  });
  const l59Rerun = await push("its push re-run", l59, l59Plan);
  holds = { ...holds, latest: l59 };
  check("its push re-run", holds);
  say(`its push re-run: ${l59Rerun}`);

  // Two commits carrying 60, each run started by hand: the first to push writes the number.
  const n60 = at(60);
  const o60 = at(60);
  const n60Title = "a number another commit's run published meanwhile";
  const n60Plan = await plan(n60Title, n60, { writes: ["0.60.0", "latest"] });
  holds = { ...holds, "0.60.0": o60, latest: o60 };
  await publishRun("the other commit's run", o60, { writes: ["0.60.0", "latest"], holds });
  const n60Pushed = await push(n60Title, n60, n60Plan);
  check(n60Title, holds);
  say(`${n60Title}: ${n60Plan.why} ${n60Pushed}`);

  // Two releases in a row whose publishes failed, then a rollback to the earlier.
  const p61 = at(61);
  const p61Deploy = deploy(p61);
  await publishRun(
    "a release whose publish failed",
    { ...p61, receiver: {} },
    {
      follows: p61Deploy,
      ran: 59,
      writes: ["0.61.0", "latest"],
      holds,
      refused: "PATCHY_RECEIVER_KEY is unset"
    }
  );
  const q62 = at(62);
  await publishRun(
    "the next release, whose publish failed too",
    { ...q62, receiver: {} },
    {
      follows: deploy(q62),
      ran: 61,
      writes: ["0.62.0", "latest"],
      holds,
      refused: "PATCHY_RECEIVER_KEY is unset"
    }
  );
  await publishRun("a rollback to the earlier, by re-running its Deploy run", p61, {
    follows: deploy(p61, { again: p61Deploy }),
    ran: 62,
    writes: [],
    holds
  });
  holds = { ...holds, "0.62.0": q62, latest: q62 };
  await publishRun("the newer of the two, started by hand", q62, {
    writes: ["0.62.0", "latest"],
    holds
  });
  holds = { ...holds, "0.61.0": p61 };
  await publishRun("the earlier, started by hand", p61, { writes: ["0.61.0"], holds });

  // 63's number step succeeds and its latest step fails; then a run by hand for 51, and, its
  // archive gone, a run started by hand for 63 finishes it.
  const r63 = at(63);
  const r63Plan = await plan("another run that failed before latest", r63, {
    follows: deploy(r63),
    ran: 62,
    writes: ["0.63.0", "latest"]
  });
  await push("another run that failed before latest", r63, r63Plan, { numberOnly: true });
  holds = { ...holds, "0.63.0": r63, "0.51.0": d51 };
  await publishRun("a run by hand for an old release while latest lags behind a newer one", d51, {
    writes: ["0.51.0"],
    holds
  });
  holds = { ...holds, latest: r63 };
  await publishRun("a run started by hand for the newer release", r63, {
    writes: ["latest"],
    holds
  });

  // 64's publish fails; production rolls back to 63, then 64's Deploy run is re-run.
  const s64 = at(64);
  const s64Deploy = deploy(s64);
  await publishRun(
    "a third release whose publish failed",
    { ...s64, receiver: {} },
    {
      follows: s64Deploy,
      ran: 63,
      writes: ["0.64.0", "latest"],
      holds,
      refused: "PATCHY_RECEIVER_KEY is unset"
    }
  );
  await publishRun("a rollback after it", r63, {
    follows: deploy(r63),
    ran: 64,
    writes: [],
    holds
  });
  await publishRun("its Deploy run re-run after the rollback", s64, {
    follows: deploy(s64, { again: s64Deploy }),
    ran: 64,
    writes: [],
    holds
  });
  holds = { ...holds, "0.64.0": s64, latest: s64 };
  await publishRun("that release, started by hand", s64, { writes: ["0.64.0", "latest"], holds });

  // Rotation steps on a newer commit bring 65 to production; then a deploy carrying 65.
  const t65 = at(65);
  deploy(t65, { kind: "overlap" });
  deploy(t65, { kind: "seal" });
  const u65 = at(65);
  await publishRun("a deploy carrying a release rotation steps brought first", u65, {
    follows: deploy(u65),
    ran: 65,
    writes: [],
    holds
  });
  holds = { ...holds, "0.65.0": t65, latest: t65 };
  await publishRun("that release, started by hand with the rotation's commit", t65, {
    writes: ["0.65.0", "latest"],
    holds
  });

  // From 66, rotation steps on a newer commit take production to 68; then a rollback to 67.
  const v66 = at(66);
  holds = { ...holds, "0.66.0": v66, latest: v66 };
  await publishRun("the next new release", v66, {
    follows: deploy(v66),
    ran: 65,
    writes: ["0.66.0", "latest"],
    holds
  });
  const w68 = at(68);
  deploy(w68, { kind: "overlap" });
  deploy(w68, { kind: "seal" });
  const x67 = at(67);
  await publishRun("a rollback to a release between, after rotation steps to a newer", x67, {
    follows: deploy(x67),
    ran: 68,
    writes: [],
    holds
  });
  holds = { ...holds, "0.68.0": w68, latest: w68 };
  await publishRun("the rotation's release, started by hand", w68, {
    writes: ["0.68.0", "latest"],
    holds
  });
  holds = { ...holds, "0.67.0": x67 };
  await publishRun("the release between, started by hand", x67, { writes: ["0.67.0"], holds });

  // 69's first attempt fails, so its publish run is skipped; the re-run succeeds.
  const y69 = at(69);
  const y69Failed = deploy(y69, { failed: true });
  holds = { ...holds, "0.69.0": y69, latest: y69 };
  await publishRun("a deploy whose first attempt failed, on its re-run", y69, {
    follows: deploy(y69, { again: y69Failed }),
    ran: 68,
    writes: ["0.69.0", "latest"],
    holds
  });
  say("passed");
} catch (error) {
  failure = error;
} finally {
  try {
    exec("docker", ["rm", "--force", "--volumes", container]);
  } catch (error) {
    if (!/No such container/.test(String(error.stderr))) {
      console.error(`Removing ${container} failed: ${error.stderr ?? error}`);
      failure ??= error;
    }
  }
  rmSync(scratch, { recursive: true, force: true });
}
if (failure !== undefined) throw failure;
