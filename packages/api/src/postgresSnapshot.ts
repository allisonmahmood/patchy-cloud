import * as Schema from "effect/Schema";

export const MAX_RELATIONS = 500;
export const MAX_COLUMNS = 200;
export const MAX_EXCLUSIONS = 10_000;
export const MAX_ENUMS = 1_000;
export const MAX_ENUM_LABELS = 1_000;
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(63));
const Names = Schema.Array(Name).check(Schema.isMaxLength(MAX_COLUMNS));
const distinct = (values: ReadonlyArray<string>) => new Set(values).size === values.length;

export const ColumnType = Schema.Struct({
  schema: Name,
  name: Name,
  sql: Schema.String.check(Schema.isMaxLength(1_024)),
  baseSchema: Name,
  baseName: Name,
  kind: Schema.Literals(["base", "enum", "array"]),
  // Type modifiers in SQL order, e.g. numeric(8,2) is [8, 2]. They apply to an array's element.
  modifiers: Schema.optionalKey(
    Schema.Array(Schema.Int).check(Schema.isMinLength(1), Schema.isMaxLength(2))
  ),
  element: Schema.optionalKey(
    Schema.Struct({
      baseSchema: Name,
      baseName: Name,
      kind: Schema.Literals(["base", "enum"])
    })
  )
});

/**
 * What patches may do with a connection: Patchy's own setting, whatever more its role could.
 * `read` runs every call read-only; `write` adds typed inserts, updates and deletes by primary
 * key; `sql` also runs a patch's own SQL that changes data.
 */
export const Access = Schema.Literals(["read", "write", "sql"]);
export type Access = typeof Access.Type;

/** A command row security can filter, as a policy names it. */
export const Command = Schema.Literals(["select", "insert", "update", "delete"]);

/** The write facts are since version 2; a version 1 column has none and is only read. */
export const Column = Schema.Struct({
  name: Name,
  type: ColumnType,
  nullable: Schema.Boolean,
  /** The connected role may give it in an INSERT, and the relation takes one there. */
  insertable: Schema.optionalKey(Schema.Boolean),
  /** The connected role may set it in an UPDATE, and the relation takes one there. */
  updatable: Schema.optionalKey(Schema.Boolean),
  /** The database fills it when an INSERT leaves it out: a default, its own or its domain's. */
  hasDefault: Schema.optionalKey(Schema.Literal(true)),
  /** An identity column; `always` refuses a value unless the INSERT overrides it. */
  identity: Schema.optionalKey(Schema.Literals(["always", "by_default"])),
  /** Computed from other columns; nothing writes it. */
  generated: Schema.optionalKey(Schema.Literal(true))
});

export const PrimaryKey = Schema.Struct({
  name: Name,
  columns: Names.check(Schema.isMinLength(1))
});

export const ForeignKey = Schema.Struct({
  name: Name,
  columns: Names.check(Schema.isMinLength(1)),
  target: Schema.Struct({
    schema: Name,
    relation: Name,
    columns: Names.check(Schema.isMinLength(1))
  })
}).check(
  Schema.makeFilter(
    (key) =>
      key.columns.length === key.target.columns.length &&
      distinct(key.columns) &&
      distinct(key.target.columns)
  )
);

/**
 * Row security on a relation as it meets the connected role, since version 2. It filters the
 * role's rows when `enabled`, unless the role owns the relation and it isn't `forced`, or the
 * role bypasses row security. A command without a permissive policy for the role then sees or
 * changes no row: a read finds none, an INSERT is refused.
 */
export const RowSecurity = Schema.Struct({
  enabled: Schema.Boolean,
  forced: Schema.Boolean,
  owner: Schema.Boolean,
  policies: Schema.Array(Command).check(Schema.isMaxLength(4))
});

/** What the connected role may do to a relation's rows, and the relation allows, since version 2. */
export const Privileges = Schema.Struct({
  insert: Schema.Boolean,
  update: Schema.Boolean,
  delete: Schema.Boolean
});

export const Relation = Schema.Struct({
  schema: Name,
  name: Name,
  kind: Schema.Literals(["table", "view"]),
  columns: Schema.Array(Column).check(Schema.isMaxLength(MAX_COLUMNS)),
  primaryKey: Schema.NullOr(PrimaryKey),
  foreignKeys: Schema.Array(ForeignKey).check(Schema.isMaxLength(MAX_COLUMNS)),
  privileges: Schema.optionalKey(Privileges),
  rowSecurity: Schema.optionalKey(RowSecurity)
}).check(
  Schema.makeFilter((relation) => {
    const columns = new Set(relation.columns.map((column) => column.name));
    return (
      columns.size === relation.columns.length &&
      (relation.kind !== "view" || relation.columns.every((column) => column.nullable)) &&
      (relation.primaryKey === null ||
        (distinct(relation.primaryKey.columns) &&
          relation.primaryKey.columns.every((name) => columns.has(name)))) &&
      distinct(relation.foreignKeys.map((key) => key.name)) &&
      relation.foreignKeys.every((key) => key.columns.every((name) => columns.has(name)))
    );
  })
);

export const Enum = Schema.Struct({
  schema: Name,
  name: Name,
  labels: Schema.Array(Schema.String.check(Schema.isMaxLength(63))).check(
    Schema.isMaxLength(MAX_ENUM_LABELS),
    Schema.makeFilter(distinct)
  )
});

export const Exclusion = Schema.Struct({
  schema: Name,
  relation: Name,
  column: Schema.optionalKey(Name),
  reason: Schema.Literals([
    "access_denied",
    "relation_limit",
    "column_limit",
    "unsupported_type",
    "reserved_name",
    "key_limit",
    "enum_limit"
  ])
});

/**
 * Version 1 is read-only and records reads alone. Version 2 adds the connection's `access` as of
 * the snapshot, whether the role bypasses row security, and each relation's and column's write
 * facts; a version 1 snapshot reads as `read`.
 */
export const Snapshot = Schema.Struct({
  version: Schema.Literals([1, 2]),
  access: Schema.optionalKey(Access),
  /** The connected role has BYPASSRLS: no row security filters it, on any relation. */
  bypassRowSecurity: Schema.optionalKey(Schema.Boolean),
  relations: Schema.Array(Relation).check(Schema.isMaxLength(MAX_RELATIONS)),
  enums: Schema.Array(Enum).check(Schema.isMaxLength(MAX_ENUMS)),
  exclusions: Schema.Array(Exclusion).check(Schema.isMaxLength(MAX_EXCLUSIONS))
}).check(
  Schema.makeFilter(
    (snapshot) =>
      snapshot.version === 2 ||
      (snapshot.access === undefined &&
        snapshot.bypassRowSecurity === undefined &&
        snapshot.relations.every(
          (relation) => relation.privileges === undefined && relation.rowSecurity === undefined
        )) ||
      "A version 1 Postgres snapshot records reads only."
  ),
  Schema.makeFilter((snapshot) => {
    const relations = new Map(
      snapshot.relations.map((relation) => [`${relation.schema}\u0000${relation.name}`, relation])
    );
    const enums = new Set(snapshot.enums.map((value) => `${value.schema}\u0000${value.name}`));
    return (
      relations.size === snapshot.relations.length &&
      enums.size === snapshot.enums.length &&
      snapshot.relations.every(
        (relation) =>
          relation.columns.every(
            (column) =>
              column.type.kind !== "enum" ||
              enums.has(`${column.type.baseSchema}\u0000${column.type.baseName}`)
          ) &&
          relation.foreignKeys.every((key) => {
            const target = relations.get(`${key.target.schema}\u0000${key.target.relation}`);
            return (
              target === undefined ||
              key.target.columns.every(
                (name) =>
                  target.columns.some((column) => column.name === name) ||
                  snapshot.exclusions.some(
                    (exclusion) =>
                      exclusion.schema === target.schema &&
                      exclusion.relation === target.name &&
                      exclusion.column === name
                  )
              )
            );
          })
      )
    );
  })
);
export type Snapshot = typeof Snapshot.Type;
export type Relation = typeof Relation.Type;

/** What a snapshot lets patches do; a version 1 snapshot only reads. */
export const accessOf = (snapshot: Snapshot): Access =>
  snapshot.version === 2 ? (snapshot.access ?? "read") : "read";

/** Whether `access` allows `needs`: `sql` allows everything, `write` typed writes and reads. */
export const allows = (access: Access, needs: Access): boolean =>
  needs === "read" || access === "sql" || access === needs;

/** Whether row security filters the connected role's rows of `relation`. */
export const rowSecurityApplies = (snapshot: Snapshot, relation: Relation): boolean =>
  relation.rowSecurity !== undefined &&
  relation.rowSecurity.enabled &&
  snapshot.bypassRowSecurity !== true &&
  (!relation.rowSecurity.owner || relation.rowSecurity.forced);

/** Whether `command` meets no row of `relation` for the connected role: no policy admits it. */
export const hiddenFrom = (
  snapshot: Snapshot,
  relation: Relation,
  command: typeof Command.Type
): boolean =>
  rowSecurityApplies(snapshot, relation) && !relation.rowSecurity!.policies.includes(command);
