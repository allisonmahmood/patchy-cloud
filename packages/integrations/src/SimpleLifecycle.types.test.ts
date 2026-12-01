import { it, assert } from "@effect/vitest";
import * as PostgresSource from "./postgres/Source.js";
import * as PostHogSource from "./posthog/Source.js";
import * as SimpleLifecycle from "./SimpleLifecycle.js";

it("takes only a Source that reports its own integration's display and snapshot", () => {
  const examples = () => [
    SimpleLifecycle.make("postgres", PostgresSource.Source),
    // @ts-expect-error PostHog's Source reports PostHog's display and snapshot, not Postgres's.
    SimpleLifecycle.make("postgres", PostHogSource.Source)
  ];
  assert.isFunction(examples);
});
