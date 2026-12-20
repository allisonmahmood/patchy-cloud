/**
 * What the deployment a server runs as allows. Each entrypoint provides one: Patchy Cloud's
 * (`start.ts`), a self-hosted instance's (`selfhost.ts`), or development's (the dev runner, the
 * development entrypoint and the test layers). A site asks the question it needs answered, never
 * which deployment it is in, so another deployment is one more layer here and no change at the
 * sites. What's new's entries name the questions they need answered yes (`WhatsNew.Need`).
 */
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class Deployment extends Context.Service<
  Deployment,
  {
    /** Whether the public origin may be plain HTTP; when not, the server refuses one at start. */
    readonly allowsPlainHttp: boolean;
    /**
     * Whether its pages work at a plain-HTTP address away from loopback, where browsers send no
     * Fetch Metadata: there a script's request shows it comes from one of its pages by naming its
     * principal (`PageRequests` in Auth). When not, only `Sec-Fetch-Site: same-origin` does, as
     * everywhere over HTTPS and on loopback.
     */
    readonly allowsPagesWithoutFetchMetadata: boolean;
    /**
     * Whether patch bytes must go to object storage, never to a local disk the next deploy
     * discards; when they must, the server refuses to start without its settings.
     */
    readonly requiresObjectStorage: boolean;
    /**
     * Whether patch code may run on the server's own machine: the in-process executor, or the
     * fleet's local tasks. When not, it runs only in the ECS fleet's tasks, and without that fleet
     * tier 2 is refused.
     */
    readonly allowsLocalExecution: boolean;
    /** Whether dev personas may sign people in. */
    readonly allowsDevPersonas: boolean;
    /**
     * Whether Clerk may sign people in, and so whether what only Clerk serves exists: its
     * waitlist, beta links, whose invitations it sends, the demo link, which mints its sign-in
     * tokens, and its browser script, `/auth/session.js`.
     */
    readonly allowsClerk: boolean;
    /**
     * Whether what people and their agents tell Patchy reaches Patchy's team. When it doesn't,
     * nothing offers Tell Patchy: not the sidebar, What you sent, Integrations' Ask, Patchy MCP's
     * `tell_patchy` or its instructions, nor the API behind `patchy request` and `patchy
     * feedback`, whose routes refuse and whose release says so.
     */
    readonly reachesPatchysTeam: boolean;
    /**
     * Whether Patchy runs this instance on its own machines: the execution fleet, its capacity and
     * upkeep, and the site that reads its What's new. What's new asks, to leave out its news about
     * what Patchy operates where someone else runs the instance. So do Patchy Cloud's terms, which
     * are the terms of the service Patchy runs: where Patchy doesn't run it, no one is asked to
     * accept them, on any page, and no acceptance is recorded.
     */
    readonly runByPatchy: boolean;
    /**
     * Whether the instance holds many companies, as Patchy Cloud does: people start a company or
     * join one, and share patches with guests from another. When it doesn't, it holds one company,
     * made at first-run setup: until then every page leads to `/setup`; afterwards nothing makes
     * another company, no page offers to start or join one, People has no guests and What's new
     * leaves out its news about them.
     */
    readonly holdsManyCompanies: boolean;
  }
>()("@patchy/core/Deployment") {}

/**
 * Patchy Cloud: HTTPS, Neon Object Storage, patch code only on the ECS fleet, Clerk, Patchy's team
 * on the other end of Tell Patchy, Patchy running all of it, and many companies.
 */
export const layerPatchyCloud = Layer.succeed(
  Deployment,
  Deployment.of({
    allowsPlainHttp: false,
    allowsPagesWithoutFetchMetadata: false,
    requiresObjectStorage: true,
    allowsLocalExecution: false,
    allowsDevPersonas: false,
    allowsClerk: true,
    reachesPatchysTeam: true,
    runByPatchy: true,
    holdsManyCompanies: true
  })
);

/**
 * Self-hosted: one company's own instance, from the image, on a machine the company runs. Any
 * origin, since HTTPS is the person's own proxy, its pages working on plain HTTP away from loopback
 * too; files on the data volume; patch code in workerd children in the server's own container; no
 * dev personas and no Clerk; and its one company.
 * Whether what is sent to Patchy reaches Patchy's team is the entrypoint's to say, as it decides at
 * start (`SelfHosted.requestsAndFeedback` in the server).
 */
export const layerSelfHosted = (settings: { readonly reachesPatchysTeam: boolean }) =>
  Layer.succeed(
    Deployment,
    Deployment.of({
      allowsPlainHttp: true,
      allowsPagesWithoutFetchMetadata: true,
      requiresObjectStorage: false,
      allowsLocalExecution: true,
      allowsDevPersonas: false,
      allowsClerk: false,
      reachesPatchysTeam: settings.reachesPatchysTeam,
      runByPatchy: false,
      holdsManyCompanies: false
    })
  );

/**
 * Development: any origin, its pages needing Fetch Metadata as Patchy Cloud's do, files on disk,
 * patch code on this machine, dev personas or Clerk, and Patchy Cloud's own features, Tell Patchy,
 * its terms and many companies among them, to build them against. It answers yes to `runByPatchy`
 * so every What's new entry can be read before release.
 */
export const layerDevelopment = Layer.succeed(
  Deployment,
  Deployment.of({
    allowsPlainHttp: true,
    allowsPagesWithoutFetchMetadata: false,
    requiresObjectStorage: false,
    allowsLocalExecution: true,
    allowsDevPersonas: true,
    allowsClerk: true,
    reachesPatchysTeam: true,
    runByPatchy: true,
    holdsManyCompanies: true
  })
);
