import type { GithubDeclaration, GithubSnapshot } from "@patchy/api";
import { generate as generateClient } from "./Generate.js";
import type * as Facets from "../IntegrationFacets.js";

export const label = "GitHub";
export const skill = "patchy-github";
export const generate = (
  declaration: typeof GithubDeclaration.Type & { readonly description?: string },
  snapshot: GithubSnapshot
) => {
  const output = generateClient(declaration, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: undefined
  };
};

export type Facet = Facets.Satisfies<Facets.Sdk, typeof import("./Sdk.js")>;
