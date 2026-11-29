import * as GuestProtocol from "@patchy/api/guest";
import { canonicalArgs } from "@patchy/api/canonical-args";
import * as Schema from "effect/Schema";
import type { Json, Upload, ValueDescriptor } from "./config.js";
import type { MemberListOptions, MemberSearchOptions } from "./client.js";
import { decodeError, PatchyError } from "./clientError.js";
import { extractHandlerDescriptors, foldAgentArea } from "./handlerDescriptors.js";
import { InvalidManifestError } from "./invalidManifestError.js";
import { createPidgeonClient } from "./pidgeon.js";
import { createAttioClient } from "./attio.js";
import { createImapClient } from "./imap.js";
import { createGithubClient } from "./github.js";
import { createModelScheduler, createModelsClient } from "./models.js";
import { decodeHandlerError, isHandlerError } from "./handlerError.js";
import type { Handler, HandlerKindName } from "./server.js";

const decodeRequest = Schema.decodeUnknownSync(GuestProtocol.GuestRequest, {
  onExcessProperty: "error"
});
const decodeCallback = Schema.decodeUnknownSync(GuestProtocol.Callback, {
  onExcessProperty: "error"
});
const decodeCallbackReply = Schema.decodeUnknownSync(GuestProtocol.CallbackReply, {
  onExcessProperty: "error"
});
const decodeReply = Schema.decodeUnknownSync(GuestProtocol.GuestReply, {
  onExcessProperty: "error"
});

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

// Match the generated connection clients: Postgres's relations and schema namespaces, and the
// query member every integration has.
const connectionClient = (
  call: Call,
  connection: string,
  invalidRequest: (message: string) => never
) => {
  const rows = async (op: string, args: Readonly<Record<string, unknown>>) => {
    const value = await call(op, args);
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !("ok" in value) ||
      value.ok !== true ||
      !("rows" in value) ||
      !Array.isArray(value.rows)
    )
      throw new Error("Invalid Postgres callback reply.");
    return value.rows;
  };
  /** A committed write's reply: the rows it changed, and those it returned. */
  const written = async (op: string, args: Readonly<Record<string, unknown>>) => {
    const value = await call(op, args);
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !("affected" in value) ||
      typeof value.affected !== "number" ||
      !("rows" in value) ||
      !Array.isArray(value.rows)
    )
      throw new Error("Invalid Postgres callback reply.");
    return { affected: value.affected, rows: value.rows };
  };
  const relation = (schema: string, name: string) => {
    const identity = { connection, relation: { schema, name } };
    return {
      list: (options: object = {}) => call("postgres.list", { ...options, ...identity }),
      get: async (key: Json) => (await rows("postgres.get", { ...identity, key }))[0] ?? null,
      getMany: (keys: readonly Json[]) => rows("postgres.getMany", { ...identity, keys }),
      // Writes, which the generated client offers only where its snapshot allows them.
      insert: async (row: Json) =>
        (await written("postgres.insert", { ...identity, row })).rows[0] ?? null,
      update: async (key: Json, changes: Json) =>
        (await written("postgres.update", { ...identity, key, changes })).rows[0] ?? null,
      delete: async (key: Json) =>
        (await written("postgres.delete", { ...identity, key })).affected === 1
    };
  };
  type Shape = Readonly<
    Record<
      string,
      {
        readonly kind: string;
        readonly optional?: boolean;
        readonly isOptional?: boolean;
        readonly hasDefault?: boolean;
      }
    >
  >;
  const wireShape = (shape: Shape) =>
    Object.fromEntries(
      Object.entries(shape).map(([column, value]) => {
        if (
          value.kind === "ref" ||
          value.kind === "member" ||
          ("hasDefault" in value && value.hasDefault)
        )
          invalidRequest("Query shapes do not accept references, members or defaults.");
        if (
          !("isOptional" in value) &&
          Object.keys(value).some((key) => key !== "kind" && key !== "optional")
        )
          invalidRequest("Query shapes accept only kind and optional fields.");
        const optional = "isOptional" in value ? value.isOptional : value.optional;
        return [column, { kind: value.kind, ...(optional === undefined ? {} : { optional }) }];
      })
    );
  return new Proxy(Object.create(null) as Record<string, unknown>, {
    get(target, name: string | symbol) {
      if (typeof name !== "string") return undefined;
      if (Object.hasOwn(target, name)) return target[name];
      // Postgres SQL that changes data; a shape reads what it returns.
      if (name === "execute")
        return (target[name] = (sql: string, params: readonly Json[] = [], shape?: Shape) =>
          call("postgres.execute", {
            connection,
            sql,
            params,
            ...(shape === undefined ? {} : { shape: wireShape(shape) })
          }));
      if (name === "query") {
        // PostHog's query takes one request object; Postgres's takes SQL, parameters and a shape.
        // The host checks the alias's declared kind, so a mismatch is refused there.
        return (target[name] = (
          request:
            | string
            | {
                readonly name: string;
                readonly query: string;
                readonly values?: Readonly<Record<string, Json>>;
                readonly shape: Shape;
              },
          params?: readonly Json[],
          shape?: Shape
        ) =>
          typeof request === "string"
            ? call("postgres.query", {
                connection,
                sql: request,
                params,
                shape: wireShape(shape ?? {})
              })
            : call("posthog.query", {
                connection,
                name: request.name,
                query: request.query,
                ...(request.values === undefined ? {} : { values: request.values }),
                shape: wireShape(request.shape)
              }));
      }
      // A name is either a public relation or a non-public schema. Its next property selects it.
      const publicRelation = relation("public", name);
      const schemas = names((table) => relation(name, table));
      return (target[name] = new Proxy(publicRelation, {
        get(operations, member: string | symbol) {
          if (typeof member !== "string") return undefined;
          if (!Object.hasOwn(operations, member)) return schemas[member];
          const operation = operations[member as keyof typeof operations];
          // A schema can itself contain a relation named get, getMany or list.
          if (!Object.hasOwn(operation, "list")) Object.assign(operation, schemas[member]);
          return operation;
        }
      }));
    }
  });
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
 * Shared stores and Pidgeon, Attio, IMAP and GitHub connections come by alias, since their clients
 * differ from a table's and a Postgres connection's; model roles by alias with their kind.
 *
 * Modules that break the handler contract, such as a name two agent files export, are refused
 * by answering every request with the refusal. A throw here would reach inspection only as a
 * bundle that failed to load, losing the message that names the fix.
 */
export function createGuest(
  modules: Modules,
  sharedStores: readonly string[] = [],
  agentFiles: Modules = {},
  pidgeon: readonly string[] = [],
  attio: readonly string[] = [],
  imap: readonly string[] = [],
  github: readonly string[] = [],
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
      let input: GuestProtocol.GuestRequest;
      try {
        input = decodeRequest(await request.json());
      } catch {
        return json(failure("invalid_request", "Invalid guest request."));
      }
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
              const reply = decodeReply({
                ok: false,
                source: "handler",
                code: error.code,
                ...(error.details === undefined ? {} : { details: error.details })
              });
              if (!reply.ok) return reply;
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
        const operation = decodeCallback({
          op,
          args: JSON.parse(canonicalArgs(args)),
          ...(body === undefined ? {} : { body })
        });
        // workerd refuses RPC arguments over 32 MiB before the loader's cap can answer, so an
        // over-cap body gets the loader's refusal here. The loader still enforces the cap.
        const received =
          (body?.bytes.byteLength ?? 0) > GuestProtocol.callbackFileLimit.value
            ? GuestProtocol.callbackFileTooLarge
            : await callbacks.call(operation);
        if (received === null || typeof received !== "object")
          throw new Error("Invalid callback reply.");
        // RPC adds disposal metadata to the envelope; it is not part of the wire data.
        const { [Symbol.dispose]: dispose, ...wire } = received as Record<PropertyKey, unknown>;
        let reply: GuestProtocol.CallbackReply;
        try {
          reply = decodeCallbackReply(wire);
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
                  : pidgeon.includes(connection)
                    ? createPidgeonClient(connection, call, "send")
                    : attio.includes(connection)
                      ? createAttioClient(connection, call)
                      : imap.includes(connection)
                        ? createImapClient(connection, call)
                        : github.includes(connection)
                          ? createGithubClient(connection, call)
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
        reply = decodeReply({ ok: true, value });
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
