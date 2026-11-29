import * as Source from "./Source.js";
import * as Network from "./Network.js";
import * as Layer from "effect/Layer";
import type * as Facets from "../IntegrationFacets.js";
export const defaultLayer = Source.layer.pipe(Layer.provide(Network.layer));

export type Facet = Facets.Satisfies<Facets.Testing, typeof import("./Testing.js")>;
