import { ImapSnapshot as Snapshot } from "@patchy/api";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { stampDetail, stored } from "../ConnectionFields.js";
import { ConnectionPaused, Display, type InspectError } from "./Source.js";

export type ConnectionError = InspectError | ConnectionPaused;
/**
 * The server, its security and the login. Non-secret fields only, so a login's credentials
 * compare by it too.
 */
export const target = (
  display: Pick<typeof Display.Type, "host" | "port" | "security" | "username">
) => JSON.stringify([display.host, display.port, display.security, display.username]);
const base = stored({
  name: "imap",
  Display,
  Snapshot,
  target,
  discoveryDeadlineId: "imap.test.deadline"
});
const SnapshotDetail = Schema.Struct({ ...base.SnapshotDetail.fields, display: Display });
export const registration = {
  ...base,
  SnapshotDetail,
  /** A paused login's calls fail until an admin replaces or tests its password. */
  credentialsReady: (connection: typeof base.Connection.Type) =>
    connection.display.paused === undefined
      ? Effect.void
      : Effect.fail(new ConnectionPaused({ at: connection.display.paused.at })),
  describeDetail: (
    row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
    stamp: { readonly revision: number; readonly takenAt: string } | null
  ) => {
    const { display, ...imap } = row;
    return {
      ...stampDetail(imap, stamp),
      ...(display.paused === undefined ? {} : { paused: { at: display.paused.at } })
    };
  }
};
