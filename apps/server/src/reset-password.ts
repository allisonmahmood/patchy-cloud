/**
 * A self-hosted instance's `reset-password` command, run in its container when its only admin is
 * locked out: `docker compose exec patchy bun dist/reset-password.js <email>` prints a reset link
 * for that account once (`ResetPassword.ts`), and exits 1, saying why, when it makes none. The
 * self-hosted image carries it beside `selfhost.js`; Patchy Cloud's image carries the compiled file
 * too, as it carries the other entry files, and never runs it.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ResetLinks } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import * as Sql from "@patchy/sql";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as ResetPassword from "./ResetPassword.js";

const resetPassword = Command.make(
  "reset-password",
  {
    email: Argument.String("email").pipe(
      Argument.withDescription("The email of the account to make a reset link for")
    )
  },
  ({ email }) => ResetPassword.run(email)
).pipe(Command.withDescription("Print a reset link for the account with this email, once"));

resetPassword.pipe(
  Command.run({ version: "0.0.0" }),
  Effect.provide(ResetLinks.layer.pipe(Layer.provide([Sql.layer, NodeCryptography.layer]))),
  Effect.tapCause((cause) => Console.error(ResetPassword.stopped(cause))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
);
