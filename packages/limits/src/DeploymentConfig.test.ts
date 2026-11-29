import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as DeploymentConfig from "./DeploymentConfig.js";
import { registry } from "./registry.js";

// The revision is the SHA-256 of the effective values, computed with the host's Digest.
const revisionOf = (deployment: Effect.Success<typeof DeploymentConfig.load>) =>
  deployment.revision.pipe(Effect.provide(NodeCrypto.layer));

const load = (values: Readonly<Record<string, unknown>> = {}) =>
  DeploymentConfig.load.pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ PATCHY_LIMITS_JSON: JSON.stringify(values) })
      )
    )
  );

it.effect("loads operating deployment values and registry defaults from Effect Config", () =>
  Effect.gen(function* () {
    const deployment = yield* load({ "company.connections": 8, "execution.pool.spares": 3 });
    assert.strictEqual(deployment.get("company.connections"), 8);
    assert.strictEqual(deployment.get("execution.pool.spares"), 3);
    assert.strictEqual(
      deployment.get("execution.probe.interval"),
      registry["execution.probe.interval"].default
    );
  })
);

it.effect(
  "uses the same revision for the same effective values regardless of JSON order or explicit defaults",
  () =>
    Effect.gen(function* () {
      const defaults = yield* DeploymentConfig.load.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
      );
      const explicitDefaults = yield* load(
        Object.fromEntries(
          Object.entries(registry)
            .filter(
              ([, definition]) =>
                definition.kind === "operating" && !("configuration" in definition)
            )
            .reverse()
            .map(([id, definition]) => [id, definition.default])
        )
      );
      assert.strictEqual(
        defaults.get("company.connections"),
        registry["company.connections"].default
      );
      assert.strictEqual(yield* revisionOf(explicitDefaults), yield* revisionOf(defaults));
      const first = yield* load({ "company.connections": 8, "execution.pool.spares": 3 });
      const reordered = yield* load({ "execution.pool.spares": 3, "company.connections": 8 });
      assert.strictEqual(yield* revisionOf(reordered), yield* revisionOf(first));
      const changed = yield* load({ "execution.pool.spares": 3, "company.connections": 9 });
      assert.notStrictEqual(yield* revisionOf(changed), yield* revisionOf(first));
    })
);

it.effect(
  "changes the revision for a changed resolved registry default but keeps loaded values stable",
  () =>
    Effect.gen(function* () {
      const definition: { default: number } = registry["company.connections"];
      const originalDefault = definition.default;
      const before = yield* load();
      const overriddenBefore = yield* load({ "company.connections": 8 });
      try {
        definition.default = originalDefault + 1;
        const after = yield* load();
        assert.strictEqual(after.get("company.connections"), originalDefault + 1);
        assert.notStrictEqual(yield* revisionOf(after), yield* revisionOf(before));
        assert.strictEqual(before.get("company.connections"), originalDefault);
        const overriddenAfter = yield* load({ "company.connections": 8 });
        assert.strictEqual(yield* revisionOf(overriddenAfter), yield* revisionOf(overriddenBefore));
      } finally {
        definition.default = originalDefault;
      }
    })
);

it.effect(
  "excludes contract and legacy defaults and named environment settings from the revision",
  () =>
    Effect.gen(function* () {
      const before = yield* load();
      for (const definition of [
        registry["runtime.call.bytes"],
        registry["rate.publish.perMinute"]
      ]) {
        const mutable: { default: number } = definition;
        const originalDefault = mutable.default;
        try {
          mutable.default = originalDefault + 1;
          assert.strictEqual(yield* revisionOf(yield* load()), yield* revisionOf(before));
        } finally {
          mutable.default = originalDefault;
        }
      }
      const namedSettings = yield* DeploymentConfig.load.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              PATCHY_AUTHENTICATED_PUBLISH_RATE_LIMIT_PER_MINUTE: "999",
              PATCHY_COMPANY_DB_MAX_BACKENDS: "999"
            })
          )
        )
      );
      assert.strictEqual(yield* revisionOf(namedSettings), yield* revisionOf(before));
    })
);

it.effect("rejects contract, legacy and unknown IDs at the public config boundary", () =>
  Effect.gen(function* () {
    const legacyIds = Object.entries(registry)
      .filter(([, definition]) => "configuration" in definition)
      .map(([id]) => id);
    for (const [limitId, reason] of [
      ["runtime.calls.perMinute", "contract"],
      ["unknown.limit", "unknown"],
      ...legacyIds.map((id) => [id, "legacy_configuration"] as const)
    ] as const) {
      const failure = yield* load({ [limitId]: 1 }).pipe(Effect.flip);
      assert.instanceOf(failure, DeploymentConfig.InvalidLimit);
      assert.strictEqual((failure as DeploymentConfig.InvalidLimit).limitId, limitId);
      assert.strictEqual((failure as DeploymentConfig.InvalidLimit).reason, reason);
    }
  })
);

it.effect("rejects malformed JSON and invalid operating values", () =>
  Effect.gen(function* () {
    // Positive, finite, and a whole number for a connection count.
    for (const value of [0, Infinity, 0.5]) {
      assert.strictEqual(
        (yield* load({ "company.connections": value }).pipe(Effect.flip))._tag,
        "ConfigError"
      );
    }
    for (const limitId of [
      "company.connections.waiters",
      "company.admission.burst",
      "execution.pool.smallSpares"
    ]) {
      for (const value of [0.5, Number.MAX_SAFE_INTEGER + 1]) {
        assert.strictEqual(
          (yield* load({ [limitId]: value }).pipe(Effect.flip))._tag,
          "ConfigError"
        );
      }
    }
    assert.strictEqual(
      (yield* load({ "company.admission.rate": 0.5 })).get("company.admission.rate"),
      0.5
    );
    // Whole MiB from the heap cap's floor to the task's memory.
    const MiB = 1024 ** 2;
    for (const value of [255 * MiB, 2049 * MiB, 512 * MiB + 1, 1e30]) {
      assert.strictEqual(
        (yield* load({ "execution.process.rss": value }).pipe(Effect.flip))._tag,
        "ConfigError"
      );
    }
    for (const value of [256 * MiB, 768 * MiB, 2048 * MiB])
      assert.strictEqual(
        (yield* load({ "execution.process.rss": value })).get("execution.process.rss"),
        value
      );
    const failure = yield* DeploymentConfig.load.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ PATCHY_LIMITS_JSON: "{broken" }))
      ),
      Effect.flip
    );
    assert.strictEqual(failure._tag, "ConfigError");
  })
);
