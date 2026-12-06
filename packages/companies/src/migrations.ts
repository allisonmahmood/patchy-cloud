/**
 * The companies capability's schema, id 1 in the global migration sequence
 * (`packages/sql/GLOSSARY.md`): companies, users, invites and the member
 * directory's revision counter. Squashed into one baseline before launch;
 * id 9 adds each person's What's new marker, id 10 the company look, id 15
 * names the people stored without one, id 16 records the look's latest restore, id 20
 * adds the agent access switch, id 36 records who accepted which terms, id 38 stores each
 * person's single-key shortcut setting, id 39 adds teams, their members and the history
 * of membership changes, id 54 keeps a self-hosted invite link's token hash, and id 55 keeps a
 * self-hosted reset link's.
 */
import { ddl, type Migrations } from "@patchy/sql";

export const migrations: Migrations = {
  "0001_companies": ddl(
    `CREATE TABLE companies (
    id TEXT PRIMARY KEY,
    handle TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE users (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL UNIQUE,
    company_id TEXT NOT NULL REFERENCES companies(id),
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deactivated_at TIMESTAMPTZ
    )`,
    `CREATE INDEX users_company_id_idx ON users(company_id)`,
    `CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id),
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
    invited_by TEXT NOT NULL REFERENCES users(id),
    clerk_invitation_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL
    )`,
    `CREATE UNIQUE INDEX invites_company_email_live_idx ON invites(company_id, email)
    WHERE revoked_at IS NULL AND consumed_at IS NULL`,
    `CREATE TABLE companies_directory (
      company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      revision BIGINT NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX users_directory_candidates_idx
      ON users (company_id, lower(name) COLLATE "C", lower(email) COLLATE "C", id COLLATE "C")
      WHERE deactivated_at IS NULL`,
    // The separate counter row avoids inverting Users' company-before-user locks.
    // PostgreSQL delivers NOTIFY only after the outermost transaction commits,
    // including a portal transaction wrapping a Companies service's savepoint.
    `CREATE FUNCTION companies_directory_changed() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      old_company TEXT;
      new_company TEXT;
      changed_company TEXT;
    BEGIN
      IF TG_OP <> 'INSERT' THEN old_company := OLD.company_id; END IF;
      IF TG_OP <> 'DELETE' THEN new_company := NEW.company_id; END IF;
      IF TG_OP = 'UPDATE' AND
        (OLD.company_id, OLD.id, OLD.name, OLD.email, OLD.role, OLD.deactivated_at IS NULL)
        IS NOT DISTINCT FROM
        (NEW.company_id, NEW.id, NEW.name, NEW.email, NEW.role, NEW.deactivated_at IS NULL)
      THEN RETURN NULL;
      END IF;
      FOR changed_company IN
        SELECT DISTINCT company_id
        FROM unnest(ARRAY[old_company, new_company]) AS changed(company_id)
        WHERE company_id IS NOT NULL ORDER BY company_id
      LOOP
        INSERT INTO companies_directory (company_id, revision) VALUES (changed_company, 1)
        ON CONFLICT (company_id)
        DO UPDATE SET revision = companies_directory.revision + 1;
        PERFORM pg_notify('patchy_runtime_wakes',
          json_build_object('keys', ARRAY['members:' || changed_company])::text);
      END LOOP;
      RETURN NULL;
    END;
    $$`,
    `CREATE TRIGGER companies_directory_changed
      AFTER INSERT OR UPDATE OR DELETE ON users
      FOR EACH ROW EXECUTE FUNCTION companies_directory_changed()`
  ),
  // The newest What's new release each person has seen. Existing people start at 0, so the
  // releases so far are new to them; new members start at the latest (Companies.insertUser).
  "0009_whats_new_seen": ddl(
    `ALTER TABLE users ADD COLUMN whats_new_seen INTEGER NOT NULL DEFAULT 0`
  ),
  // A company's look revisions keep their three files inline; they are a few KiB of text
  // and at most 512 KiB. The pointer names a revision of the same company, or none.
  "0010_company_look": ddl(
    `CREATE TABLE look_revisions (
      company_id TEXT NOT NULL REFERENCES companies(id),
      revision INTEGER NOT NULL CHECK (revision > 0),
      author_id TEXT NOT NULL REFERENCES users(id),
      note TEXT NOT NULL,
      look_css TEXT NOT NULL,
      look_md TEXT NOT NULL,
      logo_svg TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (company_id, revision)
    )`,
    `ALTER TABLE companies ADD COLUMN current_look_revision INTEGER`,
    `ALTER TABLE companies ADD CONSTRAINT companies_current_look_fk
      FOREIGN KEY (id, current_look_revision) REFERENCES look_revisions (company_id, revision)`
  ),
  // A user's name is never blank (Users.displayName): someone stored without one goes by their
  // email's local part, or the whole email when that part is empty. Blank is JavaScript trim()'s
  // whitespace, spelled out because Postgres's \s varies with the locale. The directory trigger
  // records each rename as it does any other.
  "0015_user_name_never_blank": ddl(
    `UPDATE users
      SET name = COALESCE(NULLIF(regexp_replace(lower(email), '@[^@]*$', ''), ''), lower(email))
      WHERE name ~ '^[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]*$'`
  ),
  // The company's latest look restore: who moved the pointer, when and an optional note. A
  // later restore overwrites it and a publish clears it; it is not a history.
  "0016_look_restore": ddl(
    `ALTER TABLE companies
      ADD COLUMN look_restored_by TEXT REFERENCES users(id),
      ADD COLUMN look_restored_at TIMESTAMPTZ,
      ADD COLUMN look_restore_note TEXT,
      ADD CONSTRAINT companies_look_restore_check CHECK (
        (look_restored_by IS NULL) = (look_restored_at IS NULL)
        AND (look_restore_note IS NULL OR look_restored_by IS NOT NULL)
      )`
  ),
  // Agent access starts off, for every company already here and every new one. The latest change
  // records who made it and when; a later change overwrites it, and the starting Off has none.
  "0020_agent_access": ddl(
    `ALTER TABLE companies
      ADD COLUMN agent_access_on BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN agent_access_changed_by TEXT REFERENCES users(id),
      ADD COLUMN agent_access_changed_at TIMESTAMPTZ,
      ADD CONSTRAINT companies_agent_access_change_check CHECK (
        (agent_access_changed_by IS NULL) = (agent_access_changed_at IS NULL)
      )`
  ),
  // Each person's acceptances of the terms and privacy notice, by revision (Terms.Revision):
  // at sign-up, when their user is created, and at the prompt after a change. Rows are added,
  // never changed. No foreign key: a record outlives the account it names.
  "0036_terms_acceptances": ddl(
    `CREATE TABLE terms_acceptances (
      user_id TEXT NOT NULL,
      terms_revision TEXT NOT NULL CHECK (terms_revision ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
      privacy_revision TEXT NOT NULL CHECK (privacy_revision ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
      via TEXT NOT NULL CHECK (via IN ('sign-up', 'prompt')),
      accepted_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (user_id, terms_revision, privacy_revision)
    )`
  ),
  // Whether patches' single-key shortcuts fire for this person. Everyone already here and every
  // new user starts on; only the person's own choice turns it off, and the same route turns it on.
  "0038_single_key_shortcuts": ddl(
    `ALTER TABLE users ADD COLUMN single_key_shortcuts BOOLEAN NOT NULL DEFAULT true`
  ),
  // Teams, their members and the history of membership changes. Patch and connection audiences
  // reference company_teams without ON DELETE, so a team still in use can't be deleted. Its
  // memberships go with it; history keeps the team's id and name and outlives it.
  "0039_company_teams": ddl(
    `CREATE TABLE company_teams (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (company_id, id)
    )`,
    `CREATE UNIQUE INDEX company_teams_name ON company_teams(company_id, lower(name))`,
    `ALTER TABLE users ADD CONSTRAINT users_company_identity UNIQUE (company_id, id)`,
    `CREATE TABLE company_team_members (
      company_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      PRIMARY KEY (company_id, team_id, user_id),
      FOREIGN KEY (company_id, team_id) REFERENCES company_teams(company_id, id) ON DELETE CASCADE,
      FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id)
    )`,
    `CREATE INDEX company_team_members_user ON company_team_members(company_id, user_id, team_id)`,
    `CREATE TABLE company_team_changes (
      company_id TEXT NOT NULL,
      revision BIGINT NOT NULL,
      team_id TEXT NOT NULL,
      team_name TEXT NOT NULL,
      user_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      added BOOLEAN NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (company_id, revision, user_id),
      FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id),
      FOREIGN KEY (company_id, actor_id) REFERENCES users(company_id, id)
    )`,
    `CREATE INDEX company_team_changes_team ON company_team_changes(company_id, team_id, revision)`
  ),
  // A self-hosted instance's invite link (`InviteLinks.ts`): the SHA-256 of the token its link
  // carries, never the token, unique when present. A new link replaces it. Null on every invite
  // Clerk emails or development records, so Patchy Cloud's stay null.
  //
  // A nullable column with no default changes only the catalog, and the partial index starts
  // empty, but both take `invites`' locks. Behind a long read their wait would queue every
  // invitation, so, as `0053_submissions_reached_patchys_team` does, the step gives up after three
  // seconds and the batch rolls back.
  "0054_invite_link_tokens": ddl(
    `SET LOCAL lock_timeout = '3s'`,
    `ALTER TABLE invites ADD COLUMN link_token_hash TEXT`,
    `CREATE UNIQUE INDEX invites_link_token_hash_idx ON invites(link_token_hash)
    WHERE link_token_hash IS NOT NULL`,
    `SET LOCAL lock_timeout TO DEFAULT`
  ),
  // A self-hosted instance's reset links (`ResetLinks.ts`): one row per person while they have
  // one, keeping the SHA-256 of the token its link carries, never the token, and when it stops
  // working. A new link replaces the row; using or revoking it, or deactivating the person,
  // deletes it. Patchy Cloud's table stays empty.
  //
  // The new table takes no lock anyone waits on, but its foreign key takes one on `users` that
  // holds back writes to it until the batch commits. Behind a long transaction on `users` that
  // wait would queue every sign-in's write, so, as `0054_invite_link_tokens` does, the step gives
  // up after three seconds and the batch rolls back.
  "0055_reset_links": ddl(
    `SET LOCAL lock_timeout = '3s'`,
    `CREATE TABLE reset_links (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
    )`,
    `SET LOCAL lock_timeout TO DEFAULT`
  )
};
