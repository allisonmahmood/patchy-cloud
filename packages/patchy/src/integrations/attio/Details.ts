import type { ErrorCode } from "../../clientError.js";

/** The object or list an Attio call read, by slug. */
type Where = { readonly object?: string; readonly list?: string };
/** An Attio `shape_mismatch`: what changed in Attio since the snapshot. */
export type ShapeMismatch = Where & {
  readonly attribute?: string;
  /**
   * `missing`, `archived`, `renamed` (to `renamedTo`), `type`, `multiselect`, `targets`: the
   * attribute changed since the snapshot. `target`: a reference names an object by a slug the
   * snapshot doesn't know. `parent`: an entry is on another object's record. `value`: a value
   * didn't read. All but `value` last until an admin refreshes and the patch runs `patchy refresh`.
   */
  readonly reason:
    | "missing"
    | "archived"
    | "renamed"
    | "type"
    | "multiselect"
    | "targets"
    | "target"
    | "parent"
    | "value";
  readonly renamedTo?: string;
};
/** Attio's refusals that carry its own details, never a value the patch supplied, and `never` where the default applies. */
export type Details<C extends ErrorCode> = C extends "invalid_request"
  ? Where & {
      readonly attribute?: string;
      readonly operator?: "eq" | "contains" | "range" | "orderBy" | "parent";
      /**
       * `unknown`: no such object, list or attribute in the snapshot. `unsupported`: the type
       * doesn't take the operator. `value`: a value of the wrong kind. `timestamp`: a date alone
       * where a full ISO time is needed. `bounds`: a range's bounds. `option`: Attio has no active
       * option by that title. `target`, `parent`: name the record as `{ object, id }`. `attio`:
       * Attio refused a value as written. Absent when the arguments didn't fit the wire at all.
       */
      readonly reason?:
        | "unknown"
        | "unsupported"
        | "value"
        | "timestamp"
        | "bounds"
        | "option"
        | "target"
        | "parent"
        | "attio";
    }
  : C extends "access_denied"
    ? {
        /** The read scope the connection's key lacks, such as `record_permission:read`. */
        readonly scope?: string;
      }
    : C extends "source_rate_limited" | "source_unavailable"
      ? Readonly<Record<string, unknown>>
      : C extends "invalid_query"
        ? Where & {
            /** Attio's code for a request Patchy built wrong: Patchy's defect, to report. */
            readonly reason: string;
          }
        : C extends "shape_mismatch"
          ? ShapeMismatch
          : C extends "not_found"
            ? Where
            : never;
