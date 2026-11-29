/**
 * A provider key's free check, and the models a provider lists to it: one read at the provider's
 * own address that spends nothing, through the wire every call takes (no redirect followed, no
 * trace headers, no spans, an answer read under `models.answer.bytes`), within
 * `integration.deadline`. The key goes on the request alone; a refusal keeps the status and
 * Patchy's words for it, never the provider's text.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { registry } from "@patchy/limits/registry";
import * as Models from "./Models.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

const CHECK_MS = registry["integration.deadline"].default;
/** The most model ids a listing keeps, so a dialog's suggestions stay a page's worth. */
export const LISTED = 1000;

/**
 * Why a key's check refused it, in Patchy's words; nothing was spent. `key`: the provider doesn't
 * accept it. `permission`: it may not make the read, which calls need too. `access`: the
 * provider keeps Patchy out, its network rules or the account's state rather than the key.
 * `management`: a key for managing an account, which can't call models. `region`: guardrails
 * that allow only regional addresses Patchy doesn't call. `rate`: refused for now. `unavailable`:
 * unreachable, or an answer not in its documented shape.
 */
export class KeyCheckRefused extends Schema.TaggedError<KeyCheckRefused>()(
  "ModelsKeyCheckRefused",
  {
    provider: Models.Provider,
    reason: Schema.Literals([
      "key",
      "permission",
      "access",
      "management",
      "region",
      "rate",
      "unavailable"
    ]),
    upstreamStatus: Schema.optionalKey(Schema.Int)
  }
) {
  readonly code = "key_check_refused";
  get status() {
    return this.reason === "rate" ? 429 : this.reason === "unavailable" ? 503 : 400;
  }
  override get message() {
    const label = Models.labels[this.provider];
    if (this.provider === "bedrock" && (this.reason === "key" || this.reason === "permission"))
      return this.reason === "key"
        ? "AWS doesn't accept this access key id and secret access key."
        : "This access key may not list Bedrock's foundation models: give its IAM user bedrock:ListFoundationModels, and bedrock:InvokeModel for calls.";
    switch (this.reason) {
      case "key":
        return `${label} doesn't accept this key.`;
      case "permission":
        return `This key may not list ${label}'s models, which Patchy reads to check it. Give it permission to read models, or connect a key that has it.`;
      case "access":
        return `${label} refused Patchy's request: its network rules, or the account's state, keep Patchy out.`;
      case "management":
        return "This is a management key, which can't call models. Connect an API key instead.";
      case "region":
        return "This key's guardrails allow only regional OpenRouter addresses, which Patchy doesn't call. Allow the global region, or connect another key.";
      case "rate":
        return `${label} is refusing this key's requests for now. Try again shortly.`;
      case "unavailable":
        return `${label} couldn't be reached, or didn't answer as it documents. Try again shortly.`;
    }
  }
}

/** The models a provider lists to a key for a role kind. */
export interface Listing {
  readonly models: ReadonlyArray<string>;
  /**
   * Whether a model it doesn't list is refused when a role is saved: true where the list is the
   * models the key can reach; false where it holds suggestions alone, as Bedrock's foundation
   * models are without the inference profiles newer models are called by.
   */
  readonly binding: boolean;
}

/** What one read answered: its status, its refusal's fields, and a 2xx answer as read. */
export interface Answer<A> {
  readonly status?: number;
  readonly error?: Wire.Refusal;
  readonly envelope?: A;
}

/**
 * One GET of `url` over `http`, the key put on by `credential`, through the wire every call takes.
 * Answers what came back, or no status when nothing did in time; interrupted or a defect, it ends
 * so.
 */
export const read = Effect.fnUntraced(function* <A>(
  http: HttpClient.HttpClient,
  url: string,
  key: Redacted.Redacted<string>,
  credential: Wire.Credential,
  reading: Wire.Reading<A>
) {
  const dispatch: Source.Dispatch<never> = {
    deadline: (yield* Clock.currentTimeMillis) + CHECK_MS,
    attempt: { sent: false },
    beforeSend: Effect.succeed(key)
  };
  const wire: Wire.Wire<never, A> = {};
  const exit = yield* Effect.exit(
    Wire.sending(
      Effect.gen(function* () {
        const client = Wire.guarded(
          wire,
          dispatch,
          reading,
          credential
        )(yield* HttpClient.HttpClient);
        return yield* client.execute(HttpClientRequest.get(url));
      }).pipe(Effect.provide(Wire.transport(http, dispatch.attempt))),
      dispatch
    )
  );
  if (Exit.isFailure(exit) && !Cause.hasFails(exit.cause))
    return yield* Effect.failCause(exit.cause).pipe(Effect.orDie);
  return {
    ...(wire.status === undefined ? {} : { status: wire.status }),
    ...(wire.error === undefined ? {} : { error: wire.error }),
    ...(wire.envelope === undefined ? {} : { envelope: wire.envelope })
  } satisfies Answer<A>;
});

/**
 * An answer's refusal in Patchy's terms: none for a 2xx that reads as documented. A 401 is the
 * key; a 403 is the key's permission, or the provider keeping Patchy out where its reading says
 * so; a 429, a rate; anything else, or nothing in time, the provider unavailable. What the
 * provider's own fields say a refusal is comes before its status.
 */
export const refusalOf = <A>(
  provider: Models.Provider,
  answer: Answer<A>,
  reading: Wire.Reading<A>
): KeyCheckRefused | undefined => {
  const { status, error } = answer;
  const refused = (reason: KeyCheckRefused["reason"]) =>
    new KeyCheckRefused({
      provider,
      reason,
      ...(status === undefined ? {} : { upstreamStatus: status })
    });
  if (status === undefined) return refused("unavailable");
  if (status >= 200 && status < 300)
    return answer.envelope === undefined ? refused("unavailable") : undefined;
  if (reading.access?.(status, error) === true) return refused("access");
  const read = reading.reads?.(status, error);
  if (read === "key") return refused("key");
  if (read === "requests") return refused("rate");
  if (read === "provider") return refused("unavailable");
  if (status === 401) return refused("key");
  if (status === 403) return refused("permission");
  if (status === 429) return refused("rate");
  return refused("unavailable");
};

/** How a list of models reads: `envelope` for its answer, a call's refusals for the rest. */
export const listReading = <A, L>(
  reading: Wire.Reading<A>,
  envelope: (body: string) => L | undefined
): Wire.Reading<L> => ({
  ...reading,
  envelope,
  usage: () => ({ inputTokens: null, outputTokens: null })
});

/** A listing of at most `LISTED` distinct ids, in the provider's order. */
export const listing = (models: ReadonlyArray<string>, binding: boolean): Listing => ({
  models: [...new Set(models)].slice(0, LISTED),
  binding
});
