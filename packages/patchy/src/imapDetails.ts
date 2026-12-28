import type { ErrorCode } from "./clientError.js";

/**
 * IMAP's refusals that carry their own details: never a subject or search value, and an address
 * only as a mail server's own refusal of an email repeats it.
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
          /** Why a message can't be replied to: use `send` with the address the person means. */
          readonly reason?: "no_sender" | "several_senders" | "own_message" | "unusable_address";
        }
      : C extends "source_unavailable"
        ? {
            /**
             * The requirement an admin's Test would name, when the mailbox stopped meeting one;
             * `refused` when the mail server said no to an email, so nothing was sent.
             */
            readonly reason?: string;
            /** What the mail server said to a refused email. */
            readonly reply?: string;
            /** Whether the same email would be refused again. */
            readonly permanent?: boolean;
          }
        : C extends "idempotency_conflict"
          ? {
              /**
               * Nothing more was sent. `mismatch`: the key already went with a different email.
               * `in_progress`: another call is still sending it; ask again after `retryAfter`.
               * `unconfirmed`: the mail server never said whether it took it, so it may have gone,
               * and this key never sends again.
               */
              readonly reason: "mismatch" | "in_progress" | "unconfirmed";
            }
          : C extends "source_rate_limited"
            ? {
                /** The connection's emails for the day are used up. Absent when reading is limited. */
                readonly limit?: "budget";
              }
            : Readonly<Record<string, unknown>>;
