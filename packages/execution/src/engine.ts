import * as GuestProtocol from "@patchy/api/guest";
import * as Executor from "@patchy/runtime/executor";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const strict = { onExcessProperty: "error" } as const;
const decodeBundle = Schema.decodeUnknownEffect(GuestProtocol.Bundle, strict);
const decodeInvoke = Schema.decodeUnknownEffect(GuestProtocol.Invoke, strict);
const decodeBindReply = Schema.decodeUnknownEffect(GuestProtocol.BindReply, strict);
const decodeInvokeReply = Schema.decodeUnknownEffect(GuestProtocol.InvokeReply, strict);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Why a reply whose head arrived failed: the connection broke while its body was read. */
export class ReplyBrokeOff extends Schema.TaggedError<ReplyBrokeOff>()("ReplyBrokeOff", {
  cause: Schema.Defect()
}) {
  override get message() {
    return "The process's reply broke off after its head.";
  }
}
export const isReplyBrokeOff = Schema.is(ReplyBrokeOff);

/**
 * Wraps each request the engine sends, from the moment the prepared request is handed to the
 * transport until its answer has been read. By default it adds nothing; the supervisor puts
 * invokes under its slots here.
 */
export const Dispatch = Context.Reference<
  <A, E, R>(request: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
>("@patchy/execution/engine/Dispatch", { defaultValue: () => (request) => request });

/** Adapts a running loader. Its caller owns the process and any invocation cancellation. */
export const make = Effect.fn("ExecutionEngine.make")(function* (options: {
  readonly url: string;
}) {
  const http = yield* HttpClient.HttpClient;
  const base = options.url.replace(/\/$/, "");
  const post = Effect.fn("ExecutionEngine.post")(function* (
    operation: "bind" | "invoke",
    body: GuestProtocol.BindRequest | GuestProtocol.Invoke
  ) {
    const request = HttpClientRequest.post(`${base}/${operation}`).pipe(
      HttpClientRequest.bodyJsonUnsafe(body)
    );
    const dispatch = yield* Dispatch;
    const { response, value } = yield* dispatch(
      Effect.gen(function* () {
        const response = yield* http
          .execute(request)
          .pipe(
            Effect.mapError(
              (cause) => new Executor.ExecutionError({ operation, reason: "transport", cause })
            )
          );
        // A reply that breaks off mid-body is a lost connection, as one never answered is; one
        // that arrived whole but isn't JSON is a protocol failure.
        const text = yield* response.text.pipe(
          Effect.mapError(
            (cause) =>
              new Executor.ExecutionError({
                operation,
                reason: "transport",
                cause: new ReplyBrokeOff({ cause })
              })
          )
        );
        const value = yield* decodeJson(text).pipe(
          Effect.mapError(
            (cause) => new Executor.ExecutionError({ operation, reason: "protocol", cause })
          )
        );
        return { response, value };
      })
    );
    if (response.status !== 200) {
      const refusal = yield* decodeBindReply(value).pipe(
        Effect.mapError(
          (cause) => new Executor.ExecutionError({ operation, reason: "protocol", cause })
        )
      );
      return yield* new Executor.ExecutionError({
        operation,
        reason: refusal.ok || refusal.code === "invalid_request" ? "protocol" : refusal.code
      });
    }
    return value;
  });
  return Executor.Executor.of({
    bind: Effect.fn("ExecutionEngine.bind")(function* (input) {
      const bundle = yield* decodeBundle(input).pipe(
        Effect.mapError(
          (cause) => new Executor.ExecutionError({ operation: "bind", reason: "protocol", cause })
        )
      );
      const reply = yield* decodeBindReply(
        yield* post("bind", { wire: GuestProtocol.wireVersion, ...bundle })
      ).pipe(
        Effect.mapError(
          (cause) => new Executor.ExecutionError({ operation: "bind", reason: "protocol", cause })
        )
      );
      if (!reply.ok)
        return yield* new Executor.ExecutionError({
          operation: "bind",
          reason: reply.code === "invalid_request" ? "protocol" : reply.code
        });
      return {
        binding: {
          companyId: bundle.companyId,
          patchId: bundle.patchId,
          versionId: bundle.versionId,
          sha256: bundle.sha256
        }
      };
    }),
    invoke: Effect.fn("ExecutionEngine.invoke")(function* (input) {
      const request = yield* decodeInvoke(input).pipe(
        Effect.mapError(
          (cause) => new Executor.ExecutionError({ operation: "invoke", reason: "protocol", cause })
        )
      );
      return yield* decodeInvokeReply(yield* post("invoke", request)).pipe(
        Effect.mapError(
          (cause) => new Executor.ExecutionError({ operation: "invoke", reason: "protocol", cause })
        )
      );
    })
  });
});

export const layer = (options: { readonly url: string }) =>
  Layer.effect(Executor.Executor, make(options));
