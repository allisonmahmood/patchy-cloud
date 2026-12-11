import { workspaceUrl } from "@patchy/core";
// Personal pin forms and the adapter that supplies every app page's sidebar.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { capBody } from "@patchy/api";
import { Receipt, RequireSession, returnPath } from "@patchy/auth";
import { patchTitle } from "@patchy/core";
import { Patches } from "@patchy/patches";
import { context, errorPage, errors, pageErrors, type Routes } from "./shared/handlers.js";
import { patchAddress } from "./shared/presentation.js";

export const navigation = Layer.effect(
  RequireSession.Pins,
  Effect.gen(function* () {
    const patches = yield* Patches.Patches;
    const canOpen = yield* Patches.Openability;
    return Effect.fn("PinPages.navigation")(function* (viewer: RequireSession.Viewer["Service"]) {
      const entries = yield* patches.pins({
        companyId: viewer.company.id,
        userId: viewer.user.id,
        canOpen: (patch) => canOpen(patch, viewer.user.id)
      });
      return entries.map(({ patch, tier }) => ({
        id: patch.id,
        name: patch.name,
        title: patchTitle(patch, viewer.company.name),
        tier,
        href: workspaceUrl(patchAddress(patch), viewer.workspace?.proposal?.id)
      }));
    });
  })
);

const setPinned = Effect.fn("PinPages.setPinned")(function* (pinned: boolean) {
  const { viewer, session, access } = yield* context;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = new URLSearchParams(yield* request.text.pipe(capBody(16_384)));
  if (form.get("user") !== viewer.user.id)
    return yield* errorPage(
      409,
      "Signed in as someone else",
      "This page was open for another account. Nothing changed."
    );
  const params = yield* HttpRouter.params;
  const patches = yield* Patches.Patches;
  const patchId = params.patchId ?? "";
  yield* patches.setPinned(access, patchId, pinned);
  const response = HttpServerResponse.redirect(
    workspaceUrl(
      returnPath(form.get("return"), session.publicBaseUrl) ?? "/",
      viewer.workspace?.proposal?.id
    ),
    { status: 303, headers: { "cache-control": "private, no-store" } }
  );
  // The receipt names the patch only while they can open it: a pin outlives their access, and
  // its title may have changed since.
  const found = (yield* patches.findForViewer(patchId, access)).pipe(
    Option.filter(({ patch }) => access.canOpen(patch))
  );
  return Option.match(found, {
    onNone: () => response,
    onSome: ({ patch }) =>
      Receipt.set(response, {
        userId: viewer.user.id,
        text: `${pinned ? "Pinned" : "Unpinned"} ${patchTitle(patch, viewer.company.name)}`,
        publicBaseUrl: session.publicBaseUrl
      })
  });
});

export const layer: Routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    for (const [action, pinned] of [
      ["pin", true],
      ["unpin", false]
    ] as const)
      yield* router.add(
        "POST",
        `/patches/:patchId/${action}`,
        errors(
          RequireSession.sameOrigin(RequireSession.withViewer(setPinned(pinned).pipe(pageErrors)))
        )
      );
  })
);
