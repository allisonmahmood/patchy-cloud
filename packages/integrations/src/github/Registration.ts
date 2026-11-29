import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { stampDetail } from "../ConnectionFields.js";
import * as Schema from "effect/Schema";
import { GithubSnapshot as Snapshot } from "@patchy/api";
import { Display } from "./Connection.js";
import { fields, detailFields } from "../ConnectionFields.js";
export { Display, Snapshot };

export const Connection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("github"),
  display: Display,
  /**
   * When a mint last found the App suspended on the connection's account, from its installation's
   * row, which every connection on it shares; null once a mint or check works again.
   */
  suspendedAt: Schema.NullOr(Schema.String)
});
export const Metadata = Schema.Struct({
  integration: Schema.Literal("github"),
  snapshot: Snapshot
});
/**
 * What the connection points at, the GitHub account the App is installed on: rotate refuses a key for anything else, and a call
 * that waited refuses with connection_changed if it changed. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) => String(display.account.id);

export const SnapshotDetail = Schema.Struct({
  ...detailFields,
  integration: Schema.Literal("github"),
  snapshot: Schema.NullOr(Snapshot)
});

export const discoveryDeadlineId = "integration.deadline" as const;

import type * as ConnectionModule from "./Connection.js";
import type * as Access from "./Access.js";
import type * as Source from "./Source.js";
import type * as Facets from "../IntegrationFacets.js";
export type ConnectionError =
  ConnectionModule.ConnectError | Access.CheckError | Source.UserError | Source.SignInFailed;

export const credentialsReady: (connection: typeof Connection.Type) => Effect.Effect<void> = () =>
  Effect.void;
export const describeDetail = (
  row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
  stamp: { readonly revision: number; readonly takenAt: string } | null
) => stampDetail(row, stamp);

/** Installation suspension belongs to the provider, and is shared across its connections. */
export const columns = (sql: SqlClient.SqlClient): Statement.Fragment => sql`,
 (SELECT to_char(i.suspended_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM github_installations i WHERE connections.integration = 'github'
   AND i.installation_id = (connections.display->>'installationId')::bigint) AS "suspendedAt"`;

/** Preserve this provider's released dev-door refusal wording. */

export type Facet = Facets.Satisfies<
  Facets.Registration<"github">,
  typeof import("./Registration.js")
>;
