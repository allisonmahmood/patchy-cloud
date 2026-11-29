import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const program = `
const rows = [];
for (const name of JSON.parse(process.argv[1])) {
  const table = (await import(\`./packages/api/src/\${name}.ts\`))[\`\${name}Wire\`];
  for (const { op, access } of Object.values(table.operations)) rows.push({ op, access });
}
const access = await import("./packages/api/src/integrationAccess.ts");
process.stdout.write(JSON.stringify({
  rows,
  accessReasons: access.integrationAccessReasons,
  connectionChanged: access.connectionChangedReason
}));
`;

/**
 * @typedef {{ readonly rows: ReadonlyArray<{ readonly op: string, readonly access: "read" | "write" }>,
 *   readonly accessReasons: ReadonlyArray<string>, readonly connectionChanged: string }} Wires
 */

/**
 * What the wire tables in `@patchy/api` say about each integration's operations, and Patchy's
 * shared access reasons, for catalogs that must list them as plain literals: the packed SDK can't
 * import `@patchy/api`. Each table is `<name>Wire` in `packages/api/src/<name>.ts`, as the wire
 * catalog imports it. The tables are TypeScript, so a child process loads them through tsx.
 * @param {ReadonlyArray<{ readonly name: string }>} entries
 * @returns {Wires}
 */
export const loadWires = (entries) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--conditions=development",
        "--input-type=module",
        "--eval",
        program,
        JSON.stringify(entries.map(({ name }) => name))
      ],
      { cwd: repository, encoding: "utf8" }
    )
  );
