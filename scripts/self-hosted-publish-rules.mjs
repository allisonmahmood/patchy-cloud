// The publish rules of scripts/self-hosted-publish.mjs, run against a throwaway local registry and
// never a real one. CI's `self-hosted` job runs it; it needs Docker with compose, crane and git.
// Each run calls `plan`, then, as the Publish self-hosted image workflow's push job does, `push`
// once for each of the plan's tags, the number's first, stopping at the first that fails. It checks
// the plan's tags and every tag the registry then holds, digest by digest:
//
// - a Deploy run before anything is published writes nothing; the first publish, by hand, writes
//   the release's number and creates latest;
// - the same release again, and a commit with no new release, write nothing;
// - a new release writes its number and moves latest to it;
// - a rollback, to a published release or to one never published, writes nothing;
// - an image without the receiver key, labelled with another commit or with another release is
//   refused, and the next Deploy run that still carries that release publishes it from its commit;
// - a run overtaken by a newer release's still writes its number, and leaves latest at the newer;
// - a Deploy run planned after a newer release was published writes nothing, and a run started by
//   hand for it writes its number and leaves latest;
// - a run that wrote its number and failed before latest is finished by re-running its push, and
//   another by a run started by hand once its archive is gone, after a run by hand for an older
//   release meanwhile left latest for it;
// - a number published by another commit's run meanwhile is left as it is.
//
// Each commit is a commit of a scratch repository holding only its patchy package, and each image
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
const say = (message) => console.log(`[publish-rules] ${message}`);
const run = (command, args, { cwd, env } = {}) =>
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
const git = (...args) => run("git", args, { cwd: source, env: gitEnv });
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

/** A Docker archive of an image built from `commit` and labelled as release `id`. */
const image = (commit, id, { key = true } = {}) => {
  const directory = path.join(scratch, `image-${randomBytes(4).toString("hex")}`);
  mkdirSync(directory);
  // Each image's layer differs, so each has a digest of its own.
  const layer = Buffer.concat([Buffer.from(commit), Buffer.alloc(1024)]);
  writeFileSync(path.join(directory, "layer.tar"), layer);
  const config = {
    architecture: "amd64",
    os: "linux",
    config: {
      Env: key ? ["PATCHY_RECEIVER_KEY=not-a-real-key"] : [],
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
  run("tar", [
    ...["--create", "--file", tarball, "--directory", directory],
    ...["manifest.json", "config.json", "layer.tar"]
  ]);
  return { tarball, digest: run("crane", ["digest", "--tarball", tarball]) };
};

/** The publish script's answer to one command, as the workflow gets it. */
const publish = (args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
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
    listed = run("crane", ["ls", repository]);
  } catch (error) {
    if (/NAME_UNKNOWN/.test(String(error.stderr))) return {};
    throw error;
  }
  return Object.fromEntries(
    listed
      .split("\n")
      .filter(Boolean)
      .map((tag) => [tag, run("crane", ["digest", `${repository}:${tag}`])])
  );
};

const same = (actual, expected, what) => {
  const sorted = (value) => JSON.stringify(value, Object.keys(value).toSorted());
  if (sorted(actual) !== sorted(expected))
    throw new Error(`${what}:\n  expected ${sorted(expected)}\n  got      ${sorted(actual)}`);
};

let failure;
try {
  // The one place the repository's name lives, read as the workflow reads it.
  const named = await publish(["repository"]);
  if (named.status !== 0 || named.stdout !== "ghcr.io/allisonmahmood/patchy-self-hosted")
    throw new Error(`repository answered ${named.stdout} ${named.stderr}`);
  say(`the compose file's default image is the latest of ${named.stdout}`);

  run("docker", [
    ...["run", "--detach", "--name", container, "--publish", "127.0.0.1::5000"],
    REGISTRY
  ]);
  const port = run("docker", ["port", container, "5000/tcp"]).split("\n")[0].split(":").at(-1);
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
  const plan = async (title, { commit, trigger = "deploy" }, writes) => {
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
   * A run's push job, as the workflow runs it: a step for each of the plan's tags, and a step that
   * fails ends the job. It must succeed, or a step must fail saying `refused`. `numberOnly` ends it
   * after the number's step, as a latest step that failed would.
   */
  const push = async (title, { commit, built }, planned, { refused, numberOnly = false } = {}) => {
    const said = [];
    for (const tag of numberOnly ? planned.tags.filter((tag) => tag !== "latest") : planned.tags) {
      const pushed = await publish([
        ...["push", "--repository", repository, "--commit", commit],
        ...["--release", planned.release, "--tags", tag, "--image", built.tarball]
      ]);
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
  /** A whole run: plan, push when the plan writes anything, then the registry must hold `holds`. */
  const publishRun = async (title, inputs, { writes, holds, refused }) => {
    const planned = await plan(title, inputs, writes);
    const pushed = writes.length === 0 ? "" : await push(title, inputs, planned, { refused });
    same(tags(repository), holds, `${title}: the registry's tags`);
    say(`${title}: ${planned.why}${pushed === "" ? "" : ` ${pushed}`}`);
  };
  const at = (id, { key = true, labelled = id, of } = {}) => {
    const commit = carrying(id);
    return { commit, built: image(of ?? commit, labelled, { key }) };
  };

  const a52 = at(52);
  await publishRun("a deploy before anything is published", a52, { writes: [], holds: {} });
  let holds = { "0.52.0": a52.built.digest, latest: a52.built.digest };
  await publishRun(
    "the first publish, started by hand",
    { ...a52, trigger: "hand" },
    { writes: ["0.52.0", "latest"], holds }
  );
  await publishRun("the same release again", a52, { writes: [], holds });
  await publishRun("a deploy with no new release", at(52), { writes: [], holds });
  const c53 = at(53);
  holds = { ...holds, "0.53.0": c53.built.digest, latest: c53.built.digest };
  await publishRun("a new release", c53, { writes: ["0.53.0", "latest"], holds });
  await publishRun("a rollback to a published release", a52, { writes: [], holds });
  const d51 = at(51);
  await publishRun("a rollback to a release never published", d51, { writes: [], holds });

  const e54 = carrying(54);
  for (const [title, built, refused] of [
    ["an image without the receiver key", image(e54, 54, { key: false }), "no PATCHY_RECEIVER_KEY"],
    ["an image of another commit", image(c53.commit, 54), `labelled with commit ${c53.commit}`],
    ["an image labelled with another release", image(e54, 55), "labelled as release 0.55.0"]
  ])
    await publishRun(
      title,
      { commit: e54, built },
      { writes: ["0.54.0", "latest"], holds, refused }
    );
  const f54 = at(54);
  holds = { ...holds, "0.54.0": f54.built.digest, latest: f54.built.digest };
  await publishRun("the next deploy that still carries a release whose publish failed", f54, {
    writes: ["0.54.0", "latest"],
    holds
  });

  // Planned, then a newer release is published before this run's push.
  const g55 = at(55);
  const g55Plan = await plan("a run overtaken by a newer release", g55, ["0.55.0", "latest"]);
  const h56 = at(56);
  holds = { ...holds, "0.56.0": h56.built.digest, latest: h56.built.digest };
  await publishRun("the newer release", h56, { writes: ["0.56.0", "latest"], holds });
  const g55Pushed = await push("a run overtaken by a newer release", g55, g55Plan);
  holds = { ...holds, "0.55.0": g55.built.digest };
  same(tags(repository), holds, "a run overtaken by a newer release: the registry's tags");
  say(`a run overtaken by a newer release: ${g55Plan.why} ${g55Pushed}`);

  // 57's run is planned only after 58 was published.
  const j57 = at(57);
  const k58 = at(58);
  holds = { ...holds, "0.58.0": k58.built.digest, latest: k58.built.digest };
  await publishRun("a release after one whose run hasn't planned yet", k58, {
    writes: ["0.58.0", "latest"],
    holds
  });
  await publishRun("a deploy planned after a newer release was published", j57, {
    writes: [],
    holds
  });
  holds = { ...holds, "0.57.0": j57.built.digest };
  await publishRun(
    "a run started by hand for that missed release",
    { ...j57, trigger: "hand" },
    { writes: ["0.57.0"], holds }
  );

  // 59's number step succeeds and its latest step fails, so latest stays at 58. Re-running the
  // failed job runs both steps again with the same plan.
  const l59 = at(59);
  const l59Title = "a run that published its number and failed before latest";
  const l59Plan = await plan(l59Title, l59, ["0.59.0", "latest"]);
  const l59Pushed = await push(l59Title, l59, l59Plan, { numberOnly: true });
  holds = { ...holds, "0.59.0": l59.built.digest };
  same(tags(repository), holds, `${l59Title}: the registry's tags`);
  say(`${l59Title}: ${l59Plan.why} ${l59Pushed}`);
  const l59Rerun = await push("its push re-run", l59, l59Plan);
  holds = { ...holds, latest: l59.built.digest };
  same(tags(repository), holds, "its push re-run: the registry's tags");
  say(`its push re-run: ${l59Rerun}`);

  // Two commits carrying 60, each run started by hand: the first to push writes the number.
  const m60 = at(60);
  const n60 = at(60);
  const m60Plan = await plan(
    "a number another commit's run published meanwhile",
    { ...m60, trigger: "hand" },
    ["0.60.0", "latest"]
  );
  holds = { ...holds, "0.60.0": n60.built.digest, latest: n60.built.digest };
  await publishRun(
    "the other commit's run",
    { ...n60, trigger: "hand" },
    {
      writes: ["0.60.0", "latest"],
      holds
    }
  );
  const m60Pushed = await push("a number another commit's run published meanwhile", m60, m60Plan);
  same(tags(repository), holds, "a number another commit's run published meanwhile: the tags");
  say(`a number another commit's run published meanwhile: ${m60Plan.why} ${m60Pushed}`);

  // 61's number step succeeds and its latest step fails; then a run by hand for 51, and, its
  // archive gone, a run started by hand for 61 finishes it.
  const p61 = at(61);
  const p61Plan = await plan("another run that failed before latest", p61, ["0.61.0", "latest"]);
  await push("another run that failed before latest", p61, p61Plan, { numberOnly: true });
  holds = { ...holds, "0.61.0": p61.built.digest, "0.51.0": d51.built.digest };
  await publishRun(
    "a run by hand for an old release while latest lags behind a newer one",
    { ...d51, trigger: "hand" },
    { writes: ["0.51.0"], holds }
  );
  holds = { ...holds, latest: p61.built.digest };
  await publishRun(
    "a run started by hand for the newer release",
    { ...p61, trigger: "hand" },
    { writes: ["latest"], holds }
  );
  say("passed");
} catch (error) {
  failure = error;
} finally {
  try {
    run("docker", ["rm", "--force", "--volumes", container]);
  } catch (error) {
    if (!/No such container/.test(String(error.stderr))) {
      console.error(`Removing ${container} failed: ${error.stderr ?? error}`);
      failure ??= error;
    }
  }
  rmSync(scratch, { recursive: true, force: true });
}
if (failure !== undefined) throw failure;
