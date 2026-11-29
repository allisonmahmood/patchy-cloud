import type { NotionDeclaration, NotionSnapshot } from "@patchy/api";
import { generate as generateClient } from "./Generate.js";

export const label = "Notion";
export const skill = "patchy-notion";
export const generate = (
  declaration: typeof NotionDeclaration.Type & { readonly description?: string },
  snapshot: NotionSnapshot
) => {
  const { description, ...declared } = declaration;
  void description;
  const output = generateClient(declared, snapshot);
  return {
    client: output.client,
    context: output.context,
    fixture: undefined
  };
};
