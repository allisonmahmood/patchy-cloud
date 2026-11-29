import { attioWire, type DeclarationMetadata } from "@patchy/api";
import {
  readHandlers,
  AttioOperations,
  type DevDoor,
  type Simulated
} from "@patchy/integrations/dev";
import type * as Effect from "effect/Effect";
export const handlers = (
  instance: DevDoor.Instance,
  connections: (typeof DeclarationMetadata.Type)["attio"],
  simulated: (write: Simulated) => Effect.Effect<void>
) => {
  void connections;
  void simulated;
  return readHandlers(attioWire, {
    instance,
    notDeclared: () => new AttioOperations.ConnectionNotDeclared({})
  });
};
export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";
