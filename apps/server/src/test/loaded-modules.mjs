// Runs an entrypoint under tsx, as `node --import tsx` does, and appends the URL of every module
// it loads to the file `PATCHY_LOADED_MODULES` names, for `entrypoints.test.ts`.
import { appendFileSync } from "node:fs";
import { register } from "tsx/esm/api";

register({
  onImport: (url) => appendFileSync(process.env.PATCHY_LOADED_MODULES ?? "", `${url}\n`)
});
