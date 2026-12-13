/**
 * A provider key's free check and the models a provider lists to it: reads at the provider's own
 * address that spend nothing, through the wire every call takes (no redirect followed, no trace
 * headers, no spans, an answer read under `models.answer.bytes`). The key goes on the request
 * alone; a refusal keeps the status and Patchy's words for it, never the provider's text.
 *
 * A check is what an admin asks of a key, within `integration.deadline`. A list fills a role's
 * suggestions, advisory, within `SUGGEST_MS`: it never refuses anything.
 */
import * as Addresses from "../IntegrationAddresses.js";
import type { ModelRoleKind } from "@patchy/api";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { registry } from "@patchy/limits/registry";
import * as Models from "./Models.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/** How long an admin's check of a key may take. */
export const CHECK_MS = registry["integration.deadline"].default;
/**
 * How long a role's suggestions may take before the field is left free: an admin waits on them
 * with a dialog opening.
 */
export const SUGGEST_MS = 3_000;
/** The most model ids a role's suggestions show. */
export const LISTED = 1000;

/**
 * The kinds a role's dialog reads a provider's list for: none where the provider gives no list
 * (Azure OpenAI's deployments are the admin's own names) or the capability table holds it
 * (OpenAI's decisions), so nothing is sent, counted or unsealed for them. No provider is asked
 * about a model when a role is saved: none documents an answer that tells a model it hasn't from
 * a path it hasn't, or resolves an alias as its calls do.
 */
export const suggested: { readonly [P in Models.Provider]: ReadonlyArray<ModelRoleKind> } = {
  openai: ["text"],
  anthropic: ["text"],
  "azure-openai": [],
  // Its foundation models are suggestions alone: a newer model is called by an inference
  // profile's id, which the list doesn't hold.
  bedrock: ["text"],
  openrouter: ["text", "decision"],
  // The models its list gives, for the one kind it serves.
  "openai-compatible": ["text"]
};

/**
 * Why a key's check refused it, in Patchy's words; nothing was spent. `key`: the provider doesn't
 * accept it. `permission`: it may not make the read. `access`: the provider keeps Patchy out, by
 * its network rules, where it is called from or the account's state, rather than the key.
 * `management`: a key for managing an account, which can't call models. `region`: guardrails that
 * allow only regional addresses Patchy doesn't call. `address`: the resource or region named has
 * no address. `quota`: the account's credit, billing or spend limit. `rate`: refused for now.
 * `unavailable`: unreachable, or an answer not in its documented shape.
 */
export class KeyCheckRefused extends Schema.TaggedError<KeyCheckRefused>()(
  "ModelsKeyCheckRefused",
  {
    provider: Models.Provider,
    privateDisabled: Schema.optionalKey(Schema.Boolean),
    reason: Schema.Literals([
      "key",
      "permission",
      "access",
      "management",
      "region",
      "address",
      "quota",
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
    // A company's own endpoint, by what it is rather than the protocol's name.
    if (this.provider === "openai-compatible")
      switch (this.reason) {
        case "key":
          return "The endpoint doesn't accept this key.";
        case "permission":
          return "This key may not list the endpoint's models, which Patchy reads to check it. Give it permission to list models, or connect a key that has it.";
        // Nothing at all, or an address Patchy never dials: a private network's, loopback,
        // link-local or a cloud's metadata.
        case "address":
          if (this.privateDisabled) return Addresses.hint;
          return "This address doesn't resolve to a public address, which is all Patchy dials.";
        case "quota":
          return "The endpoint refused for the account's billing, credit or spend limit.";
        case "rate":
          return "The endpoint is refusing this key's requests for now. Try again shortly.";
        case "unavailable":
          return "The endpoint couldn't be reached, or didn't answer as the protocol documents. Try again shortly.";
        default:
          return "The endpoint refused Patchy's request.";
      }
    switch (this.reason) {
      case "key":
        return this.provider === "bedrock"
          ? "AWS doesn't accept this access key id and secret access key."
          : `${label} doesn't accept this key.`;
      case "permission":
        return this.provider === "bedrock"
          ? "This access key may not list Bedrock's foundation models: give its IAM user bedrock:ListFoundationModels, and bedrock:InvokeModel for calls."
          : this.provider === "openai"
            ? "This key may not list OpenAI's models, which Patchy reads to check it. Give Read on Models (api.model.read) to the key and to its owner's role in the project, or connect a key that has it."
            : `This key may not list ${label}'s models, which Patchy reads to check it. Give it permission to read models, or connect a key that has it.`;
      case "access":
        return this.provider === "bedrock"
          ? "AWS refused Patchy's request for this account: it may need to subscribe to Bedrock, or opt in to this region."
          : `${label} refused Patchy's request: its network rules, where Patchy calls from, or the account's state keep Patchy out.`;
      case "management":
        return "This is a management key, which can't call models. Connect an API key instead.";
      case "region":
        return "This key's guardrails allow only regional OpenRouter addresses, which Patchy doesn't call. Allow the global region, or connect another key.";
      case "address":
        return this.provider === "bedrock"
          ? "Amazon Bedrock has no address in this region."
          : `${label} has no resource by this name.`;
      case "quota":
        return `${label} refused for the account's billing, credit or spend limit.`;
      case "rate":
        return `${label} is refusing this key's requests for now. Try again shortly.`;
      case "unavailable":
        return this.provider === "bedrock"
          ? "Amazon Bedrock couldn't be reached in this region, or didn't answer as it documents. Try again shortly."
          : `${label} couldn't be reached, or didn't answer as it documents. Try again shortly.`;
    }
  }
}

/** What one read answered: its status, its refusal's fields and a 2xx answer as read. */
export interface Answer<A> {
  readonly status?: number;
  readonly error?: Wire.Refusal;
  readonly envelope?: A;
  /** Nothing answered because the host's name doesn't resolve: there is no such address. */
  readonly unresolved?: true;
}

/**
 * One GET of `url` over `http` within `ms`, the key put on by `credential`, through the wire every
 * call takes, which keeps `Wire.CUTOFF_MS` of a deadline back: the read waits the whole `ms`.
 * Answers what came back, or no status when nothing did in time; interrupted or a defect, it ends
 * so.
 */
export const read = Effect.fnUntraced(function* <A>(
  http: HttpClient.HttpClient,
  url: string,
  key: Redacted.Redacted<string>,
  credential: Wire.Credential,
  reading: Wire.Reading<A>,
  ms: number = CHECK_MS
) {
  const dispatch: Source.Dispatch<never> = {
    deadline: (yield* Clock.currentTimeMillis) + ms + Wire.CUTOFF_MS,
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
  const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
  return {
    ...(wire.status === undefined ? {} : { status: wire.status }),
    ...(wire.error === undefined ? {} : { error: wire.error }),
    ...(wire.envelope === undefined ? {} : { envelope: wire.envelope }),
    ...(Option.isSome(failure) && Wire.unresolved(failure.value) ? { unresolved: true } : {})
  } satisfies Answer<A>;
});

/**
 * How a provider's own codes read an answer the status alone doesn't settle: a reason, or none to
 * go by the status.
 */
export type Reads = (
  status: number,
  error: Wire.Refusal | undefined
) => KeyCheckRefused["reason"] | undefined;

/**
 * An answer's refusal in Patchy's terms: none for a 2xx that reads as documented. Its spending
 * limit comes first, then what the provider's own codes say (`reads`), then the status: a 401
 * is the key, a 403 its permission, a 429 a rate; anything else, or nothing in time, the provider
 * unavailable, never the key. A name that doesn't resolve is `address`.
 */
export const refusalOf = <A>(
  provider: Models.Provider,
  answer: Answer<A>,
  reading: Wire.Reading<A>,
  reads: Reads = () => undefined
): KeyCheckRefused | undefined => {
  const { status, error } = answer;
  const refused = (reason: KeyCheckRefused["reason"]) =>
    new KeyCheckRefused({
      provider,
      reason,
      ...(status === undefined ? {} : { upstreamStatus: status })
    });
  if (answer.unresolved === true) return refused("address");
  if (status === undefined) return refused("unavailable");
  if (status >= 200 && status < 300)
    return answer.envelope === undefined ? refused("unavailable") : undefined;
  if (reading.quota(status, error)) return refused("quota");
  const own = reads(status, error);
  if (own !== undefined) return refused(own);
  if (reading.access?.(status, error) === true) return refused("access");
  const read = reading.reads?.(status, error);
  if (read === "key") return refused("key");
  if (read === "access") return refused("access");
  if (read === "permission") return refused("permission");
  if (read === "requests") return refused("rate");
  if (read === "provider") return refused("unavailable");
  if (status === 401) return refused("key");
  if (status === 403) return refused("permission");
  if (status === 429) return refused("rate");
  return refused("unavailable");
};

/** At most `LISTED` distinct ids, in the provider's order. */
export const listed = (models: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(models)].slice(0, LISTED);

/** How a list of models reads: `envelope` for its answer, a call's refusals for the rest. */
export const listReading = <A, L>(
  reading: Wire.Reading<A>,
  envelope: (body: string) => L | undefined
): Wire.Reading<L> => ({
  ...reading,
  envelope,
  usage: () => ({ inputTokens: null, outputTokens: null })
});
