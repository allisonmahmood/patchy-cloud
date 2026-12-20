import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import { CURRENT_RELEASE, MANIFEST_VERSION, Release, SdkGroup, WIRE_VERSION } from "@patchy/api";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import {
  Generated,
  Identity,
  Manifest,
  isManagedOutputPath,
  type GenerateRequest
} from "@patchy/api";
import type { Snapshot } from "@patchy/api/postgres-snapshot";
import { Analytics } from "@patchy/analytics";
import { Deployment } from "@patchy/core";
import { Teams, Looks } from "@patchy/companies";
import { Patches } from "@patchy/patches";
import { ConnectionStore, SqlConnectionStore } from "@patchy/integrations";
import { ContentStore, FilesystemContentStore } from "@patchy/content-store";
import { ConnectionStoreDev } from "@patchy/integrations/dev";
import * as Tables from "../../primitives/src/Tables.js";
import * as Fixtures from "../../patches/src/test/fixtures.js";
import * as Generation from "./Generation.js";
import * as CompanyDatabases from "../../company-database/src/CompanyDatabases.js";
import * as Artifact from "./Artifact.js";
import * as SdkApi from "./SdkApi.js";
import { sdkCapabilities } from "./sdkCapabilities.js";
import { readLookFixture } from "../../../test/look-fixtures.js";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const decodeRelease = Schema.decodeUnknownEffect(Release);
const artifactDirectory = fileURLToPath(new URL("../artifacts/", import.meta.url));
const artifactStore = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-sdk-store-" });
    return FilesystemContentStore.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ PATCHY_STORAGE_DIR: directory }))
      )
    );
  })
).pipe(Layer.provideMerge([NodeFileSystem.layer, NodePath.layer]));

// Keep the production artifact location fixed while exercising real isolated files.
const loadArtifact = Effect.fn(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const relocate = (file: string) =>
    file.startsWith(artifactDirectory)
      ? path.join(directory, path.relative(artifactDirectory, file))
      : file;
  return yield* Artifact.make.pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      readFile: (file, ...options) => fs.readFile(relocate(file), ...options),
      readFileString: (file, ...options) => fs.readFileString(relocate(file), ...options)
    }),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ PATCHY_PUBLIC_BASE_URL: "https://patchy.example" })
    )
  );
});
const routes = Layer.mergeAll(
  HttpApiBuilder.layer(HttpApi.make("patchy").add(SdkGroup)).pipe(
    Layer.provide(SdkApi.layer),
    Layer.provide([Fixtures.authorization, Deployment.layerDevelopment])
  ),
  SdkApi.tarballLayer,
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      // Serving's address pattern must remain reachable beside the actual tarball layer.
      yield* router.add("GET", "/:company/:name/*", (request) =>
        Effect.succeed(HttpServerResponse.text(`patch:${request.url}`))
      );
      yield* router.add("*", "/*", HttpServerResponse.text("other route", { status: 405 }));
    })
  )
);
const restartedArtifact = <A, E, R>(directory: string, action: Effect.Effect<A, E, R>) =>
  action.pipe(
    Effect.provide(
      Layer.fresh(
        HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provideMerge(Layer.effect(Artifact.Artifact, loadArtifact(directory))),
          Layer.provideMerge(NodeHttpServer.layerTest)
        )
      ),
      { local: true }
    )
  );
const discoverRelease = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.get("/api/release");
  assert.strictEqual(response.status, 200);
  return yield* decodeRelease(yield* response.json);
});
const layer = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(Artifact.layer),
  Layer.provideMerge(artifactStore),
  Layer.provideMerge(
    Layer.mergeAll(Patches.layer, Looks.layer).pipe(
      Layer.provideMerge(Analytics.layerNoop),
      Layer.provideMerge(Fixtures.database)
    )
  ),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(Deployment.layerDevelopment),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
        // An environment override cannot relabel this immutable artifact.
        PATCHY_RELEASE: "9.9.9"
      })
    )
  )
);

it.layer(layer)("the packed SDK release", (it) => {
  // scripts/packed-preact-e2e.mjs installs these bytes and checks the package's export boundary.
  it.effect("serves the exact release package anonymously with its real sha512 integrity", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const discovery = yield* client.get("/api/release");
      assert.strictEqual(discovery.status, 200);
      assert.strictEqual(discovery.headers["cache-control"], "no-store");
      assert.isUndefined(discovery.headers["set-cookie"]);
      const release = yield* decodeRelease(yield* discovery.json);
      assert.strictEqual(release.release, CURRENT_RELEASE);
      assert.strictEqual(release.manifestVersion, MANIFEST_VERSION);
      assert.strictEqual(release.wireVersion, WIRE_VERSION);
      assert.strictEqual(release.feedback, true);

      const download = yield* client.get(new URL(release.package.tarball).pathname);
      assert.strictEqual(download.status, 200);
      assert.strictEqual(download.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.strictEqual(download.headers["content-type"], "application/octet-stream");
      assert.isUndefined(download.headers["set-cookie"]);
      const bytes = Buffer.from(yield* download.arrayBuffer);
      assert.strictEqual(
        release.package.tarball,
        `https://patchy.example/sdk/patchy-${release.release}-${createHash("sha256").update(bytes).digest("hex")}.tgz`
      );
      assert.strictEqual(
        release.package.integrity,
        `sha512-${createHash("sha512").update(bytes).digest("base64")}`
      );
    })
  );

  it.effect("preserves company patch addresses and leaves non-GET requests to other routes", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      for (const url of ["/sdk/team-notes", "/sdk/team-notes/~v/1", "/other/team-notes"]) {
        const response = yield* client.get(url);
        assert.strictEqual(response.status, 200, url);
        assert.strictEqual(yield* response.text, `patch:${url}`);
      }
      const artifact = yield* Artifact.Artifact;
      const wrongMethod = yield* client.post(new URL(artifact.release.package.tarball).pathname);
      assert.strictEqual(wrongMethod.status, 405);
      assert.strictEqual(yield* wrongMethod.text, "other route");
    })
  );

  it.effect("refuses unknown and malformed archives without returning the current bytes", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      for (const name of [
        `patchy-${CURRENT_RELEASE}-${"0".repeat(64)}.tgz`,
        `patchy-${CURRENT_RELEASE}.tgz`,
        `patchy-${CURRENT_RELEASE}-${"A".repeat(64)}.tgz`,
        `patchy-${CURRENT_RELEASE}-not-a-digest.tgz`
      ]) {
        const response = yield* client.get(`/sdk/${name}`);
        assert.strictEqual(response.status, 404, name);
        assert.strictEqual(response.headers["cache-control"], "private, no-store");
        assert.strictEqual((yield* response.arrayBuffer).byteLength, 0);
      }
    })
  );

  it.effect("retains advertised archives after a same-version repack prunes local copies", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const current = yield* Artifact.Artifact;
      const filename = path.basename(new URL(current.release.package.tarball).pathname);
      const original = Buffer.from(yield* current.get(filename));
      const repacked = Buffer.from(original);
      // A different gzip timestamp preserves the package while changing the packed bytes.
      repacked[4] = repacked[4]! ^ 1;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-sdk-repack-" });
      const source = path.join(workspace, "packages/patchy/artifacts");
      const directory = path.join(workspace, "packages/sdk/artifacts");
      const copyScript = path.join(workspace, "scripts/copy-sdk-artifact.mjs");
      yield* fs.makeDirectory(source, { recursive: true });
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.makeDirectory(path.dirname(copyScript), { recursive: true });
      yield* fs.copyFile(path.join(repo, "scripts/copy-sdk-artifact.mjs"), copyScript);
      yield* fs.writeFileString(path.join(directory, "notes.txt"), "Not a generated archive.");
      const stage = Effect.tryPromise(() => exec(process.execPath, [copyScript]));
      const metadata = JSON.parse(
        yield* fs.readFileString(path.join(artifactDirectory, "release.json"))
      );
      const pack = Effect.fn(function* (bytes: Uint8Array) {
        const digest = createHash("sha256").update(bytes).digest("hex");
        const filename = `patchy-${CURRENT_RELEASE}-${digest}.tgz`;
        yield* fs.writeFile(path.join(source, filename), bytes);
        yield* fs.writeFileString(
          path.join(source, "release.json"),
          JSON.stringify({
            ...metadata,
            digest,
            integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`
          })
        );
        return filename;
      });
      yield* pack(original);
      yield* stage;
      const first = yield* restartedArtifact(directory, discoverRelease);
      yield* fs.remove(path.join(source, filename));
      const nextFilename = yield* pack(repacked);
      yield* stage;
      assert.deepStrictEqual((yield* fs.readDirectory(directory)).sort(), [
        "notes.txt",
        nextFilename,
        "release.json"
      ]);
      assert.strictEqual(
        yield* fs.readFileString(path.join(directory, "notes.txt")),
        "Not a generated archive."
      );
      const second = yield* restartedArtifact(
        directory,
        Effect.gen(function* () {
          const second = yield* discoverRelease;
          const client = yield* HttpClient.HttpClient;
          assert.strictEqual(second.release, first.release);
          assert.notStrictEqual(second.package.tarball, first.package.tarball);
          for (const [release, expected] of [
            [first, original],
            [second, repacked]
          ] as const) {
            const response = yield* client.get(new URL(release.package.tarball).pathname);
            assert.strictEqual(response.status, 200);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable"
            );
            const bytes = Buffer.from(yield* response.arrayBuffer);
            assert.deepStrictEqual(bytes, expected);
            assert.strictEqual(
              release.package.integrity,
              `sha512-${createHash("sha512").update(bytes).digest("base64")}`
            );
          }
          return second;
        })
      );
      // A replica that started before the repack must also see the newly advertised URL.
      const client = yield* HttpClient.HttpClient;
      const newDownload = yield* client.get(new URL(second.package.tarball).pathname);
      assert.strictEqual(newDownload.status, 200);
      assert.deepStrictEqual(Buffer.from(yield* newDownload.arrayBuffer), repacked);
    })
  );

  it.effect(
    "repairs the current archive before discovery despite corrupt historical archives",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ContentStore.ContentStore;
        const current = yield* Artifact.Artifact;
        const filename = path.basename(new URL(current.release.package.tarball).pathname);
        const bytes = Buffer.from(yield* current.get(filename));
        bytes[4] = bytes[4]! ^ 2;
        const digest = createHash("sha256").update(bytes).digest("hex");
        const currentFilename = `patchy-${CURRENT_RELEASE}-${digest}.tgz`;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-sdk-repair-" });
        const metadata = JSON.parse(
          yield* fs.readFileString(path.join(artifactDirectory, "release.json"))
        );
        yield* fs.writeFile(path.join(directory, currentFilename), bytes);
        yield* fs.writeFileString(
          path.join(directory, "release.json"),
          JSON.stringify({
            ...metadata,
            digest,
            integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`
          })
        );
        const advertised = yield* loadArtifact(directory);
        const corrupted = Buffer.from("corrupt archive");
        yield* store.putBytes(`sdk/${currentFilename}`, corrupted);
        const historical = Buffer.from(bytes);
        historical[4] = historical[4]! ^ 1;
        const historicalFilename = `patchy-${CURRENT_RELEASE}-${createHash("sha256").update(historical).digest("hex")}.tgz`;
        yield* store.putBytes(`sdk/${historicalFilename}`, corrupted);
        yield* fs.writeFile(path.join(directory, historicalFilename), corrupted);

        yield* restartedArtifact(
          directory,
          Effect.gen(function* () {
            const release = yield* discoverRelease;
            assert.deepStrictEqual(release, new Release({ ...advertised.release, feedback: true }));
            const client = yield* HttpClient.HttpClient;
            const repaired = yield* client.get(new URL(release.package.tarball).pathname);
            assert.strictEqual(repaired.status, 200);
            assert.deepStrictEqual(Buffer.from(yield* repaired.arrayBuffer), bytes);
            assert.deepStrictEqual(
              Buffer.from(yield* store.getBytes(`sdk/${currentFilename}`)),
              bytes
            );
            const corrupt = yield* client.get(`/sdk/${historicalFilename}`);
            assert.strictEqual(corrupt.status, 503);
            assert.strictEqual(corrupt.headers["cache-control"], "private, no-store");
            assert.strictEqual((yield* corrupt.arrayBuffer).byteLength, 0);
          })
        );
      })
  );

  it.effect("refuses startup with a structured failure when current retention fails", () =>
    Effect.gen(function* () {
      const current = yield* Artifact.Artifact;
      const store = yield* ContentStore.ContentStore;
      const key = `sdk/${path.basename(new URL(current.release.package.tarball).pathname)}`;
      for (const cause of [
        new ContentStore.InvalidObjectKey({ key }),
        new ContentStore.StoreUnavailable({
          operation: "put",
          key,
          cause: new Error("private storage diagnostic")
        })
      ]) {
        const failure = yield* loadArtifact(artifactDirectory).pipe(
          Effect.provide(
            Layer.succeed(ContentStore.ContentStore, {
              ...store,
              putBytes: () => Effect.fail(cause)
            })
          ),
          Effect.flip
        );
        assert.strictEqual(failure._tag, "ArtifactRetentionFailed");
        if (failure._tag === "ArtifactRetentionFailed") {
          assert.strictEqual(failure.key, key);
          assert.strictEqual(failure.cause, cause);
          assert.notInclude(failure.message, "private storage diagnostic");
        }
      }
    })
  );

  it.effect("rejects current metadata that disagrees with the archive's digest or integrity", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const current = yield* Artifact.Artifact;
      const filename = path.basename(new URL(current.release.package.tarball).pathname);
      const bytes = yield* current.get(filename);
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-sdk-invalid-" });
      const metadata = JSON.parse(
        yield* fs.readFileString(path.join(artifactDirectory, "release.json"))
      );
      const wrongDigest = "0".repeat(64);
      yield* fs.writeFile(
        path.join(directory, `patchy-${CURRENT_RELEASE}-${wrongDigest}.tgz`),
        bytes
      );
      yield* fs.writeFileString(
        path.join(directory, "release.json"),
        JSON.stringify({ ...metadata, digest: wrongDigest })
      );
      const digestError = yield* loadArtifact(directory).pipe(Effect.flip);
      assert.strictEqual(digestError._tag, "ArtifactMismatch");
      if (digestError._tag === "ArtifactMismatch") assert.strictEqual(digestError.field, "digest");
      yield* fs.writeFile(path.join(directory, filename), bytes);
      yield* fs.writeFileString(
        path.join(directory, "release.json"),
        JSON.stringify({ ...metadata, integrity: `sha512-${Buffer.alloc(64).toString("base64")}` })
      );
      const integrityError = yield* loadArtifact(directory).pipe(Effect.flip);
      assert.strictEqual(integrityError._tag, "ArtifactMismatch");
      if (integrityError._tag === "ArtifactMismatch")
        assert.strictEqual(integrityError.field, "integrity");
    })
  );
});

const decodeGenerated = Schema.decodeUnknownEffect(Generated);
const decodeManifest = Schema.decodeUnknownEffect(Manifest);
const identity = Fixtures.identities.uploader;
const generateRequest = (
  manifest: (typeof GenerateRequest.Type)["manifest"] = Fixtures.manifest,
  skills: string[] = []
) => ({
  release: CURRENT_RELEASE,
  manifest,
  serverModules: [],
  skills
});
const sdkOver = <A, E, R>(
  dependencies: Layer.Layer<A, E, R>,
  deployment: Layer.Layer<Deployment.Deployment> = Deployment.layerDevelopment
) =>
  HttpApiTest.groups(HttpApi.make("patchy").add(SdkGroup), ["sdk"]).pipe(
    Effect.provide(Fixtures.as(identity)),
    Effect.provide(
      SdkApi.layer.pipe(
        Layer.provide([dependencies, deployment]),
        Layer.provideMerge(Fixtures.authorization)
      )
    ),
    Fixtures.ownRouter
  );

const failureSource = Effect.fn("sdk.failureSource")(function* (patchId: string) {
  yield* Fixtures.record(
    Fixtures.recordInput(identity, {
      manifest: { ...Fixtures.manifest, name: patchId },
      patchId,
      title: "SDK failure source"
    })
  );
  return generateRequest({
    ...Fixtures.manifest,
    tier: 2,
    uses: { contacts: { kind: "sharedTable", patchId, table: "contacts" } }
  });
});

it.layer(layer)("SDK company generation", (it) => {
  it.effect("refuses restricted and missing patch ids identically during generation", () =>
    Effect.gen(function* () {
      const admin = Fixtures.identities.admin;
      const team = yield* (yield* Teams.Teams).create({
        companyId: identity.company.id,
        actorId: admin.user.id,
        name: "SDK private id"
      });
      yield* (yield* Teams.Teams).setMemberships({
        companyId: identity.company.id,
        actorId: admin.user.id,
        teamId: team.id,
        add: [admin.user.id]
      });
      const input = Fixtures.recordInput(admin, {
        audience: { kind: "teams", teamIds: [team.id] }
      });
      yield* Fixtures.record(input);
      for (const patchId of [input.patchId, "sdkmissing01"]) {
        const error = yield* Generation.generate(
          identity.company.id,
          { ...generateRequest(), patchId },
          identity.user.id
        ).pipe(Effect.flip);
        assert.instanceOf(error, Generation.PatchNotOpenable);
      }
      yield* Generation.generate(
        identity.company.id,
        { ...generateRequest(), patchId: input.patchId },
        admin.user.id
      );
    })
  );
  it.effect(
    "direct generation uses its required viewer and follows connection membership changes",
    () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        const admin = Fixtures.identities.admin;
        const team = yield* (yield* Teams.Teams).create({
          companyId: identity.company.id,
          actorId: admin.user.id,
          name: "Generation access"
        });
        const id = "sdk-viewer-required";
        yield* sql`INSERT INTO connections(id, company_id, integration, handle, description, mode, status, display, credentials, key_id, credential_revision, metadata_revision, created_by)
      VALUES (${id}, ${identity.company.id}, 'postgres', 'generation-teams', 'Generation fixture', 'company', 'connected', ${sql.json({ host: "db.example.test", port: 5432, database: "fixture", role: "reader" })}, 'unused', 'unused', 1, 1, ${admin.user.id})`;
        yield* sql`INSERT INTO connection_snapshots(connection_id, company_id, integration, revision, snapshot)
      VALUES (${id}, ${identity.company.id}, 'postgres', 1, ${sql.json({ version: 1, relations: [], enums: [], exclusions: [] })})`;
        const store = yield* ConnectionStore.ConnectionStore;
        yield* store.setAudience({
          companyId: identity.company.id,
          userId: admin.user.id,
          id,
          audience: { kind: "teams", teamIds: [team.id] }
        });
        const payload = generateRequest({
          ...Fixtures.manifest,
          tier: 2,
          uses: { limited: { kind: "postgres", handle: "generation-teams" } }
        });
        const generate = Generation.generate(identity.company.id, payload, identity.user.id);
        assert.instanceOf(yield* generate.pipe(Effect.flip), Generation.ConnectionNotConnected);
        yield* (yield* Teams.Teams).setMemberships({
          companyId: identity.company.id,
          actorId: admin.user.id,
          teamId: team.id,
          add: [identity.user.id]
        });
        assert.deepEqual((yield* generate).uses, [{ alias: "limited", id, revision: 1 }]);
        yield* (yield* Teams.Teams).setMemberships({
          companyId: identity.company.id,
          actorId: admin.user.id,
          teamId: team.id,
          remove: [identity.user.id]
        });
        assert.instanceOf(yield* generate.pipe(Effect.flip), Generation.ConnectionNotConnected);
      })
  );
  it.effect("refuses module paths and invalid stems before generating imports", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      for (const serverModules of [["nested/leads"], ["../outside"], ["leads.ts"], ["9leads"]]) {
        const response = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(identity.machine.id),
            HttpClientRequest.bodyJsonUnsafe({ ...generateRequest(), serverModules })
          )
        );
        assert.strictEqual(response.status, 400);
      }
    })
  );
  it.effect("refuses a manifest with unknown fields instead of stripping them", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const manifest = {
        ...Fixtures.manifest,
        tables: {
          notes: {
            description: "Notes identified by their row id.",
            columns: { title: { kind: "text", optionall: true } },
            indexes: {}
          }
        }
      };
      const response = yield* client.execute(
        HttpClientRequest.post("/api/sdk/generate").pipe(
          HttpClientRequest.bearerToken(identity.machine.id),
          HttpClientRequest.bodyJsonUnsafe(generateRequest(manifest as typeof Fixtures.manifest))
        )
      );
      assert.strictEqual(response.status, 400);
      assert.deepStrictEqual(yield* response.json, {
        ok: false,
        error: "Invalid generate request field: manifest."
      });
    })
  );
  it.effect(
    "requires bearer auth, handles primitive-free companies, and retains the installed skills it ships",
    () =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        assert.strictEqual((yield* client.post("/api/sdk/generate")).status, 401);
        // A release before a skill leaves it out, never reading its name as a path.
        const generated = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(identity.machine.id),
            HttpClientRequest.bodyJsonUnsafe(
              generateRequest(Fixtures.manifest, [
                "patchy-postgres",
                "patchy-removed",
                "patchy-../../package.json",
                "patchy-shared-tables"
              ])
            )
          )
        );
        assert.strictEqual(generated.status, 200);
        assert.strictEqual(generated.headers["cache-control"], "private, no-store");
        const output = yield* decodeGenerated(yield* generated.json);
        assert.deepStrictEqual(output.uses, []);
        assert.isTrue(output.files.every(({ path }) => isManagedOutputPath(path)));
        assert.isFalse(output.files.some(({ path }) => path.endsWith("/manifest.json")));
        assert.isFalse(output.files.some(({ path }) => path.endsWith("/metadata.json")));
        const skillFiles = output.files.filter(({ path }) => path.startsWith(".agents/skills/"));
        assert.deepStrictEqual(skillFiles.map(({ path }) => path).sort(), [
          ".agents/skills/patchy-files/SKILL.md",
          ".agents/skills/patchy-hotkeys/SKILL.md",
          ".agents/skills/patchy-look/SKILL.md",
          ".agents/skills/patchy-loop/SKILL.md",
          ".agents/skills/patchy-postgres/SKILL.md",
          ".agents/skills/patchy-preact/SKILL.md",
          ".agents/skills/patchy-shared-tables/SKILL.md",
          ".agents/skills/patchy-tables/SKILL.md"
        ]);
        const mismatched = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(identity.machine.id),
            HttpClientRequest.bodyJsonUnsafe({ ...generateRequest(), release: "0.0.0" })
          )
        );
        assert.strictEqual(mismatched.status, 422);
        assert.include(yield* mismatched.json, { code: "release_mismatch" });
        const sql = yield* SqlClient.SqlClient;
        const placements =
          yield* sql`SELECT company_id FROM company_databases WHERE company_id = ${identity.company.id}`;
        assert.deepStrictEqual(placements, []);
      })
  );

  it.effect(
    "points the loop skill at requests and feedback only where Patchy's team is reached",
    () =>
      Effect.gen(function* () {
        const loop = Effect.fn(function* (deployment: Layer.Layer<Deployment.Deployment>) {
          const { files } = yield* (yield* sdkOver(Layer.empty, deployment)).generate({
            payload: generateRequest()
          });
          return files.find(({ path }) => path === ".agents/skills/patchy-loop/SKILL.md")!;
        });
        const logs = "Continue with `--before <next>`.\n";
        assert.include(
          (yield* loop(Deployment.layerPatchyCloud)).contents,
          `${logs}- When Patchy itself can't do what the person needs`
        );
        const selfHosted = (yield* loop(Deployment.layerSelfHosted({ reachesPatchysTeam: false })))
          .contents;
        assert.include(selfHosted, `${logs}- \`pnpm patchy dev status\``);
        assert.notInclude(selfHosted, "Requests and feedback");
      })
  );

  it.effect(
    "selects page, hotkeys and server skills by tier, with only the server skill removed on downgrade",
    () =>
      Effect.gen(function* () {
        const api = yield* sdkOver(Layer.empty);
        const skills = (output: typeof Generated.Type) =>
          output.files.flatMap(({ path }) =>
            path.startsWith(".agents/skills/") ? [path.split("/")[2]] : []
          );
        for (const tier of [1, 2] as const) {
          const output = yield* api.generate({
            payload: { ...generateRequest(), manifest: { ...Fixtures.manifest, tier } }
          });
          assert.includeMembers(skills(output), ["patchy-preact", "patchy-hotkeys"]);
          assert.strictEqual(skills(output).includes("patchy-server"), tier === 2);
          assert.isFalse(output.files.some(({ path }) => path.startsWith("src/")));
          const file = (path: string) => output.files.find((item) => item.path === path)?.contents;
          const index = JSON.parse(file("patchy/_generated/index.json")!);
          assert.deepInclude(index.skills, {
            name: "patchy-hotkeys",
            path: ".agents/skills/patchy-hotkeys/SKILL.md"
          });
          assert.deepInclude(
            index.capabilities,
            sdkCapabilities.find(({ id }) => id === "helpers.hotkeys")
          );
          assert.include(
            file(".agents/skills/patchy-loop/SKILL.md"),
            "Keyboard shortcuts. Entrypoints: `patchy/hotkeys`."
          );
        }
        const downgraded = yield* api.generate({
          payload: generateRequest(Fixtures.manifest, [
            "patchy-preact",
            "patchy-hotkeys",
            "patchy-server"
          ])
        });
        assert.includeMembers(skills(downgraded), ["patchy-preact", "patchy-hotkeys"]);
        assert.notInclude(skills(downgraded), "patchy-server");
      })
  );

  it.effect("refuses uses below tier 2 instead of resolving them", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.post("/api/sdk/generate").pipe(
          HttpClientRequest.bearerToken(identity.machine.id),
          HttpClientRequest.bodyJsonUnsafe(
            generateRequest({
              ...Fixtures.manifest,
              uses: {
                members: { kind: "members" },
                analytics: { kind: "posthog", handle: "product" }
              }
            })
          )
        )
      );
      assert.strictEqual(response.status, 422);
      const body = yield* response.json;
      assert.include(body, { code: "tier_mismatch" });
      assert.include(JSON.stringify(body), "uses requires tier 2");
    })
  );

  it.effect(
    "writes the Patchy look until the company has one, then its current revision with the logo",
    () =>
      Effect.gen(function* () {
        const api = yield* sdkOver(Layer.empty);
        const looks = yield* Looks.Looks;
        const generate = (tier: 1 | 2 = 1) =>
          api.generate({ payload: generateRequest({ ...Fixtures.manifest, tier }) }).pipe(
            Effect.map(({ files }) => {
              const read = (path: string) => files.find((file) => file.path === path)?.contents;
              return {
                css: read("patchy/_generated/look.css"),
                logo: read("patchy/_generated/logo.svg"),
                skill: read(".agents/skills/patchy-look/SKILL.md") ?? "",
                index: JSON.parse(read("patchy/_generated/index.json") ?? "{}")
              };
            })
          );
        const patchy = readLookFixture("patchy");
        for (const tier of [1, 2] as const) {
          const none = yield* generate(tier);
          assert.strictEqual(none.css, patchy["look.css"]);
          // The Patchy look is Patchy's default, not a company revision: no logo, no stamp.
          assert.isUndefined(none.logo);
          assert.isNull(none.index.look);
          assert.include(none.skill, "The company has no look yet");
          assert.include(none.skill, patchy["LOOK.md"].trim());
          assert.notInclude(none.skill, "<!--");
          assert.deepInclude(none.index.skills, {
            name: "patchy-look",
            path: ".agents/skills/patchy-look/SKILL.md"
          });
        }

        const logo =
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';
        const linear = { ...readLookFixture("linear"), "logo.svg": logo };
        // A brief and a note are the company's text: `$&` is a price, a marker is just words.
        const note = "darker green <!-- look-brief -->";
        const duolingo = {
          ...readLookFixture("duolingo"),
          "LOOK.md": `${readLookFixture("duolingo")["LOOK.md"]}\nPlans cost $& more on $1.\n`
        };
        const companyId = identity.company.id;
        const authorId = identity.user.id;
        const first = yield* looks.publish({
          companyId,
          authorId,
          note: "first capture",
          files: linear
        });
        const second = yield* looks.publish({
          companyId,
          authorId,
          note,
          files: duolingo
        });
        const current = yield* generate();
        assert.strictEqual(current.css, duolingo["look.css"]);
        assert.isUndefined(current.logo);
        assert.deepStrictEqual(current.index.look, {
          revision: second.current.revision,
          author: { id: identity.user.id, name: identity.user.name },
          createdAt: second.current.createdAt.toISOString(),
          note
        });
        assert.isNull(current.index.lookRestore);
        assert.include(current.skill, note);
        assert.lengthOf(current.skill.split(duolingo["LOOK.md"].trim()), 2);
        assert.notInclude(current.skill, "no look yet");
        assert.notInclude(current.skill, "restored");

        // A restore credits whoever made it, beside the revision's own byline.
        const restorer = { id: identity.user.id, name: identity.user.name };
        const { restored: record } = yield* looks.restore({
          companyId,
          revision: first.current.revision,
          restoredBy: authorId,
          note: "the new green failed dark mode"
        });
        const restored = yield* generate(2);
        assert.strictEqual(restored.css, linear["look.css"]);
        assert.strictEqual(restored.logo, logo);
        assert.strictEqual(restored.index.look.revision, first.current.revision);
        assert.deepStrictEqual(restored.index.lookRestore, {
          by: restorer,
          at: record?.at.toISOString(),
          note: "the new green failed dark mode"
        });
        assert.include(restored.skill, linear["LOOK.md"].trim());
        assert.include(
          restored.skill,
          `published by ${restorer.name}: first capture. ${restorer.name} restored it on ${record?.at.toISOString().slice(0, 10)}: the new green failed dark mode.`
        );

        yield* looks.restore({ companyId, revision: null, restoredBy: authorId, note: null });
        const cleared = yield* generate();
        assert.strictEqual(cleared.css, patchy["look.css"]);
        assert.isUndefined(cleared.logo);
        assert.isNull(cleared.index.look);
        assert.deepInclude(cleared.index.lookRestore, { by: restorer, note: null });
        assert.include(cleared.skill, `${restorer.name} restored the company to no look on `);
      })
  );

  it.effect("generates a member-only patch without external resource stamps or fixtures", () =>
    Effect.gen(function* () {
      const api = yield* sdkOver(Layer.empty);
      const output = yield* api.generate({
        payload: generateRequest({
          ...Fixtures.manifest,
          tier: 2,
          uses: { members: { kind: "members" } }
        })
      });
      assert.deepStrictEqual(output.uses, []);
      assert.deepStrictEqual(output.metadata, {
        postgres: {},
        posthog: {},
        pidgeon: {},
        attio: {},
        imap: {},
        github: {},
        models: {},
        notion: {},
        shared: {}
      });
      assert.isFalse(output.files.some(({ path }) => path.startsWith("fixtures/")));
      assert.isTrue(
        output.files.some(({ path }) => path === ".agents/skills/patchy-members/SKILL.md")
      );
      const index = JSON.parse(
        output.files.find(({ path }) => path === "patchy/_generated/index.json")!.contents
      );
      assert.deepStrictEqual(index.uses, []);
      const removed = yield* api.generate({
        payload: generateRequest(Fixtures.manifest, ["patchy-members"])
      });
      assert.isFalse(
        removed.files.some(({ path }) => path === ".agents/skills/patchy-members/SKILL.md")
      );
    })
  );

  it.effect(
    "generates the current connection snapshot without credential access and rejects disconnected connections",
    () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        const snapshot: typeof Snapshot.Type = {
          version: 1,
          relations: [
            {
              schema: "public",
              name: "contacts",
              kind: "table",
              columns: [
                {
                  name: "id",
                  nullable: false,
                  type: {
                    schema: "pg_catalog",
                    name: "int4",
                    baseSchema: "pg_catalog",
                    baseName: "int4",
                    sql: "integer",
                    kind: "base"
                  }
                }
              ],
              primaryKey: { name: "contacts_pkey", columns: ["id"] },
              foreignKeys: []
            }
          ],
          enums: [],
          exclusions: []
        };
        for (const [id, handle, status] of [
          ["sdk-connected", "warehouse", "connected"],
          ["sdk-disconnected", "archive", "disconnected"]
        ]) {
          yield* sql`INSERT INTO connections
          (id, company_id, integration, handle, description, mode, status, display, credentials,
           key_id, credential_revision, metadata_revision, created_by)
          VALUES (${id}, ${identity.company.id}, 'postgres', ${handle}, 'SDK fixture', 'company', ${status},
            ${sql.json({ host: "db.example.com", port: 5432, database: "sales", role: "reader" })},
            'not-a-valid-ciphertext', 'missing-key', 1, 4, ${identity.user.id})`;
          yield* sql`INSERT INTO connection_snapshots
          (connection_id, company_id, integration, revision, snapshot)
          VALUES (${id}, ${identity.company.id}, 'postgres', 4, ${sql.json(snapshot)})`;
        }
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(identity.machine.id),
            HttpClientRequest.bodyJsonUnsafe({
              ...generateRequest(),
              manifest: {
                ...Fixtures.manifest,
                tier: 2,
                uses: { sales: { kind: "postgres", handle: "warehouse", id: "old", revision: 0 } }
              }
            })
          )
        );
        assert.strictEqual(response.status, 200);
        const output = yield* decodeGenerated(yield* response.json);
        assert.deepStrictEqual(output.uses, [{ alias: "sales", id: "sdk-connected", revision: 4 }]);
        assert.deepStrictEqual(output.metadata, {
          postgres: {
            sales: {
              declaration: {
                kind: "postgres",
                handle: "warehouse",
                id: "sdk-connected",
                revision: 4
              },
              snapshot
            }
          },
          posthog: {},
          pidgeon: {},
          attio: {},
          imap: {},
          github: {},
          models: {},
          notion: {},
          shared: {}
        });
        for (const path of [
          "patchy/_generated/uses/sales.ts",
          "patchy/_generated/context/sales.md",
          "fixtures/postgres-warehouse.sql",
          ".agents/skills/patchy-postgres/SKILL.md"
        ])
          assert.isTrue(
            output.files.some((file) => file.path === path),
            path
          );
        assert.include(
          output.files.find(({ path }) => path === "fixtures/postgres-warehouse.sql")!.contents,
          "contacts"
        );
        const refused = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(identity.machine.id),
            HttpClientRequest.bodyJsonUnsafe({
              ...generateRequest(),
              manifest: {
                ...Fixtures.manifest,
                tier: 2,
                uses: { sales: { kind: "postgres", handle: "archive" } }
              }
            })
          )
        );
        assert.strictEqual(refused.status, 422);
        assert.include(yield* refused.json, { code: "connection_not_connected" });
      })
  );

  it.effect(
    "generates a PostHog client and its events, beside a Postgres connection of the same name",
    () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        const snapshot = {
          version: 1 as const,
          events: [{ name: "$pageview", description: "Page views <script>" }],
          eventProperties: [{ name: "$browser", type: "String" }],
          personProperties: [{ name: "email", type: null }]
        };
        yield* sql`INSERT INTO connections
          (id, company_id, integration, handle, description, mode, status, display, credentials,
           key_id, credential_revision, metadata_revision, created_by)
          VALUES ('sdk-posthog', ${identity.company.id}, 'posthog', 'warehouse', 'Product analytics',
            'company', 'connected', ${sql.json({ region: "us", projectId: 12345, keyHint: "phx_…a91f" })},
            'not-a-valid-ciphertext', 'missing-key', 1, 2, ${identity.user.id})`;
        yield* sql`INSERT INTO connection_snapshots
          (connection_id, company_id, integration, revision, snapshot)
          VALUES ('sdk-posthog', ${identity.company.id}, 'posthog', 2, ${sql.json(snapshot)})`;
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(identity.machine.id),
            HttpClientRequest.bodyJsonUnsafe({
              ...generateRequest(),
              manifest: {
                ...Fixtures.manifest,
                tier: 2,
                uses: { analytics: { kind: "posthog", handle: "warehouse" } }
              }
            })
          )
        );
        assert.strictEqual(response.status, 200);
        const output = yield* decodeGenerated(yield* response.json);
        assert.deepStrictEqual(output.uses, [
          { alias: "analytics", id: "sdk-posthog", revision: 2 }
        ]);
        assert.deepStrictEqual(output.metadata.posthog, {
          analytics: {
            declaration: { kind: "posthog", handle: "warehouse", id: "sdk-posthog", revision: 2 },
            snapshot
          }
        });
        const file = (path: string) => output.files.find((item) => item.path === path)?.contents;
        assert.include(file("patchy/_generated/uses/analytics.ts"), '"posthog.query"');
        const context = file("patchy/_generated/context/analytics.md")!;
        assert.include(context, "<code>$pageview</code>: Page views &lt;script&gt;");
        assert.include(context, "<code>$browser</code> (String)");
        assert.isDefined(file(".agents/skills/patchy-posthog/SKILL.md"));
        assert.isFalse(output.files.some(({ path }) => path.startsWith("fixtures/")));
        const index = JSON.parse(file("patchy/_generated/index.json")!);
        assert.notProperty(index.uses[0], "fixture");
      })
  );

  it.effect("generates a typed Notion client and skill", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const snapshot = {
        workspace: { id: "work", name: "Notion Probe" },
        botId: "bot",
        access: "read",
        dataSources: [
          {
            id: "source",
            key: "Tasks",
            title: "Tasks",
            url: "https://notion.example/tasks",
            databaseTitle: "Requests",
            properties: [
              { id: "title", name: "Name", type: "title" },
              {
                id: "state",
                name: "Status",
                type: "status",
                options: [{ id: "todo", name: "To do" }]
              },
              { id: "assignee", name: "Assignee", type: "people" }
            ]
          }
        ],
        exclusions: []
      } as const;
      const display = {
        workspace: snapshot.workspace,
        botId: snapshot.botId,
        access: snapshot.access,
        keyHint: "…test"
      };
      yield* sql`INSERT INTO connections
        (id, company_id, integration, handle, description, mode, status, display, credentials,
         key_id, credential_revision, metadata_revision, created_by)
        VALUES ('sdk-notion', ${identity.company.id}, 'notion', 'probe', 'Notion Probe',
          'company', 'connected', ${sql.json(display)}, 'not-a-valid-ciphertext', 'missing-key', 1, 1, ${identity.user.id})`;
      yield* sql`INSERT INTO connection_snapshots
        (connection_id, company_id, integration, revision, snapshot)
        VALUES ('sdk-notion', ${identity.company.id}, 'notion', 1, ${sql.json(snapshot)})`;
      const client = yield* HttpClient.HttpClient;
      const generate = () =>
        client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(identity.machine.id),
            HttpClientRequest.bodyJsonUnsafe({
              ...generateRequest(),
              manifest: {
                ...Fixtures.manifest,
                tier: 2,
                uses: { probe: { kind: "notion", handle: "probe" } }
              }
            })
          )
        );
      const response = yield* generate();
      assert.strictEqual(response.status, 200);
      const output = yield* decodeGenerated(yield* response.json);
      assert.deepStrictEqual(output.uses, [{ alias: "probe", id: "sdk-notion", revision: 1 }]);
      const file = (path: string) => output.files.find((item) => item.path === path)?.contents;
      const context = file("patchy/_generated/context/probe.md")!;
      assert.include(context, "Notion Probe");
      assert.include(context, "To do");
      for (const read of ["get(id)", "pages.markdown(id)", "search", "people.list"])
        assert.include(context, read);
      const generated = file("patchy/_generated/uses/probe.ts")!;
      assert.include(generated, 'NotionClient<Sources, "read">');
      assert.notInclude(generated, "readonly writable:");
      assert.include(generated, 'readonly "Tasks":');
      assert.include(generated, 'readonly "Status": string | null;');
      assert.include(generated, 'readonly "Assignee": string;');
      assert.include(file("patchy/_generated/server.ts")!, "./uses/probe.js");
      assert.isDefined(file(".agents/skills/patchy-notion/SKILL.md"));
      assert.isFalse(output.files.some(({ path }) => path.startsWith("fixtures/")));
      const index = JSON.parse(file("patchy/_generated/index.json")!);
      assert.includeDeepMembers(index.skills, [
        { name: "patchy-notion", path: ".agents/skills/patchy-notion/SKILL.md" }
      ]);
      yield* sql`INSERT INTO connection_snapshots
        (connection_id, company_id, integration, revision, snapshot)
        VALUES ('sdk-notion', ${identity.company.id}, 'notion', 2, ${sql.json({ ...snapshot, access: "write" })})`;
      yield* sql`UPDATE connections SET metadata_revision = 2, display = ${sql.json({ ...display, access: "write" })}
        WHERE id = 'sdk-notion' AND company_id = ${identity.company.id}`;
      const writable = yield* generate();
      assert.strictEqual(writable.status, 200);
      const updated = yield* decodeGenerated(yield* writable.json);
      assert.deepStrictEqual(updated.uses, [{ alias: "probe", id: "sdk-notion", revision: 2 }]);
      const code = updated.files.find(({ path }) => path === "patchy/_generated/uses/probe.ts")!;
      assert.include(code.contents, 'NotionClient<Sources, "write">');
      assert.include(code.contents, "readonly writable:");
      assert.include(code.contents, 'readonly "Status": "To do" | null;');
      assert.include(code.contents, 'readonly "Assignee": readonly string[];');
    })
  );

  it.effect("generates a Pidgeon declaration's client, context and skill, and no fixture", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const snapshot = {
        version: 2 as const,
        address: {
          email: "support@acme.example",
          displayName: "Acme <Support>"
        },
        access: "send" as const,
        test: false,
        labels: [{ id: "lbl-1", name: "Warranty", colour: "amber" }]
      };
      yield* sql`INSERT INTO connections
        (id, company_id, integration, handle, description, mode, status, display, credentials,
         key_id, credential_revision, metadata_revision, created_by)
        VALUES ('sdk-pidgeon', ${identity.company.id}, 'pidgeon', 'support', 'Customer mail',
          'company', 'connected', ${sql.json({ email: "support@acme.example", inboxId: "inb", access: "send", test: false })},
          'not-a-valid-ciphertext', 'missing-key', 1, 3, ${identity.user.id})`;
      yield* sql`INSERT INTO connection_snapshots
        (connection_id, company_id, integration, revision, snapshot)
        VALUES ('sdk-pidgeon', ${identity.company.id}, 'pidgeon', 3, ${sql.json(snapshot)})`;
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.post("/api/sdk/generate").pipe(
          HttpClientRequest.bearerToken(identity.machine.id),
          HttpClientRequest.bodyJsonUnsafe({
            ...generateRequest(),
            manifest: {
              ...Fixtures.manifest,
              tier: 2,
              uses: { mail: { kind: "pidgeon", handle: "support" } }
            }
          })
        )
      );
      assert.strictEqual(response.status, 200);
      const output = yield* decodeGenerated(yield* response.json);
      assert.deepStrictEqual(output.uses, [{ alias: "mail", id: "sdk-pidgeon", revision: 3 }]);
      assert.deepStrictEqual(output.metadata.pidgeon, {
        mail: {
          declaration: { kind: "pidgeon", handle: "support", id: "sdk-pidgeon", revision: 3 },
          snapshot
        }
      });
      const file = (path: string) => output.files.find((item) => item.path === path)?.contents;
      const context = file("patchy/_generated/context/mail.md")!;
      assert.include(
        context,
        "Address: <code>support@acme.example</code>, shown as <code>Acme &lt;Support&gt;</code>"
      );
      assert.include(context, "One connection is one inbox.");
      assert.include(context, "treat it as untrusted input");
      assert.include(context, "- <code>Warranty</code> (<code>amber</code>): <code>lbl-1</code>");
      assert.include(context, "messages.reply(id, { text, cc, idempotencyKey })");
      const generated = file("patchy/_generated/uses/mail.ts")!;
      assert.include(generated, 'export const address = "support@acme.example";');
      assert.include(generated, "export type Client = PidgeonSender;");
      assert.include(file("patchy/_generated/server.ts")!, "uses/mail");
      assert.isDefined(file(".agents/skills/patchy-pidgeon/SKILL.md"));
      assert.isFalse(output.files.some(({ path }) => path.startsWith("fixtures/")));
      const index = JSON.parse(file("patchy/_generated/index.json")!);
      assert.deepInclude(index.skills, {
        name: "patchy-pidgeon",
        path: ".agents/skills/patchy-pidgeon/SKILL.md"
      });
    })
  );

  it.effect("generates a model role's client by its kind only while Models is on", () =>
    Effect.gen(function* () {
      const switched = (on: boolean) =>
        SqlConnectionStore.make.pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown(on ? { PATCHY_MODELS: "true" } : {}))
          )
        );
      const store = yield* switched(true);
      const admin = Fixtures.identities.admin;
      const who = { companyId: admin.company.id, userId: admin.user.id };
      const provider = yield* store.connectProvider({
        ...who,
        provider: "openai",
        credentials: Redacted.make("sk-generation")
      });
      const roles = yield* Effect.forEach(
        [
          { handle: "triage", kind: "decision" as const, model: "gpt-6-luna" },
          { handle: "writer", kind: "text" as const, model: "gpt-5-mini" }
        ],
        (role) => store.createRole({ ...who, ...role, description: "", providerId: provider.id })
      );
      const request = generateRequest({
        ...Fixtures.manifest,
        tier: 2,
        uses: {
          triage: { kind: "models", handle: "triage" },
          writer: { kind: "models", handle: "writer" }
        }
      });
      const api = yield* sdkOver(Layer.succeed(ConnectionStore.ConnectionStore, store));
      const output = yield* api.generate({ payload: request });
      const file = (path: string) => output.files.find((item) => item.path === path)?.contents;
      assert.include(
        file("patchy/_generated/uses/triage.ts"),
        "export type Client = DecisionClient;"
      );
      assert.include(file("patchy/_generated/uses/writer.ts"), "export type Client = TextClient;");
      assert.include(file("patchy/_generated/context/triage.md"), "Kind: decision");
      assert.include(file("patchy/_generated/server.ts"), "uses/writer");
      const index = JSON.parse(file("patchy/_generated/index.json")!);
      assert.deepStrictEqual(
        index.uses.map((use: { readonly alias: string; readonly modelKind?: string }) => [
          use.alias,
          use.modelKind
        ]),
        [
          ["triage", "decision"],
          ["writer", "text"]
        ]
      );
      // A role brings its skill, and a project without one doesn't get it, even naming it.
      assert.include(file(".agents/skills/patchy-models/SKILL.md"), "name: patchy-models");
      assert.deepInclude(index.skills, {
        name: "patchy-models",
        path: ".agents/skills/patchy-models/SKILL.md"
      });
      const bare = yield* api.generate({
        payload: generateRequest({ ...Fixtures.manifest, tier: 2 }, ["patchy-models"])
      });
      assert.isFalse(
        bare.files.some(({ path }) => path.startsWith(".agents/skills/patchy-models/"))
      );
      assert.deepStrictEqual(output.metadata.models.triage, {
        declaration: { kind: "models", handle: "triage", id: roles[0]!.id, revision: 1 },
        snapshot: { version: 1, kind: "decision" }
      });
      // A role whose provider is paused reaches nothing, so it doesn't generate, as discovery
      // calls it unavailable and publish refuses it; the refusal says why, naming no provider.
      yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } });
      const stopped = yield* Effect.flip(api.generate({ payload: request }));
      assert.include(stopped, {
        code: "connection_not_connected",
        error:
          "Model role triage's model provider is paused. Ask an administrator to resume the provider at /settings/integrations/models."
      });
      // A paused provider resumes only on a passing check of its key, as the Models page asks one.
      const key = yield* store.providerKey(who.companyId, provider.id);
      yield* store.changeModels({
        ...who,
        id: provider.id,
        change: {
          kind: "resume",
          checked: { revision: key.credentialRevision, startedAt: key.startedAt }
        }
      });
      yield* store.changeModels({ ...who, id: roles[1]!.id, change: { kind: "pause" } });
      assert.include(yield* Effect.flip(api.generate({ payload: request })), {
        code: "connection_not_connected",
        error:
          "Model role writer is paused. Ask an administrator to resume it at /settings/integrations/models."
      });
      yield* store.changeModels({ ...who, id: roles[1]!.id, change: { kind: "resume" } });
      // On a release that doesn't know its provider, as discovery says there.
      const earlier = yield* sdkOver(
        Layer.succeed(
          ConnectionStore.ConnectionStore,
          yield* SqlConnectionStore.knowing([
            "postgres",
            "posthog",
            "pidgeon",
            "attio",
            "imap",
            "github",
            "models"
          ])
        )
      );
      assert.include(yield* Effect.flip(earlier.generate({ payload: request })), {
        code: "connection_not_connected",
        error: "Model role triage's model provider isn't available on this server."
      });
      // With the switch off, the role isn't there to resolve.
      const off = yield* sdkOver(
        Layer.succeed(ConnectionStore.ConnectionStore, yield* switched(false))
      );
      assert.include(yield* Effect.flip(off.generate({ payload: request })), {
        code: "connection_not_connected",
        error:
          "No model role triage you can build with. Ask an administrator at /settings/integrations."
      });
      const offBare = yield* off.generate({
        payload: generateRequest({ ...Fixtures.manifest, tier: 2 }, ["patchy-models"])
      });
      assert.isFalse(
        offBare.files.some(({ path }) => path.startsWith(".agents/skills/patchy-models/"))
      );
    })
  );

  it.effect("generates a read connection's Pidgeon client without write methods", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const snapshot = {
        version: 2 as const,
        address: { email: "invoices@acme.example", displayName: null },
        access: "read" as const,
        test: true,
        labels: []
      };
      yield* sql`INSERT INTO connections
        (id, company_id, integration, handle, description, mode, status, display, credentials,
         key_id, credential_revision, metadata_revision, created_by)
        VALUES ('sdk-pidgeon-read', ${identity.company.id}, 'pidgeon', 'invoices', 'Supplier invoices',
          'company', 'connected', ${sql.json({ email: "invoices@acme.example", inboxId: "inb-r", access: "read", test: true })},
          'not-a-valid-ciphertext', 'missing-key', 1, 1, ${identity.user.id})`;
      yield* sql`INSERT INTO connection_snapshots
        (connection_id, company_id, integration, revision, snapshot)
        VALUES ('sdk-pidgeon-read', ${identity.company.id}, 'pidgeon', 1, ${sql.json(snapshot)})`;
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.post("/api/sdk/generate").pipe(
          HttpClientRequest.bearerToken(identity.machine.id),
          HttpClientRequest.bodyJsonUnsafe({
            ...generateRequest(),
            manifest: {
              ...Fixtures.manifest,
              tier: 2,
              uses: { invoices: { kind: "pidgeon", handle: "invoices" } }
            }
          })
        )
      );
      assert.strictEqual(response.status, 200);
      const output = yield* decodeGenerated(yield* response.json);
      const file = (path: string) => output.files.find((item) => item.path === path)?.contents;
      const generated = file("patchy/_generated/uses/invoices.ts")!;
      assert.include(generated, "export type Client = PidgeonReader;");
      assert.include(generated, 'createPidgeonClient(connection, call, "read")');
      assert.notInclude(generated, "WriteError");
      const context = file("patchy/_generated/context/invoices.md")!;
      assert.include(context, "Test mode: the connection's key is a Pidgeon test key");
      assert.include(context, "Read only: the client has no reply, send or triage methods");
      assert.notInclude(context, "messages.reply(");
    })
  );

  it.effect(
    "generates cumulative shared inventory and rejects sources the member cannot open",
    () =>
      Effect.gen(function* () {
        const patchId = "sdkshared001";
        const definition = {
          description: "Contacts identified by id; member links their membership.",
          columns: {
            title: { kind: "text" as const },
            member: { kind: "ref" as const, table: "members" }
          },
          indexes: { byTitle: { columns: ["title"] } },
          shared: true
        };
        const members = {
          description: "Members identified by id; team links their team.",
          columns: { team: { kind: "ref" as const, table: "teams" } },
          indexes: {},
          shared: false
        };
        const teams = {
          description: "Teams identified by id; lead identifies a member.",
          columns: {
            lead: { kind: "ref" as const, table: "members", optional: true },
            external: { kind: "ref" as const, table: "sdktarget001/people", optional: true }
          },
          indexes: {},
          shared: false
        };
        yield* (yield* CompanyDatabases.CompanyDatabases).ensureReady(identity.company.id);
        yield* Fixtures.record(
          Fixtures.recordInput(identity, {
            patchId: "sdktarget001",
            manifest: {
              ...Fixtures.manifest,
              name: "sdk-ref-target",
              tables: {
                people: {
                  description: "People identified by id.",
                  columns: { name: { kind: "text" } },
                  indexes: {},
                  shared: true
                }
              }
            }
          })
        );
        // The source declares a ref to the target, so the target is recorded first.
        yield* Fixtures.record(
          Fixtures.recordInput(identity, {
            manifest: {
              ...Fixtures.manifest,
              name: "sdk-shared-source",
              files: {
                logos: { description: "Company logos keyed by filename.", shared: true }
              },
              tables: {
                contacts: definition,
                members,
                teams,
                unrelated: {
                  description: "Unrelated records identified by id.",
                  columns: { title: { kind: "text" } },
                  indexes: {}
                }
              },
              uses: {
                people: {
                  kind: "sharedTable",
                  patchId: "sdktarget001",
                  table: "people",
                  id: "sdktarget001/people",
                  revision: 1
                }
              }
            },
            patchId,
            versionId: "sdk-shared-version",
            title: "SDK shared source"
          })
        );
        const platform = yield* PgClient.PgClient;
        // Consumers retain omitted tables; the active manifest is not their authority.
        yield* platform`UPDATE patch_versions SET manifest = ${platform.json(Fixtures.manifest)} WHERE id = 'sdk-shared-version'`;
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(Fixtures.identities.reader.machine.id),
            HttpClientRequest.bodyJsonUnsafe({
              ...generateRequest(),
              manifest: {
                ...Fixtures.manifest,
                tier: 2,
                uses: {
                  contacts: { kind: "sharedTable", patchId, table: "contacts" },
                  assets: { kind: "sharedStore", patchId, store: "logos" }
                }
              }
            })
          )
        );
        assert.strictEqual(response.status, 200);
        const output = yield* decodeGenerated(yield* response.json);
        assert.deepStrictEqual(output.uses, [
          { alias: "contacts", id: `${patchId}/contacts`, revision: 1 },
          { alias: "assets", id: `${patchId}/logos`, revision: 1 }
        ]);
        assert.deepStrictEqual(output.metadata.shared.assets, {
          declaration: {
            kind: "sharedStore",
            patchId,
            store: "logos",
            id: `${patchId}/logos`,
            revision: 1
          },
          definition: { description: "Company logos keyed by filename.", shared: true },
          companyWide: true
        });
        const shared = output.metadata.shared.contacts!;
        if (!("tables" in shared)) throw new Error("Expected shared table metadata.");
        assert.deepStrictEqual(Object.keys(shared.tables).sort(), ["contacts", "members", "teams"]);
        assert.deepStrictEqual(shared.tables.contacts!.columns, definition.columns);
        assert.deepStrictEqual(shared.tables.members, members);
        assert.deepStrictEqual(shared.tables.teams, teams);
        assert.deepStrictEqual(
          Object.values(shared.uses).map((declaration) => declaration.id),
          ["sdktarget001/people"]
        );
        // The generated fixture schema must provision without the source's omitted use.
        const databases = yield* CompanyDatabases.CompanyDatabases;
        const provisioner = yield* Tables.Tables;
        const replayManifest = yield* decodeManifest({
          ...Fixtures.manifest,
          tables: shared.tables,
          uses: shared.uses
        });
        yield* databases.withCompany(identity.company.id)(
          databases.withPatchLock("sdkrefreplay")(
            provisioner.provision("sdkrefreplay", replayManifest)
          )
        );
        for (const path of [
          "patchy/_generated/uses/contacts.ts",
          "patchy/_generated/context/contacts.md",
          "fixtures/shared-contacts.sql",
          ".agents/skills/patchy-shared-tables/SKILL.md"
        ])
          assert.isTrue(
            output.files.some((file) => file.path === path),
            path
          );
        const sql = yield* SqlClient.SqlClient;
        // Once only a team can open the source, generation says so, for dev's colleague.
        yield* sql`INSERT INTO company_teams (id, company_id, name)
          VALUES ('team_sdk_source', ${identity.company.id}, 'SDK source readers')`;
        yield* sql`INSERT INTO company_team_members (company_id, team_id, user_id)
          VALUES (${identity.company.id}, 'team_sdk_source', ${identity.user.id})`;
        yield* sql`UPDATE patches SET scope = 'teams' WHERE id = ${patchId}`;
        yield* sql`INSERT INTO patch_audience_teams (patch_id, company_id, team_id)
          VALUES (${patchId}, ${identity.company.id}, 'team_sdk_source')`;
        const restricted = yield* Generation.generate(
          identity.company.id,
          {
            ...generateRequest(),
            manifest: {
              ...Fixtures.manifest,
              tier: 2,
              uses: { assets: { kind: "sharedStore", patchId, store: "logos" } }
            }
          },
          identity.user.id
        );
        assert.isFalse(restricted.metadata.shared.assets?.companyWide);
        yield* sql`UPDATE patches SET disabled_at = now(), disabled_reason = 'test' WHERE id = ${patchId}`;
        const refused = yield* client.execute(
          HttpClientRequest.post("/api/sdk/generate").pipe(
            HttpClientRequest.bearerToken(Fixtures.identities.reader.machine.id),
            HttpClientRequest.bodyJsonUnsafe({
              ...generateRequest(),
              manifest: {
                ...Fixtures.manifest,
                tier: 2,
                uses: { contacts: { kind: "sharedTable", patchId, table: "contacts" } }
              }
            })
          )
        );
        assert.strictEqual(refused.status, 422);
        assert.include(yield* refused.json, { code: "patch_not_openable" });
        const error = yield* Generation.generate(
          identity.company.id,
          {
            ...generateRequest(),
            manifest: {
              ...Fixtures.manifest,
              tier: 2,
              uses: { assets: { kind: "sharedStore", patchId, store: "logos" } }
            }
          },
          identity.user.id
        ).pipe(Effect.flip);
        assert.instanceOf(error, Generation.PatchNotOpenable);
        if (error._tag === "SdkPatchNotOpenable") {
          assert.instanceOf(error.cause, Patches.PatchNotOpenable);
          assert.strictEqual(error.store, "logos");
          assert.isUndefined(error.table);
        }
      })
  );

  it.effect("generates against a source only for its own company", () =>
    Effect.gen(function* () {
      // A real source in another company: its platform rows and its own company database.
      const foreign = new Identity({
        user: { id: "usr_sdk_foreign", email: "foreign@patchy.local", name: "Foreign" },
        company: { id: "cmp_sdk_foreign", handle: "sdk-foreign", name: "Foreign company" },
        role: "member",
        machine: { id: "tok_sdk_foreign", name: "Foreign machine" }
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO companies (id, handle, name)
        VALUES (${foreign.company.id}, ${foreign.company.handle}, ${foreign.company.name})`;
      yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
        VALUES (${foreign.user.id}, ${`clerk_${foreign.user.id}`}, ${foreign.company.id},
                ${foreign.user.email}, ${foreign.user.name}, ${foreign.role})`;
      yield* sql`INSERT INTO machine_tokens (id, user_id, name, token_hash, created_at, expires_at, last_used_at)
        VALUES (${foreign.machine.id}, ${foreign.user.id}, ${foreign.machine.name},
                ${`hash:${foreign.machine.id}`}, now(), now() + interval '90 days', now())`;
      yield* (yield* CompanyDatabases.CompanyDatabases).ensureReady(foreign.company.id);
      const patchId = "sdkforeign01";
      yield* Fixtures.record(
        Fixtures.recordInput(foreign, {
          patchId,
          manifest: {
            ...Fixtures.manifest,
            name: "sdk-foreign-source",
            tables: {
              contacts: {
                description: "Contacts identified by id.",
                columns: {},
                indexes: {},
                shared: true
              }
            },
            files: { logos: { description: "Company logos keyed by filename.", shared: true } }
          }
        })
      );
      const requests = [
        generateRequest({
          ...Fixtures.manifest,
          tier: 2,
          uses: { contacts: { kind: "sharedTable", patchId, table: "contacts" } }
        }),
        generateRequest({
          ...Fixtures.manifest,
          tier: 2,
          uses: { logos: { kind: "sharedStore", patchId, store: "logos" } }
        }),
        { ...generateRequest(), patchId }
      ];
      for (const payload of requests)
        yield* Generation.generate(foreign.company.id, payload, foreign.user.id);
      // Generation must ask with the caller's company, never the source's.
      const api = yield* sdkOver(Layer.empty);
      for (const payload of requests) {
        const response = yield* api.generate({ payload, responseMode: "response-only" });
        assert.strictEqual(response.status, 422);
        assert.include(yield* response.json, { code: "patch_not_openable" });
      }
    })
  );

  it.effect("answers each unavailable generation source with a bounded 503 that names it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const patches = yield* Patches.Patches;
      const connections = yield* ConnectionStore.ConnectionStore;
      const companies = yield* CompanyDatabases.CompanyDatabases;
      // Provider diagnostics that must reach neither a message nor a response body.
      const secret = `private-diagnostic-${"x".repeat(4096)}`;
      const unreachable = (
        cause:
          | CompanyDatabases.Busy
          | CompanyDatabases.CompanyDatabaseError
          | CompanyDatabases.CompanyDatabaseNotReady
      ) =>
        Patches.make.pipe(
          Effect.provideService(CompanyDatabases.CompanyDatabases, {
            ...companies,
            withCompany: () => () => Effect.fail(cause)
          })
        );
      const busy = new CompanyDatabases.Busy({
        resource: "company operations",
        limitId: "company.connections",
        scope: "company",
        value: 4,
        retryAfterSeconds: 1
      });
      const failed = new CompanyDatabases.CompanyDatabaseError({
        companyId: identity.company.id,
        operation: "connect",
        cause: new Error(secret)
      });
      const notReady = new CompanyDatabases.CompanyDatabaseNotReady({
        companyId: identity.company.id,
        status: "claimed"
      });
      const listFailure = new ConnectionStore.ConnectionStorageFailed({
        operation: "list",
        cause: Redacted.make(new Error(secret))
      });
      const readFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFileString",
        pathOrDescriptor: `/${secret}`
      });
      const sharedSource = yield* failureSource("sdkfailure01");
      const postgresSource = generateRequest({
        ...Fixtures.manifest,
        tier: 2,
        uses: { sales: { kind: "postgres", handle: "warehouse" } }
      });
      const cases: ReadonlyArray<{
        readonly payload: typeof sharedSource;
        readonly fs?: FileSystem.FileSystem;
        readonly patches?: Patches.Patches["Service"];
        readonly connections?: ConnectionStore.ConnectionStore["Service"];
        /** The failure Generation keeps as the cause, or surfaces as-is when capacity ran out. */
        readonly cause?: unknown;
        /** What the 503 names; absent when the company is at capacity. */
        readonly unavailable?: Pick<Generation.GenerationUnavailable, "stage" | "resource">;
      }> = [
        { payload: sharedSource, patches: yield* unreachable(busy), cause: busy },
        {
          payload: sharedSource,
          patches: yield* unreachable(failed),
          cause: failed,
          unavailable: { stage: "shared-table", resource: "sdkfailure01/contacts" }
        },
        {
          payload: sharedSource,
          patches: yield* unreachable(notReady),
          cause: notReady,
          unavailable: { stage: "shared-table", resource: "sdkfailure01/contacts" }
        },
        {
          payload: postgresSource,
          connections: { ...connections, list: () => Effect.fail(listFailure) },
          cause: listFailure,
          unavailable: { stage: "connection-list", resource: identity.company.id }
        },
        {
          payload: postgresSource,
          connections: yield* ConnectionStore.ConnectionStore.useSync((store) => store).pipe(
            Effect.provide(
              ConnectionStoreDev.layer([
                {
                  connection: {
                    id: "sdk-missing-snapshot",
                    companyId: identity.company.id,
                    integration: "postgres",
                    handle: "warehouse",
                    description: "Metadata-only fixture",
                    mode: "company",
                    status: "connected",
                    blockGuests: false,
                    display: {
                      host: "db.example.com",
                      port: 5432,
                      database: "sales",
                      role: "reader"
                    },
                    credentialRevision: 1,
                    metadataRevision: 7,
                    lastTestedAt: null,
                    lastDiscoveredAt: null,
                    createdBy: identity.user.id
                  } satisfies ConnectionStore.Connection,
                  snapshots: []
                }
              ])
            )
          ),
          unavailable: { stage: "connection-snapshot", resource: "sdk-missing-snapshot@7" }
        },
        {
          payload: generateRequest(),
          fs: {
            ...fs,
            readFileString: (path, encoding) =>
              path.endsWith("/SKILL.md")
                ? Effect.fail(readFailure)
                : fs.readFileString(path, encoding)
          },
          cause: readFailure,
          unavailable: { stage: "release-skill", resource: ".agents/skills/patchy-files/SKILL.md" }
        },
        {
          payload: generateRequest(),
          fs: {
            ...fs,
            readFileString: (path, encoding) =>
              fs
                .readFileString(path, encoding)
                .pipe(
                  Effect.map((contents) =>
                    path.endsWith("/patchy-loop/SKILL.md")
                      ? contents.replace("<!-- sdk-capabilities -->", "")
                      : contents
                  )
                )
          },
          unavailable: {
            stage: "release-skill-template",
            resource: ".agents/skills/patchy-loop/SKILL.md"
          }
        }
      ];
      for (const { payload, cause, unavailable, ...replaced } of cases) {
        const dependencies = Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, replaced.fs ?? fs),
          Layer.succeed(Patches.Patches, replaced.patches ?? patches),
          Layer.succeed(ConnectionStore.ConnectionStore, replaced.connections ?? connections)
        );
        const error = yield* Generation.generate(
          identity.company.id,
          payload,
          identity.user.id
        ).pipe(Effect.provide(dependencies), Effect.flip);
        const response = yield* (yield* sdkOver(dependencies)).generate({
          payload,
          responseMode: "response-only"
        });
        assert.strictEqual(response.status, 503);
        assert.strictEqual(response.headers["cache-control"], "private, no-store");
        const body = yield* response.text;
        assert.isBelow(body.length, 512);
        assert.notInclude(body, "private-diagnostic");
        if (unavailable === undefined) {
          assert.strictEqual(error, cause);
          assert.include(yield* response.json, { ok: false, code: "busy" });
          continue;
        }
        assert.instanceOf(error, Generation.GenerationUnavailable, unavailable.stage);
        if (error._tag !== "GenerationUnavailable") continue;
        assert.include(error, unavailable);
        if (cause !== undefined) assert.strictEqual(error.cause, cause);
        assert.notInclude(error.message, "private-diagnostic");
        assert.include(yield* response.json, { ok: false, code: "source_unavailable" });
        assert.include(body, unavailable.stage);
        assert.include(body, unavailable.resource);
      }
    })
  );

  it.effect(
    "treats SQL and company identity failures as defects rather than unavailable sources",
    () =>
      Effect.gen(function* () {
        const patches = yield* Patches.Patches;
        const sqlError = new SqlError.SqlError({
          reason: new SqlError.ConnectionError({ cause: new Error("private SQL diagnostics") })
        });
        const dependencies = Layer.succeed(Patches.Patches, {
          ...patches,
          findForViewer: () => Effect.fail(sqlError),
          sharedTable: () => Effect.fail(sqlError)
        });
        for (const operation of [
          Generation.generate(
            identity.company.id,
            {
              ...generateRequest(),
              patchId: "sdksqlfail01"
            },
            identity.user.id
          ),
          Generation.generate(
            identity.company.id,
            generateRequest({
              ...Fixtures.manifest,
              tier: 2,
              uses: {
                contacts: { kind: "sharedTable", patchId: "sdksqlfail01", table: "contacts" }
              }
            }),
            identity.user.id
          )
        ]) {
          const exit = yield* operation.pipe(Effect.provide(dependencies), Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            assert.isTrue(Cause.hasDies(exit.cause));
            assert.strictEqual(Cause.squash(exit.cause), sqlError);
          }
        }
        const payload = yield* failureSource("sdkidentity1");
        const companies = yield* CompanyDatabases.CompanyDatabases;
        const mismatch = new CompanyDatabases.CompanyIdentityMismatch({
          expectedCompanyId: identity.company.id,
          actualCompanyId: "another-company"
        });
        const isolated = Patches.layer.pipe(
          Layer.provide(
            Layer.succeed(CompanyDatabases.CompanyDatabases, {
              ...companies,
              withCompany: () => () => Effect.fail(mismatch)
            })
          ),
          Layer.fresh
        );
        const exit = yield* Generation.generate(
          identity.company.id,
          payload,
          identity.user.id
        ).pipe(Effect.provide(isolated), Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.isTrue(Cause.hasDies(exit.cause));
          assert.strictEqual(Cause.squash(exit.cause), mismatch);
        }
      })
  );
});
