import { githubWire, type DeclarationMetadata } from "@patchy/api";
import {
  readHandlers,
  GithubOperations,
  type DevDoor,
  type PidgeonDev
} from "@patchy/integrations/dev";
import type * as Effect from "effect/Effect";
export const handlers = (
  instance: DevDoor.Instance,
  connections: (typeof DeclarationMetadata.Type)["github"],
  simulated: (write: PidgeonDev.Simulated) => Effect.Effect<void>
) => {
  void connections;
  void simulated;
  return readHandlers(githubWire, {
    instance,
    notDeclared: () => new GithubOperations.ConnectionNotDeclared({})
  });
};
export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";
