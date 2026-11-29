import * as Schema from "effect/Schema";
import { ImapSnapshot } from "./imapSnapshot.js";
import * as IntegrationSchema from "./integrationSchema.js";

export const snapshot: typeof ImapSnapshot = ImapSnapshot;
export const declaration = IntegrationSchema.declaration("imap");
export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
export const detail = Schema.Struct({
  ...IntegrationSchema.detail("imap", snapshot.fields).fields,
  /** When its mail server refused the password; calls fail auth_failed until it is fixed. */
  paused: Schema.optionalKey(Schema.Struct({ at: Schema.String }))
});
export const metadata = IntegrationSchema.optionalMetadata(declaration, snapshot);

export type Facet = IntegrationSchema.Satisfies<
  IntegrationSchema.Registration<"imap">,
  typeof import("./imapRegistration.js")
>;
