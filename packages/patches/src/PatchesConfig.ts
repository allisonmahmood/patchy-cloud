/** The patches capability's configuration, read from the environment through Effect `Config`. */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import { CURRENT_RELEASE } from "@patchy/api";
import { registry } from "@patchy/limits/registry";

/** The build binds production to its package version; tests can model an upgraded instance. */
export const release = Context.Reference<string>("@patchy/patches/Release", {
  defaultValue: () => CURRENT_RELEASE
});

/**
 * Production admits server artifacts only when startup selects the ECS fleet.
 * PROTOTYPE(self-hosted): or when the instance is self-hosted, running tier 2 in-process.
 */
export const tier2Enabled = Config.map(
  Config.all({
    environment: Config.String("NODE_ENV").pipe(Config.withDefault("development")),
    provider: Config.String("EXECUTION_PROVIDER").pipe(Config.withDefault("local")),
    selfHosted: Config.Boolean("PATCHY_SELF_HOSTED").pipe(Config.withDefault(false))
  }),
  ({ environment, provider, selfHosted }) =>
    environment !== "production" || provider === "ecs" || selfHosted
);

/** The required origin a patch's public URL is built on. */
export const publicBaseUrl = Config.String("PATCHY_PUBLIC_BASE_URL");

/** The largest page or server bundle a publish may carry, in bytes. */
export const maxBundleBytes = Config.Int("PATCHY_MAX_BUNDLE_BYTES").pipe(
  Config.withDefault(10 * 1024 * 1024)
);

/** Creates admitted per token per minute, in memory. Updates never spend it. */
export const patchCreateRateLimitPerMinute = Config.Int(
  "PATCHY_PATCH_CREATE_RATE_LIMIT_PER_MINUTE"
).pipe(Config.withDefault(registry["rate.patchCreate.perMinute"].default));

/** The patch quota: live patches one user may hold at once, counted from the database. */
export const livePatchesPerUser = Config.Int("PATCHY_LIVE_PATCHES_PER_USER").pipe(
  Config.withDefault(1_000)
);

/** New publish attempts admitted per token per minute, after replay lookup. */
export const publishRateLimitPerMinute = Config.Int(
  "PATCHY_AUTHENTICATED_PUBLISH_RATE_LIMIT_PER_MINUTE"
).pipe(Config.withDefault(registry["rate.publish.perMinute"].default));

/** Room for both artifacts escaped into JSON and their manifest, and a repo snapshot in base64. */
export const maxPublishBodyBytes = Config.map(
  maxBundleBytes,
  (bundleBytes) => (bundleBytes + bundleBytes) * 3 + registry["publish.repo.bytes"].default * 2
);
