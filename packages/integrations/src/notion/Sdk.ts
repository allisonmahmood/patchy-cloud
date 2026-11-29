import type { NotionDeclaration, NotionSnapshot } from "@patchy/api";
import { generate as generateClient } from "./Generate.js";
import type * as Facets from "../IntegrationFacets.js";

export const label = "Notion";
export const skill = "patchy-notion";
export const generate = (
  declaration: typeof NotionDeclaration.Type & { readonly description?: string },
  snapshot: NotionSnapshot
) => {
  const output = generateClient(declaration, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: undefined
  };
};

export type Facet = Facets.Satisfies<Facets.Sdk, typeof import("./Sdk.js")>;
