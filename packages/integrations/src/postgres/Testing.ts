import * as Source from "./Source.js";
import type * as Facets from "../IntegrationFacets.js";
export const defaultLayer = Source.layer;

export type Facet = Facets.Satisfies<Facets.Testing, typeof import("./Testing.js")>;
