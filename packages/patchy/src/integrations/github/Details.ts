import type { ErrorCode } from "../../clientError.js";

/**
 * GitHub's refusals that carry their own details: never a branch, an id, code or a log.
 * Postgres's defaults never apply to them.
 */
export type Details<C extends ErrorCode> = C extends "not_found"
  ? {
      /**
       * What wasn't found. `repository`: it isn't one of the connection's, or GitHub no longer
       * lets the connection read it. `log`: the job's log expired.
       */
      readonly resource:
        "repository" | "workflow" | "run" | "job" | "log" | "commit" | "pull_request";
    }
  : C extends "source_unavailable"
    ? {
        /**
         * Why, when it's the connection's: `suspended` on GitHub by its account, which heals by
         * itself once unsuspended; `uninstalled` or `permissions`, which an admin fixes.
         */
        readonly reason?: string;
      }
    : Readonly<Record<string, unknown>>;
