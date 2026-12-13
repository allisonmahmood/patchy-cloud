/**
 * Patchy Cloud's entrypoint, which every one of its hosts runs: the server as `launch.ts` starts
 * it, as Patchy Cloud's deployment, with Clerk signing people in, production's mail network,
 * which reaches public addresses only, and each model provider at its own address, Bedrock's in
 * the region its admin chose.
 * Development has its own entrypoints, `development.ts` and the dev runner's, for running patch
 * code on the machine, dev personas, and the dev runner's loopback mailboxes and fake model
 * provider; this one never includes them.
 */
import { Deployment } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import { beforePostgres, clerk, launch } from "./launch.js";

launch({
  deployment: Deployment.layerPatchyCloud,
  signIn: beforePostgres(clerk),
  mail: ImapNetwork.layer,
  models: ModelsSource.layer
});
