import { GithubSnapshot as Snapshot } from "@patchy/api";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { stored } from "../ConnectionFields.js";
import type { CheckError } from "./Access.js";
import { Display, type ConnectError } from "./Connection.js";
import type { SignInFailed, UserError } from "./Source.js";

export type ConnectionError = ConnectError | CheckError | UserError | SignInFailed;
/**
 * The GitHub account the App is installed on. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) => String(display.account.id);
const base = stored({ name: "github", Display, Snapshot, target });
export const registration = {
  ...base,
  Connection: Schema.Struct({
    ...base.Connection.fields,
    /**
     * When a mint last found the App suspended on the connection's account, from its installation's
     * row, which every connection on it shares; null once a mint or check works again.
     */
    suspendedAt: Schema.NullOr(Schema.String)
  }),
  /** Installation suspension belongs to the provider, and is shared across its connections. */
  columns: (sql: SqlClient.SqlClient) => sql`,
 (SELECT to_char(i.suspended_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM github_installations i WHERE connections.integration = 'github'
   AND i.installation_id = (connections.display->>'installationId')::bigint) AS "suspendedAt"`
};
