/**
 * Company knowledge through the door, a request at a time (`test/door.ts`): when an agent sees
 * its two tools, what they answer and how they refuse. Who may read and change what is
 * `packages/brain`'s tests.
 */
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Companies } from "@patchy/companies";
import {
  at,
  call,
  company,
  door,
  harness,
  legacy,
  modern,
  objectAt,
  PRODUCTION
} from "./test/door.js";
import * as Tools from "./Tools.js";

const SEARCH = "search_company_knowledge";
const SAVE = "save_company_knowledge";
const START = Date.parse("2026-12-24T09:00:00Z");

/** A company with its Brain on, Ada and Ben of Sales and Cat of nothing, and what each calls. */
const knowing = Effect.fn("knowing")(function* (key: string, address: string) {
  yield* TestClock.setTime(START);
  const sql = yield* SqlClient.SqlClient;
  const acme = yield* company(
    key,
    [
      ["Ada Admin", "admin"],
      ["Ben Boot", "member"],
      ["Cat Cole", "member"]
    ],
    { name: "Tarnwick" }
  );
  const [ada, ben, cat] = acme.people;
  yield* sql`INSERT INTO company_teams (id, company_id, name)
    VALUES (${`team_${key}`}, ${acme.id}, 'Sales')`;
  for (const person of [ada!, ben!])
    yield* sql`INSERT INTO company_team_members (company_id, team_id, user_id)
      VALUES (${acme.id}, ${`team_${key}`}, ${person.id})`;
  const turn = (on: boolean) =>
    Companies.Companies.use((companies) =>
      companies.setBrain({ companyId: acme.id, on, by: ada!.id })
    );
  yield* turn(true);
  const send = yield* door(PRODUCTION, address);
  const calls = (token: string) => (tool: string, args: unknown) =>
    Effect.map(send(call(token, tool, args)), (response) => ({
      event: response.event,
      answer: objectAt(response.json, "result.structuredContent"),
      text: String(at(response.json, "result.content.0.text"))
    }));
  return {
    acme,
    turn,
    send,
    ada: calls(ada!.token),
    ben: calls(ben!.token),
    cat: calls(cat!.token),
    tokens: { ada: ada!.token }
  };
});
const refused = (sent: { readonly answer: Readonly<Record<string, unknown>> }) => [
  at(sent.answer, "error.code"),
  at(sent.answer, "error.message")
];

it.layer(harness)("company knowledge", (it) => {
  it.effect("shows its tools and rules only while the Brain is on, from the next request", () =>
    Effect.gen(function* () {
      const { send, turn, tokens, ada } = yield* knowing("shown", "203.0.113.60");
      const five: readonly string[] = Tools.NAMES;
      const seen = Effect.gen(function* () {
        const listed = objectAt((yield* send(modern(tokens.ada, "tools/list"))).json, "result");
        const old = at((yield* send(legacy(tokens.ada, "tools/list"))).json, "result.tools");
        assert.deepStrictEqual(old, listed["tools"]);
        assert.include(listed, { cacheScope: "private", ttlMs: 3_600_000 });
        const said = at(
          (yield* send(modern(tokens.ada, "server/discover"))).json,
          "result.instructions"
        );
        assert.strictEqual(
          at(
            (yield* send(legacy(tokens.ada, "initialize", { protocolVersion: "2025-06-18" }))).json,
            "result.instructions"
          ),
          said
        );
        return {
          tools: (listed["tools"] as ReadonlyArray<{ readonly name: string }>).map(
            (tool) => tool.name
          ),
          said: String(said)
        };
      });
      const on = yield* seen;
      assert.deepStrictEqual(on.tools, [...five, SEARCH, SAVE]);
      assert.match(on.said, /^Two standing rules\. Before answering how the company works/u);
      assert.include(on.said, "You act for Ada Admin at Tarnwick");

      yield* turn(false);
      const off = yield* seen;
      assert.deepStrictEqual(off.tools, five);
      assert.notInclude(off.said, "knowledge");
      const response = yield* send(call(tokens.ada, SEARCH, { query: "refunds" }));
      assert.strictEqual(
        at(response.json, "error.message"),
        `Patchy MCP has no tool ${SEARCH}; its tools are ${five.join(", ")}.`
      );
      assert.strictEqual(response.event.code, "unknown_tool");

      yield* turn(true);
      assert.deepStrictEqual((yield* ada(SEARCH, { query: "refunds" })).answer["notes"], []);
    })
  );

  it("fits its two rules in under 512 characters with the longest names", () => {
    const said = Tools.instructions(
      { user: { name: "Ä".repeat(300), email: "" }, company: { name: "Z".repeat(300) } },
      true
    );
    assert.isBelow([...said].length, 512);
    assert.include(said, `You act for ${"Ä".repeat(31)}… at ${"Z".repeat(31)}…`);
    assert.include(said, "wrong to tell_patchy.");
  });

  it.effect("keeps what one person says and gives it to a colleague's agent, whole", () =>
    Effect.gen(function* () {
      const { acme, ada, ben, cat } = yield* knowing("round", "203.0.113.61");
      const saved = yield* ada(SAVE, {
        title: "Refunds",
        text: "Finance pays them within five days.",
        audience: "team:Sales"
      });
      const id = String(saved.answer["id"]);
      assert.deepStrictEqual(saved.answer, {
        id,
        version: 1,
        audience: "team:Sales",
        next: "Saved for the Sales team only. Anyone else who asks will be told nothing is known. If someone outside Sales would act on it, send this id with audience company."
      });
      assert.deepStrictEqual(JSON.parse(saved.text), saved.answer);
      assert.include(saved.event, {
        mcpTool: SAVE,
        brainDid: "saved",
        brainNoteId: id,
        brainAudience: "team"
      });
      assert.notInclude(JSON.stringify(saved.event), "Finance pays");

      yield* ben(SAVE, { title: "Tone", text: "Short mails.", audience: "personal" });
      const found = yield* ben(SEARCH, { query: "refund a customer" });
      assert.deepStrictEqual(found.answer, {
        youCanSave:
          "Ben Boot can save to personal (only them), team:Sales, or company (everyone at Tarnwick).",
        notes: [
          {
            id,
            version: 1,
            title: "Refunds",
            audience: "team:Sales",
            changed: "2026-12-24 by Ada Admin",
            text: "Finance pays them within five days."
          }
        ],
        yours: [{ id: at(found.answer, "yours.0.id"), title: "Tone", starts: "Short mails." }]
      });
      assert.include(found.event, { mcpTool: SEARCH, brainFound: 1 });
      assert.notInclude(JSON.stringify(found.event), "refund a customer");
      const cats = yield* cat(SEARCH, { query: "refund a customer" });
      assert.deepStrictEqual(cats.answer, {
        youCanSave: "Cat Cole can save to personal (only them), or company (everyone at Tarnwick).",
        notes: []
      });

      // Ben's change, over the version he saw, and Ada's agent learning what happened to hers.
      const changed = yield* ben(SAVE, {
        id,
        version: 1,
        edits: [{ old: "five", new: "ten" }]
      });
      assert.deepStrictEqual(changed.answer, {
        id,
        version: 2,
        title: "Refunds",
        audience: "team:Sales",
        text: "Finance pays them within ten days.",
        next: "Changed; the Sales team can read it now."
      });
      assert.deepStrictEqual(refused(yield* ada(SAVE, { id, version: 1, audience: "company" })), [
        "note_moved",
        'Nothing changed: the note is not as you saw it. It is version 2 now, "Refunds":\nFinance pays them within ten days.'
      ]);
      const removed = yield* ben(SAVE, { id, version: 2, remove: true });
      assert.deepStrictEqual(removed.answer, {
        id,
        version: 3,
        next: "Removed. It can be brought back for 30 days."
      });
      const lately = yield* ada(SEARCH, { mine: true });
      assert.deepStrictEqual(lately.answer["lately"], [
        {
          id,
          version: 3,
          title: "Refunds",
          audience: "team:Sales",
          removed: true,
          changes: [
            {
              did: "removed by Ben Boot via Claude Code",
              when: "2026-12-24",
              was: "Finance pays them within ten days."
            },
            {
              did: "changed by Ben Boot via Claude Code",
              when: "2026-12-24",
              was: "Finance pays them within five days.",
              now: "Finance pays them within ten days."
            }
          ]
        }
      ]);
      assert.deepStrictEqual(refused(yield* ada(SAVE, { id, version: 2, remove: false })), [
        "note_moved",
        'Nothing changed: the note is not as you saw it. It is version 3 now, "Refunds":\nFinance pays them within ten days.'
      ]);
      const back = yield* ada(SAVE, { id, version: 3, remove: false });
      assert.include(back.answer, {
        version: 4,
        text: "Finance pays them within ten days.",
        next: "It is back; the Sales team can read it now."
      });
      const shared = yield* ada(SAVE, { id, version: 4, audience: "company" });
      assert.strictEqual(shared.answer["next"], "Saved for everyone at Tarnwick.");
      assert.strictEqual(at((yield* cat(SEARCH, { query: id })).answer, "notes.0.version"), 5);

      // Hers to bring back after she left the team, though no longer hers to read.
      const teams = { title: "Quota", text: "Forty a month.", audience: "team:Sales" };
      const quota = String((yield* ada(SAVE, teams)).answer["id"]);
      yield* ben(SAVE, { id: quota, version: 1, remove: true });
      yield* SqlClient.SqlClient.use(
        (sql) => sql`DELETE FROM company_team_members WHERE user_id = ${acme.people[0]!.id}`
      );
      assert.deepStrictEqual((yield* ada(SAVE, { id: quota, version: 2, remove: false })).answer, {
        id: quota,
        version: 3,
        audience: "team:Sales",
        next: "It is back; the Sales team can read it now, and Ada Admin isn't among them."
      });
    })
  );

  it.effect("carries the best notes whole and the rest as their first words", () =>
    Effect.gen(function* () {
      const { ada } = yield* knowing("budget", "203.0.113.62");
      const page = "We ship on Tuesdays, after the review. ".repeat(50).trim();
      for (const title of ["Shipping", "Shipping in Brno", "How the team decides on shipping"])
        yield* ada(SAVE, { title, text: page, audience: "company" });
      const { answer } = yield* ada(SEARCH, { query: "shipping" });
      const notes = answer["notes"] as ReadonlyArray<Readonly<Record<string, string>>>;
      assert.deepStrictEqual(
        notes.map((note) => note["text"] === page),
        [true, false, false]
      );
      assert.strictEqual(notes[1]!["starts"], `${page.slice(0, 120)} …`);
      const whole = yield* ada(SEARCH, { query: notes[1]!["id"] });
      assert.strictEqual(at(whole.answer, "notes.0.text"), page);

      // A long change is cut among others, and whole when asked for by its note's id.
      const id = notes[0]!["id"]!;
      yield* TestClock.adjust("1 minute");
      yield* ada(SAVE, { id, version: 1, edits: [{ old: page, new: "Whenever it's ready." }] });
      const changes = (sent: { readonly answer: unknown }) =>
        String(at(sent.answer, "lately.0.changes.0.was"));
      assert.strictEqual(changes(yield* ada(SEARCH, { mine: true })), `${page.slice(0, 600)} …`);
      assert.strictEqual(changes(yield* ada(SEARCH, { mine: true, query: id })), page);

      // However often notes change, one answer stays what an agent can read.
      for (const { id, version } of [
        { id: notes[1]!["id"]!, version: 1 },
        { id: notes[2]!["id"]!, version: 1 }
      ])
        yield* Effect.forEach(
          Array.from({ length: 12 }),
          (_, index) =>
            ada(SAVE, {
              id,
              version: version + index,
              edits:
                index % 2 === 0
                  ? [{ old: page, new: "Whenever it's ready." }]
                  : [{ old: "Whenever it's ready.", new: page }]
            }),
          { discard: true }
        );
      const many = yield* ada(SEARCH, { mine: true });
      assert.isBelow(many.text.length, 15_000);
      const lately = many.answer["lately"] as ReadonlyArray<Readonly<Record<string, unknown>>>;
      const last = lately.find((note) => note["id"] === notes[2]!["id"]);
      assert.lengthOf(last!["changes"] as ReadonlyArray<unknown>, 5);
      assert.strictEqual(last!["olderChanges"], 7);
      const one = yield* ada(SEARCH, { mine: true, query: String(last!["id"]) });
      assert.isBelow(one.text.length, 60_000);
      assert.lengthOf(at(one.answer, "lately.0.changes") as ReadonlyArray<unknown>, 12);

      // The most one note can hold, in characters that each take two in the answer.
      const [quotes, slashes] = ['"'.repeat(4_000), "\\".repeat(4_000)];
      yield* SqlClient.SqlClient.use(
        (sql) => sql`INSERT INTO brain.past (note_id, version, audience, title, body, written_by,
            did, by_user, agent, at)
          SELECT id, -i, 'company', title, CASE i % 2 WHEN 0 THEN ${quotes} ELSE ${slashes} END,
            created_by, 'changed', created_by, 'Claude Code', changed_at
          FROM brain.notes, generate_series(1, 100) i WHERE id = ${id}`
      );
      const most = yield* ada(SEARCH, { mine: true, query: id });
      assert.isBelow(most.text.length, 100_000);
      assert.isAbove(Number(at(most.answer, "lately.0.olderChanges")), 80);
    })
  );

  it.effect("refuses what it can't do in words that say what to send instead", () =>
    Effect.gen(function* () {
      const { ada, acme, tokens, send } = yield* knowing("refuse", "203.0.113.63");
      const wrong: ReadonlyArray<readonly [string, unknown, string]> = [
        [SEARCH, {}, "Send words to look for as query, or mine: true."],
        [SEARCH, { words: "x" }, "Send query, mine or both"],
        [SAVE, { title: "Refunds" }, "text and audience are missing"],
        [
          SAVE,
          { title: "Refunds", text: "Ten days.", audience: "company", version: 1, remove: true },
          "Send that note's id"
        ],
        [SAVE, { id: "note_x", text: "All new." }, "send edits with only the words that change"],
        [
          SAVE,
          { id: "note_x", version: 1 },
          "Send what changes: edits, title, audience or remove."
        ],
        [SAVE, { id: "note_x", remove: true, title: "x" }, "one at a time"]
      ];
      for (const [tool, args, fix] of wrong) {
        const [code, message] = refused(yield* ada(tool, args));
        assert.strictEqual(code, "invalid_args");
        assert.include(String(message), fix);
      }
      const codes = yield* Effect.forEach(
        [
          { id: "note_x", version: 1, title: "x" },
          { id: "note_x", remove: false },
          { title: "Pay", text: "Text.", audience: "team:People" },
          { title: "Key", text: `ghp_${"a1B2".repeat(9)}`, audience: "company" }
        ],
        (args) => Effect.map(ada(SAVE, args), (sent) => refused(sent)[0])
      );
      assert.deepStrictEqual(codes, [
        "not_found",
        "not_found",
        "invalid_audience",
        "contains_secret"
      ]);

      // While agents may not act at the company at all, they may not here either.
      yield* Companies.Companies.use((companies) =>
        companies.setAgentAccess({ companyId: acme.id, on: false, by: acme.people[0]!.id })
      );
      const off = yield* send(call(tokens.ada, SEARCH, { query: "refunds" }));
      assert.strictEqual(at(off.json, "result.structuredContent.error.code"), "agent_access_off");
    })
  );
});
