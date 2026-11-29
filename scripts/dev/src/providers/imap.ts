import { ImapSource } from "@patchy/integrations";
import type { OfflineConnection, Scenario } from "../scenario.js";
import type { Provider, Saved, Satisfies } from "./types.js";
export const saved = (
  scenario: Scenario,
  connection: OfflineConnection,
  secret: string
): Saved<"imap"> => {
  const { handle } = connection;
  const domain = `${scenario.company.handle}.example`;

  const login = {
    host: connection.host ?? `mail.${domain}`,
    port: 993 as const,
    security: "tls" as const,
    username: `${handle}@${domain}`
  };
  return {
    target: { integration: "imap", display: { ...login, logins: 1 } },
    credentials: ImapSource.credentials({ ...login, password: secret }),
    metadata: {
      integration: "imap",
      snapshot: {
        version: 1,
        ...login,
        capabilities: ["IMAP4rev1", "IDLE", "UIDPLUS"],
        folders: [
          { path: "INBOX", delimiter: "/", specialUse: [], selectable: true },
          { path: "Archive", delimiter: "/", specialUse: ["\\Archive"], selectable: true },
          { path: "Sent", delimiter: "/", specialUse: ["\\Sent"], selectable: true }
        ],
        truncated: false
      }
    }
  };
};

export type Facet = Satisfies<Provider<"imap">, typeof import("./imap.js")>;
