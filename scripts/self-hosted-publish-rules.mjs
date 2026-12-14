// Exercise the real publisher on tiny Docker archives and a disposable loopback registry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parse } from "yaml";
import { deployedRelease, publish, releaseAt, repository } from "./self-hosted-publish.mjs";

const exec = (command, args) =>
  execFileSync(command, args, { encoding: "utf8", timeout: 120_000 }).trim();
const REGISTRY =
  "registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e";
const container = `patchy-publish-${randomBytes(6).toString("hex")}`;
const commit = "a".repeat(40);
const title = `Deploy and publish ${commit}`;
const projectToken = "phc_selfHostedTest";
const bump = (sha) => (sha === commit ? "0.53.0" : "0.52.0");
assert.equal(deployedRelease(title, commit, bump), "0.53.0");
for (const other of [
  "Deploy",
  `Deploy release ${commit}`,
  `Deploy seal ${commit}`,
  title + "0",
  title.replace(commit, "b".repeat(40))
])
  assert.throws(() => deployedRelease(other, commit, bump), /exact main commit/);
assert.throws(() => deployedRelease(title, commit, () => "0.53.0"), /new What's new/);
assert.throws(
  () => deployedRelease(title, commit, (sha) => (sha === commit ? "0.51.0" : "0.52.0")),
  /new What's new/
);
assert.match(releaseAt("HEAD"), /^0\.\d+\.0$/);
assert.match(repository(), /^ghcr\.io\//);

// A malformed bash block once made the failure report itself fail.
const workflow = parse(readFileSync(".github/workflows/publish-self-hosted.yml", "utf8"));
for (const job of Object.values(workflow.jobs))
  for (const step of job.steps)
    if (step.run)
      execFileSync("bash", ["-n"], { input: step.run.replace(/\$\{\{.*?\}\}/g, "value") });

const scratch = mkdtempSync(path.join(tmpdir(), "patchy-publish-"));
const image = (commit, id, { carries = [], token = projectToken } = {}) => {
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
        ...(token ? [`PATCHY_RECEIVER_KEY=${token}`] : []),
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
  exec("tar", [...["--create", "--file", tarball, "--directory", directory], "."]);
  return { tarball, digest: exec("crane", ["digest", "--tarball", tarball]), config };
};
try {
  exec("docker", [
    "run",
    "--detach",
    "--name",
    container,
    "--publish",
    "127.0.0.1::5000",
    REGISTRY
  ]);
  const host = exec("docker", ["port", container, "5000/tcp"]).split("\n")[0];
  const repo = `${host}/patchy-self-hosted`;
  for (let count = 0; count < 60; count++) {
    if (
      await fetch(`http://${host}/v2/`).then(
        (r) => r.ok,
        () => false
      )
    )
      break;
    await sleep(500);
  }
  const first = image(commit, 53);
  const second = image(commit, 55);
  const digest = (tag) => exec("crane", ["digest", `${repo}:${tag}`]);
  const push = (item, version = "0.53.0", sha = commit) =>
    publish(repo, sha, version, item.tarball, projectToken);
  for (const token of ["", "phx_private", undefined])
    assert.throws(
      () => publish(repo, commit, "0.53.0", first.tarball, token),
      /public PostHog project token/
    );
  for (const token of ["", "phc_otherProject"])
    assert.throws(() => push(image(commit, 53, { token })), /expected public project token/);
  const other = "b".repeat(40);
  assert.throws(() => push(first, "0.53.0", other), /does not match/);
  assert.throws(() => push(second), /does not match/);
  assert.throws(
    () => push(image(commit, 53, { carries: ["PATCHY_RECEIVER_KEY=canary"] })),
    /instance settings/
  );
  push(first);
  assert.equal(digest("0.53.0"), first.digest);
  assert.equal(digest("latest"), first.digest);
  push(first);
  assert.throws(() => push(image(other, 53), "0.53.0", other), /another digest/);
  push(second, "0.55.0");
  push(first);
  assert.equal(digest("0.53.0"), first.digest);
  assert.equal(digest("latest"), second.digest);
  console.log(
    "Passed release intent, workflow syntax, immutable tags, retries, release gaps and latest."
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
  exec("docker", ["rm", "--force", "--volumes", container]);
}
