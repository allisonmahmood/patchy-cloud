/**
 * The Company Brain: notes a company's agents keep for the people they act for, and the search
 * that answers one person with the notes they may read. An adapter authenticates the person and
 * checks that their company's Brain is on; who may read a note is decided here and nowhere else.
 *
 * Every statement that reads notes starts from `readable`, so a note the person can't read never
 * shows: not in an answer, not as an id that exists, and not in how the others are ranked.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";

/** The most notes a search answers. */
export const FOUND_MAX = 8;
/** The most of the person's own notes that come beside them. */
export const YOURS_MAX = 10;
const STATEMENT_SECONDS = 2;

/** A statement ran past its time, so nothing was answered or stored. */
export class BrainBusy extends Schema.TaggedError<BrainBusy>()("BrainBusy", {
  seconds: Schema.Int,
  cause: Schema.Defect()
}) {
  override get message() {
    return `Company knowledge didn't answer within ${this.seconds} seconds. Try again.`;
  }
}

/** The person a call acts for, as an adapter authenticated them. */
export interface Person {
  readonly userId: string;
  readonly companyId: string;
}

/** Who can read a note: everyone at the company, one team, or only its creator. */
export type Audience =
  | { readonly kind: "company" }
  | { readonly kind: "team"; readonly id: string; readonly name: string }
  | { readonly kind: "personal" };

/** A note as it is now. */
export interface Note {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly body: string;
  readonly audience: Audience;
  readonly changed: { readonly at: Date; readonly by: string };
}

export interface Found {
  /** Best match first. */
  readonly notes: ReadonlyArray<Note>;
  /** The person's own notes that aren't among `notes`, newest first; none when an id was found. */
  readonly yours: ReadonlyArray<Note>;
  /** The names of the teams they are on, which are the ones they can save to. */
  readonly teams: ReadonlyArray<string>;
}

export class Brain extends Context.Service<
  Brain,
  {
    /**
     * The notes the person can read that hold any of the query's words, best first, or the one
     * note whose id the query is.
     */
    readonly search: (input: {
      readonly person: Person;
      readonly query: string;
    }) => Effect.Effect<Found, BrainBusy | SqlError>;
  }
>()("@patchy/brain/Brain") {}

const NoteRow = Schema.Struct({
  id: Schema.String,
  version: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  audience: Schema.Literals(["company", "team", "personal"]),
  teamId: Schema.NullOr(Schema.String),
  teamName: Schema.NullOr(Schema.String),
  changedAt: Schema.Date,
  changedBy: Schema.String
});
const noteOf = (row: typeof NoteRow.Type): Note => ({
  id: row.id,
  version: row.version,
  title: row.title,
  body: row.body,
  audience:
    row.audience !== "team"
      ? { kind: row.audience }
      : { kind: "team", id: row.teamId ?? "", name: row.teamName ?? "" },
  changed: { at: row.changedAt, by: row.changedBy }
});

const PersonRequest = { userId: Schema.String, companyId: Schema.String };

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const dieOnSchemaError = { SchemaError: Effect.die } as const;

  /**
   * The one rule of who can read a note, as a condition on `brain.notes n`: it is there, it is
   * their company's, and it is for the company, for a team they are on now, or their own. Someone
   * deactivated reads nothing.
   */
  const readable = ({ userId, companyId }: Person) => sql`
    n.company_id = ${companyId} AND n.removed_at IS NULL
    AND EXISTS (SELECT 1 FROM users u
      WHERE u.id = ${userId} AND u.company_id = ${companyId} AND u.deactivated_at IS NULL)
    AND (n.audience = 'company'
      OR (n.audience = 'personal' AND n.created_by = ${userId})
      OR (n.audience = 'team' AND n.team_id IN (SELECT m.team_id FROM company_team_members m
        WHERE m.company_id = ${companyId} AND m.user_id = ${userId})))`;

  const noteColumns = sql`n.id, n.version, n.title, n.body, n.audience, n.team_id AS "teamId",
    t.name AS "teamName", n.changed_at AS "changedAt", c.name AS "changedBy"`;
  const noteJoins = sql`JOIN users c ON c.id = n.changed_by
    LEFT JOIN company_teams t ON t.id = n.team_id`;

  const noteById = SqlSchema.findAll({
    Request: Schema.Struct({ ...PersonRequest, id: Schema.String }),
    Result: NoteRow,
    execute: ({ id, ...person }) => sql`
      SELECT ${noteColumns} FROM brain.notes n ${noteJoins}
      WHERE n.id = ${id} AND ${readable(person)}`
  });

  // BM25 over the notes this person can read and no others: how many there are, how long they
  // run and how many hold a word are all counted among those, so a note they can't read changes
  // nothing in what they see. A title's words count five times (`brain.word_weight`). The usual
  // constants: 1.2 for how soon repeating a word stops helping, 0.75 for how much length counts.
  const matching = SqlSchema.findAll({
    Request: Schema.Struct({ ...PersonRequest, query: Schema.String }),
    Result: NoteRow,
    execute: ({ query, ...person }) => sql`
      WITH q AS MATERIALIZED (
        SELECT array_agg(lexeme) AS words,
          string_agg('''' || replace(replace(lexeme, '\\', '\\\\'), '''', '''''') || '''', ' | ')::tsquery AS any_word
        FROM unnest(to_tsvector('english', ${query}))
      ), corpus AS (
        SELECT count(*)::float8 AS notes, COALESCE(NULLIF(avg(n.len), 0), 1) AS len
        FROM brain.notes n WHERE ${readable(person)}
      ), hits AS MATERIALIZED (
        SELECT n.id, n.len, w.lexeme, brain.word_weight(w.weights) AS weight
        FROM q, brain.notes n, unnest(n.doc) AS w
        WHERE ${readable(person)} AND n.doc @@ q.any_word AND w.lexeme = ANY(q.words)
      ), holding AS (
        SELECT lexeme, count(*)::float8 AS notes FROM hits GROUP BY lexeme
      ), ranked AS (
        SELECT h.id, sum(ln(1 + (corpus.notes - holding.notes + 0.5) / (holding.notes + 0.5))
          * h.weight * 2.2 / (h.weight + 1.2 * (0.25 + 0.75 * h.len / corpus.len))) AS score
        FROM hits h JOIN holding USING (lexeme) CROSS JOIN corpus
        GROUP BY h.id
      )
      SELECT ${noteColumns} FROM ranked JOIN brain.notes n USING (id) ${noteJoins}
      ORDER BY ranked.score DESC, n.changed_at DESC, n.id
      LIMIT ${FOUND_MAX}`
  });

  const ownNotes = SqlSchema.findAll({
    Request: Schema.Struct({ ...PersonRequest, except: Schema.Array(Schema.String) }),
    Result: NoteRow,
    execute: ({ except, ...person }) => sql`
      SELECT ${noteColumns} FROM brain.notes n ${noteJoins}
      WHERE ${readable(person)} AND n.audience = 'personal' AND NOT (n.id = ANY(${except}::text[]))
      ORDER BY n.changed_at DESC, n.id LIMIT ${YOURS_MAX}`
  });

  const teamNames = SqlSchema.findAll({
    Request: Schema.Struct(PersonRequest),
    Result: Schema.Struct({ name: Schema.String }),
    execute: ({ userId, companyId }) => sql`
      SELECT t.name FROM company_team_members m
      JOIN users u ON u.id = m.user_id AND u.deactivated_at IS NULL
      JOIN company_teams t ON t.id = m.team_id
      WHERE m.company_id = ${companyId} AND m.user_id = ${userId}
      ORDER BY lower(t.name)`
  });

  /** One transaction whose statements each stop after two seconds. */
  const bounded = <A, E>(work: Effect.Effect<A, E | SqlError>) =>
    sql
      .withTransaction(
        Effect.andThen(sql.unsafe(`SET LOCAL statement_timeout = '${STATEMENT_SECONDS}s'`), work)
      )
      .pipe(
        Effect.catchIf(
          (error): error is SqlError =>
            isSqlError(error) && error.reason._tag === "StatementTimeoutError",
          (cause) => Effect.fail(new BrainBusy({ seconds: STATEMENT_SECONDS, cause }))
        )
      );

  const search = Effect.fn("Brain.search")(function* ({
    person,
    query
  }: {
    readonly person: Person;
    readonly query: string;
  }) {
    // Postgres text holds no NUL; as a space it parts words, as any other blank does.
    const words = query.replaceAll("\u0000", " ").trim();
    return yield* bounded(
      Effect.gen(function* () {
        const teams = (yield* teamNames(person)).map((team) => team.name);
        const [exact] = yield* noteById({ ...person, id: words });
        if (exact !== undefined) return { notes: [noteOf(exact)], yours: [], teams };
        const notes = yield* matching({ ...person, query: words });
        const yours = yield* ownNotes({ ...person, except: notes.map((note) => note.id) });
        return { notes: notes.map(noteOf), yours: yours.map(noteOf), teams };
      }).pipe(Effect.catchTags(dieOnSchemaError))
    );
  });

  return Brain.of({ search });
});

export const layer = Layer.effect(Brain, make);
