import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Companies from "@patchy/companies/Companies";
import type { registry } from "@patchy/limits/registry";

/** One line of at most 500 characters, with no NUL, which Postgres text can't hold. */
export const Description = Schema.String.check(
  Schema.isMaxLength(500),
  Schema.makeFilter((value) => !/[\r\n\0]/.test(value))
);
/** Who may build patches with a connection: everyone in the company, or the people on its teams. */
export const Audience = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("company") }),
  Schema.Struct({
    kind: Schema.Literal("teams"),
    teamIds: Schema.Array(Schema.String).check(Schema.isMinLength(1))
  })
]);
export type Audience = typeof Audience.Type;

export const fields = {
  id: Schema.String,
  companyId: Schema.String,
  handle: Companies.Handle,
  description: Description,
  mode: Schema.Literal("company"),
  status: Schema.Literals(["connected", "disconnected"]),
  /** Patches that declare it turn their guests away while it's set; an admin's choice. */
  blockGuests: Schema.Boolean,
  credentialRevision: Schema.Int,
  metadataRevision: Schema.Int,
  lastTestedAt: Schema.NullOr(Schema.String),
  lastDiscoveredAt: Schema.NullOr(Schema.String),
  createdBy: Schema.String
};

export const detailFields = {
  handle: Schema.String,
  description: Schema.String,
  status: Schema.Literals(["connected", "disconnected"]),
  revision: Schema.Int,
  takenAt: Schema.NullOr(Schema.String)
};

type Stamped<Row> = Row extends { readonly snapshot: object | null }
  ? Omit<Row, "snapshot"> & {
      readonly snapshot:
        | (Exclude<Row["snapshot"], null> & { readonly revision: number; readonly takenAt: string })
        | null;
    }
  : never;
/** Distributes over tagged rows so stamping a snapshot keeps its integration's type. */
export function stampDetail<Row extends { readonly snapshot: object | null }>(
  row: Row,
  stamp: { readonly revision: number; readonly takenAt: string } | null
): Stamped<Row>;
export function stampDetail(
  row: { readonly snapshot: object | null },
  stamp: { readonly revision: number; readonly takenAt: string } | null
) {
  return {
    ...row,
    snapshot: row.snapshot === null || stamp === null ? null : { ...row.snapshot, ...stamp }
  };
}

/**
 * One integration's stored connection, from what differs between integrations: its name, display,
 * snapshot and `target`, what the connection points at (rotate refuses a key for anything else,
 * and a call that waited refuses with connection_changed if it changed). The rest is every
 * integration's default; a `Registration.ts` overrides one by spreading after it.
 */
export const stored = <
  const Name extends string,
  Display extends Schema.Top,
  Snapshot extends Schema.Top & { readonly Type: object }
>(options: {
  readonly name: Name;
  readonly Display: Display;
  readonly Snapshot: Snapshot;
  readonly target: (display: Display["Type"]) => string;
  /** The limit on discovering it, when not the shared `integration.deadline`. */
  readonly discoveryDeadlineId?: keyof typeof registry;
}) => {
  const integration = Schema.Literal(options.name);
  const Connection = Schema.Struct({ ...fields, integration, display: options.Display });
  const SnapshotDetail = Schema.Struct({
    ...detailFields,
    integration,
    snapshot: Schema.NullOr(options.Snapshot)
  });
  const credentialsReady: (connection: typeof Connection.Type) => Effect.Effect<void> = () =>
    Effect.void;
  return {
    Display: options.Display,
    Snapshot: options.Snapshot,
    target: options.target,
    Connection,
    Metadata: Schema.Struct({ integration, snapshot: options.Snapshot }),
    SnapshotDetail,
    discoveryDeadlineId: options.discoveryDeadlineId ?? "integration.deadline",
    /** Whether its stored credentials may be used now. */
    credentialsReady,
    describeDetail: (
      row: Omit<typeof SnapshotDetail.Type, "revision" | "takenAt">,
      stamp: { readonly revision: number; readonly takenAt: string } | null
    ) => stampDetail(row, stamp),
    /** Columns of its own the connection query selects. */
    columns: (sql: SqlClient.SqlClient): Statement.Fragment => sql``
  };
};
