/**
 * The instance's door for `patchy dev`'s model calls (ADR-0013): real calls on the provider an
 * admin mapped the role to, with the company's key, which never leaves the instance. The machine
 * token is the only authority. Its person stands where a published call's patch owner does: each
 * call is checked twice as a published call is, and the final check, just before the request is
 * sent, reads the token, the role, its provider, model and key, and the person's access to it in
 * one snapshot. The repo's manifest only routed the call to the role, which must be one the person
 * may build with in the token's company; one they may not reads as a missing one.
 *
 * In order: when the call arrived, which `Authorization` notes before it looks up the token; the
 * token; a draining host refuses it; `models.dev.calls.perMinute` per person, both closing the
 * connection rather than wait for an unread body; the body, read only up to
 * `models.ingress.bytes`; then the call's row in recent calls and its model attempt, which says
 * for itself whether anything was sent. Within the attempt, after the first check, a call with
 * less than `models.send.floor` left takes nothing, and the rest are counted against
 * `models.dev.calls.daily` per company, person and UTC day by the database's clock, kept in the
 * platform database so it holds across replicas and restarts, before they wait in the host's one
 * admission queue with published calls. The row says `success` only for an answer that goes out.
 *
 * A call has until the earlier of an action's deadline from its arrival and the client's
 * `expiresAt`, the local action's own deadline. The body's read and the model attempt are cut off
 * at it; the token's lookup and the two database steps between them, the connection's lookup and
 * the row's first write, aren't timed on their own, and the attempt checks the deadline before it
 * sends. A client that disconnects ends its call: before dispatch nothing is sent, and after it
 * the provider's connection is closed and the provider may still charge.
 *
 * With the Models switch off the door answers exactly as the API's fallback answers a host that
 * has no such route, and records nothing.
 */
import {
  ArrivedAt,
  closeAfterAnswer,
  CurrentIdentity,
  DevModelCall,
  type Identity,
  PatchyApi,
  RuntimeSuccess,
  routeNotFound
} from "@patchy/api";
import { MachineTokens } from "@patchy/auth";
import { Cryptography } from "@patchy/core";
import { ContractLimits, Limits } from "@patchy/limits";
import { Runtime, RuntimeApi, RuntimeLog } from "@patchy/runtime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import * as Operations from "./Operations.js";
import type * as Source from "./Source.js";

const decodeCall = Schema.decodeUnknownEffect(Schema.fromJsonString(DevModelCall), {
  onExcessProperty: "error"
});
const encodeSuccess = Schema.encodeUnknownEffect(RuntimeSuccess);
const noStore = { "cache-control": "no-store" };

/**
 * Counts one call against the person's UTC day, answering whether `budget` left room for it and
 * how long until the next UTC midnight. The day is the database's, read in the statement, so
 * every replica counts the same one. Days before yesterday are forgotten in the same statement;
 * yesterday's row stays, so a statement whose clock still read yesterday counts against
 * yesterday's spent row instead of a fresh one.
 */
export const countDay = Effect.fn("ModelsDevCalls.countDay")(function* (input: {
  readonly companyId: string;
  readonly userId: string;
  readonly budget: number;
  /**
   * `YYYY-MM-DD`, standing in for the database's own UTC date: what a statement whose clock read
   * that day would count. Production never gives one.
   */
  readonly day?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly counted: boolean;
    readonly retryAfterSeconds: number;
  }>`WITH clock AS (
      SELECT COALESCE(${input.day ?? null}::date, (now() AT TIME ZONE 'UTC')::date) AS day,
        ceil(extract(epoch FROM date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day'
          - (now() AT TIME ZONE 'UTC')))::int AS "retryAfterSeconds"
    ),
    forgotten AS (
      DELETE FROM model_dev_calls
      WHERE company_id = ${input.companyId} AND user_id = ${input.userId}
        AND day < (SELECT day FROM clock) - 1
    ),
    counted AS (
      INSERT INTO model_dev_calls (company_id, user_id, day, calls)
      SELECT ${input.companyId}, ${input.userId}, day, 1 FROM clock WHERE ${input.budget} > 0
      ON CONFLICT (company_id, user_id, day) DO UPDATE SET calls = model_dev_calls.calls + 1
        WHERE model_dev_calls.calls < ${input.budget}
      RETURNING calls
    )
    SELECT EXISTS (SELECT 1 FROM counted) AS counted, "retryAfterSeconds" FROM clock`;
  return rows[0]!;
});

export const layer = HttpApiBuilder.group(PatchyApi, "devModels", (handlers) =>
  Effect.gen(function* () {
    const on = yield* Models.enabled;
    const cryptography = yield* Cryptography.Cryptography;
    const runtime = yield* Runtime.Runtime;
    const limits = yield* Limits.Limits;
    const log = yield* RuntimeLog.RuntimeLog;
    const tokens = yield* MachineTokens.MachineTokens;
    const connections = yield* ConnectionStore.ConnectionStore;
    const sql = yield* SqlClient.SqlClient;
    const dev = yield* Operations.makeDev;
    const settings = yield* Effect.all({
      ingressBytes: ContractLimits.get("models.ingress.bytes"),
      perMinute: ContractLimits.get("models.dev.calls.perMinute"),
      daily: ContractLimits.get("models.dev.calls.daily"),
      actionMs: ContractLimits.get("tier2.action.deadline")
    });

    /** The day's count for the token's person, or its refusal; nothing has been sent. */
    const today = (companyId: string, userId: string) =>
      Effect.gen(function* () {
        const day = yield* countDay({ companyId, userId, budget: settings.daily }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
        );
        if (!day.counted)
          return yield* new Errors.DevDaySpent({
            value: settings.daily,
            retryAfterSeconds: Math.max(1, day.retryAfterSeconds)
          });
      });

    /**
     * One call from a person the token named, which arrived at `receivedAt`, as far as its model
     * attempt: refusals from here sent nothing. Untraced, as the body's read is: a span's exit
     * would keep the input it read.
     */
    const call = Effect.fnUntraced(function* (identity: Identity, receivedAt: number) {
      // Neither depends on the body, so neither waits for it to be read, and its connection
      // closes after the answer rather than wait for the rest of an upload.
      if (yield* runtime.draining)
        return yield* closeAfterAnswer.pipe(Effect.andThen(Effect.fail(new Runtime.Draining())));
      const minute = yield* limits.consume({
        key: `dev-model:${identity.user.id}`,
        limit: settings.perMinute,
        window: "1 minute"
      });
      if (!minute.allowed)
        return yield* closeAfterAnswer.pipe(
          Effect.andThen(
            Effect.fail(
              minute.reason === "capacity"
                ? new Runtime.RateLimited({
                    retryAfterSeconds: minute.retryAfterSeconds,
                    limitId: "rate.trackedKeys",
                    value: Limits.MAX_TRACKED_KEYS
                  })
                : new Errors.DevMinuteSpent({
                    value: settings.perMinute,
                    retryAfterSeconds: minute.retryAfterSeconds
                  })
            )
          )
        );
      // The body arrives within the call's own time, or the call ends and its connection closes.
      const ceiling = receivedAt + settings.actionMs;
      const { text } = yield* RuntimeApi.readText(
        settings.ingressBytes,
        "models.ingress.bytes"
      ).pipe(
        Effect.timeoutOrElse({
          duration: Math.max(0, ceiling - (yield* Clock.currentTimeMillis)),
          orElse: () =>
            closeAfterAnswer.pipe(
              Effect.andThen(
                Effect.fail(
                  new Runtime.Timeout({
                    deadlineMs: settings.actionMs,
                    limitId: "tier2.action.deadline"
                  })
                )
              )
            )
        }),
        Effect.withTracerEnabled(false)
      );
      const input = yield* decodeCall(text).pipe(
        Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
      );
      const deadline = Math.min(ceiling, input.expiresAt);
      // Attribute the call only to a model role of the token's company under the handle it
      // named: another company's id, another integration's connection, or a role named by
      // another's handle is neither recorded nor confirmed, as it isn't counted.
      const connectionId = yield* connections.get(identity.company.id, input.connection.id).pipe(
        Effect.map((found): string | null =>
          found.integration === "models" && found.handle === input.connection.handle
            ? found.id
            : null
        ),
        Effect.catchTags({ ConnectionNotFound: () => Effect.succeed(null) }),
        Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
      );
      const correlationId = yield* cryptography.internalId("call");
      yield* log
        .begin({
          companyId: identity.company.id,
          userId: identity.user.id,
          credentialKind: "machine",
          machine: identity.machine,
          patchId: null,
          versionId: null,
          op: input.op,
          resource: null,
          connectionId,
          correlationId,
          // A call that arrives already expired still has a row, with the least time one can.
          deadlineMs: Math.max(1, deadline - receivedAt)
        })
        .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
      return yield* attempt(identity, input, deadline, receivedAt, correlationId);
    });

    /**
     * The call's model attempt and its answer, which never fails: from its first check on, every
     * refusal says for itself whether anything was sent, and is named with the call's row and
     * operation. Only an interruption, a client gone or a shutdown, escapes, leaving the row
     * pending and so unknown, as dev reads do.
     */
    const attempt = Effect.fnUntraced(function* (
      identity: Identity,
      input: DevModelCall,
      deadline: number,
      receivedAt: number,
      correlationId: string
    ) {
      const named = { correlationId, operation: input.op } as const;
      // The call's own record: the model it was for and what the provider counted, for its row.
      const dispatch: Source.Attempt = { sent: false };
      const result = yield* Effect.exit(
        dev(
          input,
          {
            companyId: identity.company.id,
            builder: {
              userId: identity.user.id,
              // Read in the same snapshot as the role and the provider's key, never stamped.
              credential: tokens.valid({
                id: identity.machine.id,
                userId: identity.user.id,
                companyId: identity.company.id
              })
            },
            guest: false,
            authorityFirst: true,
            // The token is read again with the role, not apart from it.
            reauthorize: Effect.succeed({ guest: false }),
            admit: today(identity.company.id, identity.user.id),
            deadline
          },
          dispatch
        )
      );
      if (Exit.isFailure(result) && Cause.hasInterrupts(result.cause))
        return yield* Effect.failCause(result.cause);
      // The answer is encoded before the row settles, so the row says `success` only for an
      // answer that goes out. One that can't be encoded was sent all the same: the provider
      // answered it, as the attempt's own record says.
      const answer = Exit.isSuccess(result)
        ? yield* Effect.exit(
            encodeSuccess({ ok: true, value: result.value }).pipe(
              Effect.mapError((cause) =>
                Errors.withSent(new Runtime.SourceUnavailable({ cause }), true)
              )
            )
          )
        : result;
      const settled = Exit.isSuccess(answer)
        ? { body: answer.value }
        : {
            // A defect, with no refusal of its own, leaves it unknown whether anything was sent.
            failure: Option.getOrElse(
              Cause.findErrorOption(answer.cause),
              () => new Runtime.SourceUnavailable({ cause: answer.cause })
            )
          };
      const finished = yield* Effect.exit(
        log.finish({
          correlationId,
          outcome: "body" in settled ? "success" : "failure",
          outcomeCode: "body" in settled ? null : settled.failure.code,
          durationMs: (yield* Clock.currentTimeMillis) - receivedAt,
          rowCount: null,
          model: dispatch.model ?? null,
          inputTokens: dispatch.usage?.inputTokens ?? null,
          outputTokens: dispatch.usage?.outputTokens ?? null
        })
      );
      // Whatever the call did, its record couldn't be finished: its outcome is unknown.
      if (Exit.isFailure(finished))
        return yield* RuntimeApi.recordFailure(
          new Runtime.UnknownOutcome({ cause: finished.cause, correlationId }),
          named
        );
      return "body" in settled
        ? HttpServerResponse.jsonUnsafe(settled.body, { headers: noStore })
        : yield* RuntimeApi.recordFailure(settled.failure, named);
    });

    return handlers.handleRaw("devModel", () =>
      Effect.gen(function* () {
        const receivedAt = yield* ArrivedAt;
        const identity = yield* CurrentIdentity;
        // With the switch off, exactly what the API's fallback answers a token-holder.
        if (!on) return routeNotFound;
        return yield* call(identity, receivedAt).pipe(
          // Only refusals from before the attempt reach here, so nothing was sent.
          Effect.catch((error) => RuntimeApi.recordFailure(Errors.withSent(error, false)))
        );
      })
    );
  })
);
