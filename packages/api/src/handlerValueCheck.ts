import * as Schema from "effect/Schema";
import type { HandlerSchema } from "./handlers.js";
import {
  isoTimestampProblem,
  isPostgresJson,
  isPostgresText,
  type TableDefinition
} from "./schemas.js";

type Check = (value: unknown) => boolean;
type Tables = Readonly<Record<string, typeof TableDefinition.Type>>;

const isJson = Schema.is(Schema.Json);
const isText: Check = (value) => typeof value === "string" && isPostgresText(value);
const isTimestamp: Check = (value) =>
  typeof value === "string" && isoTimestampProblem(value) === undefined;
const isPresentJson: Check = (value) => value !== null && isJson(value) && isPostgresJson(value);
const never: Check = () => false;
const scalars = {
  text: isText,
  integer: (value) => typeof value === "number" && value === (value | 0),
  number: Number.isFinite,
  boolean: (value) => typeof value === "boolean",
  timestamp: isTimestamp,
  json: isJson
} satisfies Record<string, Check>;

const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);

/** An object with every required key, no key it doesn't name, and a passing value at each. */
const fields =
  (entries: ReadonlyArray<readonly [name: string, check: Check, optional: boolean]>): Check =>
  (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const record: Readonly<Record<string, unknown>> = Object(value);
    let found = 0;
    for (const [name, check, optional] of entries) {
      if (Object.hasOwn(record, name)) {
        if (!check(record[name])) return false;
        found++;
      } else if (!optional) return false;
    }
    return Object.keys(record).length === found;
  };

/**
 * `handlerValueSchema` as a plain check, for the JSON that is fine, which is nearly all of it: a
 * page of a thousand rows held the host's thread for 4.6 ms in the schema. It says yes only where
 * the schema, refusing excess keys, would. A no is for the schema to judge and explain. The value
 * must already be JSON, decoded as such: this looks for no empty slots, symbols or hidden keys.
 */
export const handlerValueCheck = (descriptor: HandlerSchema, tables: Tables): Check => {
  switch (descriptor.kind) {
    case "text":
    case "integer":
    case "number":
    case "boolean":
    case "timestamp":
    case "json":
      return scalars[descriptor.kind];
    case "object":
      return fields(
        Object.entries(descriptor.fields).map(([name, field]) => [
          name,
          handlerValueCheck(field, tables),
          field.optional === true
        ])
      );
    case "array": {
      const element = handlerValueCheck(descriptor.element, tables);
      return (value) => Array.isArray(value) && value.every(element);
    }
    case "enum": {
      const values = new Set<unknown>(descriptor.values);
      return (value) => values.has(value);
    }
    case "nullable":
      return nullable(handlerValueCheck(descriptor.value, tables));
    case "row": {
      if (!Object.hasOwn(tables, descriptor.table)) return never;
      return fields([
        ["id", (value) => value !== "" && isText(value), false],
        ["createdAt", isTimestamp, false],
        ["updatedAt", isTimestamp, false],
        ...Object.entries(tables[descriptor.table]!.columns).map(
          ([name, column]): [string, Check, boolean] => {
            const check =
              column.kind === "ref" || column.kind === "member"
                ? isText
                : column.kind === "json"
                  ? isPresentJson
                  : scalars[column.kind];
            return [name, column.optional === true ? nullable(check) : check, false];
          }
        )
      ]);
    }
    case "fileHandle":
    case "upload":
      return never;
  }
};
