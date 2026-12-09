/** Personal compositions live in the platform database, never a company's runtime data. */
import { ddl, type Migrations } from "@patchy/sql";

export const migrations: Migrations = {
  "0052_personal_workspaces": ddl(
    `CREATE TABLE workspace_designs (
      company_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      revision BIGINT NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
      design JSONB,
      PRIMARY KEY (company_id, user_id),
      FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id)
    )`,
    `CREATE TABLE workspace_proposals (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      base_revision BIGINT NOT NULL CHECK (base_revision BETWEEN 0 AND 9007199254740991),
      design JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'discarded')),
      applied_revision BIGINT CHECK (applied_revision BETWEEN 1 AND 9007199254740991),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (company_id, user_id, request_id),
      FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id),
      CHECK ((status = 'applied') = (applied_revision IS NOT NULL))
    )`
  )
};
