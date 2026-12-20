import { migrations as auth } from "@patchy/auth";
import { migrations as companies } from "@patchy/companies";
import { migrations as companyDatabase } from "@patchy/company-database";
import { migrations as execution } from "@patchy/execution/migrations";
import { migrations as feedback } from "@patchy/feedback";
import { migrations as integrations } from "@patchy/integrations";
import { migrations as limits } from "@patchy/limits/migrations";
import { migrations as mcp } from "@patchy/mcp";
import { migrations as patches } from "@patchy/patches";
import { migrations as runtime } from "@patchy/runtime";
import { ddl, type Migrations } from "@patchy/sql";

/**
 * Hosting's own steps. `started_release` holds the newest release that has started on a
 * self-hosted instance's database: one row, which only the self-hosted entrypoint writes, as it
 * migrates (`StartedRelease.migrate`). It stays empty on Patchy Cloud and in development.
 */
const hosting: Migrations = {
  "0057_started_release": ddl(
    `CREATE TABLE started_release (
      only_row BOOLEAN PRIMARY KEY DEFAULT true CHECK (only_row),
      release TEXT NOT NULL
    )`
  )
};

/**
 * Each capability's own migrations, in id order: one baseline each, squashed
 * before launch and ordered so foreign keys resolve, then the steps added
 * since. A new capability with migrations joins this list.
 */
export const capabilityMigrations: ReadonlyArray<Migrations> = [
  companies,
  auth,
  patches,
  companyDatabase,
  runtime,
  integrations,
  limits,
  execution,
  mcp,
  feedback,
  hosting
];

/**
 * Every capability's migrations as one record. The server applies it before it
 * listens, and the dev runner and the vitest template apply this same record.
 */
export const migrations: Migrations = Object.assign({}, ...capabilityMigrations);
