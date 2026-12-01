/**
 * Where a dev instance's model calls go: the fake provider the supervisor runs on loopback, at
 * `PATCHY_DEV_MODELS_URL`, or nowhere; and an OpenAI-compatible provider's address to the fake's
 * gateway at `PATCHY_DEV_MODELS_GATEWAY`, its name, local port and CA, every other name refused
 * unresolved. Without the address every call refuses at once, nothing sent; an address off
 * loopback, or a gateway that doesn't read, stops the instance. Production's source is never reachable from here, so no setting can
 * send a dev instance's input or key to a real provider.
 */
import { ModelsNetwork, ModelsSource } from "@patchy/integrations";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The fake's gateway as the supervisor writes it; one that doesn't read stops the instance. */
const gatewayConfig = Config.option(
  Config.schema(Schema.fromJsonString(ModelsNetwork.LoopbackGateway), "PATCHY_DEV_MODELS_GATEWAY")
);

export const devModels = Layer.unwrap(
  Effect.gen(function* () {
    const url = yield* Config.option(Config.String("PATCHY_DEV_MODELS_URL"));
    const gateway = yield* gatewayConfig;
    return Option.isSome(url)
      ? ModelsSource.layerAt(url.value, () => (Option.isSome(gateway) ? [gateway.value] : []))
      : ModelsSource.refusing;
  })
);
