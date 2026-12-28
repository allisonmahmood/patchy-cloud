import { createIntegrationClient } from "./integrationGuest.generated.js";
import type { IntegrationName } from "./integrations.generated.js";
import { connectionClient } from "./connectionClient.js";
import type * as GuestProtocol from "@patchy/api/guest";
import * as GuestWire from "@patchy/api/guest-wire";
import { canonicalArgs } from "@patchy/api/canonical-args";
import type { Json, Upload, ValueDescriptor } from "./config.js";
import type { MemberListOptions, MemberSearchOptions } from "./client.js";
import { decodeError, PatchyError } from "./clientError.js";
import { extractHandlerDescriptors, foldAgentArea } from "./handlerDescriptors.js";
import { InvalidManifestError } from "./invalidManifestError.js";
import { createModelScheduler, createModelsClient } from "./models.js";
import { decodeHandlerError, isHandlerError } from "./handlerError.js";
import type { Handler, HandlerKindName } from "./server.js";

type Failure = Extract<GuestProtocol.GuestReply, { readonly ok: false }>;
type FileBody = NonNullable<GuestProtocol.Callback["body"]>;
type Callback = (
  op: string,
  args: Readonly<Record<string, unknown>>,
  body?: FileBody
) => Promise<GuestProtocol.CallbackReply>;
type Call = (op: string, args: Readonly<Record<string, unknown>>) => Promise<Json>;
type Definition = Handler<HandlerKindName, Readonly<Record<string, Json>>, unknown>;

interface GuestContext {
  readonly props: {
    readonly invocationId?: string;
    readonly callbacks?: {
      call(operation: unknown): Promise<unknown>;
    };
  };
}

const failure = (code: "invalid_request" | "handler_failed", error: string): Failure => ({
  ok: false,
  source: "patchy",
  code,
  error
});
const handlerFailed = () => failure("handler_failed", "The handler failed.");
// Two 2,048-code-unit fields stay below the 32 KiB tier2.log.bytes contract,
// even at JSON's worst case of six bytes per code unit, with room for framing.
const diagnosticText = (value: string): string => {
  if (value.length <= 2048) return value;
  const last = value.charCodeAt(2047);
  const end = last >= 0xd800 && last <= 0xdbff ? 2047 : 2048;
  return `${value.slice(0, end)} [truncated]`;
};
const json = (value: GuestProtocol.GuestReply | GuestProtocol.InspectionReply) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

/** Names come from the generated context types; the host checks declarations and authority. */
const names = <T>(make: (name: string) => T): Readonly<Record<string, T>> =>
  new Proxy(Object.create(null) as Record<string, T>, {
    get(target, name: string | symbol) {
      if (typeof name !== "string") return undefined;
      if (!Object.hasOwn(target, name)) target[name] = make(name);
      return target[name];
    }
  });

const table = (call: Call, name: string, writable: boolean) => {
  const read = {
    get: (id: string) => call("tables.get", { table: name, id }),
    getMany: (ids: readonly string[]) => call("tables.getMany", { table: name, ids }),
    list: (options: object = {}) => call("tables.list", { ...options, table: name })
  };
  return writable
    ? {
        ...read,
        insert: (row: Json) => call("tables.insert", { table: name, row }),
        insertMany: (rows: readonly Json[]) => call("tables.insertMany", { table: name, rows }),
        update: (id: string, patch: Json) => call("tables.update", { table: name, id, patch }),
        delete: (id: string) => call("tables.delete", { table: name, id })
      }
    : read;
};

const shared = (call: Call, alias: string) => ({
  get: (id: string) => call("shared.get", { alias, id }),
  getMany: (ids: readonly string[]) => call("shared.getMany", { alias, ids }),
  list: (options: object = {}) => call("shared.list", { ...options, alias })
});

const members = (call: Call) => ({
  list: (options: MemberListOptions = {}) => call("members.list", { ...options }),
  search: (text: string | MemberSearchOptions, options: MemberListOptions = {}) =>
    call("members.search", typeof text === "string" ? { ...options, text } : { ...text }),
  get: (id: string) => call("members.get", { id }),
  getMany: (ids: readonly string[]) => call("members.getMany", { ids })
});

const sharedStore = (call: Call, callback: Callback, alias: string, bytes: boolean) => {
  const read = {
    list: (options: object = {}) => call("shared.files.list", { ...options, alias }),
    stat: (name: string) => call("shared.files.stat", { alias, name })
  };
  return bytes
    ? {
        ...read,
        async get(name: string) {
          const reply = await callback("shared.files.get", { alias, name });
          if (!reply.ok || !("body" in reply)) throw new Error("Invalid file callback reply.");
          return reply.body.bytes;
        }
      }
    : read;
};

const fileStore = (call: Call, callback: Callback, store: string, writable: boolean) => {
  const read = {
    list: (options: object = {}) => call("files.list", { ...options, store }),
    stat: (name: string) => call("files.stat", { store, name })
  };
  return writable
    ? {
        ...read,
        async get(name: string) {
          const reply = await callback("files.get", { store, name });
          if (!reply.ok || !("body" in reply)) throw new Error("Invalid file callback reply.");
          return reply.body.bytes;
        },
        async put(
          name: string,
          input: Uint8Array | ArrayBuffer | Blob | Upload,
          options?: { readonly contentType: string }
        ) {
          if ("token" in input) return call("files.put", { store, name, upload: input });
          const bytes =
            input instanceof Uint8Array
              ? input
              : new Uint8Array(input instanceof ArrayBuffer ? input : await input.arrayBuffer());
          const contentType =
            options?.contentType ||
            (input instanceof Blob ? input.type : "") ||
            "application/octet-stream";
          const reply = await callback(
            "files.put",
            { store, name, contentType },
            {
              bytes,
              contentType
            }
          );
          if (!reply.ok || !("value" in reply)) throw new Error("Invalid file callback reply.");
          return reply.value;
        },
        delete: (name: string) => call("files.delete", { store, name })
      }
    : read;
};

const containsUpload = (descriptor: ValueDescriptor): boolean => {
  switch (descriptor.kind) {
    case "upload":
      return true;
    case "nullable":
      return containsUpload(descriptor.value);
    case "array":
      return containsUpload(descriptor.element);
    case "object":
      return Object.values(descriptor.fields).some(containsUpload);
    default:
      return false;
  }
};

/** Resolve capabilities before application code sees their authoritative metadata. */
const resolveUploads = async (
  descriptor: ValueDescriptor,
  value: Json | undefined,
  call: Call
): Promise<Json | undefined> => {
  if (value === undefined || value === null || !containsUpload(descriptor)) return value;
  switch (descriptor.kind) {
    case "upload":
      return call("files.inspectUpload", { upload: value });
    case "nullable":
      return resolveUploads(descriptor.value, value, call);
    case "array": {
      const values = value as readonly Json[];
      const resolved: Json[] = [];
      for (const item of values)
        resolved.push((await resolveUploads(descriptor.element, item, call))!);
      return resolved;
    }
    case "object": {
      const fields = value as Readonly<Record<string, Json>>;
      const resolved: Record<string, Json> = {};
      for (const [name, field] of Object.entries(descriptor.fields)) {
        const item = await resolveUploads(field, fields[name], call);
        if (item !== undefined) resolved[name] = item;
      }
      return resolved;
    }
    default:
      return value;
  }
};

type Modules = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** Each handler by name, with its descriptor and the function the guest runs. */
const dispatch = (modules: Modules, agentFiles: Modules) => {
  const agentArea = foldAgentArea(agentFiles);
  const descriptors = extractHandlerDescriptors(modules, agentArea);
  // An older version's server module named agent keeps its handlers when there is no agent area.
  const definitions: Modules =
    Object.keys(agentArea).length === 0 ? modules : { ...modules, agent: agentArea };
  return new Map(
    Object.entries(descriptors).map(([name, descriptor]) => {
      const dot = name.indexOf(".");
      const definition = definitions[name.slice(0, dot)]![name.slice(dot + 1)] as Definition;
      return [name, { descriptor, handler: definition.handler }] as const;
    })
  );
};

/**
 * Worker entry for server bundles, without importing privileged Workers APIs. The build passes
 * `server/` modules by name and `agent/` files by filename stem; the files fold into `agent`.
 * Shared stores come by alias, and integration connections and model roles by alias with their
 * kind, since their clients differ from a table's. An alias is looked up as an own property only,
 * so one named like an object builtin (`constructor`) still gets its connection's client.
 *
 * Modules that break the handler contract, such as a name two agent files export, are refused
 * by answering every request with the refusal. A throw here would reach inspection only as a
 * bundle that failed to load, losing the message that names the fix.
 */
export function createGuest(
  modules: Modules,
  sharedStores: readonly string[] = [],
  agentFiles: Modules = {},
  integrations: Readonly<Record<string, IntegrationName>> = {},
  models: Readonly<Record<string, "decision" | "text">> = {}
) {
  let handlers: ReturnType<typeof dispatch>;
  try {
    handlers = dispatch(modules, agentFiles);
  } catch (error) {
    if (!(error instanceof InvalidManifestError)) throw error;
    // workerd allows a Response only while handling a request, not at module load.
    const refusal = failure("invalid_request", error.message);
    return { fetch: async () => json(refusal) };
  }

  return {
    async fetch(request: Request, _env: unknown, ctx: GuestContext): Promise<Response> {
      // The loader builds this request from one its supervisor decoded; no one else can send one.
      const input = (await request.json()) as GuestProtocol.GuestRequest;
      if (input.wire !== GuestWire.wireVersion)
        return json(failure("invalid_request", "Invalid guest request."));
      if (input.type === "describe")
        return json({
          ok: true,
          handlers: Object.fromEntries(
            [...handlers].map(([name, entry]) => [name, entry.descriptor])
          )
        });
      const entry = handlers.get(input.handler);
      if (entry === undefined) return json(failure("invalid_request", "Unknown handler."));
      const callbacks = ctx.props.callbacks;
      if (callbacks === undefined || !ctx.props.invocationId)
        return json(failure("invalid_request", "Missing invocation callbacks."));

      const refusals = new WeakMap<Error, Failure>();
      const invalidRequest = (message: string): never => {
        const details = {};
        const error = new PatchyError("invalid_request", message, details);
        refusals.set(error, {
          ...failure("invalid_request", message),
          details
        });
        throw error;
      };
      const errorReply = (error: unknown): Failure => {
        if (error instanceof Error) {
          const refused = refusals.get(error);
          if (refused !== undefined) return refused;
          if (
            "code" in error &&
            typeof error.code === "string" &&
            isHandlerError(error, error.code) &&
            entry.descriptor.errors?.includes(error.code)
          ) {
            try {
              if (error.code === "" || !GuestWire.isJson(error.details ?? null))
                return handlerFailed();
              return {
                ok: false,
                source: "handler",
                code: error.code,
                ...(error.details === undefined ? {} : { details: error.details })
              };
            } catch {
              return handlerFailed();
            }
          }
        }
        return handlerFailed();
      };
      let active = true;
      const callback: Callback = async (op, args, body) => {
        if (!active) throw new Error("The invocation has ended.");
        const operation = {
          op,
          args: JSON.parse(canonicalArgs(args)) as GuestProtocol.Callback["args"],
          ...(body === undefined ? {} : { body })
        };
        if (!GuestWire.isCallback(operation))
          throw new Error(
            body === undefined || GuestWire.isContentType(body.contentType)
              ? `Malformed ${op} call.`
              : `Malformed ${op} call. ${GuestWire.contentTypeProblem}`
          );
        // workerd refuses RPC arguments over 32 MiB before the loader's cap can answer, so an
        // over-cap body gets the loader's refusal here. The loader still enforces the cap.
        const received =
          (body?.bytes.byteLength ?? 0) > GuestWire.callbackFileLimit.value
            ? GuestWire.callbackFileTooLarge
            : await callbacks.call(operation);
        if (received === null || typeof received !== "object")
          throw new Error("Invalid callback reply.");
        // RPC adds disposal metadata to the envelope; it is not part of the wire data.
        const { [Symbol.dispose]: dispose, ...wire } = received as Record<PropertyKey, unknown>;
        const reply: unknown = wire;
        try {
          if (!GuestWire.isCallbackReply(reply)) throw new Error("Invalid callback reply.");
        } finally {
          if (typeof dispose === "function") dispose.call(received);
        }
        if (!reply.ok) {
          const error =
            decodeHandlerError(reply) ?? decodeError(reply, op) ?? new Error("Callback refused.");
          refusals.set(error, reply);
          throw error;
        }
        return reply;
      };
      const call: Call = async (op, args) => {
        const reply = await callback(op, args);
        if (!reply.ok || !("value" in reply)) throw new Error("Invalid JSON callback reply.");
        return reply.value;
      };
      const pendingLogs: Promise<Failure | undefined>[] = [];
      const kind = entry.descriptor.kind;
      // One scheduler for every role alias the invocation uses.
      const scheduler = createModelScheduler(call);
      // A read-only action keeps an action's writes here, so one forced past its types reaches
      // the host, which refuses it. Only an agent's call names its agent; a page's is null.
      const context = {
        viewer: input.viewer,
        agent: input.agent ?? null,
        tables: names((name) => table(call, name, kind !== "query")),
        members: members(call),
        log(message: string, details?: Json): void {
          pendingLogs.push(
            call("log", { message, ...(details === undefined ? {} : { details }) }).then(
              () => undefined,
              errorReply
            )
          );
        },
        ...(kind === "mutation"
          ? {}
          : {
              shared: names((alias) =>
                sharedStores.includes(alias)
                  ? sharedStore(call, callback, alias, kind === "action")
                  : shared(call, alias)
              ),
              files: names((store) => fileStore(call, callback, store, kind === "action"))
            }),
        ...(kind !== "action"
          ? {}
          : {
              // A read connection's write is refused by the host; its types offer none.
              connections: names((connection) =>
                Object.hasOwn(models, connection)
                  ? createModelsClient(connection, models[connection]!, scheduler)
                  : Object.hasOwn(integrations, connection)
                    ? createIntegrationClient(
                        integrations[connection]!,
                        connection,
                        call,
                        invalidRequest
                      )
                    : connectionClient(call, connection, invalidRequest)
              ),
              run: names((module) =>
                names(
                  (name) =>
                    (args: Readonly<Record<string, Json>> = {}) =>
                      call("server.call", { handler: `${module}.${name}`, args })
                )
              )
            })
      };
      let reply: GuestProtocol.GuestReply;
      try {
        const args =
          kind === "action"
            ? await resolveUploads(
                { kind: "object", fields: entry.descriptor.args },
                input.args,
                call
              )
            : input.args;
        let value: unknown;
        try {
          value = await entry.handler(context as never, args as Readonly<Record<string, Json>>);
        } finally {
          // The handler is done: model calls still waiting are never sent, even while its
          // diagnostics and logs are written.
          scheduler.end();
        }
        if (!GuestWire.isJson(value))
          throw new TypeError("The handler returned a value JSON can't hold.");
        reply = { ok: true, value: value as Json };
      } catch (error) {
        scheduler.end();
        reply = errorReply(error);
        if (!reply.ok && reply.source === "patchy" && reply.code === "handler_failed") {
          // Diagnostics travel only to the private, bounded invocation log.
          // Failure to write diagnostics never replaces the generic handler failure.
          try {
            await call("log", {
              message: diagnosticText(
                error instanceof Error ? error.message : "The handler threw a non-Error value."
              ),
              ...(error instanceof Error && error.stack !== undefined
                ? { details: { stack: diagnosticText(error.stack) } }
                : {})
            });
          } catch {
            // The host may already have fenced the invocation.
          }
        }
      }
      let logFailure: Failure | undefined;
      // log() is synchronous to handlers, but its callbacks belong to this invocation's reply.
      for (let index = 0; index < pendingLogs.length; index++) {
        const refused = await pendingLogs[index];
        logFailure ??= refused;
      }
      active = false;
      try {
        return json(logFailure ?? reply);
      } catch {
        return json(handlerFailed());
      }
    }
  };
}
