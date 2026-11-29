import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { stampDetail } from "../ConnectionFields.js";
import * as Schema from "effect/Schema";
import { PostHogSnapshot as Snapshot } from "@patchy/api";
import { Display } from "./Source.js";
import { fields, detailFields } from "../ConnectionFields.js";
export { Display, Snapshot };

export const Connection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("posthog"),
  display: Display
});
export const Metadata = Schema.Struct({
  integration: Schema.Literal("posthog"),
  snapshot: Snapshot
});
/**
 * What the connection points at, the region and project; US and EU project ids overlap: rotate refuses a key for anything else, and a call
 * that waited refuses with connection_changed if it changed. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) => `${display.region}:${display.projectId}`;

export const SnapshotDetail = Schema.Struct({
  ...detailFields,
  integration: Schema.Literal("posthog"),
  snapshot: Schema.NullOr(Snapshot)
});

export const discoveryDeadlineId = "integration.deadline" as const;

import type * as Source from "./Source.js";
import type * as Facets from "../IntegrationFacets.js";
export type ConnectionError = Source.SourceError;

export const credentialsReady: (connection: typeof Connection.Type) => Effect.Effect<void> = () =>
  Effect.void;
export const describeDetail = (
  row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
  stamp: { readonly revision: number; readonly takenAt: string } | null
) => stampDetail(row, stamp);

export const columns: (sql: SqlClient.SqlClient) => Statement.Fragment = (sql) => sql``;

/** Preserve this provider's released dev-door refusal wording. */

export type Facet = Facets.Satisfies<
  Facets.Registration<"posthog">,
  typeof import("./Registration.js")
>;
