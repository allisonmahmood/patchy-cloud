import {
  type Access,
  accessOf,
  Access as AccessSchema,
  hiddenFrom,
  rowSecurityApplies,
  type Snapshot
} from "@patchy/api/postgres-snapshot";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as ConnectionStore from "../ConnectionStore.js";
import type * as ConnectFrame from "../ConnectFrame.js";
import type * as View from "../ConnectionsView.js";
import * as Fields from "../Fields.js";
import * as PostgresAccess from "./Access.js";

/** What the connections pages say about Postgres; the layout around it is every integration's. */

type Connection = Extract<ConnectionStore.Connection, { readonly integration: "postgres" }>;

export const integration = {
  key: "postgres",
  label: "Postgres",
  mark: { logo: "postgres" }
} as const;
export const offer = { integration, line: "Your own database, to read or write" };
/** What recent calls keep of a Postgres call. */
export const logged =
  "Query text keeps its first 8 KiB; parameters and returned rows are never logged.";
export const actions = {
  refresh: "Refresh schema",
  rotate: "Replace credentials",
  retarget: "Point elsewhere",
  access: "Change access"
};

/** What patches may do, in the words the select and the facts use. */
const accessLabels: Readonly<Record<Access, string>> = {
  read: "Read only",
  write: "Read and write rows",
  sql: "Read and write, including SQL"
};
const accessOfDisplay = (connection: Connection): Access => connection.display.access ?? "read";

export const results = {
  reconnect: "Tested and resumed. Its schema revision is unchanged.",
  access: (connection: ConnectionStore.Connection) =>
    connection.integration === "postgres"
      ? `Patches may now ${accessLabels[accessOfDisplay(connection)].toLowerCase()}. Refresh a patch to get its new client.`
      : "Access changed."
};

export const source = (connection: Connection) =>
  `${connection.display.database} on ${connection.display.host}`;
/** What patches may do, which Change access changes. */
export const allowed = (connection: Connection) => accessLabels[accessOfDisplay(connection)];
export const facts = (connection: Connection): ReadonlyArray<readonly [string, string]> => [
  ["Host", `${connection.display.host}:${connection.display.port}`],
  ["Database", connection.display.database],
  ["Role", connection.display.role],
  ["Patches may", allowed(connection)]
];
/** What it holds, as Settings names it: the connection string, never shown, and whose role. */
export const credential = (connection: Connection) => ({
  label: "Connection string",
  detail: `Stored · as the role ${connection.display.role}`
});
/** Where it reads, which Point elsewhere changes. */
export const target = (connection: Connection) => ({
  label: "Database",
  value: source(connection)
});

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
const SHOWN = 5;

/** "23 tables and 4 views in 2 schemas.", the first relations by name, and what was left out. */
export const reads = (snapshot: typeof Snapshot.Type) => {
  const tables = snapshot.relations.filter((relation) => relation.kind === "table").length;
  const views = snapshot.relations.length - tables;
  const schemas = new Set(snapshot.relations.map((relation) => relation.schema)).size;
  const denied = snapshot.exclusions.filter((exclusion) => exclusion.reason === "access_denied");
  const deniedColumns = denied.filter((exclusion) => exclusion.column !== undefined).length;
  const unreadable = [
    deniedColumns > 0 ? plural(deniedColumns, "column") : null,
    denied.length > deniedColumns ? plural(denied.length - deniedColumns, "relation") : null
  ].filter((part) => part !== null);
  const other = snapshot.exclusions.length - denied.length;
  const access = accessOf(snapshot);
  const name = (relation: Snapshot["relations"][number]) =>
    relation.schema === "public" ? relation.name : `${relation.schema}.${relation.name}`;
  // Typed writes need a primary key; SQL can change any table the role may.
  const writable = snapshot.relations.filter(
    (relation) =>
      relation.primaryKey !== null &&
      relation.privileges !== undefined &&
      (relation.privileges.insert || relation.privileges.update || relation.privileges.delete)
  ).length;
  const hidden = snapshot.relations.filter((relation) => hiddenFrom(snapshot, relation, "select"));
  const filtered = snapshot.relations.filter(
    (relation) =>
      rowSecurityApplies(snapshot, relation) && !hiddenFrom(snapshot, relation, "select")
  );
  // Version 1 snapshots say nothing of writes or row security: they only ever read.
  const writes =
    snapshot.version === 1
      ? []
      : [
          access === "read"
            ? "Patches only read."
            : `Patches may write rows in ${plural(writable, "table")} by primary key${access === "sql" ? ", and run SQL that changes data" : ""}.`,
          snapshot.bypassRowSecurity === true
            ? "Row security: ignored by this role."
            : hidden.length === 0
              ? null
              : `${plural(hidden.length, "table")} ${hidden.length === 1 ? "hides" : "hide"} every row from this role.`
        ].filter((part) => part !== null);
  const found =
    snapshot.relations.length === 0
      ? "No tables or views the role can read."
      : `${[tables > 0 ? plural(tables, "table") : null, views > 0 ? plural(views, "view") : null].filter((part) => part !== null).join(" and ")} in ${plural(schemas, "schema")}.`;
  const left = [
    denied.length === 0
      ? null
      : `${unreadable.join(" and ")} ${denied.length === 1 ? "is" : "are"} left out because the role can't read ${denied.length === 1 ? "it" : "them"}.`,
    other === 0
      ? null
      : `${plural(other, "other item")} ${other === 1 ? "is" : "are"} left out by Patchy's limits or unsupported types.`
  ].filter((part) => part !== null);
  const security = [
    ...hidden.map(
      (relation) => `${name(relation)}: every row hidden; no policy lets this role read`
    ),
    ...filtered.map((relation) => `${name(relation)}: rows filtered by its policies`)
  ];
  return {
    ...(access === "read" ? {} : { heading: "What patches can read and do" }),
    summary: [found, ...left, ...writes].join(" "),
    ...(security.length === 0 ? {} : { caveats: [{ title: "Row security", lines: security }] }),
    items: snapshot.relations
      .slice(0, SHOWN)
      .map((relation) =>
        relation.schema === "public" ? relation.name : `${relation.schema}.${relation.name}`
      ),
    more: Math.max(0, snapshot.relations.length - SHOWN)
  };
};

/** Refusals about the connection string itself, shown under it rather than atop the page. */
export const credentialRefusals: ReadonlyMap<string, View.Field> = new Map(
  [
    "invalid_credentials",
    "tls_required",
    "public_address_required",
    "ipv4_required",
    "supabase_login_unknown",
    "superuser_refused",
    "createdb_refused",
    "createrole_refused",
    "connection_retarget_required"
  ].map((code) => [code, "credentials"])
);

const isAccess = Schema.is(AccessSchema);
const chooseAccess: View.Notice = {
  message: "Choose what patches may do: read only, read and write rows, or include SQL.",
  code: "invalid_credentials",
  status: 422,
  field: "access"
};

/**
 * What an admin submitted as one secret, or the form's own refusal: connect sends the connection
 * string and what patches may do; Replace credentials and Point elsewhere the string alone; Change
 * access only what patches may do.
 */
export const credentials = (
  form: Readonly<Record<string, string | undefined>>,
  current?: ConnectionStore.Connection
): Redacted.Redacted<string> | View.Notice => {
  if (current !== undefined && form.credentials === undefined)
    return isAccess(form.access) ? PostgresAccess.changeSecret(form.access) : chooseAccess;
  if (form.credentials === undefined)
    return {
      message: "Complete the form and submit it again. Connection strings are never redisplayed.",
      code: "invalid_request",
      status: 422
    };
  if (current !== undefined) return Redacted.make(form.credentials);
  const access = form.access ?? "read";
  return isAccess(access) ? PostgresAccess.connectSecret(form.credentials, access) : chooseAccess;
};

/** What patches may do, as connect and Change access ask for it. */
const accessField: Fields.Spec = {
  kind: "select",
  name: "access",
  field: "access",
  label: "Patches may",
  hint: "With SQL, patches can run any SQL that changes data, as this role. Patchy can't tell your database who ran it, and one call can change up to 1,000 rows.",
  choices: (["read", "write", "sql"] as const).map((value) => ({
    value,
    label: accessLabels[value]
  })),
  initial: "read",
  width: "md"
};

/** The connection string, as Replace credentials and Point elsewhere ask for it. */
const connectionString: Fields.Spec = {
  kind: "secret",
  name: "credentials",
  field: "credentials",
  label: "Connection string",
  hint: "With a password and sslmode=verify-full, for a database reachable from the internet. Encrypted, and never shown again.",
  autocomplete: "new-password"
};

/** What the connect page asks for, in the shared frame. */
export const connect: ConnectFrame.ConnectSpec = {
  getIt: {
    title: "Get a role for Patchy",
    steps: [
      "Ask whoever runs the database for a role that reads only what patches need, and writes only where you want patches to write. Patchy refuses superusers and roles that can create databases or roles.",
      "On Supabase, copy the Session pooler string from the project's Connect dialog, and put the new role in its username as patchy.<project-ref>."
    ],
    snippets: [
      {
        label: "Supabase, safer: you choose the tables",
        code: `create role patchy login password 'a-long-random-password';
grant usage on schema public to patchy;
grant select on public.orders, public.customers to patchy;
-- Row level security hides every row until a policy shows it to patchy.
create policy patchy on public.orders to patchy using (true) with check (true);
create policy patchy on public.customers to patchy using (true) with check (true);
-- To let patches write, also:
-- grant insert, update, delete on public.orders, public.customers to patchy;
-- grant usage on all sequences in schema public to patchy; -- for serial columns`
      },
      {
        label: "Supabase, open: every row of every table, more risk",
        code: `create role patchy login password 'a-long-random-password' bypassrls;
grant usage on schema public to patchy;
grant select on all tables in schema public to patchy;
-- To let patches write, also:
-- grant insert, update, delete on all tables in schema public to patchy;
-- grant usage on all sequences in schema public to patchy; -- for serial columns`
      }
    ]
  },
  paste: { title: "Paste its connection string", fields: [connectionString, accessField] },
  name: { example: "warehouse", describe: "Finance warehouse: invoices, projects and hours" },
  once: {
    reads: "this database, as the role you gave",
    devReads: false,
    also: [
      "With Read and write rows, patches insert, update and delete one row at a time by primary key, and name the person using the patch in patchy.actor for your audit triggers"
    ],
    cannot: [
      "At Read only, nothing is written: every query runs read-only",
      "Nothing builders' agents write while they build reaches the database"
    ],
    caveat:
      "A SELECT can still call functions and extensions, so give Patchy a dedicated, least-privileged role."
  }
};

export const access = {
  title: (name: string) => `Change what patches may do with ${name}`,
  consequence:
    "Lowering it takes effect at once and asks the database nothing. Raising it discovers the schema again, so patches see what the role may write now. Published patches keep their client; refresh one to get its new methods.",
  submit: "Change access",
  fields: (submitted: Fields.Submitted, refusal?: View.Notice) =>
    Fields.render(accessField, submitted, refusal),
  shows: ["access"],
  initial: (connection: ConnectionStore.Connection): Fields.Submitted =>
    connection.integration === "postgres" ? { access: accessOfDisplay(connection) } : {}
} as const;

export const rotate = {
  title: (name: string) => `Replace credentials for ${name}`,
  consequence:
    "Patchy tests the new credentials against the same database before saving them. The connection keeps its identity and what patches can read, but a different role changes what every declaring patch can reach. To use another database, point it elsewhere instead.",
  fields: (submitted: Fields.Submitted, refusal?: View.Notice) =>
    Fields.render(connectionString, submitted, refusal, true),
  shows: ["credentials"]
} as const;
export const retarget = {
  title: (name: string) => `Point ${name} elsewhere`,
  consequence:
    "Patchy tests the new destination and discovers its schema before switching. Every declaring patch then reads the new database through the schema it was published with, until it is refreshed and published again. A paused connection stays paused.",
  fields: (submitted: Fields.Submitted, refusal?: View.Notice) =>
    Fields.render(connectionString, submitted, refusal, true),
  shows: ["credentials"]
} as const;
