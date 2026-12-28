import { listsOf, withLists, type ListPiece, type ResultChanges } from "@patchy/api";
import type * as Schema from "effect/Schema";

/**
 * What the host keeps of a result it sent: digests, never the result. They tell an unchanged
 * result, and which of a later one's list items the tab already has.
 */
export interface SentResult {
  readonly digest: string;
  /** By field, a list's item digests end to end, each `digestLength` long. */
  readonly items: ReadonlyMap<string, string>;
}

/** 132 bits of a SHA-256 in base64, so two different items never pass for the same one. */
const digestLength = 22;
/** A list is matched item by item up to this many, so one result never holds the host up. */
const maximumItems = 5_000;
/** And from this many bytes an item on average: smaller ones cost more to digest than to send. */
const minimumItemBytes = 64;

const encoder = new TextEncoder();

/**
 * Reads a result once: its bytes as JSON, what to keep of it, and what changed since the one
 * sent before it, unless that would save less than half. Items match by content, since a
 * patch's rows need no id, so one that moved is still one the tab has.
 */
export const describeResult = (
  result: Schema.Json,
  previous: SentResult | undefined,
  sha256: (data: string | Uint8Array) => string
): {
  readonly bytes: number;
  readonly sent: SentResult;
  readonly changes: ResultChanges | undefined;
} => {
  let bytes = 0;
  let heldBytes = 0;
  const kept = new Map<string, string>();
  const changed: Record<string, readonly ListPiece[]> = {};
  for (const [field, items] of listsOf(result)) {
    // An object can't take `__proto__` as a field by assignment, so that one stays whole.
    if (items.length > maximumItems || field === "__proto__") continue;
    const encoded = items.map((item) => encoder.encode(JSON.stringify(item)));
    // With the commas between them.
    const listBytes = encoded.reduce((sum, json) => sum + json.byteLength + 1, -1);
    if (listBytes < items.length * minimumItemBytes) continue;
    bytes += listBytes;
    const before = previous?.items.get(field) ?? "";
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
      heldBytes += json.byteLength;
      added = undefined;
      if (run !== undefined && run[0] + run[1] === at) run[1]++;
      else pieces.push((run = [at, 1]));
    }
    kept.set(field, digests.join(""));
    changed[field] = pieces;
  }
  const rest = withLists(result, new Map([...kept.keys()].map((field) => [field, []])));
  const restJson = JSON.stringify(rest);
  bytes += encoder.encode(restJson).byteLength;
  return {
    bytes,
    sent: { digest: sha256(restJson + JSON.stringify([...kept])), items: kept },
    changes: heldBytes * 2 < bytes ? undefined : { result: rest, lists: changed }
  };
};
