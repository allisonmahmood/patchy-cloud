import { createAttioClient } from "../../attio.js";
import type { Guest, Satisfies } from "../../integrationFacets.js";
export const createClient: Guest["createClient"] = (connection, call) =>
  createAttioClient(connection, call);

export type Facet = Satisfies<Guest, typeof import("./Guest.js")>;
