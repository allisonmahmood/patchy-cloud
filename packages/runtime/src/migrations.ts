/**
 * The runtime's operation log, invocation journal and query rollups: the baseline
 * is id 5 in the global migration sequence (`packages/sql/GLOSSARY.md`), squashed
 * before launch; later steps follow it.
 */
import { ddl, type Migrations } from "@patchy/sql";

export const migrations: Migrations = {
  "0005_runtime": ddl(
    `CREATE TABLE runtime_calls (
      id TEXT PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      -- Attribution is a snapshot, not a foreign key: deleting a patch,
      -- version, user or connection must neither erase nor anonymize a call.
      company_id TEXT NOT NULL,
      patch_id TEXT,
      version_id TEXT,
      -- Null for a patch's own callbacks, which carry invocation_id instead.
      user_id TEXT,
      credential_kind TEXT NOT NULL CHECK (credential_kind IN ('session', 'admin')),
      op TEXT NOT NULL,
      resource TEXT,
      connection_id TEXT,
      outcome TEXT NOT NULL DEFAULT 'pending'
        CHECK (outcome IN ('pending', 'unknown', 'success', 'handler_error', 'failure')),
      outcome_code TEXT,
      duration_ms INTEGER CHECK (duration_ms >= 0),
      row_count INTEGER CHECK (row_count >= 0),
      sql TEXT CHECK (sql IS NULL OR (op = 'postgres.query' AND octet_length(sql) <= 8192)),
      correlation_id TEXT NOT NULL UNIQUE,
      deadline_ms INTEGER NOT NULL DEFAULT 30000 CHECK (deadline_ms > 0),
      effective_principal TEXT NOT NULL,
      invocation_id TEXT,
      CHECK ((outcome = 'pending' AND duration_ms IS NULL AND row_count IS NULL)
        OR (outcome <> 'pending' AND duration_ms IS NOT NULL))
    )`,
    `CREATE INDEX runtime_calls_connection_recent
      ON runtime_calls (company_id, connection_id, at DESC, id DESC)`,
    `CREATE INDEX runtime_calls_invocation
      ON runtime_calls (company_id, invocation_id, at, id)
      WHERE invocation_id IS NOT NULL`,
    `CREATE TABLE runtime_invocations (
      id TEXT PRIMARY KEY,
      -- Keep attribution after its source patch, version or viewer is deleted.
      company_id TEXT NOT NULL,
      patch_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      handler TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('query', 'mutation', 'action')),
      initiating_viewer_id TEXT NOT NULL,
      effective_principal TEXT NOT NULL,
      parent_id TEXT,
      outcome TEXT NOT NULL DEFAULT 'pending'
        CHECK (outcome IN ('pending', 'success', 'handler_error', 'failure',
          'handler_timeout', 'unknown_outcome')),
      outcome_code TEXT,
      correlation_id TEXT NOT NULL UNIQUE,
      started_at TIMESTAMPTZ NOT NULL,
      deadline TIMESTAMPTZ NOT NULL CHECK (deadline >= started_at),
      settled_at TIMESTAMPTZ,
      duration_ms INTEGER CHECK (duration_ms >= 0),
      guest_ms INTEGER NOT NULL DEFAULT 0 CHECK (guest_ms >= 0),
      db_ms INTEGER NOT NULL DEFAULT 0 CHECK (db_ms >= 0),
      callbacks INTEGER NOT NULL DEFAULT 0 CHECK (callbacks >= 0),
      args_bytes INTEGER NOT NULL CHECK (args_bytes >= 0),
      result_bytes INTEGER NOT NULL DEFAULT 0 CHECK (result_bytes >= 0),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      log_lines JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(log_lines) = 'array'),
      reply_delivered BOOLEAN NOT NULL DEFAULT false,
      -- Commit proof for a mutation, separate from host settlement.
      mutation_committed BOOLEAN NOT NULL DEFAULT false,
      CHECK ((outcome = 'pending' AND settled_at IS NULL AND duration_ms IS NULL)
        OR (outcome <> 'pending' AND settled_at IS NOT NULL AND duration_ms IS NOT NULL))
    )`,
    `CREATE INDEX runtime_invocations_patch_recent
      ON runtime_invocations (company_id, patch_id, started_at DESC, id DESC)`,
    `CREATE INDEX runtime_invocations_parent
      ON runtime_invocations (company_id, parent_id, started_at, id)
      WHERE parent_id IS NOT NULL`,
    `CREATE TABLE runtime_query_rollups (
      company_id TEXT NOT NULL,
      patch_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      handler TEXT NOT NULL,
      minute TIMESTAMPTZ NOT NULL
        CHECK (minute AT TIME ZONE 'UTC' = date_trunc('minute', minute AT TIME ZONE 'UTC')),
      runs BIGINT NOT NULL DEFAULT 0 CHECK (runs >= 0),
      re_runs BIGINT NOT NULL DEFAULT 0 CHECK (re_runs >= 0),
      failures BIGINT NOT NULL DEFAULT 0 CHECK (failures >= 0),
      guest_ms BIGINT NOT NULL DEFAULT 0 CHECK (guest_ms >= 0),
      db_ms BIGINT NOT NULL DEFAULT 0 CHECK (db_ms >= 0),
      callbacks BIGINT NOT NULL DEFAULT 0 CHECK (callbacks >= 0),
      args_bytes BIGINT NOT NULL DEFAULT 0 CHECK (args_bytes >= 0),
      result_bytes BIGINT NOT NULL DEFAULT 0 CHECK (result_bytes >= 0),
      PRIMARY KEY (company_id, patch_id, version_id, handler, minute)
    )`,
    `CREATE TABLE runtime_query_rollup_runs (
      run_id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX runtime_query_rollup_runs_applied
      ON runtime_query_rollup_runs (applied_at)`
  ),
  // Any integration's query operation keeps its capped text, not only Postgres's.
  "0012_query_text_any_integration": ddl(
    // The baseline's check spans two columns, so Postgres named it after the table alone.
    `ALTER TABLE runtime_calls DROP CONSTRAINT runtime_calls_check`,
    `ALTER TABLE runtime_calls ADD CONSTRAINT runtime_calls_sql_check
      CHECK (sql IS NULL OR (op LIKE '%.query' AND octet_length(sql) <= 8192))`
  ),
  // `patchy dev` reads a live integration as a machine token's person, from no patch or version.
  // The machine is a snapshot like the rest: revoking its key keeps the row's name.
  "0014_runtime_calls_machine": ddl(
    `ALTER TABLE runtime_calls
      ADD COLUMN machine_id TEXT,
      ADD COLUMN machine_name TEXT,
      DROP CONSTRAINT runtime_calls_credential_kind_check,
      ADD CONSTRAINT runtime_calls_credential_kind_check
        CHECK (credential_kind IN ('session', 'admin', 'machine')),
      ADD CONSTRAINT runtime_calls_machine_check CHECK (CASE WHEN credential_kind = 'machine'
        THEN machine_id IS NOT NULL AND machine_name IS NOT NULL
          AND patch_id IS NULL AND version_id IS NULL
        ELSE machine_id IS NULL AND machine_name IS NULL END)`
  ),
  // A company's recent top-level entries across its patches, for the portal's call summary
  // (InvocationLog.calls); the patch index leads with the patch and the parent index skips them.
  "0018_invocations_top_level_recent": ddl(
    `CREATE INDEX runtime_invocations_top_level_recent
      ON runtime_invocations (company_id, started_at)
      WHERE parent_id IS NULL`
  ),
  // A person's worker agent calls a patch's agent tools through its agent connection. Every
  // row of such a call names the agent by the client name approved at the time, a snapshot
  // like the machine's; its callbacks name the agent connection as their credential.
  "0021_runtime_log_agents": ddl(
    `ALTER TABLE runtime_calls
      ADD COLUMN agent_name TEXT,
      DROP CONSTRAINT runtime_calls_credential_kind_check,
      ADD CONSTRAINT runtime_calls_credential_kind_check
        CHECK (credential_kind IN ('session', 'admin', 'machine', 'agent')),
      ADD CONSTRAINT runtime_calls_agent_check CHECK (CASE WHEN credential_kind = 'agent'
        THEN agent_name IS NOT NULL AND patch_id IS NOT NULL AND version_id IS NOT NULL
        ELSE agent_name IS NULL END)`,
    `ALTER TABLE runtime_invocations ADD COLUMN agent_name TEXT`
  ),
  // How many bytes a call moved, for one whose size says what it did, such as an IMAP
  // attachment it staged. Null for the rest; never set while a call is pending.
  "0035_runtime_calls_bytes": ddl(
    `ALTER TABLE runtime_calls
      ADD COLUMN bytes INTEGER CONSTRAINT runtime_calls_bytes_nonnegative CHECK (bytes >= 0),
      ADD CONSTRAINT runtime_calls_bytes_settled CHECK (outcome <> 'pending' OR bytes IS NULL)`
  ),
  // A model call's model and the tokens its provider counted, where it said: what the Models
  // page's calls dialog shows beside the call. Never what was sent or what came back. Null for
  // every other call, for counts a provider didn't give, and while a call is pending. The
  // release before this one never reads them, so a rollback leaves them unread.
  //
  // Nullable columns with no default change only the catalog, and the checks are added
  // `NOT VALID`: they bind every row written from here on, and Postgres doesn't scan the journal
  // to check rows that predate the columns, which are all null. So the step holds
  // `runtime_calls`' exclusive lock only for the catalog change and, since the batch is one
  // transaction and this is its last step today, until the batch commits. Behind a long
  // transaction its wait would queue every callback's write, so, as `0045_model_roles` does for
  // `connections`, it gives up after three seconds and the batch rolls back.
  "0051_runtime_calls_model": ddl(
    `SET LOCAL lock_timeout = '3s'`,
    `ALTER TABLE runtime_calls
      ADD COLUMN model TEXT,
      ADD COLUMN input_tokens INTEGER,
      ADD COLUMN output_tokens INTEGER,
      ADD CONSTRAINT runtime_calls_model_length CHECK (length(model) BETWEEN 1 AND 200) NOT VALID,
      ADD CONSTRAINT runtime_calls_input_tokens_nonnegative CHECK (input_tokens >= 0) NOT VALID,
      ADD CONSTRAINT runtime_calls_output_tokens_nonnegative CHECK (output_tokens >= 0) NOT VALID`,
    `SET LOCAL lock_timeout TO DEFAULT`
  )
};
