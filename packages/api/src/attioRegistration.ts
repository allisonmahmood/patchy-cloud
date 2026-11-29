import { AttioSnapshot } from "./attioSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof AttioSnapshot = AttioSnapshot;
export const declaration = IntegrationSchema.declaration("attio");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = IntegrationSchema.detail("attio", snapshot.fields);
export const metadata = IntegrationSchema.optionalMetadata(declaration, snapshot);

export type Facet = IntegrationSchema.Satisfies<
  IntegrationSchema.Registration<"attio">,
  typeof import("./attioRegistration.js")
>;
