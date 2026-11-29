/**
 * An admin's test call on the Models page: one real call on a role, made through the same two
 * checks, host admission queue, bounds, pre-send floor, cut-off and final check as a patch's call
 * (`Operations.makeTest`), as the admin, whose authority the final check reads again with the
 * role, its provider, model and key. What it sends is fixed and shown in its dialog first: a
 * decision role is asked one yes-or-no question, a text role is given one instruction with a small
 * output cap. Nothing of a patch, a person or the company goes in it. Nothing of the answer is
 * kept, logged or shown: its receipt is the model, how long the call took and what the provider
 * counted.
 *
 * Its `test` attempt counts against `models.test.calls.perMinute` per company per host replica
 * only once its first check lets it through, so a role that can't run spends nothing. It has an
 * action's time, `tier2.action.deadline`, from when it began: the server's deadline, never one a
 * client gave. The page writes its row in recent calls around it, an admin's call from no patch.
 */
import type { ModelRoleKind, ModelUsage } from "@patchy/api";
import { ContractLimits, Limits } from "@patchy/limits";
import { Runtime } from "@patchy/runtime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as ConnectionStore from "../ConnectionStore.js";
import * as Errors from "./Errors.js";
import * as Operations from "./Operations.js";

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

/** What a test call that answered shows: the model, how long it took, what the provider counted. */
export interface Receipt {
  readonly model: string;
  readonly durationMs: number;
  readonly usage: ModelUsage;
}

/**
 * One test call on `role`, as `admin`: answers its receipt, or the call's refusal, which says in
 * `details.sent` whether a request was sent. Only an interruption escapes otherwise.
 */
export const run = Effect.fn("ModelsTestCall.run")(function* (
  admin: { readonly companyId: string; readonly userId: string },
  role: ConnectionStore.ModelsConnection
) {
  const test = yield* Operations.makeTest;
  const limits = yield* Limits.Limits;
  const settings = yield* Effect.all({
    perMinute: ContractLimits.get("models.test.calls.perMinute"),
    actionMs: ContractLimits.get("tier2.action.deadline")
  });
  const started = yield* Clock.currentTimeMillis;
  const value = yield* test({ id: role.id, handle: role.handle }, requests[role.role.kind], {
    companyId: admin.companyId,
    builder: { adminId: admin.userId },
    guest: false,
    authorityFirst: true,
    // The admin is read again with the role, in the final check's one snapshot.
    reauthorize: Effect.succeed({ guest: false }),
    admit: Effect.gen(function* () {
      const minute = yield* limits.consume({
        key: `models.test.calls:${admin.companyId}`,
        limit: settings.perMinute,
        window: "1 minute"
      });
      if (minute.allowed) return;
      return yield* minute.reason === "capacity"
        ? new Runtime.RateLimited({
            retryAfterSeconds: minute.retryAfterSeconds,
            limitId: "rate.trackedKeys",
            value: Limits.MAX_TRACKED_KEYS
          })
        : new Errors.TestCallsSpent({
            value: settings.perMinute,
            retryAfterSeconds: minute.retryAfterSeconds
          });
    }),
    deadline: started + settings.actionMs
  });
  return {
    model: role.role.model,
    durationMs: (yield* Clock.currentTimeMillis) - started,
    usage: value.usage
  } satisfies Receipt;
});
