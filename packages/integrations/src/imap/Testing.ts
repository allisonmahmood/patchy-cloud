import * as Source from "./Source.js";
import * as Network from "./Network.js";
import * as Layer from "effect/Layer";
export const defaultLayer = Source.layer.pipe(Layer.provide(Network.layer));
