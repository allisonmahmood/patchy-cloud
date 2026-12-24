# @patchy/brain

What a company's agents remember for it. The words are in [`GLOSSARY.md`](./GLOSSARY.md).

- `Brain` — the one service, over the `brain` schema in the platform database ([ADR-0009](../../docs/adr/ADR-0009-one-postgres-database-per-company.md)).
- `Download` — `GET /settings/agent-access/notes.md`, every note the signed-in person can read as one Markdown file.
- `migrations` — `0054_brain`: `brain.notes`, and `brain.past` for what each change replaced. The company's switch is Companies' (`Companies.brain`, `Companies.setBrain`).

Patchy MCP's `Knowledge` is its adapter for agents ([the product](../../docs/product.md#company-brain)). An adapter authenticates the person, checks that the company's Brain is on, and calls the service with a `Brain.Person`. Who can read a note is the service's one rule, `readable` in `src/Brain.ts`; every statement that reads notes starts from it.

## Saving

A save takes a `Brain.Saver`: the person and the name of the agent it came through.

| Method      | Input                                            | Who may                            | Fails with                                                                                                                                       |
| ----------- | ------------------------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `add`       | `{ by, title, text, audience }`                  | anyone                             | `InvalidNote`, `ContainsSecret`, `AudienceRefused`, `NarrowerFigures`, `BrainFull`, `SaveLimited`                                                |
| `change`    | `{ by, id, version, title?, edits?, audience? }` | whoever can read it                | `NoteNotFound`, `NoteMoved`, `WordsNotFound`, `NotCreator`, `InvalidNote`, `ContainsSecret`, `AudienceRefused`, `NarrowerFigures`, `SaveLimited` |
| `remove`    | `{ by, id, version }`                            | whoever can read it                | `NoteNotFound`, `NoteMoved`, `SaveLimited`                                                                                                       |
| `bringBack` | `{ by, id, version? }`                           | its creator, or whoever removed it | `NoteNotFound`, `NoteMoved`, `BrainFull`, `SaveLimited`                                                                                          |
| `mine`      | `{ person, query? }`                             | anyone                             | nothing of its own                                                                                                                               |

- An audience is written `company`, `personal` or `team:<name>`, and only one the person is in is accepted.
- An edit is `{ old, new }`: `old` must be in the note exactly once. Without `old`, `new` goes at the end.
- `NoteMoved` and `WordsNotFound` carry the note as it is, so the agent's next call works without another search.
- Hidden characters are stripped and credentials refused (`Secrets` in `@patchy/core`) before anything is stored.
- Bringing a note back is its creator's and its remover's to do even when they can't read it, such as after it moved with a deleted team; the answer's `note` is then null.
- `mine` answers what the person's agents did in 30 days and what others did to notes the person created, with the sentences that differ. A version's words show only to someone who can read it now or who made it. Of a note its creator can't read any more, they hear only that it was removed, brought back or moved with a deleted team, and nothing else done to it changes their answer. Of a removed note only its creator and whoever removed it hear.
- A person saves at most `brain.saves.perMinute` (120) a minute and removes or moves `brain.removals.perHour` (30) an hour, per host replica; a company keeps `brain.notes` (10,000), which an operator can override.
- The request's wide event gains the note's id, what was done, its audience before and after, and how many notes a search found. Never a word of a note or a query.

### The guard

A save for the company or a team is refused (`NarrowerFigures`) when it carries a figure that, of the notes the person can read, only narrower ones hold: notes that not everyone in the save's audience can read. `src/Figures.ts` says what a figure is and reads one figure in the ways people commonly write it, so €40k is 40,000 EUR but never £40k. Each note keeps its own in `figures`.

- A new note, and one shared with more people, is checked whole. Any other change is checked for what it adds.
- The note being shared isn't held against itself, nor is a narrower note the person was the last to change, within the hour and whatever they changed in it, because that is what they just said.
- Only notes the person can read count, so a refusal never tells of one they can't.
- It is a check on carelessness, not a wall: `src/Figures.ts` says which spellings it doesn't read, and it never catches words.

`sweep`, which the server runs hourly, deletes what is past its 30 days. Reads keep the 30 days whether or not it has run.

### When a team is deleted

A team's notes hold it by foreign key, removed ones included, so it can't go before `team.clearExpired`, and `team.moveNotes` or `team.deleteNotes` where `team.hasNotes`, have run in the same transaction. Moving gives them to another team, records the move in each one's past, and shows the admin nothing of them. The Teams page asks which through `TeamsPage.Notes`, and Agent access counts a person's notes through `CompanyPage.ReadableNotes`: Companies can't import this package, so the server provides both.

## Search

`search({ person, query })` answers at most `FOUND_MAX` (8) notes holding any of the query's words, best first, with up to `YOURS_MAX` (10) of the person's own newest notes and the names of their teams. A note's id as the query answers that note alone.

Ranking is BM25 in plain SQL, with no extension, index service or model: Postgres's `english` words, a title's counting five times, and every statistic counted over only the notes the person can read. So a note they can't read changes nothing in their results, not even their order.

Every statement an agent's search or save runs stops after two seconds and answers `BrainBusy`. Over 10,000 notes of 600 characters on a developer's machine a search takes 0.04 s for a rare word, 0.2 s for words in a quarter of the notes, and 0.7 s when nearly every note holds one. Unpacking each matching note's words is the cost; if a company outgrows that, store a row per note and word and join on it.
