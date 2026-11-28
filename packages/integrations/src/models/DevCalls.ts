/**
 * The instance's door for `patchy dev`'s model calls (ADR-0013): real calls on the provider an
 * admin mapped the role to, with the company's key, which never leaves the instance. The machine
 * token is the only authority. Its person stands where a published call's patch owner does: each
 * call is checked twice as a published call is, and the token's person, company and machine are
 * read again in the final check, just before the request is sent. The repo's manifest only routed
 * the call to the role, which must be one the person may build with in the token's company.
 *
 * Its bounds, in the order they apply: the body is read only up to `models.ingress.bytes`; a call
 * has until the earlier of an action's deadline from when it arrived and the client's
 * `expiresAt`, which can only shorten it; a draining host refuses it; `models.dev.calls.perMinute`
 * per person; then, once its first check passes and before it waits for capacity or the provider
 * hears it, `models.dev.calls.daily` per company, person and UTC day, counted in the platform
 * database so it holds across replicas and restarts. It then waits in the host's one admission
 * queue with published calls. A client that disconnects ends its call: before dispatch nothing is
 * sent, and after it the provider's connection is closed and the provider may still charge.
 *
 * Every call with a valid token and envelope is a machine call in recent calls with no patch or
 * version, and each one that reaches a role is also a `dev` model attempt, as a published call's
 * is. With the Models switch off the door answers `invalid_request` and records nothing.
 */
import { CurrentIdentity, DevModelCall, PatchyApi, RuntimeSuccess } from "@patchy/api";
import { Authorization, MachineTokens } from "@patchy/auth";
import { Cryptography } from "@patchy/core";
import { ContractLimits, Limits } from "@patchy/limits";
import { Runtime, RuntimeApi, RuntimeLog } from "@patchy/runtime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import { KeyRefused } from "../DevReads.js";
import * as Errors from "./Errors.js";
import * as Models from "./Models.js";
import * as Operations from "./Operations.js";

const DAY_MS = 86_400_000;
const decodeCall = Schema.decodeUnknownEffect(Schema.fromJsonString(DevModelCall), {
  onExcessProperty: "error"
});
const encodeSuccess = Schema.encodeUnknownEffect(RuntimeSuccess);
const noStore = { "cache-control": "no-store" };

/**
 * Counts one call against the person's UTC `day`, answering whether `budget` left room for it.
 * The person's earlier days are forgotten in the same statement.
 */
export const countDay = Effect.fn("ModelsDevCalls.countDay")(function* (input: {
  readonly companyId: string;
  readonly userId: string;
  /** `YYYY-MM-DD`, in UTC. */
  readonly day: string;
  readonly budget: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const counted = yield* sql`WITH forgotten AS (
      DELETE FROM model_dev_calls
      WHERE company_id = ${input.companyId} AND user_id = ${input.userId}
        AND day < ${input.day}::date
    )
    INSERT INTO model_dev_calls (company_id, user_id, day, calls)
    SELECT ${input.companyId}, ${input.userId}, ${input.day}::date, 1 WHERE ${input.budget} > 0
    ON CONFLICT (company_id, user_id, day) DO UPDATE SET calls = model_dev_calls.calls + 1
      WHERE model_dev_calls.calls < ${input.budget}
    RETURNING calls`;
  return counted.length === 1;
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
        const now = yield* Clock.currentTimeMillis;
        const counted = yield* countDay({
          companyId,
          userId,
          day: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(now)),
          budget: settings.daily
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
        );
        if (!counted)
          return yield* new Errors.DevLimited({
            limitId: "models.dev.calls.daily",
            value: settings.daily,
            retryAfterSeconds: Math.ceil((DAY_MS - (now % DAY_MS)) / 1_000)
          });
      });

    const call = Effect.fn("ModelsDevCalls.call")(function* () {
      if (!on) return yield* new Runtime.InvalidRequest({});
      const identity = yield* CurrentIdentity;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const receivedAt = yield* Clock.currentTimeMillis;
      const { text } = yield* RuntimeApi.readText(settings.ingressBytes, "models.ingress.bytes");
      const input = yield* decodeCall(text).pipe(
        Effect.mapError((cause) => new Runtime.InvalidRequest({ cause }))
      );
      const deadline = Math.min(receivedAt + settings.actionMs, input.expiresAt);
      // Attribute the call only to a connection of the token's company: another company's id is
      // neither recorded nor confirmed.
      const connectionId = yield* connections.get(identity.company.id, input.connection.id).pipe(
        Effect.map((found): string | null => found.id),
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
      // The same token, person, company and machine, asked again just before the request is sent.
      const reauthorize = Authorization.identify("build").pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(MachineTokens.MachineTokens, tokens),
        Effect.flatMap((current) =>
          Option.isSome(current) &&
          current.value.user.id === identity.user.id &&
          current.value.company.id === identity.company.id &&
          current.value.machine.id === identity.machine.id
            ? Effect.succeed({ guest: false })
            : Effect.fail(new KeyRefused({}))
        )
      );
      const run = Effect.gen(function* () {
        if (yield* runtime.draining) return yield* new Runtime.Draining();
        const minute = yield* limits.consume({
          key: `dev-model:${identity.user.id}`,
          limit: settings.perMinute,
          window: "1 minute"
        });
        if (!minute.allowed)
          return yield* minute.reason === "capacity"
            ? new Runtime.RateLimited({
                retryAfterSeconds: minute.retryAfterSeconds,
                limitId: "rate.trackedKeys",
                value: Limits.MAX_TRACKED_KEYS
              })
            : new Errors.DevLimited({
                limitId: "models.dev.calls.perMinute",
                value: settings.perMinute,
                retryAfterSeconds: minute.retryAfterSeconds
              });
        return yield* dev(input, {
          companyId: identity.company.id,
          builder: { userId: identity.user.id },
          guest: false,
          reauthorize,
          admit: today(identity.company.id, identity.user.id),
          deadline
        });
      });
      const result = yield* Effect.exit(run);
      // A client that went, or a shutdown, leaves the row pending, and so unknown, as dev reads do.
      if (Exit.isFailure(result) && Cause.hasInterrupts(result.cause))
        return yield* Effect.failCause(result.cause);
      const failure = Exit.isFailure(result)
        ? Option.getOrUndefined(Cause.findErrorOption(result.cause))
        : undefined;
      yield* log
        .finish({
          correlationId,
          outcome: Exit.isSuccess(result) ? "success" : "failure",
          outcomeCode: Exit.isSuccess(result) ? null : (failure?.code ?? "source_unavailable"),
          durationMs: (yield* Clock.currentTimeMillis) - receivedAt,
          rowCount: null
        })
        .pipe(Effect.mapError((cause) => new Runtime.UnknownOutcome({ cause, correlationId })));
      if (Exit.isFailure(result))
        // Named, as a published call's refusal is, so the patch reads its model details in dev. A
        // refusal from before the attempt sent nothing; one from the attempt says itself; a defect
        // leaves it unknown.
        return yield* RuntimeApi.recordFailure(
          failure === undefined
            ? new Runtime.SourceUnavailable({ cause: result.cause })
            : Operations.withSent(failure, false),
          { correlationId, operation: input.op }
        );
      return yield* encodeSuccess({ ok: true, value: result.value }).pipe(
        Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })),
        Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: noStore }))
      );
    });

    return handlers.handleRaw("devModel", () =>
      call().pipe(
        // Refused before the call was read, logged or checked, so nothing was sent; only a call
        // whose row couldn't be finished, whatever it did, is unknown.
        Effect.catch((error) =>
          RuntimeApi.recordFailure(
            error.code === "unknown_outcome" ? error : Operations.withSent(error, false)
          )
        )
      )
    );
  })
);
