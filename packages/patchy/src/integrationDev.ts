import type { ConnectionStoreDev } from "@patchy/integrations/dev";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
export interface FixtureOptions {
  readonly companyId: string;
  readonly userId: string;
  readonly root: string;
  readonly stateDir: string;
}
export const noFixturePaths = (_handle: string): readonly string[] => {
  void _handle;
  return [];
};
export const noFixtures = (_connections: unknown, _options: FixtureOptions) => {
  void _connections;
  void _options;
  return Effect.succeed({
    connections: [] as ConnectionStoreDev.DevConnection[],
    layer: Layer.empty
  });
};
