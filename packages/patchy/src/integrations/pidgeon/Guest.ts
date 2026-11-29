import { createPidgeonClient } from "../../pidgeon.js";
import type { Guest, Satisfies } from "../../integrationFacets.js";
export const createClient: Guest["createClient"] = (connection, call) =>
  createPidgeonClient(connection, call, "send");

export type Facet = Satisfies<Guest, typeof import("./Guest.js")>;
