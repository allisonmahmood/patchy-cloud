import { createHash } from "node:crypto";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Api from "./schemas.js";
import baseline from "./test/fixtures/integration-registration-base.json" with { type: "json" };

// Captured from #1621 at 6e53b70d before moving registration ownership.
for (const name of Object.keys(baseline) as Array<keyof typeof baseline>) {
  it(`${name} retains its released registration schema byte for byte`, () => {
    const rendered = JSON.stringify(Schema.toJsonSchemaDocument(Api[name]));
    expect(Buffer.byteLength(rendered)).toBe(baseline[name].bytes);
    expect(createHash("sha256").update(rendered).digest("hex")).toBe(baseline[name].sha256);
  });
}
