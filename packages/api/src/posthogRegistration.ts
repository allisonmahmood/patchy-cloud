import { PostHogSnapshot } from "./posthogSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof PostHogSnapshot = PostHogSnapshot;
export const declaration = IntegrationSchema.declaration("posthog");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = IntegrationSchema.detail("posthog", snapshot.fields);
export const metadata = IntegrationSchema.metadata(declaration, snapshot);

export type Facet = IntegrationSchema.Satisfies<
  IntegrationSchema.Registration<"posthog">,
  typeof import("./posthogRegistration.js")
>;
