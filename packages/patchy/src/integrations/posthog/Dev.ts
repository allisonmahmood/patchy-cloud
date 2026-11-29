import { posthogWire } from "@patchy/api";
import { readHandlers, PostHogOperations, type DevDoor } from "@patchy/integrations/dev";
import type { Dev } from "../../integrationDev.js";
import type { Satisfies } from "../../integrationFacets.js";
export const handlers = (instance: DevDoor.Instance) =>
  readHandlers(posthogWire, {
    instance,
    notDeclared: () => new PostHogOperations.ConnectionNotDeclared({})
  });
export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";

export type Facet = Satisfies<Dev<"posthog">, typeof import("./Dev.js")>;
