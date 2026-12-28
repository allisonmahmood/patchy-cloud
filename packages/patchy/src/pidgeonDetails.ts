import type { ErrorCode } from "./clientError.js";

/**
 * What code narrowing on a refusal's code alone gets: only Pidgeon and IMAP refuse
 * `idempotency_conflict`, for the same three reasons.
 */
export type Fallback<C extends ErrorCode> = C extends "idempotency_conflict"
  ? {
      /**
       * `mismatch`: the draft's key already went with a different email. `in_progress`:
       * another call is still sending it; send the same draft after `retryAfter`.
       * `unconfirmed`: Pidgeon hasn't said whether it left; the same draft later asks again.
       */
      readonly reason: "mismatch" | "in_progress" | "unconfirmed";
    }
  : never;

/** Pidgeon's refusals that carry its own details, and `never` where the default applies. */
export type Details<C extends ErrorCode> = C extends "idempotency_conflict"
  ? Fallback<C>
  : C extends "source_rate_limited"
    ? {
        /** Which limit: the connection's daily send `budget`, Pidgeon's `requests` rate or `plan`. */
        readonly limit: "budget" | "requests" | "plan";
        /** Pidgeon's own explanation, written to be shown to a person; never on `budget`. */
        readonly message?: string;
      }
    : C extends "access_denied"
      ? {
          /**
           * `exfiltration_blocked`: the email carries text read in another conversation, which can
           * only go back as a reply in that conversation, and nothing was sent.
           */
          readonly reason?: "exfiltration_blocked";
          /** Pidgeon's own explanation, written to be shown to a person. */
          readonly message?: string;
        }
      : C extends "invalid_request"
        ? { readonly field?: string; readonly message?: string }
        : C extends "source_unavailable"
          ? {
              /**
               * Pidgeon said the mail couldn't go, and nothing was sent: the mail service refused it
               * (`send_failed`), was busy (`unavailable`), or the account's storage is full
               * (`storage_full`). Absent when Pidgeon couldn't be reached.
               */
              readonly reason?: "send_failed" | "unavailable" | "storage_full";
              readonly message?: string;
            }
          : never;
