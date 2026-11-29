/**
 * Run as its own process by `models/Network.test.ts`, with every proxy variable set from its
 * start and, on Node, `NODE_USE_ENV_PROXY=1`, which Node reads only as a process starts: one
 * request through the pinned dial to the gateway `DIAL_GATEWAY` names, printing its status.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Network from "../models/Network.js";

const gatewayConfig = Config.schema(Schema.fromJsonString(Network.LoopbackGateway), "DIAL_GATEWAY");

const dialled = Effect.scoped(
  Effect.gen(function* () {
    const gateway = yield* gatewayConfig;
    const admitted = yield* Network.admit(`https://${gateway.host}/v1`);
    const client = yield* Network.client(admitted);
    const response = yield* client.execute(HttpClientRequest.get(`${admitted.base}/ok`));
    return response.status;
  })
).pipe(
  Effect.provide(
    Layer.unwrap(Effect.map(gatewayConfig, (gateway) => Network.loopback(() => [gateway])))
  )
);

Effect.runPromise(dialled).then(
  (status) => void process.stdout.write(`status ${status}\n`),
  (error: unknown) => {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
  }
);
