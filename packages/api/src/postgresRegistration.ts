import { Snapshot } from "./postgresSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof Snapshot = Snapshot;
export const declaration = IntegrationSchema.declaration("postgres");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = IntegrationSchema.detail("postgres", snapshot.fields);
export const metadata = IntegrationSchema.metadata(declaration, snapshot);

export type Facet = IntegrationSchema.Satisfies<
  IntegrationSchema.Registration<"postgres">,
  typeof import("./postgresRegistration.js")
>;
