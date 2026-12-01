import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import { Companies, Teams, Users } from "@patchy/companies";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { idFor } from "@patchy/core";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Models from "./Models.js";

/**
 * A role's Edit and every Models write, as an admin makes them while other people's changes land:
 * an edit lands whole or not at all, a stale form is refused, Save anyway confirms only what it
 * showed, and a write by someone no longer an admin changes nothing.
 */

const models = "/settings/integrations/models";
/** A dialog over the page, and the address it posts to. */
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;

type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;

/** A company with an OpenAI key, a text role on it and a second key, and its Models events. */
const setup = Effect.fn(function* (handle: string) {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const main = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make("sk-edit-main")
  });
  const backup = yield* store.connectProvider({
    ...who,
    provider: "openai",
    handle: "backup",
    credentials: Redacted.make("sk-edit-backup")
  });
  const role = yield* store.createRole({
    ...who,
    handle: "writer",
    kind: "text",
    description: "Writes notes",
    providerId: main.id,
    model: "gpt-5-mini"
  });
  const roleNow = Effect.flatMap(store.get(who.companyId, role.id), (row) =>
    row.integration === "models" ? Effect.succeed(row) : Effect.die("not a role")
  );
  const changes = () =>
    Pages.events.flatMap((event) =>
      event.name === "models.changed" && event.companyId === owner.company.id
        ? [`${event.properties.change} ${event.properties.integration}`]
        : []
    );
  return { owner, store, who, main, backup, role, roleNow, changes };
});

/** A live patch of the owner's whose current version declares `role`, by `id` where given. */
const declare = Effect.fn(function* (
  owner: Owner,
  name: string,
  role: { readonly id: string; readonly handle: string },
  id?: string
) {
  const sql = yield* SqlClient.SqlClient;
  const patchId = id ?? `${owner.company.handle}-${name}`;
  const versionId = `${patchId}-v1`;
  const manifest = JSON.stringify({
    uses: { assist: { kind: "models", handle: role.handle, id: role.id, revision: 1 } }
  });
  yield* sql`INSERT INTO patches (id, company_id, owner_user_id, title, name)
    VALUES (${patchId}, ${owner.company.id}, ${owner.user.id}, ${name}, ${name})`;
  yield* sql`INSERT INTO patch_versions (id, patch_id, version_number, object_key,
    content_hash, file_size, created_by_machine_token_id, owner_user_id, tier, release,
    manifest_version, wire_version, schema_revision, manifest, publish_key, payload_digest,
    publish_response, publish_status)
    VALUES (${versionId}, ${patchId}, 1, ${`models/${versionId}.html`}, 'test', 1,
      ${DEV_SEED.tokenId}, ${owner.user.id}, 2, 'test', 1, 1, 0, ${manifest}::jsonb, ${versionId},
      'test', '{}'::jsonb, 201)`;
  yield* sql`UPDATE patches SET current_version_id = ${versionId} WHERE id = ${patchId}`;
});

const hidden = Pages.hidden;

/** Until a statement of this database matching `pattern` waits on a lock: this write's own. */
const waitsOn = (pattern: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (let attempt = 0; attempt < 10_000; attempt++) {
      const [row] = yield* sql<{ readonly waiting: number }>`SELECT count(*)::int AS waiting
        FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE ${pattern}`;
      if ((row?.waiting ?? 0) > 0) return;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`nothing like ${pattern} waited on a lock`);
  });
/** The value a drawn form's input holds, by its id. */
const valueOf = (html: string, id: string) =>
  html.match(new RegExp(`id="${id}"[^>]*value="([^"]*)"`))?.[1];

/** Runs `change` in a transaction of its own and holds it, uncommitted, until `release` runs. */
const inFlight = Effect.fn(function* (
  change: Effect.Effect<unknown, unknown, SqlClient.SqlClient>
) {
  const sql = yield* SqlClient.SqlClient;
  const held = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  const fiber = yield* sql
    .withTransaction(
      change.pipe(
        Effect.andThen(Deferred.succeed(held, undefined)),
        Effect.andThen(Deferred.await(released))
      )
    )
    .pipe(Effect.forkChild);
  yield* Deferred.await(held);
  return Deferred.succeed(released, undefined).pipe(Effect.andThen(Fiber.join(fiber)));
});

/** A second admin of the owner's company, then made a member: someone whose authority ended. */
const demotedAdmin = Effect.fn(function* (owner: Owner) {
  const companies = yield* Companies.Companies;
  const email = `${owner.company.handle}-former@example.com`;
  const invite = yield* companies.createInvite({
    companyId: owner.company.id,
    invitedBy: owner.user.id,
    email,
    role: "admin"
  });
  const former = yield* companies.consumeInvite({
    inviteId: invite.id,
    clerkUserId: `user_${owner.company.handle}_former`,
    email,
    name: "Former admin"
  });
  yield* (yield* Users.Users).setRole({
    companyId: owner.company.id,
    userId: former.id,
    role: "member"
  });
  return former;
});

it.layer(Pages.services(PidgeonSource.layer))("a role's Edit and every Models write", (it) => {
  it.effect(
    "an edit lands whole or not at all: refused after its first write, it leaves the role as it was",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, role, roleNow } = yield* setup("edit-whole");
        const teams = yield* Teams.Teams;
        const kept = yield* teams.create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Kept"
        });
        const going = yield* teams.create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Going"
        });
        yield* store.setAudience({
          ...who,
          id: role.id,
          audience: { kind: "teams", teamIds: [kept.id] }
        });
        const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
        // Another admin deletes the team this edit grants, holding it until released: the edit
        // checks the team, removes the old grant, then waits to grant the new one.
        const release = yield* inFlight(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM company_teams WHERE id = ${going.id}`;
          })
        );
        const saving = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, {
            ...hidden(drawn.html),
            providerId: role.role.providerId,
            model: "gpt-5-mini",
            description: "Writes every note",
            audience: "teams",
            teamIds: going.id,
            blockGuests: "1"
          })
        ).pipe(Effect.forkChild);
        yield* waitsOn("%INSERT INTO connection_team_grants%");
        yield* release;
        const response = yield* Fiber.join(saving);
        assert.strictEqual(response.status, 422);
        // The grant it removed is back, and nothing else of it landed.
        assert.deepInclude(yield* roleNow, { description: "Writes notes", blockGuests: false });
        assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), {
          kind: "teams",
          teamIds: [kept.id]
        });
      })
  );

  it.effect(
    "an Edit is drawn from one read: a save landing inside that read shows none of it, and is refused as stale",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, role, roleNow } = yield* setup("edit-snapshot");
        const team = yield* (yield* Teams.Teams).create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Elsewhere"
        });
        const before = yield* store.roleForEdit(who.companyId, role.id);
        // Another admin's save, in a fiber and on a connection of its own, lands between the
        // read's statements: after the role is read, before its audience is.
        const start = yield* Deferred.make<void>();
        const saving = yield* Deferred.await(start).pipe(
          Effect.andThen(
            store.editRole({
              ...who,
              id: role.id,
              revision: before.revision,
              providerId: role.role.providerId,
              model: "gpt-5-mini",
              description: "Saved by another admin",
              audience: { kind: "teams", teamIds: [team.id] },
              blockGuests: true
            })
          ),
          Effect.orDie,
          Effect.forkChild
        );
        let reading = false;
        let interleaved = false;
        const inside: Statement.Transformer = (statement) =>
          Effect.gen(function* () {
            const [text] = statement.compile();
            if (text.includes("REPEATABLE READ")) reading = true;
            else if (reading && !interleaved && text.includes("connection_team_grants")) {
              interleaved = true;
              yield* Deferred.succeed(start, undefined);
              yield* Fiber.join(saving);
            }
            return statement;
          });
        const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user).pipe(
          Effect.provideService(Statement.CurrentTransformer, inside)
        );
        assert.isTrue(interleaved);
        // Drawn as the role stood when the read began: its description and audience together.
        assert.strictEqual(valueOf(drawn.html, "role-description"), "Writes notes");
        assert.match(drawn.html, /name="audience" value="company" checked/);
        // Sent back as drawn, it is stale, and changes nothing the other admin saved.
        const response = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, {
            ...hidden(drawn.html),
            providerId: role.role.providerId,
            model: "gpt-5-mini",
            description: "Writes notes",
            audience: "company"
          })
        );
        assert.strictEqual(response.status, 409);
        assert.deepInclude(yield* roleNow, {
          description: "Saved by another admin",
          blockGuests: true
        });
        assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), {
          kind: "teams",
          teamIds: [team.id]
        });
      })
  );

  it.effect("a form drawn before another admin's save is refused as stale, changing nothing", () =>
    Effect.gen(function* () {
      const { owner, main, role, roleNow } = yield* setup("edit-stale");
      const first = yield* Pages.read(dialog(role.id, "edit"), owner.user);
      const second = yield* Pages.read(dialog(role.id, "edit"), owner.user);
      const save = (html: string, description: string) =>
        Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, {
            ...hidden(html),
            providerId: main.id,
            model: "gpt-5-mini",
            description,
            audience: "company"
          })
        );
      assert.strictEqual((yield* save(first.html, "From the first form")).status, 303);
      const stale = yield* save(second.html, "From the second form");
      assert.strictEqual(stale.status, 409);
      const redrawn = yield* Effect.promise(() => stale.text());
      assert.include(redrawn, "connection_changed");
      assert.strictEqual((yield* roleNow).description, "From the first form");
      // Drawn again as the role now stands, with the revision a save of it names.
      const fresh = yield* Pages.read(dialog(role.id, "edit"), owner.user);
      assert.strictEqual(valueOf(redrawn, "role-description"), "From the first form");
      assert.strictEqual(hidden(redrawn).revision, hidden(fresh.html).revision);
      assert.notStrictEqual(hidden(redrawn).revision, hidden(second.html).revision);
    })
  );

  it.effect(
    "each saved edit reports one change, and a save that changes nothing reports none",
    () =>
      Effect.gen(function* () {
        const { owner, main, backup, role, changes } = yield* setup("edit-events");
        const team = yield* (yield* Teams.Teams).create({
          companyId: owner.company.id,
          actorId: owner.user.id,
          name: "Support"
        });
        const save = Effect.fn(function* (fields: Record<string, string>) {
          const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
          const response = yield* Pages.send(
            record(role.id, "edit"),
            Pages.post(owner.user, {
              ...hidden(drawn.html),
              providerId: main.id,
              model: "gpt-5-mini",
              description: "Writes notes",
              audience: "company",
              ...fields
            })
          );
          assert.strictEqual(response.status, 303);
        });
        const before = changes().length;
        yield* save({});
        yield* save({ description: "Writes short notes" });
        yield* save({ description: "Writes short notes", blockGuests: "1" });
        yield* save({ description: "Writes short notes", audience: "teams", teamIds: team.id });
        yield* save({
          description: "Writes short notes",
          audience: "teams",
          teamIds: team.id,
          providerId: backup.id
        });
        assert.deepStrictEqual(changes().slice(before), [
          "edited models",
          "edited models",
          "edited models",
          "remapped models"
        ]);
      })
  );

  it.effect(
    "Save anyway confirms only the cut-off it showed: a changed selection or a patch published since warns again",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, main, role } = yield* setup("edit-anyway");
        const teams = yield* Teams.Teams;
        const first = yield* teams.create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "First"
        });
        const second = yield* teams.create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Second"
        });
        yield* declare(owner, "notes-desk", role);
        const fields = (teamId: string) => ({
          providerId: main.id,
          model: "gpt-5-mini",
          description: "Writes notes",
          audience: "teams",
          teamIds: teamId
        });
        const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
        const warned = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, { ...hidden(drawn.html), ...fields(first.id) })
        );
        assert.strictEqual(warned.status, 409);
        const warning = yield* Effect.promise(() => warned.text());
        assert.include(warning, "notes-desk");
        // Confirming with another team than the one warned about warns afresh.
        const switched = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, { ...hidden(warning), ...fields(second.id) })
        );
        assert.strictEqual(switched.status, 409);
        assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), { kind: "company" });
        // A patch published after the warning is shown before anything is saved.
        yield* declare(owner, "reply-desk", role);
        const later = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, { ...hidden(warning), ...fields(first.id) })
        );
        assert.strictEqual(later.status, 409);
        const fresh = yield* Effect.promise(() => later.text());
        assert.include(fresh, "reply-desk");
        assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), { kind: "company" });
        // Confirming the warning that names both saves.
        const saved = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, { ...hidden(fresh), ...fields(first.id) })
        );
        assert.strictEqual(saved.status, 303);
        assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), {
          kind: "teams",
          teamIds: [first.id]
        });
      })
  );

  it.effect(
    "Save anyway names patches by id: a renamed patch and a new one under its old name warn again",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, main, role } = yield* setup("edit-ids");
        const team = yield* (yield* Teams.Teams).create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Elsewhere"
        });
        yield* declare(owner, "notes-desk", role);
        const fields = {
          providerId: main.id,
          model: "gpt-5-mini",
          description: "Writes notes",
          audience: "teams",
          teamIds: team.id
        };
        const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
        const warned = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, { ...hidden(drawn.html), ...fields })
        );
        assert.strictEqual(warned.status, 409);
        const warning = yield* Effect.promise(() => warned.text());
        // The warned patch is renamed and retired; another patch takes its old name and the role.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE patches SET name = 'notes-desk-old', retired_at = now()
          WHERE id = ${`${owner.company.handle}-notes-desk`}`;
        yield* declare(owner, "notes-desk", role, `${owner.company.handle}-lookalike`);
        const confirmed = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, { ...hidden(warning), ...fields })
        );
        assert.strictEqual(confirmed.status, 409);
        assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), { kind: "company" });
      })
  );

  it.effect(
    "moving to another type of provider asks for its model there once, then takes the same spelling",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, main } = yield* setup("edit-spelling");
        const azure = yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          credentials: Models.azureCredentials({ resource: "juniper-ai", key: "azure-spelling" })
        });
        const decision = yield* store.createRole({
          ...who,
          handle: "sorter",
          kind: "decision",
          description: "",
          providerId: azure.id,
          model: "gpt-6-luna"
        });
        const move = Effect.fn(function* (providerId: string) {
          const drawn = yield* Pages.read(dialog(decision.id, "edit"), owner.user);
          const fields = {
            providerId,
            model: "gpt-6-luna",
            description: "",
            audience: "company"
          };
          const asked = yield* Pages.send(
            record(decision.id, "edit"),
            Pages.post(owner.user, { ...hidden(drawn.html), ...fields })
          );
          assert.strictEqual(asked.status, 422);
          const html = yield* Effect.promise(() => asked.text());
          assert.include(html, 'id="role-model-error"');
          const saved = yield* Pages.send(
            record(decision.id, "edit"),
            Pages.post(owner.user, { ...hidden(html), ...fields })
          );
          assert.strictEqual(saved.status, 303);
          const now = yield* store.get(who.companyId, decision.id);
          assert.deepInclude(now.integration === "models" ? now.role : {}, {
            providerId,
            model: "gpt-6-luna"
          });
        });
        yield* move(main.id);
        yield* move(azure.id);
      })
  );

  it.effect(
    "Edit carries every confirmation it was given: a move with a narrower audience saves in three submits, either way round",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, main, role } = yield* setup("edit-both");
        const azure = yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          credentials: Models.azureCredentials({ resource: "juniper-ai", key: "azure-both" })
        });
        const team = yield* (yield* Teams.Teams).create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Elsewhere"
        });
        const replier = yield* store.createRole({
          ...who,
          handle: "replier",
          kind: "text",
          description: "Writes notes",
          providerId: main.id,
          model: "gpt-5-mini"
        });
        const summarizer = yield* store.createRole({
          ...who,
          handle: "summarizer",
          kind: "text",
          description: "Writes notes",
          providerId: main.id,
          model: "gpt-5-mini"
        });
        yield* declare(owner, "notes-desk", role);
        yield* declare(owner, "reply-desk", replier);
        yield* declare(owner, "summary-desk", summarizer);
        const narrowed = (providerId: string) => ({
          providerId,
          model: "gpt-5-mini",
          description: "Writes notes",
          audience: "teams",
          teamIds: team.id
        });
        // Each answer's form sent back as drawn with the next fields, the last again until the
        // save lands: the statuses on the way.
        const saveThrough = Effect.fn(function* (
          id: string,
          ...steps: ReadonlyArray<Record<string, string>>
        ) {
          let html = (yield* Pages.read(dialog(id, "edit"), owner.user)).html;
          const statuses: Array<number> = [];
          for (let index = 0; index < 6; index++) {
            const fields = steps[Math.min(index, steps.length - 1)]!;
            const response = yield* Pages.send(
              record(id, "edit"),
              Pages.post(owner.user, { ...hidden(html), ...fields })
            );
            statuses.push(response.status);
            if (response.status === 303) break;
            html = yield* Effect.promise(() => response.text());
          }
          return statuses;
        });
        // The model's question, then the warning, then the save.
        assert.deepStrictEqual(
          yield* saveThrough(role.id, narrowed(azure.id), narrowed(azure.id)),
          [422, 409, 303]
        );
        // The warning first, then the question once the provider changes, then the save.
        assert.deepStrictEqual(
          yield* saveThrough(replier.id, narrowed(main.id), narrowed(azure.id)),
          [409, 422, 303]
        );
        // Another field's refusal between them keeps the answer already given.
        assert.deepStrictEqual(
          yield* saveThrough(
            summarizer.id,
            narrowed(azure.id),
            { ...narrowed(azure.id), description: "Writes\u0000notes" },
            narrowed(azure.id)
          ),
          [422, 400, 409, 303]
        );
        for (const id of [role.id, replier.id, summarizer.id]) {
          const now = yield* store.get(who.companyId, id);
          assert.deepInclude(now.integration === "models" ? now.role : {}, {
            providerId: azure.id,
            model: "gpt-5-mini"
          });
          assert.deepStrictEqual(yield* store.audience(who.companyId, id), {
            kind: "teams",
            teamIds: [team.id]
          });
        }
      })
  );

  it.effect("a confirmation lapses once the form stops asking what it confirmed", () =>
    Effect.gen(function* () {
      const { owner, store, who, main, role } = yield* setup("edit-withdrawn");
      const azure = yield* store.connectProvider({
        ...who,
        provider: "azure-openai",
        credentials: Models.azureCredentials({ resource: "juniper-ai", key: "azure-withdrawn" })
      });
      const team = yield* (yield* Teams.Teams).create({
        companyId: who.companyId,
        actorId: who.userId,
        name: "Elsewhere"
      });
      const replier = yield* store.createRole({
        ...who,
        handle: "replier",
        kind: "text",
        description: "Writes notes",
        providerId: main.id,
        model: "gpt-5-mini"
      });
      yield* declare(owner, "notes-desk", role);
      /** Sends `fields` with the hidden fields of the form `html` drew: status and page. */
      const save = Effect.fn(function* (id: string, html: string, fields: Record<string, string>) {
        const response = yield* Pages.send(
          record(id, "edit"),
          Pages.post(owner.user, { ...hidden(html), description: "Writes notes", ...fields })
        );
        return { status: response.status, html: yield* Effect.promise(() => response.text()) };
      });
      const toTeam = { audience: "teams", teamIds: team.id };
      const toCompany = { audience: "company" };
      // Warned about the team, then back to the company on another provider: the question
      // that follows no longer carries the warning's confirmation, so the team warns again.
      const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
      const warned = yield* save(role.id, drawn.html, {
        providerId: main.id,
        model: "gpt-5-mini",
        ...toTeam
      });
      assert.strictEqual(warned.status, 409);
      const asked = yield* save(role.id, warned.html, {
        providerId: azure.id,
        model: "gpt-5-mini",
        ...toCompany
      });
      assert.strictEqual(asked.status, 422);
      assert.notProperty(hidden(asked.html), "acknowledged");
      const again = yield* save(role.id, asked.html, {
        providerId: azure.id,
        model: "gpt-5-mini",
        ...toTeam
      });
      assert.strictEqual(again.status, 409);
      assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), { kind: "company" });
      // Asked about a provider, then another provider or deployment: the answer lapses, and the
      // question is asked again when the form asks it again.
      const first = yield* Pages.read(dialog(replier.id, "edit"), owner.user);
      const onAzure = { providerId: azure.id, model: "gpt-5-mini", ...toCompany };
      const question = yield* save(replier.id, first.html, onAzure);
      assert.strictEqual(question.status, 422);
      for (const elsewhere of [
        { providerId: main.id, model: "gpt-5-mini" },
        { providerId: azure.id, model: "notes-deployment" }
      ]) {
        const refused = yield* save(replier.id, question.html, {
          ...elsewhere,
          ...toCompany,
          description: "Writes\u0000notes"
        });
        assert.strictEqual(refused.status, 400, elsewhere.model);
        assert.notProperty(hidden(refused.html), "modelFor", elsewhere.model);
        const reasked = yield* save(replier.id, refused.html, onAzure);
        assert.strictEqual(reasked.status, 422, elsewhere.model);
      }
      const now = yield* store.get(who.companyId, replier.id);
      assert.deepInclude(now.integration === "models" ? now.role : {}, { providerId: main.id });
    })
  );

  it.effect(
    "asking for the model never hides a stale form or a provider that can't serve the role",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, main } = yield* setup("edit-asks-last");
        const azure = yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          credentials: Models.azureCredentials({ resource: "juniper-ai", key: "azure-asks" })
        });
        const anthropic = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-asks")
        });
        const decision = yield* store.createRole({
          ...who,
          handle: "sorter",
          kind: "decision",
          description: "",
          providerId: azure.id,
          model: "gpt-6-luna"
        });
        const drawn = yield* Pages.read(dialog(decision.id, "edit"), owner.user);
        const send = (providerId: string) =>
          Pages.send(
            record(decision.id, "edit"),
            Pages.post(owner.user, {
              ...hidden(drawn.html),
              providerId,
              model: "gpt-6-luna",
              description: "",
              audience: "company"
            })
          );
        // Anthropic has no decisions: its own refusal, not a question about the model.
        const unserved = yield* send(anthropic.id);
        assert.strictEqual(unserved.status, 400);
        assert.include(yield* Effect.promise(() => unserved.text()), "role_kind_unsupported");
        // A deployment's name OpenAI doesn't list for decisions is refused at once, not asked about.
        const deployed = yield* store.createRole({
          ...who,
          handle: "deployed",
          kind: "decision",
          description: "",
          providerId: azure.id,
          model: "luna-prod"
        });
        const drawnDeployed = yield* Pages.read(dialog(deployed.id, "edit"), owner.user);
        const unlisted = yield* Pages.send(
          record(deployed.id, "edit"),
          Pages.post(owner.user, {
            ...hidden(drawnDeployed.html),
            providerId: main.id,
            model: "luna-prod",
            description: "",
            audience: "company"
          })
        );
        assert.strictEqual(unlisted.status, 400);
        const unlistedHtml = yield* Effect.promise(() => unlisted.text());
        assert.include(unlistedHtml, "model_not_served");
        assert.notProperty(hidden(unlistedHtml), "modelFor");
        // Saved over meanwhile, the form is stale, whatever else it asks.
        const latest = yield* store.roleForEdit(who.companyId, decision.id);
        yield* store.editRole({
          ...who,
          id: decision.id,
          revision: latest.revision,
          providerId: azure.id,
          model: "gpt-6-luna",
          description: "Sorts requests",
          audience: { kind: "company" },
          blockGuests: false
        });
        // Stale, a provider that can't serve the role is refused as stale too: the revision first.
        for (const providerId of [main.id, anthropic.id]) {
          const stale = yield* send(providerId);
          assert.strictEqual(stale.status, 409, providerId);
          assert.include(yield* Effect.promise(() => stale.text()), "connection_changed");
        }
      })
  );

  it.effect("a Pause or Resume that committed answers as landed, though a later read fails", () =>
    Effect.gen(function* () {
      const { owner, store, who, main } = yield* setup("edit-landed");
      const failing = ConnectionStore.ConnectionStore.of({
        ...store,
        providers: () =>
          Effect.fail(
            new ConnectionStore.ConnectionStorageFailed({
              operation: "providers",
              cause: Redacted.make(new Error("storage down after the commit"))
            })
          )
      });
      for (const [action, status] of [
        ["disconnect", "disconnected"],
        ["reconnect", "connected"]
      ] as const) {
        const response = yield* Pages.send(record(main.id, action), Pages.post(owner.user)).pipe(
          Effect.provideService(ConnectionStore.ConnectionStore, failing)
        );
        assert.strictEqual(response.status, 303, action);
        assert.strictEqual(
          response.headers.get("location"),
          `${models}?result=${action}#${idFor("provider", main.id)}`
        );
        assert.strictEqual(
          (yield* store.providers(who.companyId)).find((item) => item.id === main.id)?.status,
          status
        );
      }
    })
  );

  it.effect(
    "a team that's gone is refused at the audience on the first save, not warned about",
    () =>
      Effect.gen(function* () {
        const { owner, main, role } = yield* setup("edit-gone-team");
        yield* declare(owner, "notes-desk", role);
        const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
        const refused = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, {
            ...hidden(drawn.html),
            providerId: main.id,
            model: "gpt-5-mini",
            description: "Writes notes",
            audience: "teams",
            teamIds: "team_since_deleted"
          })
        );
        assert.strictEqual(refused.status, 422);
        const html = yield* Effect.promise(() => refused.text());
        assert.include(html, 'id="connection-audience-error"');
        assert.notInclude(html, "Save anyway");
      })
  );

  it.effect(
    "every Models write by someone demoted while it waits answers as for a member, drawing nothing and changing nothing",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, main, backup, role, roleNow } = yield* setup("edit-demoted");
        const former = yield* demotedAdmin(owner);
        const sql = yield* SqlClient.SqlClient;
        /**
         * Runs `write` as `former`, an admin when it starts; another transaction holding the
         * company's row demotes them while the write waits for that row, then commits.
         */
        const raced = <A, E, R>(write: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            yield* sql`UPDATE users SET role = 'admin' WHERE id = ${former.id}`;
            const release = yield* inFlight(
              Effect.gen(function* () {
                yield* sql`SELECT id FROM companies WHERE id = ${who.companyId} FOR UPDATE`;
                yield* sql`UPDATE users SET role = 'member' WHERE id = ${former.id}`;
              })
            );
            const fiber = yield* Effect.exit(write).pipe(Effect.forkChild);
            yield* waitsOn("%FROM companies WHERE id%FOR NO KEY UPDATE%");
            yield* release;
            return yield* Effect.flatten(Fiber.join(fiber));
          });
        /** A page's post as `former`, raced: its status and what it drew. */
        const posted = (path: string, fields: Record<string, string> = {}) =>
          raced(
            Effect.flatMap(Pages.send(path, Pages.post(former, fields)), (response) =>
              Effect.map(
                Effect.promise(() => response.text()),
                (html) => ({ path, status: response.status, html })
              )
            )
          );
        const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
        const replacing = yield* Pages.read(dialog(main.id, "rotate"), owner.user);
        yield* store.changeModels({ ...who, id: backup.id, change: { kind: "pause" } });
        // Each answers as a member's post there is answered: a provider's connect as a missing
        // connection, a change under the page as no address at all.
        const connected = yield* posted("/settings/integrations/connect/anthropic", {
          key: "sk-ant-former"
        });
        assert.strictEqual(connected.status, 404);
        assert.include(connected.html, "This connection could not be found.");
        const changes = [
          yield* posted(record(main.id, "add-role"), {
            handle: "former",
            kind: "text",
            description: "",
            model: "gpt-5-mini",
            audience: "company"
          }),
          yield* posted(record(main.id, "disconnect")),
          yield* posted(record(backup.id, "reconnect")),
          yield* posted(record(role.id, "disconnect")),
          yield* posted(record(role.id, "delete")),
          yield* posted(record(main.id, "rotate"), { ...hidden(replacing.html), key: "sk-former" }),
          yield* posted(record(main.id, "check")),
          yield* posted(record(role.id, "edit"), {
            ...hidden(drawn.html),
            providerId: backup.id,
            model: "gpt-5-mini",
            description: "Changed by someone no longer an admin",
            audience: "company",
            blockGuests: "1"
          })
        ];
        for (const answer of changes) {
          assert.strictEqual(answer.status, 404, answer.path);
          assert.strictEqual(answer.html, "This page isn't available", answer.path);
        }
        for (const answer of [connected, ...changes])
          for (const trace of ["writer", "backup", "OpenAI", "gpt-5-mini", "Replace"])
            assert.notInclude(answer.html, trace, `${answer.path} ${trace}`);
        // The store refuses a remap, which no page sends alone, the same way.
        const remapped = yield* raced(
          Effect.flip(
            store.changeModels({
              companyId: who.companyId,
              userId: former.id,
              id: role.id,
              change: { kind: "remap", providerId: backup.id, model: "gpt-5" }
            })
          )
        );
        assert.strictEqual(remapped._tag, "ConnectionAdministrationDenied");
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map(
            (item) => `${item.integration} ${item.handle} ${item.status} ${item.credentialRevision}`
          ),
          [
            `openai backup disconnected ${backup.credentialRevision + 1}`,
            `openai main connected ${main.credentialRevision}`
          ]
        );
        assert.deepInclude(yield* roleNow, { description: "Writes notes", status: "connected" });
        assert.deepInclude((yield* roleNow).role, { providerId: main.id, model: "gpt-5-mini" });
        assert.lengthOf(
          (yield* store.list(who.companyId)).filter((row) => row.integration === "models"),
          1
        );
      })
  );
});
