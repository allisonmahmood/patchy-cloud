import { attioWire } from "@patchy/api";
import { readHandlers, AttioOperations, type DevDoor } from "@patchy/integrations/dev";
import type { Dev } from "../../integrationDev.js";
import type { Satisfies } from "../../integrationFacets.js";
export const handlers = (instance: DevDoor.Instance) =>
  readHandlers(attioWire, {
    instance,
    notDeclared: () => new AttioOperations.ConnectionNotDeclared({})
  });
export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";

export type Facet = Satisfies<Dev<"attio">, typeof import("./Dev.js")>;
