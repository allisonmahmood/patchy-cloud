// @effect-diagnostics nodeBuiltinImport:off -- Real filesystem permissions exercise cleanup after child reaping.
import { createHash } from "node:crypto";
import { chmod, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { registry } from "@patchy/limits/registry";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Scope from "effect/Scope";
import * as Engine from "./engine.js";
import { processRssBytes } from "@patchy/limits/deployment-config";
import { heapHeadroomBytes, oldSpaceCapMiB, sampleProcess, startWorkerd } from "./process.js";

it.live.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "reaps a child and releases its scope when temporary-directory removal is denied",
  () =>
    Effect.gen(function* () {
      const childScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(childScope, Exit.void));
      const child = yield* startWorkerd().pipe(Effect.provideService(Scope.Scope, childScope));
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await chmod(child.directory, 0o700);
          await rm(child.directory, { recursive: true, force: true });
        })
      );
      const pid = child.child.pid!;
      expect((yield* sampleProcess(pid))!.rssBytes).toBeGreaterThan(0);
      yield* Effect.promise(() => chmod(child.directory, 0o500));
      const closed = yield* Scope.close(childScope, Exit.void).pipe(Effect.exit);
      expect(closed._tag).toBe("Success");
      expect(child.child.signalCode).toBe("SIGKILL");
      expect(yield* sampleProcess(pid)).toBeUndefined();
      expect(() => process.kill(pid, 0)).toThrow();
    }).pipe(Effect.scoped),
  15_000
);

// The server's environment holds its database URL and credential keys; a child gets none of it.
// workerd may re-execute itself with a glibc tunable of its own (`glibc.pthread.rseq=0`).
it.live.skipIf(process.platform !== "linux")(
  "starts workerd with none of the server's environment",
  () =>
    Effect.gen(function* () {
      const child = yield* startWorkerd();
      const environ = (pid: number | "self") =>
        Effect.promise(async () =>
          (await readFile(`/proc/${pid}/environ`)).toString("latin1").split("\0").filter(Boolean)
        );
      expect((yield* environ("self")).length).toBeGreaterThan(0);
      const entries = yield* environ(child.child.pid!);
      expect(entries.filter((entry) => !entry.startsWith("GLIBC_TUNABLES="))).toEqual([]);
    }).pipe(Effect.scoped)
);

it.live.each([
  "file:///private/credential",
  "http://user:secret@127.0.0.1/callback",
  "http://127.0.0.1/callback#secret"
])("rejects unsupported callback authority without fabricating a cause: %s", (callbackUrl) =>
  Effect.gen(function* () {
    const result = yield* startWorkerd({ callbackUrls: [callbackUrl] }).pipe(
      Effect.scoped,
      Effect.result
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkerdError", stage: "config", reason: "invalid_callback_url" }
    });
    if (result._tag === "Failure") {
      expect(result.failure.cause).toBeUndefined();
      expect(result.failure.message).not.toContain(callbackUrl);
      expect(result.failure.message).not.toContain("secret");
    }
  })
);

it.live("preserves the native cause of a malformed callback URL", () =>
  Effect.gen(function* () {
    const result = yield* startWorkerd({ callbackUrls: ["not a URL"] }).pipe(
      Effect.scoped,
      Effect.result
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkerdError", stage: "config", reason: "invalid_callback_url" }
    });
    if (result._tag === "Failure") expect(result.failure.cause).toBeInstanceOf(TypeError);
  })
);

it("caps V8's old generation below the RSS kill at every limit a deployment can set", () => {
  const MiB = 1024 ** 2;
  expect(oldSpaceCapMiB(registry["execution.process.rss"].default)).toBe(320);
  expect(processRssBytes.minimum).toBe(heapHeadroomBytes + 64 * MiB);
  for (let limit = processRssBytes.minimum; limit <= processRssBytes.maximum; limit += MiB) {
    expect(Number.isSafeInteger(oldSpaceCapMiB(limit))).toBe(true);
    expect(oldSpaceCapMiB(limit) * MiB + heapHeadroomBytes).toBeLessThanOrEqual(limit);
  }
  // Outside the range, as tests pass the supervisor, the nearest end's cap.
  expect(oldSpaceCapMiB(1)).toBe(64);
  expect(oldSpaceCapMiB(1e30)).toBe(1856);
});

it.live("starts workerd under the cap its RSS limit gives, with structured logging", () =>
  Effect.gen(function* () {
    const child = yield* startWorkerd({ rssLimitBytes: 768 * 1024 ** 2 });
    expect(child.oldSpaceMiB).toBe(576);
    const written = yield* Effect.promise(() =>
      readFile(join(child.directory, "config.capnp"), "utf8")
    );
    expect(written).toContain('v8Flags = ["--max-old-space-size=576"]');
    expect(written).toContain("logging = (structuredLogging = true)");
    // A limit no deployment can set still renders a decimal flag.
    const huge = yield* startWorkerd({ rssLimitBytes: 1e30 });
    expect(
      yield* Effect.promise(() => readFile(join(huge.directory, "config.capnp"), "utf8"))
    ).toContain('v8Flags = ["--max-old-space-size=1856"]');
  }).pipe(Effect.scoped)
);

it.live("doesn't take V8's out-of-heap banner from a guest's console for heap exhaustion", () =>
  Effect.gen(function* () {
    // Structured logging sends console output to stdout, which nothing reads; only workerd and V8
    // write stderr.
    const source = `export default { async fetch(request) {
      const input = await request.json();
      console.error("<--- Last few GCs --->");
      console.log("<--- Last few GCs --->");
      if (input.type === "describe") return Response.json({ ok: true, handlers: {} });
      return Response.json({ ok: true, value: null });
    }};`;
    const childScope = yield* Scope.make();
    const child = yield* startWorkerd().pipe(Effect.provideService(Scope.Scope, childScope));
    const engine = yield* Engine.make({ url: child.url });
    yield* engine.bind({
      companyId: "com_test",
      patchId: "pat_test",
      versionId: "ver_test",
      sha256: createHash("sha256").update(source).digest("hex"),
      bundle: source
    });
    yield* Scope.close(childScope, Exit.void);
    expect(yield* Effect.promise(child.heapExhausted)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
);

it.live(
  "reads V8 running out of heap from the process's own stderr",
  () =>
    Effect.gen(function* () {
      const source = `const held = [];
    export default { async fetch(request) {
      const input = await request.json();
      if (input.type === "describe") return Response.json({ ok: true, handlers: {} });
      while (true) {
        const rows = new Array(10000);
        for (let j = 0; j < 10000; j++) rows[j] = { j };
        held.push(rows);
      }
    }};`;
      const callbackUrl = "http://127.0.0.1:1/callback";
      const child = yield* startWorkerd({
        callbackUrls: [callbackUrl],
        rssLimitBytes: 256 * 1024 ** 2
      });
      const engine = yield* Engine.make({ url: child.url });
      const { binding } = yield* engine.bind({
        companyId: "com_test",
        patchId: "pat_test",
        versionId: "ver_test",
        sha256: createHash("sha256").update(source).digest("hex"),
        bundle: source
      });
      yield* engine
        .invoke({
          wire: 1,
          binding,
          invocationId: "inv_heap",
          attemptId: "attempt_one",
          processGeneration: 0,
          deadline: Date.now() + 30_000,
          handler: "heap.grow",
          args: {},
          viewer: {
            user: { id: "usr_test", name: "Reader", email: "reader@example.test" },
            company: { id: "com_test", name: "Example", handle: "example" },
            admin: false
          },
          callback: { url: callbackUrl, capability: "unused" }
        })
        .pipe(Effect.ignore);
      expect(yield* Effect.promise(child.heapExhausted)).toBe(true);
      expect(child.child.exitCode).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  20_000
);
