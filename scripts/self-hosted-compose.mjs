// What scripts/self-hosted-smoke.mjs and scripts/self-hosted-journey.mjs share about the compose
// projects they make: finding what one left behind, and taking it down.
import { setTimeout as sleep } from "node:timers/promises";

const kinds = [
  { name: "containers", list: ["ps", "--all"], format: "{{.Names}}" },
  { name: "volumes", list: ["volume", "ls"], format: "{{.Name}}" },
  { name: "networks", list: ["network", "ls"], format: "{{.Name}}" }
];

/**
 * What compose labels as `project`, through `docker(args)`: "" when nothing is, otherwise the
 * containers, volumes and networks by name.
 */
export const leftovers = (docker, project) =>
  kinds
    .map(({ name, list, format }) => {
      const names = docker([
        ...list,
        "--filter",
        `label=com.docker.compose.project=${project}`,
        "--format",
        format
      ])
        .split("\n")
        .filter(Boolean);
      return names.length === 0 ? "" : `${name} ${names.join(", ")}`;
    })
    .filter(Boolean)
    .join("; ");

/**
 * Takes `project` down with `down()`, a `compose down --volumes` with a timeout of its own, until a
 * `down` succeeds and nothing carries its label after it. A `down` that fails or times out is tried
 * again, three times in all, even when nothing is left right after it: a call that outlived its
 * timeout, `up`'s or `down`'s, can still be making things. Throws naming what is left.
 */
export const takeDown = async (docker, project, down) => {
  let failure;
  let left;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await sleep(2_000);
    let downed = true;
    try {
      down();
    } catch (error) {
      failure = error;
      downed = false;
    }
    try {
      left = leftovers(docker, project);
      if (left === "" && downed) return;
    } catch (error) {
      failure = error;
      left = undefined;
    }
  }
  const last = failure === undefined ? "" : `; the last failure: ${failure.message ?? failure}`;
  throw new Error(
    left === undefined
      ? `${project} couldn't be listed after three takedowns${last}`
      : left === ""
        ? `${project}'s takedown failed three times, though nothing carries its label now${last}`
        : `${project} still has ${left} after three takedowns${last}`
  );
};
