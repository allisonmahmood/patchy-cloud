/** What a person's agents may do to a note, what they are refused, and what stays to put it right. */
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { OperatingLimits } from "@patchy/limits";
import * as Brain from "./Brain.js";
import { company, database } from "./test/company.js";

const START = Date.parse("2026-12-24T09:00:00Z");

/** What one person does through an agent of theirs. */
const acting = (brain: Brain.Brain["Service"], person: Brain.Person, agent: string) => {
  const by = { ...person, agent };
  return {
    ...person,
    add: (title: string, text: string, audience: string) =>
      brain.add({ by, title, text, audience }),
    change: (
      note: { readonly id: string; readonly version?: number },
      to: Omit<Parameters<typeof brain.change>[0], "by" | "id" | "version">
    ) => brain.change({ by, ...note, ...to }),
    remove: (note: { readonly id: string; readonly version?: number }) =>
      brain.remove({ by, ...note }),
    bringBack: (note: { readonly id: string; readonly version?: number }) =>
      brain.bringBack({ by, ...note }),
    mine: (query?: string) => brain.mine({ person, ...(query === undefined ? {} : { query }) }),
    read: (id: string) => Effect.map(brain.search({ person, query: id }), (found) => found.notes[0])
  };
};

/** A company, and what each person in it does. */
const people = Effect.fn("people")(function* (
  handle: string,
  teams: Readonly<Record<string, ReadonlyArray<string>>>
) {
  yield* TestClock.setTime(START);
  const who = yield* company(handle, teams);
  const brain = yield* Brain.Brain;
  return (key: string) => acting(brain, who(key), `${key}'s Claude`);
});

/** A note's id and version, as an agent keeps them from an answer. */
const at = ({ id, version }: Pick<Brain.Note, "id" | "version">) => ({ id, version });

const refusal = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

it.layer(database)("keeping company knowledge", (it) => {
  it.effect("saves a note for exactly the people its audience names", () =>
    Effect.gen(function* () {
      const acme = yield* people("save", { ada: ["Sales"], ben: ["Sales"], cat: ["Support"] });
      const [ada, ben, cat] = [acme("ada"), acme("ben"), acme("cat")];
      const all = yield* ada.add(" Office\n hours ", "Nine to five.\r\n", "company");
      assert.deepStrictEqual(all, {
        id: all.id,
        version: 1,
        title: "Office hours",
        body: "Nine to five.",
        audience: { kind: "company" },
        changed: { at: new Date(START), by: "ada" }
      });
      assert.match(all.id, /^note_[a-z0-9]{24}$/u);
      const team = yield* ada.add("Floor", "Never under 12%.", "team:sales");
      const own = yield* ada.add("Tone", "Short mails.", "personal");
      const readers = (id: string) =>
        Effect.map(Effect.all([ada.read(id), ben.read(id), cat.read(id)]), (notes) =>
          notes.map((note) => note !== undefined)
        );
      assert.deepStrictEqual(yield* readers(all.id), [true, true, true]);
      assert.deepStrictEqual(yield* readers(team.id), [true, true, false]);
      assert.deepStrictEqual(yield* readers(own.id), [true, false, false]);

      // A team they aren't on, one that doesn't exist and a word of their own read the same.
      for (const audience of ["team:Support", "team:Nowhere", "everyone", "team:"]) {
        const refused = yield* Effect.flip(ada.add("Floor", "Never under 12%.", audience));
        assert.strictEqual(
          refused.message,
          `Nothing was saved: ${audience} isn't somewhere they can save. It is one of: personal, team:Sales, company.`
        );
      }
    })
  );

  it.effect("refuses a note that is empty, too long or holds a credential, saving nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ada = (yield* people("refuse", { ada: [] }))("ada");
      const key = `ghp_${"a1B2".repeat(9)}`;
      const outcomes = yield* Effect.all(
        [
          ada.add("", "Text.", "company"),
          ada.add("Hidden", "\u200b\u0000 ", "company"),
          ada.add("x".repeat(201), "Text.", "company"),
          ada.add("Long", "é".repeat(4_001), "company"),
          ada.add("Deploys", `Use ${key} to push.`, "company")
        ].map(Effect.flip)
      );
      assert.deepStrictEqual(
        outcomes.map((each) => each._tag),
        ["InvalidNote", "InvalidNote", "InvalidNote", "InvalidNote", "ContainsSecret"]
      );
      assert.notInclude(outcomes.map((each) => each.message).join(" "), key);
      assert.strictEqual((yield* ada.add("Fits", "é".repeat(4_000), "company")).version, 1);
      // Nor can an edit put one there, a half at a time.
      const note = yield* ada.add("Deploys", "The key starts with ghp_X", "company");
      assert.strictEqual(
        yield* refusal(ada.change(at(note), { edits: [{ old: "X", new: "a1B2".repeat(9) }] })),
        "ContainsSecret"
      );
      assert.lengthOf(
        yield* sql`SELECT id FROM brain.notes WHERE company_id = ${ada.companyId} AND version > 0`,
        2
      );
    })
  );

  it.effect("changes only the words named, over the version that was seen", () =>
    Effect.gen(function* () {
      const acme = yield* people("edit", { ada: [], ben: [] });
      const [ada, ben] = [acme("ada"), acme("ben")];
      const first = yield* ada.add("Hotels", "€175 in Germany. €150 in Czechia.", "company");
      yield* TestClock.adjust("1 hour");
      const second = yield* ben.change(at(first), {
        edits: [{ old: "€175", new: "€220" }, { new: "Book early." }]
      });
      assert.deepStrictEqual(second, {
        ...first,
        version: 2,
        body: "€220 in Germany. €150 in Czechia.\n\nBook early.",
        changed: { at: new Date(START + 3_600_000), by: "ben" }
      });

      // The version Ada saw is gone, so the refusal hands her the note as it is.
      const moved = yield* Effect.flip(ada.change(at(first), { title: "Hotel limits" }));
      assert.strictEqual(
        moved.message,
        `Nothing changed: the note is not as you saw it. It is version 2 now, "Hotels":\n${second.body}`
      );
      assert.include(
        (yield* Effect.flip(ada.change({ id: first.id }, { title: "Hotel limits" }))).message,
        "send the version you saw"
      );
      const missing = yield* Effect.flip(
        ada.change(at(second), { edits: [{ old: "€175", new: "€180" }] })
      );
      assert.include(missing.message, second.body);
      const often = yield* Effect.flip(ada.change(at(second), { edits: [{ old: "€", new: "$" }] }));
      assert.include(often.message, `"€" is in the note 2 times`);
      // An edit whose words an earlier one in the call took is told so, not that they aren't there.
      const taken = yield* Effect.flip(
        ada.change(at(second), {
          edits: [
            { old: "Book early.", new: "" },
            { old: "early", new: "soon" }
          ]
        })
      );
      assert.strictEqual(
        taken.message,
        `Nothing changed: "early" is in the note once, but the edits before it in this call take it out. Send those words as one edit.`
      );
      // Asking for what it already says writes nothing.
      assert.deepStrictEqual(
        yield* ada.change(at(second), { title: "Hotels", audience: "company" }),
        second
      );
      assert.strictEqual((yield* ada.change(at(second), { title: "Hotel limits" })).version, 3);
    })
  );

  it.effect("lets one of two changes made at once through, and shows the other what it said", () =>
    Effect.gen(function* () {
      const acme = yield* people("race", { ada: [], ben: [] });
      const note = yield* acme("ada").add("Stock", "Ten left.", "company");
      const results = yield* Effect.all(
        ["ada", "ben"].map((key) =>
          acme(key)
            .change(at(note), { edits: [{ old: "Ten", new: `${key} says nine` }] })
            .pipe(
              Effect.map((each) => each.body),
              Effect.catchTags({ NoteMoved: (moved) => Effect.succeed(moved.text) })
            )
        ),
        { concurrency: 2 }
      );
      assert.strictEqual(results[0], results[1]);
      assert.strictEqual((yield* acme("ada").read(note.id))?.version, 2);
    })
  );

  it.effect("lets anyone who reads a note share it, and only its creator take it back", () =>
    Effect.gen(function* () {
      const acme = yield* people("share", { ada: ["Sales"], ben: ["Sales"], cat: ["Support"] });
      const [ada, ben, cat] = [acme("ada"), acme("ben"), acme("cat")];
      const own = yield* ada.add("Floor", "Never under 12%.", "personal");
      // To the others it isn't there at all, whatever they try.
      const unseen: ReadonlyArray<Effect.Effect<unknown, { readonly _tag: string }>> = [
        cat.change(at(own), { audience: "company" }),
        cat.remove(at(own)),
        cat.bringBack(at(own))
      ];
      for (const attempt of unseen) assert.strictEqual(yield* refusal(attempt), "NoteNotFound");

      const team = yield* ada.change(at(own), { audience: "team:Sales" });
      const wide = yield* ben.change(at(team), { audience: "company" });
      assert.strictEqual((yield* cat.read(own.id))?.body, "Never under 12%.");
      const refused = yield* Effect.flip(ben.change(at(wide), { audience: "personal" }));
      assert.strictEqual(
        refused.message,
        "Nothing changed: ada first saved that note, so only they can make it personal."
      );
      assert.strictEqual(
        yield* refusal(ben.change(at(wide), { audience: "team:Support" })),
        "AudienceRefused"
      );
      yield* ada.change(at(wide), { audience: "personal" });
      assert.isUndefined(yield* ben.read(own.id));
      // The words are still hers; that they were once his to read shows him nothing now.
      assert.deepStrictEqual(yield* ben.mine(), []);
    })
  );

  it.effect("brings a removed note back for 30 days, for its creator and whoever removed it", () =>
    Effect.gen(function* () {
      const acme = yield* people("remove", { ada: ["Sales"], ben: ["Sales"], cat: ["Sales"] });
      const [ada, ben, cat] = [acme("ada"), acme("ben"), acme("cat")];
      const note = yield* ada.add("Floor", "Never under 12%.", "team:Sales");
      const removed = yield* ben.remove(at(note));
      assert.isUndefined(yield* ada.read(note.id));
      assert.strictEqual(yield* refusal(ben.remove(at(removed))), "NoteNotFound");
      assert.strictEqual(yield* refusal(cat.bringBack(at(removed))), "NoteNotFound");
      const blank = yield* Effect.flip(ada.bringBack({ id: note.id }));
      assert.match(
        blank.message,
        /^Nothing changed: send the version you saw\. It is version 2 now/u
      );
      yield* ada.bringBack(at(removed));
      const back = (yield* cat.read(note.id))!;
      assert.deepStrictEqual([back.body, back.version], ["Never under 12%.", 3]);
      assert.strictEqual(yield* refusal(ada.bringBack(at(back))), "NoteNotFound");

      const again = yield* ben.remove(at(back));
      yield* TestClock.adjust("29 days");
      const last = yield* ben.remove(at(yield* ben.bringBack(at(again))));
      yield* TestClock.adjust("30 days");
      assert.strictEqual(yield* refusal(ben.bringBack(at(last))), "NoteNotFound");
    })
  );

  it.effect("a removed note comes back whoever reads it now, and only as it was removed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { team } = yield* Brain.Brain;
      const acme = yield* people("again", {
        ada: ["Support"],
        ben: ["Support"],
        cat: ["Product"],
        marit: []
      });
      const [ada, ben, cat, marit] = [acme("ada"), acme("ben"), acme("cat"), acme("marit")];
      const note = yield* ada.add("Refund steps", "Check the invoice first.", "team:Support");
      yield* ben.remove(at(note));
      const support = { companyId: ada.companyId, teamId: "team_again_Support" };
      yield* team.moveNotes({ ...support, to: "team_again_Product", by: marit.userId });
      yield* sql`DELETE FROM company_teams WHERE id = ${support.teamId}`;
      // Neither its creator nor who removed it is on the new team, and it isn't lost to either.
      const [listed] = yield* ben.mine();
      assert.deepStrictEqual(
        [listed?.removed, listed?.version, listed?.changes.map((change) => change.did)],
        [true, 3, ["removed"]]
      );
      const stale = yield* Effect.flip(ada.bringBack({ id: note.id, version: 2 }));
      assert.strictEqual(
        stale.message,
        "Nothing changed: the note is not as you saw it. It is version 3 now."
      );
      const back = yield* ada.bringBack({ id: note.id, version: 3 });
      assert.deepStrictEqual([back.note, back.version], [null, 4]);
      assert.strictEqual((yield* cat.read(note.id))?.body, "Check the invoice first.");

      // The request that brought it back, sent again after a later removal, doesn't undo that.
      const later = yield* cat.change({ id: note.id, version: 4 }, { edits: [{ new: "New." }] });
      yield* cat.remove(at(later));
      assert.strictEqual(yield* refusal(ada.bringBack({ id: note.id, version: 3 })), "NoteMoved");
      assert.isUndefined(yield* cat.read(note.id));
    })
  );

  it.effect("tells a creator who can't read their note any more only what became of it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const acme = yield* people("sight", { ada: ["Red"], ben: ["Red", "Blue"], cat: ["Red"] });
      const [ada, ben, cat] = [acme("ada"), acme("ben"), acme("cat")];
      const told = (query?: string) =>
        Effect.map(ada.mine(query), (notes) =>
          notes.map(({ version, title, changed, removed, changes }) => ({
            version,
            title,
            by: changed.by,
            removed,
            did: changes.map(({ did, by, was, now }) => [did, by, was, now])
          }))
        );
      const draft = yield* ada.add("Draft", "Ours for now.", "team:Red");
      yield* sql`DELETE FROM company_team_members WHERE user_id = ${ada.userId}`;
      const named = yield* ben.change(at(draft), {
        title: "Marigold",
        edits: [{ old: "Ours for now.", new: "Orchid shipment." }]
      });
      const gone = yield* cat.remove(at(named));

      // Bringing it back is hers to do, and doesn't make its new words hers.
      const back = yield* ada.bringBack(at(gone));
      assert.strictEqual(back.note, null);
      const orchid = { old: "Orchid", new: "Lotus" };
      yield* ben.change(at(back), { edits: [orchid] });
      assert.deepStrictEqual(yield* told("orchid"), []);
      assert.deepStrictEqual(yield* told(), [
        {
          version: 4,
          title: "Draft",
          by: "ada",
          removed: false,
          did: [
            ["brought back", "ada", undefined, undefined],
            ["removed", "cat", undefined, undefined]
          ]
        }
      ]);

      // Nor does what is done there show in any way, wherever it was moved and whoever moved it.
      const guide = yield* ada.add("Guide", "Start here.", "company");
      const away = yield* ben.change(at(guide), { audience: "team:Blue" });
      yield* Effect.forEach(
        Array.from({ length: Brain.MINE_MAX }, (_, index) => `Public ${index}`),
        (title) =>
          Effect.andThen(TestClock.adjust("1 minute"), ada.add(title, "For all.", "company"))
      );
      // As much as one answer holds, so anything more would push something out.
      yield* sql`INSERT INTO brain.past (note_id, version, audience, title, body, written_by, did,
          by_user, agent, at)
        SELECT id, -i, 'company', title, body, created_by, 'changed', created_by, 'Claude', changed_at
        FROM brain.notes, generate_series(1, ${Brain.CHANGES_MAX}) i WHERE id = ${guide.id}`;
      const before = [yield* ada.mine(), yield* ada.mine("guide"), yield* ada.mine(guide.id)];
      yield* ben.change(at(away), { title: "Handbook", edits: [{ new: "More." }] });
      assert.deepStrictEqual(
        [yield* ada.mine(), yield* ada.mine("guide"), yield* ada.mine(guide.id)],
        before
      );
      assert.deepStrictEqual([before[2]![0]?.title, before[2]![0]?.version], ["Guide", 2]);
      assert.lengthOf(before[2]![0]!.changes, Brain.CHANGES_MAX);

      // Moved out of her sight, she hears of no edit there, however long ago, but of its removal.
      const lunch = yield* ada.add("Lunch", "At noon.", "company");
      const moved = yield* ben.change(at(lunch), { audience: "team:Blue" });
      yield* TestClock.adjust("1 hour");
      const later = yield* ben.change(at(moved), { edits: [{ old: "noon", new: "one" }] });
      const [unmoved] = yield* told(lunch.id);
      assert.deepStrictEqual([unmoved?.version, unmoved?.did.length], [2, 1]);
      yield* TestClock.adjust("31 days");
      yield* Brain.Brain.use((brain) => brain.sweep);
      assert.deepStrictEqual(yield* told(lunch.id), []);
      const last = yield* ben.remove(at(later));
      const [heard] = yield* told(lunch.id);
      assert.deepStrictEqual(heard, {
        version: last.version,
        title: null,
        by: "ben",
        removed: true,
        did: [["removed", "ben", undefined, undefined]]
      });
      assert.strictEqual((yield* ada.bringBack(at(last))).note, null);
    })
  );

  it.effect("tells of a removed note only its creator and whoever removed it", () =>
    Effect.gen(function* () {
      const acme = yield* people("hush", { ada: [], ben: [], cat: [] });
      const [ada, ben, cat] = [acme("ada"), acme("ben"), acme("cat")];
      const first = yield* ada.add("Lunch", "At noon.", "company");
      const second = yield* ben.change(at(first), { edits: [{ old: "noon", new: "one" }] });
      const third = yield* cat.change(at(second), {
        title: "Strawberry lunch",
        edits: [{ new: "Bring strawberries." }]
      });
      assert.lengthOf(yield* ben.mine("strawberry"), 1);
      yield* cat.remove(at(third));
      assert.deepStrictEqual(yield* ben.mine(), []);
      assert.deepStrictEqual(yield* ben.mine("strawberry"), []);
      assert.lengthOf(yield* ada.mine("strawberry"), 1);
      assert.lengthOf(yield* cat.mine("strawberry"), 1);
    })
  );

  it.effect("finds what was done to one note by its id, however many share its words", () =>
    Effect.gen(function* () {
      const ada = (yield* people("exact", { ada: [] }))("ada");
      const note = yield* ada.add("Note", "One.", "company");
      yield* TestClock.adjust("1 minute");
      yield* Effect.forEach(Array.from({ length: 12 }), () => ada.add("Note", "Two.", "company"));
      assert.lengthOf(yield* ada.mine("note"), Brain.MINE_MAX);
      const found = yield* ada.mine(note.id);
      assert.deepStrictEqual(
        found.map((each) => each.id),
        [note.id]
      );
      // An id of another shape is no id, and never reaches the database.
      for (const id of ["note_x", "\u0000", `${note.id}\u0000`]) {
        assert.strictEqual(yield* refusal(ada.remove({ id, version: 1 })), "NoteNotFound");
        assert.strictEqual(yield* refusal(ada.bringBack({ id, version: 1 })), "NoteNotFound");
      }
    })
  );

  it.effect("shows a person what was done, with only the words they may see", () =>
    Effect.gen(function* () {
      const acme = yield* people("mine", { ada: ["Sales"], ben: ["Sales", "Support"], cat: [] });
      const [ada, ben, cat] = [acme("ada"), acme("ben"), acme("cat")];
      const first = yield* ada.add(
        "Who covers",
        "Sibel is away for an operation. Jonas covers.",
        "company"
      );
      const listed = (note: Brain.Note) => ({ ...Struct.omit(note, ["body"]), removed: false });
      assert.deepStrictEqual(yield* ada.mine(), [{ ...listed(first), changes: [] }]);
      yield* TestClock.adjust("1 minute");
      const second = yield* cat.change(at(first), { edits: [{ old: "Jonas", new: "Oisin" }] });
      yield* TestClock.adjust("1 minute");
      const third = yield* ada.change(at(second), {
        title: "Cover for Sibel",
        edits: [{ old: " for an operation", new: "" }]
      });

      // Its creator sees each change; Cat only her own, not the words Ada took out.
      const byCat: Brain.Change = {
        did: "changed",
        by: "cat",
        agent: "cat's Claude",
        at: new Date(START + 60_000),
        was: "Jonas covers.",
        now: "Oisin covers."
      };
      assert.deepStrictEqual(yield* ada.mine(), [
        {
          ...listed(third),
          changes: [
            {
              did: "changed",
              by: "ada",
              agent: "ada's Claude",
              at: new Date(START + 120_000),
              was: "Sibel is away for an operation.",
              now: "Sibel is away.",
              titleWas: "Who covers"
            },
            byCat
          ]
        }
      ]);
      assert.deepStrictEqual(yield* cat.mine(), [{ ...listed(third), changes: [byCat] }]);
      assert.deepStrictEqual(yield* ben.mine(), []);
      assert.lengthOf(yield* cat.mine("Jonas"), 1);
      assert.lengthOf(yield* cat.mine(first.id), 1);
      assert.deepStrictEqual(yield* cat.mine("invoice"), []);

      // Ben takes it to a team Ada isn't on and writes there: she learns where it went, no more.
      const fourth = yield* ben.change(at(third), { audience: "team:Support" });
      const fifth = yield* ben.change(at(fourth), {
        edits: [{ new: "Back on the ninth, tell nobody." }]
      });
      yield* ben.change(at(fifth), { edits: [{ old: "the ninth", new: "the tenth" }] });
      const [gone] = yield* ada.mine();
      assert.deepStrictEqual(
        { title: gone?.title, audience: gone?.audience, changes: gone?.changes.length },
        {
          title: "Cover for Sibel",
          audience: { kind: "team", id: "team_mine_Support", name: "Support" },
          // Where it went and what came before, not what is done to it there.
          changes: 3
        }
      );
      assert.notInclude(JSON.stringify(gone), "ninth");
      assert.deepStrictEqual(gone?.changes[0]?.audienceWas, { kind: "company" });
      assert.deepStrictEqual(yield* ada.mine("ninth"), []);
      assert.deepStrictEqual(yield* cat.mine(), []);
    })
  );

  it.effect("moves or deletes a team's notes with it, and holds the team until then", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { team } = yield* Brain.Brain;
      const acme = yield* people("teams", {
        ada: ["Support"],
        ben: ["Support", "Product"],
        cat: ["Product"],
        marit: []
      });
      const [ada, ben, cat, marit] = [acme("ada"), acme("ben"), acme("cat"), acme("marit")];
      const support = { companyId: ada.companyId, teamId: "team_teams_Support" };
      const drop = sql.withTransaction(sql`DELETE FROM company_teams WHERE id = ${support.teamId}`);
      assert.isFalse(yield* team.hasNotes(support));
      const note = yield* ada.add("Refund steps", "Check the invoice first.", "team:Support");
      const removed = yield* ben.add("Old steps", "Ask Jonas.", "team:Support");
      yield* ben.remove(at(removed));
      assert.isTrue(yield* team.hasNotes(support));
      assert.strictEqual((yield* Effect.flip(drop)).reason._tag, "ConstraintError");

      yield* TestClock.adjust("1 hour");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* team.moveNotes({ ...support, to: "team_teams_Product", by: marit.userId });
          yield* drop;
        })
      );
      const moved = (yield* cat.read(note.id))!;
      assert.deepStrictEqual(moved, {
        ...note,
        version: 2,
        audience: { kind: "team", id: "team_teams_Product", name: "Product" }
      });
      // Its creator can't read it any more, but sees who moved it and from where.
      assert.isUndefined(yield* ada.read(note.id));
      assert.deepStrictEqual((yield* ada.mine())[0]?.changes, [
        {
          did: "moved",
          by: "marit",
          agent: null,
          at: new Date(START + 3_600_000),
          audienceWas: { kind: "team", id: support.teamId, name: "Support" }
        }
      ]);
      // So does the creator of one a colleague wrote last, more than 30 days ago.
      const old = (yield* ada.mine("Refund"))[0];
      assert.strictEqual(old?.title, "Refund steps");
      yield* sql`UPDATE brain.notes SET changed_by = ${ben.userId} WHERE id = ${note.id}`;
      yield* sql`UPDATE brain.past SET written_by = ${ben.userId} WHERE note_id = ${note.id}`;
      const [unread] = yield* ada.mine();
      assert.deepStrictEqual(
        [unread?.id, unread?.title, unread?.changes.map((change) => change.did)],
        [note.id, null, ["moved"]]
      );
      // Moving them gave the admin nothing to read, and the removed one still comes back.
      assert.deepStrictEqual(yield* marit.mine(), []);
      const back = yield* ben.bringBack({ id: removed.id, version: 3 });
      assert.deepStrictEqual([back.note?.body, back.version], ["Ask Jonas.", 4]);

      const product = { ...support, teamId: "team_teams_Product" };
      // What is past its 30 days is no note to ask about, and doesn't hold the team either.
      yield* ben.remove({ id: removed.id, version: 4 });
      const kept = yield* ben.read(note.id);
      yield* ben.remove({ id: note.id, version: kept!.version });
      yield* TestClock.adjust("30 days");
      assert.isFalse(yield* team.hasNotes(product));
      yield* team.clearExpired(product);
      assert.lengthOf(yield* sql`SELECT id FROM brain.notes WHERE team_id = ${product.teamId}`, 0);
      yield* ben.add("Prices", "Up in May.", "team:Product");
      assert.isTrue(yield* team.hasNotes(product));
      yield* team.deleteNotes(product);
      assert.isFalse(yield* team.hasNotes(product));
      assert.deepStrictEqual(yield* ada.mine(), []);
    })
  );

  it.effect("a save that waited for a team's deletion hears the team is no audience", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ada = (yield* people("gone", { ada: ["Support", "Sales"] }))("ada");
      const note = yield* ada.add("Hours", "Nine to five.", "personal");
      const locked = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const deletion = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM company_teams WHERE id = 'team_gone_Support'`;
            yield* Deferred.succeed(locked, undefined);
            yield* Deferred.await(go);
          })
        )
      );
      yield* Deferred.await(locked);
      const saves = yield* Effect.forkChild(
        Effect.all(
          [
            Effect.flip(ada.add("New", "Text.", "team:Support")),
            Effect.flip(ada.change(at(note), { audience: "team:Support" }))
          ],
          { concurrency: 2 }
        )
      );
      // Both have found the team and wait for its row before it goes.
      yield* sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
        AND datname = current_database()`.pipe(
        Effect.repeat({ until: (rows) => rows.length === 2 })
      );
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(deletion);
      for (const refused of yield* Fiber.join(saves))
        assert.strictEqual(
          refused.message,
          "Nothing was saved: team:Support isn't somewhere they can save. It is one of: personal, team:Sales, company."
        );
      assert.strictEqual((yield* ada.read(note.id))?.version, 1);
    })
  );

  it.effect("stops an agent that runs away, and a Brain that is full", () =>
    Effect.gen(function* () {
      const acme = yield* people("limits", { ada: ["Sales"], ben: [], cat: [] });
      const [ada, ben, cat] = [acme("ada"), acme("ben"), acme("cat")];
      const notes = yield* Effect.forEach(Array.from({ length: 31 }), (_, index) =>
        ada.add(`Note ${index}`, "Text.", "company")
      );
      yield* TestClock.adjust("1 minute");
      yield* ada.change(at(notes[0]!), { audience: "team:Sales" });
      yield* Effect.forEach(notes.slice(1, 30), (note) => ada.remove(at(note)));
      const stopped = yield* Effect.flip(ada.remove(at(notes[30]!)));
      assert.strictEqual(
        stopped.message,
        "Nothing changed: that is more than 30 notes removed or moved in an hour. Check with them that this is meant, and go on in 60 minutes."
      );
      // Saving goes on, and so does everyone else.
      yield* ada.change(at(notes[30]!), { title: "Still here" });
      yield* ben.remove({ id: notes[30]!.id, version: 2 });
      yield* TestClock.adjust("1 hour");
      yield* Effect.forEach(Array.from({ length: 120 }), (_, index) =>
        cat.add(`Page ${index}`, "Text.", "personal")
      );
      assert.strictEqual(
        (yield* Effect.flip(cat.add("Page 120", "Text.", "personal"))).message,
        "Nothing was saved: that is more than 120 notes in a minute. Go on in 60 seconds."
      );

      yield* OperatingLimits.OperatingLimits.use((limits) =>
        limits.setOverride({
          companyId: ada.companyId,
          limitId: "brain.notes",
          value: 122,
          actor: "test"
        })
      );
      yield* ben.add("Second", "Text.", "company");
      assert.strictEqual(yield* refusal(ben.add("Third", "Text.", "company")), "BrainFull");
      assert.strictEqual(
        yield* refusal(ada.bringBack({ id: notes[1]!.id, version: 2 })),
        "BrainFull"
      );
    })
  );

  it.effect("deletes what is past its 30 days, and nothing newer", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sweep } = yield* Brain.Brain;
      const ada = (yield* people("sweep", { ada: [] }))("ada");
      const kept = yield* ada.add("Kept", "One.", "company");
      const gone = yield* ada.add("Gone", "One.", "company");
      const changed = yield* ada.change(at(kept), { edits: [{ old: "One", new: "Two" }] });
      yield* ada.remove(at(gone));
      yield* TestClock.adjust("29 days");
      yield* ada.change(at(changed), { edits: [{ old: "Two", new: "Three" }] });
      const rows = sql`
        SELECT n.title, n.body, ARRAY(SELECT p.version FROM brain.past p
          WHERE p.note_id = n.id ORDER BY p.version) AS past
        FROM brain.notes n WHERE n.company_id = ${ada.companyId} ORDER BY n.title`;
      yield* sweep;
      const before = [
        { title: "Gone", body: "One.", past: [1] },
        { title: "Kept", body: "Three.", past: [1, 2] }
      ];
      assert.deepStrictEqual(yield* rows, before);
      yield* TestClock.adjust("1 day");
      // Reads keep the 30 days whether or not the sweep has run.
      assert.lengthOf((yield* ada.mine())[0]!.changes, 1);
      yield* sweep;
      assert.deepStrictEqual(yield* rows, [{ title: "Kept", body: "Three.", past: [2] }]);
    })
  );
});
