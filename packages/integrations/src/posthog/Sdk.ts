import type { PostHogDeclaration, PostHogSnapshot } from "@patchy/api";
import { generate as generateClient } from "./Generate.js";
import type * as Facets from "../IntegrationFacets.js";

export const label = "PostHog";
export const skill = "patchy-posthog";
export const generate = (
  declaration: typeof PostHogDeclaration.Type & { readonly description?: string },
  snapshot: PostHogSnapshot
) => {
  const output = generateClient(declaration, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: undefined
  };
};

export type Facet = Facets.Satisfies<Facets.Sdk, typeof import("./Sdk.js")>;
