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
/** Past this many items a list is mostly small values, dearer to digest one by one than to send. */
const maximumItems = 5_000;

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
  const lists = new Map(
    // An object can't take `__proto__` as a field by assignment, so that one stays whole.
    [...listsOf(result)].filter(
      ([field, items]) => items.length <= maximumItems && field !== "__proto__"
    )
  );
  const rest = withLists(result, new Map([...lists.keys()].map((field) => [field, []])));
  const restJson = JSON.stringify(rest);
  let bytes = encoder.encode(restJson).byteLength;
  let heldBytes = 0;
  const kept = new Map<string, string>();
  const changed: Record<string, readonly ListPiece[]> = {};
  for (const [field, items] of lists) {
    const before = previous?.items.get(field) ?? "";
    const held = new Map<string, number>();
    for (let at = 0; at * digestLength < before.length; at++)
      held.set(before.slice(at * digestLength, (at + 1) * digestLength), at);
    const digests: string[] = [];
    const pieces: ListPiece[] = [];
    let run: [from: number, count: number] | undefined;
    let added: Schema.Json[] | undefined;
    for (const item of items) {
      const json = encoder.encode(JSON.stringify(item));
      // With the comma after it, which the last one doesn't have.
      const size = json.byteLength + (digests.length + 1 < items.length ? 1 : 0);
      const digest = sha256(json).slice(0, digestLength);
      const at = held.get(digest);
      bytes += size;
      digests.push(digest);
      if (at === undefined) {
        run = undefined;
        if (added === undefined) pieces.push({ items: (added = []) });
        added.push(item);
        continue;
      }
      heldBytes += size;
      added = undefined;
      if (run !== undefined && run[0] + run[1] === at) run[1]++;
      else pieces.push((run = [at, 1]));
    }
    kept.set(field, digests.join(""));
    changed[field] = pieces;
  }
  return {
    bytes,
    sent: { digest: sha256(restJson + JSON.stringify([...kept])), items: kept },
    changes: heldBytes * 2 < bytes ? undefined : { result: rest, lists: changed }
  };
};
