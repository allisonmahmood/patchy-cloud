// @effect-diagnostics schemaInFunctionBody:off -- A typed output's shape is the call's own, so its schema is built per call.
/**
 * Model providers behind one Patchy service: decisions on Effect's `DecisionModel.decideSettled`,
 * text on `LanguageModel`, one adapter per provider (`OpenAi.ts`, `Anthropic.ts`,
 * `AzureOpenAi.ts`, `Bedrock.ts`, `OpenRouter.ts`, `OpenAiCompatible.ts`), each at its provider's
 * own address: one fixed address, the company's resource there, the region an admin chose, or, for
 * an OpenAI-compatible provider, the address its admin typed, reached only through the pinned dial
 * (`Network.ts`), with the company's credentials and nothing else of Patchy's. A call goes to the
 * adapter of the provider its role is mapped to.
 *
 * Patchy owns how a call finishes, on the one wire every adapter sends over (`Wire.ts`): one
 * request per call, never retried or redirected, sent only after the caller's last check, and
 * read from its own bytes, status, stop reason and usage before any typed decode. A typed output
 * is checked here, before any adapter converts or sends it.
 */
import {
  type HandlerSchema,
  type ModelsDecideArgs,
  type ModelsDecided,
  type ModelsGenerateArgs,
  type ModelsGenerated,
  type ModelRoleKind,
  type ModelUsage
} from "@patchy/api";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import type * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { registry } from "@patchy/limits/registry";
import * as Anthropic from "./Anthropic.js";
import * as AzureOpenAi from "./AzureOpenAi.js";
import * as Bedrock from "./Bedrock.js";
import * as Check from "./Check.js";
import * as Errors from "./Errors.js";
import type * as Models from "./Models.js";
import * as Network from "./Network.js";
import * as OpenAi from "./OpenAi.js";
import * as OpenAiCompatible from "./OpenAiCompatible.js";
import * as OpenRouter from "./OpenRouter.js";
import * as Wire from "./Wire.js";

const OUTPUT_DEPTH = registry["models.output.depth"].default;
const OUTPUT_NODES = registry["models.output.nodes"].default;

/** The role's provider and model as the call's first check found them. */
export interface Target {
  readonly provider: Models.Provider;
  readonly model: string;
}

/** One attempt as the host observes it, written as the call goes, however it ends. */
export interface Attempt {
  /** The request reached the transport, past every check, where its bytes can leave. */
  sent: boolean;
  /** What the provider counted, once an answer or a refusal said. */
  usage?: ModelUsage;
  /** The role the call named, once its alias resolved to one: what the call is counted against. */
  roleId?: string;
  /** The model the role was mapped to when the call read it. */
  model?: string;
  /** The provider record the call read the role on, by name, kept if the record goes meanwhile. */
  provider?: { readonly integration: Models.Provider; readonly handle: string };
}

/** How one call is sent: the action's deadline, its record, and the caller's last check. */
export interface Dispatch<E> {
  /** When the action's deadline fires, in epoch milliseconds. */
  readonly deadline: number;
  readonly attempt: Attempt;
  /**
   * The caller's final check, run once the request is prepared, answering the key it approved,
   * which is the key sent. After it only the floor is checked before the request reaches the
   * transport. Its refusal sends nothing.
   */
  readonly beforeSend: Effect.Effect<Redacted.Redacted<string>, E>;
  /**
   * Where the call goes, read without the final check: an OpenAI-compatible provider's address,
   * which its dial resolves and admits first, so the final check is still the last thing before
   * the request; none where its stored address can't be read. Every call to an OpenAI-compatible
   * provider gives it, and its adapter sends none without it; no other provider reads it.
   */
  readonly destination?: Effect.Effect<string | undefined, E>;
}

export class Source extends Context.Service<
  Source,
  {
    /** One decision request; a question the model refused answers `null`. */
    readonly decide: <E>(
      target: Target,
      args: typeof ModelsDecideArgs.Type,
      dispatch: Dispatch<E>
    ) => Effect.Effect<ModelsDecided, Errors.CallError | E>;
    /** One text request: text, or a value of `output`'s shape, checked here. */
    readonly generate: <E>(
      target: Target,
      args: typeof ModelsGenerateArgs.Type,
      dispatch: Dispatch<E>
    ) => Effect.Effect<ModelsGenerated, Errors.CallError | E>;
    /**
     * A provider's free check of a key, which spends nothing, at the provider's own address: a
     * key as connect seals it. Refused with why, in Patchy's words; nothing more when it works.
     */
    readonly check: (
      provider: Models.Provider,
      key: Redacted.Redacted<string>
    ) => Effect.Effect<void, Check.KeyCheckRefused>;
    /**
     * A role's suggestions: the models a provider lists to a key for a kind of role, within
     * `Check.SUGGEST_MS`; none on any refusal or none listed. Only for the kinds
     * `Check.suggested` names; for any other nothing is sent.
     */
    readonly models: (
      provider: Models.Provider,
      key: Redacted.Redacted<string>,
      kind: ModelRoleKind
    ) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("@patchy/integrations/models/Source") {}

// ---------- typed output: a subset of handler descriptors, checked before it is converted ----------

type OutputSchema = Schema.Codec<unknown, unknown, never, never>;
/** A typed output's schema, as `outputSchema` compiled it for one call. */
export type Output = Schema.Codec<Record<string, unknown>, Record<string, unknown>>;
const isInvalidRequest = Schema.is(Errors.InvalidRequest);

/**
 * `output` as the schema the answer must match, or why Patchy can't send it: a root object, every
 * field required and every object holding at least one, of the kinds every provider's structured
 * outputs take, within `models.output.depth` and `models.output.nodes`. Checked before anything is
 * converted or sent. An object of no fields asks nothing of a model and no provider's structured
 * output takes it as one, so it is refused at the root and at any depth. A whole number is
 * `integer`: Effect's `Schema.Int` unless a provider is sent the same check another way
 * (`AzureOpenAi.Integer`).
 */
export const outputSchema = (
  output: HandlerSchema,
  integer: OutputSchema = Schema.Int
): Output | Errors.InvalidRequest => {
  let nodes = 0;
  const refuse = (path: string) =>
    new Errors.InvalidRequest({ reason: "output", sent: false, path });
  const walk = (
    descriptor: HandlerSchema,
    path: string,
    depth: number
  ): OutputSchema | Errors.InvalidRequest => {
    nodes += descriptor.kind === "enum" ? 1 + descriptor.values.length : 1;
    if (descriptor.optional === true || depth > OUTPUT_DEPTH || nodes > OUTPUT_NODES)
      return refuse(path);
    const described = (schema: OutputSchema): OutputSchema =>
      descriptor.description === undefined
        ? schema
        : schema.annotate({ description: descriptor.description });
    switch (descriptor.kind) {
      case "text":
        return described(Schema.String);
      case "integer":
        return described(integer);
      case "number":
        return described(Schema.Finite);
      case "boolean":
        return described(Schema.Boolean);
      case "enum":
        return descriptor.values.length === 0
          ? refuse(path)
          : described(Schema.Literals(descriptor.values));
      case "nullable": {
        const value = walk(descriptor.value, path, depth);
        return isInvalidRequest(value) ? value : described(Schema.NullOr(value));
      }
      case "array": {
        const element = walk(descriptor.element, `${path}[]`, depth + 1);
        return isInvalidRequest(element) ? element : described(Schema.Array(element));
      }
      case "object": {
        if (Object.keys(descriptor.fields).length === 0) return refuse(path);
        const fields: Array<readonly [string, OutputSchema]> = [];
        for (const [name, field] of Object.entries(descriptor.fields)) {
          const schema = walk(field, path === "" ? name : `${path}.${name}`, depth + 1);
          if (isInvalidRequest(schema)) return schema;
          fields.push([name, schema]);
        }
        // Each field an own key, a declared `__proto__` included, which assignment would drop.
        return described(Schema.Struct(Object.fromEntries(fields)));
      }
      default:
        return refuse(path);
    }
  };
  if (output.kind !== "object") return refuse("");
  const schema = walk(output, "", 0);
  return isInvalidRequest(schema) ? schema : (schema as Output);
};

/**
 * One provider's calls, the shape every adapter takes. `decide` refuses `source_unavailable`
 * with nothing sent on a model, or a provider, that doesn't decide; `generate` gets the call's
 * typed output already checked.
 */
export interface Adapter {
  /** The provider's free check of a key, which spends nothing: refused with why, or accepted. */
  readonly check: (key: Redacted.Redacted<string>) => Effect.Effect<void, Check.KeyCheckRefused>;
  /** A role's suggestions for a kind; none on any refusal. */
  readonly models: (
    key: Redacted.Redacted<string>,
    kind: ModelRoleKind
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly decide: <E>(
    target: Target,
    args: typeof ModelsDecideArgs.Type,
    dispatch: Dispatch<E>
  ) => Effect.Effect<ModelsDecided, Errors.CallError | E>;
  readonly generate: <E>(
    target: Target,
    args: typeof ModelsGenerateArgs.Type,
    output: Output | undefined,
    dispatch: Dispatch<E>
  ) => Effect.Effect<ModelsGenerated, Errors.CallError | E>;
}

/** The providers at an address Patchy knows: every one but an OpenAI-compatible provider. */
type Fixed = Exclude<Models.Provider, "openai-compatible">;
/**
 * Each fixed provider's origin, where production reaches it: one address, or a pattern its
 * credentials fill, the company's resource for Azure OpenAI and the region for Bedrock. An
 * OpenAI-compatible provider has none: its address is its credentials', reached by the pinned dial.
 */
const origins: { readonly [P in Fixed]: string } = {
  openai: OpenAi.ORIGIN,
  anthropic: Anthropic.ORIGIN,
  "azure-openai": AzureOpenAi.ORIGIN,
  bedrock: Bedrock.ORIGIN,
  openrouter: OpenRouter.ORIGIN
};

/**
 * What signing a provider's request takes from the environment: SHA-256 and HMAC for Bedrock's
 * Signature Version 4, which `NodeCryptography.layer` provides at every entrypoint.
 */
export type Signing = Digest.Digest | Mac.Mac;

/**
 * Every provider's adapter: the fixed ones over the process's HTTP client, each at the origin `at`
 * gives it, and an OpenAI-compatible one over the `Network` its pinned dial uses, never that client.
 */
const makeWith = Effect.fn("ModelsSource.make")(function* (at: (provider: Fixed) => string) {
  const adapters: { readonly [P in Models.Provider]: Adapter } = {
    openai: yield* OpenAi.make(at("openai")),
    anthropic: yield* Anthropic.make(at("anthropic")),
    "azure-openai": yield* AzureOpenAi.make(at("azure-openai")),
    bedrock: yield* Bedrock.make(at("bedrock")),
    openrouter: yield* OpenRouter.make(at("openrouter")),
    "openai-compatible": yield* OpenAiCompatible.make()
  };
  return Source.of({
    check: (provider, key) => adapters[provider].check(key),
    models: (provider, key, kind) =>
      Check.suggested[provider].includes(kind)
        ? adapters[provider].models(key, kind)
        : Effect.succeed([]),
    decide: (target, args, dispatch) => adapters[target.provider].decide(target, args, dispatch),
    generate: (target, args, dispatch) => {
      const output =
        args.output === undefined
          ? undefined
          : outputSchema(
              args.output,
              target.provider === "azure-openai" ? AzureOpenAi.Integer : undefined
            );
      return isInvalidRequest(output)
        ? Effect.fail(output)
        : adapters[target.provider].generate(target, args, output, dispatch);
    }
  });
});

/**
 * Every provider at its own address, an OpenAI-compatible one's dialled on production's network,
 * public addresses only: what production's entrypoint brings.
 */
export const make = makeWith((provider) => origins[provider]).pipe(Effect.provide(Network.layer));

/**
 * Every fixed provider at one local origin instead, each at its own documented path there,
 * Bedrock's in every region, and an OpenAI-compatible one at `gateways` on loopback, every other
 * name refused unresolved: the dev runner's fake, or a test's server.
 */
export const makeAt = (
  origin: string,
  gateways: () => ReadonlyArray<Network.LoopbackGateway> = () => []
) => makeOn(origin).pipe(Effect.provide(Network.loopback(gateways)));

/**
 * Every fixed provider at one local origin, and an OpenAI-compatible one over the `Network` its
 * environment gives: a test's, whose resolver it holds or answers as it needs.
 */
export const makeOn = (origin: string) => makeWith(() => origin);

/** Every provider over the process's fetch, at its own address, with `Signing` from its host. */
export const layer = Layer.effect(Source, make).pipe(Layer.provide(FetchHttpClient.layer));

/**
 * No provider at all: every call refuses at once, `source_unavailable` with nothing sent, and
 * every check as a provider unreachable. What an entrypoint that isn't production's brings when it
 * has no fake to send to, so no misconfiguration there can reach a real provider.
 */
export const refusing = Layer.succeed(
  Source,
  Source.of({
    check: (provider) =>
      Effect.fail(new Check.KeyCheckRefused({ provider, reason: "unavailable" })),
    models: () => Effect.succeed([]),
    decide: () => Effect.fail(new Errors.Unavailable({ reason: "unreachable", sent: false })),
    generate: () => Effect.fail(new Errors.Unavailable({ reason: "unreachable", sent: false }))
  })
);

/**
 * Every fixed provider at one loopback origin instead, over the process's fetch, and an
 * OpenAI-compatible one at `gateways`, its loopback TLS listeners: the dev runner's fake, or a
 * test's. Anything but plain HTTP to a loopback host is refused, and every name but a gateway's is
 * refused unresolved, so this can't send a key away.
 */
export const layerAt = (
  origin: string,
  gateways: () => ReadonlyArray<Network.LoopbackGateway> = () => []
) =>
  Layer.effect(
    Source,
    Effect.suspend(() =>
      Wire.loopback(origin)
        ? makeAt(origin, gateways)
        : Effect.die(new Error("A model provider not at its own address must be on loopback."))
    )
  ).pipe(Layer.provide(FetchHttpClient.layer));
