import type { ColumnReason, ErrorCode } from "../../clientError.js";

/** PostHog's refusals that carry their own details, and `never` where the default applies. */
export type Details<C extends ErrorCode> = C extends "invalid_query"
  ? { readonly message: string }
  : C extends "shape_mismatch"
    ? {
        readonly column: string;
        readonly reason: ColumnReason;
        /** PostHog's ClickHouse type for the column, when it was the problem. */
        readonly type?: string;
      }
    : never;
