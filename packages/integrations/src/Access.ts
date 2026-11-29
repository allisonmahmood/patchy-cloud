import { connectionChangedReason, type IntegrationAccessReason } from "@patchy/api";
import * as Schema from "effect/Schema";

type Reason = { readonly reason: IntegrationAccessReason };
const fields = {
  label: Schema.String,
  alias: Schema.String,
  door: Schema.Literals(["published", "dev"])
};
export class ReadOnlyConnection extends Schema.TaggedError<ReadOnlyConnection>()(
  "IntegrationReadOnlyConnection",
  fields
) {
  readonly code = "access_denied" as const;
  readonly status = 403;
  readonly details = { reason: "read_only_connection" } as const satisfies Reason;
  override get message() {
    return this.door === "dev"
      ? `The ${this.label} connection ${this.alias} only reads as of when patchy dev started. If an admin changed it, restart patchy dev.`
      : `The ${this.label} connection ${this.alias} only reads, so this call changed nothing. A company admin can allow writes at /settings/integrations.`;
  }
}
export class ConnectionPaused extends Schema.TaggedError<ConnectionPaused>()(
  "IntegrationConnectionPaused",
  fields
) {
  readonly code = "access_denied" as const;
  readonly status = 403;
  readonly details = { reason: "connection_paused" } as const satisfies Reason;
  override get message() {
    return `The ${this.label} connection ${this.alias} is paused, so this call sent nothing. A company admin can resume it at /settings/integrations.`;
  }
}
export class ConnectionRemoved extends Schema.TaggedError<ConnectionRemoved>()(
  "IntegrationConnectionRemoved",
  fields
) {
  readonly code = "access_denied" as const;
  readonly status = 403;
  readonly details = { reason: "connection_removed" } as const satisfies Reason;
  override get message() {
    return this.door === "dev"
      ? `This patch's ${this.label} connection ${this.alias} no longer exists. Declare another connection and run patchy refresh.`
      : `This patch's ${this.label} connection ${this.alias} no longer exists, so this call sent nothing. The patch's builder can declare another connection and publish again.`;
  }
}
export class OwnerCannotUse extends Schema.TaggedError<OwnerCannotUse>()(
  "IntegrationOwnerCannotUse",
  fields
) {
  readonly code = "access_denied" as const;
  readonly status = 403;
  readonly details = { reason: "owner_cannot_use" } as const satisfies Reason;
  override get message() {
    return this.door === "dev"
      ? `You can no longer use the ${this.label} connection ${this.alias}. A company admin can give you access.`
      : `This patch's owner can no longer use the ${this.label} connection ${this.alias}, so this call sent nothing. The owner or a company admin can fix this.`;
  }
}
export class ConnectionChanged extends Schema.TaggedError<ConnectionChanged>()(
  "IntegrationConnectionChanged",
  fields
) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  readonly details = { reason: connectionChangedReason } as const;
  override get message() {
    return `The ${this.label} connection ${this.alias} changed while this call waited, so this call sent nothing. Try again.`;
  }
}
export const Errors = Schema.Union([
  ReadOnlyConnection,
  ConnectionPaused,
  ConnectionRemoved,
  OwnerCannotUse,
  ConnectionChanged
]);
