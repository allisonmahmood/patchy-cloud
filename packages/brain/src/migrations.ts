/**
 * The brain capability's schema, id 54 in the global migration sequence: a company's notes, what
 * each change to one replaced, and the two functions that weigh a note's words for search.
 */
import { ddl, type Migrations } from "@patchy/sql";

/** A note's words for search: its title's weigh more than its text's (`brain.word_weight`). */
const DOC =
  "setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', body), 'C')";

export const migrations: Migrations = {
  "0054_brain": ddl(
    `CREATE SCHEMA brain`,
    // How much one word counts in a note: each place it stands, 5 in the title and 1 in the text.
    // One plain expression, so Postgres folds it into the query that calls it for every match.
    `CREATE FUNCTION brain.word_weight(weights TEXT[]) RETURNS FLOAT8
      LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
      SELECT (cardinality(weights) + 4 * cardinality(array_positions(weights, 'A')))::float8
    $$`,
    // A note's length for search: the same weights over all its words.
    `CREATE FUNCTION brain.word_length(doc TSVECTOR) RETURNS FLOAT8
      LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
      SELECT COALESCE(sum(brain.word_weight(weights)), 0) FROM unnest(doc)
    $$`,
    // One row per note, as it is now. A personal note is its creator's, so it names no one else.
    // The team's foreign key doesn't cascade: a team with notes can't go until they are moved or
    // deleted. A removed note keeps its row for 30 days, then the sweep deletes it.
    `CREATE TABLE brain.notes (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id),
    audience TEXT NOT NULL CHECK (audience IN ('company', 'team', 'personal')),
    team_id TEXT,
    title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    figures TEXT[] NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    agent TEXT NOT NULL,
    removed_at TIMESTAMPTZ,
    doc TSVECTOR NOT NULL GENERATED ALWAYS AS (${DOC}) STORED,
    len FLOAT8 NOT NULL GENERATED ALWAYS AS (brain.word_length(${DOC})) STORED,
    CHECK ((audience = 'team') = (team_id IS NOT NULL)),
    FOREIGN KEY (company_id, team_id) REFERENCES company_teams(company_id, id),
    FOREIGN KEY (company_id, created_by) REFERENCES users(company_id, id),
    FOREIGN KEY (company_id, changed_by) REFERENCES users(company_id, id)
    )`,
    `CREATE INDEX notes_company_idx ON brain.notes (company_id, changed_at DESC)`,
    `CREATE INDEX notes_team_idx ON brain.notes (company_id, team_id) WHERE team_id IS NOT NULL`,
    `CREATE INDEX notes_creator_idx ON brain.notes (company_id, created_by, changed_at DESC)`,
    `CREATE INDEX notes_removed_idx ON brain.notes (removed_at) WHERE removed_at IS NOT NULL`,
    // What each change replaced: the note as it stood at `version` and who wrote it so, then what
    // was done to it, by whom, through which agent (none on a page) and when. Its team is kept by
    // id and name with no foreign key, so it outlives the team; "moved" is the one thing done to a
    // note because its team was deleted. Rows go with their note, or after 30 days.
    `CREATE TABLE brain.past (
    note_id TEXT NOT NULL REFERENCES brain.notes(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    audience TEXT NOT NULL CHECK (audience IN ('company', 'team', 'personal')),
    team_id TEXT,
    team_name TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    written_by TEXT NOT NULL REFERENCES users(id),
    did TEXT NOT NULL CHECK (did IN ('changed', 'removed', 'brought back', 'moved')),
    by_user TEXT NOT NULL REFERENCES users(id),
    agent TEXT,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (note_id, version),
    CHECK ((audience = 'team') = (team_id IS NOT NULL AND team_name IS NOT NULL))
    )`,
    `CREATE INDEX past_user_idx ON brain.past (by_user, at DESC)`,
    `CREATE INDEX past_at_idx ON brain.past (at)`
  )
};
