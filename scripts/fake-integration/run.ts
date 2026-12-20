// @effect-diagnostics nodeBuiltinImport:off -- It bundles, writes and loads the guest as a publish would.
/**
 * The fake integration end to end: declared, generated, published, called, simulated in dev,
 * invoked through the built guest, and rendered on its page and in the CLI. It runs only in the
 * workspace copy `integrationCatalogs.test.ts` makes, where the fake integration and the catalogs
 * generated for it exist; the copy typechecks it, the repo does not.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Analytics } from "../../packages/analytics/src/index.js";
import { Companies, Looks, Users } from "../../packages/companies/src/index.js";
import { Patches } from "../../packages/patches/src/index.js";
import { Deployment, NodeCryptography, WhatsNew } from "../../packages/core/src/index.js";
import { Binding, FileStaging } from "../../packages/runtime/src/core.js";
import { Files } from "../../packages/primitives/src/index.js";
import { PostgresExecution } from "../../packages/integrations/src/dev.js";
import * as ConnectionPage from "../../packages/integrations/src/ConnectionPage.js";
import * as ImapSessions from "../../packages/integrations/src/imap/Sessions.js";
import {
  CURRENT_RELEASE,
  MANIFEST_VERSION,
  WIRE_VERSION,
  DeclarationMetadata,
  GenerationManifest,
  Manifest,
  RuntimeCall
} from "../../packages/api/src/index.js";
import * as Fixtures from "../../packages/patches/src/test/fixtures.js";
import * as Generation from "../../packages/sdk/src/Generation.js";
import * as Content from "../../packages/patches/src/Content.js";
import * as LoadedVersions from "../../packages/patches/src/LoadedVersions.js";
import * as CallbackGateway from "../../packages/runtime/src/CallbackGateway.js";
import * as InvocationCapabilities from "../../packages/runtime/src/InvocationCapabilities.js";
import * as CallbackFixtures from "../../packages/runtime/src/test/callbacks.js";
import { extractHandlerDescriptors } from "../../packages/patchy/src/handlerDescriptors.js";
import type { createGuest } from "../../packages/patchy/src/server.js";
import { guestAliases, serverEntry } from "../../packages/patchy/src/serverBuild.js";
import * as IntegrationCatalog from "../../packages/integrations/src/IntegrationCatalog.js";
import * as Fake from "../../packages/integrations/src/fake/Operations.js";
import { integrationDevHandlers } from "../../packages/patchy/src/integrationDev.generated.js";
import { fake } from "../../packages/patchy/src/integrationConfig.generated.js";
import { integrationDetailLines } from "../../packages/patchy/src/integrationCli.generated.js";
import * as demo from "./server/demo.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const decodeGenerationManifest = Schema.decodeUnknownEffect(GenerationManifest);
const decodeMetadata = Schema.decodeUnknownEffect(DeclarationMetadata);
const decodeManifest = Schema.decodeUnknownEffect(Manifest);
const decodeCall = Schema.decodeUnknownEffect(RuntimeCall);

/** The guest a publish would build for these aliases: the same entry and bundler, loaded here. */
const bundleServer = async (aliases: ReturnType<typeof guestAliases>) => {
  const built = await build({
    stdin: {
      contents: serverEntry(
        path.join(root, "packages/patchy/src/server.ts"),
        path.join(root, "scripts/fake-integration"),
        ["demo"],
        [],
        aliases
      ),
      resolveDir: root,
      sourcefile: "fake-server-entry.ts",
      loader: "ts"
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    conditions: ["development"],
    // As the release bundler does: config's optional Node executor is a separate entry.
    plugins: [
      {
        name: "execute-config",
        setup: (builder) =>
          builder.onResolve({ filter: /^\.\/executeConfig\.js$/ }, (args) => ({
            path: args.path,
            external: true
          }))
      }
    ],
    logLevel: "silent"
  });
  const server = built.outputFiles[0]!.text;
  const file = path.join(root, "server.mjs");
  await writeFile(file, server);
  const loaded: { readonly default: ReturnType<typeof createGuest> } = await import(
    /* @vite-ignore */ pathToFileURL(file).href
  );
  return { server, guest: loaded.default };
};

const layer = Layer.mergeAll(
  Companies.layer,
  Content.layer,
  LoadedVersions.layer,
  Looks.layer,
  Users.layer,
  PostgresExecution.layer,
  ImapSessions.layer
).pipe(
  Layer.provideMerge(
    Patches.layer.pipe(
      Layer.provideMerge(Analytics.layerNoop),
      Layer.provideMerge(Fixtures.database)
    )
  ),
  Layer.provideMerge(Fixtures.database),
  Layer.provideMerge(Analytics.layerNoop),
  Layer.provideMerge(Fixtures.memoryStore().layer),
  Layer.provideMerge(NodeCryptography.layer),
  Layer.provideMerge(NodeFileSystem.layer),
  Layer.provideMerge(NodePath.layer),
  Layer.provideMerge(FetchHttpClient.layer),
  Layer.provideMerge(Deployment.layerDevelopment)
);

export const run = Effect.gen(function* () {
  const identity = Fixtures.identities.admin;
  const sql = yield* SqlClient.SqlClient;
  const snapshot = { label: "Fake workspace", access: "write" };
  yield* sql`INSERT INTO connections
    (id, company_id, integration, handle, description, mode, status, display, credentials, key_id,
     credential_revision, metadata_revision, created_by)
    VALUES ('conn_fake', ${identity.company.id}, 'fake', 'probe', 'Fake registration', 'company',
     'connected', ${JSON.stringify(snapshot)}::jsonb, 'unused', 'test', 1, 1, ${identity.user.id})`;
  yield* sql`INSERT INTO connection_snapshots (connection_id, company_id, integration, revision, snapshot)
    VALUES ('conn_fake', ${identity.company.id}, 'fake', 1, ${JSON.stringify(snapshot)}::jsonb)`;

  // Declared and generated: Generation reads the fake's skill from the copy's SDK skills.
  const unresolved = yield* decodeGenerationManifest({
    manifestVersion: MANIFEST_VERSION,
    release: CURRENT_RELEASE,
    tier: 2,
    tables: {},
    files: {},
    uses: { probe: fake("probe") }
  });
  const generated = yield* Generation.generate(
    identity.company.id,
    { release: CURRENT_RELEASE, manifest: unresolved, serverModules: [], skills: [] },
    identity.user.id
  );
  const probe = generated.metadata.fake.probe;
  assert.ok(probe);
  assert.equal(probe.snapshot.label, "Fake workspace");
  assert.ok(
    generated.files.some(
      (file) => file.path.endsWith("uses/probe.ts") && file.contents.includes('"probe"')
    )
  );
  yield* decodeMetadata(generated.metadata);

  // Published, then called as the published patch: the write is sent once.
  const manifest = yield* decodeManifest({
    ...unresolved,
    handlers: extractHandlerDescriptors({ demo }),
    uses: { probe: probe.declaration }
  });
  const aliases = guestAliases(manifest.uses);
  assert.deepEqual(aliases.integrations, { probe: "fake" });
  const { server, guest } = yield* Effect.promise(() => bundleServer(aliases));
  const publication = yield* (yield* Content.Content).publish(
    Fixtures.publishInput(identity, { manifest, server })
  );
  const loaded = Option.getOrThrow(
    yield* (yield* LoadedVersions.make).findForViewer(publication.patchId, {
      companyId: identity.company.id,
      userId: identity.user.id
    })
  );
  yield* decodeCall({
    patchId: loaded.patchId,
    versionId: loaded.versionId,
    principal: { userId: identity.user.id },
    wire: WIRE_VERSION,
    op: "fake.write",
    args: { connection: "probe", value: "published" }
  });
  const viewer = { user: identity.user, company: identity.company, admin: true };
  const binding = Binding.Binding.of({
    ...loaded,
    principal: { userId: identity.user.id },
    identity: viewer,
    reauthorize: Effect.succeed(viewer),
    correlationId: "fake-registration"
  });
  const staging = yield* Files.makeStagingLocal;
  const handlers = yield* IntegrationCatalog.makeHandlers.pipe(
    Effect.provideService(FileStaging.FileStaging, staging)
  );
  const capabilities = yield* InvocationCapabilities.make;
  const gateway = yield* CallbackGateway.make(handlers).pipe(
    Effect.provideService(InvocationCapabilities.InvocationCapabilities, capabilities)
  );
  const capability = yield* CallbackFixtures.issue(capabilities, { kind: "action", binding });
  const published = yield* gateway.callback(capability.token, capability.attempt, {
    op: "fake.write",
    args: { connection: "probe", value: "published" }
  });
  assert.deepEqual(published, { ok: true, value: { value: "published" } });
  assert.equal(Fake.state.sends, 1);

  // Simulated in dev: logged, and not sent again.
  const logs: Array<unknown> = [];
  const dev = yield* integrationDevHandlers(
    { apiUrl: "https://unused.example", token: Option.none() },
    generated.metadata,
    (write) => Effect.sync(() => logs.push(write))
  ).pipe(Effect.provideService(FileStaging.FileStaging, staging));
  const simulated = yield* dev["fake.write"]!.run({ connection: "probe", value: "dev" }).pipe(
    Effect.provideService(Binding.Binding, binding)
  );
  assert.deepEqual(simulated, { value: "simulated:dev" });
  assert.equal(Fake.state.sends, 1);
  assert.equal(logs.length, 1);

  // The built guest's handler reaches the fake's client through its callback.
  const callbacks: Array<unknown> = [];
  const response = yield* Effect.promise(() =>
    guest.fetch(
      new Request("https://guest/invoke", {
        method: "POST",
        body: JSON.stringify({
          wire: 1,
          type: "invoke",
          handler: "demo.write",
          args: {},
          viewer
        })
      }),
      undefined,
      {
        props: {
          invocationId: "inv_fake",
          callbacks: {
            call: async (operation) => {
              callbacks.push(operation);
              return { ok: true, value: { value: "guest" } };
            }
          }
        }
      }
    )
  );
  assert.deepEqual(yield* Effect.promise(() => response.json()), {
    ok: true,
    value: { value: "guest" }
  });
  assert.deepEqual(callbacks, [
    { op: "fake.write", args: { connection: "probe", value: "guest" } }
  ]);

  // Rendered on its connection page and in the CLI's detail.
  const page = yield* ConnectionPage.read(
    {
      ...identity,
      whatsNewSeen: 0,
      whatsNew: WhatsNew.everything,
      singleKeyShortcuts: true,
      tellPatchy: true
    },
    { kind: "view", id: "conn_fake", tab: "overview" },
    new URLSearchParams()
  );
  assert.ok(page.body.includes("Fake workspace"));
  assert.ok(page.body.includes("Fake records"));
  assert.deepEqual(
    integrationDetailLines(
      {
        integration: "fake",
        handle: "probe",
        description: "",
        status: "connected",
        snapshot: null
      },
      []
    ),
    ["Fake details"]
  );
}).pipe(Effect.provide(layer), Effect.scoped);
