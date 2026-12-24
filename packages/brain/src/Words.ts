/** What the Brain does to words, with no database: cleaning them, changing them, telling a change. */

/**
 * Characters a person never sees but an agent reads: control characters other than tab and line
 * feed, zero-width and direction marks, soft hyphens, and the tag and variation characters that
 * can spell out hidden text. A zero-width joiner stays, since emoji and some scripts need it.
 */
const HIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e0fff}]/gu;

/** Text as a note keeps it: one kind of line break, and nothing hidden. */
export const clean = (text: string) =>
  text.replace(/\r\n?|[\u2028\u2029]/gu, "\n").replace(HIDDEN, "");

/** Characters as Postgres counts them. */
export const lengthOf = (text: string) => [...text].length;

/** Exact words and what they become. With no `old`, `new` goes at the end as its own paragraph. */
export interface Edit {
  readonly old?: string;
  readonly new: string;
}

/** How often words stand in a text, places that overlap counted each: twice for "ana" in "banana". */
const timesIn = (text: string, words: string) => {
  let times = 0;
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) times++;
  return times;
};

/**
 * The text with each edit made in turn, or the first edit whose words aren't there exactly once:
 * how many times they are by then, and how many they were before the call's other edits.
 */
export const edit = (
  text: string,
  edits: ReadonlyArray<Edit>
):
  | { readonly text: string }
  | { readonly old: string; readonly times: number; readonly before: number } => {
  let edited = text;
  for (const { old = "", new: becomes } of edits) {
    if (old === "") {
      edited = `${edited.trimEnd()}\n\n${becomes}`;
      continue;
    }
    const times = timesIn(edited, old);
    if (times !== 1) return { old, times, before: timesIn(text, old) };
    edited = edited.replace(old, () => becomes);
  }
  return { text: edited };
};

/** How many characters two texts share from the start, or from the end. */
const shared = (a: string, b: string, end = false) => {
  const most = Math.min(a.length, b.length);
  let count = 0;
  while (
    count < most &&
    (end ? a.at(-1 - count) === b.at(-1 - count) : a.charAt(count) === b.charAt(count))
  )
    count++;
  return count;
};

/** The words that differ between two texts, as whole sentences or lines. */
export const difference = (before: string, after: string) => {
  // Back from the first difference to the start of its sentence or line.
  const head = before.slice(0, shared(before, after));
  const start = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(". ") + 1, 0);
  const was = before.slice(start);
  const now = after.slice(start);
  // On from the last difference to the end of its own.
  const tail = was.slice(was.length - shared(was, now, true));
  const next = tail.search(/\n|(?<=\.) /u);
  const kept = next === -1 ? 0 : tail.length - next;
  return {
    was: was.slice(0, was.length - kept).trim(),
    now: now.slice(0, now.length - kept).trim()
  };
};
