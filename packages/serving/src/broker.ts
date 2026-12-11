/// <reference lib="dom" />
// @effect-diagnostics globalTimers:off globalFetch:off globalConsole:off
// This browser entry owns platform I/O; it never creates an Effect runtime.
import {
  RuntimeRequest,
  RuntimeFailure,
  HandlerFailure,
  FileName,
  RuntimeSubscription,
  runtimeOperations,
  runtimeBodyLimit,
  runtimeBodyLimitId,
  runtimeByteLimits,
  limitRefusal,
  WIRE_VERSION
} from "@patchy/api";
import type { RuntimeBodyLimitId, RuntimeCode, RuntimeMe, RuntimePrincipal } from "@patchy/api";
import { serverReplyTimeoutMs } from "@patchy/api/query-config";
import { linkMessageUrl, openSwitcher, switcherMessageKind } from "@patchy/core/switcher";
import * as Schema from "effect/Schema";
import { registry } from "@patchy/limits/registry";
import { openDocumentStream, type DocumentStream } from "./stream.js";
import { createDownloads } from "./downloads.js";
import { createLinks } from "./links.js";
import { createShortcutSetting, decodeShortcutsQuestion, showShortcutsNote } from "./shortcuts.js";

const MAX_HELD = registry["frame.heldBytes"].default;
const MAX_FILE = runtimeByteLimits.fileBytes;
const MAX_PENDING = registry["frame.outstanding"].default;
// The broker refuses unknown fields on its own inputs; the parser option is the only place that holds.
const decodeRequest = Schema.decodeUnknownSync(RuntimeRequest, { onExcessProperty: "error" });
const decodeFailure = Schema.decodeUnknownSync(RuntimeFailure);
const decodeHandlerFailure = Schema.decodeUnknownSync(HandlerFailure);
const isMe = Schema.is(runtimeOperations.me.response);
const routeArguments = Schema.Struct({ path: Schema.String });
const decodeRoute = Schema.decodeUnknownSync(routeArguments, { onExcessProperty: "error" });
const decodeHandleDownload = Schema.decodeUnknownSync(
  Schema.Struct({
    handle: Schema.String,
    filename: Schema.optionalKey(FileName)
  }),
  { onExcessProperty: "error" }
);
const decodeGeneratedDownload = Schema.decodeUnknownSync(
  Schema.Struct({ name: FileName, contentType: Schema.String }),
  { onExcessProperty: "error" }
);
const decodeSubscription = Schema.decodeUnknownSync(
  Schema.Struct({
    id: RuntimeSubscription.fields.id,
    op: RuntimeSubscription.fields.op,
    args: RuntimeSubscription.fields.args
  }),
  { onExcessProperty: "error" }
);
const decodeUnsubscribe = Schema.decodeUnknownSync(
  Schema.Struct({ id: RuntimeSubscription.fields.id }),
  { onExcessProperty: "error" }
);
const decoder = new TextDecoder();
type Operation = keyof typeof runtimeOperations;
type Reply = { value: unknown; bytes?: ArrayBuffer; heldBytes: number };
// The integration operation a relayed refusal names rides along with the limit metadata.
type LimitMetadata = Pick<
  RuntimeFailure,
  "scope" | "limitId" | "value" | "retryAfter" | "operation"
>;
class Refusal extends Error {
  constructor(
    readonly code: RuntimeCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
    readonly correlationId?: string,
    readonly limit?: LimitMetadata
  ) {
    super(message);
  }
}
class HandlerRefusal extends Error {
  constructor(readonly failure: HandlerFailure) {
    super(failure.code);
  }
}
/** A broker transport failure, distinct from a delivered runtime refusal. */
class LostReply extends Refusal {}
const invalid = () => new Refusal("invalid_request", "The broker request is malformed.");
const tooLarge = (maxBytes: number, limit?: LimitMetadata) =>
  new Refusal(
    "too_large",
    `The operation exceeds ${maxBytes} bytes.`,
    { maxBytes },
    undefined,
    limit
  );
const lost = () =>
  new LostReply(
    "unknown_outcome",
    "The runtime reply was lost; this operation has not been retried."
  );

/** Bound work before JSON.stringify or recursive Schema decoding touches hostile structured clones. */
function jsonBytes(value: unknown, limit: number, limitId: RuntimeBodyLimitId): number {
  let size = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  const add = (bytes: number) => {
    size += bytes;
    if (size > limit) throw tooLarge(limit, limitRefusal(limitId, limit));
  };
  const string = (text: string) => {
    add(2);
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) add(2);
      else if (c < 32) add(6);
      else if (c < 128) add(1);
      else if (c < 2048) add(2);
      else if (
        c >= 0xd800 &&
        c <= 0xdbff &&
        i + 1 < text.length &&
        text.charCodeAt(i + 1) >= 0xdc00 &&
        text.charCodeAt(i + 1) <= 0xdfff
      ) {
        add(4);
        i++;
      } else add(c >= 0xd800 && c <= 0xdfff ? 6 : 3);
    }
  };
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > limit || depth > 64) throw invalid();
    if (item === null) return add(4);
    if (typeof item === "string") return string(item);
    if (typeof item === "boolean") return add(item ? 4 : 5);
    if (typeof item === "number" && Number.isFinite(item)) return add(String(item).length);
    if (typeof item !== "object") throw invalid();
    if (ancestors.has(item)) throw invalid();
    const array = Array.isArray(item);
    if (
      !array &&
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      throw invalid();
    ancestors.add(item);
    add(2);
    let count = 0;
    if (array) {
      if (item.length > limit) throw tooLarge(limit, limitRefusal(limitId, limit));
      for (const entry of item) {
        if (count++) add(1);
        visit(entry, depth + 1);
      }
    } else {
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        if (count++) add(1);
        string(key);
        add(1);
        visit((item as Record<string, unknown>)[key], depth + 1);
      }
    }
    ancestors.delete(item);
  };
  visit(value, 0);
  return size;
}

function routePath(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\?#\u0000-\u0020\u007f]/.test(path))
    throw invalid();
  for (const part of path.slice(1).split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(part);
    } catch {
      throw invalid();
    }
    // Every ~ segment belongs to Patchy; encoded separators and dot traversal cannot escape the address.
    if (
      segment.startsWith("~") ||
      segment === "." ||
      segment === ".." ||
      /[/\\\u0000-\u001f\u007f]/.test(segment)
    )
      throw invalid();
  }
  return path;
}

function mount(frame: HTMLIFrameElement): void {
  const { patchId, versionId, nonce, base, contentSrc } = frame.dataset;
  const wire = Number(frame.dataset.wire);
  // Company and local shells render their admitted viewer. Their stream authenticates each open
  // and subscription update against it, and Runtime checks every other server-bound operation
  // against it before running, so only `me` and `route.set` await `identify()`.
  const pinned = frame.dataset.scope === "company" || frame.dataset.scope === "local";
  const tier = Number(frame.dataset.tier);
  let port: MessagePort | undefined;
  let issued = false;
  let ready = false;
  let closed = false;
  let held = 0;
  const pending = new Set<string>();
  // Keep admitted ids for the document's lifetime: even a completed mutation cannot be replayed.
  const seen = new Set<string>();
  const downloads = new Map<string, { size: number; timer: number }>();
  let identity: Promise<RuntimeMe> | undefined;
  let principal: RuntimePrincipal = null;
  let stream: DocumentStream | undefined;
  let execution: "starting" | "ready" | "failed" = tier === 2 ? "starting" : "ready";
  let startFailure: Refusal | undefined;
  const heldCalls = new Set<{ resolve(): void; reject(error: Refusal): void }>();
  const executionState = (state: "starting" | "ready" | "failed", metadata?: LimitMetadata) => {
    const { retryAfter, scope, limitId, value } = metadata ?? {};
    execution = state;
    startFailure =
      state === "failed"
        ? new Refusal(
            "busy",
            "Your tools could not start. This request was not run and will not be retried.",
            undefined,
            undefined,
            {
              ...(retryAfter === undefined ? {} : { retryAfter }),
              ...(scope === undefined ? {} : { scope }),
              ...(limitId === undefined ? {} : { limitId }),
              ...(value === undefined ? {} : { value })
            }
          )
        : undefined;
    if (state === "starting") return;
    for (const call of heldCalls) {
      if (startFailure) call.reject(startFailure);
      else call.resolve();
    }
    heldCalls.clear();
  };
  const awaitExecution = () => {
    if (execution === "ready") return;
    if (startFailure) throw startFailure;
    return new Promise<void>((resolve, reject) => heldCalls.add({ resolve, reject }));
  };
  const reserve = (size: number) => {
    if (size > MAX_HELD - held) throw tooLarge(MAX_HELD, limitRefusal("frame.heldBytes"));
    held += size;
  };
  const release = (size: number) => {
    held -= size;
  };
  const handleDownloads = createDownloads(frame, reserve, release);
  // Tier 2's starting cover is up, or about to be, until its tools are ready.
  const shortcuts = createShortcutSetting(frame, () => execution !== "ready");
  const links = createLinks(frame, () => execution !== "ready");
  const stop = () => {
    if (closed) return;
    closed = true;
    shortcuts?.close();
    links.close();
    stream?.close();
    port?.close();
    port = undefined;
    for (const call of heldCalls) call.reject(lost());
    heldCalls.clear();
    // Work already admitted by Runtime keeps its original principal and is not replayed.
    // Only the reply channel closes; cancelling the HTTP request could interrupt a mutation.
    for (const [url, download] of downloads) {
      clearTimeout(download.timer);
      URL.revokeObjectURL(url);
      release(download.size);
    }
    downloads.clear();
    handleDownloads.close();
    window.removeEventListener("popstate", announceRoute);
    window.removeEventListener("pagehide", stop);
  };
  const notice = (code: string) => {
    if (closed) return;
    stop();
    frame.remove();
    location.replace(
      `/~shell/notice/${code}?return=${encodeURIComponent(location.pathname + location.search + location.hash)}`
    );
  };
  // A public document whose version stopped being public before it started, such as a copy a
  // browser kept, would otherwise hand its patch a viewer it can never act as. Load it afresh.
  const unshared = () => {
    if (closed) return;
    stop();
    frame.remove();
    location.reload();
  };
  const stale = () => {
    if (closed) return;
    const url = new URL(location.href);
    if (url.searchParams.get("__patchy_shell_reload") === "1") return notice("shell_outdated");
    stop();
    url.searchParams.set("__patchy_shell_reload", "1");
    location.replace(url.href);
  };
  const send = (message: unknown, transfer: Transferable[] = []) => {
    if (closed) return;
    try {
      port?.postMessage(message, transfer);
    } catch {
      stop();
    }
  };
  const failure = async (id: string, error: Refusal) => {
    send({
      v: wire,
      id,
      kind: "error",
      ...(error instanceof LostReply ? { replyLost: true } : {}),
      error: {
        source: "patchy",
        code: error.code,
        message: error.message,
        ...error.limit,
        ...(error.details === undefined ? {} : { details: error.details }),
        ...(error.correlationId === undefined ? {} : { correlationId: error.correlationId })
      }
    });
    if (error.code === "shell_outdated") stale();
    else if (
      (error.code === "session_expired" || error.code === "principal_changed") &&
      frame.dataset.scope !== "public"
    )
      notice(error.code);
    else if (error.code === "access_denied") {
      // A source refusal is recoverable. Only lost access to this document stops its frame.
      try {
        const reply = await runtime("me", {});
        release(reply.heldBytes);
      } catch (authority) {
        if (
          authority instanceof Refusal &&
          (authority.code === "access_denied" ||
            authority.code === "session_expired" ||
            authority.code === "principal_changed")
        )
          notice(authority.code);
        else if (authority instanceof Refusal && authority.code === "shell_outdated") stale();
      }
    }
  };
  // Decoded once, as hosted parsing reads the address: bootstrap, route events after a set and
  // back/forward report one form for one history entry.
  const route = () => {
    const path = location.pathname;
    return base && path.startsWith(base + "/") ? decodeURIComponent(path.slice(base.length)) : "/";
  };
  const announceRoute = () => {
    if (ready) send({ v: wire, kind: "event", event: "route", data: { path: route() } });
  };
  if (!patchId || !versionId || !nonce || !base || !contentSrc) return notice("bootstrap_failed");
  if (wire !== WIRE_VERSION) return stale();
  if (shortcuts?.on === false && frame.dataset.shortcutsNote !== undefined)
    showShortcutsNote(frame, patchId);

  /** Stream into a bounded buffer; reservations include both chunks and the final contiguous copy. */
  const readBody = async (
    response: Response,
    limit: number,
    limitId: "runtime.file.bytes" | "runtime.result.bytes" | "tier2.query.resultBytes"
  ): Promise<Uint8Array<ArrayBuffer>> => {
    if (!response.body) return new Uint8Array(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    let copyReservation = 0;
    try {
      const declared = Number(response.headers.get("Content-Length"));
      if (declared > limit) throw tooLarge(limit, limitRefusal(limitId, limit));
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (closed) throw lost();
        if (chunk.value.byteLength > limit - length)
          throw tooLarge(limit, limitRefusal(limitId, limit));
        reserve(chunk.value.byteLength);
        length += chunk.value.byteLength;
        chunks.push(chunk.value);
      }
      reserve(length);
      copyReservation = length;
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      copyReservation = 0;
      return bytes;
    } finally {
      release(length + copyReservation);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };
  const runtime = async (op: Operation, args: unknown, bytes?: ArrayBuffer): Promise<Reply> => {
    if (closed) throw lost();
    const readsBytes = op === "files.get" || op === "shared.files.get" || op === "files.redeem";
    const controller = new AbortController();
    const timeout = window.setTimeout(
      () => controller.abort(),
      op === "server.call" ? serverReplyTimeoutMs : 35_000
    );
    let responseBytes = 0;
    try {
      const headers = new Headers({
        "X-Patchy-Wire": String(wire),
        "X-Patchy-Principal": JSON.stringify(principal)
      });
      const init: RequestInit = {
        credentials: "same-origin",
        redirect: "error",
        // Preserve exact-Origin admission despite the shell document's no-referrer policy.
        referrerPolicy: "same-origin",
        headers,
        signal: controller.signal
      };
      let url = "/api/runtime/call";
      if (op === "files.stage") {
        const { contentType } = args as { contentType: string };
        url = "/api/runtime/staged-files/" + [patchId, versionId].map(encodeURIComponent).join("/");
        init.method = "PUT";
        headers.set("Content-Type", contentType);
        init.body = bytes;
      } else if (op === "files.redeem") {
        const { handle } = args as { handle: string };
        url =
          "/api/runtime/file-handles/" +
          [patchId, versionId, handle].map(encodeURIComponent).join("/");
        init.method = "GET";
      } else if (readsBytes || op === "files.put") {
        const file = args as { store?: string; alias?: string; name: string; contentType?: string };
        const shared = op === "shared.files.get";
        url =
          (shared ? "/api/runtime/shared-files/" : "/api/runtime/files/") +
          [patchId, versionId, shared ? file.alias! : file.store!, ...file.name.split("/")]
            .map(encodeURIComponent)
            .join("/");
        init.method = readsBytes ? "GET" : "PUT";
        if (op === "files.put") {
          headers.set("Content-Type", file.contentType!);
          init.body = bytes;
        }
      } else {
        init.method = "POST";
        headers.set("Content-Type", "application/json");
        const body = { patchId, versionId, principal, wire, op, args };
        jsonBytes(body, runtimeBodyLimit(op), runtimeBodyLimitId(op));
        init.body = JSON.stringify(body);
      }
      const response = await fetch(url, init);
      if (closed) throw lost();
      const data = await readBody(
        response,
        readsBytes && response.ok
          ? MAX_FILE
          : op === "server.call"
            ? registry["tier2.query.resultBytes"].default + 32
            : runtimeByteLimits.resultBytes,
        readsBytes && response.ok
          ? "runtime.file.bytes"
          : op === "server.call"
            ? "tier2.query.resultBytes"
            : "runtime.result.bytes"
      );
      responseBytes = data.byteLength;
      if (readsBytes && response.ok) {
        const encodedName =
          op === "files.redeem" ? response.headers.get("X-Patchy-File-Name") : null;
        if (op === "files.redeem" && encodedName === null) throw lost();
        const value = {
          contentType: response.headers.get("Content-Type") ?? "application/octet-stream",
          ...(encodedName === null ? {} : { name: decodeURIComponent(encodedName) })
        };
        const heldBytes = responseBytes;
        responseBytes = 0; // The caller owns this reservation until transfer or download revocation.
        return {
          value,
          bytes: data.buffer,
          heldBytes
        };
      }
      if (op === "files.put" && response.ok) return { value: null, heldBytes: 0 };
      // Account for decoded UTF-16 text and the JSON object while the wire buffer remains held.
      reserve(data.byteLength * 3);
      responseBytes += data.byteLength * 3;
      let result: unknown;
      try {
        result = JSON.parse(decoder.decode(data));
      } catch {
        throw lost();
      }
      if (result && typeof result === "object" && "ok" in result && result.ok === false) {
        if (
          op === "server.call" &&
          response.ok &&
          "source" in result &&
          result.source === "handler"
        )
          throw new HandlerRefusal(decodeHandlerFailure(result));
        const error = decodeFailure(result);
        const { scope, limitId, value, retryAfter, operation } = error;
        throw new Refusal(error.code, error.error, error.details, error.correlationId, {
          ...(scope === undefined ? {} : { scope }),
          ...(limitId === undefined ? {} : { limitId }),
          ...(value === undefined ? {} : { value }),
          ...(retryAfter !== undefined &&
          (error.code === "rate_limited" ||
            error.code === "limit_exceeded" ||
            error.code === "too_many_requests" ||
            error.code === "busy" ||
            error.code === "source_rate_limited" ||
            error.code === "idempotency_conflict")
            ? { retryAfter }
            : {}),
          ...(operation === undefined ? {} : { operation })
        });
      }
      if (
        !response.ok ||
        !result ||
        typeof result !== "object" ||
        !("ok" in result) ||
        result.ok !== true ||
        !("value" in result)
      )
        throw lost();
      const heldBytes = responseBytes;
      responseBytes = 0;
      return { value: result.value, heldBytes };
    } catch (error) {
      if (error instanceof Refusal || error instanceof HandlerRefusal) throw error;
      throw lost();
    } finally {
      release(responseBytes);
      clearTimeout(timeout);
    }
  };
  const identify = () => {
    identity ??= runtime("me", {}).then(({ value, heldBytes }) => {
      if (!isMe(value)) {
        release(heldBytes);
        throw lost();
      }
      if (frame.dataset.scope !== "public")
        principal = value === null ? null : { userId: value.user.id };
      // Runtime answers a public version's `me` with null, so a viewer means the loaded version is no
      // longer public: sharing went back to the company, or a newer version replaced it. This is
      // the document's start check, which a failed `me` already ends with its notice.
      else if (value !== null) {
        release(heldBytes);
        unshared();
        throw lost();
      }
      // The cached identity remains accounted for until this document closes.
      return value;
    });
    return identity;
  };
  const identifyFailure = (error: unknown) => {
    if (
      error instanceof Refusal &&
      (error.code === "session_expired" ||
        error.code === "principal_changed" ||
        error.code === "access_denied")
    )
      notice(error.code);
    else if (error instanceof Refusal && error.code === "shell_outdated") stale();
    else notice("bootstrap_failed");
  };
  const handle = async (data: unknown) => {
    if (closed) return;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const message = data as Record<string, unknown>;
    if (!ready) {
      if (message.kind !== "ready" || message.nonce !== nonce) return;
      if (message.wire !== wire) return stale();
      ready = true;
      // A tier 2 stream opened at mount; replay what it heard while the frame booted. A tier 1
      // page opens its stream now, so a page that never loads the SDK never opens one.
      if (stream) stream.replay();
      else if (pinned) startStream();
      // Pinned streams already check identity independently of the frame's first operation.
      if (!pinned) void identify().catch(identifyFailure);
      return;
    }
    const id = message.id;
    if (typeof id !== "string" || id.length === 0 || id.length > 128) return;
    let reserved = 0;
    let admitted = false;
    let replyBytes = 0;
    try {
      if (seen.has(id)) {
        await failure(
          id,
          new Refusal("invalid_request", "Request ids cannot be reused within a document.")
        );
        stop();
        return;
      }
      if (message.v !== wire)
        throw new Refusal("shell_outdated", "The bundle and shell wire versions differ.");
      if (typeof message.op !== "string" || message.op.length > 64) throw invalid();
      for (const key in message) {
        if (!Object.hasOwn(message, key)) continue;
        if (key !== "v" && key !== "id" && key !== "op" && key !== "args" && key !== "bytes")
          throw invalid();
      }
      const op = message.op;
      if (op === "files.inspectUpload") throw invalid();
      const subscriptionOperation =
        op === "subscriptions.subscribe" || op === "subscriptions.unsubscribe";
      if (
        op !== "route.set" &&
        op !== "download" &&
        op !== "shared.download" &&
        op !== "files.download" &&
        op !== "download.generated" &&
        op !== "shortcuts.setting" &&
        !subscriptionOperation &&
        !Object.hasOwn(runtimeOperations, op)
      )
        throw invalid();
      if (pending.size >= MAX_PENDING)
        throw new Refusal(
          "too_many_requests",
          `At most ${MAX_PENDING} requests may be outstanding.`,
          undefined,
          undefined,
          limitRefusal("frame.outstanding")
        );
      let payload = message.bytes;
      if (
        op === "files.put" || op === "files.stage" || op === "download.generated"
          ? !(payload instanceof ArrayBuffer)
          : payload !== undefined
      )
        throw invalid();
      let bytes = payload as ArrayBuffer | undefined;
      const fileLimitId = op === "files.stage" ? "files.stage.bytes" : "runtime.file.bytes";
      const fileLimit = registry[fileLimitId].default;
      if (bytes && op !== "download.generated" && bytes.byteLength > fileLimit)
        throw tooLarge(fileLimit, limitRefusal(fileLimitId, fileLimit));
      const bodyOp =
        op === "subscriptions.subscribe" &&
        message.args !== null &&
        typeof message.args === "object" &&
        "op" in message.args &&
        message.args.op === "server.call"
          ? "server.call"
          : op;
      const size = jsonBytes(
        { v: message.v, id, op, args: message.args },
        runtimeBodyLimit(bodyOp),
        runtimeBodyLimitId(bodyOp)
      );
      const generatedTooLarge =
        op === "download.generated" && bytes!.byteLength > registry["download.bytes"].default;
      const requestBytes = size * 3 + (generatedTooLarge ? 0 : (bytes?.byteLength ?? 0));
      reserve(requestBytes);
      reserved = requestBytes;
      // Account for the retained id plus the Set entry, not only in-flight request bodies.
      reserve(id.length * 2 + 64);
      seen.add(id);
      pending.add(id);
      admitted = true;
      if (op === "download.generated") {
        let download: { name: string; contentType: string };
        try {
          download = decodeGeneratedDownload(message.args);
        } catch {
          throw invalid();
        }
        if (generatedTooLarge) {
          handleDownloads.refuse(
            download.name,
            bytes!.byteLength,
            registry["download.bytes"].default
          );
          throw tooLarge(registry["download.bytes"].default, limitRefusal("download.bytes"));
        }
        const offered = handleDownloads.add(download.name, bytes!, download.contentType, true);
        // The card now owns the Blob; keep only the envelope and pending slot while
        // awaiting approval, not the transferred buffer or its byte reservation.
        release(bytes!.byteLength);
        reserved -= bytes!.byteLength;
        message.bytes = undefined;
        payload = undefined;
        bytes = undefined;
        const downloaded = await offered;
        if (closed) return;
        if (!downloaded)
          throw new Refusal("invalid_request", "The download was discarded.", {
            reason: "download_discarded"
          });
        send({ v: wire, id, kind: "result", value: null });
        return;
      }
      if (op === "shortcuts.setting") {
        try {
          decodeShortcutsQuestion(message.args);
        } catch {
          throw invalid();
        }
        // A public or older shell names no frame, so there is no setting here to change.
        if (shortcuts === undefined) throw invalid();
        // Shell-local, like a generated download: it waits on the person, never on Runtime.
        const value = await shortcuts.ask();
        if (closed) return;
        send({ v: wire, id, kind: "result", value });
        return;
      }
      let request: RuntimeRequest | undefined;
      let path: string | undefined;
      let subscription: RuntimeSubscription | undefined;
      let unsubscribeId: string | undefined;
      let downloadFilename: string | undefined;
      try {
        if (op === "route.set") path = routePath(decodeRoute(message.args).path);
        else if (op === "subscriptions.subscribe") {
          subscription = decodeSubscription(message.args);
          const query = decodeRequest({ op: subscription.op, args: subscription.args });
          if (query.op === "server.call") {
            if (query.args.mutationKey !== undefined) throw invalid();
            jsonBytes(query.args.args, runtimeByteLimits.serverArgsBytes, "tier2.args.bytes");
          }
          subscription = { ...subscription, args: query.args };
        } else if (op === "subscriptions.unsubscribe") {
          unsubscribeId = decodeUnsubscribe(message.args).id;
        } else if (op === "files.download") {
          const download = decodeHandleDownload(message.args);
          downloadFilename = download.filename;
          request = decodeRequest({ op: "files.redeem", args: { handle: download.handle } });
        } else
          request = decodeRequest({
            op:
              op === "download" ? "files.get" : op === "shared.download" ? "shared.files.get" : op,
            args: message.args
          });
      } catch (error) {
        throw error instanceof Refusal ? error : invalid();
      }
      if (request?.op === "server.call") {
        jsonBytes(request.args.args, runtimeByteLimits.serverArgsBytes, "tier2.args.bytes");
        // Keep the existing pending/byte reservations while held. Runtime admission and its
        // deadline start only after ready; neither a lost stream nor a failed bind replays work.
        await awaitExecution();
      }
      // Runtime checks a pinned document's server-bound operations against its viewer first.
      // `route.set` changes history without asking Runtime, so it checks the account through `me`.
      const me = pinned && op !== "me" && op !== "route.set" ? undefined : await identify();
      if (closed) return;
      if (request?.op === "server.call" && execution !== "ready") await awaitExecution();
      if (closed) return;
      let reply: Reply;
      if (subscriptionOperation) {
        if (!stream)
          throw new Refusal("not_available_on_public", "Public documents have no subscriptions.");
        if (subscription) stream.subscribe(subscription, size * 2);
        else stream.unsubscribe(unsubscribeId!);
        reply = { value: null, heldBytes: 0 };
      } else if (op === "route.set") {
        const next = new URL(location.href);
        next.pathname = base + path!;
        history.pushState(null, "", next);
        reply = { value: null, heldBytes: 0 };
      } else if (op === "me") reply = { value: me, heldBytes: 0 };
      else reply = await runtime(request!.op, request!.args, bytes);
      replyBytes = reply.heldBytes;
      if (closed) return;
      if (op === "files.download" && reply.bytes) {
        const file = reply.value as { name: string; contentType: string };
        void handleDownloads.add(
          downloadFilename ?? file.name.split("/").at(-1)!,
          reply.bytes,
          file.contentType
        );
        reply = { value: null, heldBytes: 0 };
      }
      if ((op === "download" || op === "shared.download") && reply.bytes) {
        // Blob storage is a second held copy until the transferred response buffer is released.
        reserve(reply.bytes.byteLength);
        const file = request!.args as { name: string };
        let url: string;
        try {
          url = URL.createObjectURL(new Blob([reply.bytes], { type: "application/octet-stream" }));
        } catch (error) {
          release(reply.bytes.byteLength);
          throw error;
        }
        const timer = window.setTimeout(() => {
          URL.revokeObjectURL(url);
          const download = downloads.get(url);
          if (download) {
            release(download.size);
            downloads.delete(url);
          }
        }, 10_000);
        downloads.set(url, { size: reply.bytes.byteLength, timer });
        const anchor = Object.assign(document.createElement("a"), {
          href: url,
          download: file.name.split("/").at(-1)!
        });
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        reply = { value: null, heldBytes: 0 };
      }
      send(
        {
          v: wire,
          id,
          kind: "result",
          value: reply.value,
          ...(reply.bytes ? { bytes: reply.bytes } : {})
        },
        reply.bytes ? [reply.bytes] : []
      );
      // Wire 1 acknowledges a set with null; this event then corrects the client's cached request.
      if (op === "route.set") announceRoute();
    } catch (error) {
      if (error instanceof HandlerRefusal)
        send({ v: wire, id, kind: "error", error: error.failure });
      else await failure(id, error instanceof Refusal ? error : lost());
    } finally {
      release(replyBytes);
      if (admitted) pending.delete(id);
      release(reserved);
    }
  };
  // Keys go to the focused document. The frame waits, unclickable and out of Tab order, until its
  // document's relay says hello; the shell's own relay, whose listeners run first, then shows it,
  // and it takes focus here, so the patch hears a key once it is on screen, before its load event.
  // Until then the shell's relay claims Mod+Shift+K. Shell UI that holds focus, such as the
  // starting cover, keeps it.
  const handOffKeys = () => {
    if (document.activeElement === null || document.activeElement === document.body) frame.focus();
  };
  // Desktop Chrome keeps the frame's document in its own process, and can leave the keys on the
  // shell's document instead: when the frame's new document settles its focus with the browser just
  // as the shell hands it the keys, or when a press meant for the frame reaches the shell. The
  // shell's window then takes focus holding nothing of its own. Its active element is still the
  // frame, where `frame.focus()` does nothing since the frame already is, or the body once the
  // frame has had the keys back this way before. Once that move has settled, give the frame the
  // keys for real; a move to shell UI, such as the switcher or the starting cover, has its own
  // active element by then.
  //
  // Only for focus the person didn't ask the shell for. A press on the shell's own content, such
  // as a download card's text, brings its focus within that press's own task, so it is skipped;
  // a press on the frame element is the one meant for the frame. So is a window that comes back
  // to text the person selected in the shell, as when they select it and switch tabs: only when
  // the shell held the keys as its window last lost focus, not once they went into the patch, by
  // a click or the shell's own hand-off. Firefox sends a window no blur when its frame takes
  // focus, so there the shell never learns they went, and a selection still showing keeps the keys
  // on any such return. And only text they can see and copy: a selection left in content since
  // hidden, such as a folded-away download card, copies nothing and holds nothing.
  let pressedShell = false;
  let keysLeftForFrame = false;
  window.addEventListener(
    "mousedown",
    (event) => {
      if (event.target === frame) return;
      pressedShell = true;
      setTimeout(() => (pressedShell = false));
    },
    true
  );
  window.addEventListener("blur", (event) => {
    if (event.target === window) keysLeftForFrame = document.activeElement === frame;
  });
  window.addEventListener("focus", (event) => {
    if (event.target !== window || pressedShell) return;
    setTimeout(() => {
      const active = document.activeElement;
      const shellHolds = active !== null && active !== document.body && active !== frame;
      const selected = !keysLeftForFrame && (getSelection()?.toString() ?? "") !== "";
      if (closed || shellHolds || selected || frame.hasAttribute("data-waiting")) return;
      frame.contentWindow?.focus();
    });
  });
  // The relay's window messages, apart from the port. They carry no authority: a document that
  // fakes one only takes focus it could take by being clicked, asks for Patchy's own switcher, or
  // names an address for Patchy to put to the person.
  let explained = false;
  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.origin !== "null") return;
    const link = linkMessageUrl(event.data);
    if (link !== undefined) return links.ask(link);
    const kind = switcherMessageKind(event.data, ["hello", "open"]);
    if (kind === "hello") return handOffKeys();
    if (kind !== "open") return;
    // Only ever opens: a patch can post this itself, and must not close the menu under the person.
    // A shell that loads a switcher says so on its frame; every company shell loads one, those
    // rendered before they said so included.
    if (frame.dataset.switcher !== undefined || frame.dataset.scope === "company")
      return openSwitcher(window);
    // `patchy dev` has no switcher, so it says once where the key went; a public page says nothing.
    if (frame.dataset.scope !== "local" || explained) return;
    explained = true;
    // oxlint-disable-next-line no-console -- for the builder who wonders where the key went.
    console.info("Mod+Shift+K is Patchy's switcher key; it never reaches the patch's own code.");
  });
  frame.addEventListener("load", () => {
    if (closed) return;
    if (issued) return stop();
    issued = true;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (event: MessageEvent<unknown>) => {
      void handle(event.data);
    };
    port.onmessageerror = stop;
    port.start();
    try {
      frame.contentWindow!.postMessage(
        {
          v: wire,
          kind: "bootstrap",
          nonce,
          route: frame.dataset.route ?? route(),
          handlerKinds: JSON.parse(frame.dataset.handlerKinds ?? "{}")
        },
        "*",
        [channel.port2]
      );
    } catch {
      notice("bootstrap_failed");
    }
    // On load too, for a document without the relay, or in case focus fell back to the shell's
    // body while the frame loaded.
    handOffKeys();
  });
  window.addEventListener("popstate", announceRoute);
  window.addEventListener("pagehide", stop, { once: true });
  const startStream = () => {
    if (stream || closed) return;
    stream = openDocumentStream({
      frame,
      patchId,
      versionId,
      base,
      documentId: nonce,
      tier,
      wire,
      principal,
      send: (data) => {
        if (ready) send({ v: wire, kind: "event", event: "stream", data });
      },
      notice,
      stale,
      executionState,
      reserve,
      release
    });
  };
  if (pinned) {
    const viewerId = frame.dataset.viewerId;
    if (!viewerId) return notice("bootstrap_failed");
    principal = { userId: viewerId };
    // Tier 2's stream carries the cold start, so it binds the company while the frame loads.
    if (tier === 2) startStream();
  }
  // Install the one-shot load handoff before permitting the initial document to load.
  frame.src = contentSrc;
}

// Back/forward caching resumes a document whose broker and client closed on pagehide.
// Reload for a fresh broker; pending work is never replayed and the old port stays closed.
addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
const back = document.getElementById("patch-back");
if (back instanceof HTMLAnchorElement && back.lastChild instanceof Text && document.referrer) {
  const from = new URL(document.referrer);
  if (from.origin === location.origin && (from.pathname === "/" || from.pathname === "/patches")) {
    back.href = from.pathname + from.search;
    back.lastChild.textContent = "Back";
  }
}
const frame = document.getElementById("patch");
if (frame instanceof HTMLIFrameElement) mount(frame);
