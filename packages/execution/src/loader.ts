// @effect-diagnostics globalDate:off globalJsonInEffect:off -- workerd request time and JSON HTTP framing are native Worker APIs.
import { WorkerEntrypoint } from "cloudflare:workers";
import * as GuestProtocol from "@patchy/api/guest";
import * as Schema from "effect/Schema";
import { parse } from "es-module-lexer/minimal/js";

interface Fetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}
interface Worker {
  getEntrypoint(name?: string, options?: { readonly props: object }): Fetcher;
}
interface Environment {
  readonly loader: {
    get(
      name: string | null,
      create: () => {
        compatibilityDate: string;
        compatibilityFlags: readonly string[];
        mainModule: string;
        modules: Record<string, string>;
        env: Record<string, never>;
        globalOutbound: null;
      }
    ): Worker;
  };
  readonly callbackUrls?: Readonly<Record<string, string>>;
  readonly [binding: string]: unknown;
}
interface AttemptReference extends GuestProtocol.Attempt {
  readonly serial: number;
}
interface LoaderContext {
  readonly exports: {
    Callbacks(options: { props: AttemptReference }): {
      call(operation: GuestProtocol.Callback): Promise<GuestProtocol.CallbackReply>;
    };
  };
}
interface BoundWorker {
  readonly sha256: string;
  readonly bundle: string;
  readonly ready: Promise<boolean>;
}
interface LiveAttempt {
  readonly reference: AttemptReference;
  readonly callback: GuestProtocol.Invoke["callback"];
  readonly callbackService: Fetcher;
  /** The task's own model and write refusals, returned with the attempt's reply. */
  readonly refusals: Map<string, GuestProtocol.ExecutionRefusal>;
}
const strict = { onExcessProperty: "error" } as const;
const decodeBind = Schema.decodeUnknownSync(GuestProtocol.BindRequest, strict);
const decodeInvoke = Schema.decodeUnknownSync(GuestProtocol.Invoke, strict);
const decodeInspect = Schema.decodeUnknownSync(GuestProtocol.InspectRequest, strict);
const decodeInspectionReply = Schema.decodeUnknownSync(GuestProtocol.InspectionReply, strict);
const decodeGuestReply = Schema.decodeUnknownSync(GuestProtocol.GuestReply, strict);
const decodeCallback = Schema.decodeUnknownSync(GuestProtocol.Callback, strict);
const decodeCallbackReply = Schema.decodeUnknownSync(GuestProtocol.CallbackReply, strict);
const bound = new Map<string, BoundWorker>();
const attempts = new Map<number, LiveAttempt>();
const activeAttempts = new Set<string>();
let serial = 0;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refusal = (
  code: "access_denied" | "handler_failed" | "invalid_request" | "timeout" | "source_unavailable",
  error: string
) => ({ ok: false, source: "patchy", code, error }) as const;
const endedCallback = (reference: AttemptReference) =>
  Date.now() >= reference.deadline
    ? refusal("timeout", "The invocation callback deadline has passed.")
    : refusal("access_denied", "The invocation callback has ended.");
/**
 * A model call is marked for the proxy, which holds a model permit for it and tells the host it
 * did. Its refusals given here, before anything leaves the loader, say nothing was sent; one given
 * once the call has gone to the proxy says nothing, which reads as unknown.
 */
const isModelCall = (op: unknown) => op === "models.decide" || op === "models.generate";
const writes = new Set<string>(GuestProtocol.writeOperations);
const isWriteCall = (op: unknown): op is string => typeof op === "string" && writes.has(op);
const applied = (
  write: boolean,
  reply: GuestProtocol.CallbackReply,
  value: false | "unknown"
): GuestProtocol.CallbackReply =>
  write && !reply.ok && reply.source === "patchy"
    ? { ...reply, details: { ...reply.details, applied: value } }
    : reply;
const unsent = (model: boolean, reply: GuestProtocol.CallbackReply): GuestProtocol.CallbackReply =>
  model && !reply.ok && reply.source === "patchy"
    ? { ...reply, details: { ...reply.details, sent: false } }
    : reply;
/**
 * Keeps a task refusal of a live attempt's model or write call, as the guest gets it, so the host
 * can tell it from one patch code makes up; then gives it.
 */
const recorded = (
  live: LiveAttempt,
  operation: string | undefined,
  reply: GuestProtocol.CallbackReply
): GuestProtocol.CallbackReply => {
  if (operation === undefined || reply.ok || reply.source !== "patchy") return reply;
  const given = { failure: reply, status: GuestProtocol.refusalStatus(reply.code), operation };
  const key = GuestProtocol.refusalKey(given);
  if (!live.refusals.has(key) && live.refusals.size < GuestProtocol.executionRefusalLimit)
    live.refusals.set(key, given);
  return reply;
};
const identity = (binding: GuestProtocol.BundleBinding) =>
  JSON.stringify([binding.companyId, binding.patchId, binding.versionId]);

async function describe(worker: Worker): Promise<GuestProtocol.InspectionReply> {
  const response = await worker.getEntrypoint(undefined, { props: {} }).fetch("http://guest/", {
    method: "POST",
    body: JSON.stringify({
      wire: GuestProtocol.wireVersion,
      type: "describe"
    } satisfies GuestProtocol.GuestRequest)
  });
  return decodeInspectionReply(await response.json());
}

/**
 * An inspected bundle's imports, for an early error; not a security boundary, since a lexer can
 * miss some. import.meta is local metadata; workerd validates the remaining module syntax. Only
 * inspection asks: a bound bundle's exact bytes passed it at publish, and scanning them again cost
 * half of every load.
 */
const isClosed = (bundle: string) => parse(bundle)[0].every((entry) => entry.d === -2);

function load(env: Environment, name: string | null, bundle: string): Worker {
  return env.loader.get(name, () => ({
    compatibilityDate: GuestProtocol.compatibilityDate,
    compatibilityFlags: GuestProtocol.compatibilityFlags,
    mainModule: "server.js",
    modules: { "server.js": bundle },
    env: {},
    // Remove the runtime network capability, including TCP and WebSocket transports.
    globalOutbound: null
  }));
}

async function bind(request: GuestProtocol.BindRequest, env: Environment): Promise<Response> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(request.bundle));
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  if (sha256 !== request.sha256) return json({ ok: false, code: "invalid_bundle" }, 400);
  const key = identity(request);
  let entry = bound.get(key);
  if (entry !== undefined && entry.sha256 !== sha256)
    return json({ ok: false, code: "binding_conflict" }, 409);
  if (entry === undefined) {
    try {
      const worker = load(env, JSON.stringify([key, sha256]), request.bundle);
      entry = {
        sha256,
        bundle: request.bundle,
        ready: describe(worker).then(
          (reply) => reply.ok,
          () => false
        )
      };
      // Reserve the identity before awaiting initialization, including when initialization fails.
      bound.set(key, entry);
    } catch {
      return json({ ok: false, code: "load_failed" }, 422);
    }
  }
  return (await entry.ready) ? json({ ok: true }) : json({ ok: false, code: "load_failed" }, 422);
}

async function invoke(
  request: GuestProtocol.Invoke,
  env: Environment,
  ctx: LoaderContext
): Promise<Response> {
  const entry = bound.get(identity(request.binding));
  if (entry === undefined) return json({ ok: false, code: "bundle_required" }, 409);
  if (entry.sha256 !== request.binding.sha256)
    return json({ ok: false, code: "binding_conflict" }, 409);
  if (!(await entry.ready)) return json({ ok: false, code: "load_failed" }, 422);
  const target = env.callbackUrls?.[request.callback.url];
  const callbackService = target === undefined ? undefined : (env[target] as Fetcher | undefined);
  if (callbackService === undefined) return json({ ok: false, code: "invalid_request" }, 400);
  const attemptKey = JSON.stringify([
    request.invocationId,
    request.attemptId,
    request.processGeneration
  ]);
  if (activeAttempts.has(attemptKey) || serial === Number.MAX_SAFE_INTEGER)
    return json({ ok: false, code: "invalid_request" }, 409);
  if (Date.now() >= request.deadline) return json({ outcome: "deadline", guestMs: 0 });
  const reference: AttemptReference = {
    invocationId: request.invocationId,
    attemptId: request.attemptId,
    processGeneration: request.processGeneration,
    deadline: request.deadline,
    serial: ++serial
  };
  const live: LiveAttempt = {
    reference,
    callback: request.callback,
    callbackService,
    refusals: new Map()
  };
  activeAttempts.add(attemptKey);
  attempts.set(reference.serial, live);
  const started = Date.now();
  try {
    // Worker handles belong to one request; the loader caches the isolate, not this handle.
    const worker = load(
      env,
      JSON.stringify([identity(request.binding), entry.sha256]),
      entry.bundle
    );
    const response = await worker
      .getEntrypoint(undefined, {
        props: {
          invocationId: request.invocationId,
          callbacks: ctx.exports.Callbacks({ props: reference })
        }
      })
      .fetch("http://guest/", {
        method: "POST",
        body: JSON.stringify({
          wire: GuestProtocol.wireVersion,
          type: "invoke",
          handler: request.handler,
          args: request.args,
          viewer: request.viewer,
          // Only an agent's call carries it, so a page's call reaches a guest built before agents.
          ...(request.agent === undefined ? {} : { agent: request.agent })
        } satisfies GuestProtocol.GuestRequest)
      });
    const reply = decodeGuestReply(await response.json());
    // Even a late return remains guest data. Only the host knows whether effects committed. The
    // refusals beside it are the loader's own, which the guest never writes.
    return json({
      outcome: "returned",
      reply,
      guestMs: Date.now() - started,
      ...(live.refusals.size === 0 ? {} : { refusals: [...live.refusals.values()] })
    });
  } catch {
    return json({ outcome: "guest_failed", guestMs: Date.now() - started });
  } finally {
    attempts.delete(reference.serial);
    activeAttempts.delete(attemptKey);
  }
}

export default {
  async fetch(request: Request, env: Environment, ctx: LoaderContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/healthz" && request.method === "GET") return json({ ok: true });
    if (request.method !== "POST") return json({ ok: false, code: "invalid_request" }, 405);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, code: "invalid_request" }, 400);
    }
    if (path === "/bind") {
      let input: GuestProtocol.BindRequest;
      try {
        input = decodeBind(body);
      } catch {
        return json({ ok: false, code: "invalid_request" }, 400);
      }
      return bind(input, env);
    }
    if (path === "/invoke") {
      let input: GuestProtocol.Invoke;
      try {
        input = decodeInvoke(body);
      } catch {
        return json({ ok: false, code: "invalid_request" }, 400);
      }
      return invoke(input, env, ctx);
    }
    if (path === "/inspect" && env.callbackUrls === undefined) {
      let input: GuestProtocol.InspectRequest;
      try {
        input = decodeInspect(body);
      } catch {
        return json(refusal("invalid_request", "Malformed inspection request."), 400);
      }
      try {
        if (!isClosed(input.bundle)) throw new Error("Server bundles must be closed modules.");
        // Unnamed Workers are request-owned; named entries remain cached by workerd.
        return json(await describe(load(env, null, input.bundle)));
      } catch {
        return json(refusal("handler_failed", "The bundle could not be loaded."));
      }
    }
    return json({ ok: false, code: "invalid_request" }, 404);
  }
};

function liveAttempt(reference: AttemptReference): LiveAttempt | undefined {
  const live = attempts.get(reference.serial);
  return live !== undefined &&
    live.reference.invocationId === reference.invocationId &&
    live.reference.attemptId === reference.attemptId &&
    live.reference.processGeneration === reference.processGeneration &&
    live.reference.deadline === reference.deadline &&
    Date.now() < reference.deadline
    ? live
    : undefined;
}

async function readFileBody(response: Response): Promise<Uint8Array | undefined> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > GuestProtocol.callbackFileLimit.value) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Props name one immutable dispatch, not a reusable invocation registry key. */
export class Callbacks extends WorkerEntrypoint<Environment, AttemptReference> {
  async call(input: unknown): Promise<GuestProtocol.CallbackReply> {
    const named =
      typeof input === "object" && input !== null && "op" in input ? input.op : undefined;
    const modelOp = isModelCall(named) ? String(named) : undefined;
    const writeOp = isWriteCall(named) ? named : undefined;
    const trackedOp = modelOp ?? writeOp;
    const model = modelOp !== undefined;
    const write = writeOp !== undefined;
    const before = (reply: GuestProtocol.CallbackReply) =>
      applied(write, unsent(model, reply), false);
    const first = liveAttempt(this.ctx.props);
    if (first === undefined) return before(endedCallback(this.ctx.props));
    let operation: GuestProtocol.Callback;
    try {
      operation = decodeCallback(input);
    } catch {
      return recorded(first, trackedOp, before(refusal("invalid_request", "Malformed callback.")));
    }
    // A model call is JSON alone: framed with a file, its arguments would ride in a header the
    // size check below never measures.
    if (model && operation.body !== undefined)
      return recorded(
        first,
        modelOp,
        unsent(
          model,
          refusal("invalid_request", "A model call carries no file, so nothing was sent.")
        )
      );
    if (
      operation.body !== undefined &&
      operation.body.bytes.byteLength > GuestProtocol.callbackFileLimit.value
    )
      return recorded(first, trackedOp, before(GuestProtocol.callbackFileTooLarge));
    const live = liveAttempt(this.ctx.props);
    if (live === undefined)
      return recorded(first, trackedOp, before(endedCallback(this.ctx.props)));
    const payload =
      operation.body === undefined
        ? ({ kind: "json", text: JSON.stringify(operation) } as const)
        : ({ kind: "file", file: operation.body } as const);
    // A model call's arguments past their cap never leave: the loader knows their size already.
    if (
      model &&
      payload.kind === "json" &&
      new TextEncoder().encode(payload.text).byteLength > GuestProtocol.modelIngressLimit.value
    )
      return recorded(live, modelOp, GuestProtocol.modelIngressTooLarge);
    try {
      const headers = new Headers({
        authorization: `Bearer ${live.callback.capability}`,
        "x-patchy-invocation-id": live.reference.invocationId,
        "x-patchy-attempt-id": live.reference.attemptId,
        "x-patchy-process-generation": String(live.reference.processGeneration)
      });
      if (isModelCall(operation.op)) headers.set("x-patchy-model-call", operation.op);
      if (writeOp !== undefined) headers.set("x-patchy-write-call", writeOp);
      let body: BodyInit;
      if (payload.kind === "json") {
        headers.set("content-type", "application/json");
        body = payload.text;
      } else {
        headers.set("content-type", payload.file.contentType);
        headers.set(
          "x-patchy-callback",
          encodeURIComponent(JSON.stringify({ op: operation.op, args: operation.args }))
        );
        body = payload.file.bytes as Uint8Array<ArrayBuffer>;
      }
      const response = await live.callbackService.fetch(live.callback.url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(live.reference.deadline - Date.now())))
      });
      let reply: GuestProtocol.CallbackReply;
      if (response.ok && response.headers.get("x-patchy-file-body") === "1") {
        const bytes = await readFileBody(response);
        if (bytes === undefined)
          return recorded(
            live,
            writeOp,
            applied(write, GuestProtocol.callbackFileTooLarge, "unknown")
          );
        reply = {
          ok: true,
          body: {
            bytes,
            contentType: response.headers.get("content-type") ?? "application/octet-stream"
          }
        };
      } else reply = decodeCallbackReply(await response.json());
      // The host may finish or supersede the attempt while its body is arriving.
      if (liveAttempt(this.ctx.props) !== live)
        return recorded(live, writeOp, applied(write, endedCallback(this.ctx.props), "unknown"));
      // The host remembers the write refusals it stamped, and the proxy its own; one this loader
      // stamps is the loader's to keep, so the host's never crowd it out of its bound.
      if (
        write &&
        !reply.ok &&
        reply.source === "patchy" &&
        reply.details?.applied !== false &&
        reply.details?.applied !== "unknown"
      )
        return recorded(live, writeOp, applied(true, reply, "unknown"));
      return reply;
    } catch {
      // A lost reply says nothing about commit. Settlement and safe retry belong to the host. A
      // model call's, given while its attempt is still live, is kept: its outcome stays unknown.
      const lost =
        Date.now() >= live.reference.deadline
          ? refusal("timeout", "The invocation callback deadline has passed.")
          : refusal("source_unavailable", "The invocation callback could not complete.");
      const reply = applied(write, lost, "unknown");
      return write || liveAttempt(this.ctx.props) === live
        ? recorded(live, trackedOp, reply)
        : reply;
    }
  }
}
