/**
 * A client that leaves partway through a request body, on the server booted whole over the
 * listener production serves on: `node:http`'s server through Effect's `NodeHttpServer`, one for
 * each case so every event a case reads is its own. A body read from `request.stream` takes its
 * own listener off the request as the client leaves; Bun, having counted that listener just
 * before, emits the request's `aborted` error anyway, and an error nothing hears throws out of the
 * process. Effect's adapter keeps a listener for every request's `error`, so nothing is thrown;
 * before Effect 4.1.5 it kept none, and this took the server down. Under Node nothing is thrown
 * with or without that listener, so only the Bun run, `test (bun)`, can fail here: it does if a
 * dependency bump drops it.
 * The text parser's case passed even then. Each case waits for the server's reader to have the
 * body's first byte, leaves, and asks the same route again: the server answers, nothing reached
 * the process uncaught, and the request that was left is recorded as interrupted, having run no
 * operation and counted no byte past its first.
 */
import { createServer, type IncomingMessage } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServer from "effect/http/HttpServer";
import * as WideEvents from "@patchy/analytics/wide-events";
import { DEV_SEED } from "@patchy/auth/seed";
import { leftUpload, type LeftFraming } from "../../../test/socket.js";
import { send, server } from "./test/server.js";

/** Every line written to stdout, in order. */
class Lines extends Context.Service<Lines, Queue.Queue<string>>()("test/ClientLeaves/Lines") {}

/** Settles once a request on this case's server has handed its body's first chunk to a reader. */
class FirstChunk extends Context.Service<FirstChunk, Promise<void>>()(
  "test/ClientLeaves/FirstChunk"
) {}

/** Stdout as the server writes it, so the test reads the events CloudWatch would. */
const stdout = Layer.effectContext(
  Effect.gen(function* () {
    const lines = yield* Queue.unbounded<string>();
    const console = yield* Console.Console;
    return Context.make(Lines, lines).pipe(
      Context.add(Console.Console, {
        ...console,
        log: (...args: ReadonlyArray<unknown>) => {
          Queue.offerUnsafe(lines, String(args[0]));
        }
      })
    );
  })
);

/**
 * The whole server on production's listener, `node:http`'s server as `launch.ts` makes it, and a
 * client pointed at it as `NodeHttpServer.layerTest` points one, with the server's requests
 * watched. A request emits `data` for each chunk it hands any reader, flowing or not, so the watch
 * wraps `emit` rather than listening, which would start the body flowing. It watches what both
 * `request` and `checkContinue` hand over.
 */
const watched = Layer.unwrap(
  Effect.sync(() => {
    const read = Promise.withResolvers<void>();
    const watch = (request: IncomingMessage) => {
      const emit = request.emit;
      request.emit = function (
        this: IncomingMessage,
        event: string | symbol,
        ...args: Array<unknown>
      ) {
        if (event === "data") read.resolve();
        return emit.call(this, event, ...args);
      };
    };
    const listener = HttpServer.layerTestClient.pipe(
      Layer.provide(
        Layer.fresh(FetchHttpClient.layer).pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false }))
        )
      ),
      Layer.provideMerge(
        NodeHttpServer.layer(() => createServer().on("request", watch).on("checkContinue", watch), {
          port: 0,
          host: "127.0.0.1"
        })
      )
    );
    return server({}, undefined, undefined, undefined, listener).pipe(
      Layer.provideMerge(Layer.succeed(FirstChunk, read.promise)),
      Layer.provideMerge(stdout)
    );
  })
);

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(WideEvents.WideEvent));

/** This case's interrupted request event, waited for up to five seconds of real time. */
const interrupted = Effect.gen(function* () {
  const lines = yield* Lines;
  while (true) {
    const event = decodeEvent(yield* Queue.take(lines));
    if (
      Option.isSome(event) &&
      event.value.type === "request" &&
      event.value.outcome === "interrupted"
    )
      return event.value;
  }
}).pipe(Effect.timeout("5 seconds"), TestClock.withLive);

/**
 * What reached the process uncaught while `effect` ran: what ends a server. While this listener
 * is on, the error comes here and the case's own assertion is what fails.
 */
const uncaughtDuring = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const seen: Array<unknown> = [];
      const record = (error: unknown) => seen.push(error);
      process.on("uncaughtException", record);
      return { seen, record };
    }),
    ({ seen }) => Effect.map(effect, (result) => [result, seen] as const),
    ({ record }) => Effect.sync(() => process.off("uncaughtException", record))
  );

const call = "POST /api/runtime/call HTTP/1.1\nhost: 127.0.0.1\ncontent-type: application/json";
const callAgain = HttpClientRequest.post("/api/runtime/call").pipe(
  HttpClientRequest.bodyJsonUnsafe({})
);

/**
 * One case for each way a route reads its body: pulled from `request.stream` before the caller
 * is known (`/api/runtime/call`) and after a machine token is checked (dev reads), through a
 * stream combinator (`/api/runtime/subscriptions`), and through Effect's own parser
 * (`/oauth/token`, `request.text`). A request that expects `100 Continue` reaches the same
 * readers through the server's `checkContinue` event rather than `request`. `bytes` is what the
 * left request's event counts, where its reader counts.
 */
const cases: ReadonlyArray<{
  readonly reader: string;
  readonly head: string;
  readonly framing: LeftFraming;
  readonly again: HttpClientRequest.HttpClientRequest;
  readonly bytes: number | undefined;
}> = [
  {
    reader: "a pulled stream, before authentication",
    head: call,
    framing: "chunked",
    again: callAgain,
    bytes: 1
  },
  {
    reader: "a pulled stream, after the server's 100 Continue",
    head: call,
    framing: "continue",
    again: callAgain,
    bytes: 1
  },
  {
    reader: "a pulled stream, after a machine token",
    head: `POST /api/connections/dev-read HTTP/1.1\nhost: 127.0.0.1\ncontent-type: application/json\nauthorization: Bearer ${DEV_SEED.token}`,
    framing: "declared",
    again: HttpClientRequest.post("/api/connections/dev-read").pipe(
      HttpClientRequest.bearerToken(DEV_SEED.token),
      HttpClientRequest.bodyJsonUnsafe({})
    ),
    bytes: 1
  },
  {
    reader: "a stream run to its end, before authentication",
    head: "POST /api/runtime/subscriptions HTTP/1.1\nhost: 127.0.0.1\ncontent-type: application/json",
    framing: "chunked",
    again: HttpClientRequest.post("/api/runtime/subscriptions").pipe(
      HttpClientRequest.bodyJsonUnsafe({})
    ),
    bytes: undefined
  },
  {
    reader: "Effect's text parser, before authentication",
    head: "POST /oauth/token HTTP/1.1\nhost: 127.0.0.1\ncontent-type: application/x-www-form-urlencoded",
    framing: "chunked",
    again: HttpClientRequest.post("/oauth/token").pipe(
      HttpClientRequest.bodyText("grant_type=nothing", "application/x-www-form-urlencoded")
    ),
    bytes: undefined
  }
];

it.layer(watched, { buildPerTest: true })("a client that leaves mid-body", (it) => {
  for (const { reader, head, framing, again, bytes } of cases)
    it.effect(
      `ends the request it left, read by ${reader}, and the server answers the next`,
      () =>
        Effect.gen(function* () {
          const listener = yield* HttpServer.HttpServer;
          if (listener.address._tag === "UnixPathAddress")
            return assert.fail("Expected a TCP listener");
          const { port } = listener.address;
          const firstChunk = yield* FirstChunk;
          const [{ answer, left }, uncaught] = yield* uncaughtDuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => leftUpload(port, head, framing, firstChunk));
              const left = yield* interrupted;
              return { answer: yield* send(again), left };
            })
          );
          assert.deepStrictEqual(uncaught.map(String), []);
          assert.strictEqual(answer.status, 400);
          assert.deepStrictEqual(left.operations ?? [], []);
          assert.strictEqual(left.requestBytes, bytes);
        }),
      // The case's own server is built inside it, then each wait has five seconds of its own.
      30_000
    );
});
