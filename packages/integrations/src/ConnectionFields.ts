import * as Schema from "effect/Schema";
import * as Companies from "@patchy/companies/Companies";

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
