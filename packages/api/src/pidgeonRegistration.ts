import { PidgeonSnapshot } from "./pidgeonSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof PidgeonSnapshot = PidgeonSnapshot;
export const declaration = IntegrationSchema.declaration("pidgeon");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = IntegrationSchema.detail("pidgeon", snapshot.fields);
export const metadata = IntegrationSchema.optionalMetadata(declaration, snapshot);

export type Facet = IntegrationSchema.Satisfies<
  IntegrationSchema.Registration<"pidgeon">,
  typeof import("./pidgeonRegistration.js")
>;
