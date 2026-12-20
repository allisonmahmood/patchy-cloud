// Writes the notes of a release's GitHub release, from which self-hosted instances learn that it
// exists (docs/OPERATIONS.md › Publishing the image, › Updating). The Publish self-hosted image
// workflow's announcing job runs it, with the What's new scripts/whats-new-json.mjs printed for the
// released commit, which it reads as data: bounded, checked field by field, never run.
//
// The notes are this release's changes for a person to read, then its What's new and the releases'
// before it, as far back as fits, for an instance to read: one HTML comment, which GitHub doesn't
// show, holding base64 JSON (`notes`). An instance reads that comment and nothing else of them
// (apps/server/src/UpdateCheck.ts).
//
//   body   --release RELEASE --image IMAGE [--whats-new FILE]
//          Prints the notes. FILE holds what scripts/whats-new-json.mjs printed, or `null` for a
//          commit from before it, whose release then carries no What's new.
//   newer  --release RELEASE [--than TAG]
//          Prints true when RELEASE is newer than TAG's release, or there is no TAG: whether its
//          GitHub release is the repository's latest.
//
// Exits 1, saying why, on anything it refuses.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** Conservative UTF-8 byte budget for the complete GitHub release. */
const GITHUB_LIMIT = 125_000;
/** How much of What's new the notes carry for instances, as JSON bytes, before base64. */
const NOTES_BUDGET = 60_000;
/** The most of scripts/whats-new-json.mjs's output read. */
const INPUT_LIMIT = 8 * 1024 * 1024;

const releasePattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
/** Negative when release `a` is older than `b`, positive when newer, 0 when they are the same. */
export const compareReleases = (a, b) => {
  const [x, y] = [a, b].map((release) => release.split(".").map(Number));
  for (let part = 0; part < 3; part++) if (x[part] !== y[part]) return x[part] - y[part];
  return 0;
};

/**
 * No control characters, and none that reorder the text around them (Unicode's `Bidi_Control`), as
 * an instance requires.
 */
const plain = /^[^\p{Cc}\p{Bidi_Control}]*$/u;
const refuse = (what) => {
  throw new Error(`The What's new to announce is refused: ${what}.`);
};
const text = (value, max, where) => {
  if (typeof value !== "string" || value.length === 0 || value.length > max || !plain.test(value))
    refuse(`${where} isn't text of 1 to ${max} characters without control characters`);
  return value;
};

/**
 * What scripts/whats-new-json.mjs printed for the commit of `release`, checked: every release
 * newest first, the first `release` itself, each change's kind, title, detail and needs. `null`, a
 * commit from before that script, is no What's new. Anything else is refused, naming where.
 */
export const readWhatsNew = (input, release) => {
  if (Buffer.byteLength(input) > INPUT_LIMIT) refuse(`it is over ${INPUT_LIMIT} bytes`);
  let parsed;
  try {
    parsed = JSON.parse(input);
  } catch {
    refuse("it isn't JSON");
  }
  if (parsed === null) return null;
  if (parsed?.release !== release) refuse(`it is for ${parsed?.release}, not ${release}`);
  if (!Array.isArray(parsed.releases) || parsed.releases[0]?.release !== release)
    refuse(`its newest release isn't ${release}`);
  return parsed.releases.map((entry, index) => {
    const where = `release ${index + 1}`;
    if (typeof entry?.release !== "string" || !releasePattern.test(entry.release))
      refuse(`${where} has no release number`);
    if (index > 0 && compareReleases(entry.release, parsed.releases[index - 1].release) >= 0)
      refuse(`${where}, ${entry.release}, isn't older than the one before it`);
    if (typeof entry.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date))
      refuse(`${where} has no date`);
    if (!Array.isArray(entry.changes) || entry.changes.length > 100)
      refuse(`${where} has no list of changes`);
    return {
      release: entry.release,
      date: entry.date,
      changes: entry.changes.map((change, n) => {
        const at = `${entry.release}'s change ${n + 1}`;
        if (!["New", "Improved", "Fixed"].includes(change?.kind)) refuse(`${at} has no kind`);
        if (
          !Array.isArray(change.needs) ||
          change.needs.length > 16 ||
          !change.needs.every((need) => typeof need === "string" && /^[A-Za-z]{1,64}$/.test(need))
        )
          refuse(`${at} has needs that aren't names`);
        return {
          kind: change.kind,
          title: text(change.title, 300, `${at}'s title`),
          detail: text(change.detail, 3000, `${at}'s detail`),
          needs: change.needs
        };
      })
    };
  });
};

/**
 * What an instance reads in the notes: `release`, its What's new and the releases' before it,
 * newest first, as many as fit in `NOTES_BUDGET`, and `after`, the newest release left out, below
 * which nothing is listed. A release with no changes is left out without ending the list.
 */
export const notes = (release, releases) => {
  const changes = releases.filter((entry) => entry.changes.length > 0);
  const listed = [];
  let bytes = 0;
  for (const [index, entry] of changes.entries()) {
    // Count the actual first omitted release number, including when it gains a digit.
    const after = changes[index + 1]?.release ?? "0.0.0";
    const envelope = JSON.stringify({ release, after, releases: [] });
    bytes += Buffer.byteLength(JSON.stringify(entry)) + (index === 0 ? 0 : 1);
    if (bytes + Buffer.byteLength(envelope) > NOTES_BUDGET || index === 1000) break;
    listed.push(entry);
  }
  const after = changes[listed.length]?.release ?? "0.0.0";
  // A marker with after === release would invalidate even the version for existing readers.
  return after === release ? null : { release, after, releases: listed };
};

/** Text a person reads in Markdown, with nothing GitHub would take for HTML. */
const escaped = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * The notes of `release`'s GitHub release: its image, how an instance takes it, and its own
 * changes, then the comment instances read (`notes`). `releases` is `readWhatsNew`'s answer.
 */
export const body = ({ release, image, releases }) => {
  const own = releases?.[0]?.changes ?? [];
  const data = releases === null ? null : notes(release, releases);
  const marker =
    data === null
      ? ""
      : `\n<!-- patchy-whats-new:1 ${Buffer.from(JSON.stringify(data)).toString("base64")} -->\n`;
  let written = `**Self-hosted public beta.** [Install Patchy ${release}](https://github.com/allisonmahmood/patchy-cloud/blob/v${release}/docs/SELF_HOSTING.md) with \`${escaped(image)}\`. To update an existing instance, run \`sh update.sh\` beside its \`compose.yaml\`.\n\n`;
  if (own.length === 0) written += "This release has no changes to tell.\n";
  const more = "See What’s new in Patchy after updating for the remaining changes.\n";
  let remaining = GITHUB_LIMIT - Buffer.byteLength(written + marker);
  for (const [index, { kind, title, detail }] of own.entries()) {
    const line = `- **${kind}: ${escaped(title).replaceAll("*", "\\*")}** ${escaped(detail)}\n`;
    remaining -= Buffer.byteLength(line);
    if (remaining < (index === own.length - 1 ? 0 : Buffer.byteLength(more))) {
      written += more;
      break;
    }
    written += line;
  }
  return written + marker;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        release: { type: "string" },
        image: { type: "string" },
        "whats-new": { type: "string" },
        than: { type: "string" }
      }
    });
    const [command] = positionals;
    if (values.release === undefined || !releasePattern.test(values.release))
      throw new Error("--release is a release such as 0.52.0.");
    if (command === "body" && positionals.length === 1) {
      if (values.image === undefined) throw new Error("body needs --image.");
      const releases =
        values["whats-new"] === undefined
          ? null
          : readWhatsNew(readFileSync(values["whats-new"], "utf8"), values.release);
      process.stdout.write(body({ release: values.release, image: values.image, releases }));
    } else if (command === "newer" && positionals.length === 1) {
      const than = values.than === undefined || values.than === "" ? undefined : values.than;
      const current = than === undefined ? undefined : /^v(.*)$/.exec(than)?.[1];
      if (than !== undefined && (current === undefined || !releasePattern.test(current)))
        throw new Error(`--than is a release's tag such as v0.52.0, not ${than}.`);
      console.log(String(current === undefined || compareReleases(values.release, current) > 0));
    } else
      throw new Error(
        "Usage: node scripts/self-hosted-release-notes.mjs body|newer --release RELEASE ..."
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
