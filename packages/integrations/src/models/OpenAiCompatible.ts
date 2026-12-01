/**
 * An OpenAI-compatible provider's adapter: text on the Chat Completions API (`POST
 * {address}/chat/completions`) through Effect's OpenAI-compatible `LanguageModel`
 * (`@effect/ai-openai-compat`), at the address its admin typed, with the company's key as a bearer
 * token, the one credential, and nothing else of Patchy's: no organization or project, no trace
 * headers, no tool definition, no user, no storage setting. It serves no decision: its free check
 * lists models, which can't show that it answers one.
 *
 * Every request goes through the pinned dial (`Network.ts`) and nothing else. Where the call
 * goes is learnt first, from the caller's read of the provider's address for the key its first
 * check read, and admitted, its name resolved once and every answer checked. Then the caller's
 * final check, the last thing before the request, answers the credentials, which go only if their
 * address is the one admitted, and the one client `Network.client` builds for that address sends
 * the request. A read or an admission that fails asks the final check before it answers, so a
 * refusal of the caller's authority or the provider's state is never masked by one about the
 * network. The key is sealed with the address it was checked at, so it goes to no other. Every
 * answer is asked for uncompressed, and one that comes compressed anyway is no answer Patchy
 * reads.
 *
 * Patchy reads every answer itself, from the body's own fields as the protocol's reference gives
 * them; Effect's decoding never decides. A gateway is the company's own software, so an answer that
 * isn't the protocol's shape reads as one Patchy can't read, never as the key, and nothing beyond
 * the protocol is assumed of it: a typed output asks for JSON in the instructions, never
 * `response_format`, which not every endpoint takes, and is checked on the host. A text answer ends
 * as its one choice says, read by the rule OpenRouter's adapter keeps for the same protocol
 * (`ChatCompletions`): a `refusal` on its message is `model_refused`, then an error the body
 * reports reads as the provider's failure whatever reason is beside it, then `finish_reason`:
 * `stop` is an answer, read for its `content`, unless the body holds what no plain answer can (a
 * message that isn't the assistant's, a tool call), `length` a cut-off at `maxOutputTokens`,
 * `content_filter` a refusal, and any other stop `source_unavailable`. A defect Effect's client
 * raises on an answer Patchy reads itself doesn't end the call. A refusal reads by its status as
 * the key check reads it: a 401 is the key, a 403 a permission the key lacks, a 429 a rate unless
 * OpenAI's own quota codes say it is a spending limit.
 */
import type { ModelUsage, ModelsDecided, ModelsGenerateArgs, ModelsGenerated } from "@patchy/api";
import * as OpenAiCompatClient from "@effect/ai-openai-compat/OpenAiClient";
import * as OpenAiCompatLanguageModel from "@effect/ai-openai-compat/OpenAiLanguageModel";
import * as AiError from "effect/ai/AiError";
import { toCodecOpenAI } from "effect/ai/OpenAiStructuredOutput";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as ChatCompletions from "./ChatCompletions.js";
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

/**
 * A Chat Completions answer as Patchy reads it: the protocol's reading (`ChatCompletions`), which
 * OpenRouter's adapter shares, and whether it reports an error, which no plain answer does.
 */
interface Chat {
  readonly finish: string | undefined;
  readonly refused: boolean;
  readonly content: string | undefined;
  /** It holds what no plain answer can. */
  readonly broken: boolean;
  /** It reports an error, at its top or on its choice, in whatever form. */
  readonly errored: boolean;
  readonly usage: ModelUsage;
}

/**
 * Whether a field says something, by the reader's rule: left out, null, false, or an empty string,
 * list or object only says "nothing here", however it is spelled.
 */
const said = (value: unknown) =>
  !ChatCompletions.unset(value) &&
  value !== false &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0) &&
  !(isRecord(value) && Object.keys(value).length === 0);

/** Whether an answer came as it was asked, uncompressed: one compressed anyway isn't read. */
const uncompressed = (headers: Readonly<Record<string, string>>) => {
  const encoding = (headers["content-encoding"] ?? "").trim().toLowerCase();
  return encoding === "" || encoding === "identity";
};

const chat: Wire.Reading<Chat> = {
  accepts: uncompressed,
  envelope: (body) => {
    const answer = ChatCompletions.read(body);
    if (answer === undefined) return undefined;
    return {
      finish: answer.finish,
      refused: answer.refused,
      content: answer.content,
      broken: answer.broken,
      errored: said(answer.body.error) || said(answer.choice?.error),
      usage: answer.usage
    };
  },
  usage: (answer) => answer?.usage ?? { inputTokens: null, outputTokens: null },
  ...refusals
};

/**
 * How a text answer ended, in OpenRouter's order: `undefined` when it stopped with an answer to
 * read. A refusal answers first, then an error the body reports, beside any `finish_reason`, as
 * the provider's failure, then `finish_reason`, which the reference requires: `stop` is an answer
 * unless the body holds what no plain answer can, `length` a cut-off, `content_filter` a refusal,
 * and any other reason a stop Patchy can't use. An answer without a reason, or without its one
 * choice, isn't one Patchy reads.
 */
const ending = (
  envelope: Chat | undefined,
  maxOutputTokens: number
): Errors.CallError | undefined => {
  if (envelope === undefined) return new Errors.Unavailable({ reason: "answer", sent: true });
  const usage = envelope.usage;
  if (envelope.refused) return new Errors.Refused({ usage });
  if (envelope.errored) return new Errors.Unavailable({ reason: "provider", sent: true, usage });
  switch (envelope.finish) {
    case "stop":
      return envelope.broken
        ? new Errors.Unavailable({ reason: "answer", sent: true, usage })
        : undefined;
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

/**
 * A call the pinned dial refused, nothing sent: an address that isn't public, or a stored one
 * Patchy can't read or dial, says it is the address's to change.
 */
const unreached = (refused: Network.AddressRefused): Errors.CallError =>
  new Errors.Unavailable({
    reason: "unreachable",
    sent: false,
    ...(refused.reason === "private"
      ? { refusedAddress: "private" as const }
      : refused.reason === "form"
        ? { refusedAddress: "unreadable" as const }
        : {})
  });
/** A stored address Patchy can't read, refused before anything is sent. */
const unreadable = unreached(new Network.AddressRefused({ reason: "form" }));

/**
 * A typed output as the JSON Schema the model is asked in its instructions to match, by Effect's
 * own transformer for OpenAI's protocol.
 */
const jsonSchemaOf = (schema: Source.Output) =>
  Effect.try({
    try: () => toCodecOpenAI(schema).jsonSchema,
    catch: () => new Errors.InvalidRequest({ reason: "output", sent: false })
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
   * Effect's compat client for one call, made only once the request is prepared: where the call
   * goes is learnt and admitted, then the caller's final check, the last thing before the request,
   * answers the credentials, which go only to the address admitted, and the client for that
   * address, with their key, sends the request it was handed. Nothing else of the client is used.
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
              // Where it goes, from the caller's read of the address; every caller gives one.
              if (dispatch.destination === undefined)
                return yield* Effect.die(
                  new Error("An OpenAI-compatible call is sent only where its caller read it goes.")
                );
              const learnt = yield* Effect.exit(dispatch.destination);
              /**
               * Refused before the final check ran: the final check is asked first, and its own
               * refusal, a provider paused or moved or the caller's access gone, is the answer;
               * `refusal`, about where the call goes, only when it would have passed.
               */
              const refusedBefore = (refusal: Errors.CallError | E) =>
                Effect.gen(function* () {
                  if (Option.isSome(yield* Wire.check(wire, dispatch))) wire.refused = refusal;
                  return yield* Effect.fail(withheld());
                });
              if (Exit.isFailure(learnt)) {
                const error = Cause.findErrorOption(learnt.cause);
                if (Option.isNone(error))
                  return yield* Effect.orDie(Effect.failCause(learnt.cause));
                return yield* refusedBefore(error.value);
              }
              if (learnt.value === undefined) return yield* refusedBefore(unreadable);
              const admitted = yield* admit(learnt.value);
              if (Result.isFailure(admitted))
                return yield* refusedBefore(unreached(admitted.failure));
              // The final check, the last thing before the request: a change that lands while
              // the name resolves is seen, and its credentials go only to the address admitted.
              const checked = yield* Wire.check(wire, dispatch);
              if (Option.isNone(checked)) return yield* Effect.fail(withheld());
              const credentials = Models.readOpenAiCompatibleCredentials(checked.value);
              if (Option.isNone(credentials)) {
                wire.refused = unreadable;
                return yield* Effect.fail(withheld());
              }
              if (credentials.value.address !== learnt.value) {
                wire.refused = new Errors.Unavailable({
                  reason: "connection_changed",
                  sent: false
                });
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
      const jsonSchema = schema === undefined ? undefined : yield* jsonSchemaOf(schema);
      // Instructions and Patchy's ask for JSON as system messages, the input alone in the user turn.
      const prompt = [
        ...(args.instructions === undefined
          ? []
          : [{ role: "system" as const, content: args.instructions }]),
        ...(jsonSchema === undefined
          ? []
          : [{ role: "system" as const, content: Wire.askForJson(jsonSchema) }]),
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
      // Text alone, even for a typed output, so nothing asks the endpoint for `response_format`.
      return yield* Wire.sending(
        LanguageModel.generateText({ prompt }).pipe(
          Effect.provide(model),
          Effect.exit,
          Effect.flatMap((exit) =>
            // An interruption, or a defect before an answer was read, ends the call as it is; a
            // defect Effect raised reading an answer Patchy reads itself doesn't.
            Exit.isFailure(exit) &&
            !Cause.hasFails(exit.cause) &&
            (Cause.hasInterrupts(exit.cause) || !Wire.answered(wire))
              ? Effect.orDie(Effect.failCause(exit.cause))
              : finished(exit)
          )
        ),
        dispatch
      );
    });

  /**
   * The model list, at the address the credentials hold, through the pinned dial: the key check
   * and a text role's suggestions. Its `ms` covers admission as well as the read, so a resolver
   * that is slow or never answers ends it within them, as unavailable. Credentials whose address
   * the dial refuses read nothing.
   */
  const list = (credentials: Redacted.Redacted<string>, ms: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const read = Models.readOpenAiCompatibleCredentials(credentials);
        if (Option.isNone(read))
          return yield* new Check.KeyCheckRefused({
            provider: "openai-compatible",
            reason: "address"
          });
        const admitted = yield* admit(read.value.address).pipe(
          Effect.timeoutOrElse({
            duration: ms,
            orElse: () =>
              Effect.succeed(Result.fail(new Network.AddressRefused({ reason: "unavailable" })))
          })
        );
        if (Result.isFailure(admitted)) return yield* unchecked(admitted.failure);
        const left = ms - ((yield* Clock.currentTimeMillis) - started);
        if (left <= 0)
          return yield* new Check.KeyCheckRefused({
            provider: "openai-compatible",
            reason: "unavailable"
          });
        const dialled = yield* Network.client(admitted.success);
        return yield* Check.read(
          dialled,
          `${admitted.success.base}/models`,
          Redacted.make(read.value.key),
          Wire.bearer,
          listed,
          left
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
