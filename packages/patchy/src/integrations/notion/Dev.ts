import { NotionOperations } from "@patchy/integrations/dev";
import type { Dev } from "../../integrationDev.js";
import type { Satisfies } from "../../integrationFacets.js";
export const handlers = NotionOperations.devHandlers;

export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";

export type Facet = Satisfies<Dev<"notion">, typeof import("./Dev.js")>;
