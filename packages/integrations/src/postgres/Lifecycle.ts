import * as Effect from "effect/Effect";
import * as Source from "./Source.js";
import * as Simple from "../SimpleLifecycle.js";

export const make = Effect.gen(function* () {
  const source = yield* Source.Source;
  return yield* Simple.make("postgres", {
    test: (credentials) =>
      source
        .test(credentials)
        .pipe(Effect.map((display) => ({ integration: "postgres" as const, display }))),
    inspect: (credentials) =>
      source.inspect(credentials).pipe(
        Effect.map(({ display, snapshot }) => ({
          target: { integration: "postgres" as const, display },
          metadata: { integration: "postgres" as const, snapshot }
        }))
      )
  });
});
