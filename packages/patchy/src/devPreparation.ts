import { DeclarationMetadata, Identity, Manifest, PatchInventory } from "@patchy/api";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Api from "./Api.js";
import { LocalError } from "./CliError.js";
import { configFailure, executeConfig, lowerTierUses, resolveStamps } from "./executeConfig.js";
import { lookNotices } from "./lookNotices.js";
import {
  ManagedProject,
  isProjectRefusal,
  omittedSkills,
  presentSkills,
  removedSkillNotice,
  safePath
} from "./ManagedProject.js";
import * as Output from "./Output.js";
import * as Project from "./Project.js";
import { RELEASE } from "./release.js";
import { primitiveReminders } from "./primitiveReminders.js";
import { discoverServerModules } from "./serverModules.js";

export const Prepared = Schema.Struct({
  manifest: Manifest,
  identity: Identity,
  patchId: Schema.String,
  baseline: Schema.optionalKey(PatchInventory),
  metadata: DeclarationMetadata
});
export type Prepared = typeof Prepared.Type;

/**
 * Whether dev reaches a declared connection through the instance, and so needs this machine's key
 * (ADR-0013): PostHog's, Pidgeon's, Attio's, IMAP's and GitHub's have no fixture, and a model
 * role's calls are made for real.
 */
export const readsLive = (metadata: Prepared["metadata"]) =>
  Object.keys(metadata.models).length +
    Object.keys(metadata.posthog).length +
    Object.keys(metadata.pidgeon).length +
    Object.keys(metadata.attio).length +
    Object.keys(metadata.imap).length +
    Object.keys(metadata.github).length >
  0;

export class FixtureMissing extends Schema.TaggedError<FixtureMissing>()("DevFixtureMissing", {
  path: Schema.String
}) {
  override get message() {
    return `Write the required fixture at ${this.path}.`;
  }
}

const io = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new LocalError({
        message: isProjectRefusal(cause) ? cause.message : `${operation} failed.`,
        cause
      })
  });

/** Only authenticated metadata crosses from the instance; fixtures remain author-owned. */
export const prepare = Effect.fn("DevPreparation.prepare")(function* (
  root: string,
  token: Redacted.Redacted
) {
  const fs = yield* FileSystem.FileSystem;
  const client = yield* Api.client(token);
  const identity = yield* client
    .me()
    .pipe(Effect.catch((error) => Api.classify(error, "Authentication failed.")));
  const { repo, warnings: syncWarnings } = yield* Project.syncDescription(root, token);
  const baseline =
    repo.patch === undefined
      ? undefined
      : yield* client
          .inventory({ params: { patchId: repo.patch } })
          .pipe(
            Effect.catch((error) => Api.classify(error, "Could not read the published inventory."))
          );
  return yield* Effect.acquireUseRelease(
    io("Begin project transaction", () => ManagedProject.begin(root)),
    (transaction) =>
      Effect.gen(function* () {
        const configPath = yield* io("Read config path", () => safePath(root, "patchy.config.ts"));
        const source = yield* fs.readFileString(configPath);
        const executed = yield* Effect.tryPromise({
          try: () => executeConfig(configPath, { resolve: false, source }),
          catch: configFailure
        });
        const unresolved = {
          ...executed,
          ...(repo.description === undefined ? {} : { description: repo.description })
        };
        const refused = lowerTierUses(unresolved);
        if (refused !== undefined) return yield* refused;
        for (const [alias, declaration] of Object.entries(unresolved.uses)) {
          // PostHog, Pidgeon, Attio, IMAP and GitHub have no fixture: dev reads the real
          // connection. A model role has none either: dev calls the real role.
          if (
            declaration.kind === "members" ||
            declaration.kind === "models" ||
            declaration.kind === "posthog" ||
            declaration.kind === "pidgeon" ||
            declaration.kind === "attio" ||
            declaration.kind === "imap" ||
            declaration.kind === "github"
          )
            continue;
          const relative =
            declaration.kind === "postgres"
              ? `fixtures/postgres-${declaration.handle}.sql`
              : declaration.kind === "sharedStore"
                ? `fixtures/shared-${alias}`
                : `fixtures/shared-${alias}.sql`;
          const fixture = yield* io("Read fixture path", () => safePath(root, relative));
          if (!(yield* fs.exists(fixture))) return yield* new FixtureMissing({ path: relative });
          const info = yield* fs.stat(fixture);
          if (info.type !== (declaration.kind === "sharedStore" ? "Directory" : "File"))
            return yield* new FixtureMissing({ path: relative });
        }
        const skills = yield* io("Read project skills", () => presentSkills(root));
        const serverModules = unresolved.tier === 2 ? yield* discoverServerModules(root) : [];
        const generated = yield* client
          .generate({
            payload: {
              release: RELEASE,
              manifest: unresolved,
              skills,
              serverModules,
              ...(repo.patch === undefined ? {} : { patchId: repo.patch })
            }
          })
          .pipe(Effect.catch((error) => Api.classify(error, "Generation failed.")));
        // Stamp this one evaluation from the generated index, with the checks publishing applies.
        // Evaluating config again could see an imported file saved since generation.
        const index = generated.files.find((file) => file.path === "patchy/_generated/index.json");
        if (index === undefined)
          return yield* new LocalError({ message: "Generation returned no declaration index." });
        const manifest = yield* Effect.try({
          try: () => resolveStamps(unresolved, index.contents),
          catch: configFailure
        });
        const metadata = generated.metadata;
        if (
          Object.keys(metadata.postgres).length +
            Object.keys(metadata.posthog).length +
            Object.keys(metadata.pidgeon).length +
            Object.keys(metadata.attio).length +
            Object.keys(metadata.imap).length +
            Object.keys(metadata.github).length +
            Object.keys(metadata.models).length +
            Object.keys(metadata.shared).length !==
          Object.values(manifest.uses).filter((declaration) => declaration.kind !== "members")
            .length
        )
          return yield* new LocalError({
            message: "Generation returned inconsistent declaration metadata."
          });
        for (const [alias, declaration] of Object.entries(manifest.uses)) {
          if (declaration.kind === "members") continue;
          const actual =
            declaration.kind === "postgres"
              ? metadata.postgres[alias]?.declaration
              : declaration.kind === "posthog"
                ? metadata.posthog[alias]?.declaration
                : declaration.kind === "pidgeon"
                  ? metadata.pidgeon[alias]?.declaration
                  : declaration.kind === "attio"
                    ? metadata.attio[alias]?.declaration
                    : declaration.kind === "imap"
                      ? metadata.imap[alias]?.declaration
                      : declaration.kind === "github"
                        ? metadata.github[alias]?.declaration
                        : declaration.kind === "models"
                          ? metadata.models[alias]?.declaration
                          : metadata.shared[alias]?.declaration;
          if (
            actual === undefined ||
            actual.kind !== declaration.kind ||
            actual.id !== declaration.id ||
            actual.revision !== declaration.revision ||
            ((actual.kind === "postgres" ||
              actual.kind === "posthog" ||
              actual.kind === "pidgeon" ||
              actual.kind === "attio" ||
              actual.kind === "imap" ||
              actual.kind === "github" ||
              actual.kind === "models") &&
              (declaration.kind === "postgres" ||
                declaration.kind === "posthog" ||
                declaration.kind === "pidgeon" ||
                declaration.kind === "attio" ||
                declaration.kind === "imap" ||
                declaration.kind === "github" ||
                declaration.kind === "models") &&
              actual.handle !== declaration.handle) ||
            (actual.kind === "sharedTable" &&
              declaration.kind === "sharedTable" &&
              (actual.patchId !== declaration.patchId || actual.table !== declaration.table)) ||
            (actual.kind === "sharedStore" &&
              declaration.kind === "sharedStore" &&
              (actual.patchId !== declaration.patchId || actual.store !== declaration.store))
          )
            return yield* new LocalError({
              message: `Generation returned inconsistent metadata for ${alias}.`
            });
        }
        const lookWarnings = yield* lookNotices(
          root,
          generated.files,
          Effect.succeed(identity.company.name)
        );
        const removedSkills = omittedSkills(skills, generated.files);
        const landed = [...lookWarnings, ...removedSkills.map(removedSkillNotice)];
        const warnings = [
          ...syncWarnings,
          ...(yield* primitiveReminders(root, manifest)),
          ...landed
        ];
        // Dev refreshes declarations, but only refresh owns the server module type list.
        const serverFile = "patchy/_generated/server.ts";
        const serverPath = yield* io("Read server module list path", () =>
          safePath(root, serverFile)
        );
        const files = generated.files.filter(
          (file) => !file.path.startsWith("fixtures/") && file.path !== serverFile
        );
        if (yield* fs.exists(serverPath))
          files.push({ path: serverFile, contents: yield* fs.readFileString(serverPath) });
        yield* io("Activate generated files", () =>
          transaction.activate(files, Project.manifestFile(manifest), removedSkills, {
            before: source,
            after: source
          })
        ).pipe(Effect.uninterruptible);
        // The look and removals landed; a failing first build still names the revision it brought
        // and the skills that went.
        yield* Output.rememberWarnings(landed);
        return {
          manifest,
          identity,
          patchId: repo.patch ?? "localdev0000",
          ...(baseline === undefined ? {} : { baseline }),
          metadata,
          warnings
        } satisfies Prepared & { readonly warnings: readonly string[] };
      }),
    (transaction, exit) =>
      io("Restore project transaction", () => transaction.finish(Exit.isSuccess(exit))).pipe(
        Effect.orDie
      )
  );
});
