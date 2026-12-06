/**
 * `reset-password <email>`, for whoever runs a self-hosted instance whose only admin is locked out:
 * a reset link for the account with that email, printed once to the terminal that ran it, never to
 * the server's log. It is the same kind of link People's Make reset link makes, working once for
 * 24 hours and ending any earlier one, and it is made for anyone active with a password here,
 * admins included. The command reaches the instance's database at `DATABASE_URL` and writes the
 * link for `PATCHY_PUBLIC_BASE_URL`, as the server in the same container does. Its entry is
 * `reset-password.ts`.
 */
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import { ResetLinks } from "@patchy/companies";
import { dateLabel } from "@patchy/core";

const isRefusal = Schema.is(
  Schema.Union([
    ResetLinks.ResetAccountNotFound,
    ResetLinks.ResetDeactivated,
    ResetLinks.ResetNoPassword
  ])
);

/** Prints a new reset link for the account with `email`: who it is for and until when, then the link. */
export const run = Effect.fn("ResetPassword.run")(function* (email: string) {
  const resets = yield* ResetLinks.ResetLinks;
  const made = yield* resets.createFor(email);
  const until = made.expiresAt.toISOString();
  yield* Console.log(
    `Reset link for ${made.person.email}, working once until ${dateLabel(until)}, ${until.slice(11, 16)} UTC:`
  );
  yield* Console.log(Redacted.value(made.link));
  if (made.replaced) yield* Console.log("The earlier reset link no longer works.");
});

/**
 * What the command prints when it stops: a refusal's own words; for a failed query, words that
 * never quote `DATABASE_URL`, which a client failure can hold; otherwise the failure whole.
 */
export const stopped = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  if (isRefusal(error)) return error.message;
  if (SqlError.isSqlError(error))
    return "The database at DATABASE_URL didn’t answer or refused the change: check that Patchy’s server is up and has started on it once.";
  return Cause.pretty(cause);
};
