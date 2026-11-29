import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { InvalidReplacementConfirmation } from "./ConnectionStore.js";
import type * as CredentialKeys from "./CredentialKeys.js";

const Payload = Schema.Struct({
  key: Schema.String,
  missing: Schema.Array(Schema.String),
  expires: Schema.Int,
  credentialRevision: Schema.Int
});
export type Confirmation = typeof Payload.Type;
const Codec = Schema.fromJsonString(Payload);
const decode = Schema.decodeUnknownEffect(Codec);
const encode = Schema.encodeSync(Codec);
export const lifetime = 5 * 60 * 1000;

export const checkExpiry = Effect.fn("Replacement.checkExpiry")(function* (value: Confirmation) {
  if (value.expires <= (yield* Clock.currentTimeMillis))
    return yield* new InvalidReplacementConfirmation({});
});

export const seal = Effect.fn("Replacement.seal")(function* (
  keys: CredentialKeys.CredentialKeys["Service"],
  identity: CredentialKeys.Identity,
  value: Confirmation
) {
  const encrypted = yield* keys.encrypt(identity, Redacted.make(encode(value)), "replacement");
  return Redacted.make(`${encrypted.keyId}.${encrypted.credentials}`);
});

export const open = Effect.fn("Replacement.open")(function* (
  keys: CredentialKeys.CredentialKeys["Service"],
  identity: CredentialKeys.Identity,
  token: string
) {
  const parts = token.split(".");
  const [keyId, credentials] = parts;
  if (parts.length !== 2 || !keyId || !credentials)
    return yield* new InvalidReplacementConfirmation({});
  const value = yield* keys.decrypt(identity, { keyId, credentials }, "replacement").pipe(
    Effect.flatMap((plaintext) => decode(Redacted.value(plaintext))),
    Effect.mapError((cause) => new InvalidReplacementConfirmation({ cause: Redacted.make(cause) }))
  );
  yield* checkExpiry(value);
  return value;
});
