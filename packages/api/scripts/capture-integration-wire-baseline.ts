/** Run with a clean main checkout as argv[2]; never import the refactored wire for the baseline. */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const checkout = process.argv[2];
if (checkout === undefined) throw new Error("Pass the path to a clean main checkout.");
// The checkout's own Effect renders its schemas: a second copy names shared `$defs` differently.
const Schema: typeof import("effect/Schema") = await import(
  pathToFileURL(
    createRequire(resolve(checkout, "packages/api/package.json")).resolve("effect/Schema")
  ).href
);
const runtime: typeof import("../src/runtime.js") = await import(
  pathToFileURL(resolve(checkout, "packages/api/src/runtime.ts")).href
);
const dev: typeof import("../src/devRead.js") = await import(
  pathToFileURL(resolve(checkout, "packages/api/src/devRead.ts")).href
);
const schemas = Object.fromEntries(
  await Promise.all(
    Object.entries({
      RuntimeRequest: runtime.RuntimeRequest,
      RuntimeCall: runtime.RuntimeCall,
      DevRead: dev.DevRead
    }).map(async ([name, schema]) => {
      const rendered = JSON.stringify(Schema.toJsonSchemaDocument(schema), null, 2) + "\n";
      const digest = await crypto.subtle.digest("SHA-256", Buffer.from(rendered));
      return [
        name,
        {
          ops: schema.members.map((member) => member.fields.op.literal),
          bytes: Buffer.byteLength(rendered),
          sha256: Buffer.from(digest).toString("hex")
        }
      ];
    })
  )
);
const revision = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], {
  encoding: "utf8"
}).trim();
writeFileSync(
  new URL("../src/test/fixtures/integration-wire-main.json", import.meta.url),
  JSON.stringify({ revision, schemas }, null, 2) + "\n"
);
