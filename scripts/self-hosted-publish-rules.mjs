// The publish rules of scripts/self-hosted-publish.mjs, run against a throwaway local registry and
// never a real one. CI's `self-hosted` job runs it; it needs Docker with compose, crane and git.
// Each run calls `plan`, then, as the Publish self-hosted image workflow's push job does, `push`
// once for the number with a made-up receiver when the plan writes it, and once for latest without
// one when the plan moves it, stopping at the first that fails. Then it checks every tag the
// registry holds, digest by digest, and that each published number is its archive, built without
// a receiver, with exactly the receiver's entries added as build-server-image.mjs writes them and
// the archive's layers:
//
// - a Deploy run before anything is published writes nothing; the first publish, by hand, writes
//   the release's number and creates latest;
// - the same release again, and a commit with no new release, write nothing;
// - a new release writes its number and moves latest to it, with only the key when no receiver
//   address is set;
// - a rollback, to a published release or to one never published, writes nothing;
// - a push without the receiver key is refused before it writes anything; an archive built with a
//   receiver key or address, of another commit, or labelled with another release is refused and
//   left untagged, and the next Deploy run that still carries that release publishes it from its
//   commit;
// - a run overtaken by a newer release's still writes its number, and leaves latest at the newer;
// - a Deploy run planned after a newer release was published writes nothing, and a run started by
//   hand for it writes its number and leaves latest;
// - a run that wrote its number and failed before latest is finished by re-running its push, and
//   another by a run started by hand once its archive is gone, after a run by hand for an older
//   release meanwhile left latest for it;
// - a number published by another commit's run meanwhile is left as it is.
//
// Each commit is a commit of a scratch repository holding only its patchy package, and each archive
// a tiny Docker archive carrying only the labels and environment the rules read. The registry
// container gets a random name and is removed with its volume at the end, whatever happened.
//
// Usage: node scripts/self-hosted-publish-rules.mjs
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

let failure;
try {
  // The one place the repository's name lives, read as the workflow reads it.
  const named = await publish(["repository"]);
  if (named.status !== 0 || named.stdout !== "ghcr.io/allisonmahmood/patchy-self-hosted")
    throw new Error(`repository answered ${named.stdout} ${named.stderr}`);
  say(`the compose file's default image is the latest of ${named.stdout}`);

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

  /** A run's plan: its tags must be `writes`. */
  const plan = async (title, { commit }, trigger, writes) => {
    const planned = await publish([
      ...["plan", "--repository", repository, "--source", source, "--commit", commit],
      ...["--trigger", trigger, "--json"]
    ]);
    if (planned.status !== 0) throw new Error(`${title}: plan failed: ${planned.stderr}`);
    const result = JSON.parse(planned.stdout);
    same(result.tags, writes, `${title}: the plan's tags`);
    return result;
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
  /** A whole run: plan, push when the plan writes anything, then the registry must hold `holds`. */
  const publishRun = async (title, made, { trigger = "deploy", writes, holds, refused }) => {
    const planned = await plan(title, made, trigger, writes);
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
  await publishRun("a deploy before anything is published", a52, { writes: [], holds: {} });
  let holds = { "0.52.0": a52, latest: a52 };
  await publishRun("the first publish, started by hand", a52, {
    trigger: "hand",
    writes: ["0.52.0", "latest"],
    holds
  });
  await publishRun("the same release again", a52, { writes: [], holds });
  await publishRun("a deploy with no new release", at(52), { writes: [], holds });
  const c53 = at(53, { receiver: { PATCHY_RECEIVER_KEY: KEY } });
  holds = { ...holds, "0.53.0": c53, latest: c53 };
  await publishRun("a new release, with no receiver address set", c53, {
    writes: ["0.53.0", "latest"],
    holds
  });
  await publishRun("a rollback to a published release", a52, { writes: [], holds });
  const d51 = at(51);
  await publishRun("a rollback to a release never published", d51, { writes: [], holds });

  // Each is refused, and the next Deploy run that still carries 0.54.0 publishes it.
  const e54 = carrying(54);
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
    await publishRun(title, made, { writes: ["0.54.0", "latest"], holds, refused });
    // Refused before anything is written, or after pushing it by digest, which leaves it untagged.
    if (holdsImage(repository, made.built.digest) !== pushes)
      throw new Error(`${title}: the registry ${pushes ? "lacks" : "holds"} the archive's image`);
  }
  const f54 = at(54);
  holds = { ...holds, "0.54.0": f54, latest: f54 };
  await publishRun("the next deploy that still carries a release whose publish failed", f54, {
    writes: ["0.54.0", "latest"],
    holds
  });

  // Planned, then a newer release is published before this run's push.
  const g55 = at(55);
  const g55Plan = await plan("a run overtaken by a newer release", g55, "deploy", [
    "0.55.0",
    "latest"
  ]);
  const h56 = at(56);
  holds = { ...holds, "0.56.0": h56, latest: h56 };
  await publishRun("the newer release", h56, { writes: ["0.56.0", "latest"], holds });
  const g55Pushed = await push("a run overtaken by a newer release", g55, g55Plan);
  holds = { ...holds, "0.55.0": g55 };
  check("a run overtaken by a newer release", holds);
  say(`a run overtaken by a newer release: ${g55Plan.why} ${g55Pushed}`);

  // 57's run is planned only after 58 was published.
  const j57 = at(57);
  const k58 = at(58);
  holds = { ...holds, "0.58.0": k58, latest: k58 };
  await publishRun("a release after one whose run hasn't planned yet", k58, {
    writes: ["0.58.0", "latest"],
    holds
  });
  await publishRun("a deploy planned after a newer release was published", j57, {
    writes: [],
    holds
  });
  holds = { ...holds, "0.57.0": j57 };
  await publishRun("a run started by hand for that missed release", j57, {
    trigger: "hand",
    writes: ["0.57.0"],
    holds
  });

  // 59's number step succeeds and its latest step fails, so latest stays at 58. Re-running the
  // failed job runs both steps again with the same plan.
  const l59 = at(59);
  const l59Title = "a run that published its number and failed before latest";
  const l59Plan = await plan(l59Title, l59, "deploy", ["0.59.0", "latest"]);
  const l59Pushed = await push(l59Title, l59, l59Plan, { numberOnly: true });
  holds = { ...holds, "0.59.0": l59 };
  check(l59Title, holds);
  say(`${l59Title}: ${l59Plan.why} ${l59Pushed}`);
  const l59Rerun = await push("its push re-run", l59, l59Plan);
  holds = { ...holds, latest: l59 };
  check("its push re-run", holds);
  say(`its push re-run: ${l59Rerun}`);

  // Two commits carrying 60, each run started by hand: the first to push writes the number.
  const m60 = at(60);
  const n60 = at(60);
  const m60Title = "a number another commit's run published meanwhile";
  const m60Plan = await plan(m60Title, m60, "hand", ["0.60.0", "latest"]);
  holds = { ...holds, "0.60.0": n60, latest: n60 };
  await publishRun("the other commit's run", n60, {
    trigger: "hand",
    writes: ["0.60.0", "latest"],
    holds
  });
  const m60Pushed = await push(m60Title, m60, m60Plan);
  check(m60Title, holds);
  say(`${m60Title}: ${m60Plan.why} ${m60Pushed}`);

  // 61's number step succeeds and its latest step fails; then a run by hand for 51, and, its
  // archive gone, a run started by hand for 61 finishes it.
  const p61 = at(61);
  const p61Plan = await plan("another run that failed before latest", p61, "deploy", [
    "0.61.0",
    "latest"
  ]);
  await push("another run that failed before latest", p61, p61Plan, { numberOnly: true });
  holds = { ...holds, "0.61.0": p61, "0.51.0": d51 };
  await publishRun("a run by hand for an old release while latest lags behind a newer one", d51, {
    trigger: "hand",
    writes: ["0.51.0"],
    holds
  });
  holds = { ...holds, latest: p61 };
  await publishRun("a run started by hand for the newer release", p61, {
    trigger: "hand",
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
