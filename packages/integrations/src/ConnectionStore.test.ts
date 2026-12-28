import * as IntegrationTesting from "@patchy/integrations/testing";
import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import { RuntimeLog } from "@patchy/runtime";
import * as Testing from "@patchy/sql/testing";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import * as Replacement from "./Replacement.js";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "./ConnectionStore.js";
import * as SqlConnectionStore from "./SqlConnectionStore.js";
import * as ConnectionStoreDev from "./ConnectionStoreDev.js";
import * as CredentialKeys from "./CredentialKeys.js";
import { Snapshot } from "@patchy/api/postgres-snapshot";
import * as Source from "./postgres/Source.js";
import * as SourceClient from "./postgres/SourceClient.js";
import * as NotionSource from "./notion/Source.js";
import * as NotionDouble from "./test/notion.js";
import * as PostHogDouble from "./test/posthog.js";
import * as ImapTest from "./test/imap.js";
import * as GithubTest from "./test/github.js";
import { Teams } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";

const empty: typeof Snapshot.Type = { version: 1, relations: [], enums: [], exclusions: [] };
const evolved: typeof Snapshot.Type = {
  ...empty,
  enums: [{ schema: "public", name: "order_status", labels: ["open", "closed"] }]
};
const oldKey = Buffer.alloc(32, 31).toString("base64");
const newKey = Buffer.alloc(32, 47).toString("base64");
const secret = Redacted.make(
  "postgresql://reader:do-not-log-this@warehouse.example/sales?sslmode=verify-full"
);
const who = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
const input = (handle: string): ConnectionStore.ConnectInput => ({
  integration: "postgres",
  ...who,
  handle,
  description: "Sales warehouse",
  credentials: secret
});
/** A stored Postgres snapshot, tagged as the store returns it. */
const pg = (snapshot: typeof Snapshot.Type) => ({ integration: "postgres" as const, snapshot });
const postgresDisplay = (connection: ConnectionStore.Connection) => {
  if (connection.integration !== "postgres") return assert.fail("A Postgres connection");
  return connection.display;
};
const identity = (connection: ConnectionStore.Connection): ConnectionStore.Identity => ({
  ...who,
  id: connection.id
});
const declaration = (connection: ConnectionStore.Connection) => ({
  kind: "postgres" as const,
  handle: connection.handle,
  id: connection.id,
  revision: connection.metadataRevision
});
const source = Source.Source.of({
  test: Effect.fn("FixtureSource.test")(function* (credentials) {
    const { host, port, database, role } = yield* Source.parseCredentials(credentials);
    return { host, port, database, role };
  }),
  inspect: Effect.fn("FixtureSource.inspect")(function* (credentials) {
    const { host, port, database, role } = yield* Source.parseCredentials(credentials);
    return { display: { host, port, database, role }, snapshot: empty };
  })
});
/** A PostHog project a key limited to it can read. */
const product = {
  region: "us",
  id: 12345,
  key: "phx_connectionStoreKey01",
  events: [{ name: "patch.opened" }, { name: "$pageview", description: "Page views" }],
  eventProperties: [{ name: "$browser", property_type: "String" }],
  personProperties: [{ name: "email", property_type: "String" }]
} satisfies PostHogDouble.Project;
/** Another project, reached by its own key. */
const other = { ...product, id: 999, key: "phx_otherProjectKey01" } satisfies PostHogDouble.Project;
const posthog = PostHogDouble.make(PostHogDouble.project(product, other));
const fixture = SqlConnectionStore.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      IntegrationTesting.defaultLayer,
      CredentialKeys.layerFromKeys(Redacted.make(`old:${oldKey}`)),
      RuntimeLog.layer,
      Layer.succeed(Source.Source, source),
      posthog.layer,
      NotionDouble.layer,
      ImapTest.offline,
      GithubTest.unconfigured
    )
  ),
  Layer.provideMerge(Teams.layer),
  Layer.provideMerge(Testing.layer()),
  Layer.provideMerge(NodeCryptography.layer)
);

it.layer(fixture)("ConnectionStore", (it) => {
  it.effect("rejects a Replace anyway confirmation after another credential replacement", () =>
    Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const connection = yield* store.connect({
        ...who,
        integration: "notion",
        handle: "stale-notion-confirmation",
        description: "Probe workspace",
        credentials: NotionSource.connectSecret({ key: NotionDouble.internalToken, access: "read" })
      });
      const target = identity(connection);
      const refused = yield* store
        .rotate({
          ...target,
          credentials: NotionSource.changeSecret({ key: NotionDouble.limitedToken })
        })
        .pipe(Effect.flip);
      if (refused._tag !== "ConnectionLosesReach")
        return assert.fail("Expected reach confirmation");
      const replaced = yield* store.rotate({
        ...target,
        credentials: NotionSource.changeSecret({ key: NotionDouble.internalToken })
      });
      const stale = yield* store
        .rotate({ ...target, confirmation: Redacted.value(refused.confirmation) })
        .pipe(Effect.flip);
      assert.equal(stale._tag, "InvalidReplacementConfirmation");
      const current = yield* store.get(who.companyId, connection.id);
      assert.equal(current.credentialRevision, replaced.credentialRevision);
      assert.equal(current.metadataRevision, replaced.metadataRevision);
      assert.equal(
        current.integration === "notion" && current.display.botId,
        replaced.integration === "notion" && replaced.display.botId
      );
    })
  );
  it.effect("rejects a Notion confirmation that expires while waiting for its save lock", () =>
    Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const sql = yield* SqlClient.SqlClient;
      const connection = yield* store.connect({
        ...who,
        integration: "notion",
        handle: "notion-expiring-confirmation",
        description: "Expiry probe",
        credentials: NotionSource.connectSecret({ key: NotionDouble.internalToken, access: "read" })
      });
      const target = identity(connection);
      const lost = yield* store
        .rotate({
          ...target,
          credentials: NotionSource.changeSecret({ key: NotionDouble.limitedToken })
        })
        .pipe(Effect.flip);
      if (lost._tag !== "ConnectionLosesReach") return assert.fail("Expected reach confirmation");
      const before = yield* sql`SELECT * FROM connections WHERE id = ${connection.id}`;
      const snapshots =
        yield* sql`SELECT * FROM connection_snapshots WHERE connection_id = ${connection.id}`;
      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT id FROM connections WHERE id = ${connection.id} FOR UPDATE`;
            yield* Deferred.succeed(locked, undefined);
            yield* Deferred.await(release);
          })
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const replacing = yield* store
        .rotate({ ...target, confirmation: Redacted.value(lost.confirmation) })
        .pipe(Effect.result, Effect.forkChild);
      // Wait for PostgreSQL to confirm that replacement reached the held row lock. It keeps only
      // the start of a query's text, so the lock clause at its end can't be asked for.
      yield* sql`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE '%connections%'`.pipe(
        Effect.repeat({ until: (rows) => rows.length > 0 }),
        Effect.timeout("10 seconds"),
        TestClock.withLive
      );
      yield* TestClock.adjust(Replacement.lifetime);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(replacing);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.strictEqual(result.failure._tag, "InvalidReplacementConfirmation");
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM connections WHERE id = ${connection.id}`,
        before
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM connection_snapshots WHERE connection_id = ${connection.id}`,
        snapshots
      );
    })
  );

  it.effect("keeps Notion discovery atomic and revisions immutable through its lifecycle", () =>
    Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const request = {
        ...who,
        integration: "notion" as const,
        handle: "notion-probe",
        description: "Probe workspace"
      };
      const connect = (key: string) =>
        store.connect({
          ...request,
          credentials: NotionSource.connectSecret({ key, access: "read" })
        });
      const refused = yield* connect(NotionDouble.personalToken).pipe(Effect.flip);
      assert.equal(refused.code, "notion_not_workspace_key");
      assert.isFalse(
        (yield* store.list(who.companyId)).some((row) => row.handle === request.handle)
      );

      const connection = yield* connect(NotionDouble.internalToken);
      const target = identity(connection);
      const first = yield* store.snapshot(who.companyId, connection.id, 1);
      if (first.integration !== "notion") return assert.fail("Expected a Notion snapshot");
      assert.equal(first.snapshot.dataSources.length, 2);

      // Replace token and Change access submit what changes, as their dialogs do.
      const change = (value: Parameters<typeof NotionSource.changeSecret>[0]) =>
        store.rotate({ ...target, credentials: NotionSource.changeSecret(value) });
      const failedReplacement = yield* change({ key: NotionDouble.personalToken }).pipe(
        Effect.flip
      );
      assert.equal(failedReplacement.code, "notion_not_workspace_key");
      assert.equal((yield* store.refresh(target)).metadataRevision, 2);
      const replaced = yield* change({ key: NotionDouble.internalToken });
      assert.equal(replaced.metadataRevision, 3);
      assert.equal(replaced.credentialRevision, connection.credentialRevision + 1);
      const lost = yield* change({ key: NotionDouble.limitedToken }).pipe(Effect.flip);
      if (lost._tag !== "ConnectionLosesReach") return assert.fail("Expected reach confirmation");
      assert.deepEqual(
        lost.missing.map((item) => item.name),
        ["Projects"]
      );
      assert.equal(
        (yield* store.get(who.companyId, connection.id)).credentialRevision,
        replaced.credentialRevision
      );
      const limited = yield* store.rotate({
        ...target,
        confirmation: Redacted.value(lost.confirmation)
      });
      assert.equal(
        limited.integration === "notion" && limited.display.botId,
        "b0955069-c85c-4497-bd27-978f5519b4b0"
      );
      yield* change({ key: NotionDouble.internalToken });
      const writable = yield* change({ access: "write" });
      assert.equal(writable.metadataRevision, 6);
      const latest = yield* store.snapshot(who.companyId, connection.id, 6);
      assert.equal(latest.integration === "notion" && latest.snapshot.access, "write");
      assert.equal((yield* change({ access: "read" })).metadataRevision, 7);
      assert.deepStrictEqual(yield* store.snapshot(who.companyId, connection.id, 1), first);
      assert.equal((yield* store.disconnect(target)).status, "disconnected");
      assert.equal((yield* store.refresh(target).pipe(Effect.flip))._tag, "ConnectionNotConnected");
      const resumed = yield* store.reconnect(target);
      assert.equal(resumed.id, connection.id);
      assert.equal(resumed.status, "connected");

      const before = yield* SqlConnectionStore.knowing([
        "postgres",
        "posthog",
        "pidgeon",
        "attio",
        "imap",
        "github"
      ]);
      assert.notInclude(
        (yield* before.list(who.companyId)).map((row) => row.id),
        connection.id
      );
      assert.equal(
        (yield* before.get(who.companyId, connection.id).pipe(Effect.flip))._tag,
        "ConnectionNotFound"
      );
      yield* store.delete(target);
      assert.isFalse((yield* store.list(who.companyId)).some((row) => row.id === connection.id));
    })
  );
  it.effect(
    "a connection's teams decide who builds with it, by recorded membership even once deactivated",
    () =>
      Effect.gen(function* () {
        const store = yield* ConnectionStore.ConnectionStore;
        const sql = yield* SqlClient.SqlClient;
        const connection = yield* store.connect(input("team-audience"));
        const actor = { companyId: who.companyId, actorId: who.userId };
        const design = yield* (yield* Teams.Teams).create({ ...actor, name: "Connection Design" });
        const engineering = yield* (yield* Teams.Teams).create({
          ...actor,
          name: "Connection Engineering"
        });
        const member = "connection-audience-member";
        const admin = "connection-audience-admin";
        yield* sql`INSERT INTO users(id, clerk_user_id, company_id, email, name, role) VALUES
        (${member}, 'connection-member-clerk', ${who.companyId}, 'connection-member@example.test', 'Connection member', 'member'),
        (${admin}, 'connection-admin-clerk', ${who.companyId}, 'connection-admin@example.test', 'Connection admin', 'admin')`;
        assert.deepEqual(yield* store.audience(who.companyId, connection.id), { kind: "company" });
        const target = {
          ...identity(connection),
          audience: { kind: "teams" as const, teamIds: [design.id, engineering.id] }
        };
        const configure = store.setAudience(target);
        yield* configure;
        const invalid = yield* store
          .setAudience({ ...target, audience: { kind: "teams", teamIds: ["unknown-team"] } })
          .pipe(Effect.flip);
        assert.equal(invalid.status, 422);
        assert.equal(
          (yield* store.setAudience({ ...target, userId: member }).pipe(Effect.flip))._tag,
          "ConnectionAdministrationDenied"
        );
        const canUse = (userId: string) => store.canUse(who.companyId, connection.id, userId);
        yield* sql`INSERT INTO patches (id, company_id, owner_user_id, title, name) VALUES ('connection-owner-access', ${who.companyId}, ${member}, 'Owner access', 'connection-owner-access')`;
        const ownerAccess = store.ownerCanUse(
          who.companyId,
          "connection-owner-access",
          connection.id
        );
        assert.equal(yield* ownerAccess, false);
        assert.equal(yield* canUse(member), false);
        assert.notInclude(
          (yield* store.list(who.companyId, member)).map((row) => row.id),
          connection.id
        );
        assert.equal(yield* canUse(who.userId), false);
        assert.equal(yield* canUse(admin), false);
        yield* (yield* Teams.Teams).setMemberships({
          ...actor,
          teamId: design.id,
          add: [member]
        });
        assert.equal(yield* ownerAccess, true);
        assert.equal(yield* canUse(member), true);
        assert.include(
          (yield* store.list(who.companyId, member)).map((row) => row.id),
          connection.id
        );
        yield* (yield* Teams.Teams).setMemberships({
          ...actor,
          teamId: engineering.id,
          add: [member]
        });
        yield* (yield* Teams.Teams).setMemberships({
          ...actor,
          teamId: design.id,
          remove: [member]
        });
        assert.equal(yield* ownerAccess, true);
        assert.equal(yield* canUse(member), true);
        assert.include(
          (yield* store.list(who.companyId, member)).map((row) => row.id),
          connection.id
        );
        yield* (yield* Teams.Teams).setMemberships({
          ...actor,
          teamId: engineering.id,
          remove: [member]
        });
        assert.equal(yield* ownerAccess, false);
        assert.equal(yield* canUse(member), false);
        assert.notInclude(
          (yield* store.list(who.companyId, member)).map((row) => row.id),
          connection.id
        );
        yield* (yield* Teams.Teams).setMemberships({
          ...actor,
          teamId: design.id,
          add: [member]
        });
        assert.equal(yield* ownerAccess, true);
        assert.equal(yield* canUse(member), true);
        assert.include(
          (yield* store.list(who.companyId, member)).map((row) => row.id),
          connection.id
        );
        // A deactivated owner's patch keeps the connection, as their teams are still recorded.
        yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${member}`;
        assert.equal(yield* ownerAccess, true);
        yield* sql`UPDATE users SET deactivated_at = NULL WHERE id = ${member}`;
        yield* sql`UPDATE patches SET owner_user_id = ${who.userId} WHERE id = 'connection-owner-access'`;
        assert.equal(yield* ownerAccess, false);
        yield* sql`UPDATE patches SET owner_user_id = ${member} WHERE id = 'connection-owner-access'`;
        assert.equal(yield* ownerAccess, true);
        yield* store.disconnect(identity(connection));
        yield* store.reconnect(identity(connection));
        assert.deepEqual(
          yield* store.audience(who.companyId, connection.id),
          target.audience.kind === "teams"
            ? { kind: "teams", teamIds: [...target.audience.teamIds].sort() }
            : target.audience
        );
      })
  );
  it.effect(
    "pool creation checks live identity and credentials without rebinding published metadata",
    () =>
      Effect.gen(function* () {
        const store = yield* ConnectionStore.ConnectionStore;
        const connected = yield* store.connect(input("pool-credentials"));
        const declared = declaration(connected);
        const target = identity(connected);
        const refreshed = yield* store.refresh(target);
        assert.strictEqual(refreshed.metadataRevision, 2);
        assert.strictEqual(
          Redacted.value(yield* store.poolCredentials(who.companyId, declared, 1)),
          Redacted.value(secret)
        );
        const rotatedSecret = Redacted.make(
          "postgresql://reader:rotated-secret@warehouse.example/sales?sslmode=verify-full"
        );
        const rotated = yield* store.rotate({ ...target, credentials: rotatedSecret });
        assert.strictEqual(
          (yield* store.poolCredentials(who.companyId, declared, 1).pipe(Effect.flip)).code,
          "connection_changed"
        );
        assert.strictEqual(
          Redacted.value(
            yield* store.poolCredentials(who.companyId, declared, rotated.credentialRevision)
          ),
          Redacted.value(rotatedSecret)
        );
        for (const [companyId, candidate] of [
          ["other-company", declared],
          [who.companyId, { ...declared, id: "missing" }],
          [who.companyId, { ...declared, handle: "wrong-handle" }]
        ] as const) {
          assert.strictEqual(
            (yield* store
              .poolCredentials(companyId, candidate, rotated.credentialRevision)
              .pipe(Effect.flip)).code,
            "connection_not_connected"
          );
        }
        yield* store.disconnect(target);
        assert.strictEqual(
          (yield* store
            .poolCredentials(who.companyId, declared, rotated.credentialRevision)
            .pipe(Effect.flip)).code,
          "connection_not_connected"
        );
      })
  );

  it.effect("supports reverse states without silently changing identity or pinned metadata", () =>
    Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const connected = yield* store.connect(input("reverse-states"));
      const target = identity(connected);
      assert.strictEqual(connected.status, "connected");
      assert.strictEqual(connected.credentialRevision, 1);
      const disconnected = yield* store.disconnect(target);
      assert.strictEqual(disconnected.status, "disconnected");
      assert.strictEqual(disconnected.credentialRevision, 2);
      assert.strictEqual(
        (yield* store.resolve(who.companyId, declaration(connected)).pipe(Effect.flip)).code,
        "connection_not_connected"
      );
      const tested = yield* store.test(target);
      assert.strictEqual(tested.status, "disconnected");
      assert.strictEqual(tested.credentialRevision, 2);
      assert.strictEqual((yield* store.disconnect(target)).credentialRevision, 2);
      assert.strictEqual(
        (yield* store.refresh(target).pipe(Effect.flip)).code,
        "connection_not_connected"
      );
      const rotated = yield* store.rotate({
        ...target,
        credentials: Redacted.make(
          "postgresql://replacement:new-password@warehouse.example/sales?sslmode=verify-full"
        )
      });
      assert.strictEqual(rotated.status, "disconnected");
      assert.strictEqual(postgresDisplay(rotated).role, "replacement");
      assert.strictEqual(rotated.credentialRevision, 3);
      assert.strictEqual(rotated.metadataRevision, 1);
      const reconnected = yield* store.reconnect(target);
      assert.strictEqual(reconnected.status, "connected");
      assert.strictEqual(reconnected.credentialRevision, 4);
      assert.strictEqual((yield* store.reconnect(target)).credentialRevision, 4);
      assert.deepStrictEqual(
        yield* store.resolve(who.companyId, declaration(reconnected)),
        declaration(reconnected)
      );
      assert.strictEqual((yield* store.describe({ ...target, description: "" })).description, "");
      const renamed = yield* store.describe({ ...target, description: "Updated purpose" });
      assert.strictEqual(renamed.description, "Updated purpose");
      assert.strictEqual(renamed.id, connected.id);
      assert.strictEqual(renamed.metadataRevision, 1);
      yield* store.delete(target);
      assert.strictEqual(
        (yield* store.get(who.companyId, connected.id).pipe(Effect.flip)).code,
        "connection_not_found"
      );
      assert.deepStrictEqual(yield* store.snapshot(who.companyId, connected.id, 1), pg(empty));
    })
  );

  it.effect("requires retarget for a new endpoint, preserving the old credential on refusal", () =>
    Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const connected = yield* store.connect(input("retarget-endpoint"));
      const target = identity(connected);
      const credentials = Redacted.make(
        "postgresql://reader:another-password@other.example/reporting?sslmode=verify-full"
      );
      assert.strictEqual(
        (yield* store.rotate({ ...target, credentials }).pipe(Effect.flip)).code,
        "connection_retarget_required"
      );
      assert.deepStrictEqual(yield* store.get(who.companyId, connected.id), connected);
      const retargeted = yield* store.retarget({ ...target, credentials });
      assert.strictEqual(retargeted.id, connected.id);
      assert.strictEqual(postgresDisplay(retargeted).host, "other.example");
      assert.strictEqual(postgresDisplay(retargeted).database, "reporting");
      assert.strictEqual(retargeted.credentialRevision, 2);
      assert.strictEqual(retargeted.metadataRevision, 2);
      assert.deepStrictEqual(yield* store.snapshot(who.companyId, connected.id, 1), pg(empty));
      assert.strictEqual(
        (yield* store.resolve(who.companyId, declaration(connected)).pipe(Effect.flip)).code,
        "stale_generated"
      );
      assert.deepStrictEqual(
        yield* store.resolve(who.companyId, declaration(retargeted)),
        declaration(retargeted)
      );
    })
  );

  it.effect(
    "retains immutable whole snapshots and preserves the current revision on failed discovery",
    () =>
      Effect.gen(function* () {
        const store = yield* ConnectionStore.ConnectionStore;
        const sql = yield* SqlClient.SqlClient;
        const connected = yield* store.connect(input("snapshot-history"));
        const target = identity(connected);
        const changed = yield* SqlConnectionStore.make.pipe(
          Effect.provideService(Source.Source, {
            ...source,
            inspect: (credentials) =>
              source
                .test(credentials)
                .pipe(Effect.map((display) => ({ display, snapshot: evolved })))
          })
        );
        const refreshed = yield* changed.refresh(target);
        assert.strictEqual(refreshed.metadataRevision, 2);
        assert.deepStrictEqual(yield* store.snapshot(who.companyId, connected.id, 1), pg(empty));
        assert.deepStrictEqual(yield* store.snapshot(who.companyId, connected.id, 2), pg(evolved));
        assert.strictEqual(
          (yield* sql`UPDATE connection_snapshots SET snapshot = '{}'::jsonb WHERE connection_id = ${connected.id}`.pipe(
            Effect.flip
          ))._tag,
          "SqlError"
        );
        assert.strictEqual(
          (yield* sql`DELETE FROM connection_snapshots WHERE connection_id = ${connected.id}`.pipe(
            Effect.flip
          ))._tag,
          "SqlError"
        );
        const failed = yield* SqlConnectionStore.make.pipe(
          Effect.provideService(Source.Source, {
            ...source,
            inspect: () =>
              Effect.fail(
                new SourceClient.SourceUnavailable({
                  stage: "metadata",
                  cause: Redacted.make(new Error("source diagnostic with secret"))
                })
              )
          })
        );
        const refusal = yield* failed.refresh(target).pipe(Effect.flip);
        assert.strictEqual(refusal.code, "source_unavailable");
        assert.notInclude(JSON.stringify(refusal), "source diagnostic with secret");
        assert.deepStrictEqual(yield* store.get(who.companyId, connected.id), refreshed);
        assert.deepStrictEqual(yield* store.snapshot(who.companyId, connected.id, 2), pg(evolved));
        assert.strictEqual(
          (yield* store.snapshot(who.companyId, connected.id, 3).pipe(Effect.flip)).code,
          "connection_not_found"
        );
        const calls =
          yield* sql`SELECT company_id, user_id, patch_id, version_id, credential_kind, outcome
      FROM runtime_calls WHERE connection_id = ${connected.id} ORDER BY at, id`;
        assert.strictEqual(calls.filter((call) => call.outcome === "success").length, 2);
        assert.strictEqual(calls.filter((call) => call.outcome === "failure").length, 1);
        for (const call of calls) {
          assert.strictEqual(call.company_id, who.companyId);
          assert.strictEqual(call.user_id, who.userId);
          assert.strictEqual(call.patch_id, null);
          assert.strictEqual(call.version_id, null);
          assert.strictEqual(call.credential_kind, "admin");
        }
        assert.notInclude(JSON.stringify(calls), "do-not-log-this");
      })
  );

  it.effect("refuses invalid whole metadata before creating another snapshot", () =>
    Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const connected = yield* store.connect(input("invalid-snapshot"));
      const invalid = yield* SqlConnectionStore.make.pipe(
        Effect.provideService(Source.Source, {
          ...source,
          inspect: (credentials) =>
            source.test(credentials).pipe(
              Effect.map((display) => ({
                display,
                snapshot: {
                  ...empty,
                  enums: [{ schema: "public", name: "duplicate_labels", labels: ["same", "same"] }]
                }
              }))
            )
        })
      );
      assert.strictEqual(
        (yield* invalid.refresh(identity(connected)).pipe(Effect.flip)).code,
        "connection_storage_failed"
      );
      assert.deepStrictEqual(yield* store.get(who.companyId, connected.id), connected);
      assert.deepStrictEqual(yield* store.snapshot(who.companyId, connected.id, 1), pg(empty));
      assert.strictEqual(
        (yield* store.snapshot(who.companyId, connected.id, 2).pipe(Effect.flip)).code,
        "connection_not_found"
      );
    })
  );

  it.effect(
    "keeps old rows readable after a keyring rotation and rewrites only explicitly rotated credentials",
    () =>
      Effect.gen(function* () {
        const store = yield* ConnectionStore.ConnectionStore;
        const sql = yield* SqlClient.SqlClient;
        const connected = yield* store.connect(input("old-key-row"));
        const restarted = yield* SqlConnectionStore.make.pipe(
          Effect.provide(
            CredentialKeys.layerFromKeys(Redacted.make(`new:${newKey},old:${oldKey}`)).pipe(
              Layer.provideMerge(NodeCryptography.layer)
            )
          )
        );
        const tested = yield* restarted.test(identity(connected));
        assert.strictEqual(postgresDisplay(tested).database, "sales");
        assert.deepStrictEqual(
          yield* sql`SELECT key_id FROM connections WHERE id = ${connected.id}`,
          [{ key_id: "old" }]
        );
        const rotated = yield* restarted.rotate({ ...identity(connected), credentials: secret });
        assert.strictEqual(rotated.credentialRevision, 2);
        assert.deepStrictEqual(
          yield* sql`SELECT key_id FROM connections WHERE id = ${connected.id}`,
          [{ key_id: "new" }]
        );
        const currentOnly = yield* SqlConnectionStore.make.pipe(
          Effect.provide(
            CredentialKeys.layerFromKeys(Redacted.make(`new:${newKey}`)).pipe(
              Layer.provideMerge(NodeCryptography.layer)
            )
          )
        );
        assert.strictEqual((yield* currentOnly.test(identity(connected))).id, connected.id);
        assert.notInclude(
          JSON.stringify(yield* store.get(who.companyId, connected.id)),
          "do-not-log-this"
        );
      })
  );

  it.effect(
    "isolates every lookup and mutation by company, including exact publish resolution",
    () =>
      Effect.gen(function* () {
        const store = yield* ConnectionStore.ConnectionStore;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO companies (id, handle, name) VALUES ('cmp_other_connections', 'other-connections', 'Other company')`;
        const connected = yield* store.connect(input("company-isolation"));
        const otherCompany = "cmp_other_connections";
        const other = { ...identity(connected), companyId: otherCompany };
        assert.deepStrictEqual(yield* store.list(otherCompany), []);
        const operations: ReadonlyArray<Effect.Effect<unknown, ConnectionStore.ConnectionError>> = [
          store.get(otherCompany, connected.id),
          store.snapshot(otherCompany, connected.id, 1),
          store.test(other),
          store.rotate({ ...other, credentials: secret }),
          store.retarget({ ...other, credentials: secret }),
          store.refresh(other),
          store.disconnect(other),
          store.reconnect(other),
          store.describe({ ...other, description: "stolen" }),
          store.delete(other)
        ];
        for (const operation of operations) {
          assert.strictEqual((yield* operation.pipe(Effect.flip)).code, "connection_not_found");
        }
        assert.strictEqual(
          (yield* store.resolve(otherCompany, declaration(connected)).pipe(Effect.flip)).code,
          "connection_not_connected"
        );
        assert.strictEqual(
          (yield* store
            .resolve(who.companyId, { ...declaration(connected), id: "missing" })
            .pipe(Effect.flip)).code,
          "connection_not_connected"
        );
        assert.strictEqual(
          (yield* store
            .resolve(who.companyId, { ...declaration(connected), handle: "another-handle" })
            .pipe(Effect.flip)).code,
          "connection_not_connected"
        );
        assert.strictEqual(
          (yield* store
            .resolve(who.companyId, { ...declaration(connected), revision: 2 })
            .pipe(Effect.flip)).code,
          "stale_generated"
        );
        assert.strictEqual(
          (yield* store.connect(input("company-isolation")).pipe(Effect.flip)).code,
          "connection_handle_taken"
        );
        const separate = yield* store.connect({
          ...input("company-isolation"),
          companyId: otherCompany
        });
        assert.notStrictEqual(separate.id, connected.id);
        assert.deepStrictEqual(yield* store.get(who.companyId, connected.id), connected);
      })
  );

  it.effect(
    "does not hold a transaction over network discovery or overwrite a concurrent disconnect",
    () =>
      Effect.gen(function* () {
        const store = yield* ConnectionStore.ConnectionStore;
        const connected = yield* store.connect(input("concurrent-refresh"));
        const entered = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const slow = yield* SqlConnectionStore.make.pipe(
          Effect.provideService(Source.Source, {
            ...source,
            inspect: Effect.fn("SlowSource.inspect")(function* (credentials) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(resume);
              return { display: yield* source.test(credentials), snapshot: evolved };
            })
          })
        );
        const refresh = yield* slow
          .refresh(identity(connected))
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(entered);
        const disconnected = yield* store.disconnect(identity(connected));
        yield* Deferred.succeed(resume, undefined);
        assert.strictEqual((yield* Fiber.join(refresh)).code, "connection_changed");
        assert.deepStrictEqual(yield* store.get(who.companyId, connected.id), disconnected);
        assert.deepStrictEqual(yield* store.snapshot(who.companyId, connected.id, 1), pg(empty));
        assert.strictEqual(
          (yield* store.snapshot(who.companyId, connected.id, 2).pipe(Effect.flip)).code,
          "connection_not_found"
        );
      })
  );

  it.effect(
    "keeps PostHog beside a Postgres connection of the same name, and its snapshot after deletion",
    () =>
      Effect.gen(function* () {
        const store = yield* ConnectionStore.ConnectionStore;
        const postgres = yield* store.connect(input("shared-name"));
        const posthog = yield* store.connect({
          ...input("shared-name"),
          integration: "posthog",
          credentials: PostHogDouble.credentials(product)
        });
        assert.notStrictEqual(posthog.id, postgres.id);
        assert.deepInclude(posthog, {
          integration: "posthog",
          display: { region: "us", projectId: product.id, keyHint: "phx_…ey01" }
        });
        assert.instanceOf(
          yield* store
            .connect({
              ...input("shared-name"),
              integration: "posthog",
              credentials: PostHogDouble.credentials(product)
            })
            .pipe(Effect.flip),
          ConnectionStore.ConnectionHandleTaken
        );
        assert.deepStrictEqual(
          (yield* store.detail(who.companyId, "posthog", "shared-name")).snapshot,
          {
            version: 1,
            events: [{ name: "$pageview", description: "Page views" }, { name: "patch.opened" }],
            eventProperties: [{ name: "$browser", type: "String" }],
            personProperties: [{ name: "email", type: "String" }],
            revision: 1,
            takenAt: posthog.lastDiscoveredAt!
          }
        );
        // A key for the same project replaces credentials; one for another project is a retarget.
        assert.instanceOf(
          yield* store
            .rotate({
              ...identity(posthog),
              credentials: PostHogDouble.credentials(other)
            })
            .pipe(Effect.flip),
          ConnectionStore.ConnectionRetargetRequired
        );
        // The snapshot names its own integration, so it decodes after its connection is gone.
        yield* store.delete(identity(posthog));
        const kept = yield* store.snapshot(who.companyId, posthog.id, 1);
        assert.strictEqual(kept.integration, "posthog");
        assert.strictEqual((yield* store.get(who.companyId, postgres.id)).integration, "postgres");
      })
  );
});

it.effect("dev holds metadata alone and explicitly refuses every administration operation", () =>
  Effect.gen(function* () {
    const connection = {
      id: "dev-connection",
      companyId: "dev-company",
      integration: "postgres",
      handle: "warehouse",
      description: "Local metadata",
      mode: "company",
      status: "connected",
      blockGuests: false,
      display: { host: "warehouse.example", port: 5432, database: "sales", role: "reader" },
      credentialRevision: 1,
      metadataRevision: 2,
      lastTestedAt: null,
      lastDiscoveredAt: "2026-02-01T00:00:00.000Z",
      createdBy: "dev-user"
    } satisfies ConnectionStore.Connection;
    yield* Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      assert.deepStrictEqual(
        yield* store.snapshot(connection.companyId, connection.id, 1),
        pg(empty)
      );
      assert.deepStrictEqual(
        yield* store.snapshot(connection.companyId, connection.id, 2),
        pg(evolved)
      );
      assert.strictEqual(
        (yield* store.resolve(connection.companyId, declaration(connection))).revision,
        2
      );
      assert.deepStrictEqual(
        yield* store.detail(connection.companyId, "postgres", connection.handle),
        {
          integration: "postgres",
          handle: "warehouse",
          description: "Local metadata",
          status: "connected",
          snapshot: { ...evolved, revision: 2, takenAt: "2026-01-02T03:04:05.000Z" }
        }
      );
      assert.strictEqual(
        (yield* store.detail(connection.companyId, "postgres", "untimed")).snapshot,
        null
      );
      const missingHandle = yield* store
        .detail(connection.companyId, "postgres", "missing")
        .pipe(Effect.flip);
      assert.instanceOf(missingHandle, ConnectionStore.ConnectionNotFound);
      if (missingHandle._tag === "ConnectionNotFound")
        assert.deepStrictEqual(missingHandle.lookup, {
          integration: "postgres",
          handle: "missing"
        });
      const missingId = yield* store.get(connection.companyId, "missing").pipe(Effect.flip);
      assert.instanceOf(missingId, ConnectionStore.ConnectionNotFound);
      if (missingId._tag === "ConnectionNotFound")
        assert.deepStrictEqual(missingId.lookup, { id: "missing" });
      assert.strictEqual(
        (yield* store.resolve("other-company", declaration(connection)).pipe(Effect.flip)).code,
        "connection_not_connected"
      );
      const target = { companyId: connection.companyId, userId: "dev-user", id: connection.id };
      const operations: ReadonlyArray<Effect.Effect<unknown, ConnectionStore.ConnectionError>> = [
        store.connect(input("local-disabled")),
        store.poolCredentials(
          connection.companyId,
          declaration(connection),
          connection.credentialRevision
        ),
        store.test(target),
        store.rotate({ ...target, credentials: secret }),
        store.retarget({ ...target, credentials: secret }),
        store.refresh(target),
        store.disconnect(target),
        store.reconnect(target),
        store.describe({ ...target, description: "changed" }),
        store.delete(target)
      ];
      for (const operation of operations) {
        assert.strictEqual(
          (yield* operation.pipe(Effect.flip)).code,
          "connection_mutation_unavailable"
        );
      }
    }).pipe(
      Effect.provide(
        ConnectionStoreDev.layer([
          {
            connection,
            snapshots: [
              { revision: 1, metadata: pg(empty) },
              { revision: 2, metadata: pg(evolved), takenAt: "2026-01-02T03:04:05.000Z" }
            ]
          },
          {
            connection: {
              ...connection,
              id: "untimed-connection",
              handle: "untimed",
              metadataRevision: 1
            } satisfies ConnectionStore.Connection,
            snapshots: [{ revision: 1, metadata: pg(empty) }]
          }
        ])
      )
    );
  })
);
