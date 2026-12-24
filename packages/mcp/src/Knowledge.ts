/**
 * `search_company_knowledge` and `save_company_knowledge`: a worker agent finds and keeps what
 * its person's company knows, as that person (docs/product.md › Company Brain). The door calls
 * these only where the company's Brain is on. Who may read and change a note is the Brain's
 * (`@patchy/brain`); this is what an agent sends and is shown.
 *
 * An answer carries what the next call needs, so there is no third tool: a search brings the best
 * notes whole and says who the person can save to, and a refused change brings the note as it is.
 */
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { toolAnswer, toolRefusal } from "@patchy/api";
import type { AgentConnections } from "@patchy/auth";
import { Brain } from "@patchy/brain";
import * as Catalogue from "./Catalogue.js";
import * as Tools from "./Tools.js";

/** The characters of whole notes one search carries; past them a note comes as its first words. */
const WHOLE_CHARS = 3_000;
const STARTS_CHARS = 120;
const YOURS_CHARS = 160;
/**
 * How much `mine` carries, over many notes and when asked for one by its id: the newest changes of
 * a note, the words of each, and about how many characters they all take in the answer.
 */
const MANY = { changes: 5, each: 600, size: 8_000 };
const ONE = { changes: Brain.CHANGES_MAX, each: Brain.TEXT_MAX, size: 60_000 };
const SPENT_CHARS = 80;
/** The longest changed note a save answers whole, so the agent sees what it made. */
const ECHO_CHARS = 1_200;

const SearchArgs = Schema.Struct({
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(Tools.QUERY_CHARS))),
  mine: Schema.optionalKey(Schema.Boolean)
});
const decodeSearch = Schema.decodeUnknownResult(SearchArgs, { onExcessProperty: "error" });
const SaveArgs = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  audience: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.Int),
  edits: Schema.optionalKey(
    Schema.Array(Schema.Struct({ old: Schema.optionalKey(Schema.String), new: Schema.String }))
  ),
  remove: Schema.optionalKey(Schema.Boolean)
});
const decodeSave = Schema.decodeUnknownResult(SaveArgs, { onExcessProperty: "error" });

/** A text cut to its first characters, or whole. */
const cut = (text: string, limit: number) => {
  const characters = [...text];
  return characters.length > limit ? `${characters.slice(0, limit).join("")} …` : text;
};
const starts = (text: string, limit: number) => cut(text.replace(/\s+/gu, " "), limit);
const day = (at: Date) => at.toISOString().slice(0, 10);

/** An audience as a save names it. */
const audienceName = (audience: Brain.Audience) =>
  audience.kind === "team" ? `team:${audience.name}` : audience.kind;

/** Who can read a note, in words. */
const readers = (audience: Brain.Audience, company: string) =>
  audience.kind === "company"
    ? `everyone at ${company}`
    : audience.kind === "team"
      ? `the ${audience.name} team`
      : "only they";

/** What saving for these people means, said where the agent can still put it right. */
const reach = (audience: Brain.Audience, person: string, company: string) =>
  audience.kind === "company"
    ? `Saved for everyone at ${company}.`
    : audience.kind === "personal"
      ? `Saved for ${person} only. Nobody else's agent will know it.`
      : `Saved for the ${audience.name} team only. Anyone else who asks will be told nothing is known. If someone outside ${audience.name} would act on it, send this id with audience company.`;

/** The Brain's refusals as tool results: its own messages, and a code for the event. */
const refuse = (code: string) => (error: { readonly message: string }) =>
  Effect.succeed(toolRefusal({ code, from: "patchy", message: error.message }));
const limited = (error: Brain.SaveLimited) =>
  Effect.succeed(
    toolRefusal({
      code: "rate_limited",
      from: "patchy",
      message: error.message,
      retryAfterSeconds: error.retryAfterSeconds
    })
  );
const busy = {
  BrainBusy: refuse("busy"),
  // As the door's other reads of the platform database do.
  SqlError: Effect.die
};
const refusals = {
  InvalidNote: refuse("invalid_note"),
  ContainsSecret: refuse("contains_secret"),
  AudienceRefused: refuse("invalid_audience"),
  NarrowerFigures: refuse("narrower_figures"),
  NoteNotFound: refuse("not_found"),
  NoteMoved: refuse("note_moved"),
  WordsNotFound: refuse("words_not_found"),
  NotCreator: refuse("not_creator"),
  BrainFull: refuse("limit_exceeded"),
  SaveLimited: limited,
  ...busy
};

/**
 * `mine`'s notes as the agent reads them, newest first, within what one answer carries. Each shows
 * its newest change; once the answer is full, that is all it shows, in a few words.
 */
const latelyOf = (touched: ReadonlyArray<Brain.Touched>, bounds: typeof MANY) => {
  let left = bounds.size;
  return touched.map((note) => {
    const changes = [];
    for (const change of note.changes.slice(0, bounds.changes)) {
      if (left <= 0 && changes.length > 0) break;
      const words = (text: string) => cut(text, left > 0 ? bounds.each : SPENT_CHARS);
      const shown = {
        did: `${change.did} by ${change.by}${change.agent === null ? "" : ` via ${change.agent}`}`,
        when: day(change.at),
        ...(change.was === undefined ? {} : { was: words(change.was) }),
        ...(change.now === undefined ? {} : { now: words(change.now) }),
        ...(change.titleWas === undefined ? {} : { titleWas: change.titleWas }),
        ...(change.audienceWas === undefined
          ? {}
          : { audienceWas: audienceName(change.audienceWas) })
      };
      // As it is sent: a quote or a line break is two characters there.
      left -= JSON.stringify(shown).length;
      changes.push(shown);
    }
    const older = note.changes.length - changes.length;
    return {
      id: note.id,
      version: note.version,
      ...(note.title === null ? {} : { title: note.title }),
      audience: audienceName(note.audience),
      ...(note.removed ? { removed: true } : {}),
      changes:
        changes.length === 0
          ? [{ did: `saved by ${note.changed.by}`, when: day(note.changed.at) }]
          : changes,
      ...(older > 0 ? { olderChanges: older } : {})
    };
  });
};

/**
 * `search_company_knowledge { query?, mine? }`: up to eight notes, best first, as `{ youCanSave,
 * notes, yours? }`. With `mine`, what the person's agents did in 30 days and what others did to
 * notes the person created, as `{ lately, next }`.
 */
export const search = Effect.fn("Knowledge.search")(function* (
  identity: AgentConnections.AgentIdentity,
  args: unknown
) {
  const decoded = decodeSearch(args ?? {});
  if (Result.isFailure(decoded))
    return Catalogue.invalidArgs(
      "search_company_knowledge",
      Catalogue.problemOf(decoded.failure),
      "Send query, mine or both, as tools/list describes them."
    );
  const query = decoded.success.query?.trim() ?? "";
  const brain = yield* Brain.Brain;
  const person: Brain.Person = { userId: identity.user.id, companyId: identity.company.id };
  if (decoded.success.mine === true)
    return yield* brain.mine({ person, ...(query === "" ? {} : { query }) }).pipe(
      Effect.map((touched) =>
        toolAnswer({
          lately: latelyOf(touched, touched.length === 1 && touched[0]?.id === query ? ONE : MANY),
          next: "To put words back, change the note as it is now. To bring back a removed note, send its id, its version and remove: false. Words that end in … come longer with the note's id as query."
        })
      ),
      Effect.catchTags(busy)
    );
  if (query === "")
    return Catalogue.invalidArgs(
      "search_company_knowledge",
      "it has neither query nor mine",
      "Send words to look for as query, or mine: true."
    );
  return yield* brain.search({ person, query }).pipe(
    Effect.map(({ notes, yours, teams }) => {
      let left = WHOLE_CHARS;
      const name = Tools.nameOf(identity.user);
      return toolAnswer({
        youCanSave: `${name} can save to personal (only them), ${teams.map((team) => `team:${team}, `).join("")}or company (everyone at ${identity.company.name}).`,
        notes: notes.map((note, index) => {
          const { id, version, title, body, audience, changed } = note;
          const whole = index === 0 || body.length <= left;
          if (whole) left -= body.length;
          return {
            id,
            version,
            title,
            audience: audienceName(audience),
            changed: `${day(changed.at)} by ${changed.by}`,
            ...(whole ? { text: body } : { starts: starts(body, STARTS_CHARS) })
          };
        }),
        ...(yours.length === 0
          ? {}
          : {
              yours: yours.map(({ id, title, body }) => ({
                id,
                title,
                starts: starts(body, YOURS_CHARS)
              }))
            })
      });
    }),
    Effect.catchTags(busy)
  );
});

/** A note as a call left it, with its text when that is short, so the agent sees what it made. */
const changed = (note: Brain.Note, next: string) =>
  toolAnswer({
    id: note.id,
    version: note.version,
    title: note.title,
    audience: audienceName(note.audience),
    ...(note.body.length <= ECHO_CHARS ? { text: note.body } : {}),
    next
  });

/**
 * `save_company_knowledge`: with no `id`, a new note; with one, a change to it, its removal or
 * its return. Every answer has the note's `id` and `next`, who can read it now.
 */
export const save = Effect.fn("Knowledge.save")(function* (
  identity: AgentConnections.AgentIdentity,
  args: unknown
) {
  const refuseArgs = (problem: string, fix: string) =>
    Catalogue.invalidArgs("save_company_knowledge", problem, `Nothing was saved. ${fix}`);
  const decoded = decodeSave(args ?? {});
  if (Result.isFailure(decoded))
    return refuseArgs(
      Catalogue.problemOf(decoded.failure),
      "Send a new note's title, text and audience, or a note's id with what changes."
    );
  const { id, title, text, audience, version, edits, remove } = decoded.success;
  const brain = yield* Brain.Brain;
  const person = Tools.nameOf(identity.user);
  const company = identity.company.name;
  const by: Brain.Saver = {
    userId: identity.user.id,
    companyId: identity.company.id,
    agent: identity.agentConnection.clientName
  };
  const seen = version === undefined ? {} : { version };
  const changes = title !== undefined || audience !== undefined || (edits ?? []).length > 0;

  return yield* Effect.gen(function* () {
    if (id === undefined) {
      if (version !== undefined || edits !== undefined || remove !== undefined)
        return refuseArgs(
          "version, edits and remove are for a note there is, and it has no id",
          "Send that note's id, or for a new note only title, text and audience."
        );
      if (title === undefined || text === undefined || audience === undefined) {
        const missing = Object.entries({ title, text, audience }).flatMap(([field, value]) =>
          value === undefined ? [field] : []
        );
        return refuseArgs(
          `a new note needs title, text and audience, and ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} missing`,
          "Send all three. To change a note, send its id."
        );
      }
      const note = yield* brain.add({ by, title, text, audience });
      return toolAnswer({
        id: note.id,
        version: note.version,
        audience: audienceName(note.audience),
        next: reach(note.audience, person, company)
      });
    }
    if (text !== undefined)
      return refuseArgs(
        "text is for a new note",
        "To change this one, send edits with only the words that change."
      );
    if (remove !== undefined && changes)
      return refuseArgs(
        "remove goes with id and version alone",
        "Send the change or the removal, one at a time."
      );
    if (remove === true) {
      const { version } = yield* brain.remove({ by, id, ...seen });
      return toolAnswer({
        id,
        version,
        next: `Removed. It can be brought back for ${Brain.KEPT_DAYS} days.`
      });
    }
    if (remove === undefined && !changes)
      return refuseArgs(
        "it names a note and no change",
        "Send what changes: edits, title, audience or remove."
      );
    if (remove === false) {
      const back = yield* brain.bringBack({ by, id, ...seen });
      const who = readers(back.audience, company);
      if (back.note !== null) return changed(back.note, `It is back; ${who} can read it now.`);
      return toolAnswer({
        id,
        version: back.version,
        audience: audienceName(back.audience),
        next: `It is back; ${who} can read it now, and ${person} isn't among them.`
      });
    }
    const note = yield* brain.change({
      by,
      id,
      ...seen,
      ...(title === undefined ? {} : { title }),
      ...(audience === undefined ? {} : { audience }),
      ...(edits === undefined ? {} : { edits })
    });
    return changed(
      note,
      audience === undefined
        ? `Changed; ${readers(note.audience, company)} can read it now.`
        : reach(note.audience, person, company)
    );
  }).pipe(Effect.catchTags(refusals));
});
