import { describe, expect, it } from "vitest";
import { decodeRecent, encodeRecent } from "./integrationRecent.js";

describe("Recent calls text", () => {
  it("keeps a valid id after an invalid name and bounds each remaining part", () => {
    expect(decodeRecent(encodeRecent(["bad\nname", "row_123", null, "x".repeat(501)]))).toBe(
      `row_123 ${"x".repeat(500)}`
    );
  });

  it("cuts by code point and drops only parts that could forge or reorder the line", () => {
    const emoji = "😀".repeat(501);
    expect(decodeRecent(encodeRecent([emoji]))).toBe("😀".repeat(500));
    // A zero-width joiner is part of an emoji subject; bidi overrides and controls are not.
    expect(
      decodeRecent(
        encodeRecent(["“Family 👩\u{200D}👧”", "evil\u{202E}txt", "two\u{2066}way", "ok\u{7F}"])
      )
    ).toBe("“Family 👩\u{200D}👧”");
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
