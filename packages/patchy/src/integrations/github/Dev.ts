import { githubWire } from "@patchy/api";
import { readHandlers, GithubOperations, type DevDoor } from "@patchy/integrations/dev";
import type { Dev } from "../../integrationDev.js";
import type { Satisfies } from "../../integrationFacets.js";
export const handlers = (instance: DevDoor.Instance) =>
  readHandlers(githubWire, {
    instance,
    notDeclared: () => new GithubOperations.ConnectionNotDeclared({})
  });
export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";

export type Facet = Satisfies<Dev<"github">, typeof import("./Dev.js")>;
