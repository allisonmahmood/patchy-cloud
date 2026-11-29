import type { ErrorCode, RelationIdentifier, ColumnReason } from "../../clientError.js";

/** Postgres's refusals that carry their own details, and `never` where the default applies. */
export type Details<C extends ErrorCode> = C extends "invalid_query"
  ? {
      readonly sqlstate: string;
      readonly message: string;
      readonly position?: string;
    }
  : C extends "shape_mismatch"
    ? | { readonly column: string; readonly reason: ColumnReason }
      | { readonly relation: RelationIdentifier; readonly reason: "source_schema_changed" }
    : C extends "relation_unknown"
      ? { readonly relation: RelationIdentifier }
      : C extends "offset_exhausted"
        ? { readonly maxOffset: 10000 }
        : C extends "too_large"
          ? {
              readonly maxRows?: 1000;
              readonly maxItems?: number;
              readonly maxBytes?: number;
            }
          : never;
/**
 * What code narrowing on a refusal's code alone gets of Postgres's: all of its details, which were
 * the client's only ones before other integrations had their own.
 */
export type Fallback<C extends ErrorCode> = Details<C>;
