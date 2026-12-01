import * as Schema from "effect/Schema";

/** Refusal reasons owned by Patchy, shared by integration doors and Runtime. */
export const integrationAccessReasons = [
  "read_only_action",
  "read_only_connection",
  "connection_paused",
  "connection_removed",
  "owner_cannot_use"
] as const;
export const IntegrationAccessReason = Schema.Literals(integrationAccessReasons);
export type IntegrationAccessReason = typeof IntegrationAccessReason.Type;
export const connectionChangedReason = "connection_changed" as const;
