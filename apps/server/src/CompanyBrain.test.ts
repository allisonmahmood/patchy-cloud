/**
 * The Company Brain's pages on the real server: an admin turning it on, everyone reading and
 * downloading what is theirs, and a team's notes going where the admin says when it is deleted.
 */
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { signedInCookies, signSession } from "@patchy/auth/testing";
import { NodeCryptography } from "@patchy/core";
import { send, server } from "./test/server.js";

const origin = "https://patchy.example";
const PAGE = "/settings/agent-access";
const DOWNLOAD = `${PAGE}/notes.md`;

/** A company with Marit, its admin, in no team, and Ada and Ben of Support; Ben is in Product too. */
const company = Effect.fn("company")(function* (key: string) {
  const sql = yield* SqlClient.SqlClient;
  const id = `cmp_${key}`;
  yield* sql`INSERT INTO companies (id, handle, name, agent_access_on)
    VALUES (${id}, ${key}, 'Tarnwick', true)`;
  const teams = { Support: ["ada", "ben"], Product: ["ben"] };
  for (const name of Object.keys(teams))
    yield* sql`INSERT INTO company_teams (id, company_id, name)
      VALUES (${`team_${key}_${name}`}, ${id}, ${name})`;
  const people = ["marit", "ada", "ben"];
  for (const person of people) {
    yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
      VALUES (${`usr_${key}_${person}`}, ${`clerk_${key}_${person}`}, ${id},
        ${`${person}@${key}.example`}, ${person}, ${person === "marit" ? "admin" : "member"})`;
    yield* sql`INSERT INTO terms_acceptances (user_id, terms_revision, privacy_revision, via, accepted_at)
      SELECT ${`usr_${key}_${person}`}, terms_revision, privacy_revision, 'prompt', now()
      FROM terms_acceptances LIMIT 1`;
    for (const [team, members] of Object.entries(teams))
      if (members.includes(person))
        yield* sql`INSERT INTO company_team_members (company_id, team_id, user_id)
          VALUES (${id}, ${`team_${key}_${team}`}, ${`usr_${key}_${person}`})`;
  }
  const note = (n: number, by: string, team: string | null, title: string, audience = "team") =>
    sql`INSERT INTO brain.notes (id, company_id, audience, team_id, title, body, created_by,
        changed_by, changed_at)
      VALUES (${`note_${key}_${n}`}, ${id}, ${audience},
        ${team === null ? null : `team_${key}_${team}`}, ${title}, ${`About ${title}.`},
        ${`usr_${key}_${by}`}, ${`usr_${key}_${by}`}, '2026-12-01T09:00:00Z')`;
  yield* note(1, "ada", null, "Holidays", "company");
  yield* note(2, "ada", "Support", "Refunds");
  yield* note(3, "ada", null, "Tone", "personal");
  const cookie = (person: string) =>
    signedInCookies(
      signSession({
        sub: `clerk_${key}_${person}`,
        email: `${person}@${key}.example`,
        name: person,
        azp: origin
      })
    );
  return {
    get: (person: string, path: string) =>
      send(
        HttpClientRequest.get(path).pipe(HttpClientRequest.setHeaders({ cookie: cookie(person) }))
      ),
    post: (person: string, path: string, body: Record<string, string> = {}) =>
      send(
        HttpClientRequest.post(path).pipe(
          HttpClientRequest.setHeaders({ cookie: cookie(person), origin }),
          HttpClientRequest.bodyUrlParams(body)
        )
      ),
    team: (name: string) => `team_${key}_${name}`,
    /** A team with only a note removed more than 30 days ago, which the sweep hasn't reached. */
    expired: Effect.fn(function* (team: string) {
      yield* sql`INSERT INTO company_teams (id, company_id, name)
        VALUES (${`team_${key}_${team}`}, ${id}, ${team})`;
      yield* note(4, "ada", team, "Expired");
      const removed = (yield* Clock.currentTimeMillis) / 1_000 - 31 * 24 * 60 * 60;
      yield* sql`UPDATE brain.notes SET removed_at = to_timestamp(${removed})
        WHERE id = ${`note_${key}_4`}`;
    }),
    notes: Effect.map(
      sql<{ readonly title: string; readonly team: string | null }>`
        SELECT n.title, t.name AS team FROM brain.notes n LEFT JOIN company_teams t ON t.id = n.team_id
        WHERE n.company_id = ${id} ORDER BY n.title`,
      (rows) => rows.map(({ title, team }) => [title, team])
    )
  };
});

it.layer(
  server().pipe(
    Layer.provideMerge(NodeCryptography.layer),
    // Pages answer forms with a redirect, which the test reads instead of following.
    Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
  )
)("the Company Brain on the real server", (it) => {
  it.effect(
    "only an admin turns it on, and then everyone counts and downloads their own notes",
    () =>
      Effect.gen(function* () {
        const acme = yield* company("brain-switch");
        const page = (person: string) =>
          Effect.flatMap(acme.get(person, PAGE), (sent) => sent.text);
        const off = yield* page("marit");
        assert.include(off, 'action="/settings/agent-access/brain"');
        assert.include(off, "it can’t tell when an agent repeats something private in other words");
        assert.notInclude(off, "Bring in our wiki");
        assert.notInclude(yield* page("ada"), 'action="/settings/agent-access/brain"');
        assert.strictEqual((yield* acme.get("ada", DOWNLOAD)).headers["location"], PAGE);

        const forged = yield* acme.post("ada", `${PAGE}/brain`, { state: "on" });
        assert.strictEqual(forged.status, 403);
        assert.include(yield* forged.text, "Only an admin can turn the Company Brain on or off.");
        const turned = yield* acme.post("marit", `${PAGE}/brain`, { state: "on" });
        assert.deepStrictEqual([turned.status, turned.headers["location"]], [303, PAGE]);

        const counted = { marit: "1 note", ada: "3 notes", ben: "2 notes" };
        for (const [person, notes] of Object.entries(counted)) {
          const html = yield* page(person);
          assert.include(html, `<span class="row-desc">${notes}</span>`, person);
          assert.include(html, "Bring in our wiki");
          assert.include(html, 'data-copy="Fill our company knowledge in Patchy from our wiki.');
          assert.include(html, `href="${DOWNLOAD}"`);
        }
        const file = yield* acme.get("ada", DOWNLOAD);
        assert.include(file.headers["content-type"], "text/markdown");
        assert.include(file.headers["content-disposition"], 'filename="brain-switch-notes.md"');
        const text = yield* file.text;
        assert.deepStrictEqual(text.match(/^#+ .*$/gmu), [
          "# What Tarnwick knows",
          "## Everyone at Tarnwick",
          "### Holidays",
          "## Support",
          "### Refunds",
          "## Only ada",
          "### Tone"
        ]);
        assert.include(text, "About Refunds.\n\n_Changed 2026-12-01 by ada_");
        assert.notInclude(yield* (yield* acme.get("marit", DOWNLOAD)).text, "Refunds");
        assert.strictEqual((yield* send(HttpClientRequest.get(DOWNLOAD))).status, 401);

        // The Brain does nothing while agents may not act at the company at all.
        yield* acme.post("marit", PAGE, { state: "off" });
        const needs = yield* page("marit");
        assert.include(needs, "Works only while “Agents use patches” is on.");
        assert.notInclude(needs, "Bring in our wiki");
        assert.strictEqual((yield* acme.get("ada", DOWNLOAD)).headers["location"], PAGE);
        // Turned on first, it still says what it can't catch, and what it waits for.
        yield* acme.post("marit", `${PAGE}/brain`, { state: "off" });
        const neither = yield* page("marit");
        assert.include(neither, "Works only while “Agents use patches” is on.");
        assert.include(neither, "it can’t tell when an agent repeats something private");
      })
  );

  it.effect("deleting a team asks where its notes go, and only when it has any", () =>
    Effect.gen(function* () {
      const acme = yield* company("brain-teams");
      const path = "/settings/company/teams";
      const dialog = (team: string) =>
        Effect.flatMap(
          acme.get("marit", `${path}?team=${acme.team(team)}&view=delete`),
          (sent) => sent.text
        );
      const remove = (team: string, body?: Record<string, string>) =>
        acme.post("marit", `${path}/delete?team=${acme.team(team)}`, body);
      assert.notInclude(yield* dialog("Product"), "Move its notes to");
      const asked = yield* dialog("Support");
      assert.include(asked, "Move its notes to");
      assert.match(
        asked,
        /<option value="">Choose a team<\/option><option value="team_brain-teams_Product">Product<\/option><option value="delete">Nobody, delete them<\/option>/u
      );

      // Nothing is chosen for them, and nothing goes until they have.
      const before = yield* acme.notes;
      for (const [body, says] of [
        [{}, "Choose where its notes go."],
        [{ notes: "" }, "Choose where its notes go."],
        [{ notes: acme.team("Gone") }, "That team is gone. Choose another."],
        [{ notes: acme.team("Support") }, "That team is gone. Choose another."]
      ] as const) {
        const refused = yield* remove("Support", body);
        assert.strictEqual(refused.status, 422);
        assert.include(yield* refused.text, says);
      }
      assert.deepStrictEqual(yield* acme.notes, before);
      const forged = yield* acme.post("ada", `${path}/delete?team=${acme.team("Support")}`, {
        notes: "delete"
      });
      assert.strictEqual(forged.status, 403);
      assert.deepStrictEqual(yield* acme.notes, before);

      const moved = yield* remove("Support", { notes: acme.team("Product") });
      assert.deepStrictEqual([moved.status, moved.headers["location"]], [303, path]);
      assert.deepStrictEqual(yield* acme.notes, [
        ["Holidays", null],
        ["Refunds", "Product"],
        ["Tone", null]
      ]);
      const deleted = yield* remove("Product", { notes: "delete" });
      assert.strictEqual(deleted.status, 303);
      assert.deepStrictEqual(yield* acme.notes, [
        ["Holidays", null],
        ["Tone", null]
      ]);

      // One removed too long ago to come back asks nothing and doesn't hold its team.
      yield* acme.expired("Old");
      assert.notInclude(yield* dialog("Old"), "Move its notes to");
      assert.strictEqual((yield* remove("Old")).status, 303);
      assert.lengthOf(yield* acme.notes, 2);
    })
  );
});
