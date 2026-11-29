import * as Github from "./index.js";
import * as CredentialKeys from "../CredentialKeys.js";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Facets from "../IntegrationFacets.js";
/** A default fixture has no configured App; its keyring is private to those dormant flows. */
export const defaultLayer = Github.layer.pipe(
  Layer.provide(
    CredentialKeys.layerFromKeys(Redacted.make("test:CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk="))
  )
);

export type Facet = Facets.Satisfies<Facets.Testing, typeof import("./Testing.js")>;
