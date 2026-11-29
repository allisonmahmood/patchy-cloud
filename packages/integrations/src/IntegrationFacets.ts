import type { ConnectionDetail } from "@patchy/api";
import type { Runtime } from "@patchy/runtime/core";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type { SdkCapability } from "./Capability.js";
import type { About, IntegrationPage } from "./ConnectionPage.js";
import type * as View from "./ConnectionsView.js";
import type { DevRead } from "./definition.js";
import type * as Lifecycles from "./Lifecycle.js";

// What each integration's modules under `src/<name>/` export for the generated catalogs. Each
// module checks itself in its own file, so a missing or mistyped export fails there:
// `export type Facet = Satisfies<Facets.Sdk, typeof import("./Sdk.js")>`. Parameters typed `never`
// take the integration's own types, which the generated catalogs check where they call them.
// Type-only exports, such as `Registration.ts`'s `ConnectionError`, are checked by the generated
// catalogs that name them, such as `StoreCatalog.ts`.

/** Checks `Module` against `Facet` and names the module unchanged. */
export type Satisfies<Facet, Module extends Facet> = Module;

/** `Registration.ts`: the stored connection's schemas and what the store does with them. */
export interface Registration<Name extends string> {
  readonly Connection: Schema.Top & {
    readonly fields: Schema.Struct.Fields;
    readonly Type: { readonly integration: Name };
  };
  readonly Metadata: Schema.Top & { readonly Type: { readonly integration: Name } };
  readonly SnapshotDetail: Schema.Top & { readonly Type: { readonly integration: Name } };
  readonly Display: Schema.Top;
  readonly Snapshot: Schema.Top;
  /** What the connection points at: rotate refuses anything else, a call that waited too. */
  readonly target: (display: never) => string;
  readonly columns: (sql: SqlClient.SqlClient) => Statement.Fragment;
  readonly describeDetail: (
    row: never,
    stamp: never
  ) => Exclude<ConnectionDetail, { readonly integration: "models" }>;
  readonly credentialsReady: (connection: never) => Effect.Effect<void, unknown>;
  readonly discoveryDeadlineId: string;
}

/** `Lifecycle.ts`: connect, rotate, test, discover and reconnect. */
export interface Lifecycle {
  readonly make: Effect.Effect<Lifecycles.Lifecycle, never, unknown>;
}

/** `Page.ts`: the connection pages' parts, in the integration's own words. */
export interface Page extends IntegrationPage {
  readonly connectionAbout: (
    connection: never,
    people: ReadonlyMap<string, string>,
    now: number
  ) => About;
  readonly reads: (snapshot: never) => Omit<View.Reads, "revision" | "foundAt">;
}

/** `Sdk.ts`: what generation writes for a declared connection. */
export interface Sdk {
  readonly label: string;
  readonly skill: string;
  readonly generate: (
    declaration: never,
    snapshot: never
  ) => {
    readonly client: string;
    readonly context: string;
    readonly fixture: { readonly path: string; readonly contents: string } | undefined;
  };
}

/** `Capability.ts`: its entry in the SDK's capability index. */
export interface Capability {
  readonly capability: SdkCapability;
}

/** `Testing.ts`: the inert transport shared test fixtures start from. */
export interface Testing {
  readonly defaultLayer: Layer.Layer<never, unknown, unknown>;
}

/** `Operations.ts`: its published handlers and the reads the dev door runs. */
export interface Operations {
  readonly makeHandlers: Effect.Effect<
    Readonly<Record<string, Runtime.JsonHandler>>,
    never,
    unknown
  >;
  readonly devReads: Readonly<Record<string, DevRead<unknown>>>;
}
