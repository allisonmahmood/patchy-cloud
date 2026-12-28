// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off globalDate:off globalJsonInEffect:off -- direct child ownership and wall-clock startup work under TestClock; JSON encodes validated callback config and pinned compatibility flags.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { chown, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import * as GuestProtocol from "@patchy/api/guest";
import { processRssBytes } from "@patchy/limits/deployment-config";
import { registry } from "@patchy/limits/registry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class WorkerdError extends Schema.TaggedError<WorkerdError>()("WorkerdError", {
  stage: Schema.Literals(["binary", "bundle", "config", "spawn", "startup", "sample"]),
  reason: Schema.Literals([
    "unsupported_platform",
    "resolution_failed",
    "build_failed",
    "unsupported_import",
    "empty_output",
    "invalid_callback_url",
    "acquisition_failed",
    "exited",
    "timeout",
    "request_failed"
  ]),
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  signal: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stderrBytes: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect())
}) {
  override get message() {
    return `The execution process failed at ${this.stage}.`;
  }
}
const isWorkerdError = Schema.is(WorkerdError);

class WorkerdCleanupError extends Schema.TaggedError<WorkerdCleanupError>()("WorkerdCleanupError", {
  directory: Schema.String,
  cause: Schema.Defect()
}) {
  override get message() {
    return `The reaped execution process's temporary directory ${this.directory} could not be removed.`;
  }
}

const MiB = 1024 * 1024;
/**
 * What a process holds beside V8's old generation at its peak, measured, not derived: workerd
 * itself (46–51 MiB idle on 1.20261112.1 and 1.20261128.1, x86-64, binary on disk), the young
 * generation, code and large-object space, and malloc'd buffers. Under the supervisor, a guest
 * holding ~200 MB while churning 2 GiB peaked 100–113 MiB above a 320 MiB cap on 1.20261112.1 and
 * 160–164 MiB above it on 1.20261128.1; 192 MiB keeps the peak below the RSS kill with room for
 * the supervisor's 250 ms samples. The flag caps each isolate's old generation, and a process
 * holds the loader's small isolate beside its one guest's. At the abort itself, V8's last-resort
 * collections can take RSS ~200 MiB past the cap, so the RSS kill may land first; both end the
 * process as memory. An engine move re-measures it.
 */
export const heapHeadroomBytes = 192 * MiB;

/**
 * V8's old-generation cap, a whole number of MiB, for a process the supervisor kills at
 * `rssLimitBytes` of RSS. Uncapped, V8 sizes its heap to its own default limit, not to that kill:
 * on 1.20261112.1 a guest holding ~300 MB while churning reaches 589–599 MiB and is killed, and
 * from 1.20261127.1 garbage that survived two scavenges grows toward that limit (1.58 GiB) before
 * V8 collects it. Capped, V8 collects as the old generation nears the cap and aborts only when
 * live data alone passes it. Deployment config refuses limits outside `processRssBytes`; one
 * outside it, as tests pass the supervisor, takes the nearest end's cap.
 */
export const oldSpaceCapMiB = (rssLimitBytes: number): number =>
  Math.floor(
    (Math.min(Math.max(rssLimitBytes, processRssBytes.minimum), processRssBytes.maximum) -
      heapHeadroomBytes) /
      MiB
  );

/**
 * The line V8 prints to stderr when an isolate's heap runs out, before workerd aborts with status
 * 1. Structured logging sends guest console output to stdout as JSON, so a guest can't write it.
 * A kernel OOM kill or an abort before the heap exists prints none; those stay `exited`.
 */
const heapExhaustion = "<--- Last few GCs --->";

const packages: Readonly<Record<string, string>> = {
  "linux x64": "@cloudflare/workerd-linux-64",
  "linux arm64": "@cloudflare/workerd-linux-arm64",
  "darwin x64": "@cloudflare/workerd-darwin-64",
  "darwin arm64": "@cloudflare/workerd-darwin-arm64",
  "win32 x64": "@cloudflare/workerd-windows-64"
};
const decodeVersion = Schema.decodeUnknownSync(
  Schema.Struct({ version: Schema.Literal(GuestProtocol.workerdVersion) })
);

/**
 * Resolve the pinned platform executable, never npm's Node launcher: from `from`'s
 * `node_modules` when given, otherwise beside this package.
 */
const binary = Effect.fnUntraced(function* (from: string | undefined) {
  const name = packages[`${process.platform} ${process.arch}`];
  if (name === undefined)
    return yield* new WorkerdError({ stage: "binary", reason: "unsupported_platform" });
  return yield* Effect.try({
    try: () => {
      const outer = createRequire(
        from === undefined ? import.meta.url : join(from, "package.json")
      );
      const manifest = outer.resolve("workerd/package.json");
      decodeVersion(outer("workerd/package.json"));
      const inner = createRequire(manifest);
      decodeVersion(inner(`${name}/package.json`));
      return join(
        dirname(inner.resolve(`${name}/package.json`)),
        "bin",
        process.platform === "win32" ? "workerd.exe" : "workerd"
      );
    },
    catch: (cause) => new WorkerdError({ stage: "binary", reason: "resolution_failed", cause })
  });
});

// Built code reads the worker bundled beside it at build time: the package's dist/loader.js
// (scripts/build-execution-loader.mjs) or the offline CLI's. Only a source checkout bundles it,
// once per process; a box's first process used to wait most of a second for that.
let source: Promise<string> | undefined;
const loaderSource = Effect.tryPromise({
  try: () =>
    (source ??= (async () => {
      if (!import.meta.url.endsWith(".ts"))
        return await readFile(new URL("./loader.js", import.meta.url), "utf8");
      // A development dependency: built services and the CLI never reach this import.
      const { build } = await import("esbuild");
      const result = await build({
        entryPoints: [fileURLToPath(new URL("./loader.ts", import.meta.url))],
        bundle: true,
        write: false,
        format: "esm",
        platform: "browser",
        target: "es2022",
        conditions: ["development"],
        external: ["cloudflare:workers"],
        minify: true,
        legalComments: "none",
        metafile: true
      });
      for (const output of Object.values(result.metafile.outputs)) {
        if (output.imports.some(({ path }) => path !== "cloudflare:workers"))
          throw new WorkerdError({ stage: "bundle", reason: "unsupported_import" });
      }
      const output = result.outputFiles[0];
      if (output === undefined || output.text.length === 0)
        throw new WorkerdError({ stage: "bundle", reason: "empty_output" });
      return output.text;
    })().catch((cause) => {
      source = undefined;
      throw cause;
    })),
  catch: (cause) =>
    isWorkerdError(cause)
      ? cause
      : new WorkerdError({ stage: "bundle", reason: "build_failed", cause })
});

function config(callbackUrls: readonly string[], oldSpaceMiB: number): string {
  let callback = "";
  let callbackBinding = "";
  const targets: Record<string, string> = {};
  for (const [index, callbackUrl] of callbackUrls.entries()) {
    const url = new URL(callbackUrl);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== ""
    )
      throw new WorkerdError({ stage: "config", reason: "invalid_callback_url" });
    const address = `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    const protocol =
      url.protocol === "https:" ? "https = (tlsOptions = (trustBrowserCas = true))" : "http = ()";
    const name = `callback${index}`;
    targets[callbackUrl] = name;
    callback += `, (name = "${name}", external = (address = ${JSON.stringify(address)}, ${protocol}))`;
    callbackBinding += `, (name = "${name}", service = "${name}")`;
  }
  if (callbackUrls.length !== 0)
    callbackBinding += `, (name = "callbackUrls", json = ${JSON.stringify(JSON.stringify(targets))})`;
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  v8Flags = ["--max-old-space-size=${oldSpaceMiB}"],
  logging = (structuredLogging = true),
  services = [
    (name = "loader", worker = (
      modules = [(name = "loader.js", esModule = embed "loader.js")],
      compatibilityDate = "${GuestProtocol.compatibilityDate}",
      compatibilityFlags = ${JSON.stringify([...GuestProtocol.compatibilityFlags, "experimental"])},
      bindings = [(name = "loader", workerLoader = ())${callbackBinding}],
      globalOutbound = "internet"
    )),
    (name = "internet", network = (allow = []))${callback}
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "loader")]
);
`;
}

/**
 * What workerd writes on its `--control-fd` once a socket listens. The config binds `http` to
 * port 0, so this is the only place its port is known; other messages are not ours to read.
 */
const decodeListening = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.Literal("listen"),
      socket: Schema.Literal("http"),
      port: Schema.Int
    })
  )
);

export interface WorkerdProcess {
  readonly url: string;
  readonly child: ChildProcess;
  readonly directory: string;
  /**
   * The RSS limit it was started under, which its supervisor kills it at, and the old-generation
   * cap it gives. A later override applies to processes started after it.
   */
  readonly rssLimitBytes: number;
  readonly oldSpaceMiB: number;
  /** Once its output has closed: whether V8 ran out of heap, so the process ended for memory. */
  readonly heapExhausted: () => Promise<boolean>;
}

let nextUid = 60_000;
let clockTicks: Promise<number> | undefined;

export interface ProcessSample {
  readonly rssBytes: number;
  /**
   * Memory of its own, without the pages of workerd's binary every process shares: what the box
   * gets back when it ends. macOS reports only RSS.
   */
  readonly privateBytes: number;
  readonly peakRssBytes: number;
  readonly cpuSeconds: number;
}

/** This process's own private memory, read at once: an admission decides on it. */
export const ownPrivateBytes = (): number =>
  process.platform === "linux"
    ? privateBytes(readFileSync("/proc/self/status", "utf8"))
    : process.memoryUsage.rss();
const privateBytes = (status: string) => Number(/^RssAnon:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024;

/** Sample before killing; after exit only the supervisor's retained sample remains. */
export const sampleProcess = (
  pid: number
): Effect.Effect<ProcessSample | undefined, WorkerdError> =>
  Effect.tryPromise({
    try: async () => {
      if (process.platform === "darwin") {
        const output = await new Promise<string>((resolve, reject) => {
          execFile("ps", ["-o", "rss=", "-o", "time=", "-p", String(pid)], (error, stdout) => {
            if (error !== null && error.code !== 1) reject(error);
            else resolve(stdout);
          });
        });
        const match = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)\s*$/.exec(output);
        if (match === null) return undefined;
        return {
          rssBytes: Number(match[1]) * 1024,
          privateBytes: Number(match[1]) * 1024,
          peakRssBytes: Number(match[1]) * 1024,
          cpuSeconds:
            Number(match[2] ?? 0) * 86400 +
            Number(match[3] ?? 0) * 3600 +
            Number(match[4]) * 60 +
            Number(match[5])
        };
      }
      const ticks = await (clockTicks ??= new Promise<number>((resolve, reject) => {
        execFile("getconf", ["CLK_TCK"], (error, stdout) => {
          const value = Number(stdout.trim());
          if (error !== null) reject(error);
          else if (!Number.isSafeInteger(value) || value <= 0)
            reject(new Error("Invalid process CPU clock frequency"));
          else resolve(value);
        });
      }));
      try {
        const [stat, status] = await Promise.all([
          readFile(`/proc/${pid}/stat`, "utf8"),
          readFile(`/proc/${pid}/status`, "utf8")
        ]);
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return {
          cpuSeconds: (Number(fields[11]) + Number(fields[12])) / ticks,
          rssBytes: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024,
          privateBytes: privateBytes(status),
          peakRssBytes: Number(/^VmHWM:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024
        };
      } catch (cause) {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          (cause.code === "ENOENT" || cause.code === "ESRCH")
        )
          return undefined;
        throw cause;
      }
    },
    catch: (cause) => new WorkerdError({ stage: "sample", reason: "request_failed", cause })
  });

/**
 * Whether a process answers its health check, false on any failure. `node:http` with a connection
 * of its own, as the supervisor's own requests to its processes are: under Bun it never waits in
 * fetch's queue behind callbacks the host holds open.
 */
const answersHealthCheck = (url: string, signal: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    const request = get(`${url}/healthz`, { agent: false, signal }, (response) => {
      const status = response.statusCode ?? 0;
      response.once("end", () => resolve(status >= 200 && status < 300));
      // The first to settle wins: a body cut short ends in one of these, never `end`.
      response.once("error", () => resolve(false));
      response.once("close", () => resolve(false));
      response.resume();
    });
    request.once("error", () => resolve(false));
  });

/** A direct process for tests and inspection. The owning scope kills and reaps it. */
export const startWorkerd = Effect.fn("Execution.startWorkerd")(function* (
  options: {
    readonly callbackUrls?: readonly string[];
    readonly separateUid?: boolean;
    /**
     * A directory whose `node_modules` hold the pinned workerd. The CLI passes the patch repo,
     * which pins it, so an install of the CLI without one of its own still runs it.
     */
    readonly workerdFrom?: string;
    /** The RSS the supervisor kills it at; its V8 heap cap follows. The registry's default. */
    readonly rssLimitBytes?: number;
  } = {}
) {
  const executable = yield* binary(options.workerdFrom);
  const rssLimitBytes = options.rssLimitBytes ?? registry["execution.process.rss"].default;
  const oldSpaceMiB = oldSpaceCapMiB(rssLimitBytes);
  const loader = yield* loaderSource;
  const configuration = yield* Effect.try({
    try: () => config(options.callbackUrls ?? [], oldSpaceMiB),
    catch: (cause) =>
      isWorkerdError(cause)
        ? cause
        : new WorkerdError({ stage: "config", reason: "invalid_callback_url", cause })
  });
  const resource = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const directory = await mkdtemp(join(tmpdir(), "patchy-execution-"));
        try {
          await Promise.all([
            writeFile(join(directory, "loader.js"), loader),
            writeFile(join(directory, "config.capnp"), configuration)
          ]);
          const uid = options.separateUid && process.getuid?.() === 0 ? nextUid++ : undefined;
          if (uid !== undefined) {
            await Promise.all([
              chown(directory, uid, uid),
              chown(join(directory, "loader.js"), uid, uid),
              chown(join(directory, "config.capnp"), uid, uid)
            ]);
          }
          // An inherited descriptor lets a dropped UID execute the pinned binary even
          // when the package manager keeps it below a root-only home directory.
          const executableFd =
            uid !== undefined && process.platform === "linux"
              ? openSync(executable, "r")
              : undefined;
          let child: ChildProcess;
          try {
            // workerd binds its own port and reports it on descriptor 3. A port picked here and
            // released for it could be taken by another process before workerd binds it.
            child = spawn(
              executableFd === undefined ? executable : "/proc/self/fd/4",
              ["serve", join(directory, "config.capnp"), "--experimental", "--control-fd=3"],
              {
                stdio:
                  executableFd === undefined
                    ? ["ignore", "ignore", "pipe", "pipe"]
                    : ["ignore", "ignore", "pipe", "pipe", executableFd],
                env: {},
                ...(uid === undefined ? {} : { uid, gid: uid })
              }
            );
          } finally {
            if (executableFd !== undefined) closeSync(executableFd);
          }
          let stderrBytes = 0;
          let spawnError: Error | undefined;
          // Only workerd and V8 write stderr. The banner is a line of its own; a partial line is
          // kept only as long as it could still become it.
          let stderrLine = "";
          let heapExhausted = false;
          child.stderr?.on("data", (chunk: Buffer) => {
            stderrBytes = Math.min(Number.MAX_SAFE_INTEGER, stderrBytes + chunk.byteLength);
            if (heapExhausted) return;
            const lines = (stderrLine + chunk.toString("latin1")).split("\n");
            stderrLine = (lines.pop() ?? "").slice(0, heapExhaustion.length + 1);
            heapExhausted = lines.includes(heapExhaustion);
          });
          child.once("error", (error) => {
            spawnError = error;
          });
          let port: number | undefined;
          let control = "";
          let controlError: Error | undefined;
          const channel = child.stdio[3];
          channel?.on("data", (chunk: Buffer) => {
            control += chunk.toString("utf8");
            const lines = control.split("\n");
            control = lines.pop() ?? "";
            for (const line of lines) {
              const listening = decodeListening(line);
              if (port === undefined && Option.isSome(listening)) port = listening.value.port;
            }
          });
          // A broken channel can't report a port: startup then fails as `timeout` with this
          // cause, instead of the error escaping the process.
          channel?.on("error", (error: Error) => {
            controlError ??= error;
          });
          const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
          let disposal: Promise<void> | undefined;
          const dispose = () =>
            (disposal ??= (async () => {
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
              await closed;
            })());
          return {
            heapExhausted: () => closed.then(() => heapExhausted),
            /** Undefined until workerd reports its socket listening. */
            url: () => (port === undefined ? undefined : `http://127.0.0.1:${port}`),
            child,
            directory,
            dispose,
            failure: (reason: "exited" | "timeout") => {
              const cause = spawnError ?? controlError;
              return new WorkerdError({
                stage: "startup",
                reason,
                exitCode: child.exitCode,
                signal: child.signalCode,
                stderrBytes,
                ...(cause === undefined ? {} : { cause })
              });
            }
          };
        } catch (cause) {
          await rm(directory, { recursive: true, force: true });
          throw cause;
        }
      },
      catch: (cause) =>
        isWorkerdError(cause)
          ? cause
          : new WorkerdError({ stage: "spawn", reason: "acquisition_failed", cause })
    }),
    (resource) =>
      Effect.gen(function* () {
        yield* Effect.promise(resource.dispose);
        yield* Effect.tryPromise({
          try: () => rm(resource.directory, { recursive: true, force: true }),
          catch: (cause) => new WorkerdCleanupError({ directory: resource.directory, cause })
        }).pipe(
          Effect.catchTags({
            WorkerdCleanupError: (error) =>
              Effect.logError(error.message, { directory: error.directory })
          })
        );
      })
  );
  const url = yield* Effect.tryPromise({
    try: async (signal) => {
      const deadline = performance.now() + 5_000;
      while (performance.now() < deadline) {
        signal.throwIfAborted();
        if (
          resource.child.exitCode !== null ||
          resource.child.signalCode !== null ||
          resource.child.pid === undefined
        )
          throw resource.failure("exited");
        const url = resource.url();
        if (
          url !== undefined &&
          (await answersHealthCheck(
            url,
            AbortSignal.any([
              signal,
              AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())))
            ])
          ))
        )
          return url;
        await delay(10, undefined, { signal });
      }
      throw resource.failure("timeout");
    },
    catch: (cause) =>
      isWorkerdError(cause)
        ? cause
        : new WorkerdError({ stage: "startup", reason: "request_failed", cause })
  }).pipe(Effect.onError(() => Effect.promise(resource.dispose)));
  return {
    url,
    child: resource.child,
    directory: resource.directory,
    rssLimitBytes,
    oldSpaceMiB,
    heapExhausted: resource.heapExhausted
  } satisfies WorkerdProcess;
});
