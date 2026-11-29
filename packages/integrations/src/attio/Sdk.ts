import type { AttioDeclaration, AttioSnapshot } from "@patchy/api";
import { generate as generateClient } from "./Generate.js";
import type * as Facets from "../IntegrationFacets.js";

export const label = "Attio";
export const skill = "patchy-attio";
export const generate = (
  declaration: typeof AttioDeclaration.Type & { readonly description?: string },
  snapshot: AttioSnapshot
) => {
  const output = generateClient(declaration, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: undefined
  };
};

export type Facet = Facets.Satisfies<Facets.Sdk, typeof import("./Sdk.js")>;
