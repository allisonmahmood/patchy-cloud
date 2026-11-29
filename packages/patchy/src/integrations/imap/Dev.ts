import { ImapDev, type DevDoor } from "@patchy/integrations/dev";
import { Files } from "@patchy/primitives";
import * as Effect from "effect/Effect";
import type { Dev } from "../../integrationDev.js";
import type { Satisfies } from "../../integrationFacets.js";
export const handlers = Effect.fn("ImapDev.registration")(function* (instance: DevDoor.Instance) {
  return yield* ImapDev.handlers(instance, yield* Files.makeStagingLocal);
});

export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";

export type Facet = Satisfies<Dev<"imap">, typeof import("./Dev.js")>;
