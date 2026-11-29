/**
 * An admin's test call on the Models page: one real call on a role, made through the same two
 * checks, host admission queue, bounds, pre-send floor, cut-off and final check as a patch's call
 * (`Operations.makeTest`), as the admin, whose authority the final check reads again with the
 * role, its provider, model and key. What it sends is fixed and shown in its dialog first: a
 * decision role is asked one yes-or-no question, a text role is given one instruction with a small
 * output cap. Nothing of a patch, a person or the company goes in it, and nothing of the answer is
 * kept, logged or shown.
 *
 * The dialog's confirmation is of what it showed, the provider record, the model and the key's
 * revision, compared in the call's first check before it takes anything. It counts against
 * `models.test.calls.perMinute` per company per host replica only once that check passes, so a
 * role that can't run, or changed since, spends nothing, and neither writes a row nor counts on
 * the role's day. Past the minute, a host that began
 * draining since the page looked refuses it, as the runtime admits a patch's. The page gives it
 * its deadline, an
 * action's time from when the request arrived, never one a client gave, and writes its row in
 * recent calls around it, an admin's call from no patch, with the model and tokens `attempt`
 * kept: the receipt is drawn from that row.
 */
import type { ModelRoleKind } from "@patchy/api";
import { ContractLimits, Limits } from "@patchy/limits";
import { Runtime } from "@patchy/runtime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ConnectionStore from "../ConnectionStore.js";
import * as Errors from "./Errors.js";
import * as Operations from "./Operations.js";
import type * as Source from "./Source.js";

/** What a test call sends, by the role's kind, exactly as its dialog shows it. */
export const requests: { readonly [K in ModelRoleKind]: Operations.TestRequest } = {
  decision: {
    op: "models.decide",
    args: {
      input: "This is a test message from Patchy.",
      questions: { test: { type: "yesNo", instructions: "Is this a test message?" } }
    }
  },
  text: {
    op: "models.generate",
    args: {
      instructions: "Reply with the single word: ready.",
      input: "This is a test message from Patchy.",
      // Room for a reasoning model, whose thinking counts toward it, to answer one word.
      maxOutputTokens: 256
    }
  }
};

/**
 * One test call on `role`, as `admin`, confirming `confirmed`, until `deadline`, recorded in
 * `attempt`; `begin` runs once the company's minute admits it, the page's row in recent calls.
 * Answers once the provider has, or with the call's refusal, which says in `details.sent`
 * whether a request was sent.
 */
export const run = Effect.fn("ModelsTestCall.run")(function* (
  admin: { readonly companyId: string; readonly userId: string },
  role: ConnectionStore.ModelsConnection,
  call: {
    readonly confirmed: NonNullable<Operations.Caller["confirmed"]>;
    readonly deadline: number;
    readonly attempt: Source.Attempt;
    readonly begin: Effect.Effect<void, Runtime.RuntimeError>;
  }
) {
  const test = yield* Operations.makeTest;
  const limits = yield* Limits.Limits;
  const perMinute = yield* ContractLimits.get("models.test.calls.perMinute");
  yield* test(
    { id: role.id, handle: role.handle },
    requests[role.role.kind],
    {
      companyId: admin.companyId,
      builder: { adminId: admin.userId },
      guest: false,
      authorityFirst: true,
      // The admin is read again with the role, in the final check's one snapshot.
      reauthorize: Effect.succeed({ guest: false }),
      admit: Effect.gen(function* () {
        const minute = yield* limits.consume({
          key: `models.test.calls:${admin.companyId}`,
          limit: perMinute,
          window: "1 minute"
        });
        if (!minute.allowed)
          return yield* minute.reason === "capacity"
            ? new Runtime.RateLimited({
                retryAfterSeconds: minute.retryAfterSeconds,
                limitId: "rate.trackedKeys",
                value: Limits.MAX_TRACKED_KEYS
              })
            : new Errors.TestCallsSpent({
                value: perMinute,
                retryAfterSeconds: minute.retryAfterSeconds
              });
        // Past its minute, as a patch's call is past its own, a host that began draining since
        // the page's first look takes no new call.
        const runtime = yield* Effect.serviceOption(Runtime.Runtime);
        if (Option.isSome(runtime) && (yield* runtime.value.draining))
          return yield* new Runtime.Draining();
        return yield* call.begin;
      }),
      deadline: call.deadline,
      confirmed: call.confirmed,
      // Its row begins once the minute admits it, so its count does too.
      countsOnceAdmitted: true
    },
    call.attempt
  );
});
