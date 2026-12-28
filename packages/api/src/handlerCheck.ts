// What a handler's contract may say, without its schemas: every tool's server bundle carries this,
// and evaluating Effect Schema there was most of each load. Keep this module free of it.
// handlers.ts has the schemas, and handlerCheck.test.ts holds these checks to them.
import type { HandlerDescriptor, HandlerSchema } from "./handlers.js";

const moduleNamePattern = "[a-zA-Z_$][a-zA-Z0-9_$-]*";
const moduleName = new RegExp(`^${moduleNamePattern}$`);
const handlerName = new RegExp(`^${moduleNamePattern}\\.[a-zA-Z_$][a-zA-Z0-9_$]*$`);
/** One server/*.ts filename stem, without an extension or directory traversal. */
export const isModuleName = (name: string): boolean => moduleName.test(name);
/** One server module and one named export, without directory traversal. */
export const isHandlerName = (name: string): boolean => handlerName.test(name);
export const isRowTable = (name: string): boolean => /^[a-z][a-zA-Z0-9]{0,62}$/.test(name);

/** How to fix `server/agent.ts`, whose handlers would clash with the agent area's names. */
export const serverAgentModuleFix = "Agent tools live in agent/; move these exports there.";
export const defaultProblem = "Defaults are allowed only on table columns.";
export const emptyFieldProblem = "Field names must not be empty.";
export const repeatedValueProblem = "Enum values must be distinct.";

/**
 * The first value a page handler's contract can't hold. An agent tool may hold no upload or file
 * handle anywhere, which the agent area check refuses with its tool and fix, so its positions
 * aren't checked here.
 */
const schemaProblem = (
  schema: HandlerSchema,
  handler: Pick<HandlerDescriptor, "kind" | "agentTool">,
  position: "args" | "result",
  field: boolean
): string | undefined => {
  if (schema.optional === true && !field) return "Only object and argument fields may be optional.";
  switch (schema.kind) {
    case "fileHandle":
      return position === "result" || handler.agentTool === true
        ? undefined
        : "File handles are allowed only in handler results.";
    case "upload":
      return (position === "args" && handler.kind === "action") || handler.agentTool === true
        ? undefined
        : "Uploads are allowed only in action arguments.";
    case "object":
      for (const child of Object.values(schema.fields)) {
        const problem = schemaProblem(child, handler, position, true);
        if (problem !== undefined) return problem;
      }
      return undefined;
    case "array":
      return schemaProblem(schema.element, handler, position, false);
    case "nullable":
      return schemaProblem(schema.value, handler, position, false);
    default:
      return undefined;
  }
};

/** What a well-formed descriptor still may not say: the rules across its parts. */
export const contractProblem = (handler: HandlerDescriptor): string | undefined => {
  if (handler.readOnly === true && handler.kind !== "action")
    return "Only actions may be read-only.";
  for (const field of Object.values(handler.args)) {
    const problem = schemaProblem(field, handler, "args", true);
    if (problem !== undefined) return problem;
  }
  return schemaProblem(handler.result, handler, "result", false);
};

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const present = (value: Fields, key: string) => Object.hasOwn(value, key);
/** `every`, but an empty slot counts: it is skipped otherwise, and JSON writes it as null. */
const isEvery = (values: readonly unknown[], check: (value: unknown) => boolean) =>
  Array.from(values).every(check);
/** Each kind's own key beside `kind`, `optional` and `description`. */
const ownKeys: Readonly<Record<string, string | undefined>> = Object.assign(Object.create(null), {
  text: undefined,
  integer: undefined,
  number: undefined,
  boolean: undefined,
  timestamp: undefined,
  json: undefined,
  fileHandle: undefined,
  upload: undefined,
  object: "fields",
  array: "element",
  enum: "values",
  nullable: "value",
  row: "table"
});

const fieldsProblem = (value: unknown, at: string): string | undefined => {
  if (!isFields(value)) return `Expected fields at ${at}.`;
  for (const [name, field] of Object.entries(value)) {
    if (name === "") return emptyFieldProblem;
    const problem = nodeProblem(field, `${at}.${name}`);
    if (problem !== undefined) return problem;
  }
  return undefined;
};
const nodeProblem = (value: unknown, at: string): string | undefined => {
  if (!isFields(value) || typeof value.kind !== "string" || !(value.kind in ownKeys))
    return `Expected a value schema at ${at}.`;
  if (present(value, "default")) return defaultProblem;
  const own = ownKeys[value.kind];
  for (const key of Object.keys(value))
    if (key !== "kind" && key !== "optional" && key !== "description" && key !== own)
      return `Unexpected ${key} at ${at}.`;
  if (present(value, "optional") && value.optional !== true) return `Invalid optional at ${at}.`;
  if (present(value, "description") && typeof value.description !== "string")
    return `Invalid description at ${at}.`;
  switch (value.kind) {
    case "object":
      return fieldsProblem(value.fields, at);
    case "array":
      return nodeProblem(value.element, `${at}[]`);
    case "nullable":
      return nodeProblem(value.value, at);
    case "row":
      return typeof value.table === "string" && isRowTable(value.table)
        ? undefined
        : `Invalid row table name at ${at}.`;
    case "enum": {
      const { values } = value;
      if (
        !Array.isArray(values) ||
        values.length === 0 ||
        !isEvery(values, (item) => typeof item === "string")
      )
        return `Expected at least one text value at ${at}.`;
      return new Set(values).size === values.length ? undefined : repeatedValueProblem;
    }
    default:
      return undefined;
  }
};

const descriptorKeys = new Set([
  "kind",
  "description",
  "readOnly",
  "agentTool",
  "guest",
  "args",
  "result",
  "errors"
]);
/**
 * A copy of what the schemas read from an object: its own entries, and any of `keys` it inherits.
 * Never through `toJSON` or an iterator, which could say something else.
 */
const readKeys = (value: Fields, keys: Iterable<string>): Record<string, unknown> => {
  const copy: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  for (const key of keys) if (!present(copy, key) && key in value) copy[key] = value[key];
  return copy;
};
/** By index, as the schema reads a list: walking it would ask the list what it holds. */
const copyList = (value: unknown): unknown =>
  Array.isArray(value)
    ? Array.from({ length: value.length }, (_, index): unknown => value[index])
    : value;
const copyFields = (value: unknown): unknown =>
  isFields(value)
    ? Object.fromEntries(Object.entries(value).map(([name, field]) => [name, copyNode(field)]))
    : value;
const copyNode = (value: unknown): unknown => {
  if (!isFields(value)) return value;
  const own = typeof value.kind === "string" ? ownKeys[value.kind] : undefined;
  const copy = readKeys(value, ["kind", "optional", "description", ...(own ? [own] : [])]);
  if (own === undefined || !present(copy, own)) return copy;
  if (own === "fields") copy[own] = copyFields(copy[own]);
  else if (own === "values") copy[own] = copyList(copy[own]);
  else if (own !== "table") copy[own] = copyNode(copy[own]);
  return copy;
};
/**
 * One handler's contract as a value of its own, to check and to keep: the lists and fields a
 * builder was given stay the author's to change. Throws for one that refers to itself.
 */
export const copyDescriptor = (value: unknown): unknown => {
  if (!isFields(value)) return value;
  const copy = readKeys(value, descriptorKeys);
  if (present(copy, "args")) copy.args = copyFields(copy.args);
  if (present(copy, "result")) copy.result = copyNode(copy.result);
  if (present(copy, "errors")) copy.errors = copyList(copy.errors);
  return copy;
};
/** Why a value isn't one handler's contract, or undefined when it is. */
export const descriptorProblem = (value: unknown): string | undefined => {
  if (!isFields(value)) return "Expected a handler descriptor.";
  for (const key of Object.keys(value))
    if (!descriptorKeys.has(key)) return `Unexpected ${key} on a handler.`;
  if (value.kind !== "query" && value.kind !== "mutation" && value.kind !== "action")
    return "A handler is a query, a mutation or an action.";
  if (present(value, "description") && typeof value.description !== "string")
    return "A handler's description is text.";
  for (const mark of ["readOnly", "agentTool", "guest"])
    if (present(value, mark) && value[mark] !== true) return `${mark} is true or left out.`;
  if (
    present(value, "errors") &&
    !(
      Array.isArray(value.errors) &&
      isEvery(value.errors, (code) => typeof code === "string" && code !== "")
    )
  )
    return "A handler's errors are a list of codes.";
  return (
    fieldsProblem(value.args, "args") ??
    nodeProblem(value.result, "result") ??
    contractProblem(value as unknown as HandlerDescriptor)
  );
};
