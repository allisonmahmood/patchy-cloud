import { connectionClient } from "../../connectionClient.js";
import type { Guest, Satisfies } from "../../integrationFacets.js";
export const createClient: Guest["createClient"] = (connection, call, invalidRequest) =>
  connectionClient(call, connection, invalidRequest);

export type Facet = Satisfies<Guest, typeof import("./Guest.js")>;
