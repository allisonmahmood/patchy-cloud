/**
 * A self-hosted instance's entrypoint, the self-hosted image's command: the server as `launch.ts`
 * starts it, as the self-hosted deployment, with production's mail network and model providers.
 * People sign in with email and password, and the instance holds their browser sessions itself
 * (`@patchy/auth/password-sign-in`); this is the only module that loads it, and it never loads
 * Clerk. Until its one company exists, start-up prints the link to first-run setup, whose page
 * makes the company and its first admin (`SetupPage.ts`). Invitations aren't sent yet: invite
 * links (#1741) replace the mail that always fails.
 * Patch files and secrets live under the data directory and tier 2 runs in workerd children in this
 * container, under worker limits that follow its memory limit (`SelfHosted.ts`). Postgres is waited
 * for and must be 17 or newer. Once a day it sends Patchy its heartbeat, unless telemetry is off
 * (`Heartbeat.ts`). What people and their agents send to Patchy's team is passed on to it unless
 * requests and feedback are off (`SelfHosted.requestsAndFeedback`).
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { InviteMail } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Heartbeat from "./Heartbeat.js";
import { launch } from "./launch.js";
import * as SelfHosted from "./SelfHosted.js";
import * as SetupPage from "./SetupPage.js";

launch({
  deployment: SelfHosted.deployment,
  signIn: Effect.as(
    PasswordSignIn.settings,
    Layer.merge(SetupPage.layer.pipe(Layer.provide(NodeServices.layer)), InviteMail.layerFailing)
  ),
  mail: ImapNetwork.layer,
  models: ModelsSource.layer,
  settings: SelfHosted.settings().pipe(Layer.provide([NodeServices.layer, NodeCryptography.layer])),
  checkDatabase: SelfHosted.checkDatabase,
  heartbeat: Heartbeat.layer.pipe(
    Layer.provide(SelfHosted.receiver),
    Layer.provide([NodeServices.layer, NodeCryptography.layer])
  ),
  relay: SelfHosted.relay.pipe(Layer.provide([NodeServices.layer, NodeCryptography.layer])),
  firstRun: SetupPage.link.pipe(Layer.provide([NodeServices.layer, NodeCryptography.layer]))
});
