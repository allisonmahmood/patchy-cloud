import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { DeviceLogins, getAnAgent, SetupLinks } from "@patchy/auth";
import { PUBLIC_BASE_URL } from "@patchy/auth/testing";
import { sha256 } from "../../../test/crypto.js";
import { disclosure, unopenedName } from "@patchy/core";
import { Teams } from "@patchy/companies";
import { GuestGrants, Patches } from "@patchy/patches";
import {
  DAY,
  events,
  socket,
  type Person,
  company,
  actor,
  manifest,
  publish,
  request,
  post,
  text,
  heading,
  links,
  cardPath,
  menuItems,
  invoke,
  seedOf,
  publishTier2
} from "./test/fixtures.js";

/** The setup line a page shows, as its copy line's text. */
const lineOf = (html: string) =>
  text(html.match(/<code aria-label="Setup line, select to copy">([^<]*)<\/code>/)?.[1] ?? "");
/** The guide's steps as `[state, title]`, in order. */
const steps = (html: string) =>
  [
    ...html.matchAll(
      /<li class="step(?: step-(done|current))?"[^>]*>[\s\S]*?<p class="step-title">([\s\S]*?)<\/p>/g
    )
  ].map((match) => [match[1] ?? "later", text(match[2]!)]);
/** One of Home's sections by its id: attention, usual, tools, pages, shared, patches. */
const sectionOf = (html: string, id: string) =>
  html.match(new RegExp(`<section class="section" id="${id}"[^>]*>[\\s\\S]*?</section>`))?.[0] ??
  "";
/** The patch names a section's tiles or rows open, in order. */
const names = (html: string, id: string) =>
  [
    ...sectionOf(html, id).matchAll(
      /<a class="(?:usual-tile|row-link)" href="\/[^/"]+\/([a-z0-9-]+)"/g
    )
  ].map((match) => match[1]!);
/** The patches whose rows carry the dot, by name: in one of Home's sections, or a whole page. */
const dotted = (html: string, id?: string) =>
  [
    ...(id === undefined ? html : sectionOf(html, id)).matchAll(
      /<a class="row-link" href="\/[^/"]+\/([a-z0-9-]+)">[^<]*<span class="unopened">[^<]*<span class="unseen" role="img" aria-label="Not opened yet"><\/span><\/span><\/a>/g
    )
  ].map((match) => match[1]!);
/** Whether the Final step is over the page. */
const finalStep = (html: string) => html.includes('id="final-step"');
const connectLine = "Connect your agent to build patches";

it.layer(socket)("Home and the guide on a socket", (it) => {
  it.effect("lays the Final step over Home until the person connects their agent", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.owner.id}`;
      const fresh = yield* request("/", workspace.owner);
      assert.strictEqual(fresh.status, 200);
      const html = yield* fresh.text;
      // Home is still Home, inert behind the dialog, which nothing closes but Later.
      assert.strictEqual(heading(html), "Home");
      assert.include(text(html), "No patches yet");
      assert.match(html, /<div class="app"[^>]*\binert(?:\s|>)/);
      assert.include(
        html,
        '<section class="dialog dialog-md" id="final-step" role="dialog" aria-modal="true" aria-labelledby="final-step-title" data-dialog>'
      );
      assert.include(html, '<h2 id="final-step-title">Final step</h2>');
      assert.deepStrictEqual(steps(html), [
        ["current", "Give your agent this line"],
        ["later", "Confirm it’s you"]
      ]);
      // The line carries the person's setup link, kept across reloads.
      const setup = lineOf(html);
      assert.match(
        setup,
        new RegExp(`^Set up Patchy using ${PUBLIC_BASE_URL}/llms\\.txt\\?s=[a-z2-7]{26}$`)
      );
      assert.include(html, `data-copy="${setup}"`);
      assert.strictEqual(lineOf(yield* (yield* request("/", workspace.owner)).text), setup);
      assert.include(html, '<script defer src="/assets/guide.js"></script>');
      assert.include(html, '<form method="post" action="/guide/later" data-guide-unsettled>');
      // A phone says it happens on a computer, sends the address there, and words Later its way.
      assert.include(text(html), "Look around Northwind first");
      assert.include(
        html,
        `<div data-guide-send hidden><div class="btn-group"><button class="btn btn-primary" type="button" data-share="${PUBLIC_BASE_URL}">Send this to my computer</button></div></div>`
      );
      // No agent yet? opens in place the words Add a computer's Get an agent dialog holds.
      assert.include(html, disclosure("No agent yet?", getAnAgent));
      // The dialog is the way to connect, so Home doesn't offer it again behind.
      assert.notInclude(text(html), connectLine);

      // Later is for this sign-in only, and only from this account's page.
      const cross = yield* request("/guide/later", workspace.owner, { user: workspace.owner.id });
      assert.strictEqual(cross.status, 403);
      const stale = yield* post("/guide/later", workspace.owner, { user: workspace.member.id });
      assert.strictEqual(stale.status, 409);
      assert.isTrue(finalStep(yield* (yield* request("/", workspace.owner)).text));
      const later = yield* post("/guide/later", workspace.owner, { user: workspace.owner.id });
      assert.strictEqual(later.status, 303);
      assert.strictEqual(later.headers.location, "/");
      // After Later, one line on Home leads to the same steps as a page.
      const after = yield* (yield* request("/", workspace.owner)).text;
      assert.isFalse(finalStep(after));
      assert.include(text(after), connectLine);
      assert.isTrue(links(after).some((link) => link.href === "/guide" && link.text === "Connect"));
      const next = yield* (yield* request("/", workspace.owner, undefined, { sid: "sess_2" })).text;
      assert.isTrue(finalStep(next));

      // Someone with a live machine token sees Home alone, without the way to connect.
      const member = yield* (yield* request("/", workspace.member)).text;
      assert.isFalse(finalStep(member));
      assert.notMatch(member, /<div class="app"[^>]*\binert(?:\s|>)/);
      assert.notInclude(text(member), connectLine);
    })
  );

  it.effect(
    "shows the Final step for the first week or the first three sign-ins, whichever is longer",
    () =>
      Effect.gen(function* () {
        const workspace = yield* company();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE machine_tokens SET revoked_at = now()
        WHERE user_id IN (${workspace.owner.id}, ${workspace.member.id})`;
        yield* sql`UPDATE users SET created_at = now() - interval '8 days'
        WHERE id IN (${workspace.owner.id}, ${workspace.member.id})`;
        const shown = (person: Person, sid: string) =>
          request("/", person, undefined, { sid }).pipe(
            Effect.flatMap((response) => response.text),
            Effect.map(finalStep)
          );
        assert.deepStrictEqual(
          [
            yield* shown(workspace.owner, "s1"),
            yield* shown(workspace.owner, "s2"),
            yield* shown(workspace.owner, "s3"),
            yield* shown(workspace.owner, "s4"),
            yield* shown(workspace.owner, "s1"),
            yield* shown(workspace.owner, "s5")
          ],
          [true, true, true, false, true, false]
        );
        // Past the window Home still offers Connect.
        assert.include(
          text(yield* (yield* request("/", workspace.owner, undefined, { sid: "s5" })).text),
          connectLine
        );
        // Inside the first week every sign-in shows it, a fifth included, and Later sticks for the
        // sign-in that pressed it alone.
        yield* sql`UPDATE users SET created_at = now() WHERE id = ${workspace.owner.id}`;
        assert.isTrue(yield* shown(workspace.owner, "s6"));
        const later = yield* request(
          "/guide/later",
          workspace.owner,
          { user: workspace.owner.id },
          { origin: PUBLIC_BASE_URL, sid: "s6" }
        );
        assert.strictEqual(later.status, 303);
        assert.isFalse(yield* shown(workspace.owner, "s6"));
        assert.isTrue(yield* shown(workspace.owner, "s7"));
        // A connected person's sign-ins count too, so revoking every key later never reopens it.
        yield* sql`UPDATE machine_tokens SET revoked_at = NULL WHERE user_id = ${workspace.member.id}`;
        for (const sid of ["m1", "m2", "m3", "m4"]) yield* shown(workspace.member, sid);
        yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.member.id}`;
        assert.isFalse(yield* shown(workspace.member, "m5"));
      })
  );

  it.effect("counts two new sign-ins arriving at once as two, not both third", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.owner.id}`;
      yield* sql`UPDATE users SET created_at = now() - interval '8 days' WHERE id = ${workspace.owner.id}`;
      const shown = (sid: string) =>
        request("/", workspace.owner, undefined, { sid }).pipe(
          Effect.flatMap((response) => response.text),
          Effect.map(finalStep)
        );
      yield* shown("c1");
      yield* shown("c2");
      const both = yield* Effect.all([shown("c3"), shown("c4")], { concurrency: 2 });
      assert.sameMembers(both, [true, false]);
    })
  );

  it.effect("opens New patch over Home, with a starter line once connected, else the steps", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      const connected = yield* request("/?new", workspace.member);
      assert.strictEqual(connected.status, 200);
      const html = yield* connected.text;
      assert.strictEqual(heading(html), "Home");
      assert.include(html, "<title>New patch – Home – Northwind</title>");
      assert.match(html, /<div class="app"[^>]*\binert(?:\s|>)/);
      assert.include(html, 'id="new-patch" role="dialog"');
      // Close and Escape lead back to Home.
      assert.include(html, 'data-dialog data-close="/"');
      assert.include(html, 'data-copy="Use Patchy to build Northwind a tool that …"');
      assert.include(text(html), "Your agent is set up on Portal test machine");
      assert.isTrue(links(html).some((link) => link.href === "/agents/computer"));
      assert.deepStrictEqual(steps(html), []);

      // Not yet connected, it holds the Final step's steps and line, and stands in for the Final
      // step, with Home's Connect behind it.
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.owner.id}`;
      const setup = yield* (yield* request("/?new", workspace.owner)).text;
      assert.include(setup, 'id="new-patch" role="dialog"');
      assert.isFalse(finalStep(setup));
      assert.deepStrictEqual(steps(setup), [
        ["current", "Give your agent this line"],
        ["later", "Confirm it’s you"]
      ]);
      assert.strictEqual(lineOf(setup), lineOf(yield* (yield* request("/", workspace.owner)).text));
      assert.include(text(setup), connectLine);
      assert.include(setup, '<script defer src="/assets/guide.js"></script>');
      // After Later, Home watches for the first publication, but not while the steps are up and
      // follow the agent themselves.
      yield* post("/guide/later", workspace.owner, { user: workspace.owner.id });
      assert.include(yield* (yield* request("/", workspace.owner)).text, 'data-mode="watch"');
      const regions = (yield* (yield* request("/?new", workspace.owner)).text).match(
        /data-guide-steps/g
      );
      assert.lengthOf(regions ?? [], 1);
    })
  );

  it.effect("follows a person's setup on /guide and /guide/steps from Patchy's records", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.owner.id}`;
      const page = yield* (yield* request("/guide", workspace.owner)).text;
      assert.strictEqual(heading(page), "Final step");
      assert.isTrue(links(page).some((link) => link.href === "/" && link.text === "Home"));
      assert.isFalse(finalStep(page));
      assert.notInclude(page, "/guide/later");
      const state = (html: string) => html.match(/data-state="([a-z]+)"/)?.[1];
      assert.strictEqual(
        state(yield* (yield* request("/guide/steps", workspace.owner)).text),
        "waiting"
      );

      // Connected: /guide sends them Home, and the steps say they're set. The key was made just
      // before the test clock's now, so what the member publishes next counts as since then.
      yield* sql`UPDATE machine_tokens SET created_at = to_timestamp(${1_767_225_600 - 3600})
        WHERE user_id = ${workspace.member.id}`;
      const guide = yield* request("/guide", workspace.member);
      assert.strictEqual(guide.status, 303);
      assert.strictEqual(guide.headers.location, "/");
      const connected = yield* (yield* request("/guide/steps", workspace.member)).text;
      assert.strictEqual(state(connected), "connected");
      assert.include(text(connected), "You’re set");
      assert.deepStrictEqual(steps(connected), [
        ["done", "Give your agent this line"],
        ["done", "Confirm it’s you"]
      ]);

      // The first publication after connecting is the live note, a welcome page by its name.
      yield* publish(workspace.member, "welcome");
      const live = yield* (yield* request("/guide/steps", workspace.member)).text;
      assert.strictEqual(state(live), "live");
      assert.include(text(live), "Your welcome page is live");
      const watch = yield* (yield* request("/guide/steps?mode=watch", workspace.member)).text;
      assert.strictEqual(state(watch), "live");
      assert.notInclude(watch, 'class="steps"');
      // Home's watch puts in Home's one-line notice, not the steps'.
      assert.include(watch, 'class="notice notice-info"');
      assert.include(text(watch), "Your welcome page is live");
      assert.notInclude(text(watch), "To change it");
    })
  );

  it.effect(
    "shows Home and the way back when its owner can no longer open their first publication",
    () =>
      Effect.gen(function* () {
        const workspace = yield* company();
        const sql = yield* SqlClient.SqlClient;
        const teams = yield* Teams.Teams;
        // Connected ten minutes ago, so Home still watches for the first publication.
        yield* sql`UPDATE machine_tokens SET created_at = to_timestamp(${1_767_225_600 - 600})
        WHERE user_id = ${workspace.member.id}`;
        const viewer = { companyId: workspace.id, actorId: workspace.admin.id };
        const team = yield* teams.create({ ...viewer, name: "First publication" });
        const members = (added: boolean) =>
          teams.setMemberships({
            ...viewer,
            teamId: team.id,
            ...(added ? { add: [workspace.member.id] } : { remove: [workspace.member.id] })
          });
        yield* members(true);
        yield* publish(workspace.member, "team-first", {
          audience: { kind: "teams", teamIds: [team.id] }
        });
        yield* members(false);

        const home = yield* request("/", workspace.member);
        assert.strictEqual(home.status, 200);
        assert.strictEqual(heading(yield* home.text), "Home");
        const live = yield* (yield* request("/guide/steps", workspace.member)).text;
        assert.include(live, 'data-state="live"');
        assert.isTrue(
          links(live).some(
            (link) => link.href === cardPath("team-first") && link.text === "View patch"
          )
        );
        const watch = yield* (yield* request("/guide/steps?mode=watch", workspace.member)).text;
        // The card, not the address it can't open.
        assert.deepStrictEqual(
          links(watch).map((link) => link.href),
          [cardPath("team-first")]
        );
      })
  );

  it.effect("follows the setup line's link through the agent's fetch, login and key", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.owner.id}`;
      const value = lineOf(yield* (yield* request("/", workspace.owner)).text).split("?s=")[1]!;
      assert.lengthOf(
        events.filter(
          (event) => event.name === "setup.line_shown" && event.principalId === workspace.owner.id
        ),
        1
      );
      const state = Effect.gen(function* () {
        const html = yield* (yield* request("/guide/steps", workspace.owner)).text;
        return [html.match(/data-state="([a-z_-]+)"/)?.[1], text(html)] as const;
      });
      assert.strictEqual((yield* state)[0], "waiting");
      yield* SetupLinks.pickUp(value);
      const [picked, pickedText] = yield* state;
      assert.strictEqual(picked, "picked_up");
      assert.include(pickedText, "Your agent opened the line");
      const logins = yield* DeviceLogins.DeviceLogins;
      const login = yield* logins.start({ machineNameHint: "laptop", setupLink: value });
      const [pending, pendingText] = yield* state;
      assert.strictEqual(pending, "login_pending");
      // The login's own confirmation, right in the steps, still asking for the code check.
      assert.include(pendingText, "A computer wants to publish as you");
      assert.include(pendingText, `Does your agent show ${login.userCode} ?`);
      const fragment = yield* request("/guide/steps", workspace.owner);
      // The fragment carries a confirmation, so nothing may frame it, and the script reloads
      // rather than swap in a fragment for whichever account signed in since.
      assert.include(fragment.headers["content-security-policy"] ?? "", "frame-ancestors 'none'");
      const form = yield* fragment.text;
      assert.include(form, `data-viewer="${workspace.owner.id}"`);
      assert.include(form, `<input type="hidden" name="setup" value="${value}">`);
      // Not me answers even when the name was cleared: the form leaves validation to Patchy.
      assert.include(form, 'action="/login/device" novalidate data-inline-confirm>');
      assert.include(
        form,
        '<button class="btn" type="submit" name="action" value="deny">Not me</button>'
      );
      yield* logins.confirm({
        userCode: login.userCode,
        userId: workspace.owner.id,
        machineName: "Laptop"
      });
      assert.strictEqual((yield* state)[0], "confirming");
      yield* logins.poll(login.deviceCode);
      assert.strictEqual((yield* state)[0], "connected");

      // A second login with a fresh line contests it; Get a new line starts over.
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.admin.id}`;
      const first = lineOf(yield* (yield* request("/guide", workspace.admin)).text);
      const link = first.split("?s=")[1]!;
      yield* logins.start({ machineNameHint: "laptop", setupLink: link });
      yield* logins.start({ machineNameHint: "elsewhere", setupLink: link });
      const contested = yield* (yield* request("/guide/steps", workspace.admin)).text;
      assert.include(contested, 'data-state="fallback-contested"');
      assert.include(text(contested), "Two computers used this line");
      assert.strictEqual(
        (yield* request("/guide/new-line", workspace.admin, { user: workspace.admin.id })).status,
        403
      );
      assert.strictEqual(
        (yield* post("/guide/new-line", workspace.admin, { user: workspace.owner.id })).status,
        409
      );
      const renewed = yield* post("/guide/new-line", workspace.admin, { user: workspace.admin.id });
      assert.strictEqual(renewed.status, 303);
      assert.strictEqual(renewed.headers.location, "/guide");
      const next = lineOf(yield* (yield* request("/guide", workspace.admin)).text);
      assert.notStrictEqual(next, first);
      assert.include(
        yield* (yield* request("/guide/steps", workspace.admin)).text,
        'data-state="waiting"'
      );

      // A login left unanswered shows as expired once it runs out, with no poll or start after.
      yield* logins.start({ machineNameHint: "laptop", setupLink: next.split("?s=")[1]! });
      assert.include(
        yield* (yield* request("/guide/steps", workspace.admin)).text,
        'data-state="login_pending"'
      );
      yield* TestClock.adjust("11 minutes");
      assert.include(
        yield* (yield* request("/guide/steps", workspace.admin)).text,
        'data-state="fallback-expired"'
      );
    }).pipe(Effect.provide(DeviceLogins.layer))
  );

  it.effect("names the first patch on Home for a day, in one line", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      yield* publish(workspace.admin, "crm");
      const mine = yield* publish(workspace.member, "lead-tracker", { title: "Lead <tracker>" });
      const shipped = yield* (yield* request("/", workspace.member)).text;
      assert.include(shipped, "Lead &lt;tracker&gt; is live");
      assert.notInclude(text(shipped), "Your first patch is live");
      assert.isTrue(
        links(shipped).some(
          (link) => link.href === `/${workspace.handle}/lead-tracker` && link.text === "Open"
        )
      );
      assert.include(shipped, 'aria-label="Copy link to Lead &lt;tracker&gt;"');
      assert.notInclude(
        text(yield* (yield* request(cardPath(mine.name), workspace.member)).text),
        "is live"
      );
      yield* TestClock.adjust(DAY);
      assert.notInclude(text(yield* (yield* request("/", workspace.member)).text), "is live");
    })
  );

  it.effect("calls a patch by its title, less the company its own HTML ends it with", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      yield* publish(workspace.owner, "pipeline", { title: "Pipeline · Northwind" });
      yield* publish(workspace.admin, "harbor", { title: "Docks · Harbor Works" });
      const shown = (html: string) =>
        [...html.matchAll(/<a class="row-link" href="\/[^/"]+\/[a-z-]+">([\s\S]*?)<\/a>/g)].map(
          (match) => text(match[1]!)
        );
      const home = yield* (yield* request("/", workspace.owner)).text;
      assert.deepStrictEqual(shown(sectionOf(home, "pages")), ["Docks · Harbor Works", "Pipeline"]);
      assert.include(text(home), "Pipeline is live");
      assert.deepStrictEqual(shown(yield* (yield* request("/patches", workspace.owner)).text), [
        "Docks · Harbor Works",
        "Pipeline"
      ]);
    })
  );

  it.effect("tells an owner whose only patches are off that nothing is live", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const patch = yield* publish(workspace.owner, "shelved-tool");
      yield* (yield* Patches.Patches).retire(patch.patchId, actor(workspace.owner));
      for (const person of [workspace.owner, workspace.member]) {
        const html = yield* (yield* request("/", person)).text;
        assert.strictEqual(heading(html), "Home");
        assert.include(text(sectionOf(html, "patches")), "Nothing is live");
        assert.isTrue(links(html).some((link) => link.href === "/patches?show=off"));
        assert.strictEqual(sectionOf(html, "tools"), "");
        assert.strictEqual(sectionOf(html, "pages"), "");
      }
      // A company with nothing at all says so, and offers its admins the people to build for.
      const empty = yield* company();
      const admin = yield* (yield* request("/", empty.admin)).text;
      assert.include(text(sectionOf(admin, "patches")), "No patches yet");
      const invite = (html: string) =>
        links(sectionOf(html, "patches")).some(
          (link) => link.href === "/settings/people" && link.text === "Invite people"
        );
      assert.isTrue(invite(admin));
      assert.isFalse(invite(yield* (yield* request("/", empty.member)).text));
    })
  );

  it.effect("fills Your usual from the viewer's own opens of the last 30 days alone", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const patches = yield* Patches.Patches;
      const [alpha, bravo, charlie, delta, echo] = yield* Effect.forEach(
        ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india"],
        (name) => publish(workspace.admin, name)
      );
      for (let visit = 0; visit < 3; visit++) yield* patches.recordVisit(echo!.patchId);
      yield* patches.recordVisit(delta!.patchId);
      const open = (person: Person, patch: Patches.Recorded, times = 1) =>
        Effect.forEach(Array.from({ length: times }), () =>
          patches.recordOpen(person.id, patch.patchId, patch.versionId)
        );

      // No opens: the company's most visited, by title after visits, each saying what and whose.
      const popular = yield* (yield* request("/", workspace.member)).text;
      assert.include(text(popular), "Popular at Northwind");
      assert.deepStrictEqual(names(popular, "usual"), ["echo", "delta", "alpha", "bravo"]);
      assert.include(text(sectionOf(popular, "usual")), "echo Page · Sam");

      // Opened 31 days ago, it has left; once they open anything, the company's picks give way.
      yield* open(workspace.member, charlie!, 5);
      yield* TestClock.adjust(31 * DAY);
      yield* open(workspace.member, bravo!);
      // Another member's opens never move this one's.
      yield* open(workspace.owner, alpha!, 9);
      const usual = yield* (yield* request("/", workspace.member)).text;
      assert.include(text(usual), "Your usual");
      assert.deepStrictEqual(names(usual, "usual"), ["bravo"]);
      assert.notInclude(text(usual), "Popular at Northwind");

      // A rename keeps the opens; retiring takes the patch off Home.
      yield* publish(workspace.admin, "bravo-two", { intent: "update", patchId: bravo!.patchId });
      yield* patches.retire(echo!.patchId, actor(workspace.admin));
      const after = yield* (yield* request("/", workspace.member)).text;
      assert.deepStrictEqual(names(after, "usual"), ["bravo-two"]);
      assert.notInclude(names(after, "pages"), "echo");

      // Below eight live patches Home reads whole, without Your usual.
      yield* patches.retire(delta!.patchId, actor(workspace.admin));
      const short = yield* (yield* request("/", workspace.member)).text;
      assert.strictEqual(sectionOf(short, "usual"), "");
      assert.lengthOf(names(short, "pages"), 7);
    })
  );

  it.effect(
    "lists every live tool A–Z under Tools, with its owner, its calls to who manages it and Share",
    () =>
      Effect.gen(function* () {
        const workspace = yield* company();
        yield* publishTier2(workspace.owner, "quiet-tool");
        const busy = yield* publishTier2(workspace.owner, "busy-tool");
        yield* publish(workspace.owner, "site-notes");
        yield* publishTier2(workspace.member, "their-tool");
        yield* invoke(seedOf(workspace.id, busy), workspace.member, {
          handler: "visits.load",
          kind: "query"
        });

        const html = yield* (yield* request("/", workspace.owner)).text;
        const tools = sectionOf(html, "tools");
        assert.deepStrictEqual(names(html, "tools"), ["busy-tool", "quiet-tool", "their-tool"]);
        // The calls show on the rows the viewer manages; a colleague's row leaves them out.
        assert.include(text(tools), "Patch Owner Failures (24 h) Share Actions BT busy-tool");
        assert.include(text(tools), "busy-tool Find the right person P You None");
        assert.include(text(tools), "quiet-tool Find the right person P You No calls yet");
        assert.include(text(tools), "their-tool Find the right person A Alex");
        assert.notInclude(text(tools), "Alex No calls yet");
        // Share opens the dialog over Home from the viewer's own rows, and only theirs.
        const shares = links(tools).filter((link) => link.href.startsWith("/?share="));
        assert.sameMembers(
          [...new Set(shares.map((link) => link.href))],
          ["/?share=busy-tool", "/?share=quiet-tool"]
        );
        assert.include(menuItems(html, `tools-${busy.patchId}`), "Share…");
        // No New, Yours or From colleagues.
        for (const gone of ["new", "yours", "colleagues"])
          assert.strictEqual(sectionOf(html, gone), "", gone);
        // A member sees the calls of their own alone; an admin manages every tool.
        const member = text(
          sectionOf(yield* (yield* request("/", workspace.member)).text, "tools")
        );
        assert.include(member, "their-tool Find the right person A You No calls yet");
        assert.notInclude(member, "Priya None");
        const admin = text(sectionOf(yield* (yield* request("/", workspace.admin)).text, "tools"));
        assert.include(admin, "busy-tool Find the right person P Priya None");
        assert.include(admin, "their-tool Find the right person A Alex No calls yet");
      })
  );

  it.effect("dots a colleague's tool under Tools until the viewer opens it", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const desk = yield* publishTier2(workspace.owner, "desk-booker");
      yield* publishTier2(workspace.member, "my-tool");
      const before = yield* (yield* request("/", workspace.member)).text;
      assert.deepStrictEqual(dotted(before, "tools"), ["desk-booker"]);
      assert.include(
        sectionOf(before, "tools"),
        `/desk-booker">${unopenedName("desk-booker")}</a>`
      );
      yield* (yield* Patches.Patches).recordOpen(workspace.member.id, desk.patchId, desk.versionId);
      assert.deepStrictEqual(
        dotted(yield* (yield* request("/", workspace.member)).text, "tools"),
        []
      );
    })
  );

  it.effect(
    "lists each owner's newest page of the last 14 days under Pages, with the rest a press away",
    () =>
      Effect.gen(function* () {
        const workspace = yield* company();
        const teams = yield* Teams.Teams;
        const listed = (html: string) =>
          [...html.matchAll(/<a class="row-link" href="\/[^/"]+\/([a-z0-9-]+)"/g)].map(
            (match) => match[1]!
          );
        yield* publishTier2(workspace.admin, "desk-booker");
        const old = yield* publish(workspace.owner, "old-notes");
        yield* TestClock.adjust(15 * DAY);
        for (const day of ["mon", "tue", "wed", "thu", "fri", "sat"]) {
          yield* publish(workspace.owner, `notes-${day}`);
          yield* TestClock.adjust(60_000);
        }
        yield* publish(workspace.member, "lunch-poll");
        // The member's too, on a team the admin isn't on: they manage it but can't open it.
        const by = { companyId: workspace.id, actorId: workspace.admin.id };
        const kitchen = yield* teams.create({ ...by, name: "Kitchen" });
        yield* teams.setMemberships({ ...by, teamId: kitchen.id, add: [workspace.member.id] });
        yield* publish(workspace.member, "kitchen-rota", {
          audience: { kind: "teams", teamIds: [kitchen.id] }
        });

        const home = yield* (yield* request("/", workspace.admin)).text;
        // Home lists only what the admin can open, so neither Tools nor Pages has it.
        assert.notInclude(home, "kitchen-rota");
        // Newest first, one row per owner: six pages today are one row ending "+5 more".
        assert.deepStrictEqual(names(home, "pages"), ["lunch-poll", "notes-sat"]);
        const pages = sectionOf(home, "pages");
        assert.include(text(pages), "notes-sat Priya · 1 minute ago · +5 more");
        const more = links(pages).find((link) => link.text === "+5 more")!;
        assert.strictEqual(more.href, `/patches?show=pages&amp;owner=${workspace.owner.id}`);
        // It opens that owner's pages, the one from 15 days ago too.
        const theirs = listed(
          yield* (yield* request(more.href.replaceAll("&amp;", "&"), workspace.admin)).text
        );
        assert.lengthOf(theirs, 7);
        assert.include(theirs, "old-notes");

        // All N pages names what its link lists: the page out of the window, and the one the
        // admin manages but can't open, included.
        const all = links(pages).find((link) => link.text.startsWith("All "))!;
        assert.deepStrictEqual(all, { href: "/patches?show=pages", text: "All 9 pages" });
        const listing = listed(yield* (yield* request(all.href, workspace.admin)).text);
        assert.lengthOf(listing, 9);
        assert.includeMembers(listing, ["old-notes", "kitchen-rota"]);

        // Republishing an old page brings it back as its owner's newest.
        yield* TestClock.adjust(60_000);
        yield* publish(workspace.owner, "old-notes", { intent: "update", patchId: old.patchId });
        const back = yield* (yield* request("/", workspace.admin)).text;
        assert.deepStrictEqual(names(back, "pages"), ["old-notes", "lunch-poll"]);
        assert.include(text(sectionOf(back, "pages")), "old-notes Priya · just now · +6 more");

        // Two weeks on, nothing is in the window and Pages is only its link.
        yield* TestClock.adjust(15 * DAY);
        const later = sectionOf(yield* (yield* request("/", workspace.admin)).text, "pages");
        assert.deepStrictEqual(names(later, "pages"), []);
        assert.strictEqual(text(later), "Pages All 9 pages");
      })
  );

  it.effect("puts every page in the main column, however old, when nothing live is a tool", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      yield* publish(workspace.owner, "ancient");
      yield* TestClock.adjust(60 * DAY);
      const first = yield* publish(workspace.member, "page-01");
      for (let index = 2; index <= 12; index++) {
        yield* TestClock.adjust(60_000);
        yield* publish(workspace.member, `page-${String(index).padStart(2, "0")}`);
      }
      const home = yield* (yield* request("/", workspace.admin)).text;
      assert.strictEqual(sectionOf(home, "tools"), "");
      assert.notInclude(home, `class="main-rail"`);
      // The first twelve, newest first and one row each, then All N pages.
      assert.deepStrictEqual(
        names(home, "pages"),
        Array.from({ length: 12 }, (_, index) => `page-${String(12 - index).padStart(2, "0")}`)
      );
      assert.isTrue(
        links(sectionOf(home, "pages")).some(
          (link) => link.href === "/patches?show=pages" && link.text === "All 13 pages"
        )
      );
      // With one fewer, the oldest is there too, dated.
      yield* (yield* Patches.Patches).retire(first.patchId, actor(workspace.admin));
      const short = text(sectionOf(yield* (yield* request("/", workspace.admin)).text, "pages"));
      assert.include(short, "ancient Priya · 1 Jan");
    })
  );

  it.effect(
    "dots a colleague's live patch until the viewer opens it, alike on Home and All patches",
    () =>
      Effect.gen(function* () {
        const workspace = yield* company();
        const patches = yield* Patches.Patches;
        const notes = yield* publish(workspace.owner, "team-notes");
        yield* publish(workspace.owner, "press-kit", { audience: { kind: "public" } });
        yield* publishTier2(workspace.admin, "desk-booker");
        const shelved = yield* publish(workspace.owner, "old-crm");
        yield* patches.retire(shelved.patchId, actor(workspace.owner));
        yield* publish(workspace.member, "my-notes");
        const lunch = yield* publish(workspace.admin, "lunch-poll");
        yield* patches.recordOpen(workspace.member.id, lunch.patchId, lunch.versionId);
        const page = (path: string) =>
          Effect.flatMap(request(path, workspace.member), (response) => response.text);

        // Never the viewer's own, an opened one or a retired one, under any filter or search.
        const all = yield* page("/patches");
        assert.deepStrictEqual(dotted(all), ["desk-booker", "press-kit", "team-notes"]);
        assert.deepStrictEqual(dotted(yield* page("/patches?show=tools")), ["desk-booker"]);
        assert.deepStrictEqual(dotted(yield* page("/patches?show=pages")), [
          "press-kit",
          "team-notes"
        ]);
        assert.deepStrictEqual(dotted(yield* page("/patches?show=yours")), []);
        const off = yield* page("/patches?show=off");
        assert.include(off, "/patches/old-crm");
        assert.deepStrictEqual(dotted(off), []);
        assert.deepStrictEqual(dotted(yield* page("/patches?q=notes")), ["team-notes"]);
        // Home marks the same ones where it lists them, never the viewer's own. Pages holds each
        // owner's newest, so team-notes waits behind press-kit's "+1 more".
        const home = yield* page("/");
        assert.deepStrictEqual(dotted(home, "tools"), ["desk-booker"]);
        assert.deepStrictEqual(names(home, "pages"), ["lunch-poll", "my-notes", "press-kit"]);
        assert.deepStrictEqual(dotted(home, "pages"), ["press-kit"]);

        // Opening it clears it.
        yield* patches.recordOpen(workspace.member.id, notes.patchId, notes.versionId);
        assert.deepStrictEqual(dotted(yield* page("/patches")), ["desk-booker", "press-kit"]);
        // Its owner never sees it on their own.
        const owner = yield* (yield* request("/patches", workspace.owner)).text;
        assert.deepStrictEqual(dotted(owner), ["desk-booker", "lunch-poll", "my-notes"]);
      })
  );

  it.effect("lists what other companies shared with the viewer, and who, on an empty company", () =>
    Effect.gen(function* () {
      const guests = yield* company();
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE companies SET name = 'Harbor Works' WHERE id = ${workspace.id}`;
      const patch = yield* publish(workspace.owner, "site-notes", { title: "Site notes" });
      yield* (yield* GuestGrants.GuestGrants).share({
        patchId: patch.patchId,
        actor: actor(workspace.owner),
        email: guests.member.email
      });
      const html = yield* (yield* request("/", guests.member)).text;
      assert.include(text(sectionOf(html, "patches")), "No patches yet");
      assert.include(html, '<section class="section" id="shared" aria-labelledby="shared-title">');
      assert.include(
        text(sectionOf(html, "shared")),
        "Shared with you Site notes Harbor Works · shared by Priya"
      );
      assert.deepStrictEqual(names(html, "shared"), ["site-notes"]);
      // It carries the dot until its guest opens it.
      assert.deepStrictEqual(dotted(html, "shared"), ["site-notes"]);
      yield* (yield* Patches.Patches).recordOpen(guests.member.id, patch.patchId, patch.versionId);
      const opened = yield* (yield* request("/", guests.member)).text;
      assert.deepStrictEqual(names(opened, "shared"), ["site-notes"]);
      assert.deepStrictEqual(dotted(opened, "shared"), []);
    })
  );

  it.effect("sends a search to All patches", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const found = yield* request("/?q=report%20tool", workspace.member);
      assert.strictEqual(found.status, 308);
      assert.strictEqual(found.headers.location, "/patches?q=report%20tool");
      // Old links to the index still land.
      assert.strictEqual((yield* request("/?all=1", workspace.member)).status, 200);
    })
  );

  it.effect("offers Pin and About on Tools' and Pages' menus, and Settings to managers", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const page = yield* publish(workspace.owner, "office-map");
      const tool = yield* publishTier2(workspace.owner, "desk-booker");
      for (const [person, shown] of [
        [workspace.member, false],
        [workspace.owner, true],
        [workspace.admin, true]
      ] as const) {
        const html = yield* (yield* request("/", person)).text;
        for (const [patch, list] of [
          [page, "pages"],
          [tool, "tools"]
        ] as const) {
          const menu = menuItems(html, `${list}-${patch.patchId}`);
          assert.include(
            menu,
            `Pin patch Open in a new tab Copy link${shown ? " Share…" : ""} About this patch`,
            list
          );
          assert.strictEqual(menu.includes("Settings"), shown, list);
        }
        assert.isTrue(links(html).some((link) => link.href === cardPath(tool.name)));
      }
    })
  );

  it.effect("calls a patch by its title on Home's rows and menus", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const titled = yield* publish(workspace.owner, "office-map", {
        title: "Office <map>",
        description: "Find a desk. Keep the second sentence on the card.",
        filename: null,
        manifest: { ...manifest, name: "office-map", tier: 2, handlers: {} },
        server: { objectKey: "patches/office-map/server.js", sha256: sha256("map"), bytes: 0 }
      });
      const unopened = yield* (yield* request("/", workspace.member)).text;
      assert.include(unopened, `/office-map">${unopenedName("Office <map>")}</a>`);
      // Opened, it reads as plain text.
      yield* (yield* Patches.Patches).recordOpen(
        workspace.member.id,
        titled.patchId,
        titled.versionId
      );
      const home = yield* (yield* request("/", workspace.member)).text;
      assert.include(home, `/office-map">Office &lt;map&gt;</a>`);
      assert.include(menuItems(home, `tools-${titled.patchId}`), "Office &lt;map&gt;");
      assert.include(text(home), "Office &lt;map&gt; Find a desk");
      assert.notInclude(text(home), "Keep the second sentence");
    })
  );

  it.effect("puts an owner's tools that failed in the last 24 hours first, with their log", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const failing = yield* publishTier2(workspace.owner, "client-health");
      const fine = yield* publishTier2(workspace.owner, "web-analytics");
      yield* invoke(seedOf(workspace.id, failing), workspace.member, {
        handler: "accounts.burn",
        kind: "action",
        outcome: "failure"
      });
      yield* TestClock.adjust(2 * DAY);
      for (let index = 0; index < 3; index++)
        yield* invoke(seedOf(workspace.id, failing), workspace.member, {
          handler: "accounts.burn",
          kind: "action",
          outcome: "handler_error",
          outcomeCode: "warehouse_timeout"
        });
      yield* invoke(seedOf(workspace.id, fine), workspace.member, {
        handler: "visits.load",
        kind: "action"
      });

      // The owner's Home leads with it, counting only the last day, with its failed log.
      const home = yield* (yield* request("/", workspace.owner)).text;
      assert.isTrue(home.indexOf('id="attention"') < home.indexOf('id="tools"'));
      assert.deepStrictEqual(names(home, "attention"), ["client-health"]);
      assert.include(
        text(sectionOf(home, "attention")),
        "client-health 3 calls failed in the last 24 hours View log"
      );
      assert.isTrue(
        links(sectionOf(home, "attention")).some(
          (link) => link.href === "/patches/client-health/log?outcome=failed"
        )
      );
      assert.include(
        text(sectionOf(home, "tools")),
        "client-health Find the right person 3 failed P You 3 failed"
      );
      // As on All patches, the count opens the failed log, in its column and under the name.
      assert.lengthOf(
        links(sectionOf(home, "tools")).filter(
          (link) => link.href === "/patches/client-health/log?outcome=failed"
        ),
        2
      );
      // An admin manages it but doesn't own it; neither they nor a member are asked to fix it.
      for (const person of [workspace.member, workspace.admin])
        assert.strictEqual(sectionOf(yield* (yield* request("/", person)).text, "attention"), "");
    })
  );

  it.effect("offers Reconnect for the viewer's own app or computer whose access ended", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      const owner = workspace.owner.id;
      // A computer ends by Patchy's clock, 30 days after its last use; an app by the database's.
      const daysAgo = (days: number) => (1_767_225_600_000 - days * DAY) / 1_000;
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${owner}`;
      yield* sql`INSERT INTO machine_tokens (id, user_id, name, token_hash, created_at, expires_at, last_used_at)
        VALUES ('tok_old_thinkpad', ${owner}, 'Old ThinkPad', 'hash:tok_old_thinkpad',
          to_timestamp(${daysAgo(50)}), to_timestamp(${daysAgo(-40)}), to_timestamp(${daysAgo(40)}))`;
      yield* sql`INSERT INTO agent_connections (id, user_id, client_id, client_name, client_site, created_at, last_used_at)
        VALUES ('agc_old_chatgpt', ${owner}, 'https://chatgpt.com/oauth', 'ChatGPT', 'chatgpt.com',
          now() - interval '60 days', now() - interval '35 days')`;
      yield* post("/guide/later", workspace.owner, { user: owner });

      const home = yield* (yield* request("/", workspace.owner)).text;
      const attention = sectionOf(home, "attention");
      assert.match(text(attention), /ChatGPT Access ended \d+ \w+.* Reconnect/);
      // Each leads with its mark, as Your agents draws it: ChatGPT's is OpenAI's logo.
      assert.match(attention, /<span class="im im-logo" aria-hidden="true"><svg [^]*?>ChatGPT</);
      assert.match(text(attention), /Old ThinkPad Access ended \d+ \w+.* Reconnect/);
      assert.includeDeepMembers(
        links(attention).filter((link) => link.text === "Reconnect"),
        [
          { href: "/agents/connect?app=chatgpt", text: "Reconnect" },
          { href: "/agents/computer", text: "Reconnect" }
        ]
      );
      // The computer's Reconnect stands in for Connect your agent.
      assert.notInclude(text(home), connectLine);
      // Only the viewer's own: a colleague's Home says nothing of them.
      assert.strictEqual(
        sectionOf(yield* (yield* request("/", workspace.member)).text, "attention"),
        ""
      );
    })
  );

  it.effect("asks an admin to fix a connection that stopped, and leaves members out of it", () =>
    Effect.gen(function* () {
      const workspace = yield* company("cmp_portal_home");
      const admin = yield* (yield* request("/", workspace.admin)).text;
      // It leads with its integration's mark, as Integrations draws it: a mailbox's envelope.
      assert.match(
        sectionOf(admin, "attention"),
        /<span class="im" aria-hidden="true"><svg viewBox="0 0 24 24"[^]*?>imap\/support</
      );
      assert.include(
        text(sectionOf(admin, "attention")),
        "imap/support Paused: the mail server refused the password Replace password…"
      );
      assert.isTrue(
        links(sectionOf(admin, "attention")).some(
          (link) =>
            link.href === "/settings/integrations/con_home_mailbox/rotate" &&
            link.text === "Replace password…"
        )
      );
      assert.strictEqual(
        sectionOf(yield* (yield* request("/", workspace.member)).text, "attention"),
        ""
      );
    })
  );

  it.effect("moves a patch between a tool and a page with its tier", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const page = yield* publish(workspace.owner, "grows-up", {
        manifest: { ...manifest, name: "grows-up", tier: 1 }
      });
      // A page lists under Pages; with no live tool there is no Tools.
      const before = yield* (yield* request("/", workspace.owner)).text;
      assert.deepStrictEqual(names(before, "pages"), ["grows-up"]);
      assert.strictEqual(sectionOf(before, "tools"), "");
      yield* publish(workspace.owner, page.name, {
        intent: "update",
        patchId: page.patchId,
        filename: null,
        manifest: { ...manifest, name: page.name, tier: 2, handlers: {} },
        server: {
          objectKey: `patches/${page.patchId}/grows-up.server.js`,
          sha256: sha256(""),
          bytes: 0
        }
      });
      // A tool lists under Tools, and with no live page there is no Pages.
      const after = yield* (yield* request("/", workspace.owner)).text;
      assert.include(
        text(sectionOf(after, "tools")),
        "grows-up Find the right person P You No calls yet"
      );
      assert.strictEqual(sectionOf(after, "pages"), "");
    })
  );
});
