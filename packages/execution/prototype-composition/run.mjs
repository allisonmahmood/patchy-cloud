// THROWAWAY runtime experiment #1689. Explicit runner boundary; not a production service.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Engine from "../src/engine.ts";
import { startWorkerd } from "../src/process.ts";

const viewer = {
  user: { id: "usr_reader", name: "Synthetic reader", email: "reader@example.test" },
  company: { id: "com_demo", name: "Demo", handle: "demo" },
  admin: false
};
const state = { callsEnabled: true, sourceAccess: true, exposed: true, version: 1 };
const trace = [];
const pending = new Map();
let source, caller;
const json = (res, value) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(value));
};
const body = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString());
};
const fail = (code) => ({ ok: false, code });

async function bundle(file, version) {
  // A request-local bridge uses the existing loader callback channel. No guest fetch,
  // credentials, source implementation, or module-global invocation context in caller code.
  const contents = `
    import { createGuest } from "../../patchy/src/server.ts";
    import { modules } from "./${file}.mjs";
    export default { fetch(request, env, ctx) {
      const callPatch = async (patchId, handler, args) => (await ctx.props.callbacks.call({
        op: "prototype.patches.call", args: { patchId, handler, args }
      })).value;
      return createGuest(modules(${file === "source" ? version : "callPatch"})).fetch(request, env, ctx);
    }};`;
  const built = await build({
    stdin: { contents, resolveDir: import.meta.dirname, sourcefile: "prototype-entry.mjs" },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    conditions: ["development"],
    external: ["./executeConfig.js"]
  });
  const text = built.outputFiles[0].text;
  const sha256 = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  ).toString("hex");
  return {
    companyId: "com_demo",
    patchId: file === "source" ? "pat_shipping" : "pat_orders",
    versionId: `ver_${file}_${version}`,
    sha256,
    bundle: text
  };
}

const program = Effect.gen(function* () {
  let run;
  const server = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const server = createServer((req, res) => {
        void handle(req, res).catch((error) => {
          console.error(error);
          res.statusCode = 500;
          json(res, { error: "Prototype request failed; see terminal." });
        });
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server;
    }),
    (server) =>
      Effect.promise(
        () =>
          new Promise((resolve) => {
            server.closeAllConnections();
            server.close(resolve);
          })
      )
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  const callbackUrl = `${origin}/callback`;
  const sourceProcess = yield* startWorkerd({ callbackUrls: [callbackUrl] });
  const callerProcess = yield* startWorkerd({ callbackUrls: [callbackUrl] });
  source = yield* Engine.make({ url: sourceProcess.url });
  caller = yield* Engine.make({ url: callerProcess.url });
  const sourceVersions = [];
  for (const version of [1, 2])
    sourceVersions.push(
      (yield* source.bind(yield* Effect.promise(() => bundle("source", version)))).binding
    );
  const callerBinding = (yield* caller.bind(yield* Effect.promise(() => bundle("caller", 1))))
    .binding;
  const processes = { source: sourceProcess.child.pid, caller: callerProcess.child.pid };
  const invoke = async (
    engine,
    binding,
    handler,
    args,
    deadline = Date.now() + 10000,
    depth = 0
  ) => {
    const id = crypto.randomUUID();
    const capability = crypto.randomUUID();
    pending.set(capability, { viewer, depth, deadline });
    trace.push({
      event: "invoke",
      patch: binding.patchId,
      version: binding.versionId,
      handler,
      args,
      viewer: viewer.user.id,
      depth
    });
    try {
      const reply = await Effect.runPromise(
        engine.invoke({
          wire: 1,
          binding,
          invocationId: id,
          attemptId: id,
          processGeneration: 1,
          deadline,
          handler,
          args,
          viewer,
          callback: { url: callbackUrl, capability }
        })
      );
      trace.push({ event: "reply", patch: binding.patchId, reply });
      return reply.outcome === "returned" ? reply.reply : fail(reply.outcome);
    } finally {
      pending.delete(capability);
    }
  };
  const snapshot = () => ({
    ...state,
    processes,
    source: sourceVersions[state.version - 1],
    caller: callerBinding,
    viewer,
    trace
  });
  async function handle(req, res) {
    if (req.url === "/callback") {
      const admitted = pending.get(req.headers.authorization?.replace("Bearer ", ""));
      if (!admitted) {
        res.statusCode = 403;
        return json(res, {});
      }
      const operation = await body(req);
      if (operation.op === "log") return json(res, { ok: true, value: null });
      let reply;
      if (operation.op !== "prototype.patches.call") reply = fail("unsupported_operation");
      else if (admitted.depth !== 0) reply = fail("direct_calls_only");
      else if (Date.now() >= admitted.deadline) reply = fail("timeout");
      else if (!state.sourceAccess) reply = fail("access_denied");
      else if (!state.callsEnabled) reply = fail("calls_disabled");
      else if (
        !state.exposed ||
        operation.args.patchId !== "pat_shipping" ||
        operation.args.handler !== "shipping.quote"
      )
        reply = fail("function_unavailable");
      else {
        // Select once, at admission; later changes affect only future invocations.
        const binding = sourceVersions[state.version - 1];
        reply = await invoke(
          source,
          binding,
          operation.args.handler,
          operation.args.args,
          admitted.deadline,
          1
        );
      }
      trace.push({ event: "composition", target: operation.args.patchId, reply });
      return json(res, { ok: true, value: reply });
    }
    if (req.url === "/state") return json(res, snapshot());
    if (req.url === "/controls" && req.method === "POST") {
      const input = await body(req);
      for (const key of ["callsEnabled", "sourceAccess", "exposed"])
        if (typeof input[key] === "boolean") state[key] = input[key];
      if (input.version === 1 || input.version === 2) state.version = input.version;
      return json(res, snapshot());
    }
    if (req.url === "/order" && req.method === "POST") {
      trace.length = 0;
      const input = await body(req);
      const reply = await invoke(caller, callerBinding, "order.total", input);
      return json(res, { reply, state: snapshot() });
    }
    if (req.url !== "/") {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader("content-type", "text/html");
    res.end(await readFile(new URL("./index.html", import.meta.url), "utf8"));
  }
  run = async () => {
    console.log(
      `PROTOTYPE #1689 — ${origin}\nIndependent workerd PIDs: ${JSON.stringify(processes)}`
    );
    if (!process.argv.includes("--smoke")) {
      await new Promise((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      return;
    }
    const post = async (path, data) =>
      (
        await fetch(origin + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data)
        })
      ).json();
    const order = async (label) => {
      const result = await post("/order", { zone: "local", items: 2 });
      console.log(label, JSON.stringify(result.reply));
      return result;
    };
    const first = await order("Source v1");
    if (first.reply.value.total !== 5550) throw new Error("Wrong v1 total");
    if (
      !first.state.trace.some((entry) => entry.event === "invoke" && entry.patch === "pat_shipping")
    )
      throw new Error("Source did not execute");
    await post("/controls", { version: 2 });
    if ((await order("Source v2, same caller")).reply.value.total !== 5750)
      throw new Error("Wrong v2 total");
    for (const [key, code] of [
      ["callsEnabled", "calls_disabled"],
      ["sourceAccess", "access_denied"],
      ["exposed", "function_unavailable"]
    ]) {
      await post("/controls", { [key]: false });
      const result = await order(key);
      if (
        result.reply.value.dependency.code !== code ||
        result.state.trace.some(
          (entry) => entry.event === "invoke" && entry.patch === "pat_shipping"
        )
      )
        throw new Error("Admission failed");
      await post("/controls", { [key]: true });
    }
    const invalid = await post("/order", { zone: "local", items: 0 });
    console.log("Source handler failure", JSON.stringify(invalid.reply));
    if (invalid.reply.value.dependency.ok !== false) throw new Error("Source failure not returned");
    await post("/controls", { version: 1 });
    if ((await order("Rollback and restored access")).reply.value.total !== 5550)
      throw new Error("Recovery failed");
    console.log("PASS — real source execution, live version, refusals, source failure, recovery.");
  };
  yield* Effect.promise(run);
}).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer));
await Effect.runPromise(program);
