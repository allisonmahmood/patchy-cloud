/** Failures shared by every integration operation, independent of its source. */
export const integrationBoundaryCodes = [
  "connection_not_declared",
  "access_denied",
  "invalid_request",
  "timeout",
  "too_large",
  "source_unavailable"
] as const;

/** Every code in the stable runtime wire, including shell-local and future-operation failures. */
export const runtimeCodes = [
  ...integrationBoundaryCodes,
  "table_not_declared",
  "row_not_found",
  "not_found",
  "invalid_row",
  "unique_violation",
  "invalid_cursor",
  "not_additive",
  "relation_unknown",
  "invalid_query",
  "shape_mismatch",
  "session_expired",
  "session_refresh_required",
  "principal_changed",
  "not_available_on_public",
  "shell_outdated",
  "unknown_outcome",
  "rate_limited",
  "too_many_requests",
  "busy",
  "handler_failed",
  "handler_timeout",
  "write_conflict",
  "patch_paused",
  "server_required",
  "tier2_not_public",
  "limit_exceeded",
  "offset_exhausted",
  "source_rate_limited",
  "idempotency_conflict",
  "auth_failed",
  "mailbox_reset",
  // A text call's model reached its maxOutputTokens before it finished, and a model declined to
  // answer a call; every other way a model call refuses reuses a code above.
  "output_truncated",
  "model_refused"
] as const;
