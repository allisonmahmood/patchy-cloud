/**
 * The compose file's `roles` service, run from the self-hosted image before the server starts:
 * `bun dist/selfhost-roles.js` makes Patchy's three logins on the compose file's Postgres and hands
 * them Patchy's databases (`SelfHostedRoles.ts`), then exits, nonzero if it couldn't. It signs in
 * with `PATCHY_SUPERUSER_URL`, the Postgres container's superuser on the platform database, which
 * only this service and Postgres are given; `PATCHY_DB_PASSWORD` is the password of all three
 * logins, the server's. Every start runs it, and a rerun changes nothing.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as SelfHostedRoles from "./SelfHostedRoles.js";

NodeRuntime.runMain(
  Effect.gen(function* () {
    yield* SelfHostedRoles.ensure({
      url: yield* Config.Redacted("PATCHY_SUPERUSER_URL"),
      password: yield* Config.Redacted("PATCHY_DB_PASSWORD")
    });
    yield* Console.log(
      `Postgres's logins for Patchy are ready: ${Object.values(SelfHostedRoles.logins).join(", ")}.`
    );
  })
);
