import * as Schema from "effect/Schema";
import { integrationNames } from "./integrationNames.generated.js";
/** Private builder protocol: integration membership is keyed, Models retains its role kind. */
export const GuestAliases = Schema.Struct({
  sharedStores: Schema.Array(Schema.String),
  integrations: Schema.Record(Schema.String, Schema.Literals(integrationNames)),
  models: Schema.Record(Schema.String, Schema.Literals(["decision", "text"]))
});
export type GuestAliases = typeof GuestAliases.Type;

const legacyProtocol = Schema.StructWithRest(
  Schema.Struct({
    sharedStores: GuestAliases.fields.sharedStores,
    integrations: Schema.optionalKey(GuestAliases.fields.integrations),
    models: GuestAliases.fields.models
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
);
const decodeProtocol = Schema.decodeUnknownSync(Schema.fromJsonString(legacyProtocol));
const encodeProtocol = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);
/** A release can run another release's builder child while refreshing or publishing. */
export const decodeGuestAliases = (text: string): GuestAliases => {
  const value = decodeProtocol(text);
  return {
    sharedStores: value.sharedStores,
    models: value.models,
    integrations:
      value.integrations ??
      Object.fromEntries(
        integrationNames.flatMap((kind) => {
          const aliases = value[kind];
          return Array.isArray(aliases)
            ? aliases
                .filter((alias): alias is string => typeof alias === "string")
                .map((alias) => [alias, kind])
            : [];
        })
      )
  };
};
export const encodeGuestAliases = (aliases: GuestAliases): string =>
  encodeProtocol({
    ...Object.fromEntries(
      integrationNames.map((kind) => [
        kind,
        Object.entries(aliases.integrations)
          .filter(([, member]) => member === kind)
          .map(([alias]) => alias)
      ])
    ),
    ...aliases
  });
