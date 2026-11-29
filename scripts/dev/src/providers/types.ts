import type * as Redacted from "effect/Redacted";
import type { ConnectionStore } from "@patchy/integrations";
import type { OfflineConnection, Scenario } from "../scenario.js";
export interface Saved<I extends ConnectionStore.Metadata["integration"]> {
  readonly target: Extract<ConnectionStore.Target, { readonly integration: I }>;
  readonly credentials: Redacted.Redacted<string>;
  readonly metadata: Extract<ConnectionStore.Metadata, { readonly integration: I }>;
}

/** Checks a provider module against `Provider` in its own file, naming the module unchanged. */
export type Satisfies<Facet, Module extends Facet> = Module;

/** `providers/<name>.ts`: an offline scenario connection as the store would have saved it. */
export interface Provider<I extends ConnectionStore.Metadata["integration"]> {
  readonly saved: (scenario: Scenario, connection: OfflineConnection, secret: string) => Saved<I>;
}
