import type { ErrorCode } from "../../clientError.js";

/**
 * IMAP's refusals that carry their own details: never a subject, address or search value.
 * Postgres's defaults never apply to them.
 */
export type Details<C extends ErrorCode> = C extends "mailbox_reset"
  ? {
      /**
       * The folder whose UIDVALIDITY changed, so refs, cursors and checkpoints from before name
       * other messages now: scan it again from the start.
       */
      readonly folder: string;
    }
  : C extends "not_found"
    ? {
        /** The folder that can't be opened. */
        readonly folder?: string;
        /** The part a staged message doesn't have. Neither, when the message itself is gone. */
        readonly part?: string;
      }
    : C extends "too_large" | "invalid_request"
      ? {
          /** The part a stage named: past the staged-file bound, or a forwarded message. */
          readonly part?: string;
        }
      : C extends "source_unavailable"
        ? {
            /** The requirement an admin's Test would name, when the mailbox stopped meeting one. */
            readonly reason?: string;
          }
        : Readonly<Record<string, unknown>>;
