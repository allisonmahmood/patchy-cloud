import { NotionSnapshot } from "./notionSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof NotionSnapshot = NotionSnapshot;
export const declaration = IntegrationSchema.declaration("notion");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = IntegrationSchema.detail("notion", snapshot.fields);
export const metadata = IntegrationSchema.optionalMetadata(declaration, snapshot);

export type Facet = IntegrationSchema.Satisfies<
  IntegrationSchema.Registration<"notion">,
  typeof import("./notionRegistration.js")
>;
