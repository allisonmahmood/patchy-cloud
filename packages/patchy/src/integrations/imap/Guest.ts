import { createImapClient } from "../../imap.js";
import type { Guest, Satisfies } from "../../integrationFacets.js";
export const createClient: Guest["createClient"] = (connection, call) =>
  createImapClient(connection, call);

export type Facet = Satisfies<Guest, typeof import("./Guest.js")>;
