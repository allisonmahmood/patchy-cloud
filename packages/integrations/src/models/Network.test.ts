import { assert, describe, it } from "@effect/vitest";
import { isPublicAddress } from "@patchy/core";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer as createTlsServer, type Server as TlsServer } from "node:https";
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer
} from "node:net";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import * as Fake from "./Fake.js";
import * as Network from "./Network.js";

/**
 * The pinned dial, as the spike set it out (#1500): a gateway on loopback under a made-up name,
 * with a certificate for that name only; an "elsewhere" listener that a followed redirect would
 * reach; a proxy listener that every proxy variable points at; and a stub resolver whose answers
 * each case sets. Nothing leaves the machine. Every case runs under Node and under Bun.
 */

const bun = process.versions.bun !== undefined;
const HOST = "gateway.example";
/** A name the gateway's certificate doesn't hold, resolving to the gateway all the same. */
const WRONG = "wrong.example";

/** Every proxy variable, upper and lower case, as Node, Bun and curl read them. */
const proxyVariables = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [
  name,
  name.toLowerCase()
]);

const started = <S extends TlsServer | NetServer>(server: S) =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () =>
        resume(Effect.succeed((server.address() as AddressInfo).port))
      );
    }),
    () =>
      Effect.callback<void>((resume) => {
        if ("closeAllConnections" in server) server.closeAllConnections();
        server.close(() => resume(Effect.void));
      })
  );

/** What reached each listener. */
interface Seen {
  connections: number;
  requests: Array<{ readonly sni: string; readonly host: string; readonly path: string }>;
  elsewhere: number;
  proxied: number;
  closed: number;
}

const setup = Effect.gen(function* () {
  const tls = yield* Fake.certificates(HOST);
  const seen: Seen = { connections: 0, requests: [], elsewhere: 0, proxied: 0, closed: 0 };
  const elsewhere = yield* started(
    createTlsServer(tls, (_req, res) => {
      seen.elsewhere++;
      res.end("stolen");
    })
  );
  const gatewayServer = createTlsServer(tls, (req, res) => {
    const path = req.url ?? "";
    seen.requests.push({
      sni: String((req.socket as TLSSocket).servername || ""),
      host: req.headers.host ?? "",
      path
    });
    const redirect = /^\/v1\/redirect\/(\d{3})$/.exec(path);
    if (redirect !== null) {
      // Back at the same name, on the "elsewhere" port: a client that followed would land there.
      res.writeHead(Number(redirect[1]), { location: `https://${HOST}:${elsewhere}/stolen` });
      return void res.end();
    }
    if (path === "/v1/hang") return void res.on("close", () => void seen.closed++);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  gatewayServer.on("secureConnection", () => void seen.connections++);
  const gateway = yield* started(gatewayServer);
  const proxy = yield* started(
    createNetServer((socket) => {
      seen.proxied++;
      socket.destroy();
    })
  );
  return { tls, seen, gateway, elsewhere, proxy };
});

type Setup = Effect.Success<typeof setup>;

/**
 * A network over a stub resolver: each name answers its next list in `answers`, the last one
 * again after that, and an unknown name doesn't resolve; every name asked is in `asked`. Public
 * addresses are admitted, and loopback for the gateway's names alone; every admitted address is
 * dialled at the gateway, with its CA trusted.
 */
const network = (
  made: Setup,
  answers: Readonly<Record<string, ReadonlyArray<ReadonlyArray<string>>>>,
  asked: Array<string>
) =>
  Layer.succeed(
    Network.Network,
    Network.Network.of({
      resolve: (host) =>
        Effect.suspend(() => {
          asked.push(host);
          const lists = Object.hasOwn(answers, host) ? answers[host]! : undefined;
          if (lists === undefined)
            return Effect.fail(new Network.LookupFailed({ host, reason: "ENOTFOUND" }));
          const times = asked.filter((name) => name === host).length;
          return Effect.succeed(lists[Math.min(times, lists.length) - 1]!);
        }),
      admits: (host, address) =>
        isPublicAddress(address) || (address === "127.0.0.1" && (host === HOST || host === WRONG)),
      destination: ({ address }) => ({ address, port: made.gateway }),
      ca: () => [made.tls.ca]
    })
  );

/** Every `code` on a failure, its causes and theirs, as Node and Bun name a TLS or socket failure. */
const codesOf = (value: unknown, seen = new Set<unknown>()): ReadonlyArray<string> => {
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  return [
    ...("code" in value && typeof value.code === "string" ? [value.code] : []),
    // Effect's errors and Node's keep `reason` and `cause` off enumeration.
    ...Object.getOwnPropertyNames(value).flatMap((name) => codesOf(Reflect.get(value, name), seen))
  ];
};

/** Why the dial refused, as its reason and host, from a failed exit; anything else as it is. */
const refusal = <A, E>(exit: Exit.Exit<A, E>) => {
  const error = Exit.isFailure(exit)
    ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    : undefined;
  return error instanceof Network.AddressRefused
    ? { reason: error.reason, ...(error.host === undefined ? {} : { host: error.host }) }
    : error;
};

/** One GET through the pinned dial to `path` under `address`, answering its status. */
const get = (address: string, path: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const admitted = yield* Network.admit(address);
      const client = yield* Network.client(admitted);
      const response = yield* client.execute(HttpClientRequest.get(`${admitted.base}${path}`));
      return response.status;
    })
  );

/** Every proxy variable pointed at the proxy listener for the effect, as they were after. */
const proxied = <A, E, R>(made: Setup, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = Object.fromEntries(
        [...proxyVariables, "NO_PROXY", "no_proxy"].map((name) => [name, process.env[name]])
      );
      for (const name of proxyVariables) process.env[name] = `http://127.0.0.1:${made.proxy}`;
      delete process.env.NO_PROXY;
      delete process.env.no_proxy;
      return before;
    }),
    () => effect,
    (before) =>
      Effect.sync(() => {
        for (const [name, value] of Object.entries(before))
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
      })
  );

describe("the pinned dial an OpenAI-compatible provider is reached through", () => {
  it.live(
    "dials the admitted address under the name typed, for TLS, its certificate and Host, past every proxy variable",
    () =>
      Effect.gen(function* () {
        const made = yield* setup;
        const asked: Array<string> = [];
        const status = yield* proxied(
          made,
          get(`https://${HOST}/v1`, "/ok").pipe(
            Effect.provide(network(made, { [HOST]: [["127.0.0.1"]] }, asked))
          )
        );
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(made.seen.requests, [
          { sni: HOST, host: `${HOST}:${made.gateway}`, path: "/v1/ok" }
        ]);
        assert.deepStrictEqual(asked, [HOST]);
        assert.strictEqual(made.seen.proxied, 0);
      }).pipe(Effect.scoped)
  );

  it.live("refuses a name the certificate doesn't hold, sending nothing", () =>
    Effect.gen(function* () {
      const made = yield* setup;
      const exit = yield* Effect.exit(
        get(`https://${WRONG}/v1`, "/ok").pipe(
          Effect.provide(network(made, { [WRONG]: [["127.0.0.1"]] }, []))
        )
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        codesOf(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined),
        "ERR_TLS_CERT_ALTNAME_INVALID"
      );
      assert.lengthOf(made.seen.requests, 0);
    }).pipe(Effect.scoped)
  );

  it.live("answers each redirect as its status, never following it", () =>
    Effect.gen(function* () {
      const made = yield* setup;
      for (const status of [301, 302, 303, 307, 308])
        assert.strictEqual(
          yield* proxied(
            made,
            get(`https://${HOST}/v1`, `/redirect/${status}`).pipe(
              Effect.provide(network(made, { [HOST]: [["127.0.0.1"]] }, []))
            )
          ),
          status
        );
      assert.strictEqual(made.seen.elsewhere, 0);
      assert.strictEqual(made.seen.proxied, 0);
    }).pipe(Effect.scoped)
  );

  it.live(
    "resolves once and connects to the address it admitted, though the name answers otherwise after",
    () =>
      Effect.gen(function* () {
        const made = yield* setup;
        const asked: Array<string> = [];
        // Loopback first, which the gateway's name may use here; then ::1, which nothing admits.
        const status = yield* get(`https://${HOST}/v1`, "/ok").pipe(
          Effect.provide(network(made, { [HOST]: [["127.0.0.1"], ["::1"]] }, asked))
        );
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(asked, [HOST]);
        assert.lengthOf(made.seen.requests, 1);
      }).pipe(Effect.scoped)
  );

  it.live(
    "refuses a name that resolves to an address that isn't public, or one such among several, before connecting",
    () =>
      Effect.gen(function* () {
        const made = yield* setup;
        const answers = {
          "intranet.example": [["10.0.0.5"]],
          "mixed.example": [["93.184.216.34", "10.0.0.5"]],
          "mapped.example": [["::ffff:10.0.0.5"]],
          "nat64.example": [["64:ff9b::a00:5"]],
          "metadata.example": [["169.254.169.254"]],
          "loopback.example": [["127.0.0.1"]]
        };
        for (const host of Object.keys(answers)) {
          const exit = yield* Effect.exit(
            get(`https://${host}/v1`, "/ok").pipe(Effect.provide(network(made, answers, [])))
          );
          assert.deepStrictEqual(refusal(exit), { reason: "private", host }, host);
        }
        // A name that resolves to nothing, refused as one.
        assert.deepStrictEqual(
          refusal(
            yield* Effect.exit(
              get("https://nowhere.example/v1", "/ok").pipe(Effect.provide(network(made, {}, [])))
            )
          ),
          { reason: "unresolved", host: "nowhere.example" }
        );
        assert.strictEqual(made.seen.connections, 0);
      }).pipe(Effect.scoped)
  );

  it.live(
    "refuses another port, plain http, an IP address or a user before resolving anything",
    () =>
      Effect.gen(function* () {
        const made = yield* setup;
        const asked: Array<string> = [];
        for (const address of [
          `https://${HOST}:8443/v1`,
          `http://${HOST}/v1`,
          "https://127.0.0.1/v1",
          "https://[::1]/v1",
          "https://2130706433/v1",
          `https://user:secret@${HOST}/v1`,
          `https://${HOST}/v1?key=1`
        ])
          assert.deepStrictEqual(
            refusal(
              yield* Effect.exit(
                get(address, "/ok").pipe(
                  Effect.provide(network(made, { [HOST]: [["127.0.0.1"]] }, asked))
                )
              )
            ),
            { reason: "form" },
            address
          );
        assert.deepStrictEqual(asked, []);
        assert.strictEqual(made.seen.connections, 0);
      }).pipe(Effect.scoped)
  );

  it.live("a cut-off closes the connection", () =>
    Effect.gen(function* () {
      const made = yield* setup;
      const cut = yield* get(`https://${HOST}/v1`, "/hang").pipe(
        Effect.provide(network(made, { [HOST]: [["127.0.0.1"]] }, [])),
        Effect.timeoutOrElse({
          duration: Duration.millis(300),
          orElse: () => Effect.succeed("cut")
        })
      );
      assert.strictEqual(cut, "cut");
      for (let waited = 0; made.seen.closed === 0 && waited < 50; waited++)
        yield* Effect.sleep(Duration.millis(20));
      assert.strictEqual(made.seen.closed, 1);
    }).pipe(Effect.scoped)
  );

  it.live(
    `a process started with every proxy variable${bun ? "" : " and NODE_USE_ENV_PROXY=1"} dials as the host does`,
    () =>
      Effect.gen(function* () {
        const made = yield* setup;
        const script = fileURLToPath(new URL("../test/modelsDial.ts", import.meta.url));
        const env: Record<string, string | undefined> = {
          ...process.env,
          ...Object.fromEntries(
            proxyVariables.map((name) => [name, `http://127.0.0.1:${made.proxy}`])
          ),
          NODE_USE_ENV_PROXY: "1",
          DIAL_GATEWAY: JSON.stringify({ host: HOST, port: made.gateway, ca: made.tls.ca })
        };
        delete env.NO_PROXY;
        delete env.no_proxy;
        const out = yield* Effect.callback<string>((resume) => {
          execFile(
            process.execPath,
            bun ? [script] : ["--import", "tsx", "--conditions=development", script],
            { env, timeout: 20_000 },
            (error, stdout, stderr) =>
              resume(
                error === null
                  ? Effect.succeed(stdout)
                  : Effect.die(new Error(stderr, { cause: error }))
              )
          );
        });
        assert.strictEqual(out.trim(), "status 200");
        assert.lengthOf(made.seen.requests, 1);
        assert.strictEqual(made.seen.proxied, 0);
      }).pipe(Effect.scoped),
    30_000
  );

  it.effect("is the one way this provider is dialled: one function builds its client", () =>
    Effect.sync(() => {
      const here = new URL("./", import.meta.url);
      const read = (name: string) => readFileSync(new URL(name, here), "utf8");
      const modules = readdirSync(here).filter(
        (name) => name.endsWith(".ts") && !name.endsWith(".test.ts")
      );
      // Only the dial makes a Node HTTP client, the one this provider's requests go through.
      assert.deepStrictEqual(
        modules.filter((name) => read(name).includes("NodeHttpClient")),
        ["Network.ts"]
      );
      // The adapter takes no HTTP client from its environment: every request it makes goes
      // through `Network.client`, for an address `Network.admit` admitted.
      const adapter = read("OpenAiCompatible.ts");
      assert.notInclude(adapter, "yield* HttpClient.HttpClient");
      assert.notInclude(adapter, "FetchHttpClient");
      assert.lengthOf(adapter.match(/Network\.client\(/g) ?? [], 2);
      assert.lengthOf(adapter.match(/= yield\* admit\(/g) ?? [], 2);
    })
  );
});
