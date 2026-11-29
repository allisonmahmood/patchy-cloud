import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const NonEmptyText = Schema.String.check(Schema.isMinLength(1));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * Each integration's schemas, built from its name and snapshot by the generated schema catalog;
 * construction stays service-free.
 */
export const declaration = <const Name extends string>(name: Name) =>
  Schema.Struct({
    kind: Schema.Literal(name),
    handle: NonEmptyText,
    id: NonEmptyText,
    revision: Revision
  });

export const generationDeclaration = <Kind extends Schema.Top>(schema: {
  readonly fields: { readonly kind: Kind; readonly handle: Schema.String };
}) =>
  Schema.Struct({
    kind: schema.fields.kind,
    handle: schema.fields.handle,
    id: Schema.optionalKey(NonEmptyText),
    revision: Schema.optionalKey(Revision)
  });

export const detail = <const Name extends string, F extends Schema.Struct.Fields>(
  name: Name,
  fields: F
) =>
  Schema.Struct({
    integration: Schema.Literal(name),
    handle: Schema.String,
    description: Schema.String,
    status: Schema.Literals(["connected", "disconnected"]),
    snapshot: Schema.NullOr(
      Schema.Struct({ ...fields, revision: Revision, takenAt: Schema.String })
    )
  });

export const metadata = <D extends Schema.Top, S extends Schema.Top>(declaration: D, snapshot: S) =>
  Schema.Record(Schema.String, Schema.Struct({ declaration, snapshot }));
export const optionalMetadata = <D extends Schema.Top, S extends Schema.Top>(
  declaration: D,
  snapshot: S
) => metadata(declaration, snapshot).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})));

/** A detail that says since when an integration's server has refused its credentials. */
export const paused = <Fields extends Schema.Struct.Fields>(detail: Schema.Struct<Fields>) =>
  Schema.Struct({
    ...detail.fields,
    /** When its mail server refused the password; calls fail auth_failed until it is fixed. */
    paused: Schema.optionalKey(Schema.Struct({ at: Schema.String }))
  });
