import { attioWire, posthogWire, githubWire } from "@patchy/api";
import { postgresWire } from "@patchy/api";
import { readHandlers } from "@patchy/integrations/dev";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { WIRE_VERSION } from "@patchy/api";
import type { PatchInventory } from "@patchy/api";
import {
  CompanyDatabases,
  Inventory,
  PgliteCompanyDatabases,
  ResourceChanges
} from "@patchy/company-database/dev";
import { FilesystemContentStore } from "@patchy/content-store";
import { Cryptography } from "@patchy/core";
import {
  ConnectionStore,
  ConnectionStoreDev,
  DevDoor,
  AttioOperations,
  NotionOperations,
  PostHogOperations,
  GithubOperations,
  ImapDev,
  ModelsDev,
  PidgeonDev,
  PostgresDev,
  PostgresExecution,
  PostgresOperations
} from "@patchy/integrations/dev";
import { Files, Members, TableOperations, Tables, SubscriptionReads } from "@patchy/primitives";
import { Binding, LoadedVersions, Wakes, me } from "@patchy/runtime/core";
import { Runtime, StreamLimits, Subscriptions } from "@patchy/runtime/dev";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FixtureMissing, type Prepared } from "./devPreparation.js";
import { safePath } from "./ManagedProject.js";
import * as DevExecution from "./devExecution.js";
import * as DevLog from "./devLog.js";
import * as DevMembers from "./devMembers.js";

export class StateUnavailable extends Schema.TaggedError<StateUnavailable>()(
  "DevStateUnavailable",
  {
    path: Schema.String,
    cause: Schema.Defect()
  }
) {
  override get message() {
    return `Could not prepare local dev state at ${this.path}.`;
  }
}
export class SharedFixtureInvalid extends Schema.TaggedError<SharedFixtureInvalid>()(
  "SharedFixtureInvalid",
  {
    path: Schema.String,
    cause: Schema.Defect()
  }
) {
  override get message() {
    return `Could not load the shared fixture at ${this.path}.`;
  }
}

const resourceChanges = Layer.effect(
  ResourceChanges.ResourceChanges,
  Effect.map(Wakes.Wakes, (wakes) => ResourceChanges.ResourceChanges.of({ publish: wakes.publish }))
).pipe(Layer.provideMerge(Wakes.layer));
const versionId = "ver_000000000000000000000000";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const epoch = DateTime.toDateUtc(DateTime.makeUnsafe(0));
const fixtureContentTypes: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html"
};
const SchemaState = Schema.Struct({
  companyId: Schema.String,
  patchId: Schema.String,
  owned: Schema.String,
  shared: Schema.Record(Schema.String, Schema.String)
});
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(SchemaState));
const checkedPath = (root: string, relative: string) =>
  Effect.tryPromise({
    try: () => safePath(root, relative),
    catch: (cause) => new StateUnavailable({ path: relative, cause })
  });

/** Translate the published cumulative metadata into the exact input to Tables.diff. */
const baselineSnapshot = (
  patchId: string,
  baseline: typeof PatchInventory.Type
): Inventory.Snapshot =>
  new Inventory.Snapshot({
    patchId,
    schemaRevision: baseline.schemaRevision,
    createdAt: epoch,
    tables: Object.entries(baseline.tables).map(
      ([name, definition]) =>
        new Inventory.Table({
          patchId,
          name,
          description: definition.description,
          resourceRevision: "0",
          // Inventory responses always carry the stored live boolean (unlike manifests, which default true via `isShared`).
          shared: definition.shared === true,
          createdAt: epoch
        })
    ),
    columns: Object.entries(baseline.tables).flatMap(([table, definition]) =>
      Object.entries(definition.columns).map(([name, column]) => {
        const defaultKind = !Object.hasOwn(column, "default")
          ? null
          : column.kind === "timestamp" && column.default === "now"
            ? "now"
            : "constant";
        return new Inventory.Column({
          patchId,
          table,
          name,
          kind: column.kind,
          refTable: column.kind === "ref" ? column.table : null,
          optional: column.optional === true,
          defaultKind,
          defaultValue: defaultKind === "constant" ? column.default : null
        });
      })
    ),
    indexes: Object.entries(baseline.tables).flatMap(([table, definition]) =>
      Object.entries(definition.indexes).map(
        ([name, index]) =>
          new Inventory.Index({
            patchId,
            table,
            name,
            columns: index.columns,
            unique: index.unique === true
          })
      )
    ),
    stores: Object.entries(baseline.files).map(
      ([name, definition]) =>
        new Inventory.Store({
          patchId,
          name,
          description: definition.description,
          // Inventory responses always carry the stored live boolean (unlike manifests, which default true via `isShared`).
          shared: definition.shared === true,
          resourceRevision: "0"
        })
    )
  });

interface LocalState {
  readonly stampPath: string;
  readonly stamp: string;
  readonly initialize: boolean;
  readonly changed: boolean;
  readonly changedSources: ReadonlySet<string>;
  readonly version: LoadedVersions.LoadedVersion;
  readonly versions: ReadonlyMap<string, LoadedVersions.LoadedVersion>;
  readonly fixtures: ReadonlyArray<{
    readonly patchId: string;
    readonly path: string;
    readonly contents: string;
  }>;
  readonly storeFixtures: ReadonlyArray<{
    readonly patchId: string;
    readonly store: string;
    readonly path: string;
    readonly files: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  }>;
}

export interface Options extends DevExecution.Options {
  /** How dev reaches integrations that read the real connection: the instance, with this key. */
  readonly instance: DevDoor.Instance;
  /** Shows a write dev simulated instead of sending, such as a Pidgeon reply; text by default. */
  readonly simulated?: (write: PidgeonDev.Simulated) => Effect.Effect<void>;
}

const make = Effect.fn("DevResources.make")(function* (
  prepared: Prepared,
  state: LocalState,
  options: Options
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tables = yield* Tables.Tables;
  const databases = yield* CompanyDatabases.CompanyDatabases;
  const inventory = yield* Inventory.Inventory;
  const pglite = yield* PgliteClient.PgliteClient;
  const companyId = prepared.identity.company.id;
  yield* databases.claim(companyId);
  yield* databases.ensureReady(companyId);
  const seeded = new Set<string>();
  for (const version of state.versions.values()) {
    const baseline =
      version.patchId === prepared.patchId && prepared.baseline !== undefined
        ? {
            ...version.manifest,
            tables: prepared.baseline.tables,
            files: prepared.baseline.files,
            uses: Tables.inventoryReferences(prepared.baseline.tables)
          }
        : undefined;
    yield* databases.withCompany(companyId)(
      CompanyDatabases.withPatchLock(version.patchId)(
        Effect.gen(function* () {
          const snapshot = yield* inventory.read(version.patchId);
          const compatible = yield* Effect.gen(function* () {
            if (baseline !== undefined) yield* tables.diff(baseline, snapshot);
            yield* tables.diff(version.manifest, snapshot);
          }).pipe(Effect.as(true), Effect.catchTags({ NotAdditive: () => Effect.succeed(false) }));
          if (snapshot !== null && (!compatible || state.changedSources.has(version.patchId))) {
            const sql = yield* CompanyDatabases.CompanyConnection;
            yield* sql.unsafe(
              `DROP SCHEMA IF EXISTS ${Inventory.quoteIdentifier(Inventory.namespace(version.patchId))} CASCADE`
            );
            yield* sql`DELETE FROM patchy.patches WHERE patch_id = ${version.patchId}`;
            seeded.add(version.patchId);
          }
          if (snapshot === null || state.initialize) seeded.add(version.patchId);
          // Data-dependent refusals from the real provisioner remain refusals, not a reason to erase rows.
          if (baseline !== undefined) yield* tables.provision(version.patchId, baseline);
          yield* tables.provision(version.patchId, version.manifest);
        })
      )
    );
  }
  for (const fixture of state.fixtures) {
    if (!seeded.has(fixture.patchId)) continue;
    yield* Effect.tryPromise({
      try: () =>
        pglite.pglite.transaction(async (sql) => {
          await sql.exec(
            `SET LOCAL search_path TO ${Inventory.quoteIdentifier(Inventory.namespace(fixture.patchId))}, pg_catalog`
          );
          await sql.exec(fixture.contents);
        }),
      catch: (cause) => new SharedFixtureInvalid({ path: fixture.path, cause })
    });
  }
  const fileHandlers = yield* Files.makeLocal;
  for (const fixture of state.storeFixtures) {
    const source = state.versions.get(fixture.patchId)!;
    const publisher = {
      user: prepared.identity.user,
      company: prepared.identity.company,
      admin: prepared.identity.role === "admin"
    };
    const binding = Binding.Binding.of({
      ...source,
      identity: publisher,
      principal: { userId: prepared.identity.user.id },
      reauthorize: Effect.succeed(publisher),
      correlationId: "dev-shared-fixture"
    });
    yield* databases.withCompany(companyId)(
      Effect.gen(function* () {
        const sql = yield* CompanyDatabases.CompanyConnection;
        yield* sql`WITH removed AS (
          DELETE FROM patchy.files
          WHERE patch_id = ${fixture.patchId} AND store = ${fixture.store}
          RETURNING 1
        )
        UPDATE patchy.stores SET resource_revision = resource_revision + 1
        WHERE patch_id = ${fixture.patchId} AND name = ${fixture.store}
          AND EXISTS (SELECT 1 FROM removed)`;
      })
    );
    for (const file of fixture.files) {
      const bytes = yield* fs.readFile(file.path);
      yield* fileHandlers["files.put"]
        .run(
          {
            store: fixture.store,
            name: file.name,
            contentType:
              fixtureContentTypes[path.extname(file.name).toLowerCase()] ??
              "application/octet-stream"
          },
          bytes
        )
        .pipe(
          Effect.provideService(Binding.Binding, binding),
          Effect.mapError((cause) => new SharedFixtureInvalid({ path: fixture.path, cause }))
        );
    }
  }
  const postgres = yield* PostgresOperations.makeHandlers;
  const simulated = options.simulated ?? ((write) => DevLog.simulated(write, false));
  const handlers = {
    me,
    ...(yield* TableOperations.make),
    ...(yield* Members.make),
    ...fileHandlers,
    ...(yield* readHandlers(postgresWire, { fixture: postgres })),
    // PostHog, Pidgeon, Attio, IMAP and GitHub have no fixture: their reads go to the real connection,
    // through the instance, and Pidgeon's writes are simulated here, reaching neither. A model
    // role's calls go there too, and are made for real.
    ...(yield* readHandlers(posthogWire, {
      instance: options.instance,
      notDeclared: () => new PostHogOperations.ConnectionNotDeclared({})
    })),
    ...(yield* ModelsDev.handlers(options.instance)),
    ...(yield* readHandlers(attioWire, {
      instance: options.instance,
      notDeclared: () => new AttioOperations.ConnectionNotDeclared({})
    })),
    ...(yield* ImapDev.handlers(options.instance, yield* Files.makeStagingLocal)),
    ...(yield* readHandlers(githubWire, {
      instance: options.instance,
      notDeclared: () => new GithubOperations.ConnectionNotDeclared({})
    })),
    ...(yield* NotionOperations.devHandlers(options.instance, prepared.metadata.notion, simulated)),
    ...(yield* PidgeonDev.handlers(
      options.instance,
      prepared.metadata.pidgeon,
      options.simulated ?? ((write) => DevLog.simulated(write, false))
    ))
  };
  if (state.changed || state.initialize) yield* fs.writeFileString(state.stampPath, state.stamp);
  return { handlers, version: state.version };
});

/** Local databases and bytes are disposable; the server's published inventory is authority. */
export const prepare = Effect.fn("DevResources.prepare")(function* (
  prepared: Prepared,
  root: string,
  stateDir: string,
  options: Options
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cryptography = yield* Cryptography.Cryptography;
  const local = yield* checkedPath(root, path.relative(root, stateDir));
  yield* fs.makeDirectory(local, { recursive: true });
  const companyDir = yield* checkedPath(local, "company");
  const contentDir = yield* checkedPath(local, "content");
  const stampPath = yield* checkedPath(local, "schema.json");
  const tables = yield* Tables.make.pipe(
    Effect.provide(Inventory.layer.pipe(Layer.provide(resourceChanges)))
  );
  yield* tables.diff(
    prepared.manifest,
    prepared.baseline === undefined ? null : baselineSnapshot(prepared.patchId, prepared.baseline)
  );
  const version: LoadedVersions.LoadedVersion = {
    patchId: prepared.patchId,
    versionId,
    companyId: prepared.identity.company.id,
    manifest: prepared.manifest,
    scope: "company",
    wireVersion: WIRE_VERSION
  };
  let currentVersion = version;
  const versions = new Map<string, LoadedVersions.LoadedVersion>([[prepared.patchId, version]]);
  const fixtures: Array<{ patchId: string; path: string; contents: string }> = [];
  const storeFixtures: Array<LocalState["storeFixtures"][number]> = [];
  for (const [alias, entry] of Object.entries(prepared.metadata.shared)) {
    const { declaration } = entry;
    const existing = versions.get(declaration.patchId);
    let sourceTables = existing?.manifest.tables ?? {};
    let sourceFiles = existing?.manifest.files ?? {};
    if ("tables" in entry) {
      const relative = `fixtures/shared-${alias}.sql`;
      const fixturePath = yield* checkedPath(root, relative);
      if (!(yield* fs.exists(fixturePath))) return yield* new FixtureMissing({ path: relative });
      const contents = yield* fs.readFileString(fixturePath);
      fixtures.push({ patchId: declaration.patchId, path: relative, contents });
      sourceTables = { ...entry.tables, ...sourceTables };
    } else {
      const relative = `fixtures/shared-${alias}`;
      const fixturePath = yield* checkedPath(root, relative);
      if (!(yield* fs.exists(fixturePath)) || (yield* fs.stat(fixturePath)).type !== "Directory")
        return yield* new FixtureMissing({ path: relative });
      const files: Array<{ name: string; path: string }> = [];
      const directories = [""];
      while (directories.length > 0) {
        const directory = directories.pop()!;
        const absolute =
          directory === "" ? fixturePath : yield* checkedPath(fixturePath, directory);
        for (const child of yield* fs.readDirectory(absolute)) {
          const name = directory === "" ? child : `${directory}/${child}`;
          const file = yield* checkedPath(fixturePath, name);
          const stat = yield* fs.stat(file);
          if (stat.type === "Directory") directories.push(name);
          else if (stat.type === "File" && name !== "README.md") files.push({ name, path: file });
        }
      }
      storeFixtures.push({
        patchId: declaration.patchId,
        store: entry.declaration.store,
        path: relative,
        files
      });
      sourceFiles = { ...sourceFiles, [entry.declaration.store]: entry.definition };
    }
    versions.set(declaration.patchId, {
      ...version,
      patchId: declaration.patchId,
      manifest: {
        ...prepared.manifest,
        tables: sourceTables,
        files: sourceFiles,
        uses: Tables.inventoryReferences(sourceTables)
      }
    });
  }
  // Check every declared path before opening a database, including declarations sharing a connection.
  for (const { declaration } of Object.values(prepared.metadata.postgres)) {
    const relative = `fixtures/postgres-${declaration.handle}.sql`;
    const fixturePath = yield* checkedPath(root, relative);
    if (!(yield* fs.exists(fixturePath))) return yield* new FixtureMissing({ path: relative });
    yield* checkedPath(local, `postgres-${declaration.id}`);
    yield* checkedPath(local, `postgres-${declaration.id}.json`);
  }
  const shared: Record<string, string> = Object.create(null);
  for (const { declaration } of Object.values(prepared.metadata.shared)) {
    if (Object.hasOwn(shared, declaration.patchId)) continue;
    shared[declaration.patchId] = yield* cryptography.sha256(
      encodeJson({
        declarations: Object.values(prepared.metadata.shared).filter(
          (item) => item.declaration.patchId === declaration.patchId
        ),
        fixtures: fixtures.filter((item) => item.patchId === declaration.patchId)
      })
    );
  }
  const owned = yield* cryptography.sha256(
    encodeJson({
      tables: prepared.manifest.tables,
      files: prepared.manifest.files,
      baseline: prepared.baseline
    })
  );
  const stamp = encodeJson({
    companyId: version.companyId,
    patchId: version.patchId,
    owned,
    shared
  });
  const previous = yield* fs.readFileString(stampPath).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error)
    })
  );
  const previousState = decodeState(previous);
  const changed = previous !== stamp;
  const initialize =
    Option.isNone(previousState) ||
    previousState.value.companyId !== version.companyId ||
    previousState.value.patchId !== version.patchId ||
    // Unpublished owned schema changes recreate everything; shared fixture edits refresh only their source below.
    (prepared.baseline === undefined && previousState.value.owned !== owned) ||
    !(yield* fs.exists(companyDir));
  const changedSources = new Set(
    Object.keys(shared).filter(
      (patchId) =>
        Option.isNone(previousState) || previousState.value.shared[patchId] !== shared[patchId]
    )
  );
  if (initialize) {
    yield* fs.remove(stampPath, { force: true });
    yield* fs.remove(companyDir, { recursive: true, force: true });
    yield* fs.remove(contentDir, { recursive: true, force: true });
  } else if (Option.isSome(previousState) && changedSources.size > 0) {
    // Forget changed sources before recreating them, so a fixture that fails to seed is retried next start.
    yield* fs.writeFileString(
      stampPath,
      encodeJson({
        ...previousState.value,
        shared: Object.fromEntries(
          Object.entries(previousState.value.shared).filter(
            ([patchId]) => !changedSources.has(patchId)
          )
        )
      })
    );
  }
  const find: LoadedVersions.LoadedVersions["Service"]["find"] = (patchId, requestedVersion) => {
    if (requestedVersion !== undefined)
      return Effect.succeed(
        patchId === version.patchId && requestedVersion === version.versionId
          ? Option.some({ ...currentVersion, patchTier: currentVersion.manifest.tier })
          : Option.none()
      );
    return Effect.succeed(
      Option.map(Option.fromUndefinedOr(versions.get(patchId)), (loaded) => ({
        ...loaded,
        patchTier: loaded.manifest.tier
      }))
    );
  };
  // Who opens each shared source, as the instance would decide: the developer every one, since
  // generation read them as them; the guest none, since a source's rows are its company's; any
  // colleague, on none of the developer's teams, those open to the whole company.
  const teamOnly = new Set(
    Object.values(prepared.metadata.shared).flatMap((entry) =>
      entry.companyWide === false ? [entry.declaration.patchId] : []
    )
  );
  const opens = (patchId: string, userId: string) =>
    patchId === version.patchId ||
    userId === prepared.identity.user.id ||
    (userId !== DevMembers.guest.id && !teamOnly.has(patchId));
  const loaded = Layer.succeed(
    LoadedVersions.LoadedVersions,
    LoadedVersions.LoadedVersions.of({
      findForViewer: (patchId, viewer) =>
        opens(patchId, viewer.userId) ? find(patchId) : Effect.succeed(Option.none()),
      find
    })
  );
  const connections = new Map<string, ConnectionStoreDev.DevConnection>();
  const workerInputs = new Map<string, Prepared["metadata"]["postgres"][string]>();
  for (const { declaration, snapshot } of Object.values(prepared.metadata.postgres)) {
    if (connections.has(declaration.id)) continue;
    connections.set(declaration.id, {
      connection: {
        id: declaration.id,
        companyId: version.companyId,
        integration: "postgres",
        handle: declaration.handle,
        description: "Local fixture",
        mode: "company",
        status: "connected",
        blockGuests: false,
        display: { host: "local", port: 5432, database: declaration.handle, role: "fixture" },
        credentialRevision: 1,
        metadataRevision: declaration.revision,
        lastTestedAt: null,
        lastDiscoveredAt: null,
        createdBy: prepared.identity.user.id
      } satisfies ConnectionStore.Connection,
      snapshots: [
        { revision: declaration.revision, metadata: { integration: "postgres", snapshot } }
      ]
    });
    workerInputs.set(declaration.id, { declaration, snapshot });
  }
  const postgres = Layer.effect(
    PostgresExecution.Execution,
    Effect.gen(function* () {
      const workers = yield* LayerMap.make((id: string) => {
        const { declaration, snapshot } = workerInputs.get(id)!;
        return PostgresDev.dev(snapshot, {
          connectionId: declaration.id,
          handle: declaration.handle,
          root,
          stateDir: local
        });
      });
      const executions = new Map<string, PostgresExecution.Execution["Service"]>();
      for (const id of workerInputs.keys()) {
        const context = yield* workers.contextEffect(id);
        executions.set(id, Context.get(context, PostgresExecution.Execution));
      }
      return PostgresExecution.Execution.of({
        hold: (first, deadline, admit, use) => {
          const execution = executions.get(first.id);
          return execution === undefined
            ? Effect.fail(new PostgresExecution.AccessDenied({}))
            : execution.hold(first, deadline, admit, use);
        }
      });
    })
  );
  const resources = Layer.mergeAll(
    PgliteCompanyDatabases.layer({ companyId: version.companyId, dataDir: companyDir }),
    Inventory.layer,
    loaded,
    DevMembers.layer(prepared.identity),
    ConnectionStoreDev.layer([...connections.values()]),
    postgres,
    FilesystemContentStore.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ PATCHY_STORAGE_DIR: contentDir }))
      )
    )
  );
  const context = yield* Layer.build(
    Layer.mergeAll(Tables.layer, SubscriptionReads.layerDev).pipe(
      Layer.provideMerge(resources),
      Layer.provideMerge(resourceChanges)
    )
  );
  const preparedResources = yield* make(
    prepared,
    {
      stampPath,
      stamp,
      initialize,
      changed,
      changedSources,
      version,
      versions,
      fixtures,
      storeFixtures
    },
    options
  ).pipe(Effect.provideContext(context));
  if (version.manifest.tier === 2) {
    // Each installed server binding is the next build, the first one 1.
    let build = 0;
    const execution = yield* DevExecution.make(
      version,
      preparedResources.handlers,
      { ...options, workerdFrom: root },
      (next) => {
        currentVersion = next;
        build++;
        versions.set(next.patchId, next);
      }
    ).pipe(Effect.provideContext(context));
    return {
      handlers: preparedResources.handlers,
      get version() {
        return currentVersion;
      },
      /** The installed binding's build. Read beside `version`, the two always agree. */
      get build() {
        return build;
      },
      context: Context.merge(context, execution.context),
      stage: execution.stage
    };
  }
  const subscriptionContext = yield* Layer.build(
    Subscriptions.layer.pipe(Layer.provide(StreamLimits.layerLocal))
  ).pipe(Effect.provideContext(context));
  return {
    ...preparedResources,
    build: 0,
    context: Context.merge(context, subscriptionContext),
    stage: () => Effect.fail(new Runtime.InvocationUnavailable())
  };
});
