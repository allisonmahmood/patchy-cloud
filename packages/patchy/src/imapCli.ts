import type { ConnectionDetail } from "@patchy/api";
import * as Output from "./Output.js";

/** What `patchy list connections` says about a connection, after its shared `lines`. */
export const detailLines = (
  connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "imap" }>,
  lines: string[]
): string[] => {
  // A refused mailbox password matters even while its snapshot is unavailable.
  if (connection.paused !== undefined)
    lines.push(
      `Needs attention since ${connection.paused.at}: its mail server refused the password, so every call fails auth_failed. Ask an administrator to replace the password or test it at /settings/integrations.`
    );
  if (connection.snapshot === null) return [...lines, "Snapshot: unavailable"];
  const snapshot = connection.snapshot;
  return [
    ...lines,
    `Mailbox: ${snapshot.username} at ${snapshot.host}, port ${snapshot.port} (${snapshot.security === "tls" ? "TLS" : "STARTTLS"})`,
    snapshot.sending === undefined
      ? "Patches may: read"
      : `Patches may: read, and send as ${snapshot.sending.name === null ? "" : `${snapshot.sending.name} `}<${snapshot.sending.address}>`,
    `Snapshot revision: ${snapshot.revision}`,
    `Taken at: ${snapshot.takenAt}`,
    `Capabilities: ${snapshot.capabilities.join(" ") || "none"}`,
    "Folders:",
    ...snapshot.folders.map(
      (folder) =>
        `  ${Output.toJson(folder.path)}${folder.specialUse.length === 0 ? "" : ` ${folder.specialUse.join(" ")}`}${folder.selectable ? "" : " holds folders only"}`
    ),
    ...(snapshot.truncated ? ["  …and more the snapshot doesn't keep"] : [])
  ];
};
