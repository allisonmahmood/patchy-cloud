import type { ErrorCode } from "../../clientError.js";

/**
 * Notion's refusals that carry their own details: names and ids, never a value.
 * Postgres's defaults never apply to them.
 */
export type Details<C extends ErrorCode> = C extends "shape_mismatch"
  ? { readonly property?: string }
  : C extends "too_large"
    ? { readonly property?: string; readonly dataSource?: string }
    : C extends "not_found" | "source_unavailable"
      ? { readonly dataSource?: string }
      : C extends "invalid_request"
        ? { readonly property?: string; readonly knownOptions?: readonly string[] }
        : C extends "unknown_outcome"
          ? { readonly rowId?: string }
          : Readonly<Record<string, unknown>>;
