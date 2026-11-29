/** Lightweight runtime-code contract; the browser acceptance test checks it against packages/api. */
export const errorCodes = {
  connection_not_declared: true,
  access_denied: true,
  invalid_request: true,
  timeout: true,
  too_large: true,
  source_unavailable: true,
  table_not_declared: true,
  row_not_found: true,
  not_found: true,
  invalid_row: true,
  unique_violation: true,
  invalid_cursor: true,
  not_additive: true,
  relation_unknown: true,
  invalid_query: true,
  shape_mismatch: true,
  session_expired: true,
  session_refresh_required: true,
  principal_changed: true,
  not_available_on_public: true,
  shell_outdated: true,
  unknown_outcome: true,
  rate_limited: true,
  too_many_requests: true,
  busy: true,
  handler_failed: true,
  handler_timeout: true,
  write_conflict: true,
  patch_paused: true,
  server_required: true,
  tier2_not_public: true,
  limit_exceeded: true,
  offset_exhausted: true,
  source_rate_limited: true,
  idempotency_conflict: true,
  auth_failed: true,
  mailbox_reset: true,
  output_truncated: true,
  model_refused: true
} as const;
export type ErrorCode = keyof typeof errorCodes;
export type RelationIdentifier = { readonly schema: string; readonly name: string };
type ColumnReason = "missing" | "duplicate" | "type" | "null" | "value" | "row_width";
/**
 * Details follow the integration an operation belongs to. Postgres's are the default, so code
 * that narrows on the code alone keeps its types; PostHog's, Pidgeon's, Attio's, IMAP's,
 * GitHub's and a model call's need its operation or integration.
 */
type PostHogOperation = `posthog.${string}`;
type PidgeonOperation = `pidgeon.${string}`;
type AttioOperation = `attio.${string}`;
type ImapOperation = `imap.${string}`;
type GithubOperation = `github.${string}`;
/** Pidgeon's refusals that carry its own details. */
type PidgeonDetails<C extends ErrorCode> = C extends "source_rate_limited"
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
        : Readonly<Record<string, unknown>>;
/** The object or list an Attio call read, by slug. */
type AttioWhere = { readonly object?: string; readonly list?: string };
/** Attio's refusals that carry its own details: never a value the patch supplied. */
type AttioDetails<C extends ErrorCode> = C extends "invalid_request"
  ? AttioWhere & {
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
    : Readonly<Record<string, unknown>>;
export type AttioShapeMismatchDetails = AttioWhere & {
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
/** IMAP's refusals that carry their own details: never a subject, address or search value. */
type ImapDetails<C extends ErrorCode> = C extends "mailbox_reset"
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
export type ShapeMismatchDetails<O extends string = string> = O extends AttioOperation
  ? AttioShapeMismatchDetails
  : O extends PostHogOperation
    ? {
        readonly column: string;
        readonly reason: ColumnReason;
        /** PostHog's ClickHouse type for the column, when it was the problem. */
        readonly type?: string;
      }
    : | { readonly column: string; readonly reason: ColumnReason }
      | { readonly relation: RelationIdentifier; readonly reason: "source_schema_changed" };
/** GitHub's refusals that carry their own details: never a branch, an id, code or a log. */
type GithubDetails<C extends ErrorCode> = C extends "not_found"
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
/**
 * A model call's refusals: `sent` says whether Patchy sent the provider a request, absent when a
 * reply was lost and that's unknown; a retry after one that was sent can charge again.
 */
type ModelsDetails = {
  readonly sent?: boolean;
  readonly reason?: string;
  readonly upstreamStatus?: number;
  readonly maxOutputTokens?: number;
  readonly limit?: "requests" | "quota";
  readonly kind?: "decision" | "text";
  readonly path?: string;
};
type ProviderErrorDetails<
  C extends ErrorCode,
  O extends string = string
> = O extends `models.${string}`
  ? ModelsDetails
  : O extends ImapOperation
    ? ImapDetails<C>
    : O extends GithubOperation
      ? GithubDetails<C>
      : C extends "source_rate_limited" | "access_denied" | "invalid_request" | "source_unavailable"
        ? O extends PidgeonOperation
          ? PidgeonDetails<C>
          : O extends AttioOperation
            ? AttioDetails<C>
            : Readonly<Record<string, unknown>>
        : C extends "idempotency_conflict"
          ? {
              /**
               * `mismatch`: the draft's key already went with a different email. `in_progress`:
               * another call is still sending it; send the same draft after `retryAfter`.
               * `unconfirmed`: Pidgeon hasn't said whether it left; the same draft later asks again.
               */
              readonly reason: "mismatch" | "in_progress" | "unconfirmed";
            }
          : C extends "invalid_query"
            ? O extends PostHogOperation
              ? { readonly message: string }
              : O extends AttioOperation
                ? AttioWhere & {
                    /** Attio's code for a request Patchy built wrong: Patchy's defect, to report. */
                    readonly reason: string;
                  }
                : {
                    readonly sqlstate: string;
                    readonly message: string;
                    readonly position?: string;
                  }
            : C extends "shape_mismatch"
              ? ShapeMismatchDetails<O>
              : C extends "not_found"
                ? O extends AttioOperation
                  ? AttioWhere
                  : Readonly<Record<string, unknown>>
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
                      : Readonly<Record<string, unknown>>;

// Keep the packed SDK independent of the host schema graph. The client error tests
// check these literal types against the API wire tables.
type WriteOperation =
  "pidgeon.write" | "notion.create" | "notion.update" | "notion.trash" | "notion.restore";
type IntegrationAccessReason =
  | "read_only_action"
  | "read_only_connection"
  | "connection_paused"
  | "connection_removed"
  | "owner_cannot_use";
type ExistingReason<D> = string extends keyof D
  ? string
  : D extends { readonly reason?: infer Reason }
    ? Reason
    : never;
type SharedDetails<C extends ErrorCode, D> = C extends "access_denied"
  ? Omit<D, "reason"> & { readonly reason?: ExistingReason<D> | IntegrationAccessReason }
  : C extends "source_unavailable"
    ? Omit<D, "reason"> & { readonly reason?: ExistingReason<D> | "connection_changed" }
    : D;

type NotionDetails<C extends ErrorCode> = C extends "shape_mismatch"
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

/**
 * A failed integration write says whether its effect may have happened. Inside the call envelope
 * that includes earlier attempts with the same draft key; a refusal before it, such as a read-only
 * action or an owner who lost access, speaks for this call only.
 */
export type ErrorDetails<
  C extends ErrorCode,
  O extends string = string
> = O extends `models.${string}`
  ? ModelsDetails
  : SharedDetails<C, O extends `notion.${string}` ? NotionDetails<C> : ProviderErrorDetails<C, O>> &
      (O extends WriteOperation
        ? { readonly applied: false | "unknown" }
        : { readonly applied?: false | "unknown" });

export class PatchyError<C extends ErrorCode = ErrorCode, O extends string = string> extends Error {
  override readonly name = "PatchyError";
  readonly source = "patchy";
  readonly scope?: "viewer" | "patch" | "company" | "host";
  readonly limitId?: string;
  readonly value?: number;
  readonly retryAfter?: number;
  /** The runtime operation a call made, such as `posthog.query`, when the call refused. */
  readonly operation?: O;
  /** Present only on an uncertain mutation; retry preserves its key and arguments. */
  declare readonly retry?: C extends "unknown_outcome" ? () => Promise<unknown> : never;
  constructor(
    readonly code: C,
    message: string,
    readonly details: ErrorDetails<C, O>,
    readonly correlationId?: string,
    limit?: Pick<PatchyError<C, O>, "scope" | "limitId" | "value" | "retryAfter" | "operation">
  ) {
    super(message);
    Object.assign(this, limit);
  }
}
export type Errors<C extends ErrorCode, O extends string = string> = {
  [K in C]: PatchyError<K, O>;
}[C];
/** The integrations whose refusals carry their own details. */
type Integration = "postgres" | "posthog" | "pidgeon" | "attio" | "imap" | "github" | "models";
/**
 * An integration or one of its operations. Each names exactly one integration, so the details
 * it narrows to are never a guess.
 */
type From = Integration | `${Integration}.${string}`;
/** An operation, or every operation of the integration it names: `posthog` is `posthog.*`. */
type Operations<F extends From> = F extends `${string}.${string}` ? F : `${F}.${string}`;
/**
 * Narrows to a Patchy refusal, optionally with this code and from an operation such as
 * `posthog.query` or an integration such as `posthog`, whose details it then carries.
 */
export function isPatchyError<C extends ErrorCode, const F extends From>(
  error: unknown,
  code: C,
  from: F
): error is Errors<C, Operations<F>>;
export function isPatchyError<C extends ErrorCode>(error: unknown, code: C): error is Errors<C>;
export function isPatchyError(error: unknown): error is Errors<ErrorCode>;
export function isPatchyError(
  error: unknown,
  code?: ErrorCode,
  from?: string
): error is Errors<ErrorCode> {
  return (
    error instanceof PatchyError &&
    (code === undefined || error.code === code) &&
    (from === undefined ||
      error.operation === from ||
      (error.operation?.startsWith(`${from}.`) ?? false))
  );
}

/**
 * Decode both the runtime failure document and the broker's nested error document, recording
 * the operation that refused: the document's own, which a handler relays, else the call's. An
 * error already decoded keeps the operation it has.
 */
export function decodeError(value: unknown, operation?: string): PatchyError | undefined {
  if (isPatchyError(value)) {
    if (operation !== undefined && value.operation === undefined)
      Object.defineProperty(value, "operation", { value: operation, enumerable: true });
    return value;
  }
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.source !== "patchy" || ("ok" in record && record.ok !== false)) return undefined;
  if (typeof record.code !== "string" || !Object.hasOwn(errorCodes, record.code)) return undefined;
  const message = typeof record.message === "string" ? record.message : record.error;
  if (typeof message !== "string") return undefined;
  const details =
    record.details !== null && typeof record.details === "object" && !Array.isArray(record.details)
      ? (record.details as ErrorDetails<ErrorCode>)
      : {};
  const origin =
    typeof record.operation === "string" && record.operation !== "" ? record.operation : operation;
  return new PatchyError(
    record.code as ErrorCode,
    message,
    details,
    typeof record.correlationId === "string" ? record.correlationId : undefined,
    {
      ...(record.scope === "viewer" ||
      record.scope === "patch" ||
      record.scope === "company" ||
      record.scope === "host"
        ? { scope: record.scope }
        : {}),
      ...(typeof record.limitId === "string" ? { limitId: record.limitId } : {}),
      ...(typeof record.value === "number" && Number.isFinite(record.value)
        ? { value: record.value }
        : {}),
      ...(typeof record.retryAfter === "number" &&
      Number.isFinite(record.retryAfter) &&
      record.retryAfter >= 0
        ? { retryAfter: record.retryAfter }
        : {}),
      ...(origin === undefined ? {} : { operation: origin })
    }
  );
}

// Known refusals, not checked or exhaustive TypeScript throws.
export type BoundaryError = Errors<
  | "access_denied"
  | "invalid_request"
  | "timeout"
  | "too_large"
  | "source_unavailable"
  | "session_expired"
  | "principal_changed"
  | "not_available_on_public"
  | "shell_outdated"
  | "unknown_outcome"
  | "rate_limited"
  | "too_many_requests"
  | "busy"
>;
