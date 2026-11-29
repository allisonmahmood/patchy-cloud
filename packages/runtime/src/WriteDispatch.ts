import type * as GuestProtocol from "@patchy/api/guest";
import * as Effect from "effect/Effect";
import * as Binding from "./Binding.js";

/** Facts about one callback's consequential write, retained until its reply is prepared. */
export interface State {
  state: "undispatched" | "pending" | "refused";
  uncertain: boolean;
}

export const applied = (dispatch: State | undefined): false | "unknown" =>
  dispatch?.uncertain === true || dispatch?.state === "pending" ? "unknown" : false;

export const stamp = (
  reply: GuestProtocol.CallbackReply,
  dispatch: State | undefined
): GuestProtocol.CallbackReply =>
  reply.ok || reply.source !== "patchy"
    ? reply
    : { ...reply, details: { ...reply.details, applied: applied(dispatch) } };

/** Run after validation and deadline checks, immediately around the modifying transport. */
export const once = Effect.fnUntraced(function* <A, E, R>(
  attempt: Effect.Effect<A, E, R>,
  options: { readonly decided: (error: E) => boolean }
) {
  const dispatch = (yield* Binding.Binding).integrationDispatch;
  if (dispatch !== undefined) dispatch.state = "pending";
  return yield* attempt.pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        if (dispatch !== undefined && options.decided(error)) dispatch.state = "refused";
      })
    )
  );
});

/** An earlier attempt may have sent; no later lookup can establish that nothing changed. */
export const uncertain: Effect.Effect<void, never, Binding.Binding> = Effect.gen(function* () {
  const dispatch = (yield* Binding.Binding).integrationDispatch;
  if (dispatch !== undefined) dispatch.uncertain = true;
});
