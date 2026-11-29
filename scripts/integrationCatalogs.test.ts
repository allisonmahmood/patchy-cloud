// @effect-diagnostics nodeBuiltinImport:off -- Build an isolated program against generated registration catalogs.
import { build } from "esbuild";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";
import { integrations } from "./integration-manifest.mjs";
import { renderCatalogs } from "./generate-integration-catalogs.mjs";
import { loadWires } from "./integration-catalogs/wires.mjs";
import { typecheckTree } from "./integrationTree.js";
import { serverEntry, type GuestAliases } from "../packages/patchy/src/serverBuild.js";

class MissingDevelopmentExport extends Schema.TaggedError<MissingDevelopmentExport>()(
  "MissingDevelopmentExport",
  { module: Schema.String }
) {
  override get message() {
    return `No development export for ${this.module}`;
  }
}

const root = fileURLToPath(new URL("../", import.meta.url));

// The provider and all of its facets exist only in this test. Catalog generation receives the
// same one entry a production provider adds; the test substitutes generated files, not consumers.
const fake = {
  name: "fake",
  symbol: "Fake",
  apiExports: ["fake"],
  client: "./integrations/fake/Client.js"
};
// Its modules are typed against the facet interfaces, each checking itself as a real provider's
// does, and are typechecked with the catalogs that list them before anything runs.
const sources: Record<string, string> = {
  "scripts/fake-patch/server/demo.ts": `
    import { bindServer } from "../../../packages/patchy/src/server.js";
    import { t } from "../../../packages/patchy/src/config.js";
    export const write = bindServer().action({
      description: "Write a test value through Fake.",
      args: {},
      result: t.json(),
      handler: (ctx) => ctx.connections.probe.write("guest")
    });
  `,
  "packages/api/src/fake.ts": `
    import * as Schema from "effect/Schema";
    import { integrationWire } from "./integrationWire.js";
    export const FakeSnapshot = Schema.Struct({ label: Schema.String, access: Schema.Literals(["read", "write"]) });
    export type FakeSnapshot = typeof FakeSnapshot.Type;
    const input = Schema.Struct({ value: Schema.String });
    const guest = Schema.Struct({ connection: Schema.String, value: Schema.String });
    const output = Schema.Struct({ value: Schema.String });
    export const fakeWire = integrationWire({
      name: "fake",
      label: "Fake",
      operations: {
        read: { op: "fake.read", access: "read", liveDev: true, input, guest, output, argsLimitId: "runtime.postgres.bytes" },
        write: { op: "fake.write", access: "write", input, guest, output, argsLimitId: "runtime.postgres.bytes" }
      }
    });
  `,
  "packages/api/src/fakeRegistration.ts": `
    import { FakeSnapshot } from "./fake.js";
    import * as IntegrationSchema from "./integrationSchema.js";
    export const snapshot = FakeSnapshot;
    export const declaration = IntegrationSchema.declaration("fake");
    export const generationDeclaration = IntegrationSchema.generationDeclaration(declaration);
    export const detail = IntegrationSchema.detail("fake", snapshot.fields);
    export const metadata = IntegrationSchema.optionalMetadata(declaration, snapshot);
    export type Facet = IntegrationSchema.Satisfies<IntegrationSchema.Registration<"fake">, typeof import("./fakeRegistration.js")>;
  `,
  "packages/integrations/src/fake/Exports.ts": `export {};`,
  "packages/integrations/src/fake/DevExports.ts": `export * as FakeOperations from "./Operations.js";`,
  "packages/integrations/src/fake/Source.ts": `
    import * as Context from "effect/Context";
    import * as Effect from "effect/Effect";
    import * as Layer from "effect/Layer";
    export const state = { sends: 0 };
    export class Source extends Context.Service<Source, {
      readonly send: (input: { readonly value: string }) => Effect.Effect<{ readonly value: string }>;
    }>()("@patchy/integrations/fake/Source") {}
    export const layer = Layer.succeed(Source, Source.of({
      send: (input) => Effect.sync(() => { state.sends++; return { value: input.value }; })
    }));
  `,
  "packages/integrations/src/fake/Registration.ts": `
    import * as Effect from "effect/Effect";
    import * as Schema from "effect/Schema";
    import type * as SqlClient from "effect/sql/SqlClient";
    import type * as Statement from "effect/sql/Statement";
    import { FakeSnapshot as Snapshot } from "@patchy/api";
    import { detailFields, fields, stampDetail } from "../ConnectionFields.js";
    import type * as Facets from "../IntegrationFacets.js";
    export { Snapshot };
    export const Display = Schema.Struct({ label: Schema.String, access: Schema.Literals(["read", "write"]) });
    export const Connection = Schema.Struct({ ...fields, integration: Schema.Literal("fake"), display: Display });
    export const Metadata = Schema.Struct({ integration: Schema.Literal("fake"), snapshot: Snapshot });
    export const SnapshotDetail = Schema.Struct({ ...detailFields, integration: Schema.Literal("fake"), snapshot: Schema.NullOr(Snapshot) });
    export type ConnectionError = never;
    export const target = (display: typeof Display.Type) => display.label;
    export const discoveryDeadlineId = "notion.discovery.deadline" as const;
    export const credentialsReady: (connection: typeof Connection.Type) => Effect.Effect<void> = () => Effect.void;
    export const describeDetail = (
      row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
      stamp: { readonly revision: number; readonly takenAt: string } | null
    ) => stampDetail(row, stamp);
    export const columns: (sql: SqlClient.SqlClient) => Statement.Fragment = (sql) => sql\`\`;
    export type Facet = Facets.Satisfies<Facets.Registration<"fake">, typeof import("./Registration.js")>;
  `,
  "packages/integrations/src/fake/Lifecycle.ts": `
    import * as Effect from "effect/Effect";
    import * as Simple from "../SimpleLifecycle.js";
    import type * as Facets from "../IntegrationFacets.js";
    import { Source } from "./Source.js";
    const display = { label: "Fake workspace", access: "write" as const };
    export const make = Effect.gen(function* () {
      yield* Source;
      return yield* Simple.make("fake", {
        test: () => Effect.succeed({ integration: "fake" as const, display }),
        inspect: () => Effect.succeed({
          target: { integration: "fake" as const, display },
          metadata: { integration: "fake" as const, snapshot: display }
        })
      });
    });
    export type Facet = Facets.Satisfies<Facets.Lifecycle, typeof import("./Lifecycle.js")>;
  `,
  "packages/integrations/src/fake/Testing.ts": `
    import type * as Facets from "../IntegrationFacets.js";
    export { layer as defaultLayer } from "./Source.js";
    export type Facet = Facets.Satisfies<Facets.Testing, typeof import("./Testing.js")>;
  `,
  "packages/integrations/src/fake/Operations.ts": `
    import * as Effect from "effect/Effect";
    import * as Option from "effect/Option";
    import { fakeWire, type DeclarationMetadata, type FakeSnapshot } from "@patchy/api";
    import { Binding, Runtime, WriteDispatch } from "@patchy/runtime/core";
    import * as Call from "../Call.js";
    import * as ConnectionStore from "../ConnectionStore.js";
    import type * as DevDoor from "../DevDoor.js";
    import * as DevHandlers from "../DevHandlers.js";
    import type * as Facets from "../IntegrationFacets.js";
    import { target } from "./Registration.js";
    import { Source } from "./Source.js";
    export { state } from "./Source.js";
    type Connection = typeof ConnectionStore.FakeConnection.Type;
    const recent = { parts: () => ["fake"], rows: () => 1 };
    const failure = (error: Runtime.RuntimeError) => error;
    export const callDefinition: Call.Integration<
      typeof fakeWire, Connection, string, null, Runtime.RuntimeError, Source, never, FakeSnapshot
    > = {
      wire: fakeWire,
      target,
      writable: (connection) => connection.display.access === "write",
      parseCredentials: () => Effect.succeed("fake"),
      hold: (_first, _deadline, admit, use) => Effect.flatMap(admit, (admitted) => use({ ...admitted, session: null })),
      operations: {
        read: Call.read({
          output: fakeWire.operations.read.output,
          run: (_held, input) => Effect.succeed({ value: input.value }),
          failure,
          recent
        }),
        write: Call.write({
          output: fakeWire.operations.write.output,
          run: (_held, input) =>
            Effect.gen(function* () {
              const source = yield* Source;
              // Only published calls carry a binding, which marks the dispatch; dev simulates.
              const binding = yield* Effect.serviceOption(Binding.Binding);
              return yield* Option.isSome(binding)
                ? WriteDispatch.once(source.send(input), { decided: () => true }).pipe(
                    Effect.provideService(Binding.Binding, binding.value)
                  )
                : source.send(input);
            }),
          simulate: (_snapshot: FakeSnapshot, input) => Effect.succeed({ value: "simulated:" + input.value }),
          failure,
          recent
        })
      }
    };
    export const devReads = Call.devReads(callDefinition);
    export const makeHandlers = Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const source = yield* Source;
      return Call.handlers(
        callDefinition,
        (effect) => effect.pipe(
          Effect.provideService(ConnectionStore.ConnectionStore, store),
          Effect.provideService(Source, source)
        ),
        () => new Runtime.InvalidRequest({})
      );
    });
    export const devHandlers = (
      instance: DevDoor.Instance,
      connections: (typeof DeclarationMetadata.Type)["fake"],
      simulated: (write: DevHandlers.Simulated) => Effect.Effect<void>
    ) =>
      DevHandlers.handlers(callDefinition, {
        instance,
        connections,
        simulated,
        writable: (snapshot) => snapshot.access === "write",
        notDeclared: () => new Runtime.InvalidRequest({})
      });
    export type Facet = Facets.Satisfies<Facets.Operations, typeof import("./Operations.js")>;
  `,
  "packages/integrations/src/fake/Sdk.ts": `
    import type { FakeDeclaration, FakeSnapshot } from "@patchy/api";
    import type * as Facets from "../IntegrationFacets.js";
    export const label = "Fake";
    export const skill = "patchy-fake";
    export const generate = (declaration: typeof FakeDeclaration.Type, snapshot: FakeSnapshot) => ({
      client: "export const fake = " + JSON.stringify(declaration.handle) + ";\\n",
      context: "Fake context: " + snapshot.label + "\\n",
      fixture: undefined
    });
    export type Facet = Facets.Satisfies<Facets.Sdk, typeof import("./Sdk.js")>;
  `,
  "packages/integrations/src/fake/Capability.ts": `
    import type { SdkCapability } from "../Capability.js";
    import type * as Facets from "../IntegrationFacets.js";
    export const capability: SdkCapability = {
      id: "integrations.fake", group: "Integrations", name: "Fake",
      entrypoints: ["patchy/_generated/server.ts"], runs: "Tier 2", limits: "Test"
    };
    export type Facet = Facets.Satisfies<Facets.Capability, typeof import("./Capability.js")>;
  `,
  "packages/integrations/src/fake/Page.ts": `
    import * as Redacted from "effect/Redacted";
    import type { FakeSnapshot } from "@patchy/api";
    import type { About } from "../ConnectionPage.js";
    import type * as ConnectionStore from "../ConnectionStore.js";
    import type * as ConnectFrame from "../ConnectFrame.js";
    import type * as View from "../ConnectionsView.js";
    import type * as Facets from "../IntegrationFacets.js";
    type Connection = Extract<ConnectionStore.Connection, { readonly integration: "fake" }>;
    export const integration = { key: "fake", label: "Fake", mark: "F" } as const;
    export const offer = { integration, line: "Test provider" };
    export const actions: View.Actions = { refresh: "Refresh fake", rotate: "Replace fake" };
    export const connect: ConnectFrame.ConnectSpec = {
      getIt: { title: "Connect fake", steps: ["Use the fake"] },
      paste: { title: "Paste the fake", fields: [] },
      once: { reads: "the fake", devReads: true, cannot: [] }
    };
    export const credentialRefusals: ReadonlyMap<string, View.Field> = new Map();
    export const credentials = () => Redacted.make("fake");
    export const logged = "Fake operation names";
    export const connectionAbout = (
      connection: Connection,
      _people: ReadonlyMap<string, string>,
      _now: number
    ): About => ({
      source: connection.display.label,
      facts: [["Provider", connection.display.label]],
      credential: { label: "Fake credential", detail: "Stored" }
    });
    export const reads = (snapshot: FakeSnapshot) => ({ heading: "Fake records", summary: snapshot.label, items: [], more: 0 });
    export type Facet = Facets.Satisfies<Facets.Page, typeof import("./Page.js")>;
  `,
  "packages/patchy/src/integrations/fake/Cli.ts": `
    import type { ConnectionDetail } from "@patchy/api";
    import type { Cli, Satisfies } from "../../integrationFacets.js";
    export const label = "Fake";
    export const skill = "patchy-fake";
    export const detailLines = (
      _connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "fake" }>,
      lines: string[]
    ) => [...lines, "Fake details"];
    export type Facet = Satisfies<Cli<"fake">, typeof import("./Cli.js")>;
  `,
  "packages/patchy/src/integrations/fake/Guest.ts": `
    import type { Guest, Satisfies } from "../../integrationFacets.js";
    export const createClient: Guest["createClient"] = (connection, call) => ({
      write: (value: string) => call("fake.write", { connection, value })
    });
    export type Facet = Satisfies<Guest, typeof import("./Guest.js")>;
  `,
  "packages/patchy/src/integrations/fake/Client.ts": `export const fakeClient = true;`,
  "packages/patchy/src/integrations/fake/Details.ts": `
    import type { ErrorCode } from "../../clientError.js";
    export type Details<C extends ErrorCode> = C extends "invalid_request"
      ? { readonly value?: "empty" }
      : never;
  `,
  "packages/patchy/src/integrations/fake/Dev.ts": `
    import { FakeOperations } from "@patchy/integrations/dev";
    import type { Dev } from "../../integrationDev.js";
    import type { Satisfies } from "../../integrationFacets.js";
    export const handlers = FakeOperations.devHandlers;
    export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";
    export type Facet = Satisfies<Dev<"fake">, typeof import("./Dev.js")>;
  `,
  "scripts/dev/src/providers/fake.ts": `export const saved = () => { throw new Error("Not used by this test"); };`
};

const runner = `
import assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Analytics } from "@patchy/analytics";
import { Looks, Users } from "@patchy/companies";
import { Patches } from "@patchy/patches";
import { NodeCryptography } from "@patchy/core";
import { Binding, FileStaging } from "@patchy/runtime/core";
import { Files } from "@patchy/primitives";
import { PostgresExecution } from "@patchy/integrations/dev";
import * as ConnectionPage from "../packages/integrations/src/ConnectionPage.js";
import * as ImapSessions from "../packages/integrations/src/imap/Sessions.js";
import { CURRENT_RELEASE, MANIFEST_VERSION, WIRE_VERSION, GenerationManifest, Manifest, RuntimeCall, DeclarationMetadata } from "@patchy/api";
import * as Fixtures from "../packages/patches/src/test/fixtures.js";
import * as Generation from "../packages/sdk/src/Generation.js";
import * as Content from "../packages/patches/src/Content.js";
import * as LoadedVersions from "../packages/patches/src/LoadedVersions.js";
import * as CallbackGateway from "../packages/runtime/src/CallbackGateway.js";
import * as InvocationCapabilities from "../packages/runtime/src/InvocationCapabilities.js";
import * as CallbackFixtures from "../packages/runtime/src/test/callbacks.js";
import { extractHandlerDescriptors } from "../packages/patchy/src/handlerDescriptors.js";
import * as demo from "./fake-patch/server/demo.js";
import * as RuntimeCatalog from "../packages/integrations/src/RuntimeCatalog.js";
import * as Fake from "../packages/integrations/src/fake/Operations.js";
import { integrationDevHandlers } from "../packages/patchy/src/integrationDev.generated.js";
import { fake } from "../packages/patchy/src/integrationConfig.generated.js";
import { integrationDetailLines } from "../packages/patchy/src/integrationCli.generated.js";
import { guestAliases } from "../packages/patchy/src/serverBuild.js";

const layer = Layer.mergeAll(Content.layer,LoadedVersions.layer,Looks.layer,Users.layer,PostgresExecution.layer,ImapSessions.layer).pipe(
  Layer.provideMerge(Patches.layer.pipe(Layer.provideMerge(Analytics.layerNoop),Layer.provideMerge(Fixtures.database))),
  Layer.provideMerge(Fixtures.database),Layer.provideMerge(Analytics.layerNoop),
  Layer.provideMerge(Fixtures.memoryStore().layer),Layer.provideMerge(NodeCryptography.layer),
  Layer.provideMerge(NodeFileSystem.layer),Layer.provideMerge(NodePath.layer),Layer.provideMerge(FetchHttpClient.layer)
);
const modules={demo};
// bundleServer builds the private server entry for these aliases, as publish does, and loads it.
export const run = (bundleServer) => Effect.gen(function*(){
  const identity=Fixtures.identities.admin;
  const sql=yield* SqlClient.SqlClient;
  const snapshot={label:"Fake workspace",access:"write"};
  yield* sql\`INSERT INTO connections
    (id,company_id,integration,handle,description,mode,status,display,credentials,key_id,credential_revision,metadata_revision,created_by)
    VALUES ('conn_fake',\${identity.company.id},'fake','probe','Fake registration','company','connected',\${sql.json(snapshot)},'unused','test',1,1,\${identity.user.id})\`;
  yield* sql\`INSERT INTO connection_snapshots (connection_id,company_id,integration,revision,snapshot)
    VALUES ('conn_fake',\${identity.company.id},'fake',1,\${sql.json(snapshot)})\`;
  const unresolved=yield* Schema.decodeUnknownEffect(GenerationManifest)({manifestVersion:MANIFEST_VERSION,release:CURRENT_RELEASE,tier:2,tables:{},files:{},uses:{probe:fake("probe")}});
  const fs=yield* FileSystem.FileSystem;
  // Generation reads real shipped skills; only the test provider's skill is supplied locally.
  const filesystem={...fs,readFileString:(file,...args)=>file.endsWith("/skills/patchy-fake/SKILL.md")?Effect.succeed("# Fake\\n"):fs.readFileString(file,...args)};
  const generated=yield* Generation.generate(identity.company.id,{release:CURRENT_RELEASE,manifest:unresolved,serverModules:[],skills:[]},identity.user.id).pipe(Effect.provideService(FileSystem.FileSystem,filesystem));
  assert.equal(generated.metadata.fake.probe.snapshot.label,"Fake workspace");
  assert.ok(generated.files.some(file=>file.path.endsWith("uses/probe.ts")&&file.contents.includes('"probe"')));
  const manifest=yield* Schema.decodeUnknownEffect(Manifest)({...unresolved,handlers:extractHandlerDescriptors(modules),uses:{probe:generated.metadata.fake.probe.declaration}});
  yield* Schema.decodeUnknownEffect(DeclarationMetadata)(generated.metadata);
  const aliases=guestAliases(manifest.uses);
  assert.deepEqual(aliases.integrations,{probe:"fake"});
  const {server:serverBundle,guest}=yield* Effect.promise(()=>bundleServer(aliases));
  const publication=yield* (yield* Content.Content).publish(Fixtures.publishInput(identity,{manifest,server:serverBundle}));
  const loaded=Option.getOrThrow(yield* (yield* LoadedVersions.make).findForViewer(publication.patchId,{companyId:identity.company.id,userId:identity.user.id}));
  yield* Schema.decodeUnknownEffect(RuntimeCall)({patchId:loaded.patchId,versionId:loaded.versionId,principal:{userId:identity.user.id},wire:WIRE_VERSION,op:"fake.write",args:{connection:"probe",value:"published"}});
  const viewer={user:identity.user,company:identity.company,admin:true};
  const binding=Binding.Binding.of({...loaded,principal:{userId:identity.user.id},identity:viewer,reauthorize:Effect.succeed(viewer),correlationId:"fake-registration"});
  const staging=yield* Files.makeStagingLocal;
  const handlers=yield* RuntimeCatalog.makeHandlers.pipe(Effect.provideService(FileStaging.FileStaging,staging));
  const capabilities=yield* InvocationCapabilities.make;
  const gateway=yield* CallbackGateway.make(handlers).pipe(Effect.provideService(InvocationCapabilities.InvocationCapabilities,capabilities));
  const capability=yield* CallbackFixtures.issue(capabilities,{kind:"action",binding});
  const published=yield* gateway.callback(capability.token,capability.attempt,{op:"fake.write",args:{connection:"probe",value:"published"}});
  assert.deepEqual(published,{ok:true,value:{value:"published"}});
  assert.equal(Fake.state.sends,1);
  const logs=[];
  const dev=yield* integrationDevHandlers({url:"https://unused.example",token:"unused"},generated.metadata,write=>Effect.sync(()=>logs.push(write)));
  const simulated=yield* dev["fake.write"].run({connection:"probe",value:"dev"}).pipe(Effect.provideService(Binding.Binding,binding));
  assert.deepEqual(simulated,{value:"simulated:dev"});
  assert.equal(Fake.state.sends,1);
  assert.equal(logs.length,1);
  const callbacks=[];
  const response=yield* Effect.promise(()=>guest.fetch(new Request("https://guest/invoke",{method:"POST",body:JSON.stringify({wire:1,type:"invoke",handler:"demo.write",args:{},viewer:{user:identity.user,company:identity.company,admin:true}})}),undefined,{props:{invocationId:"inv_fake",callbacks:{call:async operation=>{callbacks.push(operation);return {ok:true,value:{value:"guest"}};}}}}));
  const reply=yield* Effect.promise(()=>response.json());
  assert.deepEqual(reply,{ok:true,value:{value:"guest"}});
  assert.equal(callbacks.length,1);
  assert.equal(callbacks[0].op,"fake.write");
  assert.deepEqual(callbacks[0].args,{connection:"probe",value:"guest"});
  const page=yield* ConnectionPage.read({...identity,csrfToken:"fake"},{kind:"view",id:"conn_fake",tab:"overview"},new URLSearchParams());
  assert.ok(page.body.includes("Fake workspace"));
  assert.ok(page.body.includes("Fake records"));
  assert.deepEqual(integrationDetailLines({integration:"fake",handle:"probe",description:"",status:"connected",snapshot:null},[]),["Fake details"]);
  return {declared:true,generated:true,published:true,called:true,simulated:true,page:true,guest:true,discovery:true,sends:Fake.state.sends};
}).pipe(Effect.provide(layer),Effect.scoped);
`;

it.effect(
  "a provider defined only here crosses real declaration, generation, publication, calls, dev and pages",
  () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => mkdir(path.join(root, ".local"), { recursive: true }));
      const temporary = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(path.join(root, ".local", "fake-registration-"))),
        (directory) =>
          Effect.promise(() => rm(directory, { recursive: true, force: true })).pipe(Effect.orDie)
      );
      // The fake's wire table exists only in memory, so its rows join the real tables' by hand.
      const wires = loadWires(integrations);
      const catalogs = yield* Effect.promise(() =>
        renderCatalogs([...integrations, fake], {
          ...wires,
          rows: [
            ...wires.rows,
            { op: "fake.read", access: "read" },
            { op: "fake.write", access: "write" }
          ]
        })
      );
      expect(
        yield* Effect.promise(() =>
          typecheckTree({
            files: [...catalogs, ...Object.entries(sources)],
            packages: ["api", "integrations", "patchy"]
          })
        )
      ).toBe("");
      const virtual = new Map<string, string>([
        ...[...catalogs].map(([file, source]) => [path.join(root, file), source] as const),
        ...Object.entries(sources).map(([file, source]) => [path.join(root, file), source] as const)
      ]);
      const plugin = (external: boolean): import("esbuild").Plugin => ({
        name: "test-integration-manifest",
        setup(builder) {
          builder.onResolve({ filter: /^@patchy\// }, async (args) => {
            const [scope, name, ...subpath] = args.path.split("/");
            const directory = path.join(root, "packages", name!);
            const manifest = JSON.parse(
              await readFile(path.join(directory, "package.json"), "utf8")
            );
            const entry = manifest.exports[subpath.length ? `./${subpath.join("/")}` : "."];
            const target = typeof entry === "string" ? entry : entry.development;
            if (!target)
              throw new MissingDevelopmentExport({
                module: `${scope}/${name}/${subpath.join("/")}`
              });
            return { path: path.resolve(directory, target) };
          });
          // Match the release bundler: config's optional Node executor is a separate entry.
          if (!external)
            builder.onResolve({ filter: /^\.\/executeConfig\.js$/ }, (args) => ({
              path: args.path,
              external: true
            }));
          // The server entry names the patch's modules by absolute path, as a publish's does.
          builder.onResolve({ filter: /^\// }, (args) =>
            virtual.has(args.path) ? { path: args.path } : undefined
          );
          builder.onResolve({ filter: /^\./ }, async (args) => {
            const candidate = path.resolve(args.resolveDir, args.path).replace(/\.js$/, ".ts");
            if (
              virtual.has(candidate) ||
              (await readFile(candidate).then(
                () => true,
                () => false
              ))
            )
              return { path: candidate };
          });
          if (external)
            builder.onResolve({ filter: /^[^./]/ }, (args) => ({
              path:
                args.path === "vitest" || args.path.startsWith("node:")
                  ? args.path
                  : createRequire(path.join(args.resolveDir, "registration.cjs")).resolve(
                      args.path
                    ),
              external: true
            }));
          builder.onLoad({ filter: /\.[cm]?[jt]s$/ }, async (args) => ({
            contents: (virtual.get(args.path) ?? (await readFile(args.path, "utf8"))).replaceAll(
              "import.meta.url",
              JSON.stringify(pathToFileURL(args.path).href)
            ),
            loader: args.path.endsWith(".ts") ? "ts" : "js",
            resolveDir: path.dirname(args.path)
          }));
        }
      });
      // The guest bundle a publish would build: the same entry, from the runner's own aliases.
      const bundleServer = async (aliases: GuestAliases) => {
        const built = await build({
          stdin: {
            contents: serverEntry(
              path.join(root, "packages/patchy/src/server.ts"),
              path.join(root, "scripts/fake-patch"),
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
          plugins: [plugin(false)],
          logLevel: "silent"
        });
        const server = built.outputFiles[0]!.text;
        const file = path.join(temporary, "server.mjs");
        await writeFile(file, server);
        const loaded: { readonly default: { readonly fetch: unknown } } = await import(
          /* @vite-ignore */ pathToFileURL(file).href
        );
        return { server, guest: loaded.default };
      };
      const bundle = yield* Effect.promise(() =>
        build({
          stdin: {
            contents: runner,
            resolveDir: path.join(root, "scripts"),
            sourcefile: "fake-registration-runner.ts",
            loader: "ts"
          },
          bundle: true,
          packages: "external",
          platform: "node",
          format: "esm",
          write: false,
          conditions: ["development"],
          plugins: [plugin(true)],
          logLevel: "silent"
        })
      );
      const file = path.join(temporary, "runner.mjs");
      yield* Effect.promise(() => writeFile(file, bundle.outputFiles[0]!.text));
      const loaded: {
        readonly run: (bundle: typeof bundleServer) => Effect.Effect<unknown, Error>;
      } = yield* Effect.promise(() => import(/* @vite-ignore */ pathToFileURL(file).href));
      const result = yield* loaded.run(bundleServer);
      expect(result).toEqual({
        declared: true,
        generated: true,
        published: true,
        called: true,
        simulated: true,
        page: true,
        guest: true,
        discovery: true,
        sends: 1
      });
    }).pipe(Effect.scoped),
  { timeout: 120_000 }
);
