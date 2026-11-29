import { posthogWire, type DeclarationMetadata } from "@patchy/api";
import {
  readHandlers,
  PostHogOperations,
  type DevDoor,
  type PidgeonDev
} from "@patchy/integrations/dev";
import type * as Effect from "effect/Effect";
export const handlers = (
  instance: DevDoor.Instance,
  connections: (typeof DeclarationMetadata.Type)["posthog"],
  simulated: (write: PidgeonDev.Simulated) => Effect.Effect<void>
) => {
  void connections;
  void simulated;
  return readHandlers(posthogWire, {
    instance,
    notDeclared: () => new PostHogOperations.ConnectionNotDeclared({})
  });
};
export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";
