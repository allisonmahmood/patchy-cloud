import {
  listsOf,
  maximumChangedBytes,
  withLists,
  type ListPiece,
  type ResultChanges
} from "@patchy/api";
import type * as Schema from "effect/Schema";

/**
 * What the host keeps of the lists in a result it sent, to tell which items of a later one the
 * tab already has: by field, a digest of each item, end to end. Never the items themselves.
 */
export type SentLists = ReadonlyMap<string, string>;

/** 132 bits of a SHA-256 in base64, so two different items never pass for the same one. */
const digestLength = 22;
/** A result's lists are matched item by item up to this many in all, so none holds the host up. */
const maximumItems = 5_000;
/** And from this length an item on average: smaller ones cost more to digest than to send. */
const minimumItemLength = 64;

/**
 * Compares a result's lists with those of the one sent before it: what to keep of them, and
 * what changed, unless saying so would save less than half. Items match by content, since a
 * patch's rows need no id, so one that moved is still one the tab has.
 */
export const compareLists = (
  result: Schema.Json,
  /** The result's size as JSON. */
  bytes: number,
  previous: SentLists | undefined,
  sha256: (data: string) => string
): { readonly lists: SentLists; readonly changes: ResultChanges | undefined } => {
  const lists = new Map<string, string>();
  if (bytes > maximumChangedBytes) return { lists, changes: undefined };
  let room = maximumItems;
  let heldLength = 0;
  const changed: Record<string, readonly ListPiece[]> = {};
  for (const [field, items] of listsOf(result)) {
    // An object can't take `__proto__` as a field by assignment, so that one stays whole.
    if (items.length === 0 || items.length > room || field === "__proto__") continue;
    const encoded = items.map((item) => JSON.stringify(item));
    const length = encoded.reduce((sum, json) => sum + json.length, 0);
    if (length < items.length * minimumItemLength) continue;
    room -= items.length;
    const before = previous?.get(field) ?? "";
    // Where the last list had each item, first place last. Each is used once: an item the new
    // list repeats would otherwise reach the patch as one object in two places.
    const held = new Map<string, number[]>();
    for (let at = before.length / digestLength - 1; at >= 0; at--) {
      const digest = before.slice(at * digestLength, (at + 1) * digestLength);
      const places = held.get(digest);
      if (places === undefined) held.set(digest, [at]);
      else places.push(at);
    }
    const digests: string[] = [];
    const pieces: ListPiece[] = [];
    let run: [from: number, count: number] | undefined;
    let added: Schema.Json[] | undefined;
    for (const [index, json] of encoded.entries()) {
      const digest = sha256(json).slice(0, digestLength);
      digests.push(digest);
      const at = held.get(digest)?.pop();
      if (at === undefined) {
        run = undefined;
        if (added === undefined) pieces.push({ items: (added = []) });
        added.push(items[index]!);
        continue;
      }
      heldLength += json.length;
      added = undefined;
      if (run !== undefined && run[0] + run[1] === at) run[1]++;
      else pieces.push((run = [at, 1]));
    }
    lists.set(field, digests.join(""));
    changed[field] = pieces;
  }
  return {
    lists,
    changes:
      heldLength * 2 < bytes
        ? undefined
        : {
            result: withLists(result, new Map([...lists.keys()].map((field) => [field, []]))),
            lists: changed
          }
  };
};
