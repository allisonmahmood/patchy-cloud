/**
 * An OpenAI-compatible provider's adapter: text on the Chat Completions API (`POST
 * {address}/chat/completions`) through Effect's OpenAI-compatible `LanguageModel`
 * (`@effect/ai-openai-compat`), at the address its admin typed, with the company's key as a bearer
 * token, the one credential, and nothing else of Patchy's: no organization or project, no trace
 * headers, no tool definition, no user, no storage setting. It serves no decision: its free check
 * lists models, which can't show that it answers one.
 *
 * Every request goes through the pinned dial (`Network.ts`) and nothing else: once the caller's
 * final check has answered the credentials, the address they hold is admitted, its name resolved
 * once and every answer checked, and the one client `Network.client` builds for that admitted
 * address sends the request. The key is sealed with the address it was checked at, so it goes to
 * no other.
 *
 * Patchy reads every answer itself, from the body's own fields as the protocol's reference gives
 * them; Effect's decoding never decides. A gateway is the company's own software, so an answer that
 * isn't the protocol's shape reads as one Patchy can't read, never as the key. A text answer ends
 * as its first choice says: a `refusal` on its message is `model_refused`, then `finish_reason`:
 * `stop` is an answer, read for its `content`, `length` a cut-off at `maxOutputTokens`,
 * `content_filter` a refusal, and any other stop `source_unavailable`. A refusal reads by its
 * status as the key check reads it: a 401 is the key, a 403 a permission the key lacks, a 429 a
 * rate unless OpenAI's own quota codes say it is a spending limit.
 */
import type { ModelsDecided, ModelsGenerateArgs, ModelsGenerated } from "@patchy/api";
import * as OpenAiCompatClient from "@effect/ai-openai-compat/OpenAiClient";
import * as OpenAiCompatLanguageModel from "@effect/ai-openai-compat/OpenAiLanguageModel";
import * as AiError from "effect/ai/AiError";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as Check from "./Check.js";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import * as Network from "./Network.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const parsed = (body: string) => Option.getOrUndefined(decodeJson(body));

/** OpenAI's codes for a spending limit, which waiting doesn't clear, where a gateway passes them on. */
const quotaCodes = new Set(["insufficient_quota", "billing_hard_limit_reached"]);

/** How a refusal reads, the same for a call and the key check: its status, and its body's own fields. */
const refusals = {
  // `{ error: { type, code, message } }` as the reference gives it; anything else names nothing.
  refusal: (body: string): Wire.Refusal => {
    const whole = parsed(body);
    const error = isRecord(whole) && isRecord(whole.error) ? whole.error : undefined;
    return {
      ...(typeof error?.type === "string" ? { type: error.type } : {}),
      ...(typeof error?.code === "string" ? { code: error.code } : {})
    };
  },
  quota: (status: number, error: Wire.Refusal | undefined) =>
    status === 429 && (quotaCodes.has(error?.code ?? "") || quotaCodes.has(error?.type ?? "")),
  // As the key check reads a 403, by its status: the key may not do this, which is its owner's to
  // grant on the gateway, or another key's to have.
  reads: (status: number) => (status === 403 ? ("permission" as const) : undefined)
};

/** A Chat Completions answer as Patchy reads it: its first choice and its usage, nothing more. */
interface Chat {
  /** How many choices it holds. */
  readonly choices: number;
  readonly finish: string | undefined;
  /** The message's `content`, where it is text. */
  readonly content: string | undefined;
  /** The message carries a refusal. */
  readonly refused: boolean;
  readonly usage: unknown;
}

const usageOf = (envelope: Chat | undefined) => {
  const usage = envelope?.usage;
  return {
    inputTokens: Wire.tokens(
      isRecord(usage) && typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined
    ),
    outputTokens: Wire.tokens(
      isRecord(usage) && typeof usage.completion_tokens === "number"
        ? usage.completion_tokens
        : undefined
    )
  };
};

const chat: Wire.Reading<Chat> = {
  // An object with a `choices` list is the protocol's answer; anything else isn't one.
  envelope: (body) => {
    const whole = parsed(body);
    if (!isRecord(whole) || !Array.isArray(whole.choices)) return undefined;
    const first: unknown = whole.choices[0];
    const message = isRecord(first) && isRecord(first.message) ? first.message : undefined;
    return {
      choices: whole.choices.length,
      finish:
        isRecord(first) && typeof first.finish_reason === "string"
          ? first.finish_reason
          : undefined,
      content: typeof message?.content === "string" ? message.content : undefined,
      refused: typeof message?.refusal === "string" && message.refusal !== "",
      usage: whole.usage
    };
  },
  usage: usageOf,
  ...refusals
};

/**
 * How a text answer ended, from its first choice: `undefined` when it stopped with an answer to
 * read. A refusal answers first, then `finish_reason`, which the reference requires: an answer
 * without one, or without a choice, isn't one Patchy reads.
 */
const ending = (
  envelope: Chat | undefined,
  maxOutputTokens: number
): Errors.CallError | undefined => {
  if (envelope === undefined) return new Errors.Unavailable({ reason: "answer", sent: true });
  const usage = usageOf(envelope);
  if (envelope.choices === 0)
    return new Errors.Unavailable({ reason: "answer", sent: true, usage });
  if (envelope.refused) return new Errors.Refused({ usage });
  switch (envelope.finish) {
    case "stop":
      return undefined;
    case "length":
      return new Errors.OutputTruncated({ maxOutputTokens, usage });
    case "content_filter":
      return new Errors.Refused({ usage });
    case undefined:
      return new Errors.Unavailable({ reason: "answer", sent: true, usage });
    default:
      return new Errors.Unavailable({ reason: "stopped", sent: true, usage });
  }
};

/** `GET {address}/models` as the reference gives it, read leniently: each model's id. */
const ModelList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });
const decodeModelList = Schema.decodeUnknownOption(Schema.fromJsonString(ModelList));
const listed = Check.listReading(chat, (body) => Option.getOrUndefined(decodeModelList(body)));

/** A call the pinned dial refused, nothing sent: an address that isn't public says so. */
const unreached = (refused: Network.AddressRefused): Errors.CallError =>
  refused.reason === "form"
    ? new Errors.Unavailable({ reason: "key", sent: false })
    : new Errors.Unavailable({
        reason: "unreachable",
        sent: false,
        ...(refused.reason === "private" ? { privateAddress: true as const } : {})
      });

/**
 * The key check's word for an address the pinned dial refused: one that resolves to nothing or to
 * no public address is the address's, one that couldn't be resolved for now an outage.
 */
const unchecked = (refused: Network.AddressRefused) =>
  new Check.KeyCheckRefused({
    provider: "openai-compatible",
    reason: refused.reason === "unavailable" ? "unavailable" : "address"
  });

const withheld = () =>
  AiError.make({
    module: "ModelsOpenAiCompatible",
    method: "createResponse",
    reason: new AiError.UnknownError({ description: "Not sent." })
  });

/** The compat client's own HTTP client, which nothing uses: every request goes through the dial. */
const unused: OpenAiCompatClient.Service["client"] = HttpClient.makeWith<
  never,
  never,
  HttpClientError.HttpClientError,
  never
>(() => Effect.die(new Error("Patchy sends only through the pinned dial.")), Effect.succeed);

/**
 * The adapter, over the `Network` its pinned dial resolves and connects on. It takes no HTTP client
 * from its environment: every request is sent by `Network.client` for an address admitted for it.
 */
export const make = Effect.fn("ModelsOpenAiCompatible.make")(function* () {
  const network = yield* Network.Network;
  const admit = (address: string) =>
    Network.admit(address).pipe(Effect.provideService(Network.Network, network), Effect.result);

  /**
   * Effect's compat client for one call, made only once the request is prepared: the caller's final
   * check answers the credentials, their address is admitted, and the client for that address,
   * with their key, sends the request it was handed. Nothing else of the client is used.
   */
  const client = <E>(wire: Wire.Wire<E, Chat>, dispatch: Source.Dispatch<E>) =>
    Layer.succeed(
      OpenAiCompatClient.OpenAiClient,
      OpenAiCompatClient.OpenAiClient.of({
        client: unused,
        createResponseStream: () =>
          Effect.die(new Error("Patchy sends one Chat Completions request, never a stream.")),
        createEmbedding: () => Effect.die(new Error("Patchy sends no embedding.")),
        createResponse: (payload) =>
          Effect.scoped(
            Effect.gen(function* () {
              const checked = yield* Wire.check(wire, dispatch);
              if (Option.isNone(checked)) return yield* Effect.fail(withheld());
              const credentials = Models.readOpenAiCompatibleCredentials(checked.value);
              if (Option.isNone(credentials)) {
                wire.refused = new Errors.Unavailable({ reason: "key", sent: false });
                return yield* Effect.fail(withheld());
              }
              const admitted = yield* admit(credentials.value.address);
              if (Result.isFailure(admitted)) {
                wire.refused = unreached(admitted.failure);
                return yield* Effect.fail(withheld());
              }
              const dialled = yield* Network.client(admitted.success);
              const compat = yield* OpenAiCompatClient.make({
                apiUrl: admitted.success.base,
                apiKey: Redacted.make(credentials.value.key),
                transformClient: Wire.guarded(wire, dispatch, chat, "signed")
              }).pipe(Effect.provide(Wire.transport(dialled, dispatch.attempt)));
              return yield* compat.createResponse(payload);
            })
          )
      })
    );

  const generate = <E>(
    target: Source.Target,
    args: typeof ModelsGenerateArgs.Type,
    schema: Source.Output | undefined,
    dispatch: Source.Dispatch<E>
  ): Effect.Effect<ModelsGenerated, Errors.CallError | E> =>
    Effect.gen(function* () {
      // Instructions as a system message, the input alone in the user turn.
      const prompt = [
        ...(args.instructions === undefined
          ? []
          : [{ role: "system" as const, content: args.instructions }]),
        { role: "user" as const, content: Wire.inputText(args.input) }
      ];
      const wire: Wire.Wire<E, Chat> = {};
      const model = OpenAiCompatLanguageModel.layer({
        model: target.model,
        config: { max_tokens: args.maxOutputTokens }
      }).pipe(Layer.provide(client(wire, dispatch)));
      /** The answer's own ending decides, then its content; Effect's reading of it is never used. */
      const finished = (
        exit: Exit.Exit<unknown, AiError.AiError>
      ): Effect.Effect<ModelsGenerated, Errors.CallError | E> => {
        const usage = chat.usage(wire.envelope);
        if (wire.status !== undefined) dispatch.attempt.usage = usage;
        const unread = Wire.unanswered(exit, wire, dispatch.attempt, chat);
        if (unread !== undefined) return Effect.fail(unread);
        const ended = ending(wire.envelope, args.maxOutputTokens);
        if (ended !== undefined) return Effect.fail(ended);
        const text = wire.envelope?.content;
        if (text === undefined || text === "")
          return Effect.fail(new Errors.Unavailable({ reason: "answer", sent: true, usage }));
        if (schema === undefined) return Effect.succeed({ text, usage });
        return Option.match(
          Option.flatMap(
            decodeJson(text),
            Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })
          ),
          {
            onNone: () => Effect.fail(new Errors.ShapeMismatch({ usage })),
            onSome: (value) => Effect.succeed({ value: value as typeof Schema.Json.Type, usage })
          }
        );
      };
      const request: Effect.Effect<unknown, AiError.AiError, LanguageModel.LanguageModel> =
        schema === undefined
          ? LanguageModel.generateText({ prompt })
          : LanguageModel.generateObject({ prompt, schema, objectName: "output" });
      return yield* Wire.sending(
        request.pipe(
          Effect.provide(model),
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isFailure(exit) && !Cause.hasFails(exit.cause)
              ? Effect.orDie(Effect.failCause(exit.cause))
              : finished(exit)
          )
        ),
        dispatch
      );
    });

  /**
   * The model list, at the address the credentials hold, through the pinned dial: the key check
   * and a text role's suggestions. Credentials whose address the dial refuses read nothing.
   */
  const list = (credentials: Redacted.Redacted<string>, ms: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const read = Models.readOpenAiCompatibleCredentials(credentials);
        if (Option.isNone(read))
          return yield* new Check.KeyCheckRefused({
            provider: "openai-compatible",
            reason: "address"
          });
        const admitted = yield* admit(read.value.address);
        if (Result.isFailure(admitted)) return yield* unchecked(admitted.failure);
        const dialled = yield* Network.client(admitted.success);
        return yield* Check.read(
          dialled,
          `${admitted.success.base}/models`,
          Redacted.make(read.value.key),
          Wire.bearer,
          listed,
          ms
        );
      })
    );

  return {
    // The free check: `GET {address}/models`, which lists the models the gateway serves and makes
    // no generation. Only a list of ids passes, never another JSON value.
    check: (key: Redacted.Redacted<string>) =>
      list(key, Check.CHECK_MS).pipe(
        Effect.flatMap((answer) => {
          const refused = Check.refusalOf("openai-compatible", answer, listed);
          return refused === undefined ? Effect.void : Effect.fail(refused);
        })
      ),
    // The same list suggests a text role's model; any refusal suggests nothing.
    models: (key: Redacted.Redacted<string>) =>
      list(key, Check.SUGGEST_MS).pipe(
        Effect.map((answer) =>
          Check.listed((answer.envelope?.data ?? []).map((model) => model.id))
        ),
        Effect.orElseSucceed(() => [])
      ),
    /** It serves no decision role, so nothing is sent. */
    decide: <E>(): Effect.Effect<ModelsDecided, Errors.CallError | E> =>
      Effect.fail(new Errors.Unavailable({ reason: "model", sent: false })),
    generate
  } satisfies Source.Adapter;
});
