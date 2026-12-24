/**
 * Who can read a note, and what a search answers them. Notes are put in the table directly, so
 * these hold however a note came to be there.
 */
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Testing from "@patchy/sql/testing";
import * as Brain from "./Brain.js";

const layer = Brain.layer.pipe(Layer.provideMerge(Testing.layer()));

/** A company whose people are on the teams they name; `left` is deactivated and still recorded on theirs. */
const company = Effect.fn("company")(function* (
  handle: string,
  people: Readonly<Record<string, ReadonlyArray<string>>>,
  left: ReadonlyArray<string> = []
) {
  const sql = yield* SqlClient.SqlClient;
  const companyId = `cmp_${handle}`;
  yield* sql`INSERT INTO companies (id, handle, name) VALUES (${companyId}, ${handle}, ${handle})`;
  for (const team of new Set(Object.values(people).flat()))
    yield* sql`INSERT INTO company_teams (id, company_id, name)
      VALUES (${`team_${handle}_${team}`}, ${companyId}, ${team})`;
  for (const [key, teams] of Object.entries(people)) {
    const userId = `usr_${handle}_${key}`;
    yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role, deactivated_at)
      VALUES (${userId}, ${`clerk_${userId}`}, ${companyId}, ${`${key}@${handle}.example`}, ${key},
        'member', ${left.includes(key) ? new Date(0) : null})`;
    for (const team of teams)
      yield* sql`INSERT INTO company_team_members (company_id, team_id, user_id)
        VALUES (${companyId}, ${`team_${handle}_${team}`}, ${userId})`;
  }
  return (key: string): Brain.Person => ({ userId: `usr_${handle}_${key}`, companyId });
});

let noted = 0;
/** A note by `by` for `company`, `personal` or a team of theirs by name; answers its id. */
const note = Effect.fn("note")(function* (
  by: Brain.Person,
  audience: string,
  title: string,
  body: string,
  removed = false
) {
  const sql = yield* SqlClient.SqlClient;
  const id = `note_${String(++noted).padStart(24, "0")}`;
  const kind = audience === "company" || audience === "personal" ? audience : "team";
  yield* sql`INSERT INTO brain.notes
      (id, company_id, audience, team_id, title, body, created_by, changed_by, changed_at, removed_at)
    VALUES (${id}, ${by.companyId}, ${kind},
      ${kind === "team" ? by.companyId.replace("cmp_", "team_") + `_${audience}` : null},
      ${title}, ${body}, ${by.userId}, ${by.userId}, to_timestamp(${noted}),
      ${removed ? new Date(0) : null})`;
  return id;
});

const search = (person: Brain.Person, query: string) =>
  Brain.Brain.use((brain) => brain.search({ person, query }));
const titles = (found: Brain.Found) => found.notes.map((each) => each.title);

it.layer(layer)("searching company knowledge", (it) => {
  it.effect("each person finds the notes written for them, by words or by id, and no others", () =>
    Effect.gen(function* () {
      const acme = yield* company(
        "acme",
        { ada: ["Sales"], ben: ["Support"], cat: [], dee: ["Sales"] },
        ["dee"]
      );
      const other = yield* company("other", { eve: ["Sales"] });
      const notes = {
        company: yield* note(acme("ada"), "company", "Kettle for all", "Tea at four."),
        sales: yield* note(acme("ada"), "Sales", "Kettle for Sales", "Tea at five."),
        support: yield* note(acme("ben"), "Support", "Kettle for Support", "Tea at six."),
        ada: yield* note(acme("ada"), "personal", "Kettle for Ada", "No sugar."),
        ben: yield* note(acme("ben"), "personal", "Kettle for Ben", "Two sugars."),
        dee: yield* note(acme("dee"), "personal", "Kettle for Dee", "Milk."),
        removed: yield* note(acme("ada"), "company", "Kettle removed", "Gone.", true),
        elsewhere: yield* note(other("eve"), "company", "Kettle elsewhere", "Not Acme's.")
      };
      type Key = keyof typeof notes;
      const table: ReadonlyArray<readonly [Brain.Person, ReadonlyArray<Key>]> = [
        [acme("ada"), ["company", "sales", "ada"]],
        [acme("ben"), ["company", "support", "ben"]],
        [acme("cat"), ["company"]],
        [acme("dee"), []],
        [other("eve"), ["elsewhere"]],
        // Someone else's user id with this company's, as no adapter hands over, reads nothing.
        [{ userId: other("eve").userId, companyId: acme("ada").companyId }, []]
      ];
      for (const [person, readable] of table) {
        const found = yield* search(person, "kettle");
        assert.sameMembers(
          found.notes.map((each) => each.id),
          readable.map((key) => notes[key])
        );
        for (const [key, id] of Object.entries(notes))
          assert.deepStrictEqual(
            (yield* search(person, ` ${id} `)).notes.map((each) => each.id),
            readable.includes(key as Key) ? [id] : [],
            `${person.userId} asking for ${key}`
          );
      }
    })
  );

  it.effect("notes someone can't read change nothing in what they find", () =>
    Effect.gen(function* () {
      const acme = yield* company("canary", { ada: ["Sales"], ben: ["Support"] });
      const ada = acme("ada");
      // Among these, "parcel" is the rarer word, so the note holding it comes first.
      yield* note(ada, "company", "Dock hours", "The parcel van comes at nine.");
      yield* note(ada, "company", "Desk hours", "The visitor desk opens at nine.");
      yield* note(ada, "Sales", "Badge", "Each visitor gets a badge.");
      yield* note(ada, "Sales", "Lift", "Any visitor may use the lift.");
      const before = yield* search(ada, "parcel visitor hours");
      assert.strictEqual(titles(before)[0], "Dock hours");
      for (let index = 0; index < 30; index++)
        yield* note(
          acme("ben"),
          index % 2 === 0 ? "Support" : "personal",
          `Parcel ${index}`,
          "parcel parcel parcel canary"
        );
      assert.deepStrictEqual(yield* search(ada, "parcel visitor hours"), before);
      assert.deepStrictEqual((yield* search(ada, "canary")).notes, []);
    })
  );

  it.effect("a team's notes follow who is on it now", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const acme = yield* company("moves", { ada: ["Sales"], ben: ["Support"] });
      yield* note(acme("ada"), "Sales", "Discount floor", "Never under 12%.");
      const join = sql`INSERT INTO company_team_members (company_id, team_id, user_id)
        VALUES (${acme("ben").companyId}, 'team_moves_Sales', ${acme("ben").userId})`;
      const leave = sql`DELETE FROM company_team_members
        WHERE team_id = 'team_moves_Sales' AND user_id = ${acme("ben").userId}`;
      assert.deepStrictEqual(titles(yield* search(acme("ben"), "discount")), []);
      yield* join;
      const joined = yield* search(acme("ben"), "discount");
      assert.deepStrictEqual(titles(joined), ["Discount floor"]);
      assert.deepStrictEqual(joined.teams, ["Sales", "Support"]);
      yield* leave;
      assert.deepStrictEqual(titles(yield* search(acme("ben"), "discount")), []);
    })
  );

  it.effect("any word can match, a title's words weigh most, and eight come back whole", () =>
    Effect.gen(function* () {
      const acme = yield* company("rank", { ada: ["Sales"] });
      const ada = acme("ada");
      yield* note(ada, "company", "Lunch", "Someone asked about refunds once.");
      const best = yield* note(ada, "company", "Refunds", "Finance pays them within five days.");
      yield* note(ada, "company", "Parking", "Behind the office.");
      const found = yield* search(ada, "how do we refund or reimburse a customer?");
      assert.deepStrictEqual(titles(found), ["Refunds", "Lunch"]);
      assert.deepStrictEqual(found.notes[0], {
        id: best,
        version: 1,
        title: "Refunds",
        body: "Finance pays them within five days.",
        audience: { kind: "company" },
        changed: { at: found.notes[0]!.changed.at, by: "ada" }
      });
      for (let index = 0; index < 12; index++)
        yield* note(ada, "Sales", `Quote ${index}`, "Quotes last thirty days.");
      const quotes = yield* search(ada, "quotes");
      assert.lengthOf(quotes.notes, Brain.FOUND_MAX);
      assert.deepStrictEqual(quotes.notes[0]!.audience, {
        kind: "team",
        id: "team_rank_Sales",
        name: "Sales"
      });
    })
  );

  it.effect("a person's own notes come along, newest first, unless they were found already", () =>
    Effect.gen(function* () {
      const acme = yield* company("yours", { ada: [], ben: [] });
      yield* note(acme("ben"), "personal", "Ben's tone", "Formal.");
      for (let index = 0; index < 12; index++)
        yield* note(acme("ada"), "personal", `Habit ${index}`, "Short answers.");
      const tone = yield* note(acme("ada"), "personal", "Mail tone", "Warm, no exclamation marks.");
      const found = yield* search(acme("ada"), "tone");
      assert.deepStrictEqual(titles(found), ["Mail tone"]);
      assert.deepStrictEqual(
        found.yours.map((each) => each.title),
        Array.from({ length: Brain.YOURS_MAX }, (_, index) => `Habit ${11 - index}`)
      );
      assert.deepStrictEqual((yield* search(acme("ada"), tone)).yours, []);
      // An id is only ever that note, never words that others share.
      const missing = `note_${"tone".repeat(6)}`;
      assert.deepStrictEqual(yield* search(acme("ada"), missing), {
        notes: [],
        yours: [],
        teams: []
      });
    })
  );

  it.effect("words that are search syntax, or no words at all, are only words", () =>
    Effect.gen(function* () {
      const acme = yield* company("syntax", { ada: [] });
      yield* note(acme("ada"), "company", "Path", "It's in C:\\shared\\o'brien, see /srv/a\\b.");
      for (const query of [
        "",
        "the of and",
        "' | ! & <-> :* () \\",
        "\u0000",
        "\\' OR 1=1 --",
        "a:* & !b"
      ])
        assert.isAtMost((yield* search(acme("ada"), query)).notes.length, 1);
      assert.deepStrictEqual(titles(yield* search(acme("ada"), "o'brien \\ shared\u0000x")), [
        "Path"
      ]);
      assert.deepStrictEqual(titles(yield* search(acme("ada"), "/srv/a\\b")), ["Path"]);
    })
  );

  it.effect("answers right after a big import, before Postgres has counted the new notes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ada = (yield* company("import", { ada: [] }))("ada");
      yield* sql`ALTER TABLE brain.notes SET (autovacuum_enabled = false)`;
      yield* sql`INSERT INTO brain.notes (id, company_id, audience, title, body, created_by, changed_by)
        SELECT 'note_' || lpad('i' || i, 24, '0'), ${ada.companyId}, 'company', 'Visit ' || i,
          'What we saw at the visit.', ${ada.userId}, ${ada.userId}
        FROM generate_series(1, 3000) i`;
      assert.lengthOf((yield* search(ada, "visit")).notes, Brain.FOUND_MAX);
    })
  );

  it.effect("a search that can't finish in time says so and lets go", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const acme = yield* company("busy", { ada: [] });
      const locked = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`LOCK TABLE brain.notes IN ACCESS EXCLUSIVE MODE`;
            yield* Deferred.succeed(locked, undefined);
            yield* Deferred.await(done);
          })
        )
      );
      yield* Deferred.await(locked);
      const refused = yield* Effect.flip(search(acme("ada"), "anything"));
      assert.strictEqual(refused._tag, "BrainBusy");
      yield* Deferred.succeed(done, undefined);
      yield* Fiber.join(holder);
      assert.deepStrictEqual((yield* search(acme("ada"), "anything")).notes, []);
    })
  );
});
