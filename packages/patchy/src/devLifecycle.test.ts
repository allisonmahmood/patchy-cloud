// @effect-diagnostics nodeBuiltinImport:off -- Exercise real CLI processes, sockets, signals and no-follow filesystem boundaries.
import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { GenerateRequest, Identity, PatchInventory } from "@patchy/api";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { generateClient } from "../../sdk/src/generateClient.js";
import { generateServer } from "../../sdk/src/generateServer.js";
import { LocalError } from "./CliError.js";
import * as DevLifecycle from "./devLifecycle.js";
import * as Instance from "./Instance.js";
import * as Output from "./Output.js";
import {
  atomicJson,
  birth,
  directory,
  lock,
  readRecord,
  sameProcess,
  type Daemon
} from "./devState.js";
import { RELEASE, MANIFEST_VERSION, WIRE_VERSION } from "./release.js";
import toolchain from "./toolchain.json" with { type: "json" };
import { sdkCapabilities } from "../../sdk/src/sdkCapabilities.js";
import { NodeCryptography } from "@patchy/core";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const tarballPath = `/sdk/patchy-${RELEASE}-${"a".repeat(64)}.tgz`;
const decodeGenerate = Schema.decodeUnknownSync(GenerateRequest);
const identity = new Identity({
  user: { id: "lifecycle-user", email: "lifecycle@example.test", name: "Lifecycle" },
  company: { id: "lifecycle-company", handle: "lifecycle", name: "Lifecycle" },
  role: "admin",
  machine: { id: "lifecycle-machine", name: "Lifecycle test" }
});
const patchId = "localdev0000";
const versionId = "ver_000000000000000000000000";
const inventory = new PatchInventory({
  schemaRevision: 1,
  tables: {
    notes: {
      description: "Notes identified by id.",
      columns: { title: { kind: "text" } },
      indexes: {}
    }
  },
  files: { attachments: { description: "Attachments keyed by filename." } }
});
const idleProcess =
  "require('node:net').createServer().listen(0, '127.0.0.1', () => console.log('ready'));";
interface Running {
  readonly child: ChildProcess;
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly stdout: () => string;
  readonly stderr: () => string;
}

const subprocess = (args: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv = {}) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const executablePath = yield* Config.String("PATH").pipe(Config.withDefault(""));
      const child = spawn(process.execPath, [...args], {
        cwd,
        env: {
          PATH: executablePath,
          HOME: cwd,
          PATCHY_STATE_DIR: path.join(cwd, "auth"),
          ...env
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code, signal) => resolve({ code, signal }));
        }
      );
      // A failed spawn can happen before the test starts awaiting its result.
      void exit.catch(() => undefined);
      return { child, exit, stdout: () => stdout, stderr: () => stderr };
    }),
    (running) =>
      Effect.promise(async () => {
        if (running.child.exitCode === null && running.child.signalCode === null)
          running.child.kill("SIGKILL");
        await running.exit.catch(() => undefined);
      })
  );

const output = (running: Running, stream: "stdout" | "stderr", text: string) =>
  Effect.promise(
    (signal) =>
      new Promise<void>((resolve, reject) => {
        const pipe = running.child[stream]!;
        const cleanup = () => {
          pipe.off("data", check);
          running.child.off("close", closed);
          signal.removeEventListener("abort", aborted);
        };
        const check = () => {
          if (running[stream]().includes(text)) {
            cleanup();
            resolve();
          }
        };
        const closed = () => {
          cleanup();
          reject(new Error(`Child exited before ${text}: ${running.stdout()} ${running.stderr()}`));
        };
        const aborted = () => {
          cleanup();
          resolve();
        };
        pipe.on("data", check);
        running.child.once("close", closed);
        signal.addEventListener("abort", aborted, { once: true });
        check();
        if (
          !running[stream]().includes(text) &&
          (running.child.exitCode !== null || running.child.signalCode !== null)
        )
          closed();
      })
  ).pipe(Effect.timeout("20 seconds"));

// Starting dev builds with Vite and boots workerd; on a loaded run that alone can pass 12s.
const exited = (running: Running) =>
  Effect.promise(() => running.exit).pipe(Effect.timeout("30 seconds"));
const withKey = { PATCHY_API_TOKEN: "disposable-lifecycle-token" };
const cli = (
  root: string,
  instance: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = withKey
) =>
  subprocess(
    [path.join(root, "node_modules/patchy/dist/index.js"), "dev", ...args, "--api-url", instance],
    root,
    env
  );
const command = Effect.fn("test.lifecycle.command")(function* (
  root: string,
  instance: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv
) {
  const running = yield* cli(root, instance, [...args, "--json"], env);
  const result = yield* exited(running);
  assert.strictEqual(result.code, 0, running.stderr());
  assert.strictEqual(running.stderr(), "");
  return JSON.parse(running.stdout());
});

/** The repo's PostHog declaration, when a fixture reads one; dev reads it through the stub. */
const product = { kind: "posthog" as const, id: "conn_product", handle: "product", revision: 1 };
/** The repo's Pidgeon declaration, when a fixture declares only that; dev reads it the same way. */
const support = { kind: "pidgeon" as const, id: "conn_support", handle: "support", revision: 1 };
/** The thread the stub's dev door answers a Pidgeon read with. */
const thread = {
  id: "thr_1",
  subject: "Where is my order?",
  status: "open",
  folder: "inbox",
  labels: [],
  messageCount: 1,
  unreadCount: 1,
  lastMessageAt: "2026-10-26T09:00:00.000Z",
  createdAt: "2026-10-25T08:00:00.000Z"
};

const makeFixture = Effect.fn("test.lifecycle.fixture")(function* (
  options: { readonly posthog?: boolean; readonly pidgeon?: boolean } = {}
) {
  const declared = options.posthog
    ? { alias: "analytics", declaration: product, config: 'posthog("product")' }
    : options.pidgeon
      ? { alias: "support", declaration: support, config: 'pidgeon("support")' }
      : undefined;
  // A connection is tier 2's: its actions read it, through the instance in dev.
  const tier = declared === undefined ? 1 : 2;
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-lifecycle-" });
  const requests: string[] = [];
  /** What the instance's dev door received: the bearer and the body. */
  const devReads: Array<{ readonly authorization?: string; readonly body: unknown }> = [];
  const cloudDescription: { description: string; descriptionUpdatedAt: string | null } = {
    description: "",
    descriptionUpdatedAt: null
  };
  /** The company look generation hands out; revision 0 leaves look.css out of the repo. */
  const cloudLook = { revision: 0, css: "" };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const url = request.url ?? "";
          requests.push(url);
          const respond = (body: unknown, status = 200) => {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(JSON.stringify(body));
          };
          if (url === "/api/release")
            return respond({
              release: RELEASE,
              package: { tarball: tarballPath, integrity: `sha512-${"A".repeat(86)}==` },
              manifestVersion: MANIFEST_VERSION,
              wireVersion: WIRE_VERSION,
              toolchain
            });
          if (url === "/api/me") return respond(identity);
          if (url === `/api/patches/${patchId}/inventory`) return respond(inventory);
          if (url === `/api/patches/${patchId}?state=all`)
            return respond({
              id: patchId,
              name: "lifecycle-test",
              address: `http://localhost/lifecycle/lifecycle-test`,
              owner: { id: identity.user.id, name: identity.user.name, deactivated: false },
              mine: true,
              tier: 1,
              scope: "company",
              ...cloudDescription,
              state: "live",
              retiredAt: null,
              deletedAt: null,
              purgeAt: null,
              currentVersion: 1,
              publishedAt: "2026-09-01T00:00:00.000Z",
              title: "Lifecycle",
              inventory: { tables: [], stores: [] },
              reads: []
            });
          if (url === "/api/connections/dev-read") {
            devReads.push({
              ...(request.headers.authorization === undefined
                ? {}
                : { authorization: request.headers.authorization }),
              body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
            });
            return respond({
              ok: true,
              value: options.pidgeon
                ? { threads: [thread], nextCursor: null }
                : { ok: true, rows: [{ event: "$pageview" }] }
            });
          }
          if (url === "/api/sdk/generate") {
            try {
              const { manifest } = decodeGenerate(
                JSON.parse(Buffer.concat(chunks).toString("utf8"))
              );
              assert.deepStrictEqual(
                manifest.uses,
                declared === undefined
                  ? {}
                  : {
                      [declared.alias]: {
                        kind: declared.declaration.kind,
                        handle: declared.declaration.handle
                      }
                    }
              );
              const stamps =
                declared === undefined
                  ? []
                  : [
                      {
                        alias: declared.alias,
                        id: declared.declaration.id,
                        revision: 1,
                        declaration: declared.declaration
                      }
                    ];
              return respond({
                ok: true,
                uses: stamps.map(({ alias, id, revision }) => ({ alias, id, revision })),
                metadata: {
                  postgres: {},
                  shared: {},
                  pidgeon: options.pidgeon
                    ? {
                        support: {
                          declaration: support,
                          snapshot: {
                            version: 2,
                            address: {
                              email: "support@acme.example",
                              displayName: null
                            },
                            access: "send",
                            test: false,
                            labels: []
                          }
                        }
                      }
                    : {},
                  posthog: options.posthog
                    ? {
                        analytics: {
                          declaration: product,
                          snapshot: {
                            version: 1,
                            events: [],
                            eventProperties: [],
                            personProperties: []
                          }
                        }
                      }
                    : {}
                },
                files: [
                  { path: "patchy/_generated/client.ts", contents: generateClient({ tier }) },
                  ...(declared === undefined
                    ? []
                    : [
                        {
                          path: "patchy/_generated/server.ts",
                          contents: generateServer({ modules: ["live"] })
                        }
                      ]),
                  ...(cloudLook.revision === 0
                    ? []
                    : [{ path: "patchy/_generated/look.css", contents: cloudLook.css }]),
                  {
                    path: "patchy/_generated/index.json",
                    contents: JSON.stringify({
                      release: RELEASE,
                      manifestVersion: MANIFEST_VERSION,
                      uses: stamps,
                      skills: [],
                      capabilities: sdkCapabilities,
                      ...(cloudLook.revision === 0
                        ? {}
                        : {
                            look: {
                              revision: cloudLook.revision,
                              author: { id: identity.user.id, name: identity.user.name },
                              createdAt: "2026-10-01T00:00:00.000Z",
                              note: `look ${cloudLook.revision}`
                            }
                          })
                    })
                  }
                ]
              });
            } catch (error) {
              return respond({ ok: false, error: String(error) }, 500);
            }
          }
          respond({ ok: false, error: `Unexpected fixture route: ${url}` }, 404);
        });
      })
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections();
            server.close((error) => (error ? reject(error) : resolve()));
          })
      )
  );
  yield* Effect.promise(
    () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  );
  const instance = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  yield* fs.writeFileString(
    path.join(root, "patchy.json"),
    JSON.stringify({
      instance,
      patch: patchId,
      description: "Local purpose",
      custom: { keep: true }
    })
  );
  yield* fs.writeFileString(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "lifecycle-test",
      type: "module",
      private: true,
      devDependencies: { patchy: `${instance}${tarballPath}` }
    })
  );
  yield* fs.writeFileString(
    path.join(root, "patchy.config.ts"),
    'import { defineConfig, table, t, posthog, pidgeon } from "patchy/config";\n' +
      `export default defineConfig({ name: "lifecycle-test", tier: ${tier}, tables: { notes: table("Notes identified by id.", { title: t.text() }) }, files: { attachments: { description: "Attachments keyed by filename." } }, uses: ${declared === undefined ? "{}" : `{ ${declared.alias}: ${declared.config} }`} });\n`
  );
  if (declared !== undefined) {
    // Each action relays its connection's answer: the page's only way to it. Refresh would have
    // written the builders it imports.
    yield* fs.makeDirectory(path.join(root, "patchy/_generated"), { recursive: true });
    yield* fs.writeFileString(
      path.join(root, "patchy/_generated/server.ts"),
      generateServer({ modules: ["live"] })
    );
    yield* fs.makeDirectory(path.join(root, "server"));
    yield* fs.writeFileString(
      path.join(root, "server/live.ts"),
      options.posthog
        ? `import { action, t } from "../patchy/_generated/server.js";
export const views = action({ readOnly: true, args: {}, result: t.json(), handler: async (ctx) =>
  ctx.connections.analytics.query({ name: "views", query: "SELECT event FROM events LIMIT 10", shape: { event: t.text() } }) });
`
        : `import { action, t } from "../patchy/_generated/server.js";
export const threads = action({ readOnly: true, args: {}, result: t.json(), handler: async (ctx) =>
  ctx.connections.support.threads.list({}) });
export const send = action({ args: {}, result: t.json(), handler: async (ctx) =>
  ctx.connections.support.messages.send({ to: ["ana@customer.example"], subject: "Your order", text: "It shipped today.", idempotencyKey: "lifecycle-send-0001" }) });
`
    );
  }
  yield* fs.writeFileString(
    path.join(root, "index.html"),
    "<!doctype html><html><head><title>Lifecycle</title></head><body>Local lifecycle</body></html>"
  );
  yield* fs.makeDirectory(path.join(root, "node_modules"));
  yield* nodeFsLink(packageDir, path.join(root, "node_modules/patchy"));
  if (declared !== undefined)
    yield* nodeFsLink(
      path.dirname(
        createRequire(path.join(packageDir, "../execution/package.json")).resolve(
          "workerd/package.json"
        )
      ),
      path.join(root, "node_modules/workerd")
    );
  yield* nodeFsLink(
    path.dirname(require.resolve("vite/package.json")),
    path.join(root, "node_modules/vite")
  );
  const { stateDir } = yield* directory(root, instance);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const record = yield* Effect.promise(() => readRecord(stateDir));
      if (record && (yield* Effect.promise(() => sameProcess(record)))) {
        yield* Effect.sync(() => process.kill(record.pid, "SIGKILL"));
        yield* Effect.gen(function* () {
          // Detached daemons are not children of this test: poll their real kernel identity until reaped.
          while (yield* Effect.promise(() => sameProcess(record))) yield* Effect.sleep("10 millis");
        }).pipe(Effect.timeout("5 seconds"), Effect.orDie);
      }
    })
  );
  return { root, instance, stateDir, requests, cloudDescription, cloudLook, devReads };
});
const fixture = makeFixture();
const nodeFsLink = (from: string, to: string) =>
  Effect.promise(() => nodeFs.symlink(from, to, "dir"));

const call = Effect.fn("test.lifecycle.call")(function* (
  url: string,
  op: string,
  args: unknown,
  viewerId = identity.user.id
) {
  const http = yield* HttpClient.HttpClient;
  const origin = new URL(url).origin;
  const response = yield* http.execute(
    HttpClientRequest.post(`${origin}/api/runtime/call`).pipe(
      HttpClientRequest.setHeaders({
        origin,
        "x-patchy-wire": String(WIRE_VERSION),
        "x-patchy-principal": JSON.stringify({ userId: viewerId })
      }),
      HttpClientRequest.bodyJsonUnsafe({
        patchId,
        versionId,
        wire: WIRE_VERSION,
        principal: { userId: viewerId },
        op,
        args
      })
    )
  );
  const body = yield* response.json;
  assert.strictEqual(response.status, 200, JSON.stringify(body));
  return body;
});

it.live(
  "fresh CLI start is idempotent; stop preserves data and reset discards it before fetching published schema again",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, instance, stateDir, requests } = yield* fixture;
      const { joined, ...first } = yield* command(root, instance, []);
      assert.isFalse(joined);
      assert.isString(first.colleagueUrl);
      assert.notStrictEqual(new URL(first.colleagueUrl).origin, new URL(first.url).origin);
      const record = (yield* Effect.promise(() => readRecord(stateDir)))!;
      assert.isTrue(yield* Effect.promise(() => sameProcess(record)));
      const requested = requests.length;
      assert.deepStrictEqual(yield* command(root, instance, []), { ...first, joined: true });
      // Status observes the session; it neither starts nor joins one.
      assert.deepStrictEqual(yield* command(root, instance, ["status"]), first);
      assert.strictEqual(requests.length, requested);
      assert.isFalse(yield* fs.exists(path.join(stateDir, "baseline.json")));
      yield* call(
        first.colleagueUrl,
        "tables.insert",
        {
          table: "notes",
          row: { title: "Keep until reset" }
        },
        "usr_dev_colleague"
      );
      const origin = new URL(first.url).origin;
      const http = yield* HttpClient.HttpClient;
      const uploaded = yield* http.execute(
        HttpClientRequest.put(
          `${origin}/api/runtime/files/${patchId}/${versionId}/attachments/note.txt`
        ).pipe(
          HttpClientRequest.setHeaders({
            origin,
            "x-patchy-wire": String(WIRE_VERSION),
            "x-patchy-principal": JSON.stringify({ userId: identity.user.id })
          }),
          HttpClientRequest.bodyText("Disposable file", "text/plain")
        )
      );
      assert.strictEqual(uploaded.status, 200, yield* uploaded.text);
      assert.deepStrictEqual(yield* command(root, instance, ["stop"]), {
        ok: true,
        healthy: false,
        reset: false
      });
      assert.isFalse(yield* Effect.promise(() => sameProcess(record)));
      const log = yield* command(root, instance, ["logs"]);
      assert.deepStrictEqual(Object.keys(log).sort(), ["log", "ok", "text"]);
      const events = (log.text as string)
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.include(
        events.find(
          (event) => Array.isArray(event.operations) && event.operations.includes("tables.insert")
        ),
        { viewerId: "usr_dev_colleague", outcome: "success" }
      );
      const retained = yield* command(root, instance, []);
      assert.nestedPropertyVal(
        yield* call(retained.url, "tables.list", { table: "notes" }),
        "value.rows[0].title",
        "Keep until reset"
      );
      assert.nestedPropertyVal(
        yield* call(retained.url, "files.list", { store: "attachments" }),
        "value.files[0].name",
        "note.txt"
      );
      yield* fs.writeFileString(path.join(stateDir, "baseline.json"), "legacy disposable baseline");
      yield* fs.writeFileString(path.join(stateDir, "extra.bin"), "arbitrary disposable state");
      assert.deepStrictEqual(yield* command(root, instance, ["reset"]), {
        ok: true,
        healthy: false,
        reset: true
      });
      assert.deepStrictEqual(yield* fs.readDirectory(stateDir), []);
      const fresh = yield* command(root, instance, []);
      assert.nestedPropertyVal(
        yield* call(fresh.url, "tables.list", { table: "notes" }),
        "value.rows.length",
        0
      );
      assert.nestedPropertyVal(
        yield* call(fresh.url, "files.list", { store: "attachments" }),
        "value.files.length",
        0
      );
      assert.strictEqual(requests.filter((url) => url.endsWith("/inventory")).length, 3);
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 60_000 }
);

it.live(
  "a copied repo names the record it carried, and starts with its rows and files once that is deleted",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, instance, stateDir } = yield* fixture;
      const first = yield* command(root, instance, []);
      yield* call(first.url, "tables.insert", { table: "notes", row: { title: "Copied along" } });
      const record = yield* fs.readFileString(path.join(stateDir, "daemon.json"));
      yield* command(root, instance, ["stop"]);
      // A copy taken while dev ran carries the original's record.
      const copy = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-lifecycle-copy-" });
      yield* Effect.promise(() =>
        nodeFs.cp(root, copy, { recursive: true, verbatimSymlinks: true })
      );
      const copyState = (yield* directory(copy, instance)).stateDir;
      yield* fs.writeFileString(path.join(copyState, "daemon.json"), record);
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          const running = await readRecord(copyState);
          if (running && (await sameProcess(running))) process.kill(running.pid, "SIGKILL");
        })
      );
      const file = path.join(".patchy/dev", path.basename(copyState), "daemon.json");
      for (const args of [[], ["status"], ["reset"]]) {
        const refused = yield* cli(copy, instance, [...args, "--json"]);
        assert.strictEqual((yield* exited(refused)).code, 1);
        assert.strictEqual(
          JSON.parse(refused.stderr()).error,
          `The dev record ${file} belongs to ${JSON.parse(record).root} on ${instance}, so it was left untouched. If this repo is a copy, delete ${file} and run \`patchy dev\`; local rows and files are kept.`
        );
      }
      assert.strictEqual(yield* fs.readFileString(path.join(copyState, "daemon.json")), record);
      yield* fs.remove(path.join(copy, file));
      const started = yield* command(copy, instance, []);
      assert.nestedPropertyVal(
        yield* call(started.url, "tables.list", { table: "notes" }),
        "value.rows[0].title",
        "Copied along"
      );
      yield* command(copy, instance, ["stop"]);
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 60_000 }
);

// Project.test.ts owns the stamp comparison and devPreparation.test.ts the primitive reminders.
it.live(
  "a new dev session pulls a newer cloud description and a joined session makes no request",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, instance, requests, cloudDescription } = yield* fixture;
      const repoPath = path.join(root, "patchy.json");
      cloudDescription.description = "Portal purpose";
      cloudDescription.descriptionUpdatedAt = "2026-09-15T12:00:00.000Z";
      const first = yield* command(root, instance, []);
      assert.strictEqual(first.warnings.length, 1);
      assert.include(first.warnings[0], "Portal purpose");
      assert.include(first.warnings[0], "Local purpose");
      const synced = {
        instance,
        patch: patchId,
        description: "Portal purpose",
        descriptionSyncedAt: cloudDescription.descriptionUpdatedAt,
        custom: { keep: true }
      };
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(repoPath)), synced);

      cloudDescription.description = "Newer portal purpose";
      cloudDescription.descriptionUpdatedAt = "2026-09-16T12:00:00.000Z";
      const requested = requests.length;
      // Joining reads no key and calls no instance, and still reports the session's own login.
      const joined = yield* command(root, instance, [], {});
      assert.isTrue(joined.joined);
      assert.strictEqual(joined.pid, first.pid);
      assert.strictEqual(joined.release, first.release);
      assert.deepStrictEqual(joined.identity, first.identity);
      assert.deepStrictEqual(joined.warnings, []);
      assert.strictEqual(requests.length, requested);
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(repoPath)), synced);
    }).pipe(Effect.provide([NodeServices.layer, NodeCryptography.layer])),
  { timeout: 45_000 }
);

/**
 * Preloaded into `patchy refresh`: anything it removes from `patchy/_generated` stays gone for a
 * second, long enough for the running session to build without it. Vite never watches a file its
 * last build didn't find, so a refresh that leaves such a gap strands the page (#903).
 */
const slowRemovals = `data:text/javascript,${encodeURIComponent(`
import { createRequire, syncBuiltinESMExports } from "node:module";
const fs = createRequire("/")("node:fs/promises");
const { rm } = fs;
fs.rm = async (target, options) => {
  await rm(target, options);
  if (String(target).includes("_generated")) await new Promise((done) => setTimeout(done, 1000));
};
syncBuiltinESMExports();
`)}`;

it.live(
  "refresh brings a new look into a running session, which serves it without a restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, instance, cloudLook } = yield* fixture;
      // A linked stylesheet is a second asset unless the page inlines it, as `patchy init` sets up.
      yield* nodeFsLink(
        path.join(packageDir, "node_modules/vite-plugin-singlefile"),
        path.join(root, "node_modules/vite-plugin-singlefile")
      );
      yield* fs.writeFileString(
        path.join(root, "vite.config.ts"),
        'import { defineConfig } from "vite";\nimport { viteSingleFile } from "vite-plugin-singlefile";\nexport default defineConfig({ plugins: [viteSingleFile()] });\n'
      );
      yield* fs.writeFileString(
        path.join(root, "index.html"),
        '<!doctype html><html><head><title>Lifecycle</title><link rel="stylesheet" href="/patchy/_generated/look.css"></head><body>Local lifecycle</body></html>'
      );
      Object.assign(cloudLook, { revision: 1, css: "body { --lifecycle-look: look-one; }\n" });
      const first = yield* command(root, instance, []);
      const http = yield* HttpClient.HttpClient;
      const page = http
        .get(`${new URL(first.url).origin}/~content/${patchId}/${versionId}`)
        .pipe(Effect.flatMap((response) => response.text));
      assert.include(yield* page, "look-one");

      Object.assign(cloudLook, { revision: 2, css: "body { --lifecycle-look: look-two; }\n" });
      const running = yield* subprocess(
        [
          "--import",
          slowRemovals,
          path.join(root, "node_modules/patchy/dist/index.js"),
          "refresh",
          "--json",
          "--api-url",
          instance
        ],
        root,
        withKey
      );
      assert.strictEqual((yield* exited(running)).code, 0, running.stderr());
      assert.include(JSON.parse(running.stdout()).warnings.join("\n"), "look changed, rev 1 → 2");
      yield* Effect.gen(function* () {
        while (!(yield* page).includes("look-two")) yield* Effect.sleep("100 millis");
      }).pipe(Effect.timeout("20 seconds"));
      assert.strictEqual((yield* command(root, instance, ["status"])).pid, first.pid);
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 60_000 }
);

it.live(
  "dev preparation failures retain pulled-description notices in JSON and text",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, instance, cloudDescription } = yield* fixture;
      const repoPath = path.join(root, "patchy.json");
      const configPath = path.join(root, "patchy.config.ts");
      yield* fs.writeFileString(
        configPath,
        (yield* fs.readFileString(configPath))
          .replace("defineConfig, table", "defineConfig, postgres, table")
          .replace("uses: {}", 'uses: { sales: postgres("warehouse") }')
      );
      cloudDescription.description = "Portal purpose";
      cloudDescription.descriptionUpdatedAt = "2026-09-15T12:00:00.000Z";

      const json = yield* cli(root, instance, ["--json"]);
      assert.strictEqual((yield* exited(json)).code, 1);
      assert.strictEqual(json.stdout(), "");
      const failure = JSON.parse(json.stderr());
      assert.strictEqual(failure.ok, false);
      assert.strictEqual(failure.kind, "local");
      // A tier 1 page reaches only its own patch, so dev refuses the declaration before starting.
      assert.strictEqual(failure.code, "tier_mismatch");
      assert.include(failure.error, "uses requires tier 2");
      assert.strictEqual(failure.warnings.length, 1);
      assert.include(failure.warnings[0], "Portal purpose");
      assert.include(failure.warnings[0], "Local purpose");
      const synced = JSON.parse(yield* fs.readFileString(repoPath));
      assert.strictEqual(synced.description, cloudDescription.description);
      assert.strictEqual(synced.descriptionSyncedAt, cloudDescription.descriptionUpdatedAt);

      const retry = yield* cli(root, instance, ["--json"]);
      assert.strictEqual((yield* exited(retry)).code, 1);
      assert.strictEqual(retry.stdout(), "");
      const repeatedFailure = JSON.parse(retry.stderr());
      assert.strictEqual(repeatedFailure.error, failure.error);
      assert.notProperty(repeatedFailure, "warnings");

      cloudDescription.description = "Updated portal purpose";
      cloudDescription.descriptionUpdatedAt = "2026-09-15T13:00:00.000Z";
      const text = yield* cli(root, instance, []);
      assert.strictEqual((yield* exited(text)).code, 1);
      assert.strictEqual(text.stdout(), "");
      const lines = text.stderr().trim().split("\n");
      assert.strictEqual(lines.length, 2);
      assert.include(lines[0], "Updated portal purpose");
      assert.include(lines[0], "Portal purpose");
      assert.strictEqual(lines[1], failure.error);
    }).pipe(Effect.provide([NodeServices.layer, NodeCryptography.layer])),
  { timeout: 45_000 }
);

it.effect("failure notices are deduplicated and confined to each command", () =>
  Effect.gen(function* () {
    const fail = new LocalError({ message: "Preparation failed." });
    yield* Output.rememberWarnings(["Outside a command"]);
    yield* Output.contract(
      Effect.gen(function* () {
        yield* Output.rememberWarnings(["Pulled description"]);
        yield* Output.rememberWarnings(["Pulled description"]);
        return yield* fail;
      })
    ).pipe(Effect.exit);
    yield* Output.contract(fail).pipe(Effect.exit);
    const failures = (yield* TestConsole.errorLines).map((line) => JSON.parse(String(line)));
    assert.deepStrictEqual(failures, [
      { ok: false, error: fail.message, kind: "local", warnings: ["Pulled description"] },
      { ok: false, error: fail.message, kind: "local" }
    ]);
  }).pipe(
    Effect.provideService(Output.JsonFlag, true),
    Effect.provideService(GlobalFlag.LogLevel, Option.none()),
    Effect.provide(TestConsole.layer)
  )
);

it("the daemon adds --no-wasm-code-gc on Node 24 only", () => {
  const cli = ["--import", "tsx", "--conditions=development"];
  assert.deepStrictEqual(DevLifecycle.daemonExecArgv("24.20.0", cli), [
    ...cli,
    "--no-wasm-code-gc"
  ]);
  for (const node of ["22.22.0", "26.11.1", "240.0.0"])
    assert.deepStrictEqual(DevLifecycle.daemonExecArgv(node, cli), cli);
});

/** The key is in no file the session wrote, nor in the daemon's arguments or environment. */
const holdsNoKey = Effect.fn("test.lifecycle.holdsNoKey")(function* (
  stateDir: string,
  pid: number
) {
  const key = "disposable-lifecycle-token";
  for (const name of yield* Effect.promise(() => nodeFs.readdir(stateDir, { recursive: true }))) {
    const file = path.join(stateDir, name);
    if ((yield* Effect.promise(() => nodeFs.stat(file))).isFile())
      assert.notInclude(yield* Effect.promise(() => nodeFs.readFile(file, "utf8")), key, name);
  }
  if (process.platform !== "linux") return;
  for (const view of ["cmdline", "environ"])
    assert.notInclude(
      yield* Effect.promise(() => nodeFs.readFile(`/proc/${pid}/${view}`, "utf8")),
      key,
      view
    );
});

it.live(
  "hands the key to a tier 2 repo whose only live integration is Pidgeon: its actions' reads go to the instance, a send stays in dev's output",
  () =>
    Effect.gen(function* () {
      const { root, instance, stateDir, devReads } = yield* makeFixture({ pidgeon: true });
      const started = yield* command(root, instance, []);
      for (const [url, viewerId] of [
        [started.url, identity.user.id],
        [started.colleagueUrl, "usr_dev_colleague"]
      ] as const)
        assert.nestedPropertyVal(
          yield* call(url, "server.call", { handler: "live.threads", args: {} }, viewerId),
          "value.threads[0].id",
          "thr_1"
        );
      const sent = yield* call(started.url, "server.call", { handler: "live.send", args: {} });
      assert.nestedPropertyVal(sent, "value.status", "sent");
      assert.nestedPropertyVal(sent, "value.replayed", false);
      // Only the reads reached the instance, both as the key's person.
      assert.deepStrictEqual(
        devReads.map((request) => request.authorization),
        ["Bearer disposable-lifecycle-token", "Bearer disposable-lifecycle-token"]
      );
      assert.deepInclude(devReads[0]!.body, {
        op: "pidgeon.read",
        connection: { id: support.id, handle: support.handle }
      });
      // This session logs JSON, so dev's output says what it didn't send as a JSON line.
      const { text } = yield* command(root, instance, ["logs"]);
      const simulated = (text as string)
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.type === "simulated");
      assert.deepStrictEqual(simulated, [
        {
          type: "simulated",
          integration: "pidgeon",
          viewerId: identity.user.id,
          connection: "pidgeon/support",
          operation: "messages.send",
          summary: "messages.send “Your order” to ana@customer.example"
        }
      ]);
      yield* holdsNoKey(stateDir, (yield* Effect.promise(() => readRecord(stateDir)))!.pid);
      yield* command(root, instance, ["stop"]);
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 60_000 }
);

it.live(
  "hands the key to the daemon on stdin only; both viewers' actions read PostHog as its person, detached and in the foreground",
  () =>
    Effect.gen(function* () {
      const { root, instance, stateDir, devReads } = yield* makeFixture({ posthog: true });
      const read = { handler: "live.views", args: {} };
      const detached = yield* command(root, instance, []);
      for (const [url, viewerId] of [
        [detached.url, identity.user.id],
        [detached.colleagueUrl, "usr_dev_colleague"]
      ] as const)
        assert.nestedPropertyVal(
          yield* call(url, "server.call", read, viewerId),
          "value.rows[0].event",
          "$pageview"
        );
      // Either viewer reads as the key's person: the instance decides, from the key alone.
      assert.deepStrictEqual(
        devReads.map((request) => request.authorization),
        ["Bearer disposable-lifecycle-token", "Bearer disposable-lifecycle-token"]
      );
      assert.deepInclude(devReads[0]!.body, {
        op: "posthog.query",
        connection: { id: product.id, handle: product.handle }
      });
      yield* holdsNoKey(stateDir, (yield* Effect.promise(() => readRecord(stateDir)))!.pid);
      yield* command(root, instance, ["stop"]);

      const foreground = yield* cli(root, instance, ["--foreground", "--json"]);
      yield* output(foreground, "stdout", "\n");
      const reported = JSON.parse(foreground.stdout());
      assert.nestedPropertyVal(
        yield* call(reported.url, "server.call", read),
        "value.rows[0].event",
        "$pageview"
      );
      assert.strictEqual(devReads.at(-1)!.authorization, "Bearer disposable-lifecycle-token");
      yield* holdsNoKey(stateDir, reported.pid);
      foreground.child.kill("SIGINT");
      assert.strictEqual((yield* exited(foreground)).code, 130);
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 60_000 }
);

it.live(
  "foreground streams incremental chunks; interruption stops only a session it started and JSON remains clean",
  () =>
    Effect.gen(function* () {
      const { root, instance, stateDir } = yield* fixture;
      const owner = yield* cli(root, instance, ["--foreground"]);
      yield* output(owner, "stdout", "Stop:");
      assert.notInclude(owner.stdout(), "Joined");
      const record = (yield* Effect.promise(() => readRecord(stateDir)))!;
      yield* Effect.promise(() =>
        nodeFs.appendFile(path.join(stateDir, "dev.log"), "first chunk without newline")
      );
      yield* output(owner, "stderr", "first chunk without newline");
      yield* Effect.promise(() =>
        nodeFs.appendFile(path.join(stateDir, "dev.log"), " and second chunk\n")
      );
      yield* output(owner, "stderr", "first chunk without newline and second chunk\n");
      const attached = yield* cli(root, instance, ["--foreground"]);
      yield* output(
        attached,
        "stdout",
        "Joined the running session; nothing was pulled from Patchy. To bring in look or description changes, run `pnpm patchy refresh`"
      );
      yield* output(attached, "stderr", "first chunk without newline and second chunk\n");
      attached.child.kill("SIGINT");
      assert.strictEqual((yield* exited(attached)).code, 130);
      assert.isTrue(yield* Effect.promise(() => sameProcess(record)));
      const json = yield* cli(root, instance, ["--foreground", "--json"]);
      yield* output(json, "stdout", "\n");
      const reported = JSON.parse(json.stdout());
      assert.strictEqual(reported.pid, record.pid);
      yield* Effect.promise(() =>
        nodeFs.appendFile(path.join(stateDir, "dev.log"), "after JSON attachment\n")
      );
      yield* output(owner, "stderr", "after JSON attachment\n");
      json.child.kill("SIGINT");
      assert.strictEqual((yield* exited(json)).code, 130);
      assert.strictEqual(json.stderr(), "");
      assert.deepStrictEqual(JSON.parse(json.stdout()), reported);
      assert.isTrue(yield* Effect.promise(() => sameProcess(record)));
      owner.child.kill("SIGINT");
      assert.strictEqual((yield* exited(owner)).code, 130);
      assert.isFalse(yield* Effect.promise(() => sameProcess(record)));
    }).pipe(Effect.provide([NodeServices.layer, NodeCryptography.layer])),
  { timeout: 40_000 }
);

const management = <A, E, R>(effect: Effect.Effect<A, E, R>, instance: string) =>
  effect.pipe(
    Effect.provideService(Instance.Instance, {
      apiUrl: instance,
      source: "project",
      token: Option.none()
    }),
    Effect.provideService(Output.JsonFlag, true)
  );
const processRecord = Effect.fn("test.lifecycle.processRecord")(function* (
  root: string,
  instance: string,
  running: Running
) {
  yield* output(running, "stdout", "ready");
  const pid = running.child.pid!;
  const stamp = yield* Effect.promise(() => birth(pid));
  assert.isDefined(stamp);
  const record: Daemon = {
    root,
    instance,
    release: RELEASE,
    identity,
    nonce: "owned-test",
    pid,
    birth: stamp!
  };
  return record;
});

it.live(
  "stop allows graceful cleanup and escalates a daemon that ignores SIGTERM",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const instance = "https://lifecycle.example.test";
      const { stateDir } = yield* directory(root, instance);
      // Exercise the platform grace period against real process exits, not mocked signal/timer APIs.
      for (const graceful of [true, false]) {
        const running = yield* subprocess(
          [
            "--eval",
            `process.on('SIGTERM', () => process.stdout.write('terminated\\n', () => { ${graceful ? "process.exit(0);" : ""} })); ${idleProcess}`
          ],
          root
        );
        const record = yield* processRecord(root, instance, running);
        yield* Effect.promise(() => atomicJson(stateDir, "daemon.json", record));
        yield* management(DevLifecycle.manage(root, "stop"), instance);
        assert.include(running.stdout(), "terminated\n");
        assert.deepStrictEqual(
          yield* exited(running),
          graceful ? { code: 0, signal: null } : { code: null, signal: "SIGKILL" }
        );
        assert.isFalse(yield* Effect.promise(() => sameProcess(record)));
        assert.isFalse(yield* fs.exists(path.join(stateDir, "daemon.json")));
      }
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide(TestConsole.layer),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 15_000 }
);

it.live(
  "status clears dead and reused records; stop never signals the unrelated live process",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const instance = "https://lifecycle.example.test";
      const { stateDir } = yield* directory(root, instance);
      const dead = yield* subprocess(["--eval", idleProcess], root);
      const old = yield* processRecord(root, instance, dead);
      dead.child.kill("SIGTERM");
      yield* exited(dead);
      const unrelated = yield* subprocess(["--eval", idleProcess], root);
      const live = yield* processRecord(root, instance, unrelated);
      for (const record of [old, { ...live, birth: "reused-pid" }]) {
        yield* Effect.promise(() => atomicJson(stateDir, "daemon.json", record));
        const result = yield* management(DevLifecycle.manage(root, "status"), instance).pipe(
          Effect.result
        );
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.strictEqual(result.failure.code, "not_running");
        assert.isFalse(yield* fs.exists(path.join(stateDir, "daemon.json")));
      }
      yield* Effect.promise(() =>
        atomicJson(stateDir, "daemon.json", { ...live, birth: "reused-pid" })
      );
      yield* management(DevLifecycle.manage(root, "stop"), instance);
      assert.isTrue(yield* Effect.promise(() => sameProcess(live)));
      assert.isFalse(yield* fs.exists(path.join(stateDir, "daemon.json")));
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide(TestConsole.layer),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 10_000 }
);

it.live(
  "reset walks only disposable state, retains its lock through reporting and releases it even after refusing a symlink",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const outside = yield* fs.makeTempDirectoryScoped();
      const instance = "https://lifecycle.example.test";
      const { stateDir } = yield* directory(root, instance);
      const other = yield* directory(root, "https://another.example.test");
      const otherRepo = yield* directory(outside, instance);
      const sentinels = [
        path.join(root, "author.txt"),
        path.join(outside, "keep.txt"),
        path.join(other.stateDir, "rows.bin"),
        path.join(otherRepo.stateDir, "rows.bin")
      ];
      for (const file of sentinels) yield* fs.writeFileString(file, "must survive");
      yield* fs.makeDirectory(path.join(stateDir, "extra/nested/lock"), { recursive: true });
      yield* fs.writeFileString(path.join(stateDir, "extra/nested/lock/row.bin"), "disposable");
      // Recursive rm must unlink nested symlinks, never follow them into another tree.
      yield* nodeFsLink(outside, path.join(stateDir, "extra/nested/escape"));
      yield* fs.writeFileString(path.join(stateDir, "baseline.json"), "legacy disposable baseline");
      let reported = false;
      const current = yield* Console.Console;
      yield* management(DevLifecycle.manage(root, "reset"), instance).pipe(
        Effect.provideService(Console.Console, {
          ...current,
          log: () => {
            assert.deepStrictEqual(readdirSync(stateDir), ["lock"]);
            assert.strictEqual(readdirSync(path.join(stateDir, "lock")).length, 1);
            reported = true;
          }
        })
      );
      assert.isTrue(reported);
      assert.deepStrictEqual(yield* fs.readDirectory(stateDir), []);
      yield* nodeFsLink(outside, path.join(stateDir, "escape"));
      const result = yield* management(DevLifecycle.manage(root, "reset"), instance).pipe(
        Effect.exit
      );
      assert.isTrue(Exit.isFailure(result));
      assert.isTrue(
        (yield* Effect.promise(() => nodeFs.lstat(path.join(stateDir, "escape")))).isSymbolicLink()
      );
      assert.isFalse(yield* fs.exists(path.join(stateDir, "lock")));
      yield* Effect.scoped(lock(stateDir));
      yield* fs.remove(path.join(stateDir, "escape"));
      for (const file of sentinels)
        assert.strictEqual(yield* fs.readFileString(file), "must survive");
    }).pipe(
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.provide(TestConsole.layer),
      Effect.provide([NodeServices.layer, NodeCryptography.layer])
    ),
  { timeout: 10_000 }
);
