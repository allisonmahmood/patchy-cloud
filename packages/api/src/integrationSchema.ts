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

/**
 * Checks a provider module against the facet the generated catalogs read from it, in the module's
 * own file: `export type Facet = Satisfies<Registration<"notion">, typeof import("./notionRegistration.js")>`.
 * A missing or mistyped export then fails there, not in a generated catalog.
 */
export type Satisfies<Facet, Module extends Facet> = Module;

/** What each integration's `<name>Registration.ts` exports for the generated schema catalogs. */
export interface Registration<Name extends string> {
  readonly snapshot: Schema.Top;
  readonly declaration: Schema.Top & { readonly Type: { readonly kind: Name } };
  readonly generationDeclaration: Schema.Top & { readonly Type: { readonly kind: Name } };
  readonly detail: Schema.Top & { readonly Type: { readonly integration: Name } };
  readonly metadata: Schema.Top;
}
