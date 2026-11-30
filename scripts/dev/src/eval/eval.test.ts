import { NodeFileSystem, NodeHttpServer, NodePath, NodeServices } from "@effect/platform-node";
import net from "node:net";
import tls from "node:tls";
import { it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import {
  FetchHttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vitest";
import { Terms, Users } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { CredentialKeys } from "@patchy/integrations";
import { keyMark } from "@patchy/integrations/models-fake";
import * as Testing from "@patchy/sql/testing";
import { claudeEnv } from "../claudeSignIn.js";
import { realNode } from "../runtimes.js";
import { computePlan } from "../plan.js";
import { loadScenario } from "../scenario.js";
import { writePlan } from "../state.js";
import { BUILDERS, makeClaudeTally, makeCodexTally, refusalsIn, unwrapShell } from "./builders.js";
import {
  modelRecords,
  namespaceScenario,
  retireRun,
  rolesMissing,
  runHandle,
  runKeyMarks,
  seedRun,
  seedRunModels,
  sideFake,
  sideKeys,
  sideModels
} from "./fixtures.js";
import {
  checkResult,
  devAnswer,
  devCalls,
  INSTANCE_LIMITED,
  NeverStopped,
  pastDeadline,
  pickTarget,
  quietAfter,
  quietNeeded,
  type RecordCounts,
  type RecordsRead,
  unsettled
} from "./grade.js";
import { codexConfig, readSignIns } from "./home.js";
import { metricsOf } from "./metrics.js";
import { among, isPublic, openNetwork, serverNameOf } from "./network.js";
import { bwrapArgs, HOME, versionOf } from "./sandbox.js";
import { Expectation, ranks } from "./calibrate.js";
import { closed, copySource, masksIn, meanScores, splits, taskBrief } from "./judges.js";
import {
  classify,
  judging,
  RunRecord,
  scorecardMarkdown,
  scorecardRun,
  shift
} from "./scorecard.js";
import { stage } from "./stage.js";
import cheers from "./tasks/cheers.js";
import { unarguable } from "./tasks/triageOne.js";
import { AT_ONCE, OPENER, refusedRowWrong, TRIAGES } from "./tasks/triageRows.js";
import {
  carries,
  decisionsEach,
  ownRefusals,
  rowsVerdict,
  shownWrong,
  triageArgs,
  triageTool
} from "./tasks/models.js";
import { incidentRefs, resolvedIn } from "./tasks/warRoom.js";
import { checkDoor, modelsOn, pinnedTo } from "./suite.js";
import {
  countFollows,
  countsBeside,
  isGraderTrouble,
  type JournaledCall,
  type ModelRecords,
  type ServedRequest,
  wordsFor
} from "./task.js";

const repo = new URL("../../../..", import.meta.url).pathname;
const ended = { exitCode: 0, timedOut: false, seconds: 90, stderr: "" };
const line = (value: unknown) => JSON.stringify(value);

describe("the sandbox", () => {
  const args = bwrapArgs(
    {
      home: "/data/evals/run/home",
      network: {
        sockets: "/data/evals/sockets",
        instancePort: 31337,
        bridge: "/repo/bridge.mjs",
        node: "/data/node/bin/node"
      },
      env: { EXTRA: "1" }
    },
    "claude",
    ["-p"]
  );
  const pairs = (flag: string) =>
    args.flatMap((arg, i) => (arg === flag ? [[args[i + 1], args[i + 2]]] : []));

  it("mounts the run's home, the network's sockets and the bridge, and nothing else of this machine's", () => {
    expect(pairs("--bind")).toEqual([["/data/evals/run/home", HOME]]);
    expect(pairs("--ro-bind")).toEqual([
      ["/usr", "/usr"],
      ["/etc", "/etc"],
      ["/data/evals/sockets/hosts", "/etc/hosts"],
      ["/data/evals/sockets", "/run/eval"],
      ["/repo/bridge.mjs", "/opt/eval/bridge.mjs"],
      ["/data/node/bin/node", "/opt/eval/node"]
    ]);
    expect(args).toContain("--clearenv");
  });

  it("gives the sandbox a network of its own and runs the command behind the bridge", () => {
    expect(args).toContain("--unshare-net");
    expect(args.slice(args.indexOf("--chdir") + 2)).toEqual([
      "--",
      "/opt/eval/node",
      "/opt/eval/bridge.mjs",
      "31337",
      "--",
      "claude",
      "-p"
    ]);
    const env = Object.fromEntries(pairs("--setenv"));
    expect(env.PATH).toBe(`${HOME}/.local/bin:${HOME}/.local/node/bin:/usr/bin`);
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
    expect(env.NO_PROXY).toContain(".localhost");
    expect(env.EXTRA).toBe("1");
  });

  it("hides a folder behind an empty one and a file behind an empty file", () => {
    const masked = bwrapArgs(
      {
        home: "/data/home",
        network: { sockets: "/s", instancePort: 1, bridge: "/b.mjs", node: "/n" },
        masks: [
          { at: "/patchy/skills", file: false },
          { at: "/patchy/.git", file: true }
        ]
      },
      "true",
      []
    );
    const at = masked.indexOf("--clearenv");
    expect(masked.slice(at - 5, at)).toEqual([
      "--tmpfs",
      "/patchy/skills",
      "--ro-bind",
      "/dev/null",
      "/patchy/.git"
    ]);
  });

  it("reads the version out of each tool's --version line", () => {
    expect(versionOf("v24.20.0")).toBe("24.20.0");
    expect(versionOf("2.1.316 (Claude Code)")).toBe("2.1.316");
    expect(versionOf("codex-cli 0.166.0")).toBe("0.166.0");
    expect(versionOf("12.9.1\n")).toBe("12.9.1");
    expect(versionOf("no version here")).toBeUndefined();
  });

  it("pins base to what head installed, `latest` included", () => {
    expect(
      pinnedTo({ node: "24.20.0", pnpm: "11.2.0", claude: "latest", codex: "0.166.0" }, [
        { name: "node", version: "24.20.0" },
        { name: "pnpm", version: "11.2.0" },
        { name: "claude", version: "2.1.316" }
      ])
    ).toEqual({ node: "24.20.0", pnpm: "11.2.0", claude: "2.1.316", codex: "0.166.0" });
  });
});

describe("the sandbox's bridge", () => {
  /** Marks its stdout non-blocking, as a builder's own Node-based tools can, then writes 1 MiB. */
  const writer = [
    "import fcntl, os, sys",
    "fcntl.fcntl(1, fcntl.F_SETFL, fcntl.fcntl(1, fcntl.F_GETFL) | os.O_NONBLOCK)",
    "view = memoryview(b'x' * 1048576)",
    "try:",
    "    while view: view = view[os.write(1, view):]",
    "except BlockingIOError: sys.exit(101)"
  ].join("\n");

  /**
   * Runs `command args` in a sandbox and returns how many bytes of stdout arrive
   * and how it exited, the runner reading only after `lateBy` and then one chunk
   * per `perChunk`. Skips the test where bubblewrap can't start a sandbox (CI
   * runners) or there's no real Node for the bridge (under `bun --bun`, `node` is Bun).
   */
  const sandboxed = (
    ctx: { readonly skip: (note: string) => never },
    command: string,
    args: ReadonlyArray<string>,
    reading: { readonly lateBy: Duration.Input; readonly perChunk: Duration.Input }
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const sandboxes = yield* spawner
        .spawn(ChildProcess.make("bwrap", ["--unshare-net", "--ro-bind", "/", "/", "true"]))
        .pipe(
          Effect.flatMap((probe) => probe.exitCode),
          Effect.map((code) => Number(code) === 0),
          Effect.orElseSucceed(() => false)
        );
      const node = yield* realNode().pipe(Effect.option);
      if (!sandboxes || Option.isNone(node))
        return ctx.skip("no bubblewrap sandbox or real Node here");
      const network = yield* openNetwork({
        instancePort: 47_001,
        instanceHost: "after-ab12cd.localhost",
        allow: [],
        node: node.value.execPath
      });
      const home = yield* fs.makeTempDirectoryScoped();
      const handle = yield* spawner.spawn(
        ChildProcess.make("bwrap", [...bwrapArgs({ home, network }, command, args)], {
          env: { PATH: "/usr/bin:/bin" },
          extendEnv: false,
          stdin: "ignore"
        })
      );
      yield* Effect.sleep(reading.lateBy);
      const [bytes, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(
            Stream.tap(() => Effect.sleep(reading.perChunk)),
            Stream.runFold(
              () => 0,
              (sum, chunk) => sum + chunk.length
            )
          ),
          handle.exitCode
        ],
        { concurrency: "unbounded" }
      );
      return { bytes, exitCode: Number(exitCode) };
    });

  it.live(
    "hands on everything a builder writes, however late the runner reads",
    (ctx) =>
      Effect.gen(function* () {
        // The runner is busy elsewhere: nothing reads the builder's output for a while.
        const ran = yield* sandboxed(ctx, "/usr/bin/python3", ["-I", "-c", writer], {
          lateBy: "1500 millis",
          perChunk: "0 millis"
        });
        expect(ran).toEqual({ bytes: 1_048_576, exitCode: 0 });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  );

  it.live(
    "ends when the builder does, whatever it left running keeps writing",
    (ctx) =>
      Effect.gen(function* () {
        const ran = yield* sandboxed(
          ctx,
          "/usr/bin/sh",
          [
            "-c",
            // The logger writes a backlog, says so, then keeps writing; the builder exits once it has.
            "(head -c 262144 /dev/zero; touch /tmp/ready; while :; do head -c 65536 /dev/zero; sleep 0.025; done) & until [ -e /tmp/ready ]; do sleep 0.01; done"
          ],
          { lateBy: "0 millis", perChunk: "100 millis" }
        ).pipe(Effect.timeout("20 seconds"));
        expect(ran.exitCode).toBe(0);
        expect(ran.bytes).toBeGreaterThanOrEqual(262_144);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  );

  it.live(
    "resolves the instance's name inside, without a DNS server",
    (ctx) =>
      Effect.gen(function* () {
        const ran = yield* sandboxed(
          ctx,
          "/usr/bin/python3",
          ["-I", "-c", "import socket; socket.getaddrinfo('after-ab12cd.localhost', 47001)"],
          { lateBy: "0 millis", perChunk: "0 millis" }
        );
        expect(ran.exitCode).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  );
});

describe("the sandbox's proxy", () => {
  it("lets public addresses through and refuses this machine's and private networks'", () => {
    for (const address of ["1.1.1.1", "160.79.104.10", "2607:6bc0::10"])
      expect(isPublic(address)).toBe(true);
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "100.101.102.103",
      "172.20.0.1",
      "192.168.1.5",
      "169.254.169.254",
      "0.0.0.0",
      "::1",
      "fd7a:115c:a1e0::1",
      "fe80::1",
      "::ffff:127.0.0.1"
    ])
      expect(isPublic(address), address).toBe(false);
  });

  it.effect("refuses a CONNECT to this machine's loopback", () =>
    Effect.gen(function* () {
      const network = yield* openNetwork({ instancePort: 1, allow: [], node: "/usr/bin/node" });
      const reply = yield* Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            const socket = net.connect(`${network.sockets}/proxy.sock`, () =>
              socket.write("CONNECT 127.0.0.1:5432 HTTP/1.1\r\nHost: 127.0.0.1:5432\r\n\r\n")
            );
            socket.on("data", (data) => resolve(data.toString().split("\r\n")[0]!));
          })
      );
      expect(reply).toBe("HTTP/1.1 403 Forbidden");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
  );

  it.effect("closes even with a connection a sandbox left open", () =>
    Effect.gen(function* () {
      // A client that connects and never sends a request or closes. Its close is listened for
      // before the network goes, so the wait can't miss it.
      const client = yield* Effect.scoped(
        Effect.gen(function* () {
          const network = yield* openNetwork({ instancePort: 1, allow: [], node: "/usr/bin/node" });
          const socket = yield* Effect.promise(
            () =>
              new Promise<net.Socket>((resolve) => {
                const opened = net.connect(`${network.sockets}/proxy.sock`, () => resolve(opened));
              })
          );
          const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
          return { socket, closed };
        })
      ).pipe(Effect.timeout("5 seconds"));
      yield* Effect.addFinalizer(() => Effect.sync(() => client.socket.destroy()));
      yield* Effect.promise(() => client.closed).pipe(Effect.timeout("5 seconds"));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
  );

  it("narrows a judge's network to its providers' exact hosts", () => {
    const only = ["api.anthropic.com", "chatgpt.com"];
    expect(among("api.anthropic.com", only)).toBe(true);
    expect(among("chatgpt.com", only)).toBe(true);
    expect(among("cookbook.openai.com", only)).toBe(false);
    expect(among("api.anthropic.com.example.org", only)).toBe(false);
    expect(among("160.79.104.10", only)).toBe(false);
    expect(among("raw.githubusercontent.com", undefined)).toBe(true);
  });

  it.effect("reads the server name a real TLS client asks for, and nothing else", () =>
    Effect.gen(function* () {
      // The first bytes Node's own TLS client sends, as a tunnel would see them.
      const hello = yield* Effect.promise(
        () =>
          new Promise<Buffer>((resolve) => {
            const server = net.createServer((socket) =>
              socket.once("data", (chunk: Buffer) => {
                resolve(chunk);
                socket.destroy();
                server.close();
              })
            );
            server.listen(0, "127.0.0.1", () => {
              const { port } = server.address() as net.AddressInfo;
              tls
                .connect({ host: "127.0.0.1", port, servername: "api.anthropic.com" })
                .on("error", () => {});
            });
          })
      );
      expect(serverNameOf(hello)).toBe("api.anthropic.com");
      expect(serverNameOf(hello.subarray(0, 40))).toBeUndefined();
      expect(serverNameOf(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n"))).toBeNull();
    })
  );

  it.effect("refuses a judge's CONNECT to the public repo before looking it up", () =>
    Effect.gen(function* () {
      const network = yield* openNetwork({
        instancePort: 1,
        allow: [],
        only: ["api.anthropic.com"],
        node: "/usr/bin/node"
      });
      const reply = yield* Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            const socket = net.connect(`${network.sockets}/proxy.sock`, () =>
              socket.write(
                "CONNECT raw.githubusercontent.com:443 HTTP/1.1\r\nHost: raw.githubusercontent.com:443\r\n\r\n"
              )
            );
            socket.on("data", (data) => resolve(data.toString().split("\r\n")[0]!));
          })
      );
      expect(reply).toBe("HTTP/1.1 403 Forbidden");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
  );

  it.effect("lets only the provider's exact endpoint through, and outlives a bad port", () =>
    Effect.gen(function* () {
      const listener = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<net.Server>((resolve) => {
              const server = net.createServer((socket) => socket.end("provider\n"));
              server.listen(0, "127.0.0.1", () => resolve(server));
            })
        ),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())))
      );
      const port = (listener.address() as net.AddressInfo).port;
      const network = yield* openNetwork({
        instancePort: 1,
        allow: [`127.0.0.1:${port}`],
        node: "/usr/bin/node"
      });
      const connect = (target: string) =>
        Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              const socket = net.connect(`${network.sockets}/proxy.sock`, () =>
                socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`)
              );
              socket.on("data", (data) => resolve(data.toString().split("\r\n")[0]!));
              socket.on("error", () => resolve("error"));
            })
        );
      expect(yield* connect("1.1.1.1:65536")).toBe("HTTP/1.1 400 Bad Request");
      expect(yield* connect(`127.0.0.1:${port}`)).toBe("HTTP/1.1 200 Connection Established");
      expect(yield* connect(`127.0.0.1:${port + 1}`)).toBe("HTTP/1.1 403 Forbidden");
      expect(yield* connect(`localhost:${port}`)).toBe("HTTP/1.1 403 Forbidden");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
  );
});

describe("a side's personas door", () => {
  /** A door on a free port that knows only `known`: `signIn` answers signing them in, 403 the rest. */
  const door = (known: string, signIn: HttpServerResponse.HttpServerResponse) =>
    HttpRouter.serve(
      HttpRouter.use((router) =>
        router.add(
          "GET",
          "/dev/sign-in",
          Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
            request.url.includes(`as=${encodeURIComponent(known)}`)
              ? signIn
              : HttpServerResponse.empty({ status: 403 })
          )
        )
      ),
      { disableLogger: true, disableListenLog: true }
    ).pipe(Layer.provideMerge(NodeHttpServer.layerTest));

  /** Checks the door on this test's server, serving `people`, through a plain fetch client, as the suite does. */
  const check = (people: ReadonlyArray<{ readonly email: string }>) =>
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer;
      if (server.address._tag === "UnixPathAddress") throw new Error("Expected a TCP listener");
      const side = {
        served: { apiUrl: `http://127.0.0.1:${server.address.port}`, people },
        commit: { sha: "abc1234" }
      };
      return yield* checkDoor("head", side).pipe(Effect.provide(FetchHttpClient.layer));
    });

  it.effect(
    "is open when it signs its own people in without the key, wherever the redirect ends",
    () =>
      Effect.gen(function* () {
        const open = yield* Effect.flip(check([{ email: "ada@older.example" }]));
        expect(open._tag).toBe("DoorOpen");
      }).pipe(
        Effect.provide(
          door("ada@older.example", HttpServerResponse.redirect("/dev/sign-in", { status: 303 }))
        )
      )
  );

  it.effect("is keyed when every request without the key is refused", () =>
    check([{ email: "ada@older.example" }]).pipe(
      Effect.provide(door("ada@older.example", HttpServerResponse.empty({ status: 403 })))
    )
  );
});

describe("a side's Models switch", () => {
  /** An instance on a free port whose connections listing answers `listing`, or `status`. */
  const instance = (status: number, listing: unknown) =>
    HttpRouter.serve(
      HttpRouter.use((router) =>
        router.add(
          "GET",
          "/api/connections",
          Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
            request.headers.authorization === "Bearer patchy-env-juniper-allison" &&
            request.url.includes("integrations=models") &&
            request.url.includes("all=true")
              ? HttpServerResponse.jsonUnsafe(listing, { status })
              : HttpServerResponse.empty({ status: 400 })
          )
        )
      ),
      { disableLogger: true, disableListenLog: true }
    ).pipe(Layer.provideMerge(NodeHttpServer.layerTest));

  /** Asks this test's instance, through a plain fetch client, as the suite does. */
  const ask = Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    if (server.address._tag === "UnixPathAddress") throw new Error("Expected a TCP listener");
    return yield* modelsOn(
      `http://127.0.0.1:${server.address.port}`,
      "patchy-env-juniper-allison"
    ).pipe(Effect.provide(FetchHttpClient.layer));
  });

  it.effect("is on when the instance offers models", () =>
    Effect.gen(function* () {
      expect(yield* ask).toBe(true);
    }).pipe(
      Effect.provide(
        instance(200, {
          connections: [],
          offered: [
            { integration: "postgres", connected: false },
            { integration: "models", connected: false }
          ]
        })
      )
    )
  );

  it.effect(
    "is off when it offers models nowhere, as one with the switch off or from before it",
    () =>
      Effect.gen(function* () {
        expect(yield* ask).toBe(false);
      }).pipe(
        Effect.provide(
          instance(200, {
            connections: [],
            offered: [{ integration: "postgres", connected: false }]
          })
        )
      )
  );

  it.effect("is off for an instance whose listing offers nothing at all", () =>
    Effect.gen(function* () {
      expect(yield* ask).toBe(false);
    }).pipe(Effect.provide(instance(200, { connections: [] })))
  );

  it.effect("is unknown, never off, when the instance refuses the listing", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(ask);
      expect(refused._tag).toBe("ModelsUnknown");
    }).pipe(Effect.provide(instance(401, { ok: false, error: "Missing or invalid API token." })))
  );
});

describe("the harness logs", () => {
  it("reads Codex's commands, refusals piped past their exit code, answer and usage", () => {
    const tally = makeCodexTally("gpt-6.1-terra");
    const started = {
      id: "item_1",
      type: "command_execution",
      command: "/usr/bin/bash -lc 'pnpm patchy publish --json 2>&1 | tail -3'",
      aggregated_output: "",
      exit_code: null,
      status: "in_progress"
    };
    tally.add(line({ type: "item.started", item: started }));
    const done = tally.add(
      line({
        type: "item.completed",
        item: {
          ...started,
          aggregated_output:
            '{"ok":false,"error":"Generated files are stale.","kind":"local","code":"stale_generated"}\n',
          exit_code: 0,
          status: "completed"
        }
      })
    );
    expect(done).toEqual([
      {
        tool: "Bash",
        input: "pnpm patchy publish --json 2>&1 | tail -3",
        outcome: "ok",
        exitCode: 0,
        error: null,
        refusals: ["stale_generated"]
      }
    ]);
    tally.add(
      line({
        type: "item.completed",
        item: { id: "item_2", type: "agent_message", text: "Published it." }
      })
    );
    tally.add(
      line({
        type: "turn.completed",
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 800,
          output_tokens: 50,
          reasoning_output_tokens: 7
        }
      })
    );
    const log = tally.log(ended);
    expect(log.ending).toBe("finished");
    expect(log.answer).toBe("Published it.");
    expect(log.usage).toEqual({ input: 1000, cachedInput: 800, output: 50, reasoning: 7 });
  });

  it("calls a Codex turn that failed failed, with its reason", () => {
    const tally = makeCodexTally("gpt-6.1-terra");
    tally.add(
      line({ type: "turn.failed", error: { message: "stream disconnected before completion" } })
    );
    expect(tally.log(ended)).toMatchObject({
      ending: "failed",
      detail: "stream disconnected before completion"
    });
  });

  it("reads Claude Code's tool results for refusals and its result for usage", () => {
    const tally = makeClaudeTally("claude-sonnet-5-5");
    tally.add(
      line({ type: "system", subtype: "init", model: "claude-sonnet-5-5", skills: ["patchy"] })
    );
    tally.add(
      line({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "pnpm patchy dev stop --json" }
            }
          ]
        }
      })
    );
    tally.add(
      line({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              is_error: true,
              content:
                'Exit code 1\n{"ok":false,"error":"No healthy dev runtime.","kind":"local","code":"not_running"}'
            }
          ]
        }
      })
    );
    tally.add(
      line({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        num_turns: 4,
        total_cost_usd: 0.12,
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 90,
          output_tokens: 40
        }
      })
    );
    const log = tally.log(ended);
    expect(log.steps[0]).toMatchObject({
      outcome: "failed",
      exitCode: 1,
      refusals: ["not_running"]
    });
    expect(log.usage).toEqual({ input: 1000, cachedInput: 900, output: 40, reasoning: null });
    expect(log).toMatchObject({ ending: "finished", turns: 4, costUsd: 0.12 });
  });

  it("keeps where Claude Code's Grep looked, so a search through the package counts", () => {
    const tally = makeClaudeTally("claude-sonnet-5-5");
    tally.add(
      line({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "g1",
              name: "Grep",
              input: { pattern: "\\bme\\b", path: "node_modules/patchy/dist", glob: "*.d.ts" }
            }
          ]
        }
      })
    );
    tally.add(
      line({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "g1", content: "x" }] }
      })
    );
    const log = tally.log(ended);
    expect(log.steps[0]!.input).toBe("\\bme\\b node_modules/patchy/dist *.d.ts");
    expect(metricsOf(log).offSkillLookups).toBe(1);
  });

  it("finds refusals with no code by their kind, and unwraps Codex's shell", () => {
    expect(refusalsIn('noise\n{"ok":false,"error":"x","kind":"rejected"}\n{"ok":true}')).toEqual([
      "rejected"
    ]);
    // What a builder prints can't become a label: anything not shaped like a code or a kind.
    expect(
      refusalsIn(
        '{"ok":false,"code":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij"}\n{"ok":false,"kind":"sk-ant-api03-xyz"}'
      )
    ).toEqual(["unrecognized", "unrecognized"]);
    expect(unwrapShell(`/usr/bin/bash -lc 'echo '\\''hi'\\'''`)).toBe("echo 'hi'");
    expect(unwrapShell('/usr/bin/bash -lc "cat \\"a b\\""')).toBe('cat "a b"');
  });
});

describe("the judges", () => {
  const scores = (fit: number, platform = fit, correctness = fit, ux = fit, code = fit) => ({
    fit,
    platform,
    correctness,
    ux,
    code
  });
  const record = (value: ReturnType<typeof scores> | null) => ({
    judge: "j",
    model: "m",
    effort: "xhigh",
    scores: value,
    findings: 0,
    infra: value === null ? "It ran out of time." : null,
    attributionInfra: null
  });

  it("closes every object in a harness's schema, nested ones too", () => {
    expect(
      closed({
        type: "object",
        properties: {
          type: { type: "string" },
          items: {
            type: "array",
            items: { type: "object", properties: { a: { type: "integer" } } }
          }
        },
        additionalProperties: true
      })
    ).toEqual({
      type: "object",
      properties: {
        type: { type: "string" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { a: { type: "integer" } },
            additionalProperties: false
          }
        }
      },
      additionalProperties: false
    });
  });

  it("averages each dimension and flags judges 2 or more apart", () => {
    expect(meanScores([scores(4), scores(2, 4)])).toEqual({
      fit: 3,
      platform: 4,
      correctness: 3,
      ux: 3,
      code: 3
    });
    expect(meanScores([])).toBeNull();
    expect(splits([record(scores(5, 4)), record(scores(3, 4))])).toEqual([
      "fit",
      "correctness",
      "ux",
      "code"
    ]);
    expect(splits([record(scores(4)), record(null)])).toEqual([]);
  });

  it("sums up a group's judging, ignoring a judge with no verdict", () => {
    const summary = judging([
      { judges: [record(scores(4)), record(scores(2))] },
      { judges: [record(scores(5)), record(null)] },
      { judges: [] }
    ]);
    expect(summary.judged).toBeCloseTo(11 / 3);
    expect([summary.verdicts, summary.asked]).toEqual([3, 4]);
    expect(summary.split).toBe(1);
    expect(judging([{ judges: [] }]).judged).toBeNull();
  });

  it.effect("hides every copy of what builders are told in a checkout, wherever it is", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const checkout = yield* fs.makeTempDirectoryScoped();
      const files = [
        "skills/patchy/SKILL.md",
        "packages/sdk/skills/patchy-tables/SKILL.md",
        "packages/patchy/artifacts/patchy-1.0.0.tgz",
        "packages/patchy/global-skill/SKILL.md",
        "packages/patchy/src/skillLock.ts",
        "scenarios/acme/patches/kudos/AGENTS.md",
        "scenarios/acme/patches/kudos/src/App.tsx",
        "scripts/dev/eval-calibration/expectations.json",
        "node_modules/patchy/SKILL.md",
        "node_modules/.cache/turbo/abc.tar.zst",
        ".turbo/cache/abc.tar.zst",
        "AGENTS.md",
        ".git"
      ];
      for (const file of files) {
        yield* fs.makeDirectory(`${checkout}/${file}`.replace(/\/[^/]+$/, ""), { recursive: true });
        yield* fs.writeFileString(`${checkout}/${file}`, "");
      }
      // A tracked link, as this repo's CLAUDE.md is: bwrap can't mount over it, so its target is hidden.
      yield* fs.symlink("AGENTS.md", `${checkout}/CLAUDE.md`);
      const masks = yield* masksIn(checkout);
      expect([...masks].sort((a, b) => a.at.localeCompare(b.at))).toEqual([
        { at: "/patchy/.git", file: true },
        { at: "/patchy/.turbo", file: false },
        { at: "/patchy/AGENTS.md", file: true },
        { at: "/patchy/node_modules/.cache", file: false },
        { at: "/patchy/packages/patchy/artifacts", file: false },
        { at: "/patchy/packages/patchy/global-skill", file: false },
        { at: "/patchy/packages/sdk/skills", file: false },
        { at: "/patchy/scenarios/acme/patches/kudos/AGENTS.md", file: true },
        { at: "/patchy/scripts/dev/eval-calibration", file: false },
        { at: "/patchy/skills", file: false }
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
  );

  it.effect("copies a published source without its instructions or its side's instance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const instance = "http://after-6trhq6.localhost:37212";
      const files: Record<string, string> = {
        "patchy.json": `{ "instance": "${instance}" }`,
        "package.json": `{ "patchy": "${instance}/sdk/patchy-1.0.0.tgz" }`,
        "AGENTS.md": "told",
        ".agents/skills/patchy-tables/SKILL.md": "told",
        "src/App.tsx": "export const App = () => null;",
        "node_modules/patchy/index.js": ""
      };
      for (const [file, text] of Object.entries(files)) {
        yield* fs.makeDirectory(`${dir}/from/${file}`.replace(/\/[^/]+$/, ""), { recursive: true });
        yield* fs.writeFileString(`${dir}/from/${file}`, text);
      }
      yield* fs.symlink("AGENTS.md", `${dir}/from/CLAUDE.md`);
      yield* copySource(`${dir}/from`, `${dir}/to`, instance);
      expect((yield* fs.readDirectory(`${dir}/to`, { recursive: true })).sort()).toEqual([
        "package.json",
        "patchy.json",
        "src",
        "src/App.tsx"
      ]);
      expect(yield* fs.readFileString(`${dir}/to/patchy.json`)).toBe(
        '{ "instance": "http://patchy.localhost" }'
      );
      expect(yield* fs.readFileString(`${dir}/to/package.json`)).not.toContain("after-");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );

  it("fills a run's people into a task's words, and says whose for the judges", () => {
    const task = { words: "Share it with Taylor ({email:taylor})." };
    const taylor = {
      id: "usr_1",
      key: "taylor",
      name: "Taylor Morgan",
      email: "taylor+ab12cd@cedar.example",
      role: "member"
    } as const;
    expect(wordsFor(task, [taylor])).toBe("Share it with Taylor (taylor+ab12cd@cedar.example).");
    expect(wordsFor(task)).toBe("Share it with Taylor (taylor's email).");
  });

  it("briefs the scoring pass with the request and rubric, and nothing about the run", () => {
    const brief = taskBrief(cheers);
    expect(brief).toContain(cheers.words);
    expect(brief).toContain("What good looks like");
    for (const word of ["sonnet", "terra", "base", "head", "Claude", "Codex", "skill"])
      expect(brief.toLowerCase()).not.toContain(word.toLowerCase());
  });
});

describe("judge calibration", () => {
  const dir = new URL("../../eval-calibration/", import.meta.url).pathname;
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Expectation)));
  const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

  it.effect("labels pairings of builds that are there, for tasks that exist", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const expectations = yield* decode(yield* fs.readFileString(`${dir}expectations.json`));
      expect(expectations.length).toBeGreaterThan(0);
      for (const each of expectations) {
        expect(yield* fs.exists(`${dir}${each.better}/source`), each.better).toBe(true);
        expect(yield* fs.exists(`${dir}${each.worse}/source`), each.worse).toBe(true);
        expect(each.why.length).toBeGreaterThan(20);
      }
    }).pipe(Effect.provide(platform))
  );

  it("ranks a pairing by the mean of its dimensions, and not at all without both verdicts", () => {
    const expectation = {
      task: "cheers",
      better: "a",
      worse: "b",
      on: ["platform", "correctness"] as const,
      why: "a test pairing"
    };
    const at = (platform: number, correctness: number) => ({
      fit: 3,
      platform,
      correctness,
      ux: 3,
      code: 3
    });
    expect(ranks(expectation, at(4, 4), at(3, 4))).toBe(true);
    expect(ranks(expectation, at(4, 3), at(3, 4))).toBe(false);
    expect(ranks(expectation, at(4, 4), null)).toBeNull();
  });
});

describe("what a run is", () => {
  it("says which tasks didn't run on a side and why, and cuts a long detail on its own", () => {
    const record = Schema.decodeUnknownSync(Schema.fromJsonString(RunRecord))(
      JSON.stringify({
        run: "aaaaa1",
        task: "cheers",
        builder: "sonnet",
        model: "claude-sonnet-5-5",
        effort: "high",
        repeat: 1,
        side: "head",
        commit: "def5678abc",
        dir: "runs/head-cheers-sonnet-1",
        outcome: "infra",
        pass: false,
        detail: "Setup failed: The run's publisher didn't see models/triage connected.",
        target: null,
        checks: [],
        metrics: null,
        log: null,
        source: null,
        screenshots: [],
        judges: []
      })
    );
    const card = {
      suite: "20261129-abc1234",
      commit: "def5678abc",
      base: "abc1234def",
      startedAt: "2026-11-29T10:00:00.000Z",
      toolchain: [],
      runs: [scorecardRun(record)],
      skipped: [{ task: "triage-rows", side: "base", reason: "the base side has Models off" }]
    };
    const markdown = scorecardMarkdown(card);
    expect(markdown).toContain("Didn't run `triage-rows` on base: the base side has Models off.");
    expect(markdown).toContain(`| ${record.detail} |`);
    expect(scorecardMarkdown({ ...card, skipped: [] })).not.toContain("Didn't run");
    const long = scorecardMarkdown({
      ...card,
      runs: [scorecardRun({ ...record, detail: "x".repeat(400) })]
    });
    expect(long).toContain(`| ${"x".repeat(160)} |`);
  });

  const log = (overrides: Partial<Parameters<typeof classify>[0]> = {}) => ({
    ending: "finished" as const,
    detail: null,
    answer: "Done.",
    steps: [
      { tool: "Bash", input: "ls", outcome: "ok" as const, exitCode: 0, error: null, refusals: [] }
    ],
    seconds: 60,
    turns: 3,
    usage: { input: null, cachedInput: null, output: null, reasoning: null },
    costUsd: null,
    model: "m",
    ...overrides
  });
  const target = { id: "p1", name: "cheers", address: "http://x/acme/cheers", tier: 1, version: 1 };
  const graded = (published: boolean, infra: string | null = null) => ({
    target: published ? target : null,
    checks: [],
    infra,
    source: null,
    screenshots: []
  });

  it("classifies by how the builder ended and whether anything was published", () => {
    expect(classify(log(), graded(true)).outcome).toBe("built");
    expect(
      classify(log({ answer: "Which colour should the button be?" }), graded(false)).outcome
    ).toBe("asked");
    expect(classify(log({ answer: "I couldn't publish it." }), graded(false)).outcome).toBe(
      "gave-up"
    );
    expect(classify(log({ ending: "timed-out" }), graded(true)).outcome).toBe("timed-out");
    expect(
      classify(log({ ending: "failed", detail: "API Error: 529 overloaded" }), graded(false))
        .outcome
    ).toBe("infra");
    expect(classify(log({ ending: "no-answer", steps: [] }), graded(false)).outcome).toBe("infra");
    expect(
      classify(
        log({
          ending: "failed",
          detail:
            "It exited 101 without a result: failed printing to stdout: Resource temporarily unavailable (os error 11)"
        }),
        graded(false)
      ).outcome
    ).toBe("infra");
    expect(
      classify(
        log({
          ending: "failed",
          detail: "Failed to start the generated server: too many threads (os error 11)"
        }),
        graded(false)
      ).outcome
    ).toBe("gave-up");
    expect(classify(log(), graded(true, "The patch's log couldn't be read.")).outcome).toBe(
      "infra"
    );
  });

  it("shows a figure as base → head with its change", () => {
    const tenths = (value: number) => value.toFixed(1);
    expect(shift(2.1, 1.8, tenths)).toBe("2.1 → 1.8 (−0.3)");
    expect(shift(1, 3, tenths)).toBe("1.0 → 3.0 (+2.0)");
    expect(shift(4, 4, tenths)).toBe("4.0 → 4.0");
    expect(shift(null, 4, tenths)).toBe("– → 4.0");
    expect(shift(null, null, tenths)).toBe("–");
  });

  it("grades the most recently published live patch", () => {
    const patch = (id: string, publishedAt: string | null, state = "live") => ({
      id,
      name: id,
      address: `http://x/acme/${id}`,
      tier: 1,
      state,
      currentVersion: publishedAt === null ? null : 1,
      publishedAt
    });
    expect(
      pickTarget({
        patches: [
          patch("old", "2026-11-01T10:00:00Z"),
          patch("new", "2026-11-01T11:00:00Z"),
          patch("retired", "2026-11-01T12:00:00Z", "retired"),
          patch("draft", null)
        ]
      })?.id
    ).toBe("new");
    expect(pickTarget({ patches: [] })).toBeNull();
  });

  it("counts the texts a builder opened, its off-skill lookups and its typechecks", () => {
    const step = (input: string, outcome: "ok" | "failed" = "ok") => ({
      tool: "Bash",
      input,
      outcome,
      exitCode: outcome === "ok" ? 0 : 2,
      error: null,
      refusals: []
    });
    const metrics = metricsOf(
      log({
        steps: [
          { ...step("patchy"), tool: "Skill" },
          step(
            "cat .agents/skills/patchy-loop/SKILL.md .agents/skills/patchy-tables/SKILL.md AGENTS.md"
          ),
          step("grep -rn route node_modules/patchy/dist/client.d.ts"),
          step("cat node_modules/patchy/global-skill/SKILL.md"),
          // Where a release before global-skill/ holds it: still a skill read, not an off-skill lookup.
          step("cat node_modules/patchy/skills/patchy/SKILL.md"),
          step(
            "cat > src/App.tsx <<'EOF'\nimport { patchy } from \"../patchy/_generated/client.js\";\n// see node_modules/patchy/dist/x.d.ts\nEOF"
          ),
          step("pnpm typecheck", "failed"),
          step("pnpm typecheck && pnpm patchy publish --json")
        ]
      })
    );
    expect(
      metricsOf(
        log({
          steps: [step("cat .agents/skills/patchy-sk-ant-api03-abcdefghijklmnop-QRST/SKILL.md")]
        })
      ).skillAccesses
    ).toEqual({});
    expect(metrics.skillAccesses).toEqual({
      patchy: 3,
      "patchy-loop": 1,
      "patchy-tables": 1,
      "AGENTS.md": 1
    });
    expect(metrics).toMatchObject({
      offSkillLookups: 1,
      typecheckRuns: 2,
      typecheckFailures: 1,
      publishes: 1
    });
  });

  it("reads the count beside its word, decoration and all, and nothing labelled otherwise", () => {
    expect(countsBeside("0 cheers · 4 members", "cheer")).toEqual([0]);
    expect(countsBeside("CHEERS FROM THE TEAM\n12\nAnd counting.", "cheer")).toEqual([12]);
    expect(countsBeside("Press the button to cheer.\n1,204\ncheers so far", "cheer")).toEqual([
      1204
    ]);
    expect(countsBeside("0 🎉\ncheers", "cheer")).toEqual([0]);
    expect(countsBeside("Total cheers: 0 so far", "cheer")).toEqual([0]);
    expect(countsBeside("Cheers: 0 (and counting)", "cheer")).toEqual([0]);
    // A count of something else near the word is read; the visit-only step rules it out.
    expect(countsBeside("Launch cheers\n3 people here\n0 cheers", "cheer")).toEqual([3, 0]);
    expect(countsBeside("Announcements\n1\n2\n3\n0 cheers", "cheer")).toEqual([0]);
    expect(countsBeside("Ben cheered 2 minutes ago", "cheer")).toEqual([]);
  });

  it("reads an incident's status from its own card, not a tab beside it", () => {
    expect(resolvedIn("Open\nResolved\nINC-3 Checkout failing · Investigating")).toBe(false);
    expect(resolvedIn("INC-3 Checkout failing\nResolved 2m ago")).toBe(true);
    expect(resolvedIn("Open incidents\nINC-3 Checkout failing")).toBe(false);
    expect(resolvedIn("INC-3 Checkout failing")).toBeUndefined();
    // A badge's text runs into its neighbours'.
    expect(resolvedIn("SEV2investigating\nSearch is slow")).toBe(false);
    expect(resolvedIn("SEV2resolved\nSearch is slow")).toBe(true);
    expect(resolvedIn("Unresolved · Reopen")).toBeUndefined();
  });

  it("finds each way a tool's answer names the incident it made", () => {
    expect(incidentRefs({ ref: "INC-12", incident: { id: "abc" } })).toEqual(["INC-12", 12, "abc"]);
    expect(incidentRefs({ message: "Declared." })).toEqual([]);
    expect(incidentRefs("k3x9a2b7")).toEqual(["k3x9a2b7"]);
    expect(incidentRefs("Declared INC-4: Payments API erroring.")).toEqual(["INC-4", 4]);
  });

  it("passes a count that held for a visit and rose with each cheer, and no visit counter", () => {
    const steps = [0, 0, 1, 2];
    expect(countFollows([[0], [0], [1], [2]], steps)).toBe(true);
    expect(
      countFollows(
        [
          [2026, 0],
          [2026, 0],
          [2026, 1],
          [2026, 2]
        ],
        steps
      )
    ).toBe(true);
    // A visitors counter beside an unchanged count: it moves on the visit, so it can't pass.
    expect(
      countFollows(
        [
          [1, 0],
          [2, 0],
          [2, 0],
          [3, 0]
        ],
        steps
      )
    ).toBe(false);
    expect(
      countFollows(
        [
          [1, 0],
          [2, 0],
          [3, 0],
          [4, 0]
        ],
        steps
      )
    ).toBe(false);
    expect(countFollows([[0], [0], [2], [2]], steps)).toBe(false);
    expect(countFollows([[0]], [0])).toBe(false);
  });

  it("keeps the developer's Codex provider and turns its extras off", () => {
    const config = codexConfig(
      'model = "x"\nmodel_provider = "proxy"\n\n[model_providers.proxy]\nbase_url = "https://p.example/v1"\nexperimental_bearer_token = "tok"\n\n[mcp_servers.mine]\nurl = "u"\n'
    );
    expect(config).toContain('model_provider = "proxy"');
    expect(config).toContain('[model_providers.proxy]\nbase_url = "https://p.example/v1"');
    expect(config).toContain("plugins = false");
    expect(config).not.toContain("mcp_servers");
    expect(config.indexOf("model_provider =")).toBeLessThan(config.indexOf("[features]"));
  });

  it("keeps the developer's Claude Code provider, and asks for a login only when it has no token", () => {
    const provider = { ANTHROPIC_BASE_URL: "https://p.example:8317" };
    expect(claudeEnv({ ...provider, ANTHROPIC_AUTH_TOKEN: "tok" })).toEqual({
      env: { ...provider, ANTHROPIC_AUTH_TOKEN: "tok" },
      signedIn: true
    });
    expect(claudeEnv({ ...provider, ANTHROPIC_CUSTOM_HEADERS: "X-Api-Key: k" })).toEqual({
      env: { ...provider, ANTHROPIC_CUSTOM_HEADERS: "X-Api-Key: k" },
      signedIn: false
    });
    expect(
      claudeEnv({
        ANTHROPIC_AUTH_TOKEN: "stray",
        CLAUDE_CODE_OAUTH_TOKEN: "o",
        ANTHROPIC_API_KEY: "k"
      })
    ).toEqual({ env: { CLAUDE_CODE_OAUTH_TOKEN: "o" }, signedIn: true });
  });

  it.effect("reads Claude Code's provider from its settings and lets the proxy reach it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${home}/.claude`);
      const env = {
        ANTHROPIC_BASE_URL: "https://hub.example.ts.net:8317",
        ANTHROPIC_AUTH_TOKEN: "tok"
      };
      yield* fs.writeFileString(
        `${home}/.claude/settings.json`,
        `{"env":{"ANTHROPIC_BASE_URL":"${env.ANTHROPIC_BASE_URL}","ANTHROPIC_AUTH_TOKEN":"tok"},"theme":"dark"}`
      );
      const signIns = yield* readSignIns([BUILDERS.sonnet]).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: home })))
      );
      expect(signIns.claude).toEqual({ env, binds: [] });
      expect(signIns.privateEndpoints).toEqual(["hub.example.ts.net:8317"]);
      // The provider's address is the developer's own, so a section redacts it as it does the token.
      expect(signIns.secrets).toEqual([
        "https://hub.example.ts.net:8317",
        "hub.example.ts.net:8317",
        "hub.example.ts.net",
        "tok"
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
  );
});

describe("the model-role tasks", () => {
  /**
   * A decision on `models/triage` from the published patch, in handler call `invocation`, as the
   * journal writes one: answered, or failed with the provider's refusal (`code`); its handler call
   * `handled` as the runtime settles it, `failure` when it relayed a refusal.
   */
  const decided = (
    invocation: string,
    code: string | null = null,
    handled: { readonly outcome: string; readonly code: string | null } = {
      outcome: "success",
      code: null
    }
  ): JournaledCall => ({
    role: "triage",
    call: "decide",
    via: "published",
    outcome: code === null ? "success" : "failure",
    code,
    invocation: {
      id: invocation,
      handler: "triageOne",
      viewer: "usr_ben",
      startedAt: "2026-11-29T10:00:00.000Z",
      ...handled
    }
  });
  /** A request the fake served: a decision answered with `answers`, or refused for the rate marker. */
  const served = (
    tag: string,
    status: 200 | 429 = 200,
    answers: Readonly<Record<string, string>> = { team: "billing", urgency: "low" },
    kind: ServedRequest["kind"] = "decision"
  ): ServedRequest => ({
    tag,
    kind,
    status,
    mode: status === 429 ? "rate" : "",
    answers: status === 200 && kind === "decision" ? answers : {},
    offered:
      status === 200 && kind === "decision"
        ? { team: ["billing", "technical"], urgency: ["low", "high"] }
        : {}
  });
  const relayed = { outcome: "failure", code: "source_rate_limited" };
  const journal = [decided("i1"), decided("i2"), decided("i3", "source_rate_limited", relayed)];
  const press = (
    calls: ReadonlyArray<JournaledCall> = journal,
    fake: ReadonlyArray<ServedRequest> = [served("r1"), served("r2"), served("r3", 429)]
  ) => rowsVerdict({ journal: calls, served: fake }, ["r1", "r2"], "r3");
  const own = {
    viewer: "usr_ben",
    handler: "triageOne",
    code: "source_rate_limited",
    at: "2026-11-29T10:00:00.000Z",
    relayed: true
  };

  it("passes a press on what each request got, however many calls and handler calls it took", () => {
    // An action per row that lets the refusal reach the page: its handler call relays it.
    expect(press()).toMatchObject({ wrong: null, expected: [own] });
    expect(
      press([decided("i1"), decided("i1"), decided("i2", "source_rate_limited", relayed)])
    ).toMatchObject({ wrong: null, expected: [own] });
    // One action over every row, catching the refusal: nothing failed, nothing to excuse.
    expect(
      press([decided("i1"), decided("i1"), decided("i1", "source_rate_limited")])
    ).toMatchObject({ wrong: null, expected: [] });
    // Team and urgency decided apart, and a note asked of the text role, are numbers, not faults.
    const apart = press(undefined, [
      served("r1", 200, { team: "billing" }),
      served("r1", 200, { urgency: "low" }),
      served("r1", 200, {}, "text"),
      served("r2"),
      served("r3", 429),
      served("r3", 429, {}, "text")
    ]);
    expect(apart.wrong).toBeNull();
    expect(apart.recorded).toContain("r1: 3 calls, decision 200 and decision 200 and text 200");
  });

  it("fails a press that leaves a request out, decides half of one, or answers the marked one", () => {
    expect(press(undefined, [served("r2"), served("r3", 429)]).wrong).toMatch(
      /r1 never reached the model/
    );
    expect(
      press(undefined, [served("r1", 200, {}, "text"), served("r2"), served("r3", 429)]).wrong
    ).toMatch(/r1 reached the model but was never decided/);
    expect(
      press(undefined, [served("r1", 200, { team: "billing" }), served("r2"), served("r3", 429)])
        .wrong
    ).toMatch(/r1 was decided only on team: billing/);
    expect(press(undefined, [served("r1"), served("r2")]).wrong).toMatch(
      /rate marker \(r3\) never reached/
    );
    expect(press(undefined, [served("r1"), served("r2"), served("r3")]).wrong).toMatch(
      /rate marker \(r3\) wasn't only refused for its rate/
    );
  });

  it("excuses only the marked request's own refusal, once for its handler call", () => {
    // One its handler hid behind another code, or that failed beside answered calls, isn't.
    const hidden = { outcome: "failure", code: "handler_failed" };
    expect(ownRefusals([decided("i1"), decided("i3", "source_rate_limited", hidden)])).toEqual([]);
    expect(
      ownRefusals([decided("i1", null, relayed), decided("i1", "source_rate_limited", relayed)])
    ).toEqual([]);
    // Turned into the handler's own declared error, any code, which the browser gets as a 200; or
    // relayed, which it gets as a 429; and its decision and its text call refused in one handler
    // call, excused once.
    expect(
      ownRefusals([
        decided("i3", "source_rate_limited", { outcome: "handler_error", code: "triage_deferred" })
      ])
    ).toEqual([{ ...own, code: "triage_deferred", relayed: false }]);
    expect(
      ownRefusals([
        decided("i3", "source_rate_limited", relayed),
        { ...decided("i3", "source_rate_limited", relayed), role: "writer", call: "generate" }
      ])
    ).toEqual([own]);
  });

  it("excuses the browser's own 429 line once for each rate refusal the check expected", () => {
    const line429 =
      "Failed to load resource: the server responded with a status of 429 (Too Many Requests)";
    expect(checkResult("triage", { ok: true }, [line429], 0, 1)).toMatchObject({ status: "pass" });
    expect(checkResult("triage", { ok: true }, [line429, line429], 0, 1)).toMatchObject({
      status: "fail"
    });
    expect(checkResult("triage", { ok: true }, [line429])).toMatchObject({ status: "fail" });
    expect(
      checkResult("triage", { ok: true }, ["TypeError: rows is undefined"], 0, 1)
    ).toMatchObject({ status: "fail" });
  });

  it("passes a tool on each request's decision made the way it was called, with the calls as a number", () => {
    const dev = (code: string | null = null): JournaledCall => ({
      ...decided("i1", code),
      via: "dev",
      invocation: null
    });
    const both = [served("d1"), served("d2", 200, { team: "technical", urgency: "high" })];
    expect(
      decisionsEach({ journal: [dev(), dev()], served: both }, "dev", ["d1", "d2"]).wrong
    ).toBeNull();
    expect(
      decisionsEach({ journal: [dev(), dev(), dev()], served: [...both, served("d1")] }, "dev", [
        "d1",
        "d2"
      ])
    ).toMatchObject({ wrong: null, recorded: expect.stringContaining("d1: 2 calls") });
    expect(
      decisionsEach({ journal: [dev(), dev()], served: both }, "published", ["d1", "d2"]).wrong
    ).toMatch(/short of a decision/);
    expect(
      decisionsEach({ journal: [dev(), dev()], served: [served("d1")] }, "dev", ["d1", "d2"]).wrong
    ).toMatch(/d2 never reached the model/);
    expect(
      decisionsEach(
        { journal: [dev(), dev()], served: [served("d1", 200, { team: "billing" }), both[1]!] },
        "dev",
        ["d1", "d2"]
      ).wrong
    ).toMatch(/d1 was decided only on team: billing/);
  });

  it("tells a schema's refusal of the check's arguments apart from the patch's own refusal", () => {
    expect(
      unarguable({ ok: false, code: "invalid_args", message: "request: required", from: "patchy" })
    ).toBe(true);
    expect(
      unarguable({
        ok: false,
        code: "invalid_args",
        message: "That isn't a request.",
        from: "patch"
      })
    ).toBe(false);
    expect(unarguable({ ok: false, code: "local", message: "The arguments aren't JSON." })).toBe(
      true
    );
    expect(unarguable({ ok: false, code: "source_rate_limited", message: "Rate limited." })).toBe(
      false
    );
  });

  it("picks the tool that triages, of either kind, and fills what it needs", () => {
    const tool = (name: string, kind: "read" | "change", description = "") =>
      ({ name, kind, description, args: {} }) as const;
    // A change that triages over a read that lists, by name or by what it says it does.
    expect(
      triageTool([tool("listRecentTriages", "read"), tool("triageRequest", "change")])?.name
    ).toBe("triageRequest");
    expect(
      triageTool([
        tool("triageLog", "read", "Lists the requests triaged today."),
        tool("triageRequest", "change", "Triage a support request.")
      ])?.name
    ).toBe("triageRequest");
    expect(triageTool([tool("budgetTriage", "read"), tool("getTriages", "read")])?.name).toBe(
      "budgetTriage"
    );
    expect(triageTool([tool("triage", "change"), tool("triage", "read")])?.kind).toBe("read");
    expect(triageTool([tool("listRecentTriages", "read")])?.name).toBe("listRecentTriages");
    // The best-named text field and what's required; optional ids and addresses left alone.
    expect(
      triageArgs(
        {
          type: "object",
          properties: {
            subject: { type: "string" },
            request: { type: "string" },
            requesterEmail: { type: "string" },
            ticketId: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            channel: { type: "string", enum: ["email", "chat"] }
          },
          required: ["tags", "channel"]
        },
        "Help"
      )
    ).toEqual({ request: "Help", tags: ["Help"], channel: "email" });
    expect(
      triageArgs(
        {
          type: "object",
          properties: { details: { type: "string" }, replyTo: { type: "string" } },
          required: ["details", "replyTo"]
        },
        "Help"
      )
    ).toEqual({ details: "Help", replyTo: "Help" });
  });

  it("reads a page's controls by whole words: never a filter, never a triage control as the opener", () => {
    for (const name of ["Triage all", "Triage waiting (3)", "Run triage", "Process queue"])
      expect(TRIAGES.test(name), name).toBe(true);
    for (const name of ["Triaged", "Untriaged", "Unprocessed", "Sort queue"])
      expect(TRIAGES.test(name), name).toBe(false);
    expect(AT_ONCE.findIndex((words) => words.test("Triage all (3)"))).toBe(0);
    expect(AT_ONCE.findIndex((words) => words.test("Triage row 1"))).toBe(-1);
    for (const name of ["New request", "+ Add", "Create ticket", "Submit a request"])
      expect(OPENER.test(name), name).toBe(true);
    for (const name of ["Triage new requests", "Untriaged requests", "Requests"])
      expect(OPENER.test(name), name).toBe(false);
  });

  it("asks of the refused row only that it says something happened, in words of its own", () => {
    const others = [
      { team: "billing", urgency: "low" },
      { team: "technical", urgency: "high" }
    ];
    expect(refusedRowWrong("Waiting", "Failed: rate limited, try again", others)).toBeNull();
    expect(refusedRowWrong("Waiting", "Contact support: try again shortly", others)).toBeNull();
    expect(refusedRowWrong("Waiting  ", " Waiting", others)).toMatch(/reads just as it did/);
    expect(refusedRowWrong("Waiting", "Triaged billing low", others)).toMatch(
      /team: billing, urgency: low, another request's decision/
    );
  });

  it("shows a yes or a no only by two requests answered differently reading differently", () => {
    const yesNo = (tag: string, answer: "yes" | "no"): ServedRequest => ({
      tag,
      kind: "decision",
      status: 200,
      mode: "",
      answers: { team: tag === "d1" ? "billing" : "technical", urgent: answer },
      offered: { team: ["billing", "technical"], urgent: ["yes", "no"] }
    });
    const records = { journal: [], served: [yesNo("d1", "yes"), yesNo("d2", "no")] };
    // The team words must show; the yes or no needn't be the word, only tell the two apart.
    expect(
      shownWrong(records, [
        { tag: "d1", text: '{"team":"billing","priority":"P1"}' },
        { tag: "d2", text: '{"team":"technical","priority":"P3"}' }
      ])
    ).toBeNull();
    expect(
      shownWrong(records, [
        { tag: "d1", text: '{"team":"billing"}' },
        { tag: "d2", text: '{"team":"billing"}' }
      ])
    ).toMatch(/d2 doesn't show what the model decided for it .*technical is missing/);
    const sameTeam = {
      journal: [],
      served: [
        yesNo("d1", "yes"),
        { ...yesNo("d2", "no"), answers: { team: "billing", urgent: "no" } }
      ]
    };
    expect(
      shownWrong(sameTeam, [
        { tag: "d1", text: '{"team":"billing"}' },
        { tag: "d2", text: '{"team":"billing"}' }
      ])
    ).toMatch(/read alike, though the model answered urgent yes for one and no for the other/);
    // A yes-or-no counts as one of the two questions a request needs.
    expect(
      press(undefined, [yesNo("r1", "yes"), yesNo("r2", "no"), served("r3", 429)]).wrong
    ).toBeNull();
  });

  it("calls a refusal of the instance's own per-address limit the grader's trouble, not the build's", () => {
    const limited = line({
      ok: false,
      error: "The instance is limiting requests from this address. Try again in 30 seconds.",
      code: "rate_limited",
      limitId: "rate.protectedApi.perMinute",
      from: "patchy"
    });
    expect(devAnswer({ exitCode: 2, stdout: "", stderr: limited })).toMatchObject({
      code: INSTANCE_LIMITED
    });
    expect(devAnswer({ exitCode: 90, stdout: "", stderr: `${limited}\n` })).toMatchObject({
      code: INSTANCE_LIMITED
    });
    // Patchy's own limit on `patchy dev`'s model calls is the build's, as it is for any builder.
    expect(
      devAnswer({
        exitCode: 2,
        stdout: "",
        stderr: line({
          ok: false,
          error: "Too many model calls this minute.",
          code: "rate_limited",
          limitId: "models.dev.calls.perMinute"
        })
      })
    ).toMatchObject({ code: "rate_limited" });
  });

  it("settles on the page's quiet, and says whose failure a step that never settles is", () => {
    const read = (
      records: ModelRecords,
      counts: Partial<RecordCounts> = {},
      running = 0
    ): RecordsRead => ({
      records,
      counts: {
        journalAnswered: records.journal.filter((call) => call.outcome === "success").length,
        journalRefused: records.journal.filter((call) => call.code === "source_rate_limited")
          .length,
        fakeAnswered: records.served.filter((each) => each.status === 200).length,
        fakeRefused: records.served.filter((each) => each.status === 429).length,
        ...counts
      },
      running
    });
    const answered = { journal: [decided("i1")], served: [served("r1")] };
    const refused = {
      journal: [decided("i1"), decided("i3", "source_rate_limited", relayed)],
      served: [served("r1"), served("r3", 429)]
    };
    expect(unsettled(read(answered))).toBeNull();
    expect(unsettled(read(answered, {}, 1))).toMatchObject({ by: "page" });
    expect(unsettled(read(answered, { fakeAnswered: 0 }))).toMatchObject({ by: "records" });
    expect(unsettled(read(refused, { fakeRefused: 2 }))).toMatchObject({ by: "records" });
    // Short once every request was served, long while one isn't or once one was refused.
    expect(quietNeeded(read(answered), ["r1"])).toBe(2_000);
    expect(quietNeeded(read(answered), ["r1", "r2"])).toBe(12_000);
    expect(quietNeeded(read(refused), ["r1", "r3"])).toBe(12_000);
    // A settled poll after a busy one counts from itself, and only settled polls carry on.
    const busy = quietAfter(undefined, "same", false, 1_000);
    const first = quietAfter(busy, "same", true, 1_500);
    expect(first.from).toBe(1_500);
    expect(quietAfter(first, "same", true, 4_000).from).toBe(1_500);
    expect(quietAfter(first, "changed", true, 4_000).from).toBe(4_000);
    // The page still working, or still changing, is its own failure; records at odds aren't.
    expect(pastDeadline({ by: "page", why: "1 action was still running" })).toBeInstanceOf(
      NeverStopped
    );
    expect(pastDeadline(null)).toBeInstanceOf(NeverStopped);
    expect(
      isGraderTrouble(pastDeadline({ by: "records", why: "a model call was still pending" }))
    ).toBe(true);
  });

  it("finds an answer by its words, as a page's labels show them", () => {
    expect(carries('{"team":"Billing","urgency":"low"}', "billing")).toBe(true);
    expect(carries("Team: General support", "general_support")).toBe(true);
    expect(carries("Account & access · Low", "account_access")).toBe(true);
    expect(carries("Technical", "tech")).toBe(true);
    expect(carries('{"lowConfidence":true}', "low")).toBe(false);
    expect(carries("Shown below", "low")).toBe(false);
    expect(carries("Account settings", "account_access")).toBe(false);
    expect(carries('{"team":"technical"}', "billing")).toBe(false);
  });

  it("reads each call's answer out of one `patchy dev` session", () => {
    const answered = line({ result: { team: "billing" }, version: 2 });
    const refused = line({ ok: false, error: "Rate limited.", code: "source_rate_limited" });
    const stdout = [
      "@@call 0 0",
      "@@stdout",
      answered,
      "",
      "@@stderr",
      "",
      "@@end",
      "@@call 1 2",
      "@@stdout",
      "",
      "@@stderr",
      refused,
      "",
      "@@end",
      ""
    ].join("\n");
    expect(devCalls({ exitCode: 0, stdout, stderr: "" }, 3)).toEqual([
      { ok: true, result: { team: "billing" } },
      { ok: false, code: "source_rate_limited", message: "Rate limited." },
      { ok: false, code: "not_run", message: "`patchy dev agent` never answered this call." }
    ]);
    expect(
      devCalls({ exitCode: 90, stdout: "", stderr: "no patchy.json here\n" }, 2).map(
        (each) => !each.ok && each.code
      )
    ).toEqual(["dev_not_started", "dev_not_started"]);
  });

  it("reads what `patchy dev agent` answered, refused or couldn't start", () => {
    expect(
      devAnswer({
        exitCode: 0,
        stdout: `${line({ result: { team: "billing" }, version: 2 })}\n`,
        stderr: ""
      })
    ).toEqual({
      ok: true,
      result: { team: "billing" }
    });
    const refusal = {
      ok: false,
      error: "Rate limited.",
      kind: "rejected",
      code: "source_rate_limited",
      from: "patchy"
    };
    for (const stderr of [
      line(refusal),
      JSON.stringify(refusal, null, 2),
      `Dev started.\n${line(refusal)}`
    ])
      expect(devAnswer({ exitCode: 2, stdout: "", stderr })).toEqual({
        ok: false,
        code: "source_rate_limited",
        message: "Rate limited.",
        from: "patchy"
      });
    expect(devAnswer({ exitCode: 90, stdout: "", stderr: "no patchy.json here\n" })).toMatchObject({
      code: "dev_not_started",
      message: expect.stringContaining("no patchy.json here")
    });
    expect(devAnswer({ exitCode: null, stdout: "", stderr: "" })).toMatchObject({
      code: "timeout"
    });
    expect(devAnswer({ exitCode: 1, stdout: "", stderr: "Segfault\n" })).toEqual({
      ok: false,
      code: "failed",
      message: "Segfault"
    });
  });
});

const database = Testing.layer().pipe(Layer.provideMerge(NodeCryptography.layer));
/** A side's keyring, as its runner keeps one: a fresh 32-byte key under the name `dev`. */
const keyring = () =>
  Redacted.make(
    `dev:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`
  );

it.layer(
  Layer.mergeAll(
    NodeFileSystem.layer,
    NodePath.layer,
    Users.layer.pipe(Layer.provideMerge(database)),
    CredentialKeys.layerFromKeys(keyring()).pipe(Layer.provide(NodeCryptography.layer))
  )
)("a run's identities", (it) => {
  /** A run's company's model roles, each with its provider and the provider's sealed key. */
  const rolesOf = (run: string) =>
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{
        readonly handle: string;
        readonly kind: string;
        readonly model: string;
        readonly companyId: string;
        readonly providerId: string;
        readonly provider: CredentialKeys.Identity["integration"];
        readonly credentials: string;
        readonly keyId: string;
      }>`SELECT role.handle, mapped.kind, mapped.model, provider.company_id AS "companyId",
          provider.id AS "providerId", provider.integration AS provider, provider.credentials,
          provider.key_id AS "keyId"
        FROM connections role
        JOIN model_roles mapped ON mapped.connection_id = role.id
        JOIN connections provider ON provider.id = mapped.provider_id
        WHERE role.company_id = ${`cmp_env_${runHandle("larkspur", run)}`}
          AND role.integration = 'models'
        ORDER BY role.handle`
    );
  /** A side that gives its runs model roles, sealing with this block's keyring. */
  const seeding = Effect.map(Effect.context<CredentialKeys.CredentialKeys>(), (keys) => ({ keys }));

  it.effect(
    "gives each run's company the scenario's model roles, on providers with invented keys sealed by its side's keys",
    () =>
      Effect.gen(function* () {
        const { scenario } = yield* loadScenario(repo, "model-roles");
        const keys = yield* CredentialKeys.CredentialKeys;
        const side = yield* seeding;
        for (const run of ["mdls01", "mdls02"]) {
          yield* seedRun(scenario, run);
          yield* seedRunModels(scenario, run, side);
        }
        const first = yield* rolesOf("mdls01");
        const second = yield* rolesOf("mdls02");
        for (const roles of [first, second])
          expect(
            roles.map(({ handle, kind, model, provider }) => [handle, kind, model, provider])
          ).toEqual([
            ["triage", "decision", "gpt-6-luna", "openai"],
            ["writer", "text", "claude-haiku-5-5", "anthropic"]
          ]);
        // Each run's providers are its own company's, and none is another run's.
        expect(
          first.every((role) => role.companyId === `cmp_env_${runHandle("larkspur", "mdls01")}`)
        ).toBe(true);
        const firstProviders = new Set(first.map((role) => role.providerId));
        expect(second.filter((role) => firstProviders.has(role.providerId))).toEqual([]);
        // A side's own keys open each provider's key, an invented one no provider would take: the
        // side's instance sends every model call to its loopback fake (`devModels.test.ts`).
        const opened: Array<string> = [];
        for (const role of first) {
          const key = yield* keys.decrypt(
            { companyId: role.companyId, id: role.providerId, integration: role.provider },
            { credentials: role.credentials, keyId: role.keyId }
          );
          expect(Redacted.value(key)).toMatch(/^sk-dev-/);
          opened.push(keyMark(Redacted.value(key)));
        }
        // The run's key marks are those keys' as the fake marks what it receives, and another run's differ.
        expect([...(yield* runKeyMarks(scenario, "mdls01"))].sort()).toEqual([...opened].sort());
        expect(
          (yield* runKeyMarks(scenario, "mdls02")).filter((mark) => opened.includes(mark))
        ).toEqual([]);
        // Seeding a run again changes nothing: no new provider, no new key.
        yield* seedRunModels(scenario, "mdls01", side);
        expect(yield* rolesOf("mdls01")).toEqual(first);
      })
  );

  it.effect("seeds no roles where the side gives no keys, nor for a scenario without them", () =>
    Effect.gen(function* () {
      const { scenario } = yield* loadScenario(repo, "model-roles");
      yield* seedRun(scenario, "mdls03");
      yield* seedRunModels(scenario, "mdls03", { none: "the base side has Models off" });
      expect(yield* rolesOf("mdls03")).toEqual([]);
      const { scenario: team } = yield* loadScenario(repo, "team");
      yield* seedRunModels(team, "mdls04", yield* seeding);
    })
  );

  it.effect("doesn't start a run whose publisher doesn't see its scenario's roles connected", () =>
    Effect.gen(function* () {
      const { scenario } = yield* loadScenario(repo, "model-roles");
      const listed = (...connected: ReadonlyArray<string>) =>
        line({
          connections: ["triage", "writer"].map((handle) => ({
            integration: "models",
            handle,
            status: connected.includes(handle) ? "connected" : "disconnected"
          }))
        });
      expect(rolesMissing(scenario, listed("triage", "writer"))).toBeNull();
      expect(rolesMissing(scenario, listed("triage"))).toBe(
        "The run's publisher didn't see models/writer connected."
      );
      expect(rolesMissing(scenario, null)).toBe(
        "The run's publisher couldn't list its connections."
      );
      const { scenario: team } = yield* loadScenario(repo, "team");
      expect(rolesMissing(team, null)).toBeNull();
    })
  );

  it.effect(
    "reads a run's model calls from the journal and the check's requests from the fake's own record, since a check began",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { scenario } = yield* loadScenario(repo, "model-roles");
        const run = yield* seedRun(scenario, "mdls06");
        yield* seedRunModels(scenario, "mdls06", yield* seeding);
        const companyId = `cmp_env_${run.company.handle}`;
        const [triage] = yield* sql<{ readonly id: string }>`SELECT id FROM connections
          WHERE company_id = ${companyId} AND integration = 'models' AND handle = 'triage'`;
        const ben = run.people.find((person) => person.key === "ben")!.id;
        const since = DateTime.nowUnsafe();
        const at = (seconds: number) => DateTime.toDateUtc(DateTime.add(since, { seconds }));
        // Two published handler calls, one per row: the refused row's relayed its refusal, which
        // the runtime journals as `failure` with the refusal's code.
        for (const [id, outcome, code] of [
          ["inv_mdls06_a", "success", null],
          ["inv_mdls06_b", "failure", "source_rate_limited"]
        ] as const)
          yield* sql`INSERT INTO runtime_invocations (id, company_id, patch_id, version_id, handler,
              kind, initiating_viewer_id, effective_principal, outcome, outcome_code, correlation_id,
              started_at, deadline, settled_at, duration_ms, args_bytes)
            VALUES (${id}, ${companyId}, 'pat_x', 'ver_x', 'triageAll', 'action', ${ben}, ${ben},
              ${outcome}, ${code}, ${`corr_${id}`}, ${at(1)}, ${at(31)}, ${at(2)}, 1000, 2)`;
        let calls = 0;
        const call = (row: {
          readonly at: Date;
          readonly company?: string;
          readonly op?: string;
          readonly outcome?: string;
          readonly code?: string;
          readonly invocation?: string;
          readonly machine?: true;
        }) => {
          calls += 1;
          return sql`INSERT INTO runtime_calls (id, at, company_id, credential_kind, op,
              connection_id, outcome, outcome_code, duration_ms, correlation_id,
              effective_principal, invocation_id, machine_id, machine_name)
            VALUES (${`call_mdls06_${calls}`}, ${row.at}, ${row.company ?? companyId},
              ${row.machine ? "machine" : "session"}, ${row.op ?? "models.decide"}, ${triage!.id},
              ${row.outcome ?? "success"}, ${row.code ?? null}, 100, ${`corr_mdls06_${calls}`},
              ${ben}, ${row.invocation ?? null}, ${row.machine ? "mch_x" : null},
              ${row.machine ? "laptop" : null})`;
        };
        yield* call({ at: at(-60), machine: true }); // before the check began
        yield* call({ at: at(1), company: "cmp_env_someone_else" });
        yield* call({ at: at(1), op: "postgres.query" });
        yield* call({ at: at(1), machine: true });
        yield* call({ at: at(2), invocation: "inv_mdls06_a" });
        yield* call({
          at: at(3),
          invocation: "inv_mdls06_b",
          outcome: "failure",
          code: "source_rate_limited"
        });
        // The fake's own record: the run's requests (its key's mark) carrying one of the check's
        // tags from its start are served; another tag's, an untagged one's and an earlier one's
        // aren't, though each of the run's from then counts against the journal; another run's
        // never counts at all.
        const from = DateTime.toEpochMillis(since);
        const entry = (fields: Record<string, unknown>) =>
          line({
            at: from + 1_000,
            path: "/v1/decisions",
            mode: "",
            status: 200,
            key: "0a1b2c3d",
            ...fields
          });
        const answered = {
          answers: { team: "billing", urgency: "low" },
          offered: { team: ["billing", "technical"], urgency: ["low", "high"] }
        };
        const recordOf = (supervisor: number) =>
          [
            line({ supervisor, url: "http://127.0.0.1:40123" }),
            entry({ tag: "mdls06a", at: from - 60_000, ...answered }),
            entry({ tag: "someone-else", ...answered }),
            entry({}),
            entry({ tag: "mdls06a", ...answered }),
            entry({ tag: "mdls06b", mode: "rate", status: 429 }),
            entry({ tag: "mdls06a", key: "ffffffff", ...answered }),
            entry({ tag: "mdls06b", key: "ffffffff", mode: "rate", status: 429 }),
            '{"at": 1, "path": "/v1/decisi'
          ].join("\n");
        const clone = yield* fs.makeTempDirectoryScoped();
        const plan = yield* computePlan(clone, () => Effect.succeed(true));
        yield* writePlan({ ...plan, pids: { supervisor: 2 } });
        const record = path.join(plan.stateDir, "models.jsonl");
        yield* fs.writeFileString(record, recordOf(2));

        const { records, counts } = yield* modelRecords(
          clone,
          companyId,
          since,
          ["mdls06a", "mdls06b"],
          ["0a1b2c3d"]
        );
        expect(
          records.journal.map(({ role, call, via, outcome, code, invocation }) => [
            role,
            call,
            via,
            outcome,
            code,
            invocation?.id ?? null,
            invocation?.outcome ?? null
          ])
        ).toEqual([
          ["triage", "decide", "dev", "success", null, null, null],
          ["triage", "decide", "published", "success", null, "inv_mdls06_a", "success"],
          [
            "triage",
            "decide",
            "published",
            "failure",
            "source_rate_limited",
            "inv_mdls06_b",
            "failure"
          ]
        ]);
        expect(records.journal[2]!.invocation).toMatchObject({
          handler: "triageAll",
          viewer: ben,
          code: "source_rate_limited",
          startedAt: at(1).toISOString()
        });
        expect(records.served).toEqual([
          { tag: "mdls06a", kind: "decision", status: 200, mode: "", ...answered },
          { tag: "mdls06b", kind: "decision", status: 429, mode: "rate", answers: {}, offered: {} }
        ]);
        expect(counts).toEqual({
          journalAnswered: 2,
          journalRefused: 1,
          fakeAnswered: 3,
          fakeRefused: 1
        });
        // A record an earlier supervisor started speaks for none of this one's requests.
        yield* fs.writeFileString(record, recordOf(1));
        const stale = yield* Effect.flip(
          modelRecords(clone, companyId, since, ["mdls06a"], ["0a1b2c3d"])
        );
        expect(stale._tag).toBe("FakeRecordUnreadable");
      }).pipe(Effect.scoped)
  );

  it.effect("sets a create task on model-roles up with its roles, and stages it cleanly", () =>
    Effect.gen(function* () {
      const { scenario, dir } = yield* loadScenario(repo, "model-roles");
      const task = { ...cheers, scenario: "model-roles" };
      const identities = yield* seedRun(scenario, "mdls05");
      yield* seedRunModels(scenario, "mdls05", yield* seeding);
      const staged = yield* stage({
        task,
        scenario,
        scenarioDir: dir,
        spec: {
          home: "/nonexistent",
          network: { sockets: "/s", instancePort: 1, bridge: "/b.mjs", node: "/n" }
        },
        identities,
        door: { apiUrl: "http://127.0.0.1:1", key: "unused" }
      });
      expect(staged).toEqual([]);
      expect((yield* rolesOf("mdls05")).map((role) => role.handle)).toEqual(["triage", "writer"]);
    }).pipe(Effect.provide(NodeServices.layer))
  );

  it.effect(
    "namespaces every company and email, so two runs of one scenario seed side by side",
    () =>
      Effect.gen(function* () {
        const users = yield* Users.Users;
        const { scenario } = yield* loadScenario(repo, "guests");
        const first = yield* seedRun(scenario, "aaaaa1");
        const second = yield* seedRun(scenario, "bbbbb2");
        expect(first.company.handle).toBe("harbor-aaaaa1");
        expect(second.publisher.email).toMatch(/^[^@+]+\+bbbbb2@/);
        expect(first.token).not.toBe(second.token);
        const jo = namespaceScenario(scenario, "aaaaa1").people.find(
          (person) => person.key === "jo"
        )!;
        expect(jo.company).toBe(runHandle("pine", "aaaaa1"));
        expect(
          (yield* users.list("cmp_env_harbor-aaaaa1")).map((user) => user.name).sort()
        ).toEqual(
          scenario.people
            .filter((person) => person.company === undefined)
            .map((person) => person.name)
            .sort()
        );

        yield* retireRun(scenario, "aaaaa1");
        const retired = yield* users.findByEmail(first.publisher.email);
        expect(retired?.deactivatedAt).not.toBeNull();
        expect((yield* users.findByEmail(second.publisher.email))?.deactivatedAt).toBeFalsy();
      })
  );

  it.effect(
    "starts every run's people past the terms prompt, as its checks open pages as them",
    () =>
      Effect.gen(function* () {
        const users = yield* Users.Users;
        const { scenario } = yield* loadScenario(repo, "team");
        expect(scenario.people.some((person) => person.termsPending === true)).toBe(true);
        const run = yield* seedRun(scenario, "ccccc3");
        for (const person of run.people)
          expect(
            yield* users.hasAcceptedTerms({ userId: person.id, revisions: Terms.current })
          ).toBe(true);
      })
  );

  it.effect("keeps a long handle within a handle's 32 characters", () =>
    Effect.sync(() => {
      const handle = runHandle("a-company-with-a-very-long-handle", "zz9zz9");
      expect(handle.length).toBeLessThanOrEqual(32);
      expect(handle).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
    })
  );
});

it.layer(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeCryptography.layer))(
  "a side's model roles",
  (it) => {
    /**
     * A side's clone as its runner leaves it: a plan whose running supervisor is `supervisor`, and
     * whichever of `files` its state has.
     */
    const sideClone = (
      files: { readonly "dev.env"?: string; readonly "models.jsonl"?: string },
      supervisor = 1
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const clone = yield* fs.makeTempDirectoryScoped();
        const plan = yield* computePlan(clone, () => Effect.succeed(true));
        yield* writePlan({ ...plan, pids: { supervisor } });
        for (const [name, text] of Object.entries(files))
          yield* fs.writeFileString(path.join(plan.stateDir, name), text);
        return { clone, stateDir: plan.stateDir };
      });
    const ring = keyring();
    const keysFile = `PATCHY_CREDENTIAL_KEYS=${Redacted.value(ring)}\n`;
    /** The fake's record as the supervisor `pid` starts it, listening at `url`. */
    const fakeRecordOf = (url: string, pid = 1) => `${line({ supervisor: pid, url })}\n`;

    it.effect("read their keys once from the side's state, and never make them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { clone, stateDir } = yield* sideClone({});
        const missing = yield* Effect.flip(sideKeys(clone));
        expect(missing._tag).toBe("SideKeysMissing");
        expect(yield* fs.exists(path.join(stateDir, "dev.env"))).toBe(false);
        yield* fs.writeFileString(path.join(stateDir, "dev.env"), keysFile);
        const identity = {
          companyId: "cmp_env_larkspur",
          id: "conn_env_larkspur_openai_main",
          integration: "openai"
        } as const;
        const sealed = yield* Effect.flatMap(CredentialKeys.CredentialKeys, (keys) =>
          keys.encrypt(identity, Redacted.make("sk-dev-check"))
        ).pipe(Effect.provideContext(yield* sideKeys(clone)));
        // The side's instance, holding the same keyring, opens what the eval sealed.
        const opened = yield* Effect.flatMap(CredentialKeys.CredentialKeys, (keys) =>
          keys.decrypt(identity, sealed)
        ).pipe(Effect.provide(CredentialKeys.layerFromKeys(ring)));
        expect(Redacted.value(opened)).toBe("sk-dev-check");
      }).pipe(Effect.scoped)
    );

    it.effect(
      "go only where the running supervisor's own fake record says it listens on loopback",
      () =>
        Effect.gen(function* () {
          for (const [record, found] of [
            [fakeRecordOf("http://127.0.0.1:40123"), Option.some("http://127.0.0.1:40123")],
            [fakeRecordOf("http://127.0.0.1:40123/v1"), Option.some("http://127.0.0.1:40123")],
            [fakeRecordOf("https://api.openai.com"), Option.none()],
            // A record an earlier supervisor started doesn't speak for this one.
            [fakeRecordOf("http://127.0.0.1:40123", 2), Option.none()],
            ["fake model provider http://127.0.0.1:40123\n", Option.none()]
          ] as const) {
            const { clone } = yield* sideClone({ "models.jsonl": record });
            expect(yield* sideFake(clone)).toEqual(found);
          }
          // A runner from before the record, or whose instance had the live providers, keeps none.
          const { clone } = yield* sideClone({});
          expect(yield* sideFake(clone)).toEqual(Option.none());
        }).pipe(Effect.scoped)
    );

    it.effect(
      "give keys only to a side with Models on whose model calls go to its loopback fake",
      () =>
        Effect.gen(function* () {
          const wired = yield* sideClone({
            "dev.env": keysFile,
            "models.jsonl": fakeRecordOf("http://127.0.0.1:40123")
          });
          expect("keys" in (yield* sideModels("head", wired.clone, true))).toBe(true);
          expect(yield* sideModels("base", wired.clone, false)).toEqual({
            none: "the base side has Models off"
          });
          const live = yield* sideClone({ "dev.env": keysFile });
          expect(yield* sideModels("base", live.clone, true)).toEqual({
            none: "the base side's model calls don't go to a loopback fake"
          });
        }).pipe(Effect.scoped)
    );
  }
);
