import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const NonEmptyText = Schema.String.check(Schema.isMinLength(1));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** Schema construction stays service-free; catalogs only compose registrations. */
export const declaration = <const Name extends string>(name: Name) =>
  Schema.Struct({
    kind: Schema.Literal(name),
    handle: NonEmptyText,
    id: NonEmptyText,
    revision: Revision
  });

export const generationDeclaration = <F extends Schema.Struct.Fields>(schema: Schema.Struct<F>) => {
  const { id, revision, ...fields } = schema.fields;
  void id;
  void revision;
  return Schema.Struct({
    ...fields,
    id: Schema.optionalKey(NonEmptyText),
    revision: Schema.optionalKey(Revision)
  });
};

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
