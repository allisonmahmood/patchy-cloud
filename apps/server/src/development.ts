/**
 * The server built as Patchy Cloud's image carries it, run as development: what `start.ts`
 * launches, with production's mail network and model providers, but development's deployment
 * and sign-in, so patch code runs on the machine, the origin may be plain HTTP, files stay on
 * disk and the personas secret selects dev personas. The browser tiers, the packed CLI e2e, the
 * server-image smoke and the rollback rehearsal start this one; no Patchy Cloud host runs it.
 */
import { Deployment } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import { beforePostgres, launch, personasOrClerk } from "./launch.js";

launch({
  deployment: Deployment.layerDevelopment,
  signIn: beforePostgres(personasOrClerk),
  mail: ImapNetwork.layer,
  models: ModelsSource.layer
});
