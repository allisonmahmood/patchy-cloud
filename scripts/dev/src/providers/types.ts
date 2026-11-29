import type * as Redacted from "effect/Redacted";
import type { ConnectionStore } from "@patchy/integrations";
export interface Saved<I extends ConnectionStore.Metadata["integration"]> {
  readonly target: Extract<ConnectionStore.Target, { readonly integration: I }>;
  readonly credentials: Redacted.Redacted<string>;
  readonly metadata: Extract<ConnectionStore.Metadata, { readonly integration: I }>;
}
