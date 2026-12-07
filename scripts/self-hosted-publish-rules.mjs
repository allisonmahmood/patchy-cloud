// The publish rules of scripts/self-hosted-publish.mjs, run against a throwaway local registry and
// never a real one, and against lists of Deploy runs it makes up, never GitHub's. CI's
// `self-hosted` job runs it; it needs Docker with compose, crane, git and bash.
//
// First, that every `run:` block of the Publish self-hosted image workflow parses as bash: a step
// that doesn't, such as the failure report, fails only once it runs.
//
// Then `before`, on lists of Deploy run attempts shaped as the workflow lists them: which is the
// deploy before the attempt a run follows, for the first Deploy run after runs were named (none), a
// new release, a rollback by a new run and by re-running an old one, a re-run of a deploy and one
// whose first attempt failed, rotation steps between releases, two deploys finishing close together
// with their publish runs in either order, runs that failed, were cancelled, are running or ran off
// main, and a publish run re-run days later, after newer deploys and re-runs; names that don't say
// what a run deployed are never repeated, and a list that isn't one stops it. Then that a Deploy run
// the deploy before rules out reads nothing from the registry.
//
// Then a sequence of runs against the registry. Each Deploy run joins a made-up history of
// production's deploys, and its publish run asks `before` for the deploy before from that history,
// then calls `plan`, then, as the Publish self-hosted image workflow's push job does, `push` once
// for the number with a made-up receiver when the plan writes it, and once for latest without one
// when the plan moves it, stopping at the first that fails. Then it checks every tag the registry
// holds, digest by digest, and that each published number is its archive, built without a
// receiver, with exactly the receiver's entries added as build-server-image.mjs writes them and the
// archive's layers:
//
// - the first Deploy run after runs were named writes nothing; the first publish, by hand, writes
//   the release's number and creates latest;
// - a Deploy run re-run, and a deploy with no new release, write nothing;
// - a new release after a rotation writes its number and moves latest to it, with only the key when
//   no receiver address is set;
// - a rollback, by a new run, to a published release or to one never published, writes nothing,
//   and rolling forward again by re-running a release's Deploy run writes nothing already there;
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
//   gone, after a run by hand for an older release meanwhile left latest for it.
//
// Each commit is a commit of a scratch repository holding only its patchy package, and each archive
// a tiny Docker archive carrying only the labels and environment the rules read. The registry
// container gets a random name and is removed with its volume at the end, whatever happened.
//
// Usage: node scripts/self-hosted-publish-rules.mjs
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** A new commit whose patchy package is release `id`. */
const carrying = (id) => {
  writeFileSync(
    path.join(source, "packages/patchy/package.json"),
    JSON.stringify({ name: "patchy", version: `0.${id}.0` })
  );
  git("add", "--all");
  git(
    ...["-c", "user.name=rules", "-c", "user.email=rules@example.invalid"],
    ...["commit", "--quiet", "--allow-empty", "--message", `release ${id}`]
  );
  return git("rev-parse", "HEAD");
};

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

/** A made-up commit, `n`'s. */
const shaOf = (n) => createHash("sha1").update(`commit ${n}`).digest("hex");
/** A time on a made-up day, `minutes` and `seconds` after noon, as GitHub lists one. */
const clock = (minutes, seconds = 0) =>
  new Date(Date.UTC(2027, 0, 4, 12, minutes, seconds)).toISOString().replace(".000Z", "Z");
/** An attempt of a Deploy run as the workflow lists it: by default one that succeeded on main. */
const listed = (databaseId, attempt, displayTitle, minutes, differs = {}) => ({
  databaseId,
  attempt,
  displayTitle,
  status: "completed",
  conclusion: "success",
  updatedAt: clock(minutes),
  headBranch: "main",
  ...differs
});
/**
 * `before`'s answer for `runs` and the attempt a run follows, `{ run, attempt, finished }` as the
 * workflow's step gets them from the event, and `runs` written as given when it is a string.
 */
const findBefore = (runs, { run, attempt, finished }) => {
  const file = path.join(scratch, `runs-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(file, typeof runs === "string" ? runs : JSON.stringify(runs));
  return publish([
    ...["before", "--runs", file, "--run", String(run), "--attempt", String(attempt)],
    ...["--finished", finished, "--json"]
  ]);
};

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

  const [A, B, C, D] = [1, 2, 3, 4].map(shaOf);
  const release = (commit) => `Deploy release ${commit}`;
  // Each: the list; the attempt a run follows, as its run id, attempt and the minute the event
  // says it finished; the commit of the deploy before, or null; and text of a name that must not
  // be repeated.
  const cases = [
    {
      title: "the first Deploy run after runs were named",
      runs: [listed(1, 1, "Deploy", 0), listed(2, 1, "Deploy", 10), listed(3, 1, release(C), 20)],
      follows: [3, 1, 20],
      before: null
    },
    {
      title: "no Deploy run before at all",
      runs: [listed(1, 1, release(A), 0)],
      follows: [1, 1, 0],
      before: null
    },
    {
      title: "a new release",
      runs: [listed(1, 1, release(A), 0), listed(2, 1, release(B), 10)],
      follows: [2, 1, 10],
      before: A
    },
    {
      title: "a rollback by a new run on an older commit",
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, release(B), 10),
        listed(3, 1, release(A), 20)
      ],
      follows: [3, 1, 20],
      before: B
    },
    {
      title: "a rollback by re-running an old run",
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, release(B), 10),
        listed(1, 2, release(A), 20)
      ],
      follows: [1, 2, 20],
      before: B
    },
    {
      title: "a re-run of the latest deploy",
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, release(B), 10),
        listed(2, 2, release(B), 20)
      ],
      follows: [2, 2, 20],
      before: B
    },
    {
      title: "a re-run whose first attempt failed",
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, release(B), 10, { conclusion: "failure" }),
        listed(2, 2, release(B), 20)
      ],
      follows: [2, 2, 20],
      before: A
    },
    {
      title: "a rotation's two steps between two releases",
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, `Deploy overlap ${A}`, 10),
        listed(3, 1, `Deploy seal ${A}`, 20),
        listed(4, 1, release(B), 30)
      ],
      follows: [4, 1, 30],
      before: A
    },
    {
      title: "a rotation step after a run from before runs were named",
      runs: [
        listed(1, 1, "Deploy", 0),
        listed(2, 1, `Deploy overlap ${A}`, 10),
        listed(3, 1, release(B), 20)
      ],
      follows: [3, 1, 20],
      before: null
    },
    ...[
      ["the later one's publish run", [3, 1, 11], B, {}],
      ["the earlier one's, starting after the later one finished", [2, 1, 10], A, {}],
      [
        "the earlier one's, starting while the later one runs",
        [2, 1, 10],
        A,
        { status: "in_progress", conclusion: "" }
      ]
    ].map(([which, follows, before, later]) => ({
      title: `two deploys finishing close together, ${which}`,
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, release(B), 10),
        listed(3, 1, release(C), 11, later)
      ],
      follows,
      before
    })),
    {
      title: "runs that failed, were cancelled, are running or ran off main",
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, release(D), 10, { conclusion: "failure" }),
        listed(3, 1, release(D), 12, { conclusion: "cancelled" }),
        listed(4, 1, release(D), 14, { headBranch: "feature" }),
        listed(5, 1, release(D), 16, { status: "in_progress", conclusion: "" }),
        listed(6, 1, release(B), 20)
      ],
      follows: [6, 1, 20],
      before: A
    },
    {
      title: "a publish run re-run days later, after newer deploys and re-runs",
      runs: [
        listed(1, 1, release(A), 0),
        listed(2, 1, release(B), 10),
        listed(3, 1, release(C), 1440),
        listed(4, 1, release(D), 2880),
        listed(1, 2, release(A), 2890),
        listed(2, 2, release(B), 2900)
      ],
      follows: [2, 1, 10],
      before: A
    },
    {
      title: "the attempt it follows, listed as finishing a moment before the event says",
      runs: [
        listed(1, 1, release(A), 0),
        { ...listed(2, 1, release(B), 10), updatedAt: clock(9, 59) }
      ],
      follows: [2, 1, 10],
      before: A
    },
    ...[
      [`Deploy release ${A.slice(0, 12)}`, A.slice(0, 12)],
      [`Deploy release ${A.toUpperCase()}`, A.toUpperCase()],
      [`Deploy release ${A} and more`, "and more"],
      [`Deploy rollback ${A}`, "rollback"],
      [`deploy release ${A}`, "deploy release"],
      [`Deploy release ${A}\nDeploy release ${D}`, D],
      ["Deploy release $(touch pwned)", "touch"],
      [null, "null"]
    ].map(([name, hidden]) => ({
      title: `a name that doesn't say what it deployed: ${JSON.stringify(name)}`,
      runs: [listed(1, 1, release(D), 0), listed(2, 1, name, 10), listed(3, 1, release(B), 20)],
      follows: [3, 1, 20],
      before: null,
      hidden
    }))
  ];
  for (const { title, runs, follows, before, hidden } of cases) {
    const [run, attempt, minutes] = follows;
    const found = await findBefore(runs, { run, attempt, finished: clock(minutes) });
    if (found.status !== 0) throw new Error(`${title}: before failed: ${found.stderr}`);
    const { commit, why } = JSON.parse(found.stdout);
    same(commit, before, `${title}: the deploy before`);
    if (hidden !== undefined && why.includes(hidden))
      throw new Error(`${title}: before repeated the name: ${why}`);
    say(`before, ${title}: ${why}`);
  }
  for (const [title, runs, refused] of [
    ["a list that isn't a list", "{}", "isn't a list"],
    [
      "an entry with no run id",
      [{ attempt: 1, displayTitle: release(A) }],
      "no run id and attempt"
    ],
    ["a list that isn't JSON", `[{"displayTitle": "unclosed-marker`, "isn't a readable JSON list"]
  ]) {
    const found = await findBefore(runs, { run: 9, attempt: 1, finished: clock(30) });
    if (found.status !== 1 || !found.stderr.includes(refused) || found.stderr.includes("marker"))
      throw new Error(`${title}: before should refuse with "${refused}": ${found.stderr}`);
    say(`before, ${title}: refused: ${found.stderr}`);
  }

  // The one place the repository's name lives, read as the workflow reads it.
  const named = await publish(["repository"]);
  if (named.status !== 0 || named.stdout !== "ghcr.io/allisonmahmood/patchy-self-hosted")
    throw new Error(`repository answered ${named.stdout} ${named.stderr}`);
  say(`the compose file's default image is the latest of ${named.stdout}`);

  /** A run's plan, from the deploy before when it follows a Deploy run attempt. */
  const planIn = (repository, { commit }, follows, before) =>
    publish([
      ...["plan", "--repository", repository, "--source", source, "--commit", commit, "--json"],
      ...(follows === undefined
        ? ["--trigger", "hand"]
        : ["--trigger", "deploy", "--before", before])
    ]);

  // Nothing answers at this address, so a plan that reads the registry fails.
  const nowhere = "127.0.0.1:9/patchy-self-hosted";
  const [u50, u51, u52] = [50, 51, 52].map(carrying).map((commit) => ({ commit }));
  for (const [title, made, before, refused] of [
    ["the deploy before can't be read", u51, "none"],
    ["a rollback", u50, u51.commit],
    ["a deploy with no new release", u51, u51.commit],
    ["a new release", u52, u51.commit, "crane ls failed"]
  ]) {
    const planned = await planIn(nowhere, made, true, before);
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
  /** A Deploy run of `kind` on `made`'s commit that succeeded, or, with `again`, that run re-run. */
  const deploy = (made, { kind = "release", again } = {}) => {
    minute += 10;
    const attempt =
      again === undefined
        ? listed(history.length + 1, 1, `Deploy ${kind} ${made.commit}`, minute)
        : listed(
            again.databaseId,
            Math.max(
              ...history
                .filter((entry) => entry.databaseId === again.databaseId)
                .map((entry) => entry.attempt)
            ) + 1,
            again.displayTitle,
            minute
          );
    history.push(attempt);
    return attempt;
  };

  /**
   * A run's plan: started by hand, or following the Deploy run attempt `follows`, when the deploy
   * before it must be `before`'s commit, or none for null. Its tags must be `writes`.
   */
  const plan = async (title, made, { follows, before, writes }) => {
    let found = { commit: undefined, why: "" };
    if (follows !== undefined) {
      const answer = await findBefore(history, {
        run: follows.databaseId,
        attempt: follows.attempt,
        finished: follows.updatedAt
      });
      if (answer.status !== 0) throw new Error(`${title}: before failed: ${answer.stderr}`);
      found = JSON.parse(answer.stdout);
      same(found.commit, before === null ? null : before.commit, `${title}: the deploy before`);
    }
    const planned = await planIn(repository, made, follows, found.commit ?? "none");
    if (planned.status !== 0) throw new Error(`${title}: plan failed: ${planned.stderr}`);
    const result = JSON.parse(planned.stdout);
    same(result.tags, writes, `${title}: the plan's tags`);
    return { ...result, why: `${found.why === "" ? "" : `${found.why} `}${result.why}` };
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
  const publishRun = async (title, made, { follows, before, writes, holds, refused }) => {
    const planned = await plan(title, made, { follows, before, writes });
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
    before: null,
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
    before: a52,
    writes: [],
    holds
  });
  const b52 = at(52);
  await publishRun("a deploy with no new release", b52, {
    follows: deploy(b52),
    before: a52,
    writes: [],
    holds
  });
  // A rotation's two steps, whose publish runs end before the script.
  deploy(b52, { kind: "overlap" });
  deploy(b52, { kind: "seal" });
  const c53 = at(53, { receiver: { PATCHY_RECEIVER_KEY: KEY } });
  const c53Deploy = deploy(c53);
  holds = { ...holds, "0.53.0": c53, latest: c53 };
  await publishRun("a new release after a rotation, with no receiver address set", c53, {
    follows: c53Deploy,
    before: b52,
    writes: ["0.53.0", "latest"],
    holds
  });
  await publishRun("a rollback by a new run, to a published release", a52, {
    follows: deploy(a52),
    before: c53,
    writes: [],
    holds
  });
  const d51 = at(51);
  await publishRun("a rollback to a release never published", d51, {
    follows: deploy(d51),
    before: a52,
    writes: [],
    holds
  });
  await publishRun("rolling forward by re-running a release's Deploy run", c53, {
    follows: deploy(c53, { again: c53Deploy }),
    before: d51,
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
      before: c53,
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
    before: { commit: e54 },
    writes: [],
    holds
  });

  // Planned, then a newer release is published before this run's push.
  const g55 = at(55);
  const g55Title = "a run overtaken by a newer release";
  const g55Plan = await plan(g55Title, g55, {
    follows: deploy(g55),
    before: f54,
    writes: ["0.55.0", "latest"]
  });
  const h56 = at(56);
  holds = { ...holds, "0.56.0": h56, latest: h56 };
  await publishRun("the newer release", h56, {
    follows: deploy(h56),
    before: g55,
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
    before: c53,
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
    before: j57,
    writes: ["0.58.0", "latest"],
    holds
  });
  holds = { ...holds, "0.57.0": j57 };
  await publishRun("the earlier release's publish run, planned after the newer published", j57, {
    follows: j57Deploy,
    before: h56,
    writes: ["0.57.0"],
    holds
  });

  // 59's number step succeeds and its latest step fails, so latest stays at 58. Re-running the
  // failed job runs both steps again with the same plan.
  const l59 = at(59);
  const l59Title = "a run that published its number and failed before latest";
  const l59Plan = await plan(l59Title, l59, {
    follows: deploy(l59),
    before: k58,
    writes: ["0.59.0", "latest"]
  });
  const l59Pushed = await push(l59Title, l59, l59Plan, { numberOnly: true });
  holds = { ...holds, "0.59.0": l59 };
  check(l59Title, holds);
  say(`${l59Title}: ${l59Plan.why} ${l59Pushed}`);
  const m59 = at(59);
  await publishRun("a deploy with no new release after it", m59, {
    follows: deploy(m59),
    before: l59,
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
      before: m59,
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
      before: p61,
      writes: ["0.62.0", "latest"],
      holds,
      refused: "PATCHY_RECEIVER_KEY is unset"
    }
  );
  await publishRun("a rollback to the earlier, by re-running its Deploy run", p61, {
    follows: deploy(p61, { again: p61Deploy }),
    before: q62,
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
    before: p61,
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
