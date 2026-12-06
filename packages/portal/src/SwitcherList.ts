/**
 * The switcher's list at `GET /switcher.json`: the patches a signed-in person can jump to. It
 * holds their company's live patches they can open, with their own open times, and the patches
 * other companies shared with them that they can open now. Never another company's public
 * patch: a grant outlives its patch going public and back, so a shared patch drops out while it
 * is public.
 *
 * Only a script on a Patchy page asks for it, with the browser's session and the viewer the page
 * was rendered for as its principal (`X-Patchy-Principal`); it is not part of the agents' API.
 * Anything not from one of this instance's pages (`PageRequests`), a machine token included, is
 * refused before authentication, and every refusal is JSON the script can act on, never a page or
 * a redirect. Once Clerk has read the session, every answer carries the cookies it set, as a
 * page's does, so a session it refreshed on the way stays refreshed.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as WideEvents from "@patchy/analytics/wide-events";
import { PageRequests, RequireSession, Session, withCookies } from "@patchy/auth";
import type { Companies, Users } from "@patchy/companies";
import { WhatsNew } from "@patchy/core";
import type { SwitcherList } from "@patchy/core/switcher";
import { GuestGrants, Patches } from "@patchy/patches";

/** What `/switcher.json` answers, which the switcher's script in core reads. */
export type { SwitcherList };

const noStore = { "cache-control": "private, no-store" };

/**
 * Each refusal's status and words. The script acts on `code`, and the session's codes are the
 * runtime stream's: `session_refresh_required` asks it to refresh the session and ask again,
 * `session_expired` means signed out, and `unavailable` to keep what it has and try later.
 */
const refusals = {
  access_denied: [403, "Only a Patchy page, for someone signed in to their company, can ask."],
  session_expired: [401, "Sign in to Patchy."],
  session_refresh_required: [401, "Refresh your session and ask again."],
  unavailable: [503, "The list is unavailable. Try again."]
} as const;

const refuse = (code: keyof typeof refusals) => {
  const [status, error] = refusals[code];
  return HttpServerResponse.jsonUnsafe({ ok: false, code, error }, { status, headers: noStore });
};

/** The answer to a request Clerk has read: the list, or why not. */
const answer = Effect.fn("SwitcherList.answer")(
  function* (result: Exclude<Session.SessionResult, { readonly status: "handshake" }>) {
    if (Session.refreshable(result, yield* Clock.currentTimeMillis))
      return refuse("session_refresh_required");
    if (result.status === "signed-out") return refuse("session_expired");
    const viewer = yield* RequireSession.resolveViewer.pipe(
      Effect.provideService(RequireSession.SignedIn, result.claims)
    );
    // No membership yet, or deactivated.
    if (viewer === null || HttpServerResponse.isHttpServerResponse(viewer))
      return refuse("access_denied");
    yield* WideEvents.enrich({ viewerId: viewer.user.id, companyId: viewer.company.id });

    const patches = yield* Patches.Patches;
    const canOpen = yield* Patches.Openability;
    const rows = yield* patches
      .list({
        companyId: viewer.company.id,
        userId: viewer.user.id,
        canOpen: (patch) => canOpen(patch, viewer.user.id),
        state: "live"
      })
      // Only a `patchRef` read can fail these.
      .pipe(Effect.catchTags({ PatchUnavailable: Effect.die, WrongState: Effect.die }));
    const opens = new Map(
      (yield* patches.opens(viewer.user.id)).map((open) => [open.patchId, open])
    );
    const shared = yield* (yield* GuestGrants.GuestGrants).sharedWith(viewer.user.id);
    const body: SwitcherList = {
      viewer: { id: viewer.user.id, companyId: viewer.company.id, role: viewer.role },
      company: { handle: viewer.company.handle, name: viewer.company.name },
      whatsNewUnseen: WhatsNew.changesSince(viewer.whatsNew, viewer.whatsNewSeen).length,
      patches: rows.map(({ patch, tier }) => {
        const open = opens.get(patch.id);
        const icon = patch.iconOverride ?? patch.publishedIcon;
        return {
          id: patch.id,
          name: patch.name,
          title: patch.title,
          tier,
          ...(icon && { icon }),
          mine: patch.ownerUserId === viewer.user.id,
          ...(open === undefined ? {} : { openedAt: open.lastOpenedAt, score: open.score })
        };
      }),
      shared: shared
        .filter((entry) => Option.isNone(entry.unavailable) && entry.scope !== "public")
        .map(({ patchId, company, name, title, tier, publishedIcon }) => ({
          id: patchId,
          ...(publishedIcon && { icon: publishedIcon }),
          company,
          name,
          title,
          tier
        }))
    };
    return HttpServerResponse.jsonUnsafe(body, { headers: noStore });
  },
  Effect.catchTags({
    SqlError: () => Effect.succeed(refuse("unavailable")),
    ConnectionStorageFailed: () => Effect.succeed(refuse("unavailable"))
  })
);

const list = (pageRequests: (typeof PageRequests.PageRequests)["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Before authentication, which could start a handshake: only this origin's scripts ask.
    if (request.headers.authorization !== undefined || !pageRequests.fromOwnPage(request.headers))
      return refuse("access_denied");
    const session = yield* Session.Session;
    const result = yield* session.authenticate(
      new Request(new URL(request.url, session.publicBaseUrl), {
        method: request.method,
        headers: request.headers
      })
    );
    // A script can't follow Clerk's handshake: it refreshes the session and asks again.
    if (result.status === "handshake") return refuse("session_refresh_required");
    return withCookies(yield* answer(result), result.cookies);
  }).pipe(Effect.catchTags({ SessionError: () => Effect.succeed(refuse("unavailable")) }));

export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request.From<
      "Requires",
      | Session.Session
      | Companies.Companies
      | Users.Users
      | Patches.Patches
      | GuestGrants.GuestGrants
      | SqlClient.SqlClient
    >
> = HttpRouter.use((router) =>
  Effect.flatMap(PageRequests.PageRequests, (pageRequests) =>
    router.add("GET", "/switcher.json", list(pageRequests))
  )
);
