import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { stampDetail } from "../ConnectionFields.js";
import * as Schema from "effect/Schema";
import { AttioSnapshot as Snapshot } from "@patchy/api";
import { Display } from "./Source.js";
import { fields, detailFields } from "../ConnectionFields.js";
export { Display, Snapshot };

export const Connection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("attio"),
  display: Display
});
export const Metadata = Schema.Struct({ integration: Schema.Literal("attio"), snapshot: Snapshot });
export const sameTarget = (current: typeof Display.Type, next: typeof Display.Type) =>
  next.workspace.id === current.workspace.id;

export const SnapshotDetail = Schema.Struct({
  ...detailFields,
  integration: Schema.Literal("attio"),
  snapshot: Schema.NullOr(Snapshot)
});

export const discoveryDeadlineId = "attio.discovery.deadline" as const;

import type * as Source from "./Source.js";
export type ConnectionError = Source.InspectError | Source.OtherWorkspace;

export const credentialsReady: (connection: typeof Connection.Type) => Effect.Effect<void> = () =>
  Effect.void;
export const describeDetail = (
  row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
  stamp: { readonly revision: number; readonly takenAt: string } | null
) => stampDetail(row, stamp);

export const columns: (sql: SqlClient.SqlClient) => Statement.Fragment = (sql) => sql``;

/** Preserve this provider's released dev-door refusal wording. */
export const devSharedAccess = true;
