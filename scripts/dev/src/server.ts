/**
 * The dev instance's server entrypoint: the server as `launch.ts` starts it, as development, so
 * patch code runs on this machine and the personas secret selects dev personas, and with
 * mailboxes `pnpm dev up` started on this machine reached on loopback, under the hosts their
 * certificates name. Only the dev runner's supervisor starts this file; no production host runs
 * it, and Patchy Cloud's entrypoint never includes the loopback network.
 *
 * `PATCHY_DEV_MAILBOXES` names the file listing them, which is read again for every session, so
 * a mailbox added to a running instance works at once. A missing file means none.
 *
 * Model calls go to `PATCHY_DEV_MODELS_URL`, the fake model provider the supervisor runs on
 * loopback, and without it nowhere (`devModels.ts`): a dev instance never reaches a real one.
 */
// @effect-diagnostics nodeBuiltinImport:off -- the network seam asks synchronously, once per session.
import { readFileSync } from "node:fs";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Deployment } from "@patchy/core";
import { ImapNetwork } from "@patchy/integrations";
import { beforePostgres, launch, personasOrClerk } from "@patchy/server/launch";
import { devModels } from "./devModels.js";
import { directLoopback } from "./directLoopback.js";

// The runner already starts this with loopback exempt from any proxy. Started by hand it is not,
// so it exempts itself before anything is fetched: a model call reaches the fake, never a proxy.
// oxlint-disable-next-line no-restricted-properties -- sets the exemption Bun's fetch reads; reads nothing.
Object.assign(process.env, directLoopback);

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ImapNetwork.LoopbackServer))
);
const listed = (file: string) => (): ReadonlyArray<ImapNetwork.LoopbackServer> => {
  try {
    return Option.getOrElse(decode(readFileSync(file, "utf8")), () => []);
  } catch {
    return [];
  }
};

launch({
  deployment: Deployment.layerDevelopment,
  signIn: beforePostgres(personasOrClerk),
  mail: Layer.unwrap(
    Effect.map(Config.option(Config.String("PATCHY_DEV_MAILBOXES")), (file) =>
      ImapNetwork.loopback(Option.isSome(file) ? listed(file.value) : () => [])
    )
  ),
  models: devModels
});
