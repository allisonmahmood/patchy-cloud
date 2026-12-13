/**
 * A self-hosted instance's entrypoint, the self-hosted image's command: the server as `launch.ts`
 * starts it, as the self-hosted deployment, with production's mail network and model providers.
 * Patch files and secrets live under the data directory and tier 2 runs in workerd children in this
 * container, under worker limits that follow its memory limit (`SelfHosted.ts`). Postgres is waited
 * for and must be 17 or newer. Nobody can sign in yet: `NoSignIn` stands in until #1739.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Deployment, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Layer from "effect/Layer";
import { launch } from "./launch.js";
import * as NoSignIn from "./NoSignIn.js";
import * as SelfHosted from "./SelfHosted.js";

launch({
  deployment: Deployment.layerSelfHosted,
  signIn: NoSignIn.layer,
  signInPages: NoSignIn.pages,
  mail: ImapNetwork.layer,
  models: ModelsSource.layer,
  settings: SelfHosted.settings().pipe(Layer.provide([NodeServices.layer, NodeCryptography.layer])),
  checkDatabase: SelfHosted.checkDatabase
});
