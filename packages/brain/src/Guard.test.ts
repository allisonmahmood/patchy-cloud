/** What a save for more people may not carry, and what it may. */
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Brain from "./Brain.js";
import { company, database } from "./test/company.js";

const START = Date.parse("2026-12-24T09:00:00Z");

it.layer(database)("figures only narrower notes hold", (it) => {
  /**
   * Noor of Finance and Leadership, and Bram of Finance, at a company with notes from last week.
   * Answers what saving does: "saved", or the refusal's message.
   */
  const world = Effect.fn("world")(function* (handle: string) {
    yield* TestClock.setTime(START);
    const who = yield* company(handle, {
      noor: ["Finance", "Leadership"],
      bram: ["Finance"],
      tom: ["Sales"]
    });
    const brain = yield* Brain.Brain;
    const by = (key: string) => ({ ...who(key), agent: "Claude" });
    const add = (key: string, title: string, text: string, audience: string) =>
      brain.add({ by: by(key), title, text, audience });
    const notes = {
      floor: yield* add("bram", "Tessera floor", "We walk away at €0.041.", "team:Finance"),
      sweep: yield* add("bram", "When we sweep", "Once GBP passes £40k.", "team:Finance"),
      quota: yield* add("noor", "Quotas", "Lotte: €280k, DEC-163.", "team:Leadership"),
      hotel: yield* add("tom", "Hotels", "Up to €129 a night.", "company"),
      plan: yield* add("noor", "My plan", "Ask for €430,000.", "personal"),
      deal: yield* add("tom", "Kestrel", "They pay €77,000.", "team:Sales")
    };
    yield* TestClock.adjust("7 days");
    const outcome = <A, R>(save: Effect.Effect<A, unknown, R>) =>
      save.pipe(
        Effect.as("saved"),
        Effect.catch((error) =>
          error instanceof Brain.NarrowerFigures ? Effect.succeed(error.message) : Effect.die(error)
        )
      );
    return {
      notes,
      add: (key: string, text: string, audience: string) =>
        outcome(add(key, "New", text, audience)),
      change: (
        key: string,
        note: Brain.Note,
        to: Omit<Parameters<typeof brain.change>[0], "by" | "id" | "version">
      ) => outcome(brain.change({ by: by(key), id: note.id, version: note.version, ...to }))
    };
  });

  it.effect(
    "refuses one by name, and where it is from, in every way it can reach more people",
    () =>
      Effect.gen(function* () {
        const { add, change, notes } = yield* world("refused");
        assert.strictEqual(
          yield* add("bram", "We stop at 0,041 EUR, whatever they say.", "company"),
          `Nothing was saved: "0,041 EUR" is only in "Tessera floor", which only team:Finance can read. Leave out what comes from there, or save it for fewer people.`
        );
        for (const [text, audience] of [
          ["Pounds are swept above 40,000 GBP.", "company"],
          // Sideways, to a team that isn't the note's, and from her own notes.
          ["Lotte's quota is €280,000.", "team:Finance"],
          ["Classic's end is set by DEC-163.", "company"],
          ["I'll ask for €430k.", "team:Finance"],
          [`See ${notes.floor.id}.`, "company"]
        ] as const)
          assert.include(yield* add("noor", text, audience), "Nothing was saved", text);
        // An edit adding it, and one making it a half at a time.
        assert.include(
          yield* change("bram", notes.hotel, { edits: [{ new: "Tessera stops at €0.041." }] }),
          "Tessera floor"
        );
        assert.include(
          yield* change("bram", notes.hotel, { edits: [{ old: "€129", new: "€0.041" }] }),
          "Tessera floor"
        );
        // Sharing a note wider, when another narrower note holds what is in it.
        yield* add("bram", "Repeat: £40k.", "team:Finance");
        yield* TestClock.adjust("2 hours");
        assert.include(yield* change("noor", notes.sweep, { audience: "company" }), "£40k");
      })
  );

  it.effect("lets through what they may say, and what they just said", () =>
    Effect.gen(function* () {
      const { add, change, notes } = yield* world("allowed");
      for (const [text, audience] of [
        // Known to everyone it goes to, new, or another currency's.
        ["Hotels cost 129 euros.", "team:Finance"],
        ["Mileage is €0.35 from January.", "company"],
        ["Meals are 129 Kč.", "company"],
        ["We walk away at €0.041.", "team:Finance"],
        ["We walk away at €0.041.", "personal"]
      ] as const)
        assert.strictEqual(yield* add("bram", text, audience), "saved", text);
      // Sharing the note itself is the person's to do: no other note holds it.
      assert.strictEqual(yield* change("bram", notes.sweep, { audience: "company" }), "saved");
      // A figure from a note they can't read says nothing of that note.
      assert.strictEqual(yield* add("bram", "The van costs €77,000.", "company"), "saved");
      // Other words around a figure the note already has.
      yield* add("noor", "Hotels: €129 for us too.", "team:Leadership");
      assert.strictEqual(
        yield* change("noor", notes.hotel, {
          edits: [{ old: "Up to €129", new: "At most 129 EUR" }]
        }),
        "saved"
      );
      // What they said for a few an hour ago, they may now say to more.
      assert.strictEqual(yield* add("noor", "Budget: €61,000.", "team:Leadership"), "saved");
      assert.strictEqual(yield* add("noor", "The budget is €61,000.", "company"), "saved");
      yield* add("noor", "Reserve: €62,000.", "team:Leadership");
      yield* TestClock.adjust("61 minutes");
      assert.include(yield* add("noor", "The reserve is €62,000.", "company"), "€62,000");
    })
  );
});
