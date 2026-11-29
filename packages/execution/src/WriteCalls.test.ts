// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalJsonInEffect:off -- real workerd children and callback sockets are the boundary under test.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, it } from "@effect/vitest";
import * as GuestProtocol from "@patchy/api/guest";
import * as Management from "@patchy/api/management";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Supervisor from "./supervisor.js";
import { watchedSlots } from "./test/slots.js";
import * as WorkerHttp from "./workerHttp.js";
import { NodeCryptography } from "@patchy/core";
import * as Engine from "./engine.js";
import { startWorkerd } from "./process.js";

/**
 * A guest that makes the calls it is told to, all at once, and answers with every reply; a call
 * with `file` carries that many bytes as a file body, as a raw callback can; `demo.serial` makes
 * them one after another. A relay lets the exact refusal propagate instead of returning it as
 * ordinary handler data.
 */
const source = `
export default { async fetch(request, env, ctx) {
  const input = await request.json();
  if (input.type === "describe") return Response.json({ ok: true, handlers: {} });
  const make = ({ file, ...call }) => ctx.props.callbacks.call(
    file === undefined
      ? call
      : { ...call, body: { bytes: new Uint8Array(file), contentType: "application/octet-stream" } }
  );
  const replies = [];
  if (input.handler === "demo.serial") for (const call of input.args.calls) replies.push(await make(call));
  else replies.push(...(await Promise.all(input.args.calls.map(make))));
  if (input.handler === "demo.relay") return Response.json(replies[0]);
  return Response.json({ ok: true, value: replies.map((reply) => JSON.parse(JSON.stringify(reply))) });
}};`;
const bundle = (versionId: string): GuestProtocol.Bundle => ({
  companyId: "com_writes",
  patchId: "pat_writes",
  versionId,
  sha256: createHash("sha256").update(source).digest("hex"),
  bundle: source
});
const write = () => ({
  op: "pidgeon.write",
  args: {
    connection: "support",
    operation: "messages.send",
    input: {
      to: ["customer@example.test"],
      subject: "Reply",
      text: "Hello",
      idempotencyKey: "draft-one"
    }
  }
});

/** A callback host that can settle a write and lose the response on its way back. */
const host = Effect.acquireRelease(
  Effect.promise(async () => {
    const seen: Array<{ readonly op: string; readonly marked: string | undefined }> = [];
    const held: ServerResponse[] = [];
    let holding = true;
    let lose = false;
    let huge = false;
    let distinct = 0;
    let failure: GuestProtocol.CallbackReply | undefined;
    const answer = (response: ServerResponse) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, value: "answered" }));
    };
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { op } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { op: string };
        const marked = request.headers["x-patchy-write-call"];
        seen.push({ op, marked: typeof marked === "string" ? marked : undefined });
        if (op !== "pidgeon.write") {
          response.setHeader("content-type", "application/json");
          return response.end(JSON.stringify({ ok: true, value: null }));
        }
        // Refusals of the host's own, each different, as many as asked.
        if (distinct > 0) {
          distinct--;
          response.setHeader("content-type", "application/json");
          return response.end(
            JSON.stringify({
              ok: false,
              source: "patchy",
              code: "access_denied",
              error: `Refused, ${distinct} to go.`,
              details: { applied: false }
            })
          );
        }
        // The reply is lost on its way back: the host acted, and the connection dropped.
        if (lose) return response.socket?.destroy();
        // A reply past what the proxy reads back, as no host of this release answers.
        if (huge) {
          response.setHeader("content-type", "application/json");
          return response.end(
            JSON.stringify({ ok: true, value: "x".repeat(GuestProtocol.callbackFileLimit.value) })
          );
        }
        if (failure !== undefined) {
          response.setHeader("content-type", "application/json");
          return response.end(JSON.stringify(failure));
        }
        if (holding) held.push(response);
        else answer(response);
      });
    });
    const ready = Promise.withResolvers<void>();
    server.once("error", ready.reject);
    server.listen(0, "127.0.0.1", ready.resolve);
    await ready.promise;
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No host address");
    return {
      server,
      url: `http://127.0.0.1:${address.port}/callback`,
      seen,
      held,
      /** Answers every held call and stops holding. */
      release: () => {
        holding = false;
        for (const response of held.splice(0)) answer(response);
      },
      loseReplies: () => {
        lose = true;
      },
      refuse: (reply: GuestProtocol.CallbackReply) => {
        failure = reply;
      },
      hugeReplies: () => {
        huge = true;
      },
      /** Refuses the next `count` writes, each in its own words. */
      refuseDistinct: (count: number) => {
        distinct = count;
      }
    };
  }),
  ({ server }) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
);
type Host = Effect.Success<typeof host>;

const invoke = (
  supervisor: Supervisor.Supervisor["Service"],
  bound: Management.BindReply,
  target: Host,
  invocationId: string,
  /** Each a callback the guest makes, its arguments any JSON, malformed ones included. */
  calls: ReadonlyArray<{
    readonly op: string;
    readonly args: GuestProtocol.Invoke["args"][string];
    readonly file?: number;
  }>,
  options: { readonly handler?: string } = {}
) => {
  if (bound.binding === undefined || bound.processGeneration === undefined)
    throw new Error("Missing loaded binding");
  return supervisor.invoke({
    bindingEpoch: bound.bindingEpoch,
    request: {
      wire: 1,
      binding: bound.binding,
      processGeneration: bound.processGeneration,
      invocationId,
      attemptId: "attempt_one",
      deadline: Date.now() + 20_000,
      handler: options.handler ?? "demo.calls",
      args: {
        calls: calls.map(({ op, args, file }): GuestProtocol.Invoke["args"][string] =>
          file === undefined ? { op, args } : { op, args, file }
        )
      },
      viewer: {
        user: { id: "usr_writes", name: "Reader", email: "reader@example.test" },
        company: { id: "com_writes", name: "Example", handle: "example" },
        admin: false
      },
      callback: { url: target.url, capability: "host-attempt-capability" }
    }
  });
};
const replies = (reply: GuestProtocol.InvokeReply) => {
  if (reply.outcome !== "returned" || !reply.reply.ok || !("value" in reply.reply))
    throw new Error(`The guest didn't answer: ${JSON.stringify(reply)}`);
  return reply.reply.value as ReadonlyArray<Record<string, unknown>>;
};
const until = Effect.fnUntraced(function* (ready: () => boolean) {
  for (let i = 0; i < 800; i++) {
    if (ready()) return;
    yield* Effect.sleep(10);
  }
  throw new Error("Never reached the expected state");
});
const make = (target: Host) =>
  Supervisor.make({
    callbackUrls: [target.url],
    operatingLimits: {
      "execution.residency.bytes": 8 * 1024 ** 3
    }
  });
const bindVersion = (supervisor: Supervisor.Supervisor["Service"], versionId: string) =>
  supervisor.bind({ companyId: "com_writes", bindingEpoch: 1, bundle: bundle(versionId) });

const layers = Layer.mergeAll(FetchHttpClient.layer, WorkerHttp.layer, NodeCryptography.layer);
const returned = (reply: GuestProtocol.InvokeReply) => {
  if (reply.outcome !== "returned") throw new Error("Guest did not return");
  return reply;
};

it.live(
  "stamps loader refusals before forwarding false and records the exact relay",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      const supervisor = yield* make(target);
      const loaded = yield* bindVersion(supervisor, "ver_unsent");
      const malformed = returned(
        yield* invoke(
          supervisor,
          loaded,
          target,
          "inv_malformed",
          [{ op: "pidgeon.write", args: "malformed" }],
          { handler: "demo.relay" }
        )
      );
      expect(malformed.reply).toEqual({
        ok: false,
        source: "patchy",
        code: "invalid_request",
        error: "Malformed callback.",
        details: { applied: false }
      });
      expect(malformed.refusals).toEqual([
        { failure: malformed.reply, status: 400, operation: "pidgeon.write" }
      ]);
      const oversized = returned(
        yield* invoke(supervisor, loaded, target, "inv_large", [
          { ...write(), file: GuestProtocol.callbackFileLimit.value + 1 }
        ])
      );
      expect(replies(oversized)[0]).toMatchObject({
        ok: false,
        code: "too_large",
        details: { applied: false }
      });
      expect(oversized.refusals).toEqual([
        { failure: replies(oversized)[0], status: 413, operation: "pidgeon.write" }
      ]);
      expect(target.seen).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  30_000
);

it.live(
  "forwards the write header and preserves the host's decided refusal and details",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      const refusal = {
        ok: false,
        source: "patchy",
        code: "access_denied",
        error: "Paused.",
        details: { reason: "connection_paused", applied: false }
      } as const;
      target.refuse(refusal);
      const supervisor = yield* make(target);
      const loaded = yield* bindVersion(supervisor, "ver_decided");
      const result = returned(
        yield* invoke(supervisor, loaded, target, "inv_decided", [write()], {
          handler: "demo.relay"
        })
      );
      expect(result.reply).toEqual(refusal);
      // The host remembers the refusal it stamped; the task keeps only its own.
      expect(result.refusals).toBeUndefined();
      expect(target.seen).toEqual([{ op: "pidgeon.write", marked: "pidgeon.write" }]);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  20_000
);

it.live(
  "records a supervisor-made unknown refusal after the callback host loses its reply",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      target.loseReplies();
      const supervisor = yield* make(target);
      const loaded = yield* bindVersion(supervisor, "ver_lost");
      const result = returned(
        yield* invoke(supervisor, loaded, target, "inv_lost", [write()], { handler: "demo.relay" })
      );
      expect(result.reply).toEqual({
        ok: false,
        source: "patchy",
        code: "source_unavailable",
        error: "The invocation callback could not complete.",
        details: { applied: "unknown" }
      });
      expect(result.refusals).toEqual([
        { failure: result.reply, status: 503, operation: "pidgeon.write" }
      ]);
      expect(target.seen).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  20_000
);

it.live(
  "stamps an unstamped host write failure unknown without losing its existing details",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      target.refuse({
        ok: false,
        source: "patchy",
        code: "access_denied",
        error: "Refused.",
        details: { reason: "provider", rowId: "row_one", knownOptions: ["a"] }
      });
      const supervisor = yield* make(target);
      const loaded = yield* bindVersion(supervisor, "ver_unstamped");
      const result = returned(
        yield* invoke(supervisor, loaded, target, "inv_unstamped", [write()], {
          handler: "demo.relay"
        })
      );
      expect(result.reply).toMatchObject({
        details: { applied: "unknown", reason: "provider", rowId: "row_one", knownOptions: ["a"] }
      });
      expect(result.refusals).toEqual([
        { failure: result.reply, status: 403, operation: "pidgeon.write" }
      ]);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  20_000
);

it.live(
  "stamps an oversized downstream write reply unknown after forwarding",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      target.hugeReplies();
      const supervisor = yield* make(target);
      const loaded = yield* bindVersion(supervisor, "ver_huge");
      const result = returned(
        yield* invoke(supervisor, loaded, target, "inv_huge", [write()], { handler: "demo.relay" })
      );
      expect(result.reply).toMatchObject({
        ok: false,
        code: "too_large",
        details: { applied: "unknown" }
      });
      expect(result.refusals).toEqual([
        { failure: result.reply, status: 413, operation: "pidgeon.write" }
      ]);
      expect(target.seen).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  20_000
);

it.live(
  "stamps a supervisor refusal before forwarding false when the binding changed during its wait",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      const watched = yield* watchedSlots(3);
      const supervisor = yield* make(target).pipe(
        Effect.provideService(Supervisor.FetchSlots, watched.slots)
      );
      const loaded = yield* bindVersion(supervisor, "ver_waiting");
      const holding = yield* invoke(supervisor, loaded, target, "inv_hold", [write()]).pipe(
        Effect.forkChild
      );
      yield* until(() => target.held.length === 1);
      const waiting = yield* invoke(supervisor, loaded, target, "inv_wait", [write()]).pipe(
        Effect.forkChild
      );
      yield* watched.asked(2);
      yield* supervisor.bind({ companyId: "com_writes", bindingEpoch: 2 });
      target.release();
      const result = returned(yield* Fiber.join(waiting));
      yield* Fiber.join(holding);
      expect(replies(result)[0]).toEqual({
        ok: false,
        source: "patchy",
        code: "access_denied",
        error: "The invocation callback has ended.",
        details: { applied: false }
      });
      expect(result.refusals).toEqual([
        { failure: replies(result)[0], status: 403, operation: "pidgeon.write" }
      ]);
      expect(target.seen).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  30_000
);

it.live(
  "records a loader-made unknown refusal when its direct callback loses the reply",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      target.loseReplies();
      const process = yield* startWorkerd({ callbackUrls: [target.url] });
      const engine = yield* Engine.make({ url: process.url });
      const { binding } = yield* engine.bind(bundle("ver_direct_lost"));
      const result = returned(
        yield* engine.invoke({
          wire: 1,
          binding,
          processGeneration: 1,
          invocationId: "inv_direct",
          attemptId: "attempt_one",
          deadline: Date.now() + 10_000,
          handler: "demo.relay",
          args: { calls: [write()] },
          viewer: {
            user: { id: "usr_writes", name: "Reader", email: "reader@example.test" },
            company: { id: "com_writes", name: "Example", handle: "example" },
            admin: false
          },
          callback: { url: target.url, capability: "host-attempt-capability" }
        })
      );
      expect(result.reply).toEqual({
        ok: false,
        source: "patchy",
        code: "source_unavailable",
        error: "The invocation callback could not complete.",
        details: { applied: "unknown" }
      });
      expect(result.refusals).toEqual([
        { failure: result.reply, status: 503, operation: "pidgeon.write" }
      ]);
      expect(target.seen).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  20_000
);

it.live(
  "keeps a loader-made refusal however many refusals the host gave before it",
  () =>
    Effect.gen(function* () {
      const target = yield* host;
      target.refuseDistinct(GuestProtocol.executionRefusalLimit);
      target.loseReplies();
      const process = yield* startWorkerd({ callbackUrls: [target.url] });
      const engine = yield* Engine.make({ url: process.url });
      const { binding } = yield* engine.bind(bundle("ver_crowded"));
      const result = returned(
        yield* engine.invoke({
          wire: 1,
          binding,
          processGeneration: 1,
          invocationId: "inv_crowded",
          attemptId: "attempt_one",
          deadline: Date.now() + 20_000,
          handler: "demo.serial",
          args: {
            calls: Array.from({ length: GuestProtocol.executionRefusalLimit + 1 }, write)
          },
          viewer: {
            user: { id: "usr_writes", name: "Reader", email: "reader@example.test" },
            company: { id: "com_writes", name: "Example", handle: "example" },
            admin: false
          },
          callback: { url: target.url, capability: "host-attempt-capability" }
        })
      );
      const lost = replies(result).at(-1);
      expect(lost).toEqual({
        ok: false,
        source: "patchy",
        code: "source_unavailable",
        error: "The invocation callback could not complete.",
        details: { applied: "unknown" }
      });
      expect(result.refusals).toEqual([{ failure: lost, status: 503, operation: "pidgeon.write" }]);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  30_000
);
