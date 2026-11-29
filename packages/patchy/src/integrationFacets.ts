import type { ConnectionDetail } from "@patchy/api";
import type { Json } from "./config.js";

// What each integration's modules under `src/integrations/<name>/` export for the generated
// catalogs. Each module checks itself in its own file, so a missing or mistyped export fails
// there: `export type Facet = Satisfies<Guest, typeof import("./Guest.js")>`. `Dev.ts`'s facet is
// `Dev` in integrationDev.ts, beside the dev runtime it reaches. `Details.ts` is type-only:
// `Details<C>`, its refusals' own details for code `C`, `never` where the default applies, which
// integrationDetails.generated.ts checks where it composes them. One marked `fallback` in the
// manifest also exports `Fallback<C>`, what code narrowing on a code alone gets of its details. An
// integration whose details are only the default sets `details: false` in the manifest instead.

/** Checks `Module` against `Facet` and names the module unchanged. */
export type Satisfies<Facet, Module extends Facet> = Module;

/** `Cli.ts`: how `patchy list connections` names and describes its connections. */
export interface Cli<Name extends string> {
  readonly label: string;
  readonly skill: string;
  readonly detailLines: (
    connection: Extract<typeof ConnectionDetail.Type, { readonly integration: Name }>,
    lines: string[]
  ) => string[];
}

/** `Guest.ts`: the client a server handler gets for a connection of its kind. */
export interface Guest {
  readonly createClient: (
    connection: string,
    call: (op: string, args: Readonly<Record<string, unknown>>) => Promise<Json>,
    invalidRequest: (message: string) => never
  ) => unknown;
}
