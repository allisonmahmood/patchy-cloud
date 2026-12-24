/**
 * The Company Brain: notes a company's agents keep for the people they act for, and the search
 * that answers one person with the notes they may read. An adapter authenticates the person and
 * checks that their company's Brain is on; who may read a note is decided here and nowhere else.
 *
 * Every statement that reads notes starts from `readable`, so a note the person can't read never
 * shows: not in an answer, not as an id that exists, and not in how the others are ranked.
 *
 * Whoever can read a note can change, move or remove it. What keeps that safe: a change names the
 * version it saw and the exact words it replaces, so nothing is lost unnoticed; what it replaced
 * stays for 30 days, where `mine` shows it and `bringBack` returns a removed note; and removals
 * and moves are few an hour. Reads enforce the 30 days themselves; `sweep` then deletes the rows.
 *
 * A save for more people than one must not carry what fewer may know, so it is refused when it
 * has a figure (`Figures`) that, of the notes the person can read, only narrower ones hold.
 *
 * Every refusal's message is written for the agent that reads it: whether anything was saved, and
 * what to send instead.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as WideEvents from "@patchy/analytics/wide-events";
import { Cryptography, Secrets } from "@patchy/core";
import { Limits, OperatingLimits } from "@patchy/limits";
import * as Figures from "./Figures.js";
import * as Words from "./Words.js";

/** The most notes a search answers. */
export const FOUND_MAX = 8;
/** The most of the person's own notes that come beside them. */
export const YOURS_MAX = 10;
/** The most notes one look at what the person's agents did answers. */
export const MINE_MAX = 10;
/** A title's and a text's longest, in characters. */
export const TITLE_MAX = 200;
export const TEXT_MAX = 4_000;
/** How long what a change replaced, and a removed note, can still be read and brought back. */
export const KEPT_DAYS = 30;
const KEPT_MS = KEPT_DAYS * 24 * 60 * 60 * 1_000;
/** The most changes of one note `mine` answers, the newest. */
export const CHANGES_MAX = 100;
const STATEMENT_SECONDS = 2;
/** For how long a figure this person put in a note counts as one they just said. */
const JUST_SAID_MS = 60 * 60 * 1_000;
/** The most figures one refusal names. */
const NAMED_MAX = 3;

const written = (value: number) => value.toLocaleString("en-US");

/** A statement ran past its time, so nothing was answered or stored. */
export class BrainBusy extends Schema.TaggedError<BrainBusy>()("BrainBusy", {
  seconds: Schema.Int,
  cause: Schema.Defect()
}) {
  override get message() {
    return `Company knowledge didn't answer within ${this.seconds} seconds. Try again.`;
  }
}

/** Whether a text has the shape of a note's id; anything else never reaches a query as one. */
const isNoteId = (text: string) => /^note_[a-z0-9]{24}$/u.test(text);

/** A title or text that is empty or too long. */
export class InvalidNote extends Schema.TaggedError<InvalidNote>()("InvalidNote", {
  field: Schema.Literals(["title", "text"]),
  length: Schema.Int,
  maximum: Schema.Int
}) {
  override get message() {
    if (this.length === 0) return `Nothing was saved: a note needs a ${this.field}.`;
    const fix =
      this.field === "title"
        ? "Keep it to the words a colleague would look for."
        : "Split it into notes that each cover one thing.";
    return `Nothing was saved: the ${this.field} would be ${written(this.length)} characters, and it holds up to ${written(this.maximum)}. ${fix}`;
  }
}

/** Each field that held a credential and the kind it looked like; never the value. */
export class ContainsSecret extends Schema.TaggedError<ContainsSecret>()("ContainsSecret", {
  secrets: Schema.Array(
    Schema.Struct({ field: Schema.String, kind: Schema.String, label: Schema.String })
  )
}) {
  override get message() {
    const found = this.secrets.map(({ field, label }) => `the ${field} holds ${label}`);
    return `Nothing was saved: ${found.join("; ")}. Say where it is kept instead, and save it again.`;
  }
}

/** Not an audience the person can save to: no such team and a team they aren't on read the same. */
export class AudienceRefused extends Schema.TaggedError<AudienceRefused>()("AudienceRefused", {
  audience: Schema.String,
  teams: Schema.Array(Schema.String)
}) {
  override get message() {
    const audiences = ["personal", ...this.teams.map((team) => `team:${team}`), "company"];
    return `Nothing was saved: ${this.audience} isn't somewhere they can save. It is one of: ${audiences.join(", ")}.`;
  }
}

/** No note the person can read has this id, or none they can bring back. */
export class NoteNotFound extends Schema.TaggedError<NoteNotFound>()("NoteNotFound", {
  id: Schema.String,
  removed: Schema.Boolean
}) {
  override get message() {
    return this.removed
      ? `There is no removed note with the id ${this.id} that they can bring back.`
      : `There is no note with the id ${this.id} that they can read.`;
  }
}

/**
 * The change didn't name the version the note is at. It carries the note, so the next can; null
 * for a removed note they may bring back and not read.
 */
export class NoteMoved extends Schema.TaggedError<NoteMoved>()("NoteMoved", {
  id: Schema.String,
  sent: Schema.NullOr(Schema.Int),
  version: Schema.Int,
  title: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String)
}) {
  override get message() {
    const why =
      this.sent === null
        ? "Nothing changed: send the version you saw."
        : "Nothing changed: the note is not as you saw it.";
    const now = `${why} It is version ${this.version} now`;
    return this.text === null ? `${now}.` : `${now}, "${this.title}":\n${this.text}`;
  }
}

/** Words to replace that aren't in the note exactly once, `before` this call's other edits or by then. */
export class WordsNotFound extends Schema.TaggedError<WordsNotFound>()("WordsNotFound", {
  id: Schema.String,
  old: Schema.String,
  times: Schema.Int,
  before: Schema.Int,
  text: Schema.String
}) {
  override get message() {
    const old = [...this.old].slice(0, 80).join("");
    if (this.before === 1)
      return `Nothing changed: "${old}" is in the note once, but the edits before it in this call ${this.times === 0 ? "take it out" : "put it there again"}. Send those words as one edit.`;
    return this.times === 0
      ? `Nothing changed: "${old}" isn't in the note word for word. Its text now:\n${this.text}`
      : `Nothing changed: "${old}" is in the note ${this.times} times. Send more of the words around the one you mean, one edit for each.`;
  }
}

/**
 * Figures the save would show to people who can't read the notes that hold them. Each names one
 * such note, always one the person can read themselves.
 */
export class NarrowerFigures extends Schema.TaggedError<NarrowerFigures>()("NarrowerFigures", {
  figures: Schema.Array(
    Schema.Struct({ written: Schema.String, title: Schema.String, audience: Schema.String })
  )
}) {
  override get message() {
    const named = this.figures
      .slice(0, NAMED_MAX)
      .map(
        ({ written, title, audience }) =>
          `"${written}" is only in "${title}", which ${audience === "personal" ? "only they" : `only ${audience}`} can read`
      );
    return `Nothing was saved: ${named.join("; ")}. Leave out what comes from there, or save it for fewer people.`;
  }
}

/** Only its creator can take a note back from everyone else. */
export class NotCreator extends Schema.TaggedError<NotCreator>()("NotCreator", {
  id: Schema.String,
  creator: Schema.String
}) {
  override get message() {
    return `Nothing changed: ${this.creator} first saved that note, so only they can make it personal.`;
  }
}

export class BrainFull extends Schema.TaggedError<BrainFull>()("BrainFull", {
  limit: Schema.Number
}) {
  override get message() {
    return `Nothing was saved: the company has all the ${written(this.limit)} notes it can keep. Stop here and tell them.`;
  }
}

/** The person spent their saves this minute, or their removals and moves this hour. */
export class SaveLimited extends Schema.TaggedError<SaveLimited>()("SaveLimited", {
  limitId: Schema.Literals(["brain.saves.perMinute", "brain.removals.perHour"]),
  limit: Schema.Number,
  /** `capacity`: this server can count no one else right now, whatever this person has spent. */
  reason: Schema.Literals(["rate", "capacity"]),
  retryAfterSeconds: Schema.Int
}) {
  override get message() {
    if (this.reason === "capacity")
      return `Nothing was saved: Patchy can't count another person's saves on this server right now. Try again in ${this.retryAfterSeconds} seconds.`;
    return this.limitId === "brain.saves.perMinute"
      ? `Nothing was saved: that is more than ${written(this.limit)} notes in a minute. Go on in ${this.retryAfterSeconds} seconds.`
      : `Nothing changed: that is more than ${written(this.limit)} notes removed or moved in an hour. Check with them that this is meant, and go on in ${Math.ceil(this.retryAfterSeconds / 60)} minutes.`;
  }
}

/** The person a call acts for, as an adapter authenticated them. */
export interface Person {
  readonly userId: string;
  readonly companyId: string;
}

/** The person a save acts for, and the agent it came through, as they approved its name. */
export interface Saver extends Person {
  readonly agent: string;
}

export interface TeamRef {
  readonly companyId: string;
  readonly teamId: string;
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

/** One thing done to a note, with the words it changed when the person may see them. */
export interface Change {
  readonly did: "changed" | "removed" | "brought back" | "moved";
  readonly by: string;
  /** The agent it came through; none for a move on the Teams page. */
  readonly agent: string | null;
  readonly at: Date;
  /** The sentences that differ, as they were and as they became. */
  readonly was?: string;
  readonly now?: string;
  readonly titleWas?: string;
  /** Who could read it before, when that changed. */
  readonly audienceWas?: Audience;
}

/** A note the person's agents touched, or that they created and others touched, in 30 days. */
export interface Touched extends Pick<Note, "id" | "version" | "audience" | "changed"> {
  /** The latest one they may see; null when they created the note and may see none of it now. */
  readonly title: string | null;
  readonly removed: boolean;
  /** Newest first; empty for a note they saved that is still as they saved it. */
  readonly changes: ReadonlyArray<Change>;
}

/** What changing a note can refuse; nothing changes for any of them. */
export type ChangeRefusal =
  | InvalidNote
  | ContainsSecret
  | AudienceRefused
  | NoteNotFound
  | NoteMoved
  | WordsNotFound
  | NarrowerFigures
  | NotCreator
  | SaveLimited
  | BrainBusy;

export class Brain extends Context.Service<
  Brain,
  {
    /**
     * The notes the person can read that hold any of the query's words, best first; or for a
     * note's id that note alone, and none when they can't read it.
     */
    readonly search: (input: {
      readonly person: Person;
      readonly query: string;
    }) => Effect.Effect<Found, BrainBusy | SqlError>;
    /** How many notes the person can read. */
    readonly count: (person: Person) => Effect.Effect<number, SqlError>;
    /** Every note the person can read: the company's, then each team's, then their own, by title. */
    readonly all: (person: Person) => Effect.Effect<ReadonlyArray<Note>, BrainBusy | SqlError>;
    /**
     * What this person's agents did in 30 days, and what others did to notes the person created,
     * by latest first; `query` keeps those holding any of its words, or the note with that id.
     * Words show only as far as the person could see them: in a version they can read now, or
     * one they made. Of a note its creator can't read any more they hear only that it was removed,
     * brought back or moved with its team, which they can still act on, and nothing else done to it
     * changes their answer.
     */
    readonly mine: (input: {
      readonly person: Person;
      readonly query?: string;
    }) => Effect.Effect<ReadonlyArray<Touched>, BrainBusy | SqlError>;
    /**
     * Saves a new note. `audience` is `company`, `personal` or `team:<name>` for a team the
     * person is on.
     */
    readonly add: (input: {
      readonly by: Saver;
      readonly title: string;
      readonly text: string;
      readonly audience: string;
    }) => Effect.Effect<
      Note,
      | InvalidNote
      | ContainsSecret
      | AudienceRefused
      | NarrowerFigures
      | BrainFull
      | SaveLimited
      | BrainBusy
      | SqlError
    >;
    /**
     * Changes only what is named, over the version the caller saw. Asking for what the note
     * already is changes nothing and answers it.
     */
    readonly change: (input: {
      readonly by: Saver;
      readonly id: string;
      readonly version?: number;
      readonly title?: string;
      readonly edits?: ReadonlyArray<Words.Edit>;
      readonly audience?: string;
    }) => Effect.Effect<Note, ChangeRefusal | SqlError>;
    /** Takes a note away from everyone who could read it; its answer is the note it was. */
    readonly remove: (input: {
      readonly by: Saver;
      readonly id: string;
      readonly version?: number;
    }) => Effect.Effect<Note, NoteNotFound | NoteMoved | SaveLimited | BrainBusy | SqlError>;
    /**
     * Returns a note removed in the last 30 days, for its creator or whoever removed it, also when
     * they are no longer among its readers, such as after it moved with a deleted team. `note` is
     * null then. Only over the version it was removed at, so an old request, sent again, can't undo
     * a later removal.
     */
    readonly bringBack: (input: {
      readonly by: Saver;
      readonly id: string;
      readonly version?: number;
    }) => Effect.Effect<
      Pick<Note, "id" | "version" | "audience"> & { readonly note: Note | null },
      NoteNotFound | NoteMoved | BrainFull | SaveLimited | BrainBusy | SqlError
    >;
    /**
     * What a team being deleted leaves behind. A team with notes can't go: its foreign key
     * refuses, removed notes included. The caller's transaction holds these and the deletion.
     */
    readonly team: {
      /** Deletes what is past its 30 days, which the sweep hasn't reached and nobody can miss. */
      readonly clearExpired: (team: TeamRef) => Effect.Effect<void, SqlError>;
      /** Whether it has notes, removed ones that can still come back included. */
      readonly hasNotes: (team: TeamRef) => Effect.Effect<boolean, SqlError>;
      /** Gives the team's notes to another team; each one's creator sees who moved it. */
      readonly moveNotes: (
        team: TeamRef & { readonly to: string; readonly by: string }
      ) => Effect.Effect<void, SqlError>;
      readonly deleteNotes: (team: TeamRef) => Effect.Effect<void, SqlError>;
    };
    /** Deletes what is past its 30 days. */
    readonly sweep: Effect.Effect<void, SqlError>;
  }
>()("@patchy/brain/Brain") {}

/** Postgres text holds no NUL; as a space it parts words, as any other blank does. */
const asWords = (query: string) => query.replaceAll("\u0000", " ").trim();

/** A note as it stood at one version, now or before. */
const State = {
  version: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  audience: Schema.Literals(["company", "team", "personal"]),
  teamId: Schema.NullOr(Schema.String),
  teamName: Schema.NullOr(Schema.String)
};
const NoteRow = Schema.Struct({
  id: Schema.String,
  ...State,
  changedAt: Schema.Date,
  changedBy: Schema.String
});
const audienceOf = (row: {
  readonly audience: Audience["kind"];
  readonly teamId: string | null;
  readonly teamName: string | null;
}): Audience =>
  row.audience !== "team"
    ? { kind: row.audience }
    : { kind: "team", id: row.teamId ?? "", name: row.teamName ?? "" };
const noteOf = (row: typeof NoteRow.Type): Note => ({
  id: row.id,
  version: row.version,
  title: row.title,
  body: row.body,
  audience: audienceOf(row),
  changed: { at: row.changedAt, by: row.changedBy }
});
const sameAudience = (a: Audience, b: Audience) =>
  a.kind === b.kind && (a.kind !== "team" || b.kind !== "team" || a.id === b.id);

/**
 * `seen`: whether the person may see the words of that version. `known`: whether they may know the
 * note as it is now. `heard`: whether what was done to that version is theirs to hear of.
 */
const TouchedRow = Schema.Struct({
  ...NoteRow.fields,
  seen: Schema.Boolean,
  known: Schema.Boolean,
  removed: Schema.Boolean
});
const PastRow = Schema.Struct({
  noteId: Schema.String,
  ...State,
  seen: Schema.Boolean,
  heard: Schema.Boolean,
  did: Schema.Literals(["changed", "removed", "brought back", "moved"]),
  by: Schema.String,
  agent: Schema.NullOr(Schema.String),
  at: Schema.Date
});

/**
 * A note's changes as one person may see them. When the note as it is now isn't theirs to know, it
 * shows as the last change they hear of left it. None when there is none.
 */
const touchedOf = (
  row: typeof TouchedRow.Type,
  past: ReadonlyArray<typeof PastRow.Type>
): Touched | undefined => {
  const states = [...past, row];
  const heard = past.flatMap((before, index) => {
    if (!before.heard) return [];
    const after = states[index + 1]!;
    const words = Words.difference(before.body, after.body);
    const differ = before.body !== after.body;
    const change: Change = {
      did: before.did,
      by: before.by,
      agent: before.agent,
      at: before.at,
      ...(before.seen && before.did === "removed" ? { was: before.body } : {}),
      ...(before.seen && differ ? { was: words.was } : {}),
      ...(before.seen && after.seen && differ ? { now: words.now } : {}),
      ...(before.seen && before.title !== after.title ? { titleWas: before.title } : {}),
      ...(sameAudience(audienceOf(before), audienceOf(after))
        ? {}
        : { audienceWas: audienceOf(before) })
    };
    return [{ change, after }];
  });
  const last = heard.at(-1);
  if (last === undefined && !row.known) return undefined;
  const now = noteOf(row);
  return {
    id: row.id,
    ...(row.known || last === undefined
      ? { version: now.version, audience: now.audience, changed: now.changed }
      : {
          version: last.after.version,
          audience: audienceOf(last.after),
          changed: { at: last.change.at, by: last.change.by }
        }),
    title: [...states].reverse().find((state) => state.seen)?.title ?? null,
    removed: row.removed,
    changes: heard.map(({ change }) => change).reverse()
  };
};

const PersonRequest = { userId: Schema.String, companyId: Schema.String };

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cryptography = yield* Cryptography.Cryptography;
  const limits = yield* Limits.Limits;
  const operating = yield* OperatingLimits.OperatingLimits;
  const dieOnSchemaError = { SchemaError: Effect.die } as const;

  /** The note is their company's, and they are active there: what every other rule adds to. */
  const theirs = ({ userId, companyId }: Person) => sql`
    n.company_id = ${companyId}
    AND EXISTS (SELECT 1 FROM users u
      WHERE u.id = ${userId} AND u.company_id = ${companyId} AND u.deactivated_at IS NULL)`;
  /**
   * The one rule of who can read a note, as a condition on `brain.notes n`: it is their company's,
   * and it is for the company, for a team they are on now, or their own. Someone deactivated
   * reads nothing. Asked of `p`, a row of `brain.past`, it says so of the note as it was then.
   */
  const admits = (row: "n" | "p", person: Person) => sql`${theirs(person)}
    AND (${sql(row)}.audience = 'company'
      OR (${sql(row)}.audience = 'personal' AND n.created_by = ${person.userId})
      OR (${sql(row)}.audience = 'team' AND ${sql(row)}.team_id IN (
        SELECT m.team_id FROM company_team_members m
        WHERE m.company_id = ${person.companyId} AND m.user_id = ${person.userId})))`;
  /** A note the person can read: one that admits them and hasn't been removed. */
  const readable = (person: Person) => sql`n.removed_at IS NULL AND ${admits("n", person)}`;

  const noteColumns = sql`n.id, n.version, n.title, n.body, n.audience, n.team_id AS "teamId",
    t.name AS "teamName", n.changed_at AS "changedAt", c.name AS "changedBy"`;
  const noteJoins = sql`JOIN users c ON c.id = n.changed_by
    LEFT JOIN company_teams t ON t.id = n.team_id`;

  /** A query's words, and `any_word` of them as a condition on a note's; both null with none. */
  const wordsOf = (query: string) => sql`
      SELECT array_agg(lexeme) AS words,
        string_agg('''' || replace(replace(lexeme, '\\', '\\\\'), '''', '''''') || '''', ' | ')::tsquery AS any_word
      FROM unnest(to_tsvector('english', ${query}))`;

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
  // The corpus is counted once and the table joined again only for the best few, both said out
  // loud: right after a big import Postgres hasn't counted the new rows, and plans for a few.
  const matching = SqlSchema.findAll({
    Request: Schema.Struct({ ...PersonRequest, query: Schema.String }),
    Result: NoteRow,
    execute: ({ query, ...person }) => sql`
      WITH q AS MATERIALIZED (${wordsOf(query)}
      ), corpus AS MATERIALIZED (
        SELECT count(*)::float8 AS notes, COALESCE(NULLIF(avg(n.len), 0), 1) AS len
        FROM brain.notes n WHERE ${readable(person)}
      ), hits AS (
        SELECT n.id, n.changed_at, n.len, brain.word_weight(w.weights) AS weight,
          count(*) OVER (PARTITION BY w.lexeme)::float8 AS holding
        FROM q, brain.notes n, unnest(n.doc) AS w
        WHERE ${readable(person)} AND n.doc @@ q.any_word AND w.lexeme = ANY(q.words)
      ), best AS MATERIALIZED (
        SELECT hits.id, sum(ln(1 + (corpus.notes - holding + 0.5) / (holding + 0.5))
          * weight * 2.2 / (weight + 1.2 * (0.25 + 0.75 * hits.len / corpus.len))) AS score
        FROM hits CROSS JOIN corpus GROUP BY hits.id, hits.changed_at
        ORDER BY score DESC, hits.changed_at DESC, hits.id LIMIT ${FOUND_MAX}
      )
      SELECT ${noteColumns} FROM best JOIN brain.notes n USING (id) ${noteJoins}
      ORDER BY best.score DESC, n.changed_at DESC, n.id`
  });

  const allNotes = SqlSchema.findAll({
    Request: Schema.Struct(PersonRequest),
    Result: NoteRow,
    execute: (person) => sql`
      SELECT ${noteColumns} FROM brain.notes n ${noteJoins} WHERE ${readable(person)}
      ORDER BY array_position(ARRAY['company', 'team', 'personal'], n.audience), lower(t.name),
        lower(n.title), n.id`
  });
  const countNotes = SqlSchema.findAll({
    Request: Schema.Struct(PersonRequest),
    Result: Schema.Struct({ notes: Schema.Int }),
    execute: (person) =>
      sql`SELECT count(*)::int AS notes FROM brain.notes n WHERE ${readable(person)}`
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
    Result: Schema.Struct({ id: Schema.String, name: Schema.String }),
    execute: ({ userId, companyId }) => sql`
      SELECT t.id, t.name FROM company_team_members m
      JOIN users u ON u.id = m.user_id AND u.deactivated_at IS NULL
      JOIN company_teams t ON t.id = m.team_id
      WHERE m.company_id = ${companyId} AND m.user_id = ${userId}
      ORDER BY lower(t.name)`
  });

  /** A note whoever asks; only for one this call has just written. */
  const rowById = SqlSchema.findAll({
    Request: Schema.String,
    Result: NoteRow,
    execute: (id) => sql`
      SELECT ${noteColumns} FROM brain.notes n ${noteJoins} WHERE n.id = ${id}`
  });
  const creatorOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String, name: Schema.String }),
    execute: (id) => sql`
      SELECT u.id, u.name FROM brain.notes n JOIN users u ON u.id = n.created_by WHERE n.id = ${id}`
  });

  // The person's own doings, and others' to notes the person created. Of a removed note only its
  // creator and whoever removed it hear at all. A version's words count for the query, and later for the answer, only where they may see that version: they can read
  // it now, or they wrote it. So a query can't probe a note for words they aren't shown.
  const seen = (row: "n" | "p", person: Person) =>
    row === "n"
      ? sql`(n.changed_by = ${person.userId} OR (${admits("n", person)}))`
      : sql`(p.written_by = ${person.userId} OR (${admits("p", person)}))`;
  // They hear of what they did themselves, and on a note they created of what others did: that it
  // was removed, brought back or moved with its team always, which they can still act on, and of
  // other changes to what they can read now.
  const heard = (person: Person) => sql`(p.by_user = ${person.userId}
    OR (n.created_by = ${person.userId} AND (p.did <> 'changed' OR (${admits("p", person)}))))`;
  const Since = { ...PersonRequest, since: Schema.Number };
  const touched = SqlSchema.findAll({
    Request: Schema.Struct({ ...Since, query: Schema.String, id: Schema.NullOr(Schema.String) }),
    Result: TouchedRow,
    execute: ({ query, id, since, ...person }) => sql`
      WITH q AS MATERIALIZED (${wordsOf(query)}), latest AS (
        SELECT n.id, greatest(CASE WHEN ${admits("n", person)} THEN n.changed_at END,
          (SELECT max(p.at) FROM brain.past p WHERE p.note_id = n.id AND ${heard(person)})) AS at
        FROM brain.notes n
        WHERE ${theirs(person)} AND (${id}::text IS NULL OR n.id = ${id})
          AND (n.removed_at IS NULL OR n.removed_at > to_timestamp(${since}))
          AND (n.created_by = ${person.userId}
            OR (n.removed_at IS NOT NULL AND n.changed_by = ${person.userId})
            OR (n.removed_at IS NULL AND ${admits("n", person)} AND EXISTS (
              SELECT 1 FROM brain.past p
              WHERE p.note_id = n.id AND p.by_user = ${person.userId} AND p.did <> 'moved'
                AND p.at > to_timestamp(${since}))))
      )
      SELECT ${noteColumns}, ${seen("n", person)} AS seen,
        (n.removed_at IS NOT NULL OR (${admits("n", person)})) AS known,
        n.removed_at IS NOT NULL AS removed
      FROM latest JOIN brain.notes n USING (id) ${noteJoins} CROSS JOIN q
      WHERE latest.at > to_timestamp(${since})
        AND (q.any_word IS NULL
          OR (n.doc @@ q.any_word AND ${seen("n", person)})
          OR EXISTS (SELECT 1 FROM brain.past p WHERE p.note_id = n.id
            AND p.at > to_timestamp(${since}) AND ${seen("p", person)}
            AND to_tsvector('english', p.title || ' ' || p.body) @@ q.any_word))
      ORDER BY latest.at DESC, n.id LIMIT ${MINE_MAX}`
  });
  const pastOf = SqlSchema.findAll({
    Request: Schema.Struct({ ...Since, ids: Schema.Array(Schema.String) }),
    Result: PastRow,
    execute: ({ ids, since, ...person }) => sql`
      SELECT p.note_id AS "noteId", p.version, p.title, p.body, p.audience, p.team_id AS "teamId",
        p.team_name AS "teamName", p.seen, p.heard, p.did, b.name AS by, p.agent, p.at
      FROM brain.notes n CROSS JOIN LATERAL (
        SELECT * FROM (
          SELECT p.*, ${seen("p", person)} AS seen, ${heard(person)} AS heard,
            lag(${heard(person)}) OVER (ORDER BY p.version) AS follows,
            count(*) FILTER (WHERE ${heard(person)}) OVER (ORDER BY p.version DESC) AS newer
          FROM brain.past p WHERE p.note_id = n.id AND p.at > to_timestamp(${since})
        ) p
        -- The newest they hear of, the version each made, and, to name it by, what they wrote.
        WHERE p.newer <= ${CHANGES_MAX}
          AND (p.heard OR p.follows OR (p.seen AND n.created_by = ${person.userId}))
      ) p JOIN users b ON b.id = p.by_user
      WHERE n.id = ANY(${ids}::text[])
      ORDER BY p.note_id, p.version`
  });

  /**
   * For each of these keys that a note the person can read holds: whether one holds it that
   * everyone in `audience` can read, and the newest that doesn't reach them all. A narrower
   * note the person changed in the last hour isn't counted: they just said what is in it.
   */
  const holding = SqlSchema.findAll({
    Request: Schema.Struct({
      ...PersonRequest,
      keys: Schema.Array(Schema.String),
      except: Schema.String,
      kind: Schema.String,
      teamId: Schema.NullOr(Schema.String),
      justSaid: Schema.Number
    }),
    Result: Schema.Struct({
      key: Schema.String,
      covered: Schema.Boolean,
      title: Schema.NullOr(Schema.String),
      audience: Schema.NullOr(Schema.String)
    }),
    execute: ({ keys, except, kind, teamId, justSaid, ...person }) => sql`
      WITH held AS (
        SELECT k.key, n.title, n.changed_at, n.audience = 'company'
            OR (${kind}::text = 'team' AND n.team_id = ${teamId}) IS TRUE AS covers,
          CASE n.audience WHEN 'team' THEN 'team:' || t.name ELSE n.audience END AS audience,
          n.changed_by = ${person.userId} AND n.changed_at > to_timestamp(${justSaid}) AS said
        FROM brain.notes n LEFT JOIN company_teams t ON t.id = n.team_id,
          unnest(n.figures || n.id) AS k(key)
        WHERE ${readable(person)} AND n.id <> ${except}
          AND (n.figures && ${keys}::text[] OR n.id = ANY(${keys}::text[]))
          AND k.key = ANY(${keys}::text[])
      )
      SELECT key, bool_or(covers) AS covered,
        (array_agg(title ORDER BY changed_at DESC) FILTER (WHERE NOT covers AND NOT said))[1] AS title,
        (array_agg(audience ORDER BY changed_at DESC) FILTER (WHERE NOT covers AND NOT said))[1] AS audience
      FROM held GROUP BY key`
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
            isSqlError(error) &&
            (error.reason._tag === "StatementTimeoutError" ||
              error.reason._tag === "DeadlockError"),
          (cause) => Effect.fail(new BrainBusy({ seconds: STATEMENT_SECONDS, cause }))
        )
      );

  /** A save to a team that was deleted while it waited: that is no audience any more. */
  const orTeamGone =
    (person: Person, audience: string) =>
    <A, E>(save: Effect.Effect<A, E | SqlError>) =>
      save.pipe(
        Effect.catchIf(
          (error): error is SqlError =>
            isSqlError(error) && error.reason._tag === "ConstraintError",
          () =>
            teamNames(person).pipe(
              Effect.catchTags(dieOnSchemaError),
              Effect.flatMap((teams) =>
                Effect.fail(
                  new AudienceRefused({ audience, teams: teams.map((team) => team.name) })
                )
              )
            )
        )
      );

  const search = Effect.fn("Brain.search")(function* ({
    person,
    query
  }: {
    readonly person: Person;
    readonly query: string;
  }) {
    const words = asWords(query);
    return yield* bounded(
      Effect.gen(function* () {
        const teams = (yield* teamNames(person)).map((team) => team.name);
        if (isNoteId(words))
          return {
            notes: (yield* noteById({ ...person, id: words })).map(noteOf),
            yours: [],
            teams
          };
        const notes = yield* matching({ ...person, query: words });
        const yours = yield* ownNotes({ ...person, except: notes.map((note) => note.id) });
        return { notes: notes.map(noteOf), yours: yours.map(noteOf), teams };
      }).pipe(Effect.catchTags(dieOnSchemaError))
    ).pipe(Effect.tap((found) => WideEvents.enrich({ brainFound: found.notes.length })));
  });

  const count = Effect.fn("Brain.count")(function* (person: Person) {
    const [row] = yield* countNotes(person).pipe(Effect.catchTags(dieOnSchemaError));
    return row?.notes ?? 0;
  });
  const all = Effect.fn("Brain.all")((person: Person) =>
    bounded(allNotes(person).pipe(Effect.catchTags(dieOnSchemaError))).pipe(
      Effect.map((rows) => rows.map(noteOf))
    )
  );

  /** Spends one of the person's saves a minute, or of their removals and moves an hour. */
  const spend = Effect.fn("Brain.spend")(function* (
    by: Saver,
    limitId: SaveLimited["limitId"],
    window: "1 minute" | "1 hour"
  ) {
    const limit = yield* operating
      .get({ companyId: by.companyId, limitId })
      .pipe(Effect.catchTags({ InvalidLimit: Effect.die, CompanyNotFound: Effect.die }));
    const attempt = yield* limits.consume({
      key: `${limitId}:${by.userId}`,
      limit: limit.value,
      window
    });
    if (attempt.allowed) return;
    yield* WideEvents.enrich({
      limitId: attempt.reason === "capacity" ? "rate.trackedKeys" : limitId
    });
    return yield* new SaveLimited({
      limitId,
      limit: limit.value,
      reason: attempt.reason,
      retryAfterSeconds: attempt.retryAfterSeconds
    });
  });
  const spendSave = (by: Saver) => spend(by, "brain.saves.perMinute", "1 minute");
  const spendRemoval = (by: Saver) => spend(by, "brain.removals.perHour", "1 hour");

  /** The audience a save names, as its two columns, if the person may save to it. */
  const audienceFor = Effect.fn("Brain.audienceFor")(function* (person: Person, audience: string) {
    if (audience === "company" || audience === "personal")
      return { kind: audience, teamId: null } as const;
    const teams = yield* teamNames(person);
    const name = audience.startsWith("team:") ? audience.slice(5).trim().toLowerCase() : null;
    const team = teams.find((each) => each.name.toLowerCase() === name);
    if (team === undefined)
      return yield* new AudienceRefused({ audience, teams: teams.map((each) => each.name) });
    return { kind: "team", teamId: team.id } as const;
  });

  /** A note's title and text as they are kept, or why they can't be. */
  const kept = Effect.fn("Brain.kept")(function* (note: {
    readonly title: string;
    readonly text: string;
  }) {
    const title = Words.clean(note.title).replace(/\s+/gu, " ").trim();
    const text = Words.clean(note.text).trim();
    for (const [field, value, maximum] of [
      ["title", title, TITLE_MAX],
      ["text", text, TEXT_MAX]
    ] as const) {
      const length = Words.lengthOf(value);
      if (length === 0 || length > maximum)
        return yield* new InvalidNote({ field, length, maximum });
    }
    const secrets = Secrets.scan({ title, text });
    if (secrets.length > 0) return yield* new ContainsSecret({ secrets });
    return { title, text };
  });

  /** Refuses one more note at a company that keeps all it may; some saved at once can pass it. */
  const roomFor = Effect.fn("Brain.roomFor")(function* ({ companyId }: Person) {
    const limit = yield* operating
      .get({ companyId, limitId: "brain.notes" })
      .pipe(Effect.catchTags({ InvalidLimit: Effect.die, CompanyNotFound: Effect.die }));
    const [kept] = yield* sql<{ readonly notes: number }>`
      SELECT count(*)::int AS notes FROM brain.notes
      WHERE company_id = ${companyId} AND removed_at IS NULL`;
    if ((kept?.notes ?? 0) >= limit.value) return yield* new BrainFull({ limit: limit.value });
  });

  /**
   * Refuses a save for more than one person that carries a figure only narrower notes hold. Of a
   * note that stays with the same people, only what the change adds is asked about.
   */
  const guard = Effect.fn("Brain.guard")(function* (
    by: Saver,
    save: {
      readonly id: string;
      readonly text: string;
      readonly audience: { readonly kind: Audience["kind"]; readonly teamId: string | null };
      readonly alreadyThere?: string;
    }
  ) {
    if (save.audience.kind === "personal") return;
    const there = Figures.keptFigures(save.alreadyThere ?? "");
    const added = Figures.figuresOf(save.text).filter(
      (figure) => !figure.same.some((key) => there.includes(key))
    );
    if (added.length === 0) return;
    const held = yield* holding({
      userId: by.userId,
      companyId: by.companyId,
      keys: [...new Set(added.flatMap((figure) => figure.same))],
      except: save.id,
      kind: save.audience.kind,
      teamId: save.audience.teamId,
      justSaid: ((yield* Clock.currentTimeMillis) - JUST_SAID_MS) / 1_000
    });
    const narrower = added.flatMap(({ written, same }) => {
      const rows = held.filter((row) => same.includes(row.key));
      if (rows.some((row) => row.covered)) return [];
      const holder = rows.find((row) => row.title !== null);
      return holder === undefined
        ? []
        : [{ written, title: holder.title ?? "", audience: holder.audience ?? "" }];
    });
    if (narrower.length > 0) return yield* new NarrowerFigures({ figures: narrower });
  });

  /** The note as it is now, for an answer after a write in the same transaction. */
  const saved = Effect.fn("Brain.saved")(function* (id: string) {
    const [row] = yield* rowById(id);
    return row === undefined ? yield* Effect.die(`Note ${id} is gone.`) : noteOf(row);
  });

  /** The note the caller saw, held until its change commits, or why it can't be changed. */
  const seenAt = Effect.fn("Brain.seenAt")(function* (
    person: Person,
    id: string,
    version: number | undefined
  ) {
    if (!isNoteId(id)) return yield* new NoteNotFound({ id, removed: false });
    // Locked first and read after, so a change that was waited for is the one read.
    yield* sql`SELECT id FROM brain.notes WHERE id = ${id} AND company_id = ${person.companyId}
      FOR UPDATE`;
    const [row] = yield* noteById({ ...person, id });
    if (row === undefined) return yield* new NoteNotFound({ id, removed: false });
    if (row.version !== version)
      return yield* new NoteMoved({
        id,
        sent: version ?? null,
        version: row.version,
        title: row.title,
        text: row.body
      });
    return noteOf(row);
  });

  /** Keeps the note as it stands now beside what is about to be done to it. */
  const keepPast = (
    id: string,
    did: Change["did"],
    by: { readonly userId: string; readonly agent: string | null },
    now: number
  ) => sql`
    INSERT INTO brain.past (note_id, version, audience, team_id, team_name, title, body, written_by,
      did, by_user, agent, at)
    SELECT n.id, n.version, n.audience, n.team_id, t.name, n.title, n.body, n.changed_by,
      ${did}, ${by.userId}, ${by.agent}, to_timestamp(${now / 1_000})
    FROM brain.notes n LEFT JOIN company_teams t ON t.id = n.team_id WHERE n.id = ${id}`;

  const add = Effect.fn("Brain.add")(function* (input: Parameters<Brain["Service"]["add"]>[0]) {
    const { by } = input;
    const { title, text } = yield* kept(input);
    const id = yield* cryptography.internalId("note");
    const note = yield* bounded(
      Effect.gen(function* () {
        const audience = yield* audienceFor(by, input.audience);
        yield* guard(by, { id, text: `${title}\n${text}`, audience });
        yield* spendSave(by);
        yield* roomFor(by);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO brain.notes (id, company_id, audience, team_id, title, body, figures,
            created_by, changed_by, changed_at)
          VALUES (${id}, ${by.companyId}, ${audience.kind}, ${audience.teamId}, ${title}, ${text},
            ${Figures.keptFigures(`${title}\n${text}`)}::text[], ${by.userId}, ${by.userId},
            to_timestamp(${now / 1_000}))`;
        return yield* saved(id);
      }).pipe(Effect.catchTags(dieOnSchemaError))
    ).pipe(orTeamGone(by, input.audience));
    yield* WideEvents.enrich({
      brainNoteId: id,
      brainDid: "saved",
      brainAudience: note.audience.kind
    });
    return note;
  });

  const change = Effect.fn("Brain.change")(function* (
    input: Parameters<Brain["Service"]["change"]>[0]
  ) {
    const { by, id } = input;
    const changed = yield* bounded(
      Effect.gen(function* () {
        const before = yield* seenAt(by, id, input.version);
        const edited = Words.edit(
          before.body,
          (input.edits ?? []).map((edit) => ({
            old: Words.clean(edit.old ?? ""),
            new: Words.clean(edit.new)
          }))
        );
        if (!("text" in edited))
          return yield* new WordsNotFound({ id, ...edited, text: before.body });
        const { title, text } = yield* kept({
          title: input.title ?? before.title,
          text: edited.text
        });
        const audience =
          input.audience === undefined
            ? {
                kind: before.audience.kind,
                teamId: before.audience.kind === "team" ? before.audience.id : null
              }
            : yield* audienceFor(by, input.audience);
        const moves =
          audience.kind !== before.audience.kind ||
          (before.audience.kind === "team" && audience.teamId !== before.audience.id);
        if (!moves && title === before.title && text === before.body)
          return { before, after: before };
        if (moves && audience.kind === "personal") {
          const [creator] = yield* creatorOf(id);
          if (creator !== undefined && creator.id !== by.userId)
            return yield* new NotCreator({ id, creator: creator.name });
        }
        // Sharing a note wider shows all of it to someone new; otherwise only what is added is.
        const wider = moves && before.audience.kind !== "company";
        yield* guard(by, {
          id,
          text: `${title}\n${text}`,
          audience,
          ...(wider ? {} : { alreadyThere: `${before.title}\n${before.body}` })
        });
        yield* spendSave(by);
        if (moves) yield* spendRemoval(by);
        const now = yield* Clock.currentTimeMillis;
        yield* keepPast(id, "changed", by, now);
        yield* sql`
          UPDATE brain.notes SET title = ${title}, body = ${text},
            figures = ${Figures.keptFigures(`${title}\n${text}`)}::text[], audience = ${audience.kind},
            team_id = ${audience.teamId}, version = version + 1, changed_by = ${by.userId},
            changed_at = to_timestamp(${now / 1_000})
          WHERE id = ${id}`;
        return { before, after: yield* saved(id) };
      }).pipe(Effect.catchTags(dieOnSchemaError))
    ).pipe(orTeamGone(by, input.audience ?? ""));
    yield* WideEvents.enrich({
      brainNoteId: id,
      brainDid: "changed",
      brainAudience: changed.after.audience.kind,
      brainAudienceWas: changed.before.audience.kind
    });
    return changed.after;
  });

  /** Sets or clears a note's removal, keeping its past. */
  /**
   * Whoever changed a note last could read it, which is why its words may show to them later. So
   * someone bringing back a note they can't read (`blind`) isn't named as having changed it.
   */
  const setRemoved = (id: string, by: Saver, removed: boolean, blind = false) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* keepPast(id, removed ? "removed" : "brought back", by, now);
      yield* sql`
        UPDATE brain.notes SET removed_at = ${removed ? sql`to_timestamp(${now / 1_000})` : null},
          version = version + 1
          ${blind ? sql`` : sql`, changed_by = ${by.userId}, changed_at = to_timestamp(${now / 1_000})`}
        WHERE id = ${id}`;
      return yield* saved(id);
    });

  const remove = Effect.fn("Brain.remove")(function* ({
    by,
    id,
    version
  }: Parameters<Brain["Service"]["remove"]>[0]) {
    const note = yield* bounded(
      Effect.gen(function* () {
        yield* seenAt(by, id, version);
        yield* spendSave(by);
        yield* spendRemoval(by);
        return yield* setRemoved(id, by, true);
      }).pipe(Effect.catchTags(dieOnSchemaError))
    );
    yield* WideEvents.enrich({
      brainNoteId: id,
      brainDid: "removed",
      brainAudience: note.audience.kind
    });
    return note;
  });

  const bringBack = Effect.fn("Brain.bringBack")(function* ({
    by,
    id,
    version
  }: Parameters<Brain["Service"]["bringBack"]>[0]) {
    const back = yield* bounded(
      Effect.gen(function* () {
        const gone = new NoteNotFound({ id, removed: true });
        if (!isNoteId(id)) return yield* gone;
        const cutoff = (yield* Clock.currentTimeMillis) - KEPT_MS;
        // While a note is removed, whoever changed it last is who removed it: a move with its
        // team leaves that be.
        const [removed] = yield* sql<{ readonly version: number; readonly readable: boolean }>`
          SELECT n.version, (${admits("n", by)}) AS readable FROM brain.notes n
          WHERE n.id = ${id} AND ${theirs(by)} AND n.removed_at > to_timestamp(${cutoff / 1_000})
            AND ${by.userId} IN (n.created_by, n.changed_by)
          FOR UPDATE OF n`;
        if (removed === undefined) return yield* gone;
        if (version !== removed.version) {
          const now = removed.readable ? yield* saved(id) : null;
          return yield* new NoteMoved({
            id,
            sent: version ?? null,
            version: removed.version,
            title: now?.title ?? null,
            text: now?.body ?? null
          });
        }
        yield* spendSave(by);
        yield* roomFor(by);
        const note = yield* setRemoved(id, by, false, !removed.readable);
        const { audience } = note;
        return { id, version: note.version, audience, note: removed.readable ? note : null };
      }).pipe(Effect.catchTags(dieOnSchemaError))
    );
    yield* WideEvents.enrich({
      brainNoteId: id,
      brainDid: "brought back",
      brainAudience: back.audience.kind
    });
    return back;
  });

  const mine = Effect.fn("Brain.mine")(function* ({
    person,
    query
  }: Parameters<Brain["Service"]["mine"]>[0]) {
    const words = asWords(query ?? "");
    const id = isNoteId(words) ? words : null;
    const since = ((yield* Clock.currentTimeMillis) - KEPT_MS) / 1_000;
    return yield* bounded(
      Effect.gen(function* () {
        const rows = yield* touched({ ...person, query: id === null ? words : "", id, since });
        const past = yield* pastOf({ ...person, ids: rows.map((row) => row.id), since });
        return rows.flatMap(
          (row) =>
            touchedOf(
              row,
              past.filter((each) => each.noteId === row.id)
            ) ?? []
        );
      }).pipe(Effect.catchTags(dieOnSchemaError))
    );
  });

  const clearExpired = Effect.fn("Brain.team.clearExpired")(function* ({
    companyId,
    teamId
  }: TeamRef) {
    const cutoff = (yield* Clock.currentTimeMillis) - KEPT_MS;
    yield* sql`DELETE FROM brain.notes WHERE company_id = ${companyId} AND team_id = ${teamId}
      AND removed_at <= to_timestamp(${cutoff / 1_000})`;
  });
  const hasNotes = Effect.fn("Brain.team.hasNotes")(function* ({ companyId, teamId }: TeamRef) {
    const cutoff = (yield* Clock.currentTimeMillis) - KEPT_MS;
    const rows = yield* sql`SELECT 1 FROM brain.notes
      WHERE company_id = ${companyId} AND team_id = ${teamId}
        AND (removed_at IS NULL OR removed_at > to_timestamp(${cutoff / 1_000})) LIMIT 1`;
    return rows.length > 0;
  });
  // Who last wrote each note, and when, stays theirs: the admin moved it without reading it.
  const moveNotes = Effect.fn("Brain.team.moveNotes")(
    ({ companyId, teamId, to, by }: TeamRef & { readonly to: string; readonly by: string }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          // One statement reads the notes for their past before the next one moves them.
          const moved = yield* sql<{ readonly noteId: string }>`
            WITH notes AS (
              SELECT * FROM brain.notes WHERE company_id = ${companyId} AND team_id = ${teamId}
              ORDER BY id FOR UPDATE
            )
            INSERT INTO brain.past (note_id, version, audience, team_id, team_name, title, body,
              written_by, did, by_user, at)
            SELECT n.id, n.version, n.audience, n.team_id, t.name, n.title, n.body, n.changed_by,
              'moved', ${by}, to_timestamp(${now / 1_000})
            FROM notes n JOIN company_teams t ON t.id = n.team_id
            RETURNING note_id AS "noteId"`;
          yield* sql`UPDATE brain.notes SET team_id = ${to}, version = version + 1
            WHERE id = ANY(${moved.map((note) => note.noteId)}::text[])`;
        })
      )
  );
  const deleteNotes = Effect.fn("Brain.team.deleteNotes")(({ companyId, teamId }: TeamRef) =>
    Effect.asVoid(
      sql`DELETE FROM brain.notes WHERE company_id = ${companyId} AND team_id = ${teamId}`
    )
  );

  const sweep = Effect.gen(function* () {
    const cutoff = ((yield* Clock.currentTimeMillis) - KEPT_MS) / 1_000;
    yield* sql`DELETE FROM brain.notes WHERE removed_at <= to_timestamp(${cutoff})`;
    yield* sql`DELETE FROM brain.past WHERE at <= to_timestamp(${cutoff})`;
  }).pipe(Effect.withSpan("Brain.sweep"));

  return Brain.of({
    search,
    count,
    all,
    mine,
    add,
    change,
    remove,
    bringBack,
    team: { clearExpired, hasNotes, moveNotes, deleteNotes },
    sweep
  });
});

export const layer = Layer.effect(Brain, make);
