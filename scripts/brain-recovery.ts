/** Stopped-branch recovery; docs/OPERATIONS.md owns the mandatory shutdown/restart procedure. */
import { NodeRuntime } from "@effect/platform-node";
import * as NodeCryptography from "../packages/core/src/NodeCryptography.js";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Recovery from "./brain-recovery/Recovery.js";

const encodeReport = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      brains: Schema.Int,
      lessons: Schema.Int,
      observations: Schema.Int,
      suppressedEvents: Schema.Int
    })
  )
);

Effect.gen(function* () {
  const config = yield* Config.all({
    sourceUrl: Config.Redacted("PATCHY_BRAIN_RECOVERY_SOURCE_URL"),
    targetUrl: Config.Redacted("DATABASE_URL")
  });
  yield* Console.log(encodeReport(yield* Recovery.recover(config)));
}).pipe(
  Effect.provide(NodeCryptography.layer),
  Effect.catch((error) =>
    Effect.gen(function* () {
      yield* Console.error(
        error._tag === "ConfigError"
          ? "Personal Brain recovery configuration is incomplete. Keep memory serving stopped."
          : error.message
      );
      process.exitCode = 1;
    })
  ),
  NodeRuntime.runMain
);
