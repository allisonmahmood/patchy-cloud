import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { LoadedVersions } from "@patchy/runtime";
import * as Patches from "./Patches.js";

/**
 * A version in service as Runtime runs it, with its effective audience and whether it was current
 * in this read: what a page's call loads, and what Patchy MCP's door runs an agent's call on.
 * Whether guests may open it is `GuestGrants.host`'s question, asked only of someone outside the
 * company.
 */
export const loaded = ({
  patch,
  version,
  patchTier
}: {
  readonly patch: Patches.Patch;
  readonly version: Patches.PatchVersion;
  readonly patchTier: number;
}): LoadedVersions.LoadedVersion & { readonly patchTier: number } => {
  const current = patch.currentVersionId === version.id;
  return {
    patchId: patch.id,
    versionId: version.id,
    companyId: patch.companyId,
    manifest: version.manifest,
    wireVersion: version.wireVersion,
    patchTier,
    scope: patch.audience.kind === "public" && current ? ("public" as const) : ("company" as const),
    ...(current ? { current: true as const } : {})
  };
};

/** Shares the serving door's live current/exact-version lookup and effective audience. */
export const make = Effect.gen(function* () {
  const patches = yield* Patches.Patches;
  return LoadedVersions.LoadedVersions.of({
    findForViewer: Effect.fn("LoadedVersions.findForViewer")(function* (patchId, viewer) {
      const source = yield* patches.findForViewer(patchId, viewer);
      // This lookup exports a source to another patch, even when both have the same owner.
      return Option.isSome(source) && source.value.patch.audience.kind !== "personal"
        ? Option.some(loaded(source.value))
        : Option.none();
    }),
    find: Effect.fn("LoadedVersions.find")(function* (patchId, versionId) {
      return Option.map(yield* patches.find(patchId, undefined, versionId), loaded);
    })
  });
});

export const layer = Layer.effect(LoadedVersions.LoadedVersions, make);
