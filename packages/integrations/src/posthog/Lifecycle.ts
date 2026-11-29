import * as Effect from "effect/Effect";
import * as Source from "./Source.js";
import * as Simple from "../SimpleLifecycle.js";
import type * as Facets from "../IntegrationFacets.js";

export const make = Effect.gen(function* () {
  const source = yield* Source.Source;
  return yield* Simple.make("posthog", {
    test: (credentials) =>
      source
        .test(credentials)
        .pipe(Effect.map((display) => ({ integration: "posthog" as const, display }))),
    inspect: (credentials) =>
      source.inspect(credentials).pipe(
        Effect.map(({ display, snapshot }) => ({
          target: { integration: "posthog" as const, display },
          metadata: { integration: "posthog" as const, snapshot }
        }))
      )
  });
});

export type Facet = Facets.Satisfies<Facets.Lifecycle, typeof import("./Lifecycle.js")>;
