import { assert, it } from "@effect/vitest";
import { PatchyApi, authorizationClient, feedbackSwitchOn } from "@patchy/api";
import { Authorization as BearerAuthorization, MachineTokens } from "@patchy/auth";
import { DEV_SEED } from "@patchy/auth/seed";
import { Teams } from "@patchy/companies";
import { idFor } from "@patchy/core";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionAttention from "../ConnectionAttention.js";
import * as ConnectionsApi from "../ConnectionsApi.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";
import * as SqlConnectionStore from "../SqlConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Release45 from "../test/release45Connections.js";
import * as Models from "./Models.js";

/** The integrations the release before Models shipped, as its CLI asks for them. */
const before = Release45.integrations;
const olderCli = before.join(",");
const decodeOlderListing = Schema.decodeUnknownEffect(Release45.Connections);
const decodeOlderDetail = Schema.decodeUnknownEffect(Release45.ConnectionDetail);

// The page harness's store, with the switch on as in every test, under the connections API.
const layer = ConnectionsApi.layer.pipe(
  Layer.provideMerge(BearerAuthorization.layer),
  Layer.provideMerge(feedbackSwitchOn),
  Layer.provideMerge(MachineTokens.layer),
  Layer.provideMerge(Pages.services(PidgeonSource.layer))
);

type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;

/** A company with an OpenAI key and a decision role on it, and every change they report. */
const setup = Effect.fn(function* (handle: string) {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const reports: Array<ConnectionStore.ModelsChanged> = [];
  const report: ConnectionStore.ModelsReport = (changed) =>
    Effect.sync(() => void reports.push(changed));
  const provider = yield* store.connectProvider(
    { ...who, provider: "openai", credentials: Redacted.make("sk-first-key") },
    report
  );
  const role = yield* store.createRole(
    {
      ...who,
      handle: "triage",
      kind: "decision",
      description: "Sorts requests",
      providerId: provider.id,
      model: "gpt-6-luna"
    },
    report
  );
  const roleNow = Effect.flatMap(store.get(who.companyId, role.id), (row) =>
    row.integration === "models" ? Effect.succeed(row) : Effect.die("not a role")
  );
  return { owner, store, who, reports, report, provider, role, roleNow };
});

/** A live patch of the owner's with a version that declares `role`, its current one unless not. */
const declare = Effect.fn(function* (
  owner: Owner,
  name: string,
  role: ConnectionStore.ModelsConnection,
  options: { readonly current: boolean } = { current: true }
) {
  const sql = yield* SqlClient.SqlClient;
  const patchId = `${owner.company.handle}-${name}`;
  const versionId = `${patchId}-v1`;
  const manifest = JSON.stringify({
    uses: { triage: { kind: "models", handle: role.handle, id: role.id, revision: 1 } }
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
  if (options.current)
    yield* sql`UPDATE patches SET current_version_id = ${versionId} WHERE id = ${patchId}`;
});

/** A Postgres connection of the owner's as an earlier release made it, with its snapshot. */
const legacy = Effect.fn(function* (owner: Owner, handle: string) {
  const sql = yield* SqlClient.SqlClient;
  const id = `${owner.company.handle}-${handle}`;
  yield* sql`INSERT INTO connections
    (id, company_id, integration, handle, description, mode, status, display, credentials,
      key_id, credential_revision, metadata_revision, created_by, last_discovered_at)
    VALUES (${id}, ${owner.company.id}, 'postgres', ${handle}, 'The warehouse', 'company',
      'connected', ${JSON.stringify({ host: "db.example", port: 5432, database: "sales", role: "reader" })},
      'sealed', 'key', 1, 1, ${owner.user.id}, '2026-11-01T00:00:00Z')`;
  yield* sql`INSERT INTO connection_snapshots
    (connection_id, company_id, integration, revision, snapshot, created_at)
    VALUES (${id}, ${owner.company.id}, 'postgres', 1,
      ${JSON.stringify({ version: 1, relations: [], enums: [], exclusions: [] })},
      '2026-11-01T00:00:00Z')`;
  return id;
});

/** Until another session of this database waits on a lock, as a change forked behind one does. */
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

/**
 * Runs `change` in a transaction of its own and keeps it open, its locks held and nothing
 * committed, until `release` is run: another request's change in flight.
 */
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

const connectionsClient = (token: string) =>
  HttpApiTest.groups(PatchyApi, ["connections"]).pipe(
    Effect.provide(authorizationClient(Redacted.make(token)))
  );
type Client = Effect.Success<ReturnType<typeof connectionsClient>>;

/** The connections API as `owner` calls it with a machine token, over `store` when given. */
const api = <A, E, R>(
  owner: Owner,
  use: (client: Client) => Effect.Effect<A, E, R>,
  store?: ConnectionStore.ConnectionStore["Service"]
) => {
  const calls = Effect.gen(function* () {
    const minted = yield* (yield* MachineTokens.MachineTokens).mint({
      userId: owner.user.id,
      name: "Models"
    });
    return yield* use(yield* connectionsClient(minted.token));
  });
  return store === undefined
    ? calls
    : calls.pipe(
        // Fresh: the suite's own group, over its own store, is already built.
        Effect.provide(
          Layer.fresh(ConnectionsApi.layer).pipe(
            Layer.provide(Layer.succeed(ConnectionStore.ConnectionStore, store))
          )
        )
      );
};

it.effect(
  "the switch is exactly true or false, absent or empty is off, and nothing else reads",
  () =>
    Effect.gen(function* () {
      const read = (env: { readonly PATCHY_MODELS?: string }) =>
        Effect.exit(Models.enabled.parse(ConfigProvider.fromUnknown(env)));
      assert.deepStrictEqual(yield* read({ PATCHY_MODELS: "true" }), Exit.succeed(true));
      for (const env of [{}, { PATCHY_MODELS: "" }, { PATCHY_MODELS: "false" }])
        assert.deepStrictEqual(yield* read(env), Exit.succeed(false));
      // Effect's own boolean reads all of these; the switch reads none, so the launch stops.
      for (const value of ["1", "yes", "on", "y", "TRUE", "True", " true", "0", "no", "off"])
        assert.isTrue(Exit.isFailure(yield* read({ PATCHY_MODELS: value })), value);
    })
);

it.layer(layer)("Models", (it) => {
  it.effect(
    "a role follows a remap, stops while its provider is paused and starts again on resume",
    () =>
      Effect.gen(function* () {
        const { store, who, reports, report, provider, role, roleNow } =
          yield* setup("models-remap");
        assert.deepInclude(provider, {
          integration: "openai",
          handle: "main",
          status: "connected"
        });
        assert.deepStrictEqual(role.role, {
          kind: "decision",
          model: "gpt-6-luna",
          providerId: provider.id,
          provider: { integration: "openai", handle: "main", status: "connected" }
        });
        assert.isTrue(ConnectionStore.serving(role));
        // A second key of the same provider takes a name of its own.
        const unnamed = yield* store
          .connectProvider({ ...who, provider: "openai", credentials: Redacted.make("sk-other") })
          .pipe(Effect.flip);
        assert.strictEqual(unnamed._tag, "ConnectionHandleTaken");
        const backup = yield* store.connectProvider(
          { ...who, provider: "openai", handle: "backup", credentials: Redacted.make("sk-other") },
          report
        );
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map((item) => item.handle),
          ["backup", "main"]
        );

        // A remap keeps the contract patches were published against and moves the role's revision.
        const remap = {
          ...who,
          id: role.id,
          change: { kind: "remap", providerId: backup.id, model: "gpt-6-luna" }
        } as const;
        assert.deepInclude(yield* store.changeModels(remap, report), { change: "remapped" });
        const moved = yield* roleNow;
        assert.deepInclude(moved.role, { providerId: backup.id, model: "gpt-6-luna" });
        assert.strictEqual(moved.metadataRevision, role.metadataRevision);
        assert.strictEqual(moved.credentialRevision, role.credentialRevision + 1);
        yield* store.changeModels(remap, report);

        // Its provider's pause stops it, and leaves its own state alone.
        const pause = { ...who, id: backup.id, change: { kind: "pause" } } as const;
        assert.deepInclude(yield* store.changeModels(pause, report), {
          integration: "openai",
          change: "paused"
        });
        const stopped = yield* roleNow;
        assert.strictEqual(stopped.status, "connected");
        assert.isFalse(ConnectionStore.serving(stopped));
        assert.strictEqual(
          (yield* store.detail(who.companyId, "models", "triage")).status,
          "disconnected"
        );
        yield* store.changeModels(pause, report);
        // A paused provider resumes only on a passing check of its key, as the page asks one.
        yield* Effect.flatMap(store.providerKey(who.companyId, backup.id), (key) =>
          store.changeModels(
            {
              ...who,
              id: backup.id,
              change: {
                kind: "resume",
                checked: { revision: key.credentialRevision, startedAt: key.startedAt }
              }
            },
            report
          )
        );
        assert.isTrue(ConnectionStore.serving(yield* roleNow));
        const detail = yield* store.detail(who.companyId, "models", "triage");
        assert.strictEqual(detail.status, "connected");
        assert.deepInclude(detail.snapshot, { version: 1, kind: "decision", revision: 1 });

        // Each change reported once, with its commit; the ones that changed nothing never did.
        assert.deepStrictEqual(
          reports.map((changed) => `${changed.integration} ${changed.change}`),
          [
            "openai connected",
            "models created",
            "openai connected",
            "models remapped",
            "openai paused",
            "openai resumed"
          ]
        );
      })
  );

  it.effect("a remap that waited behind another reads the mapping that one left", () =>
    Effect.gen(function* () {
      const { store, who, provider, role, roleNow } = yield* setup("models-remap-race");
      const backup = yield* store.connectProvider({
        ...who,
        provider: "openai",
        handle: "backup",
        credentials: Redacted.make("sk-backup")
      });
      const sql = yield* SqlClient.SqlClient;
      // A remap to the backup holds the role's lock, as remap does, and hasn't committed.
      const release = yield* inFlight(
        Effect.gen(function* () {
          yield* sql`SELECT 1 FROM connections WHERE id = ${role.id} FOR UPDATE`;
          yield* sql`UPDATE model_roles SET provider_id = ${backup.id} WHERE connection_id = ${role.id}`;
          yield* sql`UPDATE connections SET credential_revision = credential_revision + 1
            WHERE id = ${role.id}`;
        })
      );
      const reports: Array<ConnectionStore.ModelsChanged> = [];
      // Remapping it back waits for that lock, and must then see where the first one left it.
      const back = yield* store
        .changeModels(
          {
            ...who,
            id: role.id,
            change: { kind: "remap", providerId: provider.id, model: "gpt-6-luna" }
          },
          (changed) => Effect.sync(() => void reports.push(changed))
        )
        .pipe(Effect.forkChild);
      yield* someoneWaits;
      yield* release;
      yield* Fiber.join(back);
      assert.strictEqual((yield* roleNow).role.providerId, provider.id);
      assert.deepStrictEqual(
        reports.map((changed) => changed.change),
        ["remapped"]
      );
    })
  );

  it.effect("a remap waits for a change to the provider it leaves, as to the one it joins", () =>
    Effect.gen(function* () {
      const { owner, store, who, provider, role, roleNow } = yield* setup("models-pause-race");
      yield* declare(owner, "sorter", role);
      const backup = yield* store.connectProvider({
        ...who,
        provider: "openai",
        handle: "backup",
        credentials: Redacted.make("sk-backup")
      });
      const sql = yield* SqlClient.SqlClient;
      // A pause of the role's provider holds its lock and hasn't committed: it has named the
      // patch whose role it stops.
      const release = yield* inFlight(
        sql`SELECT 1 FROM connections WHERE id = ${provider.id} FOR UPDATE`.pipe(
          Effect.andThen(
            sql`UPDATE connections SET status = 'disconnected' WHERE id = ${provider.id}`
          )
        )
      );
      const move = yield* store
        .changeModels({
          ...who,
          id: role.id,
          change: { kind: "remap", providerId: backup.id, model: "gpt-6-luna" }
        })
        .pipe(Effect.forkChild);
      // The move can't leave the provider until the pause commits, so the patch it named was
      // stopped.
      yield* someoneWaits;
      assert.strictEqual((yield* roleNow).role.providerId, provider.id);
      yield* release;
      yield* Fiber.join(move);
      assert.strictEqual((yield* roleNow).role.providerId, backup.id);
    })
  );

  it.effect("a pause or resume names only the patches whose role it stops or starts", () =>
    Effect.gen(function* () {
      const { owner, store, who, provider, role } = yield* setup("models-reach");
      yield* declare(owner, "sorter", role);
      const reports: Array<string> = [];
      // A provider resumes on a passing check of its key, as the page asks one; a role as it is.
      const change = (id: string, kind: "pause" | "resume") =>
        Effect.gen(function* () {
          const key =
            kind === "resume"
              ? yield* Effect.option(store.providerKey(who.companyId, id))
              : Option.none();
          return yield* store.changeModels(
            {
              ...who,
              id,
              change: Option.isSome(key)
                ? {
                    kind: "resume",
                    checked: {
                      revision: key.value.credentialRevision,
                      startedAt: key.value.startedAt
                    }
                  }
                : { kind }
            },
            (changed) =>
              Effect.sync(() => void reports.push(`${changed.integration} ${changed.change}`))
          );
        }).pipe(Effect.map((changed) => changed.affected));
      // The role paused first: its provider's pause and resume change nothing for its patch.
      assert.deepStrictEqual(yield* change(role.id, "pause"), ["sorter"]);
      assert.deepStrictEqual(yield* change(provider.id, "pause"), []);
      assert.deepStrictEqual(yield* change(provider.id, "resume"), []);
      assert.deepStrictEqual(yield* change(role.id, "resume"), ["sorter"]);
      // Its provider paused first: the role's own pause and resume change nothing for it.
      assert.deepStrictEqual(yield* change(provider.id, "pause"), ["sorter"]);
      assert.deepStrictEqual(yield* change(role.id, "pause"), []);
      assert.deepStrictEqual(yield* change(role.id, "resume"), []);
      assert.deepStrictEqual(yield* change(provider.id, "resume"), ["sorter"]);
      // A change to the state it already has reports nothing, and reaches no one.
      assert.deepStrictEqual(yield* change(provider.id, "resume"), []);
      assert.deepStrictEqual(reports, [
        "models paused",
        "openai paused",
        "openai resumed",
        "models resumed",
        "openai paused",
        "models paused",
        "models resumed",
        "openai resumed"
      ]);
    })
  );

  it.effect(
    "a role pauses and resumes; a new key keeps a paused provider paused and moves its revision",
    () =>
      Effect.gen(function* () {
        const { store, who, reports, report, provider, role, roleNow } =
          yield* setup("models-keys");
        yield* store.changeModels({ ...who, id: role.id, change: { kind: "pause" } }, report);
        assert.strictEqual((yield* roleNow).status, "disconnected");
        assert.isFalse(ConnectionStore.serving(yield* roleNow));
        yield* store.changeModels({ ...who, id: role.id, change: { kind: "resume" } }, report);
        assert.isTrue(ConnectionStore.serving(yield* roleNow));

        yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } }, report);
        const replaced = yield* store.changeModels(
          {
            ...who,
            id: provider.id,
            change: { kind: "replaceKey", credentials: Redacted.make("sk-replaced-key") }
          },
          report
        );
        assert.strictEqual(replaced.change, "key_replaced");
        const [now] = yield* store.providers(who.companyId);
        assert.deepInclude(now, { status: "disconnected" });
        assert.strictEqual(now!.credentialRevision, provider.credentialRevision + 2);
        // The key is sealed as any connection's credentials are, bound to its provider.
        const sql = yield* SqlClient.SqlClient;
        const [sealed] = yield* sql<{ readonly credentials: string; readonly keyId: string }>`
          SELECT credentials, key_id AS "keyId" FROM connections WHERE id = ${provider.id}`;
        assert.notInclude(sealed!.credentials, "sk-replaced-key");
        const opened = yield* (yield* CredentialKeys.CredentialKeys).decrypt(
          { companyId: who.companyId, id: provider.id, integration: "openai" },
          sealed!
        );
        assert.strictEqual(Redacted.value(opened), "sk-replaced-key");
        assert.deepStrictEqual(
          reports.slice(2).map((changed) => `${changed.integration} ${changed.change}`),
          ["models paused", "models resumed", "openai paused", "openai key_replaced"]
        );
      })
  );

  it.effect(
    "refuses deleting a provider a role uses and a role a stored version declares, and names who a change reaches",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, reports, report, provider, role } =
          yield* setup("models-deletes");
        const used = yield* store
          .changeModels({ ...who, id: provider.id, change: { kind: "delete" } }, report)
          .pipe(Effect.flip);
        assert.instanceOf(used, ConnectionStore.ProviderInUse);
        assert.deepStrictEqual(used.roles, ["triage"]);
        assert.include(used.message, "models/triage");

        yield* declare(owner, "sorter", role);
        const declared = yield* store
          .changeModels({ ...who, id: role.id, change: { kind: "delete" } }, report)
          .pipe(Effect.flip);
        assert.instanceOf(declared, ConnectionStore.ConnectionInUse);
        // Pausing the provider stops the live patch that declares its role, and says so.
        assert.deepStrictEqual(
          (yield* store.changeModels(
            { ...who, id: provider.id, change: { kind: "pause" } },
            report
          )).affected,
          ["sorter"]
        );
        assert.strictEqual(reports.length, 3);

        // A version that isn't any patch's current one still declares a role it keeps.
        const older = yield* store.createRole({
          ...who,
          handle: "older",
          kind: "text",
          description: "",
          providerId: provider.id,
          model: "gpt-5"
        });
        yield* declare(owner, "retired-sorter", older, { current: false });
        assert.instanceOf(
          yield* store
            .changeModels({ ...who, id: older.id, change: { kind: "delete" } })
            .pipe(Effect.flip),
          ConnectionStore.ConnectionInUse
        );

        // Nothing declares a spare role, so it goes, keeping its snapshot, and then its provider.
        const spareKey = yield* store.connectProvider({
          ...who,
          provider: "openai",
          handle: "spare",
          credentials: Redacted.make("sk-spare")
        });
        const spare = yield* store.createRole({
          ...who,
          handle: "drafts",
          kind: "text",
          description: "",
          providerId: spareKey.id,
          model: "gpt-5"
        });
        for (const id of [spare.id, spareKey.id])
          assert.deepInclude(
            yield* store.changeModels({ ...who, id, change: { kind: "delete" } }, report),
            { change: "deleted", affected: [] }
          );
        assert.deepStrictEqual(yield* store.snapshot(who.companyId, spare.id, 1), {
          integration: "models",
          snapshot: { version: 1, kind: "text" }
        });
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map((item) => item.handle),
          ["main"]
        );
      })
  );

  it.effect("a role's own settings change as any connection's, and nothing else of it does", () =>
    Effect.gen(function* () {
      const { store, who, role, roleNow } = yield* setup("models-verbs");
      const identity = { ...who, id: role.id };
      const credentials = { ...identity, credentials: Redacted.make("sk-not-a-role-key") };
      const refusals = yield* Effect.all([
        Effect.flip(store.disconnect(identity)),
        Effect.flip(store.reconnect(identity)),
        Effect.flip(store.test(identity)),
        Effect.flip(store.refresh(identity)),
        Effect.flip(store.delete(identity)),
        Effect.flip(store.rotate(credentials)),
        Effect.flip(store.retarget(credentials))
      ]);
      assert.isTrue(refusals.every((error) => error._tag === "ConnectionNotFound"));
      yield* store.describe({ ...identity, description: "Sorts support requests" });
      yield* store.blockGuests({ ...identity, block: true });
      assert.deepInclude(yield* roleNow, {
        description: "Sorts support requests",
        blockGuests: true,
        status: "connected"
      });
    })
  );

  it.effect("checks a model id, and maps a role only to its own company's provider", () =>
    Effect.gen(function* () {
      const { store, who, provider, role } = yield* setup("models-scope");
      const other = yield* setup("models-scope-other");
      const make = (providerId: string, model: string) =>
        store.createRole({
          ...who,
          handle: "second",
          kind: "text",
          description: "",
          providerId,
          model
        });
      const remap = (id: string, providerId: string, model: string) =>
        store.changeModels({ ...who, id, change: { kind: "remap", providerId, model } });
      const refusals = yield* Effect.all([
        Effect.flip(make(provider.id, "gpt 5")),
        Effect.flip(remap(role.id, provider.id, "")),
        Effect.flip(make(other.provider.id, "gpt-5")),
        Effect.flip(remap(role.id, other.provider.id, "gpt-5")),
        // A provider is no role to remap, and a role holds no key to replace.
        Effect.flip(remap(provider.id, provider.id, "gpt-5")),
        Effect.flip(
          store.changeModels({
            ...who,
            id: role.id,
            change: { kind: "replaceKey", credentials: Redacted.make("sk-role") }
          })
        )
      ]);
      assert.deepStrictEqual(
        refusals.map((error) => error._tag),
        [
          "InvalidModelId",
          "InvalidModelId",
          "ConnectionNotFound",
          "ConnectionNotFound",
          "ConnectionNotFound",
          "ConnectionNotFound"
        ]
      );
    })
  );

  it.effect(
    "never shows a provider where a builder looks: lists, details, offers or forms, only on an admin's Home while paused",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider, role } = yield* setup("models-hidden");
        yield* declare(owner, "sorter", role);
        // The store's connection reads know only the public integrations.
        assert.deepStrictEqual(
          (yield* store.list(who.companyId)).map((row) => row.id),
          [role.id]
        );
        assert.strictEqual(
          (yield* Effect.flip(store.get(who.companyId, provider.id)))._tag,
          "ConnectionNotFound"
        );
        assert.isFalse((yield* store.usage(who.companyId)).has(provider.id));
        assert.strictEqual(
          (yield* Effect.flip(store.canUse(who.companyId, provider.id, who.userId)))._tag,
          "ConnectionNotFound"
        );

        // Discovery lists the role, never its provider, even to a caller that asks for one.
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = yield* client.listConnections({
              query: { integrations: [...before, "models", "openai"].join(","), all: true }
            });
            assert.deepStrictEqual(
              listed.connections.map((row) => `${row.integration}/${row.handle}`),
              ["models/triage"]
            );
            // A role is added as any connection is, and says which kind it is.
            assert.deepInclude(listed.connections[0], {
              status: "connected",
              kind: "decision",
              hint: "patchy add models/triage"
            });
            assert.deepStrictEqual(
              listed.offered?.map((offer) => offer.integration),
              ["postgres", "posthog", "pidgeon", "attio", "imap", "models"]
            );
            const hidden = yield* client.getIntegrationConnection({
              params: { integration: "openai", handle: "main" },
              query: { integrations: "models" },
              responseMode: "response-only"
            });
            assert.strictEqual(hidden.status, 404);
            const shown = yield* client.getIntegrationConnection({
              params: { integration: "models", handle: "triage" },
              query: { integrations: "models" }
            });
            assert.deepInclude(shown, { integration: "models", status: "connected" });
          })
        );

        // The Integrations pages list the role as a row with no page of its own, never the
        // provider, and their forms reach neither.
        const index = yield* Pages.read("/settings/integrations", owner.user);
        assert.strictEqual(index.status, 200);
        assert.notInclude(index.html, provider.id);
        for (const id of [provider.id, role.id]) {
          assert.strictEqual(
            (yield* Pages.read(`/settings/integrations/${id}`, owner.user)).status,
            404
          );
        }
        for (const [id, action, fields] of [
          [provider.id, "disconnect", {}],
          [provider.id, "delete", {}],
          [role.id, "description", { description: "Changed from the wrong page" }],
          [role.id, "block-guests", {}],
          [role.id, "disconnect", {}]
        ] as const)
          assert.strictEqual(
            (yield* Pages.send(
              `/settings/integrations/${id}/${action}`,
              Pages.post(owner.user, fields)
            )).status,
            404
          );
        assert.deepInclude((yield* store.providers(who.companyId))[0], { status: "connected" });
        assert.deepInclude(yield* store.get(who.companyId, role.id), {
          description: "Sorts requests",
          blockGuests: false,
          status: "connected"
        });
        // A role has no connect page. A provider's is the Models page's own, for admins, and a
        // connection's form, which names no key, makes nothing there.
        assert.strictEqual(
          (yield* Pages.read("/settings/integrations/connect/models", owner.user)).status,
          404
        );
        for (const [integration, status] of [
          ["openai", 400],
          ["models", 404]
        ] as const) {
          const posted = yield* Pages.send(
            `/settings/integrations/connect/${integration}`,
            Pages.post(owner.user, {
              handle: "posted",
              description: "",
              credentials: "sk-posted-key"
            })
          );
          assert.strictEqual(posted.status, status, integration);
        }
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map((item) => item.handle),
          ["main"]
        );
        assert.notInclude(
          (yield* store.list(who.companyId)).map((row) => row.handle),
          "posted"
        );

        // A team grant on a provider, however it got there, shows it to no one: the team's
        // connections and a member on the team see only the role the team was given.
        const sql = yield* SqlClient.SqlClient;
        const teams = yield* Teams.Teams;
        const actor = { companyId: who.companyId, actorId: who.userId };
        const team = yield* teams.create({ ...actor, name: "Models team" });
        const member = yield* Pages.addMember(owner);
        yield* teams.setMemberships({ ...actor, teamId: team.id, add: [member.id, who.userId] });
        yield* store.setAudience({
          ...who,
          id: role.id,
          audience: { kind: "teams", teamIds: [team.id] }
        });
        yield* sql`INSERT INTO connection_team_grants (connection_id, company_id, team_id)
          VALUES (${provider.id}, ${who.companyId}, ${team.id})`;
        assert.deepStrictEqual(
          (yield* SqlConnectionStore.teamConnections(who.companyId, store.integrations)).map(
            (row) => `${row.integration}/${row.handle}`
          ),
          ["models/triage"]
        );
        assert.deepStrictEqual(
          (yield* store.list(who.companyId, member.id)).map((row) => row.id),
          [role.id]
        );
        assert.strictEqual(
          (yield* Effect.flip(store.audience(who.companyId, provider.id)))._tag,
          "ConnectionNotFound"
        );
        const catalogue = yield* Pages.read("/settings/integrations/connect", owner.user);
        assert.notInclude(catalogue.html, "/settings/integrations/connect/models");
        assert.notInclude(catalogue.html, "/settings/integrations/connect/openai");

        // Paused under a live patch's role, the provider is named once on an admin's Home, with
        // its Resume on the Models page; the role it stops isn't named beside it.
        yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } });
        assert.deepStrictEqual(
          (yield* ConnectionAttention.needingAttention(who.companyId)).map((item) => [
            item.name,
            item.problem,
            item.fix.href
          ]),
          [
            [
              "OpenAI",
              "Paused: its roles have stopped",
              `/settings/integrations/models#${idFor("provider", provider.id)}`
            ]
          ]
        );
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const [row] = (yield* client.listConnections({ query: { integrations: "models" } }))
              .connections;
            assert.deepInclude(row, { status: "disconnected", reason: "not_connected" });
            assert.include(row?.hint, "Its model provider is paused");
          })
        );
      })
  );

  it.effect(
    "with the switch off, none of it is made, found or offered, and nothing else changes",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider, role } = yield* setup("models-off");
        yield* declare(owner, "sorter", role);
        const warehouse = yield* legacy(owner, "warehouse");
        const switched = (env: Record<string, string>) =>
          SqlConnectionStore.make.pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
          );
        assert.include((yield* switched({ PATCHY_MODELS: "true" })).integrations, "models");
        const off = yield* switched({});
        assert.deepStrictEqual(off.integrations, [...before, "notion"]);

        const refusals = yield* Effect.all([
          Effect.flip(off.providers(who.companyId)),
          Effect.flip(
            off.connectProvider({ ...who, provider: "openai", credentials: Redacted.make("sk-x") })
          ),
          Effect.flip(
            off.createRole({
              ...who,
              handle: "second",
              kind: "text",
              description: "",
              providerId: provider.id,
              model: "gpt-5"
            })
          ),
          Effect.flip(off.changeModels({ ...who, id: provider.id, change: { kind: "pause" } }))
        ]);
        assert.isTrue(refusals.every((error) => error._tag === "ModelsUnavailable"));
        assert.isFalse((yield* off.usage(who.companyId)).has(role.id));
        const hidden = yield* Effect.all([
          Effect.flip(off.get(who.companyId, role.id)),
          Effect.flip(off.snapshot(who.companyId, role.id, 1)),
          Effect.flip(off.detail(who.companyId, "models", "triage")),
          Effect.flip(off.disconnect({ ...who, id: provider.id }))
        ]);
        assert.isTrue(hidden.every((error) => error._tag === "ConnectionNotFound"));
        // A role's guest block holds with the switch off, so a retained version that declares it
        // stays closed to guests; and nothing resolves a role to publish against.
        yield* store.blockGuests({ ...who, id: role.id, block: true });
        assert.deepStrictEqual([...(yield* off.blockingGuests([role.id]))], [role.id]);
        assert.strictEqual(
          (yield* Effect.flip(
            off.resolve(who.companyId, {
              kind: "models",
              handle: "triage",
              id: role.id,
              revision: 1
            })
          ))._tag,
          "ConnectionNotConnected"
        );

        // The ordinary connection reads the same either way, from the store and the API.
        assert.deepStrictEqual(
          (yield* off.list(who.companyId)).map((row) => row.id),
          [warehouse]
        );
        assert.deepStrictEqual(
          yield* off.get(who.companyId, warehouse),
          yield* store.get(who.companyId, warehouse)
        );
        assert.deepStrictEqual(
          yield* off.detail(who.companyId, "postgres", "warehouse"),
          yield* store.detail(who.companyId, "postgres", "warehouse")
        );
        const discovered = (over?: ConnectionStore.ConnectionStore["Service"]) =>
          api(
            owner,
            (client) =>
              Effect.all([
                client.listConnections({ query: { integrations: olderCli, all: true } }),
                client.getIntegrationConnection({
                  params: { integration: "postgres", handle: "warehouse" },
                  query: {}
                })
              ]),
            over
          );
        const [listed, shown] = yield* discovered(off);
        assert.deepStrictEqual(listed, {
          connections: [
            {
              id: warehouse,
              handle: "warehouse",
              integration: "postgres",
              description: "The warehouse",
              status: "connected",
              hint: "patchy add postgres/warehouse"
            }
          ],
          offered: [
            { integration: "postgres", connected: true },
            { integration: "posthog", connected: false },
            { integration: "pidgeon", connected: false },
            { integration: "attio", connected: false },
            { integration: "imap", connected: false }
          ]
        });
        assert.deepStrictEqual([listed, shown], yield* discovered());

        // Its API neither lists nor offers a role, and refuses one by handle before any lookup.
        yield* api(
          owner,
          (client) =>
            Effect.gen(function* () {
              const withModels = yield* client.listConnections({
                query: { integrations: [...before, "models"].join(","), all: true }
              });
              assert.deepStrictEqual(
                withModels.connections.map((row) => row.id),
                [warehouse]
              );
              assert.notInclude(
                (withModels.offered ?? []).map((offer) => offer.integration),
                "models"
              );
              const detail = yield* client.getIntegrationConnection({
                params: { integration: "models", handle: "triage" },
                query: { integrations: "models" },
                responseMode: "response-only"
              });
              assert.strictEqual(detail.status, 404);
            }),
          { ...off, detail: () => Effect.die("looked up a role while Models is off") }
        );
      })
  );

  it.effect("a CLI from before Models decodes what a host with Models on answers it", () =>
    Effect.gen(function* () {
      const { owner, role } = yield* setup("models-older-cli");
      yield* declare(owner, "sorter", role);
      const warehouse = yield* legacy(owner, "warehouse");
      yield* api(owner, (client) =>
        Effect.gen(function* () {
          // Its listing asks for the integrations it decodes, and decodes the answer.
          const answer = yield* client.listConnections({
            query: { integrations: olderCli, all: true },
            responseMode: "response-only"
          });
          const listed = yield* decodeOlderListing(yield* answer.json);
          assert.deepStrictEqual(
            listed.connections.map((row) => row.id),
            [warehouse]
          );
          assert.notInclude(
            (listed.offered ?? []).map((offer) => offer.integration),
            "models"
          );
          // A bare handle is looked up in that listing, then by its integration.
          const found = yield* client.getIntegrationConnection({
            params: { integration: "postgres", handle: "warehouse" },
            query: {},
            responseMode: "response-only"
          });
          assert.deepInclude(yield* decodeOlderDetail(yield* found.json), {
            integration: "postgres",
            handle: "warehouse"
          });
          // The role's handle isn't in its listing, so it asks for it as Postgres, as before
          // other integrations, and is told there's none.
          const missing = yield* client.getIntegrationConnection({
            params: { integration: "postgres", handle: "triage" },
            query: {},
            responseMode: "response-only"
          });
          assert.strictEqual(missing.status, 404);
        })
      );
    })
  );

  it.effect(
    "the store reading only release 45's integrations, as near an older host as a test gets, hides the rest",
    () =>
      Effect.gen(function* () {
        const { owner, who, provider, role } = yield* setup("models-older");
        yield* declare(owner, "sorter", role);
        // This is the current store with release 45's allowlist: it shows that the filters hide
        // what they should, not that release 45's own code does.
        const older = yield* SqlConnectionStore.knowing(before);
        assert.deepStrictEqual(yield* older.list(who.companyId), []);
        assert.isFalse((yield* older.usage(who.companyId)).has(role.id));
        const hidden = yield* Effect.all([
          Effect.flip(older.get(who.companyId, role.id)),
          Effect.flip(older.get(who.companyId, provider.id)),
          Effect.flip(older.snapshot(who.companyId, role.id, 1)),
          Effect.flip(older.detail(who.companyId, "models", "triage"))
        ]);
        assert.isTrue(hidden.every((error) => error._tag === "ConnectionNotFound"));
        yield* api(
          owner,
          (client) =>
            Effect.gen(function* () {
              const detail = yield* client.getIntegrationConnection({
                params: { integration: "models", handle: "triage" },
                query: { integrations: "models" },
                responseMode: "response-only"
              });
              assert.strictEqual(detail.status, 404);
            }),
          { ...older, detail: () => Effect.die("the allowlisted store looked up a role") }
        );

        // Knowing Models but not this role's provider, it reads the role as unavailable, and
        // makes or moves nothing to that provider.
        const unaware = yield* SqlConnectionStore.knowing([...before, "models"]);
        const [read] = yield* unaware.list(who.companyId);
        assert.strictEqual(read?.integration, "models");
        if (read?.integration === "models") assert.isNull(read.role.provider);
        assert.isFalse(ConnectionStore.serving(read!));
        assert.strictEqual(
          (yield* unaware.detail(who.companyId, "models", "triage")).status,
          "disconnected"
        );
        assert.deepStrictEqual(yield* unaware.providers(who.companyId), []);
        const refusals = yield* Effect.all([
          Effect.flip(
            unaware.connectProvider({
              ...who,
              provider: "openai",
              credentials: Redacted.make("sk-x")
            })
          ),
          Effect.flip(
            unaware.changeModels({
              ...who,
              id: role.id,
              change: { kind: "remap", providerId: provider.id, model: "gpt-5" }
            })
          )
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => error._tag),
          ["ModelsUnavailable", "ConnectionNotFound"]
        );
        yield* api(
          owner,
          (client) =>
            Effect.gen(function* () {
              const [row] = (yield* client.listConnections({ query: { integrations: "models" } }))
                .connections;
              assert.deepInclude(row, { status: "disconnected", reason: "not_connected" });
              assert.include(row?.hint, "isn't available");
            }),
          unaware
        );
      })
  );

  it.effect(
    "an admin connects Anthropic and maps a text role to it, and no decision role goes there",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, reports, report, role } = yield* setup("models-anthropic");
        const anthropic = yield* store.connectProvider(
          { ...who, provider: "anthropic", credentials: Redacted.make("sk-ant-api-key") },
          report
        );
        // The first key of its own type is `main`, beside OpenAI's.
        assert.deepInclude(anthropic, { integration: "anthropic", handle: "main" });
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map(
            (item) => `${item.integration}/${item.handle}`
          ),
          ["anthropic/main", "openai/main"]
        );
        const writer = yield* store.createRole(
          {
            ...who,
            handle: "writer",
            kind: "text",
            description: "Writes notes",
            providerId: anthropic.id,
            model: "claude-haiku-5-5"
          },
          report
        );
        assert.deepStrictEqual(writer.role, {
          kind: "text",
          model: "claude-haiku-5-5",
          providerId: anthropic.id,
          provider: { integration: "anthropic", handle: "main", status: "connected" }
        });
        assert.isTrue(ConnectionStore.serving(writer));

        // Anthropic serves no decision role: none is made there, and none is moved there.
        const refusals = yield* Effect.all([
          Effect.flip(
            store.createRole({
              ...who,
              handle: "sorter",
              kind: "decision",
              description: "",
              providerId: anthropic.id,
              model: "claude-haiku-5-5"
            })
          ),
          Effect.flip(
            store.changeModels({
              ...who,
              id: role.id,
              change: { kind: "remap", providerId: anthropic.id, model: "claude-haiku-5-5" }
            })
          )
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => [error._tag, error.message]),
          Array.from({ length: 2 }, () => [
            "RoleKindUnsupported",
            "This provider has no decision models, so a decision role can't be mapped to it."
          ])
        );
        assert.deepInclude((yield* store.get(who.companyId, role.id)) as object, {
          handle: "triage"
        });
        assert.deepInclude((yield* store.detail(who.companyId, "models", "triage")) as object, {
          status: "connected"
        });

        // A text role moves between the two as any remap does.
        const back = yield* store.createRole({
          ...who,
          handle: "drafter",
          kind: "text",
          description: "",
          providerId: (yield* store.providers(who.companyId)).find(
            (item) => item.integration === "openai"
          )!.id,
          model: "gpt-5-mini"
        });
        assert.deepInclude(
          yield* store.changeModels(
            {
              ...who,
              id: back.id,
              change: { kind: "remap", providerId: anthropic.id, model: "claude-sonnet-5-5" }
            },
            report
          ),
          { change: "remapped" }
        );

        // Discovery shows the roles, never the provider, by any name.
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = yield* client.listConnections({
              query: {
                integrations: [...before, "models", "openai", "anthropic"].join(","),
                all: true
              }
            });
            assert.deepStrictEqual(
              listed.connections.map((row) => `${row.integration}/${row.handle}`).sort(),
              ["models/drafter", "models/triage", "models/writer"]
            );
            const hidden = yield* client.getIntegrationConnection({
              params: { integration: "anthropic", handle: "main" },
              query: { integrations: "models" },
              responseMode: "response-only"
            });
            assert.strictEqual(hidden.status, 404);
          })
        );
        assert.deepStrictEqual(
          reports.map((changed) => `${changed.integration} ${changed.change}`),
          [
            "openai connected",
            "models created",
            "anthropic connected",
            "models created",
            "models remapped"
          ]
        );
      })
  );

  it.effect(
    "a CLI reads a role on Anthropic exactly as one on OpenAI: no answer names a provider",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-anthropic-cli");
        const anthropic = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-api-key")
        });
        const text = (handle: string, providerId: string, model: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "Writes",
            providerId,
            model
          });
        const onOpenAi = yield* text("openai-writer", provider.id, "gpt-5-mini");
        const onAnthropic = yield* text("anthropic-writer", anthropic.id, "claude-haiku-5-5");
        yield* declare(owner, "writer", onAnthropic);
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = (yield* client.listConnections({ query: { integrations: "models" } }))
              .connections;
            /** An answer as a CLI reads it, with the role's own id and handle taken out. */
            const shape = (answer: object, role: ConnectionStore.ModelsConnection) =>
              JSON.parse(
                JSON.stringify(answer)
                  .replaceAll(role.id, "<id>")
                  .replaceAll(role.handle, "<handle>")
              ) as unknown;
            const row = (role: ConnectionStore.ModelsConnection) =>
              shape(
                listed.find((item) => item.id === role.id)!,
                role
              );
            assert.deepStrictEqual(row(onAnthropic), row(onOpenAi));
            const detail = (role: ConnectionStore.ModelsConnection) =>
              Effect.map(
                client.getIntegrationConnection({
                  params: { integration: "models", handle: role.handle },
                  query: { integrations: "models" }
                }),
                (answer) => shape(answer, role)
              );
            const details = [yield* detail(onOpenAi), yield* detail(onAnthropic)];
            assert.deepStrictEqual(details[1], details[0]);
            for (const said of [JSON.stringify(listed), JSON.stringify(details)]) {
              assert.notInclude(said, 'anthropic"');
              assert.notInclude(said, anthropic.id);
            }
            // The release before Models decodes the listing it asks for, as before.
            const answer = yield* client.listConnections({
              query: { integrations: olderCli, all: true },
              responseMode: "response-only"
            });
            assert.deepStrictEqual((yield* decodeOlderListing(yield* answer.json)).connections, []);
          })
        );
      })
  );

  it.effect(
    "a store that knows OpenAI alone, as the release before Anthropic does, leaves Anthropic's rows unreachable",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-before-anthropic");
        const anthropic = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-api-key")
        });
        const writer = yield* store.createRole({
          ...who,
          handle: "writer",
          kind: "text",
          description: "",
          providerId: anthropic.id,
          model: "claude-haiku-5-5"
        });
        yield* declare(owner, "writer", writer);
        // The current store with the release before's allowlist: it shows the filters hide what
        // they should, not that the release before's own code does.
        const earlier = yield* SqlConnectionStore.knowing([...before, "models", "openai"]);
        assert.deepStrictEqual(
          (yield* earlier.providers(who.companyId)).map((item) => item.id),
          [provider.id]
        );
        const read = (yield* earlier.list(who.companyId)).find((row) => row.id === writer.id);
        assert.strictEqual(read?.integration, "models");
        if (read?.integration === "models") assert.isNull(read.role.provider);
        assert.isFalse(ConnectionStore.serving(read!));
        assert.strictEqual(
          (yield* earlier.detail(who.companyId, "models", "writer")).status,
          "disconnected"
        );
        // A call finds no provider it knows, so the call is refused unavailable, nothing sent.
        const call = yield* earlier.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        // A published call's read has no machine key that could have stopped working.
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.isUndefined(call.provider);
        assert.isUndefined(call.key);
        const refusals = yield* Effect.all([
          Effect.flip(
            earlier.connectProvider({
              ...who,
              provider: "anthropic",
              handle: "second",
              credentials: Redacted.make("sk-ant-x")
            })
          ),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: writer.id,
              change: { kind: "remap", providerId: anthropic.id, model: "claude-sonnet-5-5" }
            })
          ),
          Effect.flip(
            earlier.changeModels({ ...who, id: anthropic.id, change: { kind: "pause" } })
          ),
          Effect.flip(
            earlier.changeModels({ ...who, id: anthropic.id, change: { kind: "delete" } })
          )
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => error._tag),
          ["ModelsUnavailable", "ConnectionNotFound", "ConnectionNotFound", "ConnectionNotFound"]
        );
        yield* api(
          owner,
          (client) =>
            Effect.gen(function* () {
              const row = (yield* client.listConnections({
                query: { integrations: "models" }
              })).connections.find((item) => item.handle === "writer");
              assert.deepInclude(row, { status: "disconnected", reason: "not_connected" });
              assert.include(row?.hint, "isn't available");
            }),
          earlier
        );
        // The release that knows it serves it again, untouched.
        assert.isTrue(ConnectionStore.serving(yield* store.get(who.companyId, writer.id)));
      })
  );

  /** AWS's documented example access key, in a region. */
  const bedrockKey = (region = "eu-west-1") =>
    Models.bedrockCredentials({
      region,
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
    });

  it.effect(
    "an admin connects Bedrock by region and access key and maps a text role to it, and no decision role goes there",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, reports, report, role } = yield* setup("models-bedrock");
        const bedrock = yield* store.connectProvider(
          { ...who, provider: "bedrock", credentials: bedrockKey() },
          report
        );
        // The first key of its own type is `main`, beside OpenAI's.
        assert.deepInclude(bedrock, { integration: "bedrock", handle: "main" });
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map(
            (item) => `${item.integration}/${item.handle}`
          ),
          ["bedrock/main", "openai/main"]
        );
        const writer = yield* store.createRole(
          {
            ...who,
            handle: "writer",
            kind: "text",
            description: "Writes notes",
            providerId: bedrock.id,
            model: "anthropic.claude-3-sonnet-20240229-v1:0"
          },
          report
        );
        assert.deepStrictEqual(writer.role, {
          kind: "text",
          model: "anthropic.claude-3-sonnet-20240229-v1:0",
          providerId: bedrock.id,
          provider: { integration: "bedrock", handle: "main", status: "connected" }
        });
        assert.isTrue(ConnectionStore.serving(writer));
        // A call from a patch that declares the role reads the region and both keys it was
        // connected with.
        yield* declare(owner, "writer", writer);
        const call = yield* store.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        // A published call's read has no machine key that could have stopped working.
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.deepStrictEqual(
          Models.readBedrockCredentials(call.key!),
          Option.some({
            region: "eu-west-1",
            accessKeyId: "AKIAIOSFODNN7EXAMPLE",
            secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
          })
        );

        // Bedrock serves no decision role: none is made there, and none is moved there.
        const refusals = yield* Effect.all([
          Effect.flip(
            store.createRole({
              ...who,
              handle: "sorter",
              kind: "decision",
              description: "",
              providerId: bedrock.id,
              model: "anthropic.claude-3-sonnet-20240229-v1:0"
            })
          ),
          Effect.flip(
            store.changeModels({
              ...who,
              id: role.id,
              change: {
                kind: "remap",
                providerId: bedrock.id,
                model: "anthropic.claude-3-sonnet-20240229-v1:0"
              }
            })
          )
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => [error._tag, error.message]),
          Array.from({ length: 2 }, () => [
            "RoleKindUnsupported",
            "This provider has no decision models, so a decision role can't be mapped to it."
          ])
        );
        assert.deepInclude((yield* store.detail(who.companyId, "models", "triage")) as object, {
          status: "connected"
        });
        // Discovery shows the roles, never the provider, by any name.
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = yield* client.listConnections({
              query: {
                integrations: [...before, "models", "openai", "bedrock"].join(","),
                all: true
              }
            });
            assert.deepStrictEqual(
              listed.connections.map((row) => `${row.integration}/${row.handle}`).sort(),
              ["models/triage", "models/writer"]
            );
            const hidden = yield* client.getIntegrationConnection({
              params: { integration: "bedrock", handle: "main" },
              query: { integrations: "models" },
              responseMode: "response-only"
            });
            assert.strictEqual(hidden.status, 404);
          })
        );
        assert.deepStrictEqual(
          reports.map((changed) => `${changed.integration} ${changed.change}`),
          ["openai connected", "models created", "bedrock connected", "models created"]
        );
      })
  );

  it.effect(
    "refuses Bedrock credentials not in AWS's form, on connect and on Replace key, keeping nothing",
    () =>
      Effect.gen(function* () {
        const { store, who, provider } = yield* setup("models-bedrock-form");
        const values = {
          region: "us-east-1",
          accessKeyId: "AKIAIOSFODNN7EXAMPLE",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
        };
        const refused = [
          [
            "a host for the region",
            { ...values, region: "bedrock-runtime.us-east-1.amazonaws.com" }
          ],
          ["an address", { ...values, region: "https://bedrock-runtime.us-east-1.amazonaws.com" }],
          ["a region in capitals", { ...values, region: "US-EAST-1" }],
          ["a region with a space", { ...values, region: "us-east-1 " }],
          ["a region without its parts", { ...values, region: "useast1" }],
          ["an access key id too short", { ...values, accessKeyId: "AKIA" }],
          ["no secret", { ...values, secretAccessKey: "" }],
          ["a blank secret", { ...values, secretAccessKey: " \t " }],
          ["a host beside the three", { ...values, endpoint: "https://bedrock.example" }]
        ] as const;
        const forms = [
          ...refused.map(([name, value]) => [name, Redacted.make(JSON.stringify(value))] as const),
          ["a key alone", Redacted.make("AKIAIOSFODNN7EXAMPLE")] as const
        ];
        for (const [name, credentials] of forms) {
          const error = yield* Effect.flip(
            store.connectProvider({ ...who, provider: "bedrock", credentials })
          );
          assert.strictEqual(error._tag, "InvalidProviderCredentials", name);
          assert.include(error.message, "region code such as us-east-1, never a host", name);
        }
        // A temporary key from AWS STS needs a session token, which Patchy doesn't take.
        const temporary = yield* Effect.flip(
          store.connectProvider({
            ...who,
            provider: "bedrock",
            credentials: Redacted.make(
              JSON.stringify({ ...values, accessKeyId: "ASIAIOSFODNN7EXAMPLE" })
            )
          })
        );
        assert.strictEqual(temporary._tag, "InvalidProviderCredentials");
        assert.include(temporary.message, "long-term access key");
        // A temporary key is named as one, whatever else is wrong beside it.
        const temporaryElsewhere = yield* Effect.flip(
          store.connectProvider({
            ...who,
            provider: "bedrock",
            credentials: Redacted.make(
              JSON.stringify({
                ...values,
                region: "US-EAST-1",
                accessKeyId: "ASIAIOSFODNN7EXAMPLE"
              })
            )
          })
        );
        assert.deepInclude(temporaryElsewhere, { reason: "temporary", value: "accessKeyId" });
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map((item) => item.integration),
          ["openai"]
        );
        // A region's last part may be more than one digit.
        for (const region of ["us-gov-west-1", "ap-southeast-10", "eu-west-1"])
          assert.isTrue(Option.isSome(Models.readBedrockCredentials(bedrockKey(region))), region);
        // Partitions served outside amazonaws.com: China's, the European Sovereign Cloud's, ISO's.
        for (const region of [
          "cn-north-1",
          "cn-northwest-1",
          "eusc-de-east-1",
          "us-iso-east-1",
          "us-isob-east-1",
          "us-isof-south-1",
          "eu-isoe-west-1"
        ])
          assert.isTrue(Option.isNone(Models.readBedrockCredentials(bedrockKey(region))), region);
        // GovCloud's regions are in the same form.
        const bedrock = yield* store.connectProvider({
          ...who,
          provider: "bedrock",
          credentials: bedrockKey("us-gov-west-1")
        });
        const changed = yield* Effect.flip(
          store.changeModels({
            ...who,
            id: bedrock.id,
            change: {
              kind: "replaceKey",
              credentials: Redacted.make(JSON.stringify(refused[0][1]))
            }
          })
        );
        assert.strictEqual(changed._tag, "InvalidProviderCredentials");
        const rekeyedTemporary = yield* Effect.flip(
          store.changeModels({
            ...who,
            id: bedrock.id,
            change: {
              kind: "replaceKey",
              credentials: Redacted.make(
                JSON.stringify({ ...values, accessKeyId: "ASIAIOSFODNN7EXAMPLE" })
              )
            }
          })
        );
        assert.include(rekeyedTemporary.message, "long-term access key");
        const kept = (yield* store.providers(who.companyId)).find((item) => item.id === bedrock.id);
        assert.strictEqual(kept?.credentialRevision, bedrock.credentialRevision);
        // A key in another region would send its roles' input there: refused, the key kept.
        const elsewhere = yield* Effect.flip(
          store.changeModels({
            ...who,
            id: bedrock.id,
            change: { kind: "replaceKey", credentials: bedrockKey("ap-south-1") }
          })
        );
        assert.deepInclude(elsewhere, {
          _tag: "ProviderDestinationFixed",
          value: "region",
          name: "us-gov-west-1"
        });
        assert.strictEqual(
          (yield* store.providers(who.companyId)).find((item) => item.id === bedrock.id)
            ?.credentialRevision,
          bedrock.credentialRevision
        );
        // A new key in its own region replaces the old one, which the dialog shows it keeps.
        assert.deepInclude(
          yield* store.changeModels({
            ...who,
            id: bedrock.id,
            change: {
              kind: "replaceKey",
              credentials: Models.bedrockCredentials({
                region: "us-gov-west-1",
                accessKeyId: "AKIAI44QH8DHBEXAMPLE",
                secretAccessKey: "je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY"
              })
            }
          }),
          { change: "key_replaced" }
        );
        const rekeyed = (yield* store.providers(who.companyId)).find(
          (item) => item.id === bedrock.id
        );
        assert.strictEqual(rekeyed?.credentialRevision, bedrock.credentialRevision + 1);
        // Where its calls go, read with the revision of the key it is sealed with.
        assert.deepStrictEqual(yield* store.providerDestination(who.companyId, bedrock.id), {
          credentialRevision: bedrock.credentialRevision + 1,
          destination: { value: "region", name: "us-gov-west-1", supported: true }
        });
        assert.isUndefined(
          (yield* store.providerDestination(who.companyId, provider.id)).destination
        );
        // OpenAI's key is still any key.
        assert.deepInclude(
          yield* store.changeModels({
            ...who,
            id: provider.id,
            change: { kind: "replaceKey", credentials: Redacted.make("us-east-1") }
          }),
          { change: "key_replaced" }
        );
      })
  );

  it.effect(
    "a CLI reads a role on Bedrock exactly as one on OpenAI: no answer names a provider",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-bedrock-cli");
        const bedrock = yield* store.connectProvider({
          ...who,
          provider: "bedrock",
          credentials: bedrockKey()
        });
        const text = (handle: string, providerId: string, model: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "Writes",
            providerId,
            model
          });
        const onOpenAi = yield* text("openai-writer", provider.id, "gpt-5-mini");
        const onBedrock = yield* text(
          "bedrock-writer",
          bedrock.id,
          "anthropic.claude-3-sonnet-20240229-v1:0"
        );
        yield* declare(owner, "writer", onBedrock);
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = (yield* client.listConnections({ query: { integrations: "models" } }))
              .connections;
            /** An answer as a CLI reads it, with the role's own id and handle taken out. */
            const shape = (answer: object, role: ConnectionStore.ModelsConnection) =>
              JSON.parse(
                JSON.stringify(answer)
                  .replaceAll(role.id, "<id>")
                  .replaceAll(role.handle, "<handle>")
              ) as unknown;
            const row = (role: ConnectionStore.ModelsConnection) =>
              shape(
                listed.find((item) => item.id === role.id)!,
                role
              );
            assert.deepStrictEqual(row(onBedrock), row(onOpenAi));
            const detail = (role: ConnectionStore.ModelsConnection) =>
              Effect.map(
                client.getIntegrationConnection({
                  params: { integration: "models", handle: role.handle },
                  query: { integrations: "models" }
                }),
                (answer) => shape(answer, role)
              );
            const details = [yield* detail(onOpenAi), yield* detail(onBedrock)];
            assert.deepStrictEqual(details[1], details[0]);
            for (const said of [JSON.stringify(listed), JSON.stringify(details)]) {
              assert.notInclude(said, 'bedrock"');
              assert.notInclude(said, bedrock.id);
              assert.notInclude(said, "eu-west-1");
            }
            // The release before Models decodes the listing it asks for, as before.
            const answer = yield* client.listConnections({
              query: { integrations: olderCli, all: true },
              responseMode: "response-only"
            });
            assert.deepStrictEqual((yield* decodeOlderListing(yield* answer.json)).connections, []);
          })
        );
      })
  );

  it.effect(
    "a store that knows OpenAI, Anthropic and Azure OpenAI alone, as the release before Bedrock does, leaves Bedrock's rows unreachable",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-before-bedrock");
        const bedrock = yield* store.connectProvider({
          ...who,
          provider: "bedrock",
          credentials: bedrockKey()
        });
        const writer = yield* store.createRole({
          ...who,
          handle: "writer",
          kind: "text",
          description: "",
          providerId: bedrock.id,
          model: "anthropic.claude-3-sonnet-20240229-v1:0"
        });
        yield* declare(owner, "writer", writer);
        // The current store with the release before's allowlist: it shows the filters hide what
        // they should, not that the release before's own code does.
        const earlier = yield* SqlConnectionStore.knowing([
          ...before,
          "models",
          "openai",
          "anthropic",
          "azure-openai"
        ]);
        assert.deepStrictEqual(
          (yield* earlier.providers(who.companyId)).map((item) => item.id),
          [provider.id]
        );
        const read = (yield* earlier.list(who.companyId)).find((row) => row.id === writer.id);
        assert.strictEqual(read?.integration, "models");
        if (read?.integration === "models") assert.isNull(read.role.provider);
        assert.isFalse(ConnectionStore.serving(read!));
        assert.strictEqual(
          (yield* earlier.detail(who.companyId, "models", "writer")).status,
          "disconnected"
        );
        // A call finds no provider it knows, so it reads no key and is refused, nothing sent.
        const call = yield* earlier.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        // A published call's read has no machine key that could have stopped working.
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.isUndefined(call.provider);
        assert.isUndefined(call.key);
        const refusals = yield* Effect.all([
          Effect.flip(
            earlier.connectProvider({
              ...who,
              provider: "bedrock",
              handle: "second",
              credentials: bedrockKey()
            })
          ),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: writer.id,
              change: { kind: "remap", providerId: bedrock.id, model: "amazon.nova-lite-v1:0" }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: bedrock.id, change: { kind: "pause" } })),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: bedrock.id,
              change: { kind: "replaceKey", credentials: bedrockKey("us-east-1") }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: bedrock.id, change: { kind: "delete" } }))
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => error._tag),
          [
            "ModelsUnavailable",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound"
          ]
        );
        yield* api(
          owner,
          (client) =>
            Effect.gen(function* () {
              const row = (yield* client.listConnections({
                query: { integrations: "models" }
              })).connections.find((item) => item.handle === "writer");
              assert.deepInclude(row, { status: "disconnected", reason: "not_connected" });
              assert.include(row?.hint, "isn't available");
            }),
          earlier
        );
        // The release that knows it serves it again, untouched.
        assert.isTrue(ConnectionStore.serving(yield* store.get(who.companyId, writer.id)));
      })
  );

  /**
   * An Azure OpenAI resource's credentials as the connect form will seal what an admin typed,
   * whatever it is: the store alone decides whether they're kept.
   */
  const azure = (resource: string, key = "azure-resource-key") =>
    Models.azureCredentials({ resource, key });

  it.effect(
    "an admin connects Azure OpenAI by resource name and key and maps a text and a decision role to its deployments",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, reports, report, role } = yield* setup("models-azure");
        const resource = yield* store.connectProvider(
          { ...who, provider: "azure-openai", credentials: azure("juniper-ai") },
          report
        );
        // The first key of its own type is `main`, beside OpenAI's.
        assert.deepInclude(resource, { integration: "azure-openai", handle: "main" });
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map(
            (item) => `${item.integration}/${item.handle}`
          ),
          ["azure-openai/main", "openai/main"]
        );
        // A role's model on Azure is the deployment's name, which the admin chose.
        const writer = yield* store.createRole(
          {
            ...who,
            handle: "writer",
            kind: "text",
            description: "Writes notes",
            providerId: resource.id,
            model: "juniper-writer"
          },
          report
        );
        assert.deepStrictEqual(writer.role, {
          kind: "text",
          model: "juniper-writer",
          providerId: resource.id,
          provider: { integration: "azure-openai", handle: "main", status: "connected" }
        });
        assert.isTrue(ConnectionStore.serving(writer));
        // The call's read finds the resource's name and key as they were sealed together.
        yield* declare(owner, "writer", writer);
        const call = yield* store.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        // A published call's read has no machine key that could have stopped working.
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.deepStrictEqual(Option.getOrUndefined(Models.readAzureCredentials(call.key!)), {
          resource: "juniper-ai",
          key: "azure-resource-key"
        });

        // Azure OpenAI serves decision roles too: one is made there, and one is moved there, each
        // on a deployment's name, which no list of models can check.
        const sorter = yield* store.createRole(
          {
            ...who,
            handle: "sorter",
            kind: "decision",
            description: "Sorts on Azure",
            providerId: resource.id,
            model: "juniper-decider"
          },
          report
        );
        assert.deepStrictEqual(sorter.role, {
          kind: "decision",
          model: "juniper-decider",
          providerId: resource.id,
          provider: { integration: "azure-openai", handle: "main", status: "connected" }
        });
        assert.deepInclude(
          yield* store.changeModels(
            {
              ...who,
              id: role.id,
              change: { kind: "remap", providerId: resource.id, model: "juniper-decider" }
            },
            report
          ),
          { change: "remapped" }
        );
        assert.deepInclude((yield* store.detail(who.companyId, "models", "triage")) as object, {
          status: "connected"
        });

        // Discovery shows the role, never the provider. A listing can't name it, since the query
        // takes no name with a hyphen, and its detail isn't found.
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = yield* client.listConnections({
              query: {
                integrations: [...before, "models", "openai", "anthropic"].join(","),
                all: true
              }
            });
            assert.deepStrictEqual(
              listed.connections.map((row) => `${row.integration}/${row.handle}`).sort(),
              ["models/sorter", "models/triage", "models/writer"]
            );
            const hidden = yield* client.getIntegrationConnection({
              params: { integration: "azure-openai", handle: "main" },
              query: { integrations: "models" },
              responseMode: "response-only"
            });
            assert.strictEqual(hidden.status, 404);
          })
        );
        assert.deepStrictEqual(
          reports.map((changed) => `${changed.integration} ${changed.change}`),
          [
            "openai connected",
            "models created",
            "azure-openai connected",
            "models created",
            "models created",
            "models remapped"
          ]
        );
      })
  );

  it.effect(
    "refuses an Azure OpenAI resource Azure wouldn't name, or a typed host, sealed as the form seals it, keeping nothing",
    () =>
      Effect.gen(function* () {
        const { store, who, reports, report } = yield* setup("models-azure-names");
        const refused = [
          azure("juniper-ai.openai.azure.com"),
          azure("https://juniper-ai.openai.azure.com"),
          azure("juniper-ai/openai"),
          azure("juniper_ai"),
          azure("-juniper"),
          azure("juniper-"),
          azure("j"),
          azure(`j${"a".repeat(63)}x`),
          azure("juniper-ai", ""),
          Redacted.make(JSON.stringify({ resource: "juniper-ai", key: "k", endpoint: "x" })),
          Redacted.make("azure-resource-key")
        ];
        for (const credentials of refused) {
          const error = yield* Effect.flip(
            store.connectProvider({ ...who, provider: "azure-openai", credentials }, report)
          );
          assert.strictEqual(error._tag, "InvalidProviderCredentials");
          assert.strictEqual("code" in error ? error.code : undefined, "invalid_credentials");
          assert.include(error.message, "https://<name>.openai.azure.com");
        }
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map((item) => item.integration),
          ["openai"]
        );
        // The longest and shortest names Azure gives are kept.
        for (const [handle, name] of [
          ["longest", `j${"a".repeat(62)}x`],
          ["shortest", "j1"]
        ] as const)
          assert.deepInclude(
            yield* store.connectProvider(
              { ...who, provider: "azure-openai", handle, credentials: azure(name) },
              report
            ),
            { integration: "azure-openai" }
          );
        // A new key for it is held to the same rule, and a refused one changes nothing.
        const [kept] = (yield* store.providers(who.companyId)).filter(
          (item) => item.integration === "azure-openai"
        );
        const replace = (credentials: Redacted.Redacted<string>) =>
          store.changeModels(
            { ...who, id: kept!.id, change: { kind: "replaceKey", credentials } },
            report
          );
        const error = yield* Effect.flip(replace(azure("juniper-ai.openai.azure.com")));
        assert.strictEqual(error._tag, "InvalidProviderCredentials");
        const unchanged = (yield* store.providers(who.companyId)).find(
          (item) => item.id === kept!.id
        );
        assert.strictEqual(unchanged!.credentialRevision, kept!.credentialRevision);
        // A new key for the same resource is kept; another resource is another provider.
        const elsewhere = yield* Effect.flip(replace(azure("juniper-ai-2")));
        assert.strictEqual(elsewhere._tag, "ProviderDestinationFixed");
        // The first by handle is `longest`, on the longest name.
        assert.deepInclude(yield* replace(azure(`j${"a".repeat(62)}x`, "azure-new-key")), {
          change: "key_replaced"
        });
        assert.deepStrictEqual(
          reports.map((changed) => `${changed.integration} ${changed.change}`),
          [
            "openai connected",
            "models created",
            "azure-openai connected",
            "azure-openai connected",
            "azure-openai key_replaced"
          ]
        );
      })
  );

  it.effect(
    "a decision role on OpenAI takes the model its decisions document, made or remapped",
    () =>
      Effect.gen(function* () {
        const { store, who, provider } = yield* setup("models-decides");
        const decision = (handle: string, model: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "decision",
            description: "",
            providerId: provider.id,
            model
          });
        const refused = yield* Effect.flip(decision("guesses", "gpt-5-mini"));
        assert.strictEqual(refused._tag, "ModelNotServed");
        assert.include(refused.message, "gpt-6-luna");
        const made = yield* decision("decides", "gpt-6-luna");
        const moved = yield* Effect.flip(
          store.changeModels({
            ...who,
            id: made.id,
            change: { kind: "remap", providerId: provider.id, model: "gpt-5" }
          })
        );
        assert.strictEqual(moved._tag, "ModelNotServed");
        // A text role on OpenAI takes any model it serves.
        const text = yield* store.createRole({
          ...who,
          handle: "writes",
          kind: "text",
          description: "",
          providerId: provider.id,
          model: "gpt-5-mini"
        });
        assert.strictEqual(text.role.model, "gpt-5-mini");
        assert.deepStrictEqual(
          (yield* store.list(who.companyId)).flatMap((row) =>
            row.integration === "models" ? [`${row.handle} ${row.role.model}`] : []
          ),
          ["decides gpt-6-luna", "triage gpt-6-luna", "writes gpt-5-mini"]
        );
      })
  );

  it.effect("refuses a key no request header can carry, from any provider, keeping nothing", () =>
    Effect.gen(function* () {
      const { store, who, provider } = yield* setup("models-key-shape");
      for (const [integration, credentials] of [
        ["openai", Redacted.make("")],
        ["openai", Redacted.make("sk-with a-space")],
        ["anthropic", Redacted.make("sk-ant-line\nbreak")],
        ["anthropic", Redacted.make(`sk-${"k".repeat(510)}`)],
        ["azure-openai", azure("juniper-ai", "key with-space")],
        ["openrouter", Redacted.make("sk-or-v1 spaced")],
        ["openrouter", Redacted.make("")]
      ] as const) {
        const error = yield* Effect.flip(
          store.connectProvider({ ...who, provider: integration, handle: "spare", credentials })
        );
        assert.strictEqual(error._tag, "InvalidProviderCredentials", integration);
      }
      const replaced = yield* Effect.flip(
        store.changeModels({
          ...who,
          id: provider.id,
          change: { kind: "replaceKey", credentials: Redacted.make("sk two") }
        })
      );
      assert.strictEqual(replaced._tag, "InvalidProviderCredentials");
      assert.deepStrictEqual(
        (yield* store.providers(who.companyId)).map(
          (item) => `${item.handle} ${item.credentialRevision}`
        ),
        [`main ${provider.credentialRevision}`]
      );
    })
  );

  it.effect(
    "makes a role with its audience and guest block, or refuses it whole for a team that isn't the company's",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-role-audience");
        const team = yield* (yield* Teams.Teams).create({
          companyId: who.companyId,
          actorId: who.userId,
          name: "Support"
        });
        const role = (handle: string, teamIds: ReadonlyArray<string>) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "",
            providerId: provider.id,
            model: "gpt-5-mini",
            audience: { kind: "teams", teamIds },
            blockGuests: true
          });
        const made = yield* role("support-notes", [team.id]);
        assert.isTrue(made.blockGuests);
        assert.deepStrictEqual(yield* store.audience(who.companyId, made.id), {
          kind: "teams",
          teamIds: [team.id]
        });
        // Its owner isn't on the team, so the admin who made it can't build with it.
        assert.isFalse(yield* store.canUse(who.companyId, made.id, owner.user.id));
        for (const teamIds of [[], ["team_of_another_company"]]) {
          const error = yield* Effect.flip(role("stranger-notes", teamIds));
          assert.strictEqual(error._tag, "InvalidConnectionAudience");
        }
        assert.notInclude(
          (yield* store.list(who.companyId)).map((row) => row.handle),
          "stranger-notes"
        );
      })
  );

  it.effect(
    "a CLI reads a role on Azure OpenAI exactly as one on OpenAI: no answer names a provider",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-azure-cli");
        const resource = yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          credentials: azure("juniper-ai")
        });
        const text = (handle: string, providerId: string, model: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "Writes",
            providerId,
            model
          });
        const onOpenAi = yield* text("openai-writer", provider.id, "gpt-5-mini");
        const onAzure = yield* text("azure-writer", resource.id, "juniper-writer");
        yield* declare(owner, "writer", onAzure);
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = (yield* client.listConnections({ query: { integrations: "models" } }))
              .connections;
            /** An answer as a CLI reads it, with the role's own id, handle and model taken out. */
            const shape = (answer: object, role: ConnectionStore.ModelsConnection) =>
              JSON.parse(
                JSON.stringify(answer)
                  .replaceAll(role.id, "<id>")
                  .replaceAll(role.handle, "<handle>")
              ) as unknown;
            const row = (role: ConnectionStore.ModelsConnection) =>
              shape(
                listed.find((item) => item.id === role.id)!,
                role
              );
            assert.deepStrictEqual(row(onAzure), row(onOpenAi));
            const detail = (role: ConnectionStore.ModelsConnection) =>
              Effect.map(
                client.getIntegrationConnection({
                  params: { integration: "models", handle: role.handle },
                  query: { integrations: "models" }
                }),
                (answer) => shape(answer, role)
              );
            const details = [yield* detail(onOpenAi), yield* detail(onAzure)];
            assert.deepStrictEqual(details[1], details[0]);
            for (const said of [JSON.stringify(listed), JSON.stringify(details)]) {
              assert.notInclude(said, "azure-openai");
              assert.notInclude(said, "juniper-ai");
              assert.notInclude(said, resource.id);
            }
            // The release before Models decodes the listing it asks for, as before.
            const answer = yield* client.listConnections({
              query: { integrations: olderCli, all: true },
              responseMode: "response-only"
            });
            assert.deepStrictEqual((yield* decodeOlderListing(yield* answer.json)).connections, []);
          })
        );
      })
  );

  it.effect(
    "a store that knows OpenAI and Anthropic alone, as the release before Azure OpenAI does, leaves Azure OpenAI's rows unreachable",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-before-azure");
        const resource = yield* store.connectProvider({
          ...who,
          provider: "azure-openai",
          credentials: azure("juniper-ai")
        });
        const writer = yield* store.createRole({
          ...who,
          handle: "writer",
          kind: "text",
          description: "",
          providerId: resource.id,
          model: "juniper-writer"
        });
        yield* declare(owner, "writer", writer);
        // The current store with the release before's allowlist: it shows the filters hide what
        // they should, not that the release before's own code does.
        const earlier = yield* SqlConnectionStore.knowing([
          ...before,
          "models",
          "openai",
          "anthropic"
        ]);
        assert.deepStrictEqual(
          (yield* earlier.providers(who.companyId)).map((item) => item.id),
          [provider.id]
        );
        const read = (yield* earlier.list(who.companyId)).find((row) => row.id === writer.id);
        assert.strictEqual(read?.integration, "models");
        if (read?.integration === "models") assert.isNull(read.role.provider);
        assert.isFalse(ConnectionStore.serving(read!));
        assert.strictEqual(
          (yield* earlier.detail(who.companyId, "models", "writer")).status,
          "disconnected"
        );
        // A call finds no provider it knows, so the call is refused unavailable, nothing sent.
        const call = yield* earlier.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        // A published call's read has no machine key that could have stopped working.
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.isUndefined(call.provider);
        assert.isUndefined(call.key);
        const refusals = yield* Effect.all([
          Effect.flip(
            earlier.connectProvider({
              ...who,
              provider: "azure-openai",
              handle: "second",
              credentials: azure("juniper-two")
            })
          ),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: writer.id,
              change: { kind: "remap", providerId: resource.id, model: "juniper-other" }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: resource.id, change: { kind: "pause" } })),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: resource.id,
              change: { kind: "replaceKey", credentials: azure("juniper-two") }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: resource.id, change: { kind: "delete" } }))
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => error._tag),
          [
            "ModelsUnavailable",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound"
          ]
        );
        yield* api(
          owner,
          (client) =>
            Effect.gen(function* () {
              const row = (yield* client.listConnections({
                query: { integrations: "models" }
              })).connections.find((item) => item.handle === "writer");
              assert.deepInclude(row, { status: "disconnected", reason: "not_connected" });
              assert.include(row?.hint, "isn't available");
            }),
          earlier
        );
        // The release that knows it serves it again, untouched.
        assert.isTrue(ConnectionStore.serving(yield* store.get(who.companyId, writer.id)));
      })
  );

  /** An OpenRouter key as an admin pastes it. */
  const routerKey = Redacted.make("sk-or-v1-router-key");

  it.effect(
    "an admin connects OpenRouter by its key and maps a decision and a text role to it",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, reports, report, role } = yield* setup("models-router");
        const router = yield* store.connectProvider(
          { ...who, provider: "openrouter", credentials: routerKey },
          report
        );
        // The first key of its own type is `main`, beside OpenAI's.
        assert.deepInclude(router, { integration: "openrouter", handle: "main" });
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map(
            (item) => `${item.integration}/${item.handle}`
          ),
          ["openai/main", "openrouter/main"]
        );
        // A role's model on OpenRouter is its author and slug, a variant included.
        const writer = yield* store.createRole(
          {
            ...who,
            handle: "writer",
            kind: "text",
            description: "Writes notes",
            providerId: router.id,
            model: "openai/gpt-5-mini"
          },
          report
        );
        assert.deepStrictEqual(writer.role, {
          kind: "text",
          model: "openai/gpt-5-mini",
          providerId: router.id,
          provider: { integration: "openrouter", handle: "main", status: "connected" }
        });
        assert.isTrue(ConnectionStore.serving(writer));
        // The call's read finds the key as it was sealed.
        yield* declare(owner, "writer", writer);
        const call = yield* store.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        // A published call's read has no machine key that could have stopped working.
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.strictEqual(Redacted.value(call.key!), Redacted.value(routerKey));
        assert.deepInclude(call.provider, { integration: "openrouter", status: "connected" });

        // OpenRouter decides too: a decision role is made there, and one is moved there.
        const sorter = yield* store.createRole(
          {
            ...who,
            handle: "sorter",
            kind: "decision",
            description: "Sorts on OpenRouter",
            providerId: router.id,
            model: "typesafe/jev-1.14"
          },
          report
        );
        assert.deepInclude(sorter.role, { kind: "decision", model: "typesafe/jev-1.14" });
        assert.deepInclude(
          yield* store.changeModels(
            {
              ...who,
              id: role.id,
              change: { kind: "remap", providerId: router.id, model: "liquid/d1.2:free" }
            },
            report
          ),
          { change: "remapped" }
        );
        assert.deepInclude((yield* store.detail(who.companyId, "models", "triage")) as object, {
          status: "connected"
        });

        // Discovery shows the roles, never the provider.
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = yield* client.listConnections({
              query: {
                integrations: [...before, "models", "openai", "openrouter"].join(","),
                all: true
              }
            });
            assert.deepStrictEqual(
              listed.connections.map((row) => `${row.integration}/${row.handle}`).sort(),
              ["models/sorter", "models/triage", "models/writer"]
            );
            const hidden = yield* client.getIntegrationConnection({
              params: { integration: "openrouter", handle: "main" },
              query: {},
              responseMode: "response-only"
            });
            assert.strictEqual(hidden.status, 404);
          })
        );
        assert.deepStrictEqual(
          reports.map((changed) => `${changed.integration} ${changed.change}`),
          [
            "openai connected",
            "models created",
            "openrouter connected",
            "models created",
            "models created",
            "models remapped"
          ]
        );
      })
  );

  it.effect(
    "refuses an OpenRouter model id without its author and slug, on a role made or moved there, keeping nothing",
    () =>
      Effect.gen(function* () {
        const { store, who, provider, role, roleNow } = yield* setup("models-router-ids");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: routerKey
        });
        const make = (model: string, providerId = router.id) =>
          store.createRole({
            ...who,
            handle: "second",
            kind: "text",
            description: "",
            providerId,
            model
          });
        // Each a model id elsewhere: no author, no slug, or a path past author and slug.
        for (const model of ["gpt-5-mini", "openai/", "openai/gpt/5", "openai//x"]) {
          const made = yield* Effect.flip(make(model));
          assert.strictEqual(made._tag, "InvalidModelId", model);
          assert.include(made.message, "openai/gpt-5-mini", model);
          const moved = yield* Effect.flip(
            store.changeModels({
              ...who,
              id: role.id,
              change: { kind: "remap", providerId: router.id, model }
            })
          );
          assert.strictEqual(moved._tag, "InvalidModelId", model);
        }
        // Nothing was made, and the role stays where it was.
        assert.deepStrictEqual(
          (yield* store.list(who.companyId)).map((row) => row.handle),
          ["triage"]
        );
        assert.deepInclude((yield* roleNow).role, { providerId: provider.id, model: "gpt-6-luna" });
        // A bare id is still one OpenAI takes.
        assert.deepInclude((yield* make("gpt-5-mini", provider.id)).role, {
          providerId: provider.id
        });
      })
  );

  it.effect(
    "refuses a model whose variant adds a web search on a role made or moved onto OpenRouter, and takes one whose variant doesn't",
    () =>
      Effect.gen(function* () {
        const { store, who, provider, role, roleNow } = yield* setup("models-router-online");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: routerKey
        });
        const make = (handle: string, model: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "",
            providerId: router.id,
            model
          });
        // In any case: OpenRouter's ids are compared lowercased.
        for (const model of [
          "openai/gpt-5-mini:online",
          "liquid/lfm-2.5-2.6b:free:online",
          "openai/gpt-5-mini:online:nitro",
          "openai/gpt-5-mini:ONLINE",
          "OpenAI/GPT-5-mini:Online"
        ]) {
          const made = yield* Effect.flip(make("searching", model));
          assert.strictEqual(made._tag, "InvalidModelId", model);
          assert.include(made.message, ":online", model);
          assert.notInclude(made.message, "router", model);
          const moved = yield* Effect.flip(
            store.changeModels({
              ...who,
              id: role.id,
              change: { kind: "remap", providerId: router.id, model }
            })
          );
          assert.strictEqual(moved._tag, "InvalidModelId", model);
        }
        assert.deepInclude((yield* roleNow).role, { providerId: provider.id, model: "gpt-6-luna" });
        // A catalog entry, or a variant that only routes, is the admin's to choose.
        for (const [handle, model] of [
          ["free", "liquid/lfm-2.5-2.6b:free"],
          ["fast", "openai/gpt-5-mini:nitro"],
          ["cheap", "openai/gpt-5-mini:floor"],
          ["exact", "openai/gpt-5-mini:exacto"]
        ] as const)
          assert.deepInclude((yield* make(handle, model)).role, { model });
      })
  );

  it.effect(
    "refuses OpenRouter's own names and a router on a role made or moved onto OpenRouter, in any case, each in words of its own",
    () =>
      Effect.gen(function* () {
        const { store, who, provider, role, roleNow } = yield* setup("models-router-routers");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: routerKey
        });
        const make = (handle: string, model: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "",
            providerId: router.id,
            model
          });
        // OpenRouter's own namespace, its routers and tools alike; an author's `auto`, which Jev
        // routes among that author's models; and the routers others built, with a variant or not.
        for (const [model, words] of [
          ...[
            "openrouter/auto",
            "openrouter/auto-beta",
            "openrouter/auto-code",
            "openrouter/free",
            "openrouter/pareto-code",
            "openrouter/fusion",
            "openrouter/fusion-flash",
            "openrouter/fusion-flash:free",
            "openrouter/bodybuilder",
            "OpenRouter/Auto"
          ].map((model) => [model, "OpenRouter's own routers and tools"] as const),
          ...[
            "openai/auto",
            "Anthropic/AUTO",
            "nvidia/switchyard",
            "NVIDIA/Switchyard",
            "typesafe/jev-router",
            "typesafe/jev-router:nitro",
            "switchpoint/router",
            "SwitchPoint/Router"
          ].map((model) => [model, "one model, not a router"] as const)
        ]) {
          const made = yield* Effect.flip(make("routed", model));
          assert.strictEqual(made._tag, "InvalidModelId", model);
          assert.include(made.message, words, model);
          assert.notInclude(made.message, ":online", model);
          const moved = yield* Effect.flip(
            store.changeModels({
              ...who,
              id: role.id,
              change: { kind: "remap", providerId: router.id, model }
            })
          );
          assert.strictEqual(moved._tag, "InvalidModelId", model);
        }
        assert.deepInclude((yield* roleNow).role, { providerId: provider.id, model: "gpt-6-luna" });
        // A model whose slug only starts like a router's is a model.
        for (const [handle, model] of [
          ["auto-like", "openai/autopilot-1"],
          ["jev", "typesafe/jev-1.14"],
          ["nemotron", "nvidia/nemotron-nano-12b"]
        ] as const)
          assert.deepInclude((yield* make(handle, model)).role, { model });
      })
  );

  it.effect(
    "refuses on a role's Edit each id OpenRouter's rule refuses, with that reason, keeping the role as it was",
    () =>
      Effect.gen(function* () {
        const { store, who, provider, role, roleNow } = yield* setup("models-router-edit");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: routerKey
        });
        // Edit is the third way a role's provider and model change, beside its making and a remap.
        for (const [model, reason] of [
          ["gpt-5-mini", "form"],
          ["openai/gpt-5-mini:Online", "search"],
          ["openrouter/fusion", "openrouter"],
          ["typesafe/jev-router", "router"]
        ] as const) {
          const drawn = yield* store.roleForEdit(who.companyId, role.id);
          const refused = yield* Effect.flip(
            store.editRole({
              ...who,
              id: role.id,
              revision: drawn.revision,
              providerId: router.id,
              model,
              description: "",
              audience: { kind: "company" },
              blockGuests: false
            })
          );
          assert.deepInclude(
            refused,
            { _tag: "InvalidModelId", provider: "openrouter", reason },
            model
          );
        }
        assert.deepInclude((yield* roleNow).role, { providerId: provider.id, model: "gpt-6-luna" });
        // By its author and slug, it moves.
        const drawn = yield* store.roleForEdit(who.companyId, role.id);
        const moved = yield* store.editRole({
          ...who,
          id: role.id,
          revision: drawn.revision,
          providerId: router.id,
          model: "typesafe/jev-1.14",
          description: "",
          audience: { kind: "company" },
          blockGuests: false
        });
        assert.deepInclude(moved.role, { providerId: router.id, model: "typesafe/jev-1.14" });
      })
  );

  it.effect(
    "a CLI reads a role on OpenRouter exactly as one on OpenAI: no answer names a provider",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-router-cli");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: routerKey
        });
        const text = (handle: string, providerId: string, model: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "Writes",
            providerId,
            model
          });
        const onOpenAi = yield* text("openai-writer", provider.id, "gpt-5-mini");
        const onRouter = yield* text("router-writer", router.id, "openai/gpt-5-mini");
        yield* declare(owner, "writer", onRouter);
        yield* api(owner, (client) =>
          Effect.gen(function* () {
            const listed = (yield* client.listConnections({ query: { integrations: "models" } }))
              .connections;
            /** An answer as a CLI reads it, with the role's own id and handle taken out. */
            const shape = (answer: object, role: ConnectionStore.ModelsConnection) =>
              JSON.parse(
                JSON.stringify(answer)
                  .replaceAll(role.id, "<id>")
                  .replaceAll(role.handle, "<handle>")
              ) as unknown;
            const row = (role: ConnectionStore.ModelsConnection) =>
              shape(
                listed.find((item) => item.id === role.id)!,
                role
              );
            assert.deepStrictEqual(row(onRouter), row(onOpenAi));
            const detail = (role: ConnectionStore.ModelsConnection) =>
              Effect.map(
                client.getIntegrationConnection({
                  params: { integration: "models", handle: role.handle },
                  query: { integrations: "models" }
                }),
                (answer) => shape(answer, role)
              );
            const details = [yield* detail(onOpenAi), yield* detail(onRouter)];
            assert.deepStrictEqual(details[1], details[0]);
            for (const said of [JSON.stringify(listed), JSON.stringify(details)]) {
              assert.notInclude(said, "openrouter");
              assert.notInclude(said, router.id);
            }
            // The release before Models decodes the listing it asks for, as before.
            const answer = yield* client.listConnections({
              query: { integrations: olderCli, all: true },
              responseMode: "response-only"
            });
            assert.deepStrictEqual((yield* decodeOlderListing(yield* answer.json)).connections, []);
          })
        );
      })
  );

  it.effect(
    "a store that knows the providers before OpenRouter, as the release before it does, leaves OpenRouter's rows unreachable",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-before-router");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: routerKey
        });
        const writer = yield* store.createRole({
          ...who,
          handle: "writer",
          kind: "text",
          description: "",
          providerId: router.id,
          model: "openai/gpt-5-mini"
        });
        yield* declare(owner, "writer", writer);
        // The current store with the release before's allowlist: it shows the filters hide what
        // they should, not that the release before's own code does.
        const earlier = yield* SqlConnectionStore.knowing([
          ...before,
          "models",
          "openai",
          "anthropic",
          "azure-openai",
          "bedrock"
        ]);
        assert.deepStrictEqual(
          (yield* earlier.providers(who.companyId)).map((item) => item.id),
          [provider.id]
        );
        const read = (yield* earlier.list(who.companyId)).find((row) => row.id === writer.id);
        assert.strictEqual(read?.integration, "models");
        if (read?.integration === "models") assert.isNull(read.role.provider);
        assert.isFalse(ConnectionStore.serving(read!));
        assert.strictEqual(
          (yield* earlier.detail(who.companyId, "models", "writer")).status,
          "disconnected"
        );
        // A call finds no provider it knows, so the call is refused unavailable, nothing sent.
        const call = yield* earlier.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        // A published call's read has no machine key that could have stopped working.
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.isUndefined(call.provider);
        assert.isUndefined(call.key);
        const refusals = yield* Effect.all([
          Effect.flip(
            earlier.connectProvider({
              ...who,
              provider: "openrouter",
              handle: "second",
              credentials: routerKey
            })
          ),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: writer.id,
              change: { kind: "remap", providerId: router.id, model: "openai/gpt-5" }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: router.id, change: { kind: "pause" } })),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: router.id,
              change: { kind: "replaceKey", credentials: routerKey }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: router.id, change: { kind: "delete" } }))
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => error._tag),
          [
            "ModelsUnavailable",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound"
          ]
        );
        yield* api(
          owner,
          (client) =>
            Effect.gen(function* () {
              const row = (yield* client.listConnections({
                query: { integrations: "models" }
              })).connections.find((item) => item.handle === "writer");
              assert.deepInclude(row, { status: "disconnected", reason: "not_connected" });
              assert.include(row?.hint, "isn't available");
            }),
          earlier
        );
        // The release that knows it serves it again, untouched.
        assert.isTrue(ConnectionStore.serving(yield* store.get(who.companyId, writer.id)));
      })
  );
  it.effect(
    "an OpenAI-compatible provider's address is kept as Patchy dials it, sealed with its key, and Replace key keeps it",
    () =>
      Effect.gen(function* () {
        // Kept without a trailing slash; https on 443 alone, by a name, with no user, query or
        // fragment, not even an empty one. Each is the string as typed, before any parser's rewrite.
        for (const [typed, kept] of [
          ["https://llm.example.com/v1", "https://llm.example.com/v1"],
          [" https://LLM.example.com:443/v1/ ", "https://llm.example.com/v1"],
          ["HTTPS://LLM.EXAMPLE.COM/V1", "https://llm.example.com/V1"],
          ["https://llm.example.com", "https://llm.example.com"],
          ["https://xn--bcher-kva.example/v1", "https://xn--bcher-kva.example/v1"],
          // A name the parser would rewrite: trailing, leading or doubled dots, Unicode.
          ["https://localhost./v1", undefined],
          ["https://llm.example.com./v1", undefined],
          ["https://.llm.example.com/v1", undefined],
          ["https://llm..example.com/v1", undefined],
          ["https://bücher.example/v1", undefined],
          ["https://10.0.0.5./v1", undefined],
          // What the parser would quietly drop or normalise: an empty query, fragment or user, a
          // dot segment, a backslash, a space.
          ["https://llm.example.com/v1?", undefined],
          ["https://llm.example.com/v1#", undefined],
          ["https://@llm.example.com/v1", undefined],
          ["https://:@llm.example.com/v1", undefined],
          ["https://llm.example.com/v1/../admin", undefined],
          ["https://llm.example.com\\v1", undefined],
          ["https://llm.example.com/v 1", undefined],
          ["http://llm.example.com/v1", undefined],
          ["https://llm.example.com:8443/v1", undefined],
          ["https://10.0.0.5/v1", undefined],
          ["https://2130706433/v1", undefined],
          ["https://[2001:db8::1]/v1", undefined],
          ["https://localhost/v1", undefined],
          ["https://user:pass@llm.example.com/v1", undefined],
          ["https://llm.example.com/v1?key=sk", undefined],
          ["https://llm.example.com/v1#top", undefined],
          ["llm.example.com/v1", undefined]
        ] as const)
          assert.strictEqual(Models.canonicalAddress(typed), kept, typed);
        const sealed = Models.openAiCompatibleCredentials({
          address: "https://llm.example.com/v1/",
          key: "sk-gateway"
        });
        assert.isUndefined(Models.credentialsProblem("openai-compatible", sealed));
        assert.deepStrictEqual(Models.destinationOf("openai-compatible", sealed), {
          value: "address",
          name: "https://llm.example.com/v1",
          supported: true
        });
        for (const [address, key, value] of [
          ["https://10.0.0.5/v1", "sk-gateway", "address"],
          ["https://llm.example.com/v1", "sk with spaces", "key"]
        ] as const)
          assert.deepStrictEqual(
            Models.credentialsProblem(
              "openai-compatible",
              Models.openAiCompatibleCredentials({ address, key })
            ),
            { reason: "form", value },
            address
          );
        const { store, who, provider } = yield* setup("models-compat-address");
        // The store refuses an address Patchy won't dial, naming the address.
        const refused = yield* Effect.flip(
          store.connectProvider({
            ...who,
            provider: "openai-compatible",
            credentials: Models.openAiCompatibleCredentials({
              address: "https://10.0.0.5/v1",
              key: "sk"
            })
          })
        );
        assert.deepInclude(refused, { _tag: "InvalidProviderCredentials", value: "address" });
        // No other provider's address is moved, whatever it is handed: credentials of its own form
        // or not, it has no address to change.
        for (const credentials of ["sk-another", "not a key"]) {
          const moved = yield* Effect.flip(
            store.changeModels({
              ...who,
              id: provider.id,
              change: { kind: "readdress", credentials: Redacted.make(credentials) }
            })
          );
          assert.strictEqual(moved._tag, "ConnectionNotFound", credentials);
        }
      })
  );

  it.effect(
    "a store that knows the providers before OpenAI-compatible, as the release before it does, leaves its rows unreachable",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, provider } = yield* setup("models-before-compat");
        const sealed = Models.openAiCompatibleCredentials({
          address: "https://llm.example.com/v1",
          key: "sk-gateway"
        });
        const gateway = yield* store.connectProvider({
          ...who,
          provider: "openai-compatible",
          credentials: sealed
        });
        const writer = yield* store.createRole({
          ...who,
          handle: "writer",
          kind: "text",
          description: "",
          providerId: gateway.id,
          model: "juniper-notes"
        });
        yield* declare(owner, "writer", writer);
        const earlier = yield* SqlConnectionStore.knowing([
          ...before,
          "models",
          "openai",
          "anthropic",
          "azure-openai",
          "bedrock",
          "openrouter"
        ]);
        assert.deepStrictEqual(
          (yield* earlier.providers(who.companyId)).map((item) => item.id),
          [provider.id]
        );
        const read = (yield* earlier.list(who.companyId)).find((row) => row.id === writer.id);
        if (read?.integration === "models") assert.isNull(read.role.provider);
        assert.isFalse(ConnectionStore.serving(read!));
        const call = yield* earlier.modelCall({
          companyId: who.companyId,
          patchId: `${owner.company.handle}-writer`,
          roleId: writer.id,
          key: true
        });
        if (!("role" in call)) return assert.fail("expected the role as read");
        assert.isUndefined(call.provider);
        assert.isUndefined(call.key);
        const refusals = yield* Effect.all([
          Effect.flip(
            earlier.connectProvider({
              ...who,
              provider: "openai-compatible",
              handle: "second",
              credentials: sealed
            })
          ),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: writer.id,
              change: { kind: "remap", providerId: gateway.id, model: "juniper-notes-mini" }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: gateway.id, change: { kind: "pause" } })),
          Effect.flip(
            earlier.changeModels({
              ...who,
              id: gateway.id,
              change: { kind: "readdress", credentials: sealed }
            })
          ),
          Effect.flip(earlier.changeModels({ ...who, id: gateway.id, change: { kind: "delete" } }))
        ]);
        assert.deepStrictEqual(
          refusals.map((error) => error._tag),
          [
            "ModelsUnavailable",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound",
            "ConnectionNotFound"
          ]
        );
        // The release that knows it serves it again, untouched.
        assert.isTrue(ConnectionStore.serving(yield* store.get(who.companyId, writer.id)));
      })
  );
});
