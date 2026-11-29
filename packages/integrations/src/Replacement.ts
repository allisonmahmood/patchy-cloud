/**
 * Replace key's reach rule and Replace anyway (ADR-0017). A replacement that would reach less than
 * the connection's current snapshot is refused with the new key sealed into the confirm form,
 * bound to the connection, its credential revision, what the admin was shown missing and an expiry.
 * Nothing is stored: submitting the seal rediscovers with the key, and the provider saves only if
 * what's missing then is within what the admin confirmed. Each provider keeps its own discovery,
 * workspace check and save, and calls `check` between discovering and saving.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  ConnectionLosesReach,
  InvalidReplacementConfirmation,
  type Reach
} from "./ConnectionStore.js";
import * as CredentialKeys from "./CredentialKeys.js";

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
/** How long a seal stays valid. Asking again keeps the first seal's expiry, never renews it. */
export const lifetime = 5 * 60 * 1000;

/** The connection a seal is bound to, at the credential revision it was sealed for. */
type Bound = CredentialKeys.Identity & { readonly credentialRevision: number };

/** Refuses a confirmation past its expiry; a provider checks again under its save lock. */
export const checkExpiry = Effect.fn("Replacement.checkExpiry")(function* (value: Confirmation) {
  if (value.expires <= (yield* Clock.currentTimeMillis))
    return yield* new InvalidReplacementConfirmation({});
});

/** The confirm form's value: the payload sealed with the instance's key, for this connection only. */
export const seal = Effect.fn("Replacement.seal")(function* (
  connection: CredentialKeys.Identity,
  value: Confirmation
) {
  const keys = yield* CredentialKeys.CredentialKeys;
  const encrypted = yield* keys.encrypt(connection, Redacted.make(encode(value)), "replacement");
  return Redacted.make(`${encrypted.keyId}.${encrypted.credentials}`);
});

/**
 * What a submitted confirm form carries, when it was sealed on this instance for this connection
 * at its current credential revision and hasn't expired. A used seal fails here, since saving the
 * key it carried moved the revision on.
 */
export const open = Effect.fn("Replacement.open")(function* (connection: Bound, token: string) {
  const keys = yield* CredentialKeys.CredentialKeys;
  const parts = token.split(".");
  const [keyId, credentials] = parts;
  if (parts.length !== 2 || !keyId || !credentials)
    return yield* new InvalidReplacementConfirmation({});
  const value = yield* keys.decrypt(connection, { keyId, credentials }, "replacement").pipe(
    Effect.flatMap((plaintext) => decode(Redacted.value(plaintext))),
    Effect.mapError((cause) => new InvalidReplacementConfirmation({ cause: Redacted.make(cause) }))
  );
  yield* checkExpiry(value);
  if (value.credentialRevision !== connection.credentialRevision)
    return yield* new InvalidReplacementConfirmation({});
  return value;
});

/**
 * Passes when the new discovery reaches every id the current snapshot does, or misses only ids the
 * admin confirmed under a seal that hasn't expired. Otherwise refuses with `ConnectionLosesReach`:
 * what's missing, the live patches that declare the connection (Patchy doesn't track which item
 * each reads, so they may be affected), and a new seal carrying `key`. `patches` runs only then.
 */
export const check = Effect.fn("Replacement.check")(function* <E, R>(replacement: {
  readonly connection: Bound;
  readonly key: string;
  readonly before: ReadonlyArray<Reach>;
  readonly after: ReadonlyArray<Reach>;
  readonly confirmed: Confirmation | undefined;
  readonly patches: Effect.Effect<ReadonlyArray<{ readonly name: string }>, E, R>;
}) {
  const { connection, before, after, confirmed } = replacement;
  if (confirmed !== undefined) yield* checkExpiry(confirmed);
  const reached = new Set(after.map(({ id }) => id));
  const missing = before.filter(({ id }) => !reached.has(id));
  const allowed = new Set(confirmed?.missing);
  if (missing.every(({ id }) => allowed.has(id))) return;
  const patches = (yield* replacement.patches).map(({ name }) => name);
  const confirmation = yield* seal(connection, {
    key: replacement.key,
    missing: missing.map(({ id }) => id),
    expires: confirmed?.expires ?? (yield* Clock.currentTimeMillis) + lifetime,
    credentialRevision: connection.credentialRevision
  });
  return yield* new ConnectionLosesReach({ before, after, missing, patches, confirmation });
});
