/**
 * Amazon Bedrock's adapter: text on Converse (`POST /model/{modelId}/converse`) through Effect's
 * `LanguageModel`, at the Bedrock Runtime endpoint of the region an admin chose, each request
 * signed with Signature Version 4 by Effect's Bedrock client with the company's access key, and
 * nothing else of Patchy's: no guardrail, request metadata, service tier, performance setting,
 * project or prompt resource, no tool definition, no reasoning to send back, no trace headers.
 * Converse takes no storage instruction. Bedrock has no decision endpoint, so a decision call is
 * refused with nothing sent. `Models.capabilities.bedrock` names the pages each behaviour was read
 * from.
 *
 * The region and the keys are one provider's sealed credentials, which the caller's final check
 * answers once the request is prepared. Only then is the client made for that region and the
 * request signed, so where it goes and what signs it are what that check read.
 *
 * How a call ended is read from the answer's own `stopReason` before anything decodes its content:
 * `guardrail_intervened` and `content_filtered` are `model_refused`, the raw reason kept for the
 * attempt record; `max_tokens` and `model_context_window_exceeded` are `output_truncated`;
 * `end_turn` is an answer, once the whole answer is what Converse's API model requires of one;
 * any other stop is `source_unavailable`. The answer is the text of its `text` blocks; reasoning
 * blocks are never returned or recorded. A typed output asks for JSON in the instructions on
 * every model, never through a tool, and is checked on the host. Signing takes `Digest` and `Mac`
 * from the environment.
 */
import type { ModelsDecided, ModelsGenerateArgs, ModelsGenerated } from "@patchy/api";
import * as AmazonBedrockClient from "@effect/ai-amazon-bedrock/AmazonBedrockClient";
import * as AmazonBedrockLanguageModel from "@effect/ai-amazon-bedrock/AmazonBedrockLanguageModel";
import * as AiError from "effect/ai/AiError";
import { toCodecAnthropic } from "effect/ai/AnthropicStructuredOutput";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import { registry } from "@patchy/limits/registry";
import * as Check from "./Check.js";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import type * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/** The Bedrock Runtime endpoint of a region; an admin picks the region, never the host. */
export const ORIGIN = "https://bedrock-runtime.{region}.amazonaws.com";
/** The Bedrock control plane of a region, where the check on connect lists foundation models. */
export const CONTROL_ORIGIN = "https://bedrock.{region}.amazonaws.com";
/** An origin for a region: the pattern's host there, or a loopback origin as it is. */
const at = (origin: string, region: string) => origin.replace("{region}", region);

const CHECK_MS = registry["integration.deadline"].default;

const isNode = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What a 2xx answer says of how it ended, read leniently and on its own, so a content block or a
 * count that can't be read leaves a readable ending.
 */
const Ending = Schema.Struct({ stopReason: Schema.optionalKey(Schema.NullOr(Schema.String)) });
const decodeEnding = Schema.decodeUnknownOption(Ending);
/** A 2xx answer as read: its ending, and its usage, output and metrics as they came. */
type Envelope = typeof Ending.Type & {
  readonly usage?: unknown;
  readonly output?: unknown;
  readonly metrics?: unknown;
};
/** A refusal's body, where it names its type: `__type` or `code`, beside its `message`. */
const ErrorBody = Schema.Struct({
  __type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  code: Schema.optionalKey(Schema.NullOr(Schema.String))
});
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * A refusal's type as AWS's JSON protocol names it: the `x-amzn-errortype` header, else the
 * body's `__type` or `code`, cut to the shape's name (before any `:`, after any `#`).
 */
const errorType = (body: string, headers: Readonly<Record<string, string>>) => {
  const named = Option.getOrUndefined(decodeErrorBody(body));
  const value = headers["x-amzn-errortype"] ?? named?.__type ?? named?.code ?? undefined;
  if (value === undefined) return undefined;
  const shape = value.split(":")[0]!;
  const type = shape.includes("#") ? shape.slice(shape.indexOf("#") + 1) : shape;
  return type.trim() === "" ? undefined : type.trim();
};

/** A count as the answer gave it, or null when it isn't one Patchy can read. */
const countOf = (value: unknown) => Wire.tokens(typeof value === "number" ? value : undefined);
/** A cache count, which the answer may leave out: none then. */
const cachedOf = (value: unknown) => (value === undefined || value === null ? 0 : countOf(value));

/**
 * What it counted, each count kept when it can be read whatever the others are: input is the
 * documented sum of uncached, cache-read and cache-written, unknown when any of them is or the sum
 * isn't a count Patchy can read.
 */
const usageOf = (envelope: Envelope | undefined) => {
  const usage = isNode(envelope?.usage) ? envelope.usage : {};
  const parts = [
    countOf(usage.inputTokens),
    cachedOf(usage.cacheReadInputTokens),
    cachedOf(usage.cacheWriteInputTokens)
  ];
  return {
    inputTokens: parts.includes(null)
      ? null
      : Wire.tokens(parts.reduce<number>((sum, part) => sum + (part ?? 0), 0)),
    outputTokens: countOf(usage.outputTokens)
  };
};

/**
 * A signature refused with a 400: Bedrock's troubleshooting page names `IncompleteSignature`, and
 * AWS's JSON services name a signature's failures `IncompleteSignatureException` and
 * `InvalidSignatureException`, each a 400.
 */
const refusedSignatures = new Set([
  "IncompleteSignature",
  "IncompleteSignatureException",
  "InvalidSignatureException"
]);

/** How Bedrock's refusals read, from their type and status alone; its message is never read. */
const refusals = {
  refusal: (body: string, headers: Readonly<Record<string, string>>): Wire.Refusal => {
    const type = errorType(body, headers);
    return type === undefined ? {} : { type };
  },
  // Converse documents no credit or spend refusal: an AWS budget alerts, and a budget action
  // that denies the key is an access refusal.
  quota: () => false,
  reads: (status: number, error: Wire.Refusal | undefined) => {
    // A model that took too long, or failed, isn't the request's fault (ModelTimeoutException,
    // ModelErrorException), and a model not yet ready to serve isn't a rate.
    if (status === 408 || status === 424) return "provider" as const;
    if (status === 429 && error?.type === "ModelNotReadyException") return "provider" as const;
    // The common errors Bedrock documents with a 400: a throttle, a signature or permission, and
    // a signature whose time AWS no longer accepts, which is the host's clock, not the request.
    if (status === 400 && error?.type === "ThrottlingException") return "requests" as const;
    if (status === 400 && error?.type === "RequestExpired") return "provider" as const;
    // A permission the key's identity lacks, as the key check reads it, on whatever status:
    // `NotAuthorized`, and a 403 `AccessDeniedException`. The key signed; it may not do this.
    if (
      error?.type === "NotAuthorized" ||
      (status === 403 && error?.type === "AccessDeniedException")
    )
      return "permission" as const;
    if (status === 400 && error?.type !== undefined && refusedSignatures.has(error.type))
      return "key" as const;
    // A service the account hasn't subscribed or opted in to is the account's, as the key check
    // reads it: a new key won't change it.
    if (error?.type === "OptInRequired") return "access" as const;
    return undefined;
  }
};

const reading: Wire.Reading<Envelope> = {
  envelope: (body) => {
    const parsed = Option.getOrUndefined(decodeJson(body));
    if (!isNode(parsed)) return undefined;
    return {
      ...Option.getOrElse(decodeEnding(parsed), () => ({})),
      usage: parsed.usage,
      output: parsed.output,
      metrics: parsed.metrics
    };
  },
  usage: usageOf,
  ...refusals
};

/**
 * How a text answer ended, from its own `stopReason`: `undefined` when the model finished its
 * turn. A guardrail or content filter is a refusal whatever text came with it, the guardrail's
 * own message included. The API model requires a stop reason, so an answer without one is no
 * answer Patchy reads.
 */
const ending = (
  envelope: Envelope | undefined,
  maxOutputTokens: number
): Errors.CallError | undefined => {
  if (envelope === undefined) return new Errors.Unavailable({ reason: "answer", sent: true });
  const usage = usageOf(envelope);
  switch (envelope.stopReason) {
    case undefined:
    case null:
    case "":
      return new Errors.Unavailable({ reason: "answer", sent: true, usage });
    case "end_turn":
      return undefined;
    case "guardrail_intervened":
    case "content_filtered":
      return new Errors.Refused({ usage, stopReason: envelope.stopReason });
    case "max_tokens":
      return new Errors.OutputTruncated({ maxOutputTokens, usage });
    case "model_context_window_exceeded":
      return new Errors.OutputTruncated({ maxOutputTokens, stop: "context_window", usage });
    default:
      // A tool call, a stop sequence or malformed output, none of which Patchy asks for.
      return new Errors.Unavailable({ reason: "stopped", sent: true, usage });
  }
};

/**
 * A union's one member as AWS's JSON protocol reads it: `__type` is ignored, and a member that is
 * null isn't set. Undefined unless exactly one member is set.
 */
const memberOf = (value: unknown): readonly [string, unknown] | undefined => {
  if (!isNode(value)) return undefined;
  const set = Object.entries(value).filter(
    ([name, member]) => name !== "__type" && member !== null && member !== undefined
  );
  return set.length === 1 ? set[0] : undefined;
};

/**
 * The content block union's members other than `text`, as the API model names them: each holds
 * an object, and the unions among them an object of one member. A tool's call, result, addition
 * or removal is never part of a finished answer, since Patchy offers no tool.
 */
const blockMembers: ReadonlyMap<string, "structure" | "union" | "tool"> = new Map([
  ["image", "structure"],
  ["document", "structure"],
  ["video", "structure"],
  ["audio", "structure"],
  ["toolUse", "tool"],
  ["toolResult", "tool"],
  ["guardContent", "union"],
  ["cachePoint", "structure"],
  ["reasoningContent", "union"],
  ["citationsContent", "structure"],
  ["searchResult", "structure"],
  ["toolAddition", "tool"],
  ["toolRemoval", "tool"]
]);
/** What each member of the unions among them holds, as the API model gives it. */
const unionMembers: ReadonlyMap<string, ReadonlyMap<string, "string" | "structure">> = new Map([
  [
    "reasoningContent",
    new Map([
      ["reasoningText", "structure"],
      ["redactedContent", "string"]
    ])
  ],
  [
    "guardContent",
    new Map([
      ["text", "structure"],
      ["image", "structure"]
    ])
  ]
]);

/**
 * Whether a block's one member is one a finished answer may hold: `text` a string, a named
 * member its object, a nested union one member of the kind the API model gives it. A member the
 * API model doesn't name yet is passed over whatever it holds, as Smithy has clients allow for a
 * union's new members.
 */
const blockFits = (name: string, value: unknown) => {
  if (name === "text") return typeof value === "string";
  const kind = blockMembers.get(name);
  if (kind === undefined) return true;
  if (kind === "tool" || !isNode(value)) return false;
  if (kind === "structure") return true;
  const inner = memberOf(value);
  if (inner === undefined) return false;
  const holds = unionMembers.get(name)?.get(inner[0]);
  return (
    holds === undefined || (holds === "string" ? typeof inner[1] === "string" : isNode(inner[1]))
  );
};

/**
 * A finished answer's text, or undefined when the answer isn't read as one. It checks the response
 * envelope, each block's container and the kinds of the members the API model names: `output` set
 * to its one member, `message`, from the assistant, with a `content` list; `usage` with its three
 * counts and any cache count it gives a count; `metrics` with its latency; each block a union set
 * to one member that a finished answer may hold (`memberOf`, `blockFits`). `text` is read and
 * every other member passed over. It does not validate the insides of blocks it passes over (an
 * image, a document, citations and the like) nor fields it doesn't read (`cacheDetails`, `trace`,
 * `performanceConfig`, `serviceTier`), and it accepts counts up to the safe-integer limit rather
 * than the API model's 32-bit range. An empty list is an answer with no text: the API model gives
 * the list no minimum.
 */
const completed = (envelope: Envelope | undefined): string | undefined => {
  const output = memberOf(envelope?.output);
  if (output === undefined || output[0] !== "message" || !isNode(output[1])) return undefined;
  const { role, content } = output[1];
  if (role !== "assistant" || !Array.isArray(content)) return undefined;
  const usage = envelope?.usage;
  if (
    !isNode(usage) ||
    [usage.inputTokens, usage.outputTokens, usage.totalTokens].some(
      (count) => countOf(count) === null
    ) ||
    [usage.cacheReadInputTokens, usage.cacheWriteInputTokens].some(
      (count) => cachedOf(count) === null
    )
  )
    return undefined;
  const metrics = envelope?.metrics;
  if (!isNode(metrics) || countOf(metrics.latencyMs) === null) return undefined;
  let text = "";
  for (const block of content) {
    const member = memberOf(block);
    if (member === undefined || !blockFits(...member)) return undefined;
    const [name, value] = member;
    if (name === "text" && typeof value === "string") text += value;
  }
  return text;
};

/**
 * The typed answer, checked on the host against the call's output, or nothing if it isn't one. A
 * field the output doesn't declare, at any depth, makes it none, as the schema asked for says
 * with `additionalProperties: false`.
 */
const typedValue = (schema: Source.Output, text: string) =>
  Option.flatMap(decodeJson(text), (parsed) =>
    Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })(parsed)
  );

/**
 * A typed output as the JSON Schema the model is asked to match, by the transformer Effect's
 * Bedrock model converts with.
 */
const jsonSchemaOf = (schema: Source.Output) =>
  Effect.try({
    try: () => toCodecAnthropic(schema).jsonSchema,
    catch: () => new Errors.InvalidRequest({ reason: "output", sent: false })
  });

/** A failure carrying nothing, for Effect's client; the refusal it stands for waits in the wire. */
const withheld = () =>
  AiError.make({
    module: "ModelsBedrock",
    method: "converse",
    reason: new AiError.UnknownError({ description: "Not sent." })
  });

/** What Patchy never sends through Effect's Bedrock client: anything but Converse. */
const unused: AmazonBedrockClient.Service["client"] = HttpClient.makeWith<
  never,
  never,
  AiError.AiError | HttpClientError.HttpClientError,
  never
>(() => Effect.die(new Error("Patchy sends only Converse.")), Effect.succeed);

/**
 * Bedrock's adapter over the process's HTTP client, at `origin`: the pattern a region fills, or
 * one loopback origin for every region. A published call passes the host's admission queue
 * before it gets here.
 */
export const make = Effect.fn("ModelsBedrock.make")(function* (origin: string) {
  const http = yield* HttpClient.HttpClient;
  // SHA-256 and HMAC for Effect's signer, from the environment, as every crypto dependency is.
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;

  /**
   * Effect's Bedrock client for one call, made only once the request is prepared: Converse asks
   * the caller's final check for the credentials, then makes the client for their region with
   * their keys and sends the request it was handed, signed with them. Nothing else of the client
   * is used.
   */
  const client = <E>(wire: Wire.Wire<E, Envelope>, dispatch: Source.Dispatch<E>) =>
    Layer.succeed(
      AmazonBedrockClient.AmazonBedrockClient,
      AmazonBedrockClient.AmazonBedrockClient.of({
        client: unused,
        converseStream: () => Stream.die(new Error("Patchy sends only Converse.")),
        converse: ({ system, ...request }) =>
          Effect.gen(function* () {
            const checked = yield* Wire.check(wire, dispatch);
            if (Option.isNone(checked)) return yield* Effect.fail(withheld());
            const credentials = Models.readBedrockCredentials(checked.value);
            if (Option.isNone(credentials)) {
              wire.refused = new Errors.Unavailable({ reason: "key", sent: false });
              return yield* Effect.fail(withheld());
            }
            const { region, accessKeyId, secretAccessKey } = credentials.value;
            const bedrock = yield* AmazonBedrockClient.make({
              region,
              apiUrl: at(origin, region),
              accessKeyId,
              secretAccessKey: Redacted.make(secretAccessKey),
              transformClient: Wire.guarded(wire, dispatch, reading, "signed")
            });
            // No `system` when there are no instructions, as Converse leaves it out.
            return yield* bedrock.converse(
              system === undefined || system.length === 0 ? request : { system, ...request }
            );
          }).pipe(
            Effect.provide(Wire.transport(http, dispatch.attempt)),
            Effect.provideService(Digest.Digest, digest),
            Effect.provideService(Mac.Mac, mac)
          )
      })
    );

  /** Bedrock has no decision endpoint, so nothing is sent. */
  const decide = <E>(): Effect.Effect<ModelsDecided, Errors.CallError | E> =>
    Effect.fail(new Errors.Unavailable({ reason: "model", sent: false }));

  const generate = <E>(
    target: Source.Target,
    args: typeof ModelsGenerateArgs.Type,
    schema: Source.Output | undefined,
    dispatch: Source.Dispatch<E>
  ): Effect.Effect<ModelsGenerated, Errors.CallError | E> =>
    Effect.gen(function* () {
      const jsonSchema = schema === undefined ? undefined : yield* jsonSchemaOf(schema);
      // Instructions and Patchy's ask for JSON go in `system`, the input alone in the user turn.
      const prompt = [
        ...(args.instructions === undefined
          ? []
          : [{ role: "system" as const, content: args.instructions }]),
        ...(jsonSchema === undefined
          ? []
          : [{ role: "system" as const, content: Wire.askForJson(jsonSchema) }]),
        { role: "user" as const, content: Wire.inputText(args.input) }
      ];
      const wire: Wire.Wire<E, Envelope> = {};
      // Text alone, `generateText` even for a typed output, so Effect never asks through a tool.
      const model = AmazonBedrockLanguageModel.layer({
        model: target.model,
        config: { inferenceConfig: { maxTokens: args.maxOutputTokens } }
      }).pipe(Layer.provide(client(wire, dispatch)));
      /** The answer's own ending decides, then its text; Effect's reading of it is never used. */
      const finished = (
        exit: Exit.Exit<unknown, AiError.AiError>
      ): Effect.Effect<ModelsGenerated, Errors.CallError | E> => {
        const usage = usageOf(wire.envelope);
        if (wire.status !== undefined) dispatch.attempt.usage = usage;
        const unread = Wire.unanswered(exit, wire, dispatch.attempt, reading);
        if (unread !== undefined) return Effect.fail(unread);
        const ended = ending(wire.envelope, args.maxOutputTokens);
        if (ended !== undefined) return Effect.fail(ended);
        const text = completed(wire.envelope);
        if (text === undefined)
          return Effect.fail(new Errors.Unavailable({ reason: "answer", sent: true, usage }));
        if (schema === undefined) return Effect.succeed({ text, usage });
        return Option.match(typedValue(schema, text), {
          onNone: () => Effect.fail(new Errors.ShapeMismatch({ usage })),
          onSome: (value) => Effect.succeed({ value: value as typeof Schema.Json.Type, usage })
        });
      };
      return yield* Wire.sending(
        LanguageModel.generateText({ prompt }).pipe(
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

  // The check and its suggestions are one ListFoundationModels, at the control plane of the region
  // the credentials name, or at the loopback origin of a test's or the dev runner's fake.
  const listed = (key: Redacted.Redacted<string>, ms: number) =>
    check(key, origin === ORIGIN ? CONTROL_ORIGIN : origin, ms).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Mac.Mac, mac)
    );

  return {
    decide,
    generate,
    check: (key) =>
      listed(key, Check.CHECK_MS).pipe(
        Effect.asVoid,
        Effect.catchTags({
          ModelsBedrockCheckRefused: (refused) =>
            Effect.fail(
              new Check.KeyCheckRefused({
                provider: "bedrock",
                // Credentials not in AWS's form reach no check: the store refuses them first.
                reason:
                  refused.reason === "form" || refused.reason === "temporary"
                    ? "key"
                    : refused.reason,
                ...(refused.upstreamStatus === undefined
                  ? {}
                  : { upstreamStatus: refused.upstreamStatus })
              })
            )
        })
      ),
    // Foundation models with text output are suggestions alone: a newer model is called by the
    // inference profile its card gives, which this list doesn't hold.
    models: (key) =>
      listed(key, Check.SUGGEST_MS).pipe(
        Effect.map((found) => Check.listed(found.models)),
        Effect.catchTags({ ModelsBedrockCheckRefused: () => Effect.succeed([]) })
      )
  } satisfies Source.Adapter;
});

// ---------- the check on connect ----------

/** Why the check on connect refused Bedrock's credentials; nothing was spent. */
export class CheckRefused extends Schema.TaggedError<CheckRefused>()("ModelsBedrockCheckRefused", {
  reason: Schema.Literals([
    "form",
    "temporary",
    "permission",
    "access",
    "address",
    "key",
    "rate",
    "unavailable"
  ]),
  upstreamStatus: Schema.optionalKey(Schema.Int)
}) {
  readonly code = "check_refused" as const;
  override get message() {
    return {
      form: "Amazon Bedrock takes an AWS region code such as us-east-1, never a host, and an IAM user's access key id and secret access key.",
      temporary:
        "Amazon Bedrock needs an IAM user's long-term access key, whose id starts with AKIA. This one starts with ASIA, a temporary key from AWS STS, which needs a session token Patchy doesn't take.",
      permission:
        "This access key may not list Bedrock's foundation models: give its IAM user bedrock:ListFoundationModels, and bedrock:InvokeModel for calls.",
      access:
        "AWS refused Patchy's request for this account: it may need to subscribe to Bedrock, or opt in to this region.",
      address: "Amazon Bedrock has no address in this region.",
      key: "AWS doesn't accept this access key id and secret access key.",
      rate: "AWS is refusing this account's requests for now. Try again shortly.",
      unavailable: "Amazon Bedrock couldn't be reached in this region, or didn't answer."
    }[this.reason];
  }
}

/** A ListFoundationModels answer as read: each model's id and what it outputs. */
const Listed = Schema.Struct({
  modelSummaries: Schema.Array(
    Schema.Struct({
      modelId: Schema.String,
      outputModalities: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String)))
    })
  )
});
type Listed = typeof Listed.Type;
const decodeListed = Schema.decodeUnknownOption(Schema.fromJsonString(Listed));
const listing: Wire.Reading<Listed> = {
  envelope: (body) => Option.getOrUndefined(decodeListed(body)),
  usage: () => ({ inputTokens: null, outputTokens: null }),
  ...refusals
};

/**
 * The check on connect, which spends nothing: ListFoundationModels (`GET /foundation-models`) at
 * the control plane of the credentials' region, signed with them as a call is, once, never
 * redirected, within `integration.deadline`. It takes the credentials as an admin typed them,
 * sealed by `Models.bedrockCredentials`, and reads them as the store does, so nothing leaves
 * unless the region is in AWS's form: `form` or `temporary` otherwise. `origin` is the control
 * plane's pattern, or a loopback origin for the fake; any other stops the check, sending nothing.
 * Answers the ids of the foundation models with text output there, which are suggestions, not
 * targets a call can always use; refuses `permission` when the key may not list them, naming the
 * permission calls need too.
 */
export const check = Effect.fn("ModelsBedrock.check")(function* (
  sealed: Redacted.Redacted<string>,
  origin: string = CONTROL_ORIGIN,
  ms: number = CHECK_MS
) {
  if (origin !== CONTROL_ORIGIN && !Wire.loopback(origin))
    return yield* Effect.die(
      new Error("Bedrock's check reaches only its region's control plane, or a loopback origin.")
    );
  const problem = Models.credentialsProblem("bedrock", sealed);
  const decoded = Models.readBedrockCredentials(sealed);
  if (problem !== undefined || Option.isNone(decoded))
    return yield* new CheckRefused({ reason: problem?.reason ?? "form" });
  const credentials = decoded.value;
  const http = yield* HttpClient.HttpClient;
  const dispatch: Source.Dispatch<never> = {
    // The wire keeps its cut-off back from the deadline; the read waits the whole `ms`.
    deadline: (yield* Clock.currentTimeMillis) + ms + Wire.CUTOFF_MS,
    attempt: { sent: false },
    // The client below signs with the credentials themselves; there is no later check.
    beforeSend: Effect.succeed(Redacted.make(""))
  };
  const wire: Wire.Wire<never, Listed> = {};
  const exit = yield* Effect.exit(
    Wire.sending(
      Effect.flatMap(
        AmazonBedrockClient.make({
          region: credentials.region,
          apiUrl: at(origin, credentials.region),
          accessKeyId: credentials.accessKeyId,
          secretAccessKey: Redacted.make(credentials.secretAccessKey),
          transformClient: Wire.guarded(wire, dispatch, listing, "signed")
        }),
        (bedrock) => bedrock.client.get("/foundation-models")
      ).pipe(Effect.provide(Wire.transport(http, dispatch.attempt))),
      dispatch
    )
  );
  // Interrupted or a defect, the check ends as it did: only a typed failure is read below. A
  // failure that came with an interruption reaches here as the failure alone, since the wire
  // catches a request's failure by its tag.
  if (Exit.isFailure(exit) && !Cause.hasFails(exit.cause))
    return yield* Effect.failCause(exit.cause).pipe(Effect.orDie);
  const status = wire.status;
  // A region that doesn't resolve has no control plane; anything else unanswered is an outage.
  if (status === undefined)
    return yield* new CheckRefused({
      reason:
        Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), Wire.unresolved)
          ? "address"
          : "unavailable"
    });
  const upstream = { upstreamStatus: status };
  if (status >= 200 && status < 300)
    return wire.envelope === undefined
      ? yield* new CheckRefused({ reason: "unavailable", ...upstream })
      : {
          models: wire.envelope.modelSummaries
            .filter((model) => model.outputModalities?.includes("TEXT") === true)
            .map((model) => model.modelId)
        };
  // AWS's common errors: a missing permission is never the key, and a service or region the
  // account hasn't subscribed or opted in to is the account's.
  if (
    (status === 403 && wire.error?.type === "AccessDeniedException") ||
    wire.error?.type === "NotAuthorized"
  )
    return yield* new CheckRefused({ reason: "permission", ...upstream });
  if (wire.error?.type === "OptInRequired")
    return yield* new CheckRefused({ reason: "access", ...upstream });
  const read = listing.reads?.(status, wire.error);
  if (read === "key" || (read === undefined && (status === 401 || status === 403)))
    return yield* new CheckRefused({ reason: "key", ...upstream });
  if (read === "requests" || (read === undefined && status === 429))
    return yield* new CheckRefused({ reason: "rate", ...upstream });
  return yield* new CheckRefused({ reason: "unavailable", ...upstream });
});
