import type { DeclarationMetadata } from "@patchy/api";
import type { ConnectionStoreDev, DevDoor, Simulated } from "@patchy/integrations/dev";
import type { Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
export interface FixtureOptions {
  readonly companyId: string;
  readonly userId: string;
  readonly root: string;
  readonly stateDir: string;
}
const none: ReadonlyArray<ConnectionStoreDev.DevConnection> = [];
/** For an integration whose dev calls need no local fixture. */
export const noFixturePaths = (): readonly string[] => [];
/** For an integration that prepares nothing locally before `patchy dev` runs. */
export const noFixtures = () => Effect.succeed({ connections: none, layer: Layer.empty });

type Declared = keyof typeof DeclarationMetadata.Type;

/** `Dev.ts`: what `patchy dev` runs for its connections, and the fixtures it reads first. */
export interface Dev<Name extends Declared> {
  readonly handlers: (
    instance: DevDoor.Instance,
    connections: (typeof DeclarationMetadata.Type)[Name],
    simulated: (write: Simulated) => Effect.Effect<void>
  ) => Effect.Effect<Readonly<Record<string, Runtime.JsonHandler>>, unknown, unknown>;
  readonly fixturePaths: (handle: string) => readonly string[];
  readonly prepare: (
    connections: (typeof DeclarationMetadata.Type)[Name],
    options: FixtureOptions
  ) => Effect.Effect<
    {
      readonly connections: ReadonlyArray<ConnectionStoreDev.DevConnection>;
      readonly layer: Layer.Layer<never, unknown, unknown>;
    },
    unknown,
    unknown
  >;
}

/**
 * A `Dev.ts` as the generated catalog calls it: with every argument, each function keeping its
 * own result. A module declares only the arguments it reads.
 */
export type DevModule<Name extends Declared, Module extends Dev<Name>> = {
  readonly [K in keyof Dev<Name>]: (...args: Parameters<Dev<Name>[K]>) => ReturnType<Module[K]>;
};
