/**
 * A self-hosted instance's entrypoint, the self-hosted image's command: the server as `launch.ts`
 * starts it, as the self-hosted deployment, with production's mail network and model providers.
 * People sign in with email and password, and the instance holds their browser sessions itself
 * (`@patchy/auth/password-sign-in`); this is the only module that loads it, and it never loads
 * Clerk. Until its one company exists, start-up prints the link to first-run setup, whose page
 * makes the company and its first admin (`SetupPage.ts`). Nothing sends invitations or emails:
 * People makes invite links an admin hands over, and the invite page accepts them
 * (`InvitePage.ts`); it makes reset links for lost passwords too, which the reset page uses
 * (`ResetPage.ts`), and `reset-password.ts` makes one in the container for a locked-out admin.
 * Patch files and secrets live under the data directory and tier 2 runs in workerd children in this
 * container, under worker limits that follow its memory limit (`SelfHosted.ts`). Postgres is waited
 * for and must be 17 or newer, and a database a newer release has run is refused before anything
 * migrates (`StartedRelease.ts`). Once a day it sends Patchy its heartbeat, unless telemetry is off
 * (`Heartbeat.ts`). What people and their agents send to Patchy's team is passed on to it unless
 * requests and feedback are off (`SelfHosted.requestsAndFeedback`). Every start names the address
 * people and agents use, and warns when it is plain HTTP away from this computer
 * (`SelfHosted.addressLines`). Once a day it asks GitHub whether a newer release is out, unless the
 * update check is off, and admins' pages offer it as Update available (`UpdateCheck.ts`).
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CURRENT_RELEASE } from "@patchy/api";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { InviteMail } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { ImapNetwork, IntegrationAddresses, ModelsSource } from "@patchy/integrations";
import * as Sql from "@patchy/sql";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Heartbeat from "./Heartbeat.js";
import { launch } from "./launch.js";
import { migrations } from "./migrations.js";
import * as ResetPage from "./ResetPage.js";
import * as SelfHosted from "./SelfHosted.js";
import * as SetupPage from "./SetupPage.js";
import * as StartedRelease from "./StartedRelease.js";
import * as UpdateCheck from "./UpdateCheck.js";

launch({
  deployment: Layer.merge(SelfHosted.deployment, IntegrationAddresses.selfHosted),
  signIn: Effect.as(
    PasswordSignIn.settings,
    // Invitations are links, so no mail goes out: the mail that always fails is never reached.
    Layer.merge(ResetPage.layer.pipe(Layer.provide(NodeServices.layer)), InviteMail.layerFailing)
  ),
  mail: ImapNetwork.layer,
  models: ModelsSource.layer,
  settings: SelfHosted.settings().pipe(Layer.provide([NodeServices.layer, NodeCryptography.layer])),
  // On a pool of its own, closed before the server opens its pool and finds nothing to migrate.
  checkDatabase: SelfHosted.checkDatabase.pipe(
    Effect.andThen(
      StartedRelease.migrate(migrations, CURRENT_RELEASE).pipe(Effect.provide(Sql.layer))
    )
  ),
  heartbeat: Heartbeat.layer.pipe(
    Layer.provide(SelfHosted.receiver),
    Layer.provide([NodeServices.layer, NodeCryptography.layer])
  ),
  relay: SelfHosted.relay.pipe(Layer.provide([NodeServices.layer, NodeCryptography.layer])),
  firstRun: SetupPage.link.pipe(Layer.provide([NodeServices.layer, NodeCryptography.layer])),
  updateCheck: UpdateCheck.shown.pipe(
    Layer.provide(UpdateCheck.layer),
    Layer.provide(NodeServices.layer)
  )
});
