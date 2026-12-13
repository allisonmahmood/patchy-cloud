// Prints the What's new of every release this commit carries, newest first, as JSON: the release
// the commit is, and each release's changes with what each needs of a deployment. The Publish
// self-hosted image workflow runs it on the released commit, in a job that can write nothing, and
// hands what it prints to the job that announces the release, which checks it as data
// (scripts/self-hosted-release-notes.mjs). It runs on Node, which strips the types of
// packages/core/src/whatsNew.ts; nothing needs installing first.
//
// Usage: node scripts/whats-new-json.mjs
import { readFileSync } from "node:fs";
import { releases } from "../packages/core/src/whatsNew.ts";

const { version } = JSON.parse(
  readFileSync(new URL("../packages/patchy/package.json", import.meta.url), "utf8")
);

console.log(
  JSON.stringify({
    release: version,
    releases: releases.map(({ id, date, changes }) => ({
      release: `0.${id}.0`,
      date,
      changes: changes.map(({ kind, title, detail, needs = [] }) => ({
        kind,
        title,
        detail,
        needs
      }))
    }))
  })
);
