import * as Source from "./Source.js";
import * as Smtp from "./Smtp.js";
import * as Network from "./Network.js";
import * as Layer from "effect/Layer";
/** Its Source and Smtp over the real network layer, for shared test fixtures. */
export const layer = Layer.merge(Source.layer, Smtp.layer).pipe(Layer.provide(Network.layer));
