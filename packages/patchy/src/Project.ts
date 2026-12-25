import { connectionKinds, connectionLabels, connectionSkills } from "./integrationCli.generated.js";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Prompt from "effect/cli/Prompt";
import * as HttpClient from "effect/http/HttpClient";
import {
  DefinitionName,
  DescriptionText,
  Generated,
  IsoTimestamp,
  Manifest,
  normalizeDescriptionText,
  PatchName,
  type Release,
  connectionName,
  integrationCalled,
  integrationNamed
} from "@patchy/api";
import { workerdVersion } from "@patchy/api/guest";
import { iconGlyphs, isPatchIcon } from "@patchy/core";
import * as Api from "./Api.js";
import {
  InstanceMismatch,
  LocalError,
  RejectedError,
  UnreachableError,
  refusalFields
} from "./CliError.js";
import * as Instance from "./Instance.js";
import * as Login from "./Login.js";
import * as Output from "./Output.js";
import { configFailure, executeConfig, lowerTierUses } from "./executeConfig.js";
import type { Declaration, StoredDeclaration } from "./config.js";
import {
  ConfigEdit,
  ManagedProject,
  isProjectRefusal,
  omittedSkills,
  presentSkills,
  removedSkillNotice,
  safePath
} from "./ManagedProject.js";
import { activateStarter, starterFiles, writeInitialGeneration } from "./initProject.js";
import { RELEASE } from "./release.js";
import { requireCurrentCli } from "./ReleaseCheck.js";
import { updateGlobalCli } from "./globalCli.js";
import { processResult } from "./processResult.js";
import { lookNotices } from "./lookNotices.js";
import { primitiveReminders } from "./primitiveReminders.js";
import { runToolchain } from "./toolchainProcess.js";
import { installFailureReason, releaseFromPin, withTarballIntegrity } from "./packagePin.js";
import { withWorkerdBuildDeclined } from "./workerdBuild.js";
import { discoverServerModules } from "./serverModules.js";

const repoSchema = Schema.Struct({
  instance: Schema.String,
  patch: Schema.optionalKey(Schema.String),
  /** The version this copy was last published as or pulled from. */
  version: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  // Only publish validates the drawing. Other commands can still work on an unfinished icon.
  icon: Schema.optionalKey(Schema.Unknown),
  description: Schema.optionalKey(Schema.String),
  descriptionSyncedAt: Schema.optionalKey(Schema.NullOr(IsoTimestamp))
});
const packageSchema = Schema.Record(Schema.String, Schema.Unknown);
const dependenciesSchema = Schema.Record(Schema.String, Schema.String);
/**
 * The integrations `patchy add <integration>/<handle>` declares: every integration's, then a model
 * role, which an instance lists only while its Models switch is on.
 */
const addableKinds = [...connectionKinds, "models"] as const;
/** What one connection of `kind` is called, as its page names it. */
const connectionNoun = (kind: (typeof addableKinds)[number]) =>
  kind === "models" ? "model role" : `${connectionLabels[kind]} connection`;
const changeSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("add"),
    alias: Schema.String,
    declaration: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("members") }),
      ...addableKinds.map((kind) =>
        Schema.Struct({ kind: Schema.Literal(kind), handle: Schema.String })
      ),
      Schema.Struct({
        kind: Schema.Literal("sharedTable"),
        patchId: Schema.String,
        table: Schema.String
      }),
      Schema.Struct({
        kind: Schema.Literal("sharedStore"),
        patchId: Schema.String,
        store: Schema.String
      })
    ])
  }),
  Schema.Struct({ kind: Schema.Literal("remove"), alias: Schema.String })
]);
/** A declaration under the name people know its integration by, as their config says it. */
const calledInConfig = (declaration: StoredDeclaration) =>
  ("handle" in declaration
    ? { ...declaration, kind: integrationCalled(declaration.kind) }
    : declaration) as Declaration;
const childSchema = Schema.Struct({
  generated: Generated,
  manifest: Manifest,
  removedSkills: Schema.Array(Schema.String),
  workerdPin: Schema.NullOr(Schema.String),
  configEdit: Schema.optionalKey(ConfigEdit)
});
const capabilitySchema = Schema.Struct({
  id: Schema.String,
  group: Schema.String,
  name: Schema.String,
  entrypoints: Schema.Array(Schema.String),
  runs: Schema.String,
  limits: Schema.String
});
const capabilityIndexSchema = Schema.Struct({
  capabilities: Schema.optionalKey(Schema.Array(capabilitySchema))
});
const failureSchema = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.String,
  kind: Schema.Literals(["local", "rejected", "unreachable"]),
  code: Schema.optionalKey(Schema.String),
  feedbackHint: Schema.optionalKey(Schema.String),
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
  ...refusalFields
});
// Unknown keys ride along (a rewrite spreads them back) but stay out of the type.
const decodeRepo = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.StructWithRest(repoSchema, [Schema.Record(Schema.String, Schema.Unknown)])
  )
);
const decodePackage = Schema.decodeUnknownSync(Schema.fromJsonString(packageSchema));
const decodeDependencies = Schema.decodeUnknownSync(dependenciesSchema);
const decodeChange = Schema.decodeUnknownSync(Schema.fromJsonString(changeSchema));
const decodeSkills = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeChild = Schema.decodeUnknownSync(Schema.fromJsonString(childSchema));
const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(failureSchema));
const decodeCapabilityIndex = Schema.decodeUnknownSync(
  Schema.fromJsonString(capabilityIndexSchema)
);
const decodeName = Schema.decodeUnknownSync(PatchName);
const decodeDescription = Schema.decodeUnknownEffect(DescriptionText.check(Schema.isMinLength(1)));
const isDefinitionName = Schema.is(DefinitionName);
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const encodeManifest = Schema.encodeSync(Manifest);
/**
 * The bytes of `patchy/_generated/manifest.json`. Init, refresh, dev and publish all write
 * through this, so switching commands leaves nothing to commit.
 */
export const manifestFile = (manifest: typeof Manifest.Type) => json(encodeManifest(manifest));
type Change = typeof changeSchema.Type;

/** Where an admin resumes a model role or its provider, which a role's refusal names. */
const modelsPage = "/settings/integrations/models";
/** How a role's refusal ends when its provider is of an integration this server doesn't know. */
const providerUnavailable = "model provider isn't available on this server.";

const connectionAlias = (handle: string): string => {
  const alias = handle.replace(/-+([a-z0-9])/g, (_, char: string) => char.toUpperCase());
  return /^[0-9]/.test(alias) ? `connection${alias}` : alias;
};

const localIO = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new LocalError({
        message: isProjectRefusal(cause) ? cause.message : `${operation} failed.`,
        cause
      })
  });
const parse = <A>(operation: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new LocalError({ message: `${operation} failed.`, cause })
  });

export const readRepo = Effect.fn("Project.readRepo")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* fs.readFileString(path.join(cwd, "patchy.json")).pipe(
    Effect.mapError(
      (cause) =>
        new LocalError({
          message: "Run this command inside a patch repo created with patchy init.",
          cause
        })
    )
  );
  const repo: typeof repoSchema.Type = yield* Effect.try({
    try: () => decodeRepo(source),
    catch: (cause) =>
      new LocalError({
        message:
          "patchy.json must contain an instance, with string values for description and patch and a positive whole version when present, and a timestamp or null for descriptionSyncedAt.",
        code: "invalid_manifest",
        cause
      })
  });
  return repo;
});

/** An unfinished drawing is ignored in local preview. Publishing rejects it explicitly. */
export const previewIcon = (value: unknown) => {
  const icon = typeof value === "string" ? { glyph: value } : value;
  return isPatchIcon(icon) ? icon : undefined;
};

export const publishIcon = Effect.fn("Project.publishIcon")(function* (value: unknown) {
  if (value === undefined || value === null) return value;
  const icon = previewIcon(value);
  if (icon !== undefined) return icon;
  return yield* new LocalError({
    code: "invalid_manifest",
    message:
      'Invalid icon. Use a glyph name, {"glyph":"chart","tint":"mint"}, a 24×24 SVG path with optional cutout and light tint, or null to reset. Glyphs: ' +
      Object.keys(iconGlyphs).join(", ") +
      "."
  });
});

export const normalizeDescription = Effect.fn("Project.normalizeDescription")(function* (
  text: string,
  field = "The description",
  code = "invalid_description"
) {
  return yield* decodeDescription(text).pipe(
    Effect.mapError((cause) => {
      const count = [...normalizeDescriptionText(text)].length;
      return new LocalError({
        message:
          count === 0
            ? `${field} must not be empty.`
            : count > 500
              ? `${field} is ${count} Unicode code points; the maximum is 500.`
              : `${field} must not contain control characters.`,
        code,
        cause
      });
    })
  );
});

/** The description a repo publish sends: patchy.json's after the sync, which must be there. */
export const publishDescription = Effect.fn("Project.publishDescription")(function* (
  description: string | undefined
) {
  if (description === undefined)
    return yield* new LocalError({
      message: "patchy.json must contain a nonempty description before publishing.",
      code: "invalid_manifest"
    });
  return yield* normalizeDescription(description, "patchy.json description", "invalid_manifest");
});

/** Swap a repo file in whole, so an interrupted write never leaves it half written. */
const replaceFile = Effect.fn("Project.replaceFile")(function* (
  cwd: string,
  name: string,
  contents: string,
  failureMessage: string
) {
  const fs = yield* FileSystem.FileSystem;
  const destination = yield* localIO(`Resolve ${name}`, () => safePath(cwd, name));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const staged = yield* fs.makeTempFileScoped({ directory: cwd, prefix: ".patchy-repo-" });
      yield* fs.writeFileString(staged, contents);
      yield* fs.rename(staged, destination);
    })
  ).pipe(Effect.mapError((cause) => new LocalError({ message: failureMessage, cause })));
});

const writeRepo = (cwd: string, repo: typeof repoSchema.Type, failureMessage: string) =>
  replaceFile(cwd, "patchy.json", json(repo), failureMessage);

export const recordDescription = Effect.fn("Project.recordDescription")(function* (
  cwd: string,
  description: {
    readonly patchId: string;
    readonly description: string;
    readonly descriptionUpdatedAt: string | null;
  },
  apiUrl: string
) {
  const repo = yield* readRepo(cwd);
  if (Instance.normalizeApiUrl(repo.instance) !== Instance.normalizeApiUrl(apiUrl))
    return yield* InstanceMismatch.new({ stored: repo.instance, requested: apiUrl });
  if (repo.patch !== description.patchId)
    return yield* new LocalError({
      message: "patchy.json now names a different patch. Its description was not changed locally."
    });
  yield* writeRepo(
    cwd,
    {
      ...repo,
      description: description.description,
      descriptionSyncedAt: description.descriptionUpdatedAt
    },
    "Could not write the cloud description into patchy.json."
  );
});

/** The portal's description of `patch`; `publishing` refuses a gone patch as publish does. */
const readPortalDescription = Effect.fn("Project.readPortalDescription")(function* (
  patch: string,
  token: Redacted.Redacted,
  publishing: boolean
) {
  const client = yield* Api.client(token);
  return yield* client.detail({ params: { patchRef: patch }, query: { state: "all" } }).pipe(
    Effect.catch((error) => {
      if (publishing && Api.isRefusal(error) && error.error === "Patch not found.")
        return new RejectedError({
          refusal: {
            ok: false,
            error:
              "Patch is unavailable for update. Remove patch from patchy.json to create a new patch."
          },
          cause: error
        });
      return Api.classify(error, "Could not read the patch description.");
    })
  );
});

const noWarnings: ReadonlyArray<string> = [];

/**
 * What the description sync makes of patchy.json, decided from the stamps alone: when the
 * portal's description is newer than the last one synced, the repo with the portal's text and
 * stamp, and the notice to give, none when only the stamp moved; otherwise nothing. A local text edit does not move the last
 * acknowledged cloud timestamp. `syncDescription` writes the result; a dry run only measures it.
 */
const portalSync = (
  repo: typeof repoSchema.Type,
  cloud: { readonly description: string; readonly descriptionUpdatedAt: string | null }
) => {
  if (cloud.descriptionUpdatedAt === null) return undefined;
  const syncedAt =
    repo.descriptionSyncedAt == null ? undefined : DateTime.makeUnsafe(repo.descriptionSyncedAt);
  if (
    syncedAt !== undefined &&
    !DateTime.isGreaterThan(DateTime.makeUnsafe(cloud.descriptionUpdatedAt), syncedAt)
  )
    return undefined;
  // A moved stamp over the same text only needs recording.
  const warnings: ReadonlyArray<string> =
    repo.description === cloud.description
      ? noWarnings
      : [
          `The description was changed in the portal to '${cloud.description}'; check it` +
            (repo.description === undefined
              ? "."
              : ` (replaced local description: '${repo.description}').`)
        ];
  return {
    repo: {
      ...repo,
      description: cloud.description,
      descriptionSyncedAt: cloud.descriptionUpdatedAt
    },
    warnings
  };
};

/** Brings a newer portal description into patchy.json, remembering its notice. */
export const syncDescription = Effect.fn("Project.syncDescription")(function* (
  cwd: string,
  token: Redacted.Redacted,
  publishing = false
) {
  const repo = yield* readRepo(cwd);
  if (repo.patch === undefined) return { repo, warnings: noWarnings };
  const instance = yield* Instance.Instance;
  const cloud = yield* readPortalDescription(repo.patch, token, publishing);
  const synced = portalSync(repo, cloud);
  if (synced === undefined) return { repo, warnings: noWarnings };
  yield* Output.rememberWarnings(synced.warnings);
  yield* recordDescription(
    cwd,
    {
      patchId: cloud.id,
      description: cloud.description,
      descriptionUpdatedAt: cloud.descriptionUpdatedAt
    },
    instance.apiUrl
  );
  return synced;
});

/**
 * The description sync a repo publish would make, for `publish --dry-run`: patchy.json's text as
 * the sync would leave it, when it would change it, and its notice, remembered as found. It reads
 * as publish reads and writes nothing.
 */
export const previewDescriptionSync = Effect.fn("Project.previewDescriptionSync")(function* (
  cwd: string,
  token: Redacted.Redacted
) {
  const repo = yield* readRepo(cwd);
  const unchanged = { text: undefined, description: repo.description, warnings: noWarnings };
  if (repo.patch === undefined) return unchanged;
  const synced = portalSync(repo, yield* readPortalDescription(repo.patch, token, true));
  if (synced === undefined) return unchanged;
  yield* Output.rememberWarnings(synced.warnings);
  return {
    text: json(synced.repo),
    description: synced.repo.description,
    warnings: synced.warnings
  };
});

/**
 * Reapply a returned patch id and version only while the repo retains its original instance
 * binding.
 */
export const recordPublish = Effect.fn("Project.recordPublish")(function* (
  cwd: string,
  published: { readonly patchId: string; readonly versionNumber: number },
  apiUrl: string,
  descriptionUpdatedAt?: string | null
) {
  const { patchId, versionNumber } = published;
  const repo = yield* readRepo(cwd);
  if (Instance.normalizeApiUrl(repo.instance) !== Instance.normalizeApiUrl(apiUrl))
    return yield* InstanceMismatch.new({ stored: repo.instance, requested: apiUrl });
  if (
    repo.patch === patchId &&
    repo.version === versionNumber &&
    descriptionUpdatedAt === undefined
  )
    return;
  if (repo.patch !== undefined && repo.patch !== patchId)
    return yield* new LocalError({
      message:
        "patchy.json now names a different patch. Restore the original repo identity before recovering this publish; the attempt has been kept."
    });
  yield* writeRepo(
    cwd,
    {
      ...repo,
      patch: patchId,
      version: versionNumber,
      ...(descriptionUpdatedAt === undefined ? {} : { descriptionSyncedAt: descriptionUpdatedAt })
    },
    "Could not write patch into patchy.json. Run publish again to recover the saved result."
  );
});

const installedFailure = Effect.fn("Project.installedFailure")(function* (
  stderr: string,
  instanceUrl: string,
  fallback: string
) {
  const failure = decodeFailure(stderr.trim());
  if (Option.isNone(failure)) return yield* new LocalError({ message: fallback });
  const error = failure.value;
  if (error.warnings !== undefined) yield* Output.rememberWarnings(error.warnings);
  const fields = { message: error.error, ...(error.code ? { code: error.code } : {}) };
  switch (error.kind) {
    case "rejected":
      return yield* Api.fromRefusal(error, error.error);
    case "unreachable":
      // The installed CLI offers the hint only after an answer it could not use, without saying
      // whether a status or a body; one without it got no answer, or predates the hint.
      return yield* new UnreachableError({
        ...fields,
        instanceUrl,
        reason: error.feedbackHint === undefined ? "transport" : "response"
      });
    case "local":
      return yield* new LocalError({
        ...fields,
        // Only its `Unexpected error` carries the hint.
        ...(error.feedbackHint === undefined ? {} : { unexpected: true })
      });
  }
});

/** Write the release's integrity into the patchy pin's lockfile entry when pnpm left it out. */
const recordIntegrity = Effect.fn("Project.recordIntegrity")(function* (
  cwd: string,
  pin: Release["package"]
) {
  const fs = yield* FileSystem.FileSystem;
  const lockfile = yield* localIO("Resolve pnpm-lock.yaml", () => safePath(cwd, "pnpm-lock.yaml"));
  const source = yield* fs.exists(lockfile).pipe(
    Effect.flatMap((exists) => (exists ? fs.readFileString(lockfile) : Effect.succeed(""))),
    Effect.mapError((cause) => new LocalError({ message: "Could not read pnpm-lock.yaml.", cause }))
  );
  const recorded = withTarballIntegrity(source, pin.tarball, pin.integrity);
  if (recorded !== source)
    yield* replaceFile(cwd, "pnpm-lock.yaml", recorded, "Could not write pnpm-lock.yaml.");
});

/**
 * Decline workerd's build script, which pnpm 12 otherwise fails every install, add and remove on.
 * A file this leaves as written gets its notice from refresh's toolchain inspection.
 */
const declineWorkerdBuild = Effect.fn("Project.declineWorkerdBuild")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* localIO("Resolve pnpm-workspace.yaml", () =>
    safePath(cwd, "pnpm-workspace.yaml")
  );
  const source = yield* fs.exists(file).pipe(
    Effect.flatMap((exists) => (exists ? fs.readFileString(file) : Effect.succeed(""))),
    Effect.mapError(
      (cause) => new LocalError({ message: "Could not read pnpm-workspace.yaml.", cause })
    )
  );
  const declined = withWorkerdBuildDeclined(source);
  if ("source" in declined && declined.source !== source)
    yield* replaceFile(
      cwd,
      "pnpm-workspace.yaml",
      declined.source,
      "Could not write pnpm-workspace.yaml."
    );
});

/**
 * A failure relays why pnpm failed; a success leaves the patchy pin verifiable. `NO_GRAPHICS` makes
 * pnpm 12 print its causes one per line instead of wrapped; pnpm 11 ignores it.
 */
const install = Effect.fn("Project.install")(function* (cwd: string, pin: Release["package"]) {
  const result = yield* processResult(
    cwd,
    "pnpm",
    [
      "install",
      "--ignore-workspace",
      "--ignore-scripts",
      "--no-frozen-lockfile",
      "--loglevel=error"
    ],
    { NO_GRAPHICS: "1" }
  );
  if (result.code !== 0) {
    const reason = installFailureReason(`${result.stderr}\n${result.stdout}`);
    return yield* new LocalError({
      message: `Dependency installation failed; the previous project set is preserved.${reason === undefined ? "" : `\npnpm: ${reason}`}`,
      cause: result
    });
  }
  yield* recordIntegrity(cwd, pin);
});

/** The installed release owns config execution; keep its private protocol in one place. */
const runInstalledGenerate = Effect.fn("Project.runInstalledGenerate")(function* (
  cwd: string,
  token: Redacted.Redacted,
  release: string,
  skills: readonly string[],
  change?: Change
) {
  const path = yield* Path.Path;
  const instance = yield* Instance.Instance;
  const child = yield* processResult(
    cwd,
    process.execPath,
    [
      path.join(cwd, "node_modules/patchy/dist/index.js"),
      "__generate",
      "--release",
      release,
      "--skills",
      Output.toJson(skills),
      "--api-url",
      instance.apiUrl,
      "--json",
      ...(change ? ["--change", Output.toJson(change)] : [])
    ],
    { PATCHY_API_TOKEN: Redacted.value(token) }
  );
  if (child.code !== 0)
    return yield* installedFailure(
      child.stderr,
      instance.apiUrl,
      "Installed CLI generation failed."
    );
  return yield* parse("Read installed CLI generation", () => decodeChild(child.stdout));
});

const refusal = (error: Api.ClientFailure, fallback: string) =>
  Effect.gen(function* () {
    const instance = yield* Instance.Instance;
    if (
      Api.isRefusal(error) &&
      (error.code === "connection_not_connected" || error.code === "patch_not_openable")
    ) {
      const message = Api.refusalMessage(error, fallback);
      // A model role's refusal names the Models page already, or says its provider isn't on this
      // server, which no admin page fixes; another address would send an admin to the wrong one.
      return yield* new RejectedError({
        refusal: {
          ok: false,
          error:
            message.includes(modelsPage) || message.endsWith(providerUnavailable)
              ? message
              : `${message}\nAsk an admin at ${instance.apiUrl}${error.code === "connection_not_connected" ? "/settings/integrations" : "/settings/people"}.`,
          code: error.code
        },
        cause: error
      });
    }
    return yield* Api.classify(error, fallback);
  });

/** Private subprocess entry: this is executed by the installed release, never the old CLI. */
export const generate = Effect.fn("Project.generate")(function* (
  cwd: string,
  token: Redacted.Redacted,
  release: string,
  skillsText: string,
  changeText: Option.Option<string>
) {
  if (release !== RELEASE)
    return yield* new LocalError({
      message: `Installed CLI release ${RELEASE} does not match ${release}. Run: pnpm patchy refresh`,
      code: "release_mismatch"
    });
  const fs = yield* FileSystem.FileSystem;
  const configPath = yield* localIO("Read config path", () => safePath(cwd, "patchy.config.ts"));
  let skills = yield* parse("Read skill names", () => decodeSkills(skillsText));
  const removedSkills: string[] = [];
  const change = Option.isSome(changeText)
    ? yield* parse("Read declaration edit", () => decodeChange(changeText.value))
    : undefined;
  let removedKind: StoredDeclaration["kind"] | undefined;
  let configEdit: typeof ConfigEdit.Type | undefined;
  if (change) {
    const source = yield* fs
      .readFileString(configPath)
      .pipe(
        Effect.mapError(
          (cause) => new LocalError({ message: "Could not read patchy.config.ts.", cause })
        )
      );
    if (change.kind === "remove") {
      const before = yield* Effect.tryPromise({
        try: () => executeConfig(configPath, { resolve: false, source }),
        catch: configFailure
      });
      const declaration = before.uses[change.alias];
      if (!declaration)
        return yield* new LocalError({ message: `No declaration named ${change.alias}.` });
      if (
        declaration.kind === "members" &&
        Object.values(before.tables).some((table) =>
          Object.values(table.columns).some((column) => column.kind === "member")
        )
      )
        return yield* new LocalError({
          code: "invalid_manifest",
          message:
            "Cannot remove members while a t.member() column exists. Remove those columns first."
        });
      removedKind = declaration.kind;
    }
    // Static loading makes every lightweight command load the parser, including delete.
    const { editUses, isUsesEditRefused } = yield* localIO(
      "Load config editor",
      () => import("./editUses.js")
    );
    const edited = yield* Effect.try({
      // The name people know goes in their config; `change` keeps the stored one, which is what an
      // earlier release's child, run to write it, knows.
      try: () =>
        editUses(
          source,
          change.kind === "add"
            ? { ...change, declaration: calledInConfig(change.declaration) }
            : change
        ),
      catch: (cause) =>
        new LocalError({
          message: isUsesEditRefused(cause) ? cause.message : "Could not edit patchy.config.ts.",
          cause
        })
    });
    configEdit = { before: source, after: edited };
  }
  const executed = yield* Effect.tryPromise({
    try: () =>
      executeConfig(configPath, {
        resolve: false,
        ...(configEdit ? { source: configEdit.after } : {})
      }),
    catch: configFailure
  });
  const repo = yield* readRepo(cwd);
  const manifest = {
    ...executed,
    ...(repo.description === undefined ? {} : { description: repo.description })
  };
  const refused = lowerTierUses(manifest);
  // A refused add was never written, so there is nothing in uses to delete.
  if (refused !== undefined)
    return yield* change?.kind === "add"
      ? new LocalError({
          code: "tier_mismatch",
          message: `uses requires tier 2, so patchy.config.ts is unchanged. Set tier 2, then add "${change.alias}" again and reach it from server handlers.`
        })
      : refused;
  if (
    removedKind &&
    !Object.values(manifest.uses).some((declaration) => declaration.kind === removedKind)
  ) {
    const skill = {
      ...connectionSkills,
      models: "patchy-models",
      members: "patchy-members",
      sharedStore: "patchy-shared-stores",
      sharedTable: "patchy-shared-tables"
    }[removedKind];
    if (skills.includes(skill)) removedSkills.push(skill);
    skills = skills.filter((name) => name !== skill);
  }
  const serverModules = manifest.tier === 2 ? yield* discoverServerModules(cwd) : [];
  const client = yield* Api.client(token);
  const generated = yield* client
    .generate({
      payload: {
        release,
        manifest,
        skills,
        serverModules,
        ...(repo.patch === undefined ? {} : { patchId: repo.patch })
      }
    })
    .pipe(Effect.catch((error) => refusal(error, "Generation failed.")));
  removedSkills.push(...omittedSkills(skills, generated.files));
  const uses: Record<string, (typeof Manifest.Type)["uses"][string]> = {};
  const stamps = new Map(generated.uses.map((stamp) => [stamp.alias, stamp]));
  const stampedDeclarations = Object.entries(manifest.uses).filter(
    ([, declaration]) => declaration.kind !== "members"
  );
  if (stamps.size !== generated.uses.length || stamps.size !== stampedDeclarations.length)
    return yield* new LocalError({
      message: "Generation returned an inconsistent declaration set."
    });
  for (const [alias, declaration] of Object.entries(manifest.uses)) {
    if (declaration.kind === "members") {
      uses[alias] = declaration;
      continue;
    }
    const stamp = stamps.get(alias);
    if (!stamp)
      return yield* new LocalError({ message: `Generation returned no stamp for ${alias}.` });
    uses[alias] = { ...declaration, id: stamp.id, revision: stamp.revision };
  }
  // Here in the installed release, so init and an older CLI's refresh write it too.
  yield* declineWorkerdBuild(cwd);
  yield* Output.report(
    {
      generated,
      manifest: { ...manifest, uses },
      removedSkills,
      workerdPin: manifest.tier === 2 ? workerdVersion : null,
      ...(configEdit ? { configEdit } : {})
    },
    []
  );
});

/**
 * Refresh's transaction without its report: the instance's release pinned and installed, then
 * generation, the workerd pin, the toolchain check and the managed files. `patchy pull` runs it on
 * the repo it is writing.
 */
const refreshRepo = Effect.fn("Project.refreshRepo")(function* (
  cwd: string,
  token: Redacted.Redacted,
  change?: Change
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const instance = yield* Instance.Instance;
  const client = yield* Api.client(token);
  const release = yield* client
    .release()
    .pipe(Effect.catch((error) => Api.classify(error, "Could not read the instance release.")));
  const { warnings: syncWarnings } = yield* syncDescription(cwd, token);
  const pin = {
    ...release.package,
    tarball: new URL(release.package.tarball, `${instance.apiUrl}/`).href
  };
  const executable = path.join(cwd, "node_modules/patchy/dist/index.js");
  const { changed, from, pinChanged, warnings, addedCapabilities } =
    yield* Effect.acquireUseRelease(
      localIO("Begin project transaction", () => ManagedProject.begin(cwd)),
      (transaction) =>
        Effect.gen(function* () {
          const indexPath = yield* localIO("Read capability metadata path", () =>
            safePath(cwd, "patchy/_generated/index.json")
          );
          const previousIndex = yield* fs.exists(indexPath).pipe(
            Effect.flatMap((exists) =>
              exists ? fs.readFileString(indexPath) : Effect.succeed("{}")
            ),
            Effect.mapError(
              (cause) =>
                new LocalError({ message: "Could not read the previous SDK capabilities.", cause })
            )
          );
          const previousCapabilities = yield* parse(
            "Read previous SDK capabilities",
            () =>
              new Set((decodeCapabilityIndex(previousIndex).capabilities ?? []).map(({ id }) => id))
          );
          const packagePath = yield* localIO("Read package path", () =>
            safePath(cwd, "package.json")
          );
          const source = yield* fs.readFileString(packagePath).pipe(
            Effect.mapError(
              (cause) =>
                new LocalError({
                  message: "Run this command inside a patch repo created with patchy init.",
                  cause
                })
            )
          );
          const pkg = yield* parse("Read package.json", () => decodePackage(source));
          const dependencies = yield* parse("Read package devDependencies", () =>
            decodeDependencies(pkg.devDependencies)
          );
          const previousPin = dependencies.patchy;
          if (!previousPin)
            return yield* new LocalError({
              message: "package.json must pin patchy as a devDependency."
            });
          let pinChanged = previousPin !== pin.tarball;
          const from = releaseFromPin(previousPin);
          const skills = yield* localIO("Read project skills", () => presentSkills(cwd));
          // An older CLI may have locked this same pin without its integrity, which pnpm refuses.
          yield* recordIntegrity(cwd, pin);
          // A run killed mid-install can leave node_modules on another build of a matching pin.
          const needsInstall =
            pinChanged ||
            transaction.interrupted ||
            !(yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false)));
          if (pinChanged) {
            yield* localIO("Update package pin", () =>
              transaction.setPin("patchy", previousPin, pin.tarball)
            ).pipe(Effect.uninterruptible);
          }
          if (needsInstall) {
            yield* localIO("Preserve previous installation", () =>
              transaction.prepareInstall()
            ).pipe(Effect.uninterruptible);
            yield* install(cwd, pin);
          }
          const result = yield* runInstalledGenerate(cwd, token, release.release, skills, change);
          // The newly installed release chooses the engine pin, not the CLI doing the upgrade.
          const workerdPin = result.workerdPin ?? undefined;
          if (dependencies.workerd !== workerdPin) {
            yield* localIO("Update workerd pin", () =>
              transaction.setPin("workerd", dependencies.workerd, workerdPin)
            ).pipe(Effect.uninterruptible);
            if (!needsInstall)
              yield* localIO("Preserve previous installation", () =>
                transaction.prepareInstall()
              ).pipe(Effect.uninterruptible);
            yield* install(cwd, pin);
            pinChanged = true;
          }
          const generatedIndex = result.generated.files.find(
            (file) => file.path === "patchy/_generated/index.json"
          );
          const capabilities = yield* parse(
            "Read generated SDK capabilities",
            () => decodeCapabilityIndex(generatedIndex?.contents ?? "{}").capabilities
          );
          if (capabilities === undefined)
            return yield* new LocalError({
              message: "Generation returned no SDK capability metadata."
            });
          const addedCapabilities = capabilities.filter(({ id }) => !previousCapabilities.has(id));
          // An install may move this CLI's own folder aside; the installed release runs the check,
          // TypeScript included, so an older CLI refreshing into it relays the same warnings.
          const { warnings: toolchainWarnings } = yield* runToolchain(
            cwd,
            { inspect: release.toolchain },
            path.join(path.dirname(executable), "toolchainChild.js")
          );
          yield* Output.rememberWarnings(toolchainWarnings);
          // The notice is advisory: without an answer from /api/me it names "The company".
          const lookWarnings = yield* lookNotices(
            cwd,
            result.generated.files,
            client.me().pipe(
              Effect.map((identity) => identity.company.name),
              Effect.orElseSucceed(() => "The company")
            )
          );
          const landed = [...lookWarnings, ...result.removedSkills.map(removedSkillNotice)];
          const warnings = [
            ...syncWarnings,
            ...toolchainWarnings,
            ...(yield* primitiveReminders(cwd, result.manifest)),
            ...landed
          ];
          const changed = yield* localIO("Activate generated files", () =>
            transaction.activate(
              result.generated.files,
              manifestFile(result.manifest),
              result.removedSkills,
              result.configEdit
            )
          ).pipe(Effect.uninterruptible);
          yield* Output.rememberWarnings(landed);
          return { changed, from, pinChanged, warnings, addedCapabilities };
        }),
      (transaction, exit) =>
        localIO("Restore project transaction", () => transaction.finish(Exit.isSuccess(exit))).pipe(
          Effect.orDie
        )
    );
  return { release, changed, from, pinChanged, warnings, addedCapabilities };
});

export const refresh = Effect.fn("Project.refresh")(function* (
  cwd: string,
  token: Redacted.Redacted,
  change?: Change
) {
  const { release, changed, from, pinChanged, warnings, addedCapabilities } = yield* refreshRepo(
    cwd,
    token,
    change
  );
  const capabilityNotices = addedCapabilities.map(
    (capability) =>
      `New SDK capability: ${capability.name} (${capability.group}). Entrypoints: ${capability.entrypoints.join(", ")}. Runs: ${capability.runs}. Limits: ${capability.limits}`
  );
  if (change?.kind === "add") {
    yield* Output.report(
      {
        ok: true,
        alias: change.alias,
        // JSON keeps the stored name, whichever name the pinned release wrote in the config.
        declaration: change.declaration,
        generated: changed.generated,
        skills: changed.skills,
        addedCapabilities,
        warnings
      },
      [
        ...warnings,
        `Added ${change.alias}.`,
        ...capabilityNotices,
        ...changed.generated,
        ...changed.fixtures
      ]
    );
  } else if (change?.kind === "remove") {
    yield* Output.report(
      { ok: true, alias: change.alias, removed: [change.alias], addedCapabilities, warnings },
      [
        ...warnings,
        `Removed ${change.alias} and its generated declaration files.${change.alias === "members" ? "" : " The fixture was left in fixtures/."}`,
        ...capabilityNotices
      ]
    );
  } else {
    // Here, not in refreshRepo, so pull and the installed release's children never run it.
    const { globalCli, warnings: machineWarnings } = yield* updateGlobalCli(release.release);
    yield* Output.report(
      {
        ok: true,
        release: { from, to: release.release },
        changed: { pin: pinChanged, ...changed },
        ...(globalCli === undefined ? {} : { globalCli }),
        addedCapabilities,
        warnings: [...warnings, ...machineWarnings]
      },
      [
        ...warnings,
        ...machineWarnings,
        `Refreshed ${from} → ${release.release}.`,
        ...(pinChanged ? ["Updated managed pins and installed the release's dependencies."] : []),
        ...(globalCli === undefined
          ? []
          : [
              `Updated this machine's patchy CLI and skill ${globalCli.from} → ${globalCli.to}. Skill: ${globalCli.skill}`
            ]),
        ...capabilityNotices,
        ...changed.generated,
        ...changed.skills,
        ...changed.fixtures
      ]
    );
  }
});

/** `email/invoices` as its integration and handle; the integration alone has none. */
const split = (name: string) => {
  const slash = name.indexOf("/");
  return slash === -1 ? [name] : [name.slice(0, slash), name.slice(slash + 1)];
};

export const add = Effect.fn("Project.add")(function* (
  cwd: string,
  token: Redacted.Redacted,
  integration: string,
  target: Option.Option<string>,
  as: Option.Option<string>
) {
  if (Option.isSome(as) && !isDefinitionName(as.value))
    return yield* new LocalError({
      message:
        "--as must be a camelCase alias starting with a lowercase letter, containing only letters and digits, and at most 63 characters. For example: --as salesDb"
    });
  const client = yield* Api.client(token);
  const instance = yield* Instance.Instance;
  const [typed = "", handle] = Option.isSome(target) ? [integration] : split(integration);
  const kind = addableKinds.find((name) => name === integrationNamed(typed));
  let declaration: StoredDeclaration;
  let defaultAlias: string;
  if (integration === "members") {
    if (Option.isSome(target) || (Option.isSome(as) && as.value !== "members"))
      return yield* new LocalError({
        message: "Use patchy add members. Its alias is always members."
      });
    declaration = { kind: "members" };
    defaultAlias = "members";
  } else if (kind) {
    const noun = connectionNoun(kind);
    if (Option.isSome(target))
      return yield* new LocalError({
        message: `Use patchy add ${integrationCalled(kind)}/<handle> [--as <alias>].`
      });
    const available = yield* client
      .listConnections({ query: { integrations: Api.decodable } })
      .pipe(Effect.catch((error) => refusal(error, "Could not read the connections.")));
    const named = available.connections.filter(
      (connection) =>
        connection.integration === kind && (handle === undefined || connection.handle === handle)
    );
    const connections = named.filter((connection) => connection.status === "connected");
    // The one role it could mean, listed but stopped, says why as its listing does: paused, or
    // on a paused provider.
    const listed =
      kind === "models" && connections.length === 0 && named.length === 1 ? named[0] : undefined;
    if (connections.length === 0)
      return yield* new RejectedError({
        refusal: {
          ok: false,
          code: "connection_not_connected",
          error:
            listed === undefined
              ? `No connected ${noun}${handle ? ` named ${handle}` : ""}. Ask an admin at ${instance.apiUrl}/settings/integrations.`
              : `models/${listed.handle} isn't connected. ${listed.hint}`
        }
      });
    if (connections.length > 1)
      return yield* new LocalError({
        message: `Choose ${/^[AEIOU]/.test(noun) ? "an" : "a"} ${noun} from patchy list connections:\n${connections.map((connection) => `  patchy add ${connectionName(connection)} · ${connection.description}`).join("\n")}`
      });
    const chosen = connections[0]!.handle;
    declaration = { kind, handle: chosen };
    defaultAlias = connectionAlias(chosen);
  } else if (integration === "shared-table" || integration === "shared-store") {
    const resource = integration === "shared-store" ? "store" : "table";
    const parts = Option.isSome(target) ? target.value.split("/") : [];
    if (parts.length !== 2 || !parts[0] || !parts[1])
      return yield* new LocalError({
        message: `Use patchy add ${integration} <patchId>/<${resource}> [--as <alias>].`
      });
    const notOpenable = {
      refusal: {
        ok: false as const,
        code: "patch_not_openable",
        error: `That shared ${resource} is not available to you. Ask an admin at ${instance.apiUrl}/settings/people.`
      }
    };
    const observed: { status?: number } = {};
    const http = yield* HttpClient.HttpClient;
    const sourceClient = yield* Api.client(token).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.tap(http, (response) =>
          Effect.sync(() => {
            observed.status = response.status;
          })
        )
      )
    );
    const source = yield* sourceClient
      .detail({ params: { patchRef: parts[0] }, query: { state: "all" } })
      .pipe(
        Effect.catch((error) =>
          observed.status === 404
            ? Effect.fail(new RejectedError({ ...notOpenable, cause: error }))
            : refusal(error, "Could not read the shared source.")
        )
      );
    // The instance answered, but its company database was unavailable to list the source's resources.
    if (source.inventory === null)
      return yield* new UnreachableError({
        instanceUrl: instance.apiUrl,
        reason: "response",
        code: "source_unavailable",
        message: "The shared source's inventory is unavailable. Try again later."
      });
    const shared = (
      integration === "shared-store" ? source.inventory.stores : source.inventory.tables
    ).find((entry) => entry.name === parts[1]);
    if (!shared?.declarable) return yield* new RejectedError(notOpenable);
    declaration =
      integration === "shared-store"
        ? { kind: "sharedStore", patchId: source.id, store: shared.name }
        : { kind: "sharedTable", patchId: source.id, table: shared.name };
    defaultAlias = shared.name;
  } else
    return yield* new LocalError({
      message: `Use patchy add members, ${connectionKinds.map((kind) => `patchy add ${integrationCalled(kind)}/<handle>`).join(", ")}, patchy add shared-table <patchId>/<table>, or patchy add shared-store <patchId>/<store>.`
    });
  const alias = Option.getOrElse(as, () => defaultAlias);
  yield* refresh(cwd, token, { kind: "add", alias, declaration });
});

/**
 * The folder init and pull fill: its parent must exist, and it must be absent or empty. Returns the
 * parent's real path, where the staging folder goes.
 */
const emptyTarget = Effect.fn("Project.emptyTarget")(function* (
  dir: string,
  verb: "initialize" | "pull into"
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // realPath on the parent plus safePath refuses a target symlink, including a dangling one.
  const parent = yield* fs
    .realPath(path.dirname(dir))
    .pipe(
      Effect.mapError(
        (cause) => new LocalError({ message: "The parent directory must exist.", cause })
      )
    );
  yield* localIO("Check the target directory", () => safePath(parent, path.basename(dir)));
  const inspectFailed = (cause: unknown) =>
    new LocalError({ message: "Could not inspect the target directory.", cause });
  const exists = yield* fs.exists(dir).pipe(Effect.mapError(inspectFailed));
  if (exists && (yield* fs.readDirectory(dir).pipe(Effect.mapError(inspectFailed))).length > 0)
    return yield* new LocalError({ message: `Refusing to ${verb} an existing tree: ${dir}` });
  return parent;
});

export const init = Effect.fn("Project.init")(function* (
  cwd: string,
  token: Redacted.Redacted,
  directory: Option.Option<string>,
  tier: 1 | 2,
  purposeOption: Option.Option<string>
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const instance = yield* Instance.Instance;
  const client = yield* Api.client(token);
  // Identity and the CLI's release are checked before purpose prompting, directory checks, or
  // any repo writes.
  const identity = yield* client
    .me()
    .pipe(Effect.catch((error) => refusal(error, "Authentication failed.")));
  yield* Output.notice(
    `Instance: ${instance.apiUrl}\nUser: ${identity.user.name} (${identity.user.email})\nCompany: ${identity.company.name} (${identity.company.handle})`
  );
  const release = yield* requireCurrentCli(client);
  let purpose = Option.getOrUndefined(purposeOption);
  while (true) {
    if (purpose === undefined) {
      if ((yield* Login.notWaitingBecause) !== null)
        return yield* new LocalError({
          message: "Supply --purpose <text> when initializing non-interactively."
        });
      purpose = yield* Prompt.run(Prompt.String({ message: "What is this patch for?" })).pipe(
        Effect.catchTags({ QuitError: () => Effect.interrupt })
      );
    }
    const normalized = yield* normalizeDescription(purpose, "The patch's purpose").pipe(
      Effect.result
    );
    if (normalized._tag === "Success") {
      purpose = normalized.success;
      break;
    }
    if ((yield* Login.notWaitingBecause) !== null) return yield* normalized.failure;
    yield* Output.notice(normalized.failure.message);
    purpose = undefined;
  }
  const dir = path.resolve(
    cwd,
    Option.getOrElse(directory, () => ".")
  );
  const parent = yield* emptyTarget(dir, "initialize");
  const candidate = path
    .basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  const name = yield* parse("Choose a project directory with a valid patch name", () =>
    decodeName(candidate.length >= 3 ? candidate : "my-patch")
  );
  const pin = {
    ...release.package,
    tarball: new URL(release.package.tarball, `${instance.apiUrl}/`).href
  };
  const files = starterFiles({
    instance: instance.apiUrl,
    name,
    tier,
    purpose,
    tarball: pin.tarball,
    toolchain: release.toolchain
  });
  yield* Effect.acquireUseRelease(
    fs
      .makeTempDirectory({ directory: parent, prefix: ".patchy-init-" })
      .pipe(
        Effect.mapError(
          (cause) => new LocalError({ message: "Could not stage the project directory.", cause })
        )
      ),
    (staging) =>
      Effect.gen(function* () {
        for (const [name, contents] of Object.entries(files)) {
          const target = path.join(staging, name);
          yield* fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(
              Effect.mapError(
                (cause) => new LocalError({ message: `Could not create ${name}.`, cause })
              )
            );
          yield* fs
            .writeFileString(target, contents, { flag: "wx" })
            .pipe(
              Effect.mapError(
                (cause) => new LocalError({ message: `Could not create ${name}.`, cause })
              )
            );
        }
        yield* install(staging, pin);
        const result = yield* runInstalledGenerate(staging, token, release.release, []);
        if (result.workerdPin !== null) {
          // The installed release, not the launcher, selects the engine for this private stage.
          const pkg = yield* parse("Read starter package", () =>
            decodePackage(files["package.json"]!)
          );
          const dependencies = yield* parse("Read starter dependencies", () =>
            decodeDependencies(pkg.devDependencies)
          );
          yield* fs
            .writeFileString(
              path.join(staging, "package.json"),
              json({ ...pkg, devDependencies: { ...dependencies, workerd: result.workerdPin } })
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new LocalError({ message: "Could not write the release's workerd pin.", cause })
              )
            );
          yield* install(staging, pin);
        }
        const changed = yield* localIO("Write initial generation", () =>
          writeInitialGeneration(staging, result.generated.files, manifestFile(result.manifest))
        );
        yield* localIO("Activate the completed project", () => activateStarter(staging, dir)).pipe(
          Effect.uninterruptible
        );
        yield* Output.report(
          {
            ok: true,
            dir,
            release: release.release,
            tier,
            generated: changed.generated,
            skills: changed.skills,
            installed: true
          },
          [
            `Initialized ${dir} (tier ${tier}, release ${release.release}).`,
            "Dependencies are installed. AGENTS.md and CLAUDE.md were written once.",
            ...(tier === 2
              ? ["The Preact page in src/ calls the hosted handlers in server/."]
              : []),
            ...changed.generated,
            ...changed.skills,
            tier === 2
              ? "Typecheck, then publish to a development instance with invented data to exercise the handlers."
              : "Test with: pnpm patchy dev"
          ]
        );
      }),
    (staging) => fs.remove(staging, { recursive: true, force: true }).pipe(Effect.orDie)
  );
});

/** One argument a shell reads back unchanged: as is when plain, else single-quoted. */
const shellQuote = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

const decodeAnyRepo = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

/**
 * Writes a version's repo snapshot into a new folder and sets it up the way refresh does, so
 * `patchy dev` runs there on today's release. `patchy.json` names this instance, the patch, the
 * version and the cloud description. A file-born page arrives as its one file. When setup can't
 * run, for a patch that isn't live or an install or generation that fails, the files stay and the
 * reason comes back as a warning.
 */
export const pull = Effect.fn("Project.pull")(function* (
  cwd: string,
  token: Redacted.Redacted,
  patchRef: string,
  options: {
    readonly directory: Option.Option<string>;
    readonly version: Option.Option<number>;
    readonly state: Option.Option<"live" | "retired" | "all">;
  }
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const instance = yield* Instance.Instance;
  const client = yield* Api.client(token);
  const identity = yield* client
    .me()
    .pipe(Effect.catch((error) => refusal(error, "Authentication failed.")));
  yield* requireCurrentCli(client);
  const pulled = yield* client
    .pull({
      params: { patchRef },
      query: {
        ...(Option.isSome(options.state) ? { state: options.state.value } : {}),
        ...(Option.isSome(options.version) ? { version: options.version.value } : {})
      }
    })
    .pipe(Effect.catch((error) => refusal(error, "Could not read the patch's repo.")));
  const dir = path.resolve(
    cwd,
    Option.getOrElse(options.directory, () => pulled.name)
  );
  const parent = yield* emptyTarget(dir, "pull into");
  yield* Effect.acquireUseRelease(
    fs
      .makeTempDirectory({ directory: parent, prefix: ".patchy-pull-" })
      .pipe(
        Effect.mapError(
          (cause) => new LocalError({ message: "Could not stage the pulled repo.", cause })
        )
      ),
    (staging) =>
      Effect.gen(function* () {
        for (const file of pulled.files) {
          const target = yield* localIO(`Resolve ${file.path}`, () => safePath(staging, file.path));
          yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(
            Effect.andThen(
              fs.writeFile(target, Buffer.from(file.contents, "base64"), {
                flag: "wx",
                ...(file.executable === true ? { mode: 0o755 } : {})
              })
            ),
            Effect.mapError(
              (cause) => new LocalError({ message: `Could not write ${file.path}.`, cause })
            )
          );
        }
        let notSetUp: string | undefined;
        let release: string | undefined;
        const warnings: string[] = [];
        if (pulled.kind === "repo") {
          const stored = yield* fs
            .readFileString(path.join(staging, "patchy.json"))
            .pipe(Effect.option, Effect.map(Option.flatMap(decodeAnyRepo)));
          yield* replaceFile(
            staging,
            "patchy.json",
            json({
              ...Option.getOrElse(stored, () => ({})),
              instance: instance.apiUrl,
              patch: pulled.patchId,
              version: pulled.versionNumber,
              description: pulled.description,
              descriptionSyncedAt: pulled.descriptionUpdatedAt
            }),
            "Could not write patchy.json."
          );
          if (pulled.state !== "live")
            notSetUp = `${pulled.name} is ${pulled.state}, so its dependencies and generated files weren't set up. Once it's restored, run patchy refresh in ${dir}.`;
          else {
            const refreshed = yield* refreshRepo(staging, token).pipe(Effect.result);
            if (refreshed._tag === "Success") {
              release = refreshed.success.release.release;
              warnings.push(...refreshed.success.warnings);
            } else
              notSetUp = `Its dependencies and generated files weren't set up: ${refreshed.failure.message}\nFix that, then run patchy refresh in ${dir}.`;
          }
        }
        yield* localIO("Activate the pulled repo", () => activateStarter(staging, dir)).pipe(
          Effect.uninterruptible
        );
        const mine = pulled.owner.id === identity.user.id;
        if (notSetUp !== undefined) warnings.push(notSetUp);
        yield* Output.report(
          {
            ok: true,
            dir,
            patchId: pulled.patchId,
            name: pulled.name,
            state: pulled.state,
            versionNumber: pulled.versionNumber,
            kind: pulled.kind,
            files: pulled.files.map((file) => file.path),
            owner: pulled.owner,
            mine,
            setUp: notSetUp === undefined && pulled.kind === "repo",
            ...(release === undefined ? {} : { release }),
            warnings
          },
          [
            `Pulled ${pulled.name} v${pulled.versionNumber} into ${dir} (${pulled.files.length} ${pulled.files.length === 1 ? "file" : "files"}).`,
            ...(pulled.kind === "file"
              ? [
                  `It is one HTML file. Publish a change with: patchy publish ${shellQuote(path.join(dir, pulled.files[0]!.path))} --patch ${pulled.patchId}${instance.source === "flag" ? ` --api-url ${shellQuote(instance.apiUrl)}` : ""}`
                ]
              : release === undefined
                ? []
                : [
                    `Set up on release ${release}: dependencies installed and generated files current. Run pnpm patchy dev there to work on it.`
                  ]),
            ...(mine
              ? []
              : [
                  `Only ${pulled.owner.name} publishes ${pulled.name}. An admin can reassign it to you.`
                ])
          ]
        );
        for (const warning of warnings) yield* Output.warn(`Warning: ${warning}`);
      }),
    (staging) => fs.remove(staging, { recursive: true, force: true }).pipe(Effect.orDie)
  );
});
