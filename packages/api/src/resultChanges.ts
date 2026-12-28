import type { ResultChanges } from "./runtime.js";
import type * as Schema from "effect/Schema";

type Json = Schema.Json;
type Fields = { readonly [field: string]: Json };

/**
 * The largest result changes are told for or against, in bytes of JSON. It also bounds what a
 * shell keeps for each of its 64 subscriptions, by the length of the text it arrived as.
 */
export const maximumChangedBytes = 1_048_576;

const isList = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
const isFields = (value: Json | undefined): value is Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A result's own lists by field, or under "" when the result is itself a list. A list deeper
 * down is part of the item that holds it.
 */
export const listsOf = (result: Json): ReadonlyMap<string, readonly Json[]> =>
  new Map(
    isList(result)
      ? [["", result]]
      : isFields(result)
        ? Object.entries(result).filter((entry): entry is [string, readonly Json[]] =>
            isList(entry[1])
          )
        : []
  );

/** The result with some of its lists swapped for others, its fields in the same order. */
export const withLists = (result: Json, lists: ReadonlyMap<string, readonly Json[]>): Json =>
  isList(result)
    ? (lists.get("") ?? result)
    : isFields(result) && lists.size > 0
      ? Object.fromEntries(
          Object.entries(result).map(([field, value]) => [field, lists.get(field) ?? value])
        )
      : result;

/**
 * The whole result that `changes` describes, rebuilt from the one they were taken against. It
 * is undefined when they name items `previous` doesn't have, so they were taken against another.
 */
export const applyChanges = (previous: Json, changes: ResultChanges): Json | undefined => {
  const held = listsOf(previous);
  const lists = new Map<string, readonly Json[]>();
  for (const [field, pieces] of Object.entries(changes.lists)) {
    const before = held.get(field) ?? [];
    const items: Json[] = [];
    for (const piece of pieces) {
      if ("items" in piece) {
        for (const item of piece.items) items.push(item);
        continue;
      }
      const [from, count] = piece;
      if (from + count > before.length) return undefined;
      for (let at = from; at < from + count; at++) items.push(before[at]!);
    }
    lists.set(field, items);
  }
  return withLists(changes.result, lists);
};
