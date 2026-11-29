/** Run with a clean main checkout as argv[2]; never import the refactored wire for the baseline. */
// eslint-disable-next-line no-restricted-imports -- Offline baseline capture runs outside the application runtime.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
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
const schemas = Object.fromEntries(
  Object.entries({
    RuntimeRequest: runtime.RuntimeRequest,
    RuntimeCall: runtime.RuntimeCall,
    DevRead: dev.DevRead
  }).map(([name, schema]) => {
    const rendered = JSON.stringify(Schema.toJsonSchemaDocument(schema), null, 2) + "\n";
    return [
      name,
      {
        bytes: Buffer.byteLength(rendered),
        sha256: createHash("sha256").update(rendered).digest("hex")
      }
    ];
  })
);
const revision = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], {
  encoding: "utf8"
}).trim();
writeFileSync(
  new URL("../src/test/fixtures/integration-wire-main.json", import.meta.url),
  JSON.stringify({ revision, schemas }, null, 2) + "\n"
);
