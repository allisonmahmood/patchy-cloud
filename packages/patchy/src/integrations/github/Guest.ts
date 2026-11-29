import { createGithubClient } from "../../github.js";
import type { Guest, Satisfies } from "../../integrationFacets.js";
export const createClient: Guest["createClient"] = (connection, call) =>
  createGithubClient(connection, call);

export type Facet = Satisfies<Guest, typeof import("./Guest.js")>;
