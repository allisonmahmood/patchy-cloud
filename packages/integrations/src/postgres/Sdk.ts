import type { PostgresDeclaration } from "@patchy/api";
import type { Snapshot } from "@patchy/api/postgres-snapshot";
import { generate as generateClient } from "./Generate.js";
import type * as Facets from "../IntegrationFacets.js";

export const label = "Postgres";
export const skill = "patchy-postgres";
export const generate = (
  declaration: typeof PostgresDeclaration.Type & { readonly description?: string },
  snapshot: typeof Snapshot.Type
) => {
  const output = generateClient(declaration, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: { path: `fixtures/postgres-${declaration.handle}.sql`, contents: output.fixture }
  };
};

export type Facet = Facets.Satisfies<Facets.Sdk, typeof import("./Sdk.js")>;
