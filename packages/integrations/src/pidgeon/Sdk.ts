import type { PidgeonDeclaration, PidgeonSnapshot } from "@patchy/api";
import { generate as generateClient } from "./Generate.js";
import type * as Facets from "../IntegrationFacets.js";

export const label = "Pidgeon";
export const skill = "patchy-pidgeon";
export const generate = (
  declaration: typeof PidgeonDeclaration.Type & { readonly description?: string },
  snapshot: PidgeonSnapshot
) => {
  const output = generateClient(declaration, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: undefined
  };
};

export type Facet = Facets.Satisfies<Facets.Sdk, typeof import("./Sdk.js")>;
