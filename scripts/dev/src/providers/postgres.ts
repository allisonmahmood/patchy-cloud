import * as Redacted from "effect/Redacted";
import type { ConnectionStore } from "@patchy/integrations";
import type { OfflineConnection, Scenario } from "../scenario.js";
import type { Provider, Saved, Satisfies } from "./types.js";
type SnapshotOf<I extends ConnectionStore.Metadata["integration"]> = Extract<
  ConnectionStore.Metadata,
  { readonly integration: I }
>["snapshot"];
type Column = SnapshotOf<"postgres">["relations"][number]["columns"][number];

const pgType = (name: string, sql = name): Column["type"] => ({
  schema: "pg_catalog",
  name,
  sql,
  baseSchema: "pg_catalog",
  baseName: name,
  kind: "base"
});
const [int8, text, numeric, date, bool] = [
  pgType("int8", "bigint"),
  pgType("text"),
  pgType("numeric"),
  pgType("date"),
  pgType("bool", "boolean")
];
/** A table keyed by `id`, its columns given as name and type, the last ones nullable from `nullable`. */
const table = (
  name: string,
  columns: ReadonlyArray<readonly [string, Column["type"]]>,
  nullable = columns.length
) => ({
  schema: "public",
  name,
  kind: "table" as const,
  columns: columns.map(([column, type], at) => ({ name: column, type, nullable: at >= nullable })),
  primaryKey: { name: `${name}_pkey`, columns: ["id"] },
  foreignKeys: []
});
/** A finance warehouse: projects, the hours logged against them, and their invoices. */
const warehouse: SnapshotOf<"postgres"> = {
  version: 1,
  relations: [
    table("projects", [
      ["id", int8],
      ["client", text],
      ["name", text],
      ["started_on", date]
    ]),
    {
      ...table("hours", [
        ["id", int8],
        ["project_id", int8],
        ["person", text],
        ["day", date],
        ["hours", numeric]
      ]),
      foreignKeys: [
        {
          name: "hours_project_id_fkey",
          columns: ["project_id"],
          target: { schema: "public", relation: "projects", columns: ["id"] }
        }
      ]
    },
    table(
      "invoices",
      [
        ["id", int8],
        ["client", text],
        ["amount", numeric],
        ["issued_on", date],
        ["paid", bool],
        ["paid_on", date]
      ],
      5
    )
  ],
  enums: [],
  exclusions: []
};

export const saved = (
  scenario: Scenario,
  connection: OfflineConnection,
  secret: string
): Saved<"postgres"> => {
  const { handle } = connection;
  const domain = `${scenario.company.handle}.example`;

  const display = {
    host: `db.${domain}`,
    port: 5432,
    database: handle.replaceAll("-", "_"),
    role: "patchy_reader"
  };
  return {
    target: { integration: "postgres", display },
    credentials: Redacted.make(
      `postgresql://${display.role}:${secret}@${display.host}:5432/${display.database}?sslmode=verify-full`
    ),
    metadata: { integration: "postgres", snapshot: warehouse }
  };
};

export type Facet = Satisfies<Provider<"postgres">, typeof import("./postgres.js")>;
