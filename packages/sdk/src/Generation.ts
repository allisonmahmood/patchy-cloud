// @effect-diagnostics nodeBuiltinImport:off — Node's file-URL conversion locates packaged release skills.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { fileURLToPath } from "node:url";
import {
  CURRENT_RELEASE,
  type DeclarationMetadata,
  Generated,
  GenerateRequest,
  MANIFEST_VERSION,
  isManagedOutputPath,
  type LookFiles,
  type LookRestore,
  type LookRevision,
  type ModelRoleKind,
  type TableDefinition,
  usesRefusal
} from "@patchy/api";
import { Looks } from "@patchy/companies";
import {
  Attio,
  ConnectionStore,
  Github,
  Imap,
  ModelsGenerate,
  Notion,
  Pidgeon,
  Postgres,
  PostHog
} from "@patchy/integrations";
import type { CompanyDatabases } from "@patchy/company-database";
import { Audiences, Patches } from "@patchy/patches";
import { sdkCapabilities, sdkCapabilitiesMarkdown } from "./sdkCapabilities.js";
import { generateClient, generateSharedStoreClient } from "./generateClient.js";
import { generateServer } from "./generateServer.js";

export class ReleaseMismatch extends Schema.TaggedError<ReleaseMismatch>()("SdkReleaseMismatch", {
  release: Schema.String
}) {
  readonly code = "release_mismatch" as const;
  override get message() {
    return `Release ${this.release} does not match ${CURRENT_RELEASE}. Run: pnpm patchy refresh`;
  }
}
export class UnsupportedManifestVersion extends Schema.TaggedError<UnsupportedManifestVersion>()(
  "UnsupportedManifestVersion",
  { version: Schema.Int }
) {
  readonly code = "invalid_manifest" as const;
  override get message() {
    return `Generation refused: manifest version ${this.version} is not supported.`;
  }
}
export class UnsafeGeneratedPath extends Schema.TaggedError<UnsafeGeneratedPath>()(
  "UnsafeGeneratedPath",
  { path: Schema.String }
) {
  readonly code = "invalid_manifest" as const;
  override get message() {
    return "Generation refused: an output path is outside the managed project set.";
  }
}
const labels = {
  postgres: "Postgres",
  posthog: "PostHog",
  pidgeon: "Pidgeon",
  attio: "Attio",
  imap: "Email (IMAP)",
  github: "GitHub",
  notion: "Notion"
} as const;
export class ConnectionNotConnected extends Schema.TaggedError<ConnectionNotConnected>()(
  "SdkConnectionNotConnected",
  {
    integration: Schema.Literals([
      "postgres",
      "posthog",
      "pidgeon",
      "attio",
      "imap",
      "github",
      "models",
      "notion"
    ]),
    handle: Schema.String,
    /**
     * Why a model role listed to the caller can't serve, as discovery says: paused itself, its
     * provider paused, or its provider of an integration this server doesn't know; never named.
     */
    stopped: Schema.optionalKey(
      Schema.Literals(["paused", "provider paused", "provider unavailable"])
    )
  }
) {
  readonly code = "connection_not_connected" as const;
  override get message() {
    if (this.integration !== "models")
      return `${labels[this.integration]} connection ${this.handle} is not connected. Ask an administrator at /settings/integrations.`;
    switch (this.stopped) {
      case "paused":
        return `Model role ${this.handle} is paused. Ask an administrator to resume it at /settings/integrations/models.`;
      case "provider paused":
        return `Model role ${this.handle}'s model provider is paused. Ask an administrator to resume the provider at /settings/integrations/models.`;
      case "provider unavailable":
        return `Model role ${this.handle}'s model provider isn't available on this server.`;
      case undefined:
        return `No model role ${this.handle} you can build with. Ask an administrator at /settings/integrations.`;
    }
  }
}
export class PatchNotOpenable extends Schema.TaggedError<PatchNotOpenable>()(
  "SdkPatchNotOpenable",
  {
    patchId: Schema.String,
    table: Schema.optionalKey(Schema.String),
    store: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect())
  }
) {
  readonly code = "patch_not_openable" as const;
  override get message() {
    const resource = this.store ?? this.table;
    const kind = this.store === undefined ? "table" : "store";
    return `Patch or shared ${kind} ${this.patchId}${resource === undefined ? "" : `/${resource}`} is not openable. Ask its owner or an administrator at /settings/people.`;
  }
}
/** Below tier 2 a patch declares no `uses`; generation resolves nothing for it. */
export class TierMismatch extends Schema.TaggedError<TierMismatch>()("SdkTierMismatch", {
  tier: Schema.Int,
  aliases: Schema.Array(Schema.String)
}) {
  readonly code = "tier_mismatch" as const;
  override get message() {
    return usesRefusal(this.tier, this.aliases)!;
  }
}
export type GenerationRefused =
  | ReleaseMismatch
  | TierMismatch
  | UnsupportedManifestVersion
  | UnsafeGeneratedPath
  | ConnectionNotConnected
  | PatchNotOpenable;
export class GenerationUnavailable extends Schema.TaggedError<GenerationUnavailable>()(
  "GenerationUnavailable",
  {
    stage: Schema.Literals([
      "connection-list",
      "connection-snapshot",
      "shared-table",
      "shared-store",
      "release-skill",
      "release-skill-template"
    ]),
    resource: Schema.String.check(Schema.isMaxLength(256)),
    cause: Schema.optional(Schema.Defect())
  }
) {
  override get message() {
    return `Project generation ${this.stage} is unavailable for ${JSON.stringify(this.resource)}.`;
  }
}

const sharedSourceErrors = (
  declaration: Exclude<
    (typeof GenerateRequest.Type)["manifest"]["uses"][string],
    {
      kind:
        | "postgres"
        | "posthog"
        | "pidgeon"
        | "attio"
        | "imap"
        | "github"
        | "models"
        | "notion"
        | "members";
    }
  >
) => {
  const source =
    declaration.kind === "sharedStore"
      ? { store: declaration.store }
      : { table: declaration.table };
  const unavailable = (cause: unknown) =>
    Effect.fail(
      new GenerationUnavailable({
        stage: declaration.kind === "sharedStore" ? "shared-store" : "shared-table",
        resource: `${declaration.patchId}/${source.store ?? source.table}`.slice(0, 256),
        cause
      })
    );
  return {
    SqlError: Effect.die,
    CompanyIdentityMismatch: Effect.die,
    CompanyDatabaseError: unavailable,
    CompanyDatabaseNotReady: unavailable,
    PatchNotOpenable: (cause: unknown) =>
      Effect.fail(new PatchNotOpenable({ patchId: declaration.patchId, ...source, cause }))
  };
};

const coreSkills = ["patchy-loop", "patchy-look", "patchy-tables", "patchy-files"];
const knownSkills = [
  ...coreSkills,
  "patchy-preact",
  "patchy-hotkeys",
  "patchy-server",
  "patchy-postgres",
  "patchy-posthog",
  "patchy-pidgeon",
  "patchy-attio",
  "patchy-imap",
  "patchy-github",
  "patchy-notion",
  "patchy-models",
  "patchy-shared-tables",
  "patchy-shared-stores",
  "patchy-members"
];
const root = "patchy/_generated";
const templateMarker = /<!-- [a-z-]+ -->/g;
const shipped = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

/** Who restored the current look, when and why, as the `patchy-look` skill says it. */
const restoreState = (restored: Looks.Restore, what: string) =>
  `${restored.by.name} restored ${what} on ${restored.at.toISOString().slice(0, 10)}${restored.note === null ? "" : `: ${restored.note}`}.`;

/**
 * What the `patchy-look` skill says the repo's look is: the company's current revision, or the
 * Patchy look as Patchy's default, which is no company's and carries no logo, and who restored
 * it when a restore set it.
 */
const lookState = (look: Looks.Current | null, restored: Looks.Restore | null) =>
  look === null
    ? `${restored === null ? "" : `${restoreState(restored, "the company to no look")} `}The company has no look yet, so pages start in the Patchy look, Patchy's default, whose brief is below. It isn't the company's: it comes without a logo, so leave out the logo wherever the brief shows one, its recipes included, because Patchy's mark is not the company's. \`patchy refresh\` or a new \`patchy dev\` start brings in the company's own look once an admin publishes one.`
    : `This is the company's look, revision ${look.revision}, published by ${look.author.name}: ${look.note}.${restored === null ? "" : ` ${restoreState(restored, "it")}`} Pages start in it, and its brief is below. ${look.files["logo.svg"] === undefined ? "It has no logo." : "Its logo is `patchy/_generated/logo.svg`."}`;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const columnType = (
  column: (typeof TableDefinition.Type)["columns"][string],
  patchId: string
): string => {
  const base =
    column.kind === "integer" || column.kind === "number"
      ? "number"
      : column.kind === "boolean"
        ? "boolean"
        : column.kind === "json"
          ? "unknown"
          : column.kind === "ref"
            ? `Id<${JSON.stringify(`${patchId}/${column.table}`)}>`
            : "string";
  return `${base}${column.optional ? " | null" : ""}`;
};
const sharedClient = (source: Patches.SharedTable): string => {
  const indexes = { ...source.definition.indexes };
  for (const [name, column] of Object.entries(source.definition.columns)) {
    if (column.kind === "ref" && !Object.hasOwn(indexes, name)) indexes[name] = { columns: [name] };
  }
  return `import { createSharedTable } from "patchy/client";
import type { Call, QueryRegistry, ReadTable } from "patchy/client";
import type { Id } from "patchy/config";
export interface Row {
  readonly id: Id<${JSON.stringify(source.id)}>;
  readonly createdAt: string;
  readonly updatedAt: string;
${Object.entries(source.definition.columns)
  .map(
    ([name, column]) =>
      `  readonly [${JSON.stringify(name)}]: ${columnType(column, source.patchId)};`
  )
  .join("\n")}
}
type Indexes = ${JSON.stringify(indexes)};
export type Client = ReadTable<Row, Indexes>;
export function createClient(alias: string, call: Call, queries: QueryRegistry): Client { return createSharedTable<Row, Indexes>(alias, call, queries); }
`;
};
const definitionContext = (title: string, definition: unknown) =>
  `# ${title}\n\nThis is generated metadata, never business rows. Edit patchy.config.ts for owned definitions, then run patchy refresh.\n\n\`\`\`json\n${json(definition)}\`\`\`\n`;

export const generate = Effect.fn("Generation.generate")(function* (
  companyId: string,
  request: typeof GenerateRequest.Type,
  viewerId: string
): Effect.fn.Return<
  typeof Generated.Type,
  GenerationRefused | CompanyDatabases.Busy | GenerationUnavailable,
  ConnectionStore.ConnectionStore | Patches.Patches | Looks.Looks | FileSystem.FileSystem
> {
  const connections = yield* ConnectionStore.ConnectionStore;
  const patches = yield* Patches.Patches;
  const looks = yield* Looks.Looks;
  const fs = yield* FileSystem.FileSystem;
  if (request.release !== CURRENT_RELEASE || request.manifest.release !== CURRENT_RELEASE)
    return yield* new ReleaseMismatch({
      release: request.release !== CURRENT_RELEASE ? request.release : request.manifest.release
    });
  if (request.manifest.manifestVersion !== MANIFEST_VERSION)
    return yield* new UnsupportedManifestVersion({ version: request.manifest.manifestVersion });
  const aliases = Object.keys(request.manifest.uses);
  if (usesRefusal(request.manifest.tier, aliases) !== undefined)
    return yield* new TierMismatch({ tier: request.manifest.tier, aliases });
  // A present skill this release doesn't ship, as after a rollback past the release that added
  // it, is left out and never read as a path; the CLI removes its folder.
  const skills = new Set([
    ...coreSkills,
    ...request.skills.filter((skill) => knownSkills.includes(skill))
  ]);
  if (request.manifest.tier === 1 || request.manifest.tier === 2) {
    skills.add("patchy-preact");
    skills.add("patchy-hotkeys");
  }
  if (request.manifest.tier === 2) skills.add("patchy-server");
  else skills.delete("patchy-server");
  if (request.manifest.uses.members?.kind === "members") skills.add("patchy-members");
  else skills.delete("patchy-members");
  // A model role's skill comes only with a role that resolves below, never from the request.
  skills.delete("patchy-models");
  // Whether everyone in the company can open a source the viewer just could, so `patchy dev`'s
  // colleague, on none of their teams, reads it too.
  const companyWide = (patchId: string) =>
    patches.findForViewer(patchId, { companyId, userId: viewerId }).pipe(
      Effect.map(
        (source) =>
          Option.isSome(source) &&
          Audiences.admits(source.value.patch.audience, { active: true, teamIds: [] })
      ),
      Effect.catchTags({ SqlError: Effect.die })
    );
  if (request.patchId !== undefined) {
    const existing = yield* patches
      .findForViewer(request.patchId, { companyId, userId: viewerId })
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
    if (Option.isNone(existing) || existing.value.patch.companyId !== companyId)
      return yield* new PatchNotOpenable({ patchId: request.patchId });
  }
  const files = new Map<string, string>();
  const uses: Array<
    (typeof Generated.Type)["uses"][number] & {
      declaration: (typeof GenerateRequest.Type)["manifest"]["uses"][string];
      /** The declaration's builder skill, such as `patchy-models` for a model role. */
      skill?: string;
      context: string;
      client: string;
      fixture?: string;
      /** A model role's kind, which the build hands the guest so the client has its one call. */
      modelKind?: ModelRoleKind;
    }
  > = [];
  const declarations: Array<{
    kind: "table" | "files";
    name: string;
    definition: unknown;
    skill: string;
    context: string;
  }> = [];
  const shared: Record<string, string> = Object.create(null);
  const metadata: {
    postgres: Record<string, (typeof DeclarationMetadata.Type)["postgres"][string]>;
    posthog: Record<string, (typeof DeclarationMetadata.Type)["posthog"][string]>;
    pidgeon: Record<string, (typeof DeclarationMetadata.Type)["pidgeon"][string]>;
    attio: Record<string, (typeof DeclarationMetadata.Type)["attio"][string]>;
    imap: Record<string, (typeof DeclarationMetadata.Type)["imap"][string]>;
    github: Record<string, (typeof DeclarationMetadata.Type)["github"][string]>;
    models: Record<string, (typeof DeclarationMetadata.Type)["models"][string]>;
    notion: Record<string, (typeof DeclarationMetadata.Type)["notion"][string]>;
    shared: Record<string, (typeof DeclarationMetadata.Type)["shared"][string]>;
  } = {
    postgres: Object.create(null),
    posthog: Object.create(null),
    pidgeon: Object.create(null),
    attio: Object.create(null),
    imap: Object.create(null),
    github: Object.create(null),
    models: Object.create(null),
    notion: Object.create(null),
    shared: Object.create(null)
  };
  const factories: Record<string, string> = Object.create(null);
  const available = Object.values(request.manifest.uses).some(
    (entry) =>
      entry.kind === "postgres" ||
      entry.kind === "posthog" ||
      entry.kind === "pidgeon" ||
      entry.kind === "attio" ||
      entry.kind === "imap" ||
      entry.kind === "github" ||
      entry.kind === "models" ||
      entry.kind === "notion"
  )
    ? yield* connections.list(companyId, viewerId).pipe(
        Effect.mapError(
          (cause) =>
            new GenerationUnavailable({
              stage: "connection-list",
              resource: companyId.slice(0, 256),
              cause
            })
        )
      )
    : [];
  for (const [alias, declaration] of Object.entries(request.manifest.uses)) {
    if (declaration.kind === "members") continue;
    const context = `${root}/context/${alias}.md`;
    const client = `${root}/uses/${alias}.ts`;
    if (
      declaration.kind === "postgres" ||
      declaration.kind === "posthog" ||
      declaration.kind === "pidgeon" ||
      declaration.kind === "attio" ||
      declaration.kind === "imap" ||
      declaration.kind === "github" ||
      declaration.kind === "models" ||
      declaration.kind === "notion"
    ) {
      // A role is listed only while the host's Models switch is on, so it resolves only then,
      // and only while its provider serves it too: as discovery reads it and publish checks it.
      const named = available.find(
        (entry) => entry.integration === declaration.kind && entry.handle === declaration.handle
      );
      const connection = named !== undefined && ConnectionStore.serving(named) ? named : undefined;
      if (connection === undefined) {
        // A role listed but stopped says why, as discovery does.
        const stopped =
          named?.integration !== "models"
            ? undefined
            : named.status !== "connected"
              ? ("paused" as const)
              : named.role.provider === null
                ? ("provider unavailable" as const)
                : ("provider paused" as const);
        return yield* new ConnectionNotConnected({
          integration: declaration.kind,
          handle: declaration.handle,
          ...(stopped === undefined ? {} : { stopped })
        });
      }
      const resolved = {
        handle: connection.handle,
        id: connection.id,
        revision: connection.metadataRevision
      };
      const stored = yield* connections.snapshot(companyId, resolved.id, resolved.revision).pipe(
        Effect.mapError(
          (cause) =>
            new GenerationUnavailable({
              stage: "connection-snapshot",
              resource: `${resolved.id}@${resolved.revision}`.slice(0, 256),
              cause
            })
        )
      );
      const described = { ...resolved, description: connection.description };
      let fixture: string | undefined;
      if (stored.integration === "postgres") {
        const declared = { kind: "postgres" as const, ...resolved };
        metadata.postgres[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = Postgres.postgres.generate(
          { ...described, kind: "postgres" },
          stored.snapshot
        );
        fixture = `fixtures/postgres-${connection.handle}.sql`;
        files.set(client, output.client);
        files.set(context, output.context);
        files.set(fixture, output.fixture);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-postgres/SKILL.md",
          context,
          client,
          fixture
        });
        skills.add("patchy-postgres");
      } else if (stored.integration === "pidgeon") {
        // Pidgeon has no fixture: its mail can't be invented to resemble the real address, so
        // dev reads the real one.
        const declared = { kind: "pidgeon" as const, ...resolved };
        metadata.pidgeon[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = Pidgeon.pidgeon.generate({ ...described, kind: "pidgeon" }, stored.snapshot);
        files.set(client, output.client);
        files.set(context, output.context);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-pidgeon/SKILL.md",
          context,
          client
        });
        skills.add("patchy-pidgeon");
      } else if (stored.integration === "attio") {
        // Attio has no fixture: hand-written CRM rows wouldn't resemble a company's, so dev reads
        // the real workspace.
        const declared = { kind: "attio" as const, ...resolved };
        metadata.attio[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = Attio.attio.generate({ ...described, kind: "attio" }, stored.snapshot);
        files.set(client, output.client);
        files.set(context, output.context);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-attio/SKILL.md",
          context,
          client
        });
        skills.add("patchy-attio");
      } else if (stored.integration === "imap") {
        // IMAP has no fixture: mail a builder's agent invents never resembles a company's, so dev
        // reads the real mailbox.
        const declared = { kind: "imap" as const, ...resolved };
        metadata.imap[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = Imap.imap.generate({ ...described, kind: "imap" }, stored.snapshot);
        files.set(client, output.client);
        files.set(context, output.context);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-imap/SKILL.md",
          context,
          client
        });
        skills.add("patchy-imap");
      } else if (stored.integration === "notion") {
        const declared = { kind: "notion" as const, ...resolved };
        metadata.notion[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = Notion.generate(declared, stored.snapshot);
        files.set(client, output.client);
        files.set(context, output.context);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-notion/SKILL.md",
          context,
          client
        });
        skills.add("patchy-notion");
      } else if (stored.integration === "github") {
        // GitHub has no fixture: invented CI runs and pull requests never resemble a company's,
        // so dev reads the real repositories.
        const declared = { kind: "github" as const, ...resolved };
        metadata.github[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = Github.github.generate({ ...described, kind: "github" }, stored.snapshot);
        files.set(client, output.client);
        files.set(context, output.context);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-github/SKILL.md",
          context,
          client
        });
        skills.add("patchy-github");
      } else if (stored.integration === "models") {
        // A role has no fixture: dev calls the real one. Its kind decides the client's one call.
        const declared = { kind: "models" as const, ...resolved };
        metadata.models[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = ModelsGenerate.generate({ ...described, kind: "models" }, stored.snapshot);
        files.set(client, output.client);
        files.set(context, output.context);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-models/SKILL.md",
          context,
          client,
          modelKind: stored.snapshot.kind
        });
        skills.add("patchy-models");
      } else if (stored.integration === "posthog") {
        // PostHog has no fixture: dev reads the real connection.
        const declared = { kind: "posthog" as const, ...resolved };
        metadata.posthog[alias] = { declaration: declared, snapshot: stored.snapshot };
        const output = PostHog.posthog.generate({ ...described, kind: "posthog" }, stored.snapshot);
        files.set(client, output.client);
        files.set(context, output.context);
        uses.push({
          alias,
          id: resolved.id,
          revision: resolved.revision,
          declaration: declared,
          skill: ".agents/skills/patchy-posthog/SKILL.md",
          context,
          client
        });
        skills.add("patchy-posthog");
      } else
        // A snapshot of another integration isn't the connection declared.
        return yield* new ConnectionNotConnected({
          integration: declaration.kind,
          handle: declaration.handle
        });
      factories[alias] = `./uses/${alias}.js`;
    } else if (declaration.kind === "sharedStore") {
      const source = yield* patches
        .sharedStore(declaration.patchId, declaration.store, companyId, viewerId)
        .pipe(Effect.catchTags(sharedSourceErrors(declaration)));
      const fixture = `fixtures/shared-${alias}/README.md`;
      const resolved = { ...declaration, id: source.id, revision: source.schemaRevision };
      metadata.shared[alias] = {
        declaration: resolved,
        definition: source.definition,
        companyWide: yield* companyWide(declaration.patchId)
      };
      files.set(client, generateSharedStoreClient());
      files.set(
        context,
        definitionContext(`Shared file store ${alias}`, { ...source, fixture }) +
          "\nThe whole store is read-only. Queries provide list and stat; actions also provide get bytes. Every read checks source access and sharing live.\n"
      );
      files.set(
        fixture,
        `# Shared files from ${source.patchId}/${source.store}\n\nPut invented files here to stand in for the source store ${source.store}. Subdirectories become part of each file name. Dev loads this directory at start and skips README.md metadata. Content types come from file extensions, ignoring case: svg, png, jpg, jpeg, gif, webp, pdf, txt, csv, json and html. Other extensions or no extension use application/octet-stream; bytes are not inspected or changed. Edit these files and restart dev to reload them. Refresh preserves an existing fixture directory. Production files and authority changes are not simulated.\n`
      );
      shared[alias] = `./uses/${alias}.js`;
      skills.add("patchy-shared-stores");
      uses.push({
        alias,
        id: source.id,
        revision: source.schemaRevision,
        declaration: resolved,
        skill: ".agents/skills/patchy-shared-stores/SKILL.md",
        context,
        client,
        fixture
      });
    } else {
      const source = yield* patches
        .sharedTable(declaration.patchId, declaration.table, companyId, viewerId)
        .pipe(Effect.catchTags(sharedSourceErrors(declaration)));
      const fixture = `fixtures/shared-${alias}.sql`;
      const resolved = { ...declaration, id: source.id, revision: source.schemaRevision };
      metadata.shared[alias] = {
        declaration: resolved,
        tables: source.tables,
        uses: source.uses,
        companyWide: yield* companyWide(declaration.patchId)
      };
      files.set(client, sharedClient(source));
      files.set(
        context,
        definitionContext(`Shared table ${alias}`, { ...source, fixture }) +
          "\nRead-only: get, getMany and indexed list. Sharing and source access are checked live.\n"
      );
      files.set(
        fixture,
        `-- Agent-authored synthetic rows for ${source.id}; no production rows are fetched.\n-- Local table: ${quote(`p_${source.patchId}`)}.${quote(source.table)}\n-- System columns: id text, createdAt timestamptz, updatedAt timestamptz.\n${Object.entries(
          source.definition.columns
        )
          .map(
            ([name, column]) =>
              `-- ${quote(name)}: ${column.kind}${column.optional ? " nullable" : " required"}${Object.hasOwn(column, "default") ? ` default ${JSON.stringify(column.default)}` : ""}`
          )
          .join("\n")}\n-- Write INSERT statements into the quoted local table above.\n`
      );
      shared[alias] = `./uses/${alias}.js`;
      skills.add("patchy-shared-tables");
      uses.push({
        alias,
        id: source.id,
        revision: source.schemaRevision,
        declaration: resolved,
        skill: ".agents/skills/patchy-shared-tables/SKILL.md",
        context,
        client,
        fixture
      });
    }
  }
  for (const [name, definition] of Object.entries(request.manifest.tables)) {
    const context = `${root}/context/table-${name}.md`;
    files.set(context, definitionContext(`Owned table ${name}`, definition));
    declarations.push({
      kind: "table",
      name,
      definition,
      skill: ".agents/skills/patchy-tables/SKILL.md",
      context
    });
  }
  for (const [name, definition] of Object.entries(request.manifest.files)) {
    const context = `${root}/context/files-${name}.md`;
    files.set(context, definitionContext(`File store ${name}`, definition));
    declarations.push({
      kind: "files",
      name,
      definition,
      skill: ".agents/skills/patchy-files/SKILL.md",
      context
    });
  }
  // The look's three managed files ride every generation, so refresh and dev start pick up a new
  // revision. With no company look, the Patchy look stands in without a logo or a stamp.
  const { current: look, restored } = yield* looks
    .read(companyId)
    .pipe(Effect.catchTags({ SqlError: Effect.die }));
  const lookFiles: typeof LookFiles.Type = look?.files ?? looks.patchyLook;
  files.set(`${root}/look.css`, lookFiles["look.css"]);
  if (lookFiles["logo.svg"] !== undefined) files.set(`${root}/logo.svg`, lookFiles["logo.svg"]);
  // Each template's marked sections and what fills them; a missing marker is a broken release.
  const templates = new Map<string, ReadonlyMap<string, () => string>>([
    ["patchy-loop", new Map([["<!-- sdk-capabilities -->", () => sdkCapabilitiesMarkdown]])],
    [
      "patchy-look",
      new Map([
        ["<!-- look-state -->", () => lookState(look, restored)],
        ["<!-- look-brief -->", () => lookFiles["LOOK.md"].trim()]
      ])
    ]
  ]);
  const skillFiles = [];
  for (const name of [...skills].sort()) {
    const path = `.agents/skills/${name}/SKILL.md`;
    const contents = yield* fs
      .readFileString(shipped(`skills/${name}/SKILL.md`))
      .pipe(
        Effect.mapError(
          (cause) => new GenerationUnavailable({ stage: "release-skill", resource: path, cause })
        )
      );
    const sections = templates.get(name);
    if (sections !== undefined && [...sections.keys()].some((marker) => !contents.includes(marker)))
      return yield* new GenerationUnavailable({ stage: "release-skill-template", resource: path });
    // One pass over the template: a filled note or brief is never searched for markers, and a
    // replacer function keeps a brief's `$&` or `$1` as text.
    files.set(
      path,
      sections === undefined
        ? contents
        : contents.replace(templateMarker, (marker) => sections.get(marker)?.() ?? marker)
    );
    skillFiles.push({ name, path });
  }
  files.set(`${root}/client.ts`, generateClient({ tier: request.manifest.tier }));
  if (request.manifest.tier === 2) {
    files.set(
      `${root}/server.ts`,
      generateServer({
        modules: request.serverModules,
        shared,
        connections: factories
      })
    );
  }
  files.set(
    `${root}/README.md`,
    "# Generated Patchy files\n\nDo not edit this directory. Edit patchy.config.ts, then run patchy refresh. Import patchy from ./client.js; index.json lists definitions, declarations, revision stamps, skills, contexts and release capabilities. look.css, and logo.svg when the look has one, are the look a page starts in: the company's, or the Patchy look when it has none. .agents/skills/patchy-look/SKILL.md explains them; index.json's look names their revision, null for the Patchy look, and its lookRestore who last restored the look, when and why. manifest.json is written locally by the CLI, never by the server.\n\nInstall already ran during patchy init. Test with patchy dev. Fixtures contain synthetic local data only. Deleting .patchy/ destroys local rows and files; it does not delete company data.\n"
  );
  files.set(
    `${root}/index.json`,
    json({
      release: CURRENT_RELEASE,
      manifestVersion: MANIFEST_VERSION,
      ...(request.patchId ? { patchId: request.patchId } : {}),
      declarations,
      uses,
      skills: skillFiles,
      capabilities: sdkCapabilities,
      // The revision look.css came from, as `patchy look --json` shows it; null for the Patchy look.
      look:
        look === null
          ? null
          : ({
              revision: look.revision,
              author: look.author,
              createdAt: look.createdAt.toISOString(),
              note: look.note
            } satisfies typeof LookRevision.Encoded),
      // The company's latest restore, as `patchy look --json` shows it; null after a publish.
      lookRestore:
        restored === null
          ? null
          : ({
              ...restored,
              at: restored.at.toISOString()
            } satisfies typeof LookRestore.Encoded)
    })
  );
  for (const path of files.keys()) {
    if (!isManagedOutputPath(path)) return yield* new UnsafeGeneratedPath({ path });
  }
  return {
    ok: true as const,
    files: [...files].map(([path, contents]) => ({ path, contents })),
    metadata,
    uses: uses.map(({ alias, id, revision }) => ({ alias, id, revision }))
  };
});
