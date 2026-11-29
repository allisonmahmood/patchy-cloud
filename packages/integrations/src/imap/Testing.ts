import * as Source from "./Source.js";
import * as Network from "./Network.js";
import * as Layer from "effect/Layer";
/** Its Source over the real network layer, for shared test fixtures. */
export const layer = Source.layer.pipe(Layer.provide(Network.layer));
