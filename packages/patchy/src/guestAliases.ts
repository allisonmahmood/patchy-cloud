import * as Schema from "effect/Schema";
import { integrationNames } from "./integrationNames.generated.js";
/**
 * What a CLI hands the builder child beside it, never another release's: only `inspect` runs
 * another release's child, and it carries no aliases. Integration connections come with their
 * kind; model roles with theirs.
 */
export const GuestAliases = Schema.Struct({
  sharedStores: Schema.Array(Schema.String),
  integrations: Schema.Record(Schema.String, Schema.Literals(integrationNames)),
  models: Schema.Record(Schema.String, Schema.Literals(["decision", "text"]))
});
export type GuestAliases = typeof GuestAliases.Type;
