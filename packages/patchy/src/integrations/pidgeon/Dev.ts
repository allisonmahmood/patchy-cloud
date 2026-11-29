import { PidgeonDev } from "@patchy/integrations/dev";
import type { Dev } from "../../integrationDev.js";
import type { Satisfies } from "../../integrationFacets.js";
export const handlers = PidgeonDev.handlers;

export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";

export type Facet = Satisfies<Dev<"pidgeon">, typeof import("./Dev.js")>;
