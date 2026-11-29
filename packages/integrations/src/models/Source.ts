// @effect-diagnostics schemaInFunctionBody:off -- A typed output's shape is the call's own, so its schema is built per call.
/**
 * Model providers behind one Patchy service: decisions on Effect's `DecisionModel.decideSettled`,
 * text on `LanguageModel`, one adapter per provider (`OpenAi.ts`, `Anthropic.ts`,
 * `AzureOpenAi.ts`, `Bedrock.ts`, `OpenRouter.ts`), each at its provider's own address: one fixed
 * address, the company's resource there, or the region an admin chose, with the company's
 * credentials and nothing else of Patchy's. A call goes to the adapter of the provider its role is
 * mapped to.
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
import * as OpenAi from "./OpenAi.js";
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
  /** What the provider counted, once an answer said. */
  usage?: ModelUsage;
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
     * `Check.SUGGEST_MS`; none on any refusal or none listed. Only for the kinds `Check.reads`
     * names; for any other nothing is sent.
     */
    readonly models: (
      provider: Models.Provider,
      key: Redacted.Redacted<string>,
      kind: ModelRoleKind
    ) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * Whether a provider has `model` for a key, for a kind of role, within `Check.SUGGEST_MS`:
     * `unknown` whenever it can't say. Only for the kinds `Check.reads` names.
     */
    readonly lookup: (
      provider: Models.Provider,
      key: Redacted.Redacted<string>,
      kind: ModelRoleKind,
      model: string
    ) => Effect.Effect<Check.Lookup>;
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
 * output takes it as one, so it is refused at the root and at any depth.
 */
export const outputSchema = (output: HandlerSchema): Output | Errors.InvalidRequest => {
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
        return described(Schema.Int);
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
  /** Whether the provider has `model` for a key; `unknown` whenever it can't say. */
  readonly lookup: (
    key: Redacted.Redacted<string>,
    kind: ModelRoleKind,
    model: string
  ) => Effect.Effect<Check.Lookup>;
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

/**
 * Each provider's origin, where production reaches it: one address, or a pattern its credentials
 * fill, the company's resource for Azure OpenAI and the region for Bedrock. No admin types a host.
 */
const origins: { readonly [P in Models.Provider]: string } = {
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

/** Every provider's adapter over the process's HTTP client, each at the origin `at` gives it. */
const makeWith = Effect.fn("ModelsSource.make")(function* (
  at: (provider: Models.Provider) => string
) {
  const adapters: { readonly [P in Models.Provider]: Adapter } = {
    openai: yield* OpenAi.make(at("openai")),
    anthropic: yield* Anthropic.make(at("anthropic")),
    "azure-openai": yield* AzureOpenAi.make(at("azure-openai")),
    bedrock: yield* Bedrock.make(at("bedrock")),
    openrouter: yield* OpenRouter.make(at("openrouter"))
  };
  return Source.of({
    check: (provider, key) => adapters[provider].check(key),
    models: (provider, key, kind) =>
      Check.reads[provider].suggest.includes(kind)
        ? adapters[provider].models(key, kind)
        : Effect.succeed([]),
    lookup: (provider, key, kind, model) =>
      Check.reads[provider].lookup.includes(kind)
        ? adapters[provider].lookup(key, kind, model)
        : Effect.succeed("unknown" as const),
    decide: (target, args, dispatch) => adapters[target.provider].decide(target, args, dispatch),
    generate: (target, args, dispatch) => {
      const output = args.output === undefined ? undefined : outputSchema(args.output);
      return isInvalidRequest(output)
        ? Effect.fail(output)
        : adapters[target.provider].generate(target, args, output, dispatch);
    }
  });
});

/** Every provider at its own address: what production's entrypoint brings. */
export const make = makeWith((provider) => origins[provider]);

/**
 * Every provider at one local origin instead, each at its own documented path there, Bedrock's in
 * every region: the dev runner's fake, or a test's server.
 */
export const makeAt = (origin: string) => makeWith(() => origin);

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
    lookup: () => Effect.succeed("unknown" as const),
    decide: () => Effect.fail(new Errors.Unavailable({ reason: "unreachable", sent: false })),
    generate: () => Effect.fail(new Errors.Unavailable({ reason: "unreachable", sent: false }))
  })
);

/**
 * Every provider at one loopback origin instead, over the process's fetch: the dev runner's
 * fake, or a test's. Anything but plain HTTP to a loopback host is refused, so this can't send a
 * key away.
 */
export const layerAt = (origin: string) =>
  Layer.effect(
    Source,
    Effect.suspend(() =>
      Wire.loopback(origin)
        ? makeAt(origin)
        : Effect.die(new Error("A model provider not at its own address must be on loopback."))
    )
  ).pipe(Layer.provide(FetchHttpClient.layer));
