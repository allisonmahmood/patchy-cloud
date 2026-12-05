/**
 * PROTOTYPE(self-hosted) — throwaway entrypoint for the self-hosted image prototype
 * (`self-hosted-prototype/`). Not for production.
 *
 * One company per instance, no Clerk, no S3: the server as production's `start.ts` launches it,
 * except that this file marks the process self-hosted (`PATCHY_SELF_HOSTED`), which selects
 * better-auth sign-in and copyable invitation links (`@patchy/auth` `SelfHosted`), patch bytes on
 * the data volume, and tier 2 on the in-process executor `pnpm dev` uses, all under the image's
 * NODE_ENV=production.
 *
 * To keep the compose file to two settings, it fills what it can before anything reads it:
 * - the company database URLs default to `DATABASE_URL`, as the dev runner points them;
 * - `PATCHY_CREDENTIAL_KEYS` and `PATCHY_AUTH_SECRET`, when unset, are generated once and kept in
 *   `$PATCHY_DATA_DIR/secrets/` (default `/data`), mode 0600, so a restart reads the same ones.
 */
// @effect-diagnostics nodeBuiltinImport:off -- the generated secrets are read and written before Effect starts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
// @effect-diagnostics nodeBuiltinImport:off -- as above.
import { join } from "node:path";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import { launch } from "./launch.js";

// oxlint-disable-next-line no-restricted-properties -- the entrypoint fills its own settings.
const env = process.env;
const data = env.PATCHY_DATA_DIR ?? "/data";

const random = (bytes: number) =>
  Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes))).toString("base64");

/** A setting from the environment, else from its file on the data volume, else made and kept. */
const kept = (name: string, make: () => string) => {
  if (env[name]) return;
  const directory = join(data, "secrets");
  const file = join(directory, name);
  try {
    env[name] = readFileSync(file, "utf8").trim();
    return;
  } catch {
    // Not made yet.
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const value = make();
  writeFileSync(file, `${value}\n`, { mode: 0o600, flag: "wx" });
  env[name] = value;
};

env.PATCHY_SELF_HOSTED = "true";
env.PATCHY_STORAGE_DIR ??= join(data, "patches");
if (env.DATABASE_URL !== undefined) {
  env.PATCHY_COMPANY_DB_ADMIN_URL ??= env.DATABASE_URL;
  env.PATCHY_COMPANY_DB_URL ??= env.DATABASE_URL;
}
kept("PATCHY_CREDENTIAL_KEYS", () => `k1:${random(32)}`);
kept("PATCHY_AUTH_SECRET", () => random(32));

launch(ImapNetwork.layer, ModelsSource.layer);
