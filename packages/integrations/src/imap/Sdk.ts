import type { ImapDeclaration, ImapSnapshot } from "@patchy/api";
import { generate as generateClient } from "./Generate.js";

export const label = "Email (IMAP)";
export const skill = "patchy-imap";
export const generate = (
  declaration: typeof ImapDeclaration.Type & { readonly description?: string },
  snapshot: ImapSnapshot
) => {
  const output = generateClient(declaration, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: undefined
  };
};
