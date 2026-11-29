import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { stampDetail } from "../ConnectionFields.js";
import * as Schema from "effect/Schema";
import { NotionSnapshot as Snapshot } from "@patchy/api";
import { Display } from "./Source.js";
import { fields, detailFields } from "../ConnectionFields.js";
export { Display, Snapshot };

export const Connection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("notion"),
  display: Display
});
export const Metadata = Schema.Struct({
  integration: Schema.Literal("notion"),
  snapshot: Snapshot
});
/**
 * What the connection points at, the workspace; a replacement key may come from another bot in it: rotate refuses a key for anything else, and a call
 * that waited refuses with connection_changed if it changed. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) => display.workspace.id;

export const SnapshotDetail = Schema.Struct({
  ...detailFields,
  integration: Schema.Literal("notion"),
  snapshot: Schema.NullOr(Snapshot)
});

export const discoveryDeadlineId = "notion.discovery.deadline" as const;

import type * as Source from "./Source.js";
import type * as Facets from "../IntegrationFacets.js";
export type ConnectionError = Source.Refusal;

export const credentialsReady: (connection: typeof Connection.Type) => Effect.Effect<void> = () =>
  Effect.void;
export const describeDetail = (
  row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
  stamp: { readonly revision: number; readonly takenAt: string } | null
) => stampDetail(row, stamp);

export const columns: (sql: SqlClient.SqlClient) => Statement.Fragment = (sql) => sql``;

/** Preserve this provider's released dev-door refusal wording. */

export type Facet = Facets.Satisfies<
  Facets.Registration<"notion">,
  typeof import("./Registration.js")
>;
