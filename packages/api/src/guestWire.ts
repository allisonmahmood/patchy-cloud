// The guest wire without its schemas: what runs inside a workerd process. Evaluating Effect Schema
// there cost most of every process start and tool load, so keep this module free of it. guest.ts
// has the schemas, and guestWire.test.ts holds these checks to them.
import { canonicalArgs } from "./canonicalArgs.js";
import type * as Guest from "./guest.js";
import type { RuntimeFailure } from "./runtime.js";
import { runtimeCodes } from "./runtimeCodes.js";
import { isContentType, isFileName } from "./text.js";

export { contentTypeProblem, isContentType } from "./text.js";

/** Private execution wire, never mounted on the public HttpApi. Stored versions retain it. */
export const wireVersion = 1;
export const compatibilityDate = "2026-09-24";
export const workerdVersion = "1.20261128.1";
// This date enables Node compatibility by default; wire 1 explicitly refuses it.
export const compatibilityFlags = ["no_nodejs_compat", "no_nodejs_compat_v2"] as const;
/** `limitRefusal` of `tier2.callbacks.fileBytes`, written out: its registry would ride in every tool. */
export const callbackFileLimit = {
  code: "too_large",
  scope: "viewer",
  limitId: "tier2.callbacks.fileBytes",
  value: 20_971_520
} as const;
/** The refusal of a callback body over the cap, given inside workerd before the host sees it. */
export const callbackFileTooLarge = {
  ok: false,
  source: "patchy",
  error: "The file exceeds the callback byte limit.",
  ...callbackFileLimit
} as const satisfies RuntimeFailure;

/** What one model call's arguments may take, refused before they are read or sent anywhere. */
export const modelIngressLimit = {
  code: "too_large",
  scope: "viewer",
  limitId: "models.ingress.bytes",
  value: 1_048_576
} as const;
/**
 * The refusal of a model call past `models.ingress.bytes`, with nothing sent: the loader gives it
 * before sending, and the host as it reads, in these words.
 */
export const modelIngressTooLarge = {
  ok: false,
  source: "patchy",
  error: "The model call exceeds models.ingress.bytes, so nothing was sent.",
  ...modelIngressLimit,
  details: { sent: false }
} as const satisfies RuntimeFailure;
/**
 * The execution task's proxy's own refusal of a model call past the cap, before or as it reads:
 * only a loader that didn't measure the call sends one, so its words say where it was stopped.
 */
export const modelIngressAtProxy = {
  ...modelIngressTooLarge,
  error:
    "The model call exceeds models.ingress.bytes at the execution task's proxy, so nothing was sent."
} as const satisfies RuntimeFailure;
/** The status a page sees for a refusal an execution task gave, by its code. */
export const refusalStatus = (code: RuntimeFailure["code"]): number =>
  code === "busy"
    ? 429
    : code === "too_large"
      ? 413
      : code === "access_denied"
        ? 403
        : code === "invalid_request"
          ? 400
          : code === "timeout"
            ? 504
            : 503;

/** The distinct refusals one attempt's record holds; past it, a further one isn't relayed. */
export const executionRefusalLimit = 32;
/**
 * What makes a record's refusal distinct: its words and its operation, so two operations given
 * the same refusal are both kept and a host can see it can't tell which one a guest relayed.
 */
export const refusalKey = (refusal: Guest.ExecutionRefusal): string =>
  canonicalArgs([refusal.operation, refusal.failure]);

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** No key outside `keys`, as the schemas' strict decode refuses one. */
const only = (value: Fields, keys: ReadonlySet<string>) =>
  Object.keys(value).every((key) => keys.has(key));
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const optional = (value: Fields, key: string, check: (value: unknown) => boolean) =>
  !Object.hasOwn(value, key) || check(value[key]);

const holds = (value: unknown): boolean => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  // JSON text can spell a number too big to hold, which reads back as infinite.
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) {
    // By index: every array method skips an empty slot, and JSON writes it as null.
    for (let index = 0; index < value.length; index++) if (!holds(value[index])) return false;
    return true;
  }
  // Effect's rule for a plain object, another realm's included: nothing behind its prototype.
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === null || Object.getPrototypeOf(prototype) === null) &&
    Object.values(value).every(holds)
  );
};
/**
 * Whether JSON holds a value exactly: one handler code made, or one a structured clone carried,
 * which can hold more than JSON does.
 */
export const isJson = (value: unknown): boolean => {
  try {
    return holds(value);
  } catch {
    // Nested without end, or deeper than JSON.stringify could follow.
    return false;
  }
};
const isJsonFields = (value: unknown): value is Fields => isFields(value) && isJson(value);

const codes = new Set<unknown>(runtimeCodes);
const scopes = new Set<unknown>(["viewer", "patch", "company", "host"]);
const successKeys = new Set(["ok", "value", "revisions"]);
const handlerKeys = new Set(["ok", "source", "code", "details"]);
const refusalKeys = new Set([
  "ok",
  "source",
  "error",
  "code",
  "scope",
  "limitId",
  "value",
  "retryAfter",
  "details",
  "correlationId",
  "operation"
]);
/** Whether a parsed JSON body is a runtime reply: a guest's answer, or a host's to a callback. */
export const isReply = (value: unknown): value is Guest.GuestReply => {
  if (!isFields(value)) return false;
  if (value.ok === true)
    return (
      Object.hasOwn(value, "value") &&
      only(value, successKeys) &&
      isJson(value.value) &&
      optional(
        value,
        "revisions",
        (revisions) =>
          isFields(revisions) && Object.values(revisions).every((at) => typeof at === "string")
      )
    );
  if (value.ok !== false) return false;
  if (value.source === "handler")
    return isText(value.code) && only(value, handlerKeys) && optional(value, "details", isJson);
  return (
    value.source === "patchy" &&
    typeof value.error === "string" &&
    codes.has(value.code) &&
    only(value, refusalKeys) &&
    optional(value, "scope", (scope) => scopes.has(scope)) &&
    optional(value, "limitId", isText) &&
    optional(value, "value", Number.isFinite) &&
    optional(value, "retryAfter", (after) => Number.isFinite(after) && Number(after) >= 0) &&
    optional(value, "details", isJsonFields) &&
    optional(value, "correlationId", isText) &&
    optional(value, "operation", isText)
  );
};

const bodyKeys = new Set(["bytes", "contentType", "name"]);
const isFile = (body: unknown): boolean =>
  isFields(body) &&
  only(body, bodyKeys) &&
  body.bytes instanceof Uint8Array &&
  typeof body.contentType === "string" &&
  isContentType(body.contentType) &&
  optional(body, "name", (name) => typeof name === "string" && isFileName(name));
const callbackKeys = new Set(["op", "args", "body"]);
/** Whether a guest's callback names an operation, with JSON arguments and at most one file. */
export const isCallback = (value: unknown): value is Guest.Callback =>
  isFields(value) &&
  only(value, callbackKeys) &&
  isText(value.op) &&
  isJsonFields(value.args) &&
  optional(value, "body", isFile);

const fileReplyKeys = new Set(["ok", "body"]);
/** Whether a callback's answer is a runtime reply or a file. */
export const isCallbackReply = (value: unknown): value is Guest.CallbackReply =>
  isReply(value) ||
  (isFields(value) && value.ok === true && only(value, fileReplyKeys) && isFile(value.body));
