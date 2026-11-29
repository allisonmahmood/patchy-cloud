/**
 * A model role's dev binding is the real role (ADR-0013): a builder's agent tunes questions and
 * instructions against what the model actually answers, and a fake's answers would mislead it.
 * `patchy dev` sends each call to the instance's dev door as the machine token's person,
 * whichever local viewer asked, with the moment its action stops waiting; the instance keeps the
 * key, checks and counts the call, and makes it. The local runtime holds the action's calls to
 * `models.calls.inFlight` at once and `models.calls.perAction` in all, as a published host does.
 */
import {
  type DevModelCall,
  ModelsDecide,
  ModelsDecided,
  ModelsGenerate,
  ModelsGenerated
} from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import { Binding, Runtime } from "@patchy/runtime/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as DevDoor from "../DevDoor.js";
import * as Errors from "./Errors.js";

const FLOOR_MS = registry["models.send.floor"].default;
const ACTION_MS = registry["tier2.action.deadline"].default;

/**
 * The instance's answer didn't arrive by the action's deadline. The call may have been sent and
 * charged, so the refusal carries no `sent`.
 */
export class ReplyLost extends Schema.TaggedError<ReplyLost>()("ModelsDevReplyLost", {
  /** How long the call had, from its start to the action's deadline. */
  milliseconds: Schema.Int
}) {
  readonly code = "timeout" as const;
  readonly status = 504;
  readonly limitId = "tier2.action.deadline" as const;
  get scope() {
    return registry[this.limitId].scope;
  }
  get value() {
    return registry[this.limitId].default;
  }
  override get message() {
    return "The instance didn't answer this model call by the action's deadline, so whether it was sent, and charged, is unknown.";
  }
}

const strict = { onExcessProperty: "error" } as const;
const decodeDecide = Schema.decodeUnknownEffect(ModelsDecide, strict);
const decodeGenerate = Schema.decodeUnknownEffect(ModelsGenerate, strict);
const decided = Schema.decodeUnknownOption(ModelsDecided);
const generated = Schema.decodeUnknownOption(ModelsGenerated);

/** `models.decide` and `models.generate` for `patchy dev`: the local manifest routes, the instance calls. */
export const handlers = Effect.fn("ModelsDev.handlers")(function* (instance: DevDoor.Instance) {
  const http = yield* HttpClient.HttpClient;
  /**
   * One operation: its arguments as the host decodes them, the alias the local version declares,
   * then the instance's answer, held to the operation's wire, until the action's deadline. That
   * deadline rides as `expiresAt`, and the instance cuts the call off a second before it, so its
   * answer, refusals included, arrives first. Refused here, before the instance hears it, a call
   * says it sent nothing.
   */
  const handler = <I extends { readonly connection: string }>(
    decode: (args: unknown) => Effect.Effect<I, Schema.SchemaError>,
    answer: (value: unknown) => Option.Option<unknown>,
    payload: (
      args: Omit<I, "connection">,
      connection: { readonly id: string; readonly handle: string },
      expiresAt: number
    ) => DevModelCall
  ): Runtime.JsonHandler => ({
    kind: "integration",
    access: "read",
    argsLimitId: "models.ingress.bytes",
    fence: "action",
    resource: () => null,
    run: (raw) =>
      Effect.gen(function* () {
        const binding = yield* Binding.Binding;
        const { connection: alias, ...args } = yield* decode(raw).pipe(
          Effect.mapError((cause) => Errors.withSent(new Runtime.InvalidRequest({ cause }), false))
        );
        const declaration = Object.hasOwn(binding.manifest.uses, alias)
          ? binding.manifest.uses[alias]
          : undefined;
        if (declaration?.kind !== "models") return yield* new Errors.ConnectionNotDeclared();
        const now = yield* Clock.currentTimeMillis;
        const expiresAt = binding.deadline ?? now + ACTION_MS;
        const window = expiresAt - now;
        // Too little time left for the instance to send it: said here, nothing sent.
        if (window < FLOOR_MS)
          return yield* new Errors.Timeout({ sent: false, milliseconds: Math.max(0, window) });
        // From here the instance may send it, so an action that ends meanwhile leaves the
        // call's outcome unknown rather than unsent.
        if (binding.modelDispatch !== undefined) binding.modelDispatch.sent = true;
        return yield* DevDoor.model(
          instance,
          payload(args, { id: declaration.id, handle: declaration.handle }, expiresAt),
          answer
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.timeoutOrElse({
            duration: window,
            orElse: () => Effect.fail(new ReplyLost({ milliseconds: window }))
          })
        );
      })
  });
  return {
    "models.decide": handler(decodeDecide, decided, (args, connection, expiresAt) => ({
      op: "models.decide",
      connection,
      args,
      expiresAt
    })),
    "models.generate": handler(decodeGenerate, generated, (args, connection, expiresAt) => ({
      op: "models.generate",
      connection,
      args,
      expiresAt
    }))
  };
});
