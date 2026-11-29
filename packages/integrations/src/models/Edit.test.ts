import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import { Companies, Teams, Users } from "@patchy/companies";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";

/**
 * A role's Edit and every Models write, as an admin makes them while other people's changes land:
 * an edit lands whole or not at all, a stale form is refused, Save anyway confirms only what it
 * showed, and a write by someone no longer an admin changes nothing.
 */

const models = "/settings/integrations/models";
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

/** A live patch of the owner's whose current version declares `role`. */
const declare = Effect.fn(function* (
  owner: Owner,
  name: string,
  role: { readonly id: string; readonly handle: string }
) {
  const sql = yield* SqlClient.SqlClient;
  const patchId = `${owner.company.handle}-${name}`;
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

/** Until another session of this database waits on a lock, as a write forked behind one does. */
const someoneWaits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const [row] = yield* sql<{ readonly waiting: number }>`SELECT count(*)::int AS waiting
      FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.waiting ?? 0) > 0) return;
    yield* Effect.yieldNow;
  }
  return yield* Effect.die("nothing waited on the lock");
});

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
    "an edit lands whole or not at all: a provider deleted while it saves leaves the role as it was",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, backup, role, roleNow } = yield* setup("edit-whole");
        const team = yield* (yield* Teams.Teams).create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Support"
        });
        const drawn = yield* Pages.read(record(role.id, "edit"), owner.user);
        // Another admin's delete of the target provider, holding its lock until released.
        const release = yield* inFlight(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM connections WHERE id = ${backup.id}`;
          })
        );
        const saving = yield* Pages.send(
          record(role.id, "edit"),
          Pages.post(owner.user, {
            ...hidden(drawn.html),
            providerId: backup.id,
            model: "gpt-5-mini",
            description: "Writes every note",
            audience: "teams",
            teamIds: team.id,
            blockGuests: "1"
          })
        ).pipe(Effect.forkChild);
        yield* someoneWaits;
        yield* release;
        const response = yield* Fiber.join(saving);
        assert.notStrictEqual(response.status, 303);
        const after = yield* roleNow;
        assert.deepInclude(after, { description: "Writes notes", blockGuests: false });
        assert.deepStrictEqual(yield* store.audience(who.companyId, role.id), {
          kind: "company"
        });
      })
  );

  it.effect("a form drawn before another admin's save is refused as stale, changing nothing", () =>
    Effect.gen(function* () {
      const { owner, main, role, roleNow } = yield* setup("edit-stale");
      const first = yield* Pages.read(record(role.id, "edit"), owner.user);
      const second = yield* Pages.read(record(role.id, "edit"), owner.user);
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
      assert.include(yield* Effect.promise(() => stale.text()), "connection_changed");
      assert.strictEqual((yield* roleNow).description, "From the first form");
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
          const drawn = yield* Pages.read(record(role.id, "edit"), owner.user);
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
        const drawn = yield* Pages.read(record(role.id, "edit"), owner.user);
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
    "a team that's gone is refused at the audience on the first save, not warned about",
    () =>
      Effect.gen(function* () {
        const { owner, main, role } = yield* setup("edit-gone-team");
        yield* declare(owner, "notes-desk", role);
        const drawn = yield* Pages.read(record(role.id, "edit"), owner.user);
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
    "every Models write by someone no longer an admin is refused in its own transaction, changing nothing",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, main, backup, role, roleNow } = yield* setup("edit-demoted");
        const former = yield* demotedAdmin(owner);
        const as = { companyId: who.companyId, userId: former.id };
        const refusals = [
          yield* Effect.flip(
            store.connectProvider({
              ...as,
              provider: "anthropic",
              credentials: Redacted.make("sk-ant-former")
            })
          ),
          yield* Effect.flip(
            store.createRole({
              ...as,
              handle: "former",
              kind: "text",
              description: "",
              providerId: main.id,
              model: "gpt-5-mini"
            })
          ),
          ...(yield* Effect.forEach(
            [
              { id: main.id, change: { kind: "pause" } },
              { id: role.id, change: { kind: "pause" } },
              { id: backup.id, change: { kind: "delete" } },
              {
                id: main.id,
                change: { kind: "replaceKey", credentials: Redacted.make("sk-former") }
              },
              { id: role.id, change: { kind: "remap", providerId: backup.id, model: "gpt-5" } }
            ] as const,
            (write) => Effect.flip(store.changeModels({ ...as, ...write }))
          )),
          yield* Effect.flip(
            Effect.flatMap(store.roleForEdit(who.companyId, role.id), (drawn) =>
              store.editRole({
                ...as,
                id: role.id,
                revision: drawn.revision,
                providerId: backup.id,
                model: "gpt-5-mini",
                description: "Changed by someone no longer an admin",
                audience: { kind: "company" },
                blockGuests: true
              })
            )
          )
        ];
        for (const refused of refusals)
          assert.strictEqual(refused._tag, "ConnectionAdministrationDenied");
        // Resume, as a paused provider would need.
        yield* store.changeModels({ ...who, id: main.id, change: { kind: "pause" } });
        assert.strictEqual(
          (yield* Effect.flip(
            store.changeModels({ ...as, id: main.id, change: { kind: "resume" } })
          ))._tag,
          "ConnectionAdministrationDenied"
        );
        const providers = yield* store.providers(who.companyId);
        assert.deepStrictEqual(
          providers.map((item) => `${item.handle} ${item.status} ${item.credentialRevision}`),
          [
            `backup connected ${backup.credentialRevision}`,
            `main disconnected ${main.credentialRevision + 1}`
          ]
        );
        assert.deepInclude((yield* roleNow).role, { providerId: main.id, model: "gpt-5-mini" });
        assert.lengthOf(
          (yield* store.list(who.companyId)).filter((row) => row.integration === "models"),
          1
        );
      })
  );
});
