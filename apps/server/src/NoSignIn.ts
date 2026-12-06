/**
 * The self-hosted entrypoint's stand-in for sign-in, until #1739 replaces it with sign-in of its
 * own: nobody is signed in, the sign-in page says this build can't sign anyone in, and no invitation
 * can be made, as nobody is signed in to make one. Only `selfhost.ts` uses it.
 */
import { doorResponse, Session } from "@patchy/auth";
import { InviteMail } from "@patchy/companies";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

const path = "/sign-in";

export const layer = Layer.merge(
  Layer.effect(
    Session.Session,
    Effect.map(Session.servedUrl, (publicUrl) =>
      Session.Session.of({
        publicBaseUrl: publicUrl.origin,
        clerk: undefined,
        signInUrl: () => new URL(path, publicUrl).href,
        waitlistUrl: undefined,
        authenticate: () =>
          Effect.succeed({
            status: "signed-out",
            reason: "sign-in-not-built",
            handshakeFailed: false,
            cookies: []
          }),
        isActive: () => Effect.succeed(false),
        revoke: () => Effect.void,
        signOutCookies: () => []
      })
    )
  ),
  InviteMail.layerFailing
);

/** Where the door's Sign in leads. */
export const pages = HttpRouter.use((router) =>
  router.add(
    "GET",
    path,
    doorResponse({
      title: "Sign-in isn't here yet",
      body: "<p>This build of Patchy can't sign anyone in. Sign-in comes in a later build.</p>",
      status: 501
    })
  )
);
