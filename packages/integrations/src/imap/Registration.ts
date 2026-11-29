import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { stampDetail } from "../ConnectionFields.js";
import * as Schema from "effect/Schema";
import { ImapSnapshot as Snapshot } from "@patchy/api";
import { Display } from "./Source.js";
import { fields, detailFields } from "../ConnectionFields.js";
export { Display, Snapshot };

export const Connection = Schema.Struct({
  ...fields,
  integration: Schema.Literal("imap"),
  display: Display
});
export const Metadata = Schema.Struct({ integration: Schema.Literal("imap"), snapshot: Snapshot });
/**
 * What the connection points at, the server, its security and the login: rotate refuses a key for
 * anything else, and a call that waited refuses with connection_changed if it changed. Non-secret
 * fields only, so a login's credentials compare by it too.
 */
export const target = (
  display: Pick<typeof Display.Type, "host" | "port" | "security" | "username">
) => JSON.stringify([display.host, display.port, display.security, display.username]);

export const SnapshotDetail = Schema.Struct({
  ...detailFields,
  integration: Schema.Literal("imap"),
  snapshot: Schema.NullOr(Snapshot),
  display: Display
});

export const discoveryDeadlineId = "imap.test.deadline" as const;

import * as Source from "./Source.js";
import type * as Facets from "../IntegrationFacets.js";
export type ConnectionError = Source.InspectError | Source.ConnectionPaused;

export const credentialsReady = (connection: typeof Connection.Type) =>
  connection.display.paused === undefined
    ? Effect.void
    : Effect.fail(new Source.ConnectionPaused({ at: connection.display.paused.at }));
export const describeDetail = (
  row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
  stamp: { readonly revision: number; readonly takenAt: string } | null
) => {
  const { display, ...imap } = row;
  return {
    ...stampDetail(imap, stamp),
    ...(display.paused === undefined ? {} : { paused: { at: display.paused.at } })
  };
};

export const columns: (sql: SqlClient.SqlClient) => Statement.Fragment = (sql) => sql``;

export type Facet = Facets.Satisfies<
  Facets.Registration<"imap">,
  typeof import("./Registration.js")
>;
