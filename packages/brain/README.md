# @patchy/brain

What a company's agents remember for it. The words are in [`GLOSSARY.md`](./GLOSSARY.md).

- `Brain` — the one service, over the `brain` schema in the platform database ([ADR-0009](../../docs/adr/ADR-0009-one-postgres-database-per-company.md)).
- `migrations` — `0054_brain`: `brain.notes`, and `brain.past` for what each change replaced. The company's switch is Companies' (`Companies.brain`, `Companies.setBrain`).

An adapter authenticates the person, checks that the company's Brain is on, and calls the service with a `Brain.Person`. Who can read a note is the service's one rule, `readable` in `src/Brain.ts`; every statement that reads notes starts from it.

## Search

`search({ person, query })` answers at most `FOUND_MAX` (8) notes holding any of the query's words, best first, with up to `YOURS_MAX` (10) of the person's own newest notes and the names of their teams. A note's id as the query answers that note alone.

Ranking is BM25 in plain SQL, with no extension, index service or model: Postgres's `english` words, a title's counting five times, and every statistic counted over only the notes the person can read. So a note they can't read changes nothing in their results, not even their order.

Each statement stops after two seconds and answers `BrainBusy`. Over 10,000 notes of 600 characters on a developer's machine a search takes 0.04 s for a rare word, 0.2 s for words in a quarter of the notes, and 0.7 s when nearly every note holds one. Unpacking each matching note's words is the cost; if a company outgrows that, store a row per note and word and join on it.
