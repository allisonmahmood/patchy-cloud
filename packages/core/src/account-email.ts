import * as Schema from "effect/Schema";

/**
 * An email a self-hosted instance makes an account for and signs in, once trimmed and
 * lower-cased: the pattern better-auth's sign-in checks (zod's `z.email()`), within 254
 * characters. Its domain needs a dot and a top-level name of two letters or more, so
 * `sam@intranet` is not one. Sign-in holds accounts to it, and invite links are made only for
 * addresses that pass it, so every link made is one that can be accepted.
 */
export const isAccountEmail = Schema.is(
  Schema.String.check(
    Schema.isMaxLength(254),
    Schema.isPattern(
      /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/
    )
  )
);

/** The email isn't one an account is made for (`isAccountEmail`), so none is, nor a link for it. */
export class InvalidEmail extends Schema.TaggedError<InvalidEmail>()("InvalidEmail", {
  email: Schema.String
}) {
  override get message() {
    return "Enter a full email address, such as name@example.com.";
  }
}
