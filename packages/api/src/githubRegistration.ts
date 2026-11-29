import { GithubSnapshot } from "./githubSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof GithubSnapshot = GithubSnapshot;
export const declaration = IntegrationSchema.declaration("github");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = IntegrationSchema.detail("github", snapshot.fields);
export const metadata = IntegrationSchema.optionalMetadata(declaration, snapshot);

export type Facet = IntegrationSchema.Satisfies<
  IntegrationSchema.Registration<"github">,
  typeof import("./githubRegistration.js")
>;
