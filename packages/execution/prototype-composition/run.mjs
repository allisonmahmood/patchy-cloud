// PROTOTYPE ENTRYPOINT: local synthetic identities only; never mount in production.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto"; // Promise entrypoint, synthetic bundle identities.
import { build } from "esbuild";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Engine from "../src/engine.ts";
import { startWorkerd } from "../src/process.ts";

const directory = import.meta.dirname;
const viewer = {
  user: { id: "usr_demo", name: "Demo member", email: "demo@example.test" },
  company: { id: "com_demo", name: "Synthetic company", handle: "demo" },
  admin: false
};
const trace = [];
let enabled = true;
let source;
let caller;
let invoke;
const json = (res, value, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};
const read = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
};
const host = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(await readFile(`${directory}/index.html`));
    }
    if (req.method !== "POST") return json(res, { error: "Unknown route" }, 404);
    if (req.url === "/enabled") {
      enabled = (await read(req)).enabled === true;
      return json(res, { enabled });
    }
    if (req.url === "/proposal") {
      trace.length = 0;
      const result = await invoke(caller, "sales.proposal", await read(req));
      return json(res, { result, trace, enabled });
    }
    // Only the caller's capability can cross this prototype's explicit exposure allowlist.
    if (req.url === "/callback" && req.headers.authorization === "Bearer caller-demo-capability") {
      const operation = await read(req);
      if (
        operation.op !== "prototype.patches.call" ||
        operation.args.patch !== "pat_pricing" ||
        operation.args.handler !== "pricing.quote"
      )
        throw new Error("Function is not exposed");
      if (!enabled)
        return json(res, {
          ok: false,
          source: "patchy",
          code: "access_denied",
          error: "Pricing calls are disabled"
        });
      trace.push({
        from: caller.binding,
        to: source.binding,
        handler: operation.args.handler,
        viewer: viewer.user.id,
        sourceProcess: source.pid,
        callerProcess: caller.pid
      });
      return json(res, await invoke(source, operation.args.handler, operation.args.args));
    }
    return json(res, { error: "Refused" }, 403);
  } catch (error) {
    json(res, { error: error.message }, 500);
  }
});
await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${host.address().port}`;

const program = Effect.gen(function* () {
  // Scope owns two independent workerd processes, not two functions in one JS realm.
  const sourceProcess = yield* startWorkerd({ callbackUrls: [`${url}/callback`] });
  const callerProcess = yield* startWorkerd({ callbackUrls: [`${url}/callback`] });
  const bind = (name, process) =>
    Effect.gen(function* () {
      const built = yield* Effect.promise(() =>
        build({
          entryPoints: [`${directory}/${name}.mjs`],
          bundle: true,
          write: false,
          external: ["./executeConfig.js"],
          platform: "browser",
          format: "esm",
          target: "es2022",
          conditions: ["development"],
          // Throwaway SDK seam: inject only into this bundle, leaving the actual SDK untouched.
          plugins: [
            {
              name: "prototype-call-context",
              setup(builder) {
                builder.onLoad({ filter: /\/patchy\/src\/guest\.ts$/ }, async ({ path }) => ({
                  contents: (await readFile(path, "utf8")).replace(
                    "const context = {",
                    'const context = { prototypeCall: (patch, handler, args) => call("prototype.patches.call", { patch, handler, args }),'
                  ),
                  loader: "ts"
                }));
              }
            }
          ]
        })
      );
      const bundle = built.outputFiles[0].text;
      const engine = yield* Engine.make({ url: process.url });
      const { binding } = yield* engine.bind({
        companyId: "com_demo",
        patchId: `pat_${name === "source" ? "pricing" : "sales"}`,
        versionId: `ver_${name}_1`,
        sha256: createHash("sha256").update(bundle).digest("hex"),
        bundle
      });
      return { engine, binding, pid: process.child.pid, name };
    });
  source = yield* bind("source", sourceProcess);
  caller = yield* bind("caller", callerProcess);
  invoke = async (target, handler, args) => {
    const reply = await Effect.runPromise(
      target.engine.invoke({
        wire: 1,
        binding: target.binding,
        invocationId: randomUUID(),
        attemptId: randomUUID(),
        processGeneration: 1,
        deadline: Date.now() + 10000,
        handler,
        args,
        viewer,
        callback: {
          url: `${url}/callback`,
          capability: `${target.name === "caller" ? "caller" : "source"}-demo-capability`
        }
      })
    );
    if (reply.outcome !== "returned") throw new Error(`Runtime outcome: ${reply.outcome}`);
    return reply.reply;
  };
  console.log(
    `PROTOTYPE #1689: ${url}\nSource pid ${source.pid}; caller pid ${caller.pid}\nCtrl-C stops both.`
  );
  yield* Effect.promise(
    () =>
      new Promise((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      })
  );
});
try {
  await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)));
} finally {
  host.closeAllConnections();
  host.close();
}
