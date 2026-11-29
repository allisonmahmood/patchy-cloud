import { createNotionClient } from "../../notion.js";
import type { Guest, Satisfies } from "../../integrationFacets.js";
export const createClient: Guest["createClient"] = (connection, call) =>
  createNotionClient(connection, call);

export type Facet = Satisfies<Guest, typeof import("./Guest.js")>;
