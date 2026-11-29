/** Run with a clean main checkout as argv[2]; never import the refactored wire for the baseline. */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as Schema from "effect/Schema";

const checkout = process.argv[2];
if (checkout === undefined) throw new Error("Pass the path to a clean main checkout.");
const runtime: typeof import("../src/runtime.js") = await import(
  pathToFileURL(resolve(checkout, "packages/api/src/runtime.ts")).href
);
const dev: typeof import("../src/devRead.js") = await import(
  pathToFileURL(resolve(checkout, "packages/api/src/devRead.ts")).href
);
for (const [name, schema] of Object.entries({
  RuntimeRequest: runtime.RuntimeRequest,
  RuntimeCall: runtime.RuntimeCall,
  DevRead: dev.DevRead
})) {
  writeFileSync(
    new URL(`../src/test/fixtures/integration-wire-main/1565-main-${name}.json`, import.meta.url),
    JSON.stringify(Schema.toJsonSchemaDocument(schema), null, 2) + "\n"
  );
}
