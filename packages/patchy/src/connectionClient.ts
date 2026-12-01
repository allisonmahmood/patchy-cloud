import type { Json } from "./config.js";
type Call = (op: string, args: Readonly<Record<string, unknown>>) => Promise<Json>;
const names = <T>(make: (name: string) => T): Readonly<Record<string, T>> =>
  new Proxy(Object.create(null) as Record<string, T>, {
    get(target, name: string | symbol) {
      if (typeof name !== "string") return undefined;
      if (!Object.hasOwn(target, name)) target[name] = make(name);
      return target[name];
    }
  });

// Match the generated connection clients: Postgres's relations and schema namespaces, and the
// query member every integration has.
export const connectionClient = (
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
  const relation = (schema: string, name: string) => {
    const identity = { connection, relation: { schema, name } };
    return {
      list: (options: object = {}) => call("postgres.list", { ...options, ...identity }),
      get: async (key: Json) => (await rows("postgres.get", { ...identity, key }))[0] ?? null,
      getMany: (keys: readonly Json[]) => rows("postgres.getMany", { ...identity, keys })
    };
  };
  return new Proxy(Object.create(null) as Record<string, unknown>, {
    get(target, name: string | symbol) {
      if (typeof name !== "string") return undefined;
      if (Object.hasOwn(target, name)) return target[name];
      if (name === "query") {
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
              return [
                column,
                { kind: value.kind, ...(optional === undefined ? {} : { optional }) }
              ];
            })
          );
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
