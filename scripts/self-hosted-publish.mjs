// The release run names one commit. There's no deploy history or manual SHA to reconstruct.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const run = (command, ...args) =>
  execFileSync(command, args, { encoding: "utf8", timeout: 300_000 }).trim();

const idOf = (release) => {
  const match = /^0\.([1-9]\d{0,8})\.0$/.exec(release);
  if (!match) throw new Error(`Invalid Patchy release ${release}.`);
  return Number(match[1]);
};

// Read both trees as data. The version used by the CLI and the newest What's new must agree.
export const releaseAt = (commit) => {
  const read = (file) => run("git", "show", `${commit}:${file}`);
  const version = JSON.parse(read("packages/patchy/package.json")).version;
  const newest = /export const releases[^=]*=\s*\[\s*\{\s*id:\s*(\d+),/.exec(
    read("packages/core/src/whatsNew.ts")
  );
  if (Number(newest?.[1]) !== idOf(version))
    throw new Error(`What's new and patchy disagree at ${commit}.`);
  return version;
};

export const deployedRelease = (title, commit, at = releaseAt) => {
  if (!/^[0-9a-f]{40}$/.test(commit) || title !== `Deploy and publish ${commit}`)
    throw new Error("Deploy did not request publication of this exact main commit.");
  const version = at(commit);
  if (idOf(version) <= idOf(at(`${commit}^`)))
    throw new Error("Publishing requires a new What's new release.");
  return version;
};

// Read the stock default, never a developer's .env, PATCHY_IMAGE or Docker credentials.
export const repository = () => {
  const file = readFileSync(new URL("../self-hosted/compose.yaml", import.meta.url), "utf8");
  const name = /image: \$\{PATCHY_IMAGE:-(ghcr\.io\/[a-z0-9_./-]+):latest\}/.exec(file)?.[1];
  if (!name)
    throw new Error("Expected the Compose default to name the GHCR repository's latest image.");
  return name;
};

const crane = (...args) => run("crane", ...args);
const tagsOf = (repo) => {
  const result = spawnSync("crane", ["ls", repo], { encoding: "utf8", timeout: 120_000 });
  if (result.status === 0) return result.stdout.trim().split("\n");
  if (result.status !== null && /\bNAME_UNKNOWN\b/.test(result.stderr)) return [];
  throw new Error(`Cannot list ${repo}: ${result.error ?? result.stderr}`);
};

// The only reporting setting allowed in an official image. The project token is public.
export const receiverSetting = (token) => {
  if (typeof token !== "string" || !/^phc_[A-Za-z0-9_-]+$/.test(token))
    throw new Error(
      "Set SELF_HOSTED_POSTHOG_PROJECT_TOKEN to the dedicated public PostHog project token."
    );
  return `PATCHY_RECEIVER_KEY=${token}`;
};

// Serialized by the workflow. A retry can finish moving latest without ever changing a number.
export const publish = (repo, commit, release, archive, projectToken) => {
  const receiver = receiverSetting(projectToken);
  const id = idOf(release);
  const read = (file) => JSON.parse(run("tar", "-xOf", archive, "--", `./${file}`));
  const images = read("manifest.json");
  if (images.length !== 1) throw new Error("Expected one image in the archive.");
  const { config } = read(images[0].Config);
  if (
    config.Labels["org.opencontainers.image.revision"] !== commit ||
    config.Labels["org.opencontainers.image.version"] !== release ||
    !config.Env.includes(`PATCHY_DEPLOYMENT_REVISION=${commit}`)
  )
    throw new Error("The image does not match the deployed commit and release.");
  // Check the tested archive against the intended receiver again before pushing.
  if (!config.Env.includes(receiver))
    throw new Error("The image lacks the expected public project token.");
  if (
    config.Env.some(
      (pair) =>
        !/^(PATH|BUN_INSTALL_BIN|BUN_RUNTIME_TRANSPILER_CACHE_PATH)=/.test(pair) &&
        ![
          "NODE_ENV=production",
          "PORT=3000",
          `PATCHY_DEPLOYMENT_REVISION=${commit}`,
          receiver
        ].includes(pair)
    )
  )
    throw new Error("Refusing to publish an image with instance settings.");

  const digest = crane("digest", "--tarball", archive);
  const numbered = `${repo}:${release}`;
  const tags = tagsOf(repo);
  if (tags.includes(release)) {
    if (crane("digest", numbered) !== digest)
      throw new Error(`${numbered} already exists with another digest.`);
  } else {
    crane("push", archive, numbered);
    if (crane("digest", numbered) !== digest) throw new Error(`Wrong digest at ${numbered}.`);
  }
  const newer = tags.some((tag) => /^0\.[1-9]\d*\.0$/.test(tag) && idOf(tag) > id);
  if (newer) return `Verified ${numbered}. A newer release exists.`;
  if (tags.includes("latest")) {
    const current = JSON.parse(crane("config", `${repo}:latest`));
    const previous = idOf(current.config.Labels["org.opencontainers.image.version"]);
    if (previous > id) return `Verified ${numbered}. Keeping newer latest.`;
    if (previous === id) {
      if (crane("digest", `${repo}:latest`) !== digest)
        throw new Error("latest has this version with a different digest.");
      return `Verified ${numbered} and latest.`;
    }
  }
  crane("tag", `${repo}@${digest}`, "latest");
  if (crane("digest", `${repo}:latest`) !== digest) throw new Error("Wrong digest at latest.");
  return `Published ${numbered} and latest at ${digest}.`;
};

if (import.meta.main) {
  const [, , command, ...args] = process.argv;
  if (command === "repository") console.log(repository());
  else if (command === "release")
    console.log(deployedRelease(process.env.DEPLOY_TITLE, run("git", "rev-parse", "HEAD")));
  else if (command === "push") console.log(publish(repository(), ...args));
  else throw new Error("Expected repository, release or push.");
}
