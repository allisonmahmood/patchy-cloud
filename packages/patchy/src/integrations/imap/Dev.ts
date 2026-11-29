import { type DeclarationMetadata } from "@patchy/api";
import { ImapDev, type DevDoor, type PidgeonDev } from "@patchy/integrations/dev";
import { Files } from "@patchy/primitives";
import * as Effect from "effect/Effect";
export const handlers = Effect.fn("ImapDev.registration")(function* (
  instance: DevDoor.Instance,
  _connections: (typeof DeclarationMetadata.Type)["imap"],
  _simulated: (write: PidgeonDev.Simulated) => Effect.Effect<void>
) {
  void _simulated;
  void _connections;
  return yield* ImapDev.handlers(instance, yield* Files.makeStagingLocal);
});

export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";
