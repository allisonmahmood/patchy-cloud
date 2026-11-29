/**
 * What patches may do with a Postgres connection, as an admin submits it. Connect sends the
 * connection string with the access chosen beside it; Change access sends the access alone;
 * Replace credentials and Point elsewhere send a bare connection string, which keeps the access
 * the connection has. Patchy's own setting: lowering it asks the database nothing.
 */
import { Access } from "@patchy/api/postgres-snapshot";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const Submitted = Schema.Union([
  Schema.Struct({ url: Schema.String, access: Access }),
  Schema.Struct({ access: Access })
]);
const submittedJson = Schema.fromJsonString(Submitted);
const decodeSubmitted = Schema.decodeUnknownOption(submittedJson, { onExcessProperty: "error" });
const encodeSubmitted = Schema.encodeSync(submittedJson);

/** The connection string and the access it connects at; read access is the bare string. */
export const connectSecret = (url: string, access: Access): Redacted.Redacted<string> =>
  Redacted.make(access === "read" ? url : encodeSubmitted({ url, access }));
/** Change access: the access alone, no credentials. */
export const changeSecret = (access: Access): Redacted.Redacted<string> =>
  Redacted.make(encodeSubmitted({ access }));

/**
 * What a submitted secret holds: a connection string, with the access it asks for where it says
 * one, or only an access. Anything that isn't one of the wrapped forms is a connection string,
 * which parsing it later refuses if it isn't one.
 */
export const parse = (
  secret: Redacted.Redacted<string>
):
  | { readonly url: Redacted.Redacted<string>; readonly access?: Access }
  | { readonly access: Access } => {
  const raw = Redacted.value(secret);
  if (!raw.startsWith("{")) return { url: secret };
  const decoded = decodeSubmitted(raw);
  if (Option.isNone(decoded)) return { url: secret };
  const value = decoded.value;
  return "url" in value ? { url: Redacted.make(value.url), access: value.access } : value;
};
