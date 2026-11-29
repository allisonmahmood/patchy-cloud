import { expect, expectTypeOf, it } from "vitest";
import type { IntegrationAccessReason } from "@patchy/api";
import { decodeError, type ErrorDetails } from "./clientError.js";

it("keeps write outcome alongside provider reasons and relay metadata", () => {
  const error = decodeError({
    ok: false,
    source: "patchy",
    code: "idempotency_conflict",
    error: "Pidgeon did not confirm the send.",
    details: { reason: "unconfirmed", applied: "unknown" },
    retryAfter: 4,
    correlationId: "call_1",
    operation: "pidgeon.write"
  });
  expect(error).toMatchObject({
    details: { reason: "unconfirmed", applied: "unknown" },
    retryAfter: 4,
    correlationId: "call_1",
    operation: "pidgeon.write"
  });
  expectTypeOf<ErrorDetails<"idempotency_conflict", "pidgeon.write">["applied"]>().toEqualTypeOf<
    false | "unknown"
  >();
  expectTypeOf<ErrorDetails<"access_denied", "pidgeon.write">["reason"]>().toEqualTypeOf<
    IntegrationAccessReason | "exfiltration_blocked" | undefined
  >();
  expectTypeOf<ErrorDetails<"source_unavailable", "pidgeon.write">["reason"]>().toEqualTypeOf<
    "send_failed" | "unavailable" | "storage_full" | "connection_changed" | undefined
  >();
  expectTypeOf<ErrorDetails<"access_denied", "attio.listRecords">["reason"]>().toEqualTypeOf<
    IntegrationAccessReason | undefined
  >();
});
