import { describe, expect, it } from "vitest";
import { decodeRecent, encodeRecent } from "./integrationRecent.js";

describe("Recent calls text", () => {
  it("keeps a valid id after an invalid name and bounds each remaining part", () => {
    expect(decodeRecent(encodeRecent(["bad\nname", "row_123", null, "x".repeat(501)]))).toBe(
      `row_123 ${"x".repeat(500)}`
    );
  });

  it("distinguishes stored lines and preserves text for the reader to escape once", () => {
    expect(decodeRecent("messages.send “Order” to sam@example.com")).toBeNull();
    expect(decodeRecent('"public"."customers"')).toBeNull();
    expect(decodeRecent(encodeRecent(["messages.send", "<Order & receipt>"]))).toBe(
      "messages.send <Order & receipt>"
    );
    expect(decodeRecent(encodeRecent([]))).toBe("");
  });
});
