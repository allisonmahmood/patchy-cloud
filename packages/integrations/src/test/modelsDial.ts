/**
 * Run as its own process by `models/Network.test.ts`, with every proxy variable set from its
 * start and, on Node, `NODE_USE_ENV_PROXY=1`, which Node reads only as a process starts, or with
 * `NODE_TLS_REJECT_UNAUTHORIZED=0`: one request through the pinned dial to the gateway
 * `DIAL_GATEWAY` names, printing its status, or exiting 1 with every error code its failure holds.
 */
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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

/** Every `code` on a failure, its causes and theirs, as Node and Bun name a TLS or socket failure. */
const codesOf = (value: unknown, seen = new Set<unknown>()): ReadonlyArray<string> => {
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  return [
    ...("code" in value && typeof value.code === "string" ? [value.code] : []),
    ...Object.getOwnPropertyNames(value).flatMap((name) => codesOf(Reflect.get(value, name), seen))
  ];
};

void Effect.runPromiseExit(dialled).then((exit) => {
  if (Exit.isSuccess(exit)) return void process.stdout.write(`status ${exit.value}\n`);
  const error = Cause.squash(exit.cause);
  process.stderr.write(`${String(error)}\ncodes ${codesOf(error).join(" ")}\n`);
  process.exit(1);
});
