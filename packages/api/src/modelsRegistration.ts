import { ModelsSnapshot } from "./modelsSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof ModelsSnapshot = ModelsSnapshot;
/** A company role bound to a provider/model by an admin. Its kind belongs to the
 * snapshot, never the declaration. Stored declarations remain readable with Models off. */
export const declaration = IntegrationSchema.declaration("models");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = IntegrationSchema.detail("models", snapshot.fields);
export const metadata = IntegrationSchema.optionalMetadata(declaration, snapshot);
