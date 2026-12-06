import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Receiver } from "@patchy/analytics";
import * as RecordingReceiver from "@patchy/analytics/testing";
import { CURRENT_RELEASE } from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import { NodeCryptography } from "@patchy/core";
import * as Testing from "@patchy/sql/testing";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Heartbeat from "./Heartbeat.js";

const installId = "0b7e4c2a-5d1f-4e8a-9c3b-6a2d8f1e7c40";
const HOUR = 60 * 60 * 1000;
/** A day the tests start on, so the stored rows' times are fixed too. */
const start = Date.UTC(2026, 11, 1, 9);
/**
 * The uuids of the install's heartbeats for 1 and 2 December 2026, as Python's
 * `uuid.uuid5(UUID(installId), "instance.heartbeat/2026-12-01")` gives them.
 */
const firstDay = "be2e2640-3423-5621-96d7-2541c884b2a9";
const secondDay = "4bc5f38e-f22c-5f72-bff7-69c75ea39c0d";

/**
 * One start of the instance: its heartbeat's check, with a receiver built as the image builds it,
 * over the same database and data directory every start shares.
 */
const check = (receiver: RecordingReceiver.RecordingReceiver, dataDir: string) =>
  Heartbeat.pass.pipe(
    Effect.provide(Receiver.layer(installId)),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          PATCHY_DATA_DIR: dataDir,
          PATCHY_RECEIVER_KEY: "phc_test",
          PATCHY_RECEIVER_HOST: receiver.url
        })
      )
    )
  );

const scratch = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "patchy-heartbeat-" })
);

/** A person of the seeded company, deactivated or not. */
const person = Effect.fn(function* (id: string, deactivated = false) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role, deactivated_at)
    VALUES (${id}, ${`user_${id}`}, ${DEV_SEED.companyId}, ${`${id}@patchy.local`}, ${id}, 'member',
      ${deactivated ? sql`now()` : null})`;
});

/** A patch serving one version of `tier`, in the state `state`. */
const patch = Effect.fn(function* (
  id: string,
  tier: number,
  state: "live" | "retired" | "deleted"
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO patches (id, company_id, owner_user_id, title, name, retired_at, deleted_at)
    VALUES (${id}, ${DEV_SEED.companyId}, ${DEV_SEED.userId}, ${id}, ${id},
      ${state === "retired" ? sql`now()` : null}, ${state === "deleted" ? sql`now()` : null})`;
  yield* sql`INSERT INTO patch_versions (id, patch_id, version_number, object_key, content_hash,
    file_size, created_by_machine_token_id, owner_user_id, tier, release, manifest_version,
    wire_version, schema_revision, manifest, publish_key, payload_digest, publish_response,
    publish_status)
    VALUES (${`${id}_v1`}, ${id}, 1, ${`heartbeat/${id}.html`}, 'test', 1, ${DEV_SEED.tokenId},
      ${DEV_SEED.userId}, ${tier}, 'test', 1, 1, 0, '{}'::jsonb, ${`${id}_v1`}, 'test',
      '{}'::jsonb, 201)`;
  yield* sql`UPDATE patches SET current_version_id = ${`${id}_v1`} WHERE id = ${id}`;
});

const agentConnection = Effect.fn(function* (id: string, userId: string, revoked = false) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO agent_connections (id, user_id, client_id, client_name, client_site,
    created_at, revoked_at)
    VALUES (${id}, ${userId}, 'https://agent.example/client', 'Agent', 'agent.example', now(),
      ${revoked ? sql`now()` : null})`;
});

const connection = Effect.fn(function* (id: string, integration: string, connected = true) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
    status, display, credentials, key_id, credential_revision, metadata_revision, created_by)
    VALUES (${id}, ${DEV_SEED.companyId}, ${integration}, ${id}, '', 'company',
      ${connected ? "connected" : "disconnected"}, '{}'::jsonb, 'sealed', 'k1', 1, 1,
      ${DEV_SEED.userId})`;
});

/** `count` handler calls of `kind` that started at `at`, top-level unless a parent is named. */
const invocations = Effect.fn(function* (
  count: number,
  kind: "query" | "mutation" | "action",
  at: number,
  parentId: string | null = null
) {
  const sql = yield* SqlClient.SqlClient;
  for (let index = 0; index < count; index++) {
    const id = `inv_${kind}_${at}_${parentId ?? "top"}_${index}`;
    yield* sql`INSERT INTO runtime_invocations (id, company_id, patch_id, version_id, handler,
      kind, initiating_viewer_id, effective_principal, parent_id, correlation_id, started_at,
      deadline, args_bytes)
      VALUES (${id}, ${DEV_SEED.companyId}, 'hb_tool', 'hb_tool_v1', 'rows.save', ${kind},
        ${DEV_SEED.userId}, ${DEV_SEED.userId}, ${parentId}, ${id}, to_timestamp(${at / 1000}),
        to_timestamp(${at / 1000 + 30}), 0)`;
  }
});

it.layer(Layer.mergeAll(Testing.layer(), NodeServices.layer, NodeCryptography.layer))(
  "the daily heartbeat",
  (it) => {
    it.effect("tells Patchy the instance's release and counts, and nothing else", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const receiver = yield* RecordingReceiver.make("accept");
        const data = yield* scratch;
        yield* TestClock.setTime(start);

        // Beside the seeded admin: one more person who can sign in, and one deactivated.
        yield* person("usr_hb_member");
        yield* person("usr_hb_gone", true);
        yield* patch("hb-page-one", 1, "live");
        yield* patch("hb-page-two", 1, "live");
        yield* patch("hb-tool", 2, "live");
        yield* patch("hb-retired", 1, "retired");
        yield* patch("hb-deleted", 2, "deleted");
        yield* agentConnection("agc_hb_live", "usr_hb_member");
        yield* agentConnection("agc_hb_revoked", "usr_hb_member", true);
        yield* agentConnection("agc_hb_gone", "usr_hb_gone");
        yield* connection("hb-warehouse", "postgres");
        yield* connection("hb-crm", "attio");
        yield* connection("hb-old", "posthog", false);
        // In the day before: 12 mutations, 3 nested queries that aren't counted, and 150 quiet
        // queries in the rollups. An action from the day before that, which isn't either.
        yield* invocations(12, "mutation", start - 2 * HOUR);
        yield* invocations(3, "query", start - 2 * HOUR, "inv_mutation_parent");
        yield* invocations(1, "action", start - 25 * HOUR);
        yield* sql`INSERT INTO runtime_query_rollups (company_id, patch_id, version_id, handler,
        minute, runs)
        VALUES (${DEV_SEED.companyId}, 'hb_tool', 'hb_tool_v1', 'rows.list',
          to_timestamp(${(start - HOUR) / 1000}), 150)`;

        yield* check(receiver, data);

        expect(receiver.received).toHaveLength(1);
        const [sent] = receiver.received;
        expect(sent?.keys).toEqual([
          "api_key",
          "event",
          "uuid",
          "distinct_id",
          "timestamp",
          "properties"
        ]);
        expect(sent).toMatchObject({
          event: "instance.heartbeat",
          uuid: firstDay,
          distinctId: installId,
          timestamp: "2026-12-01T00:00:00.000Z"
        });
        expect(sent?.properties).toStrictEqual({
          release: CURRENT_RELEASE,
          people: 2,
          patches: { tier1: 2, tier2: 1 },
          agentConnections: 1,
          integrations: { postgres: 1, attio: 1 },
          invocations: { query: "100-999", mutation: "10-99", action: "0" },
          $process_person_profile: false,
          $geoip_disable: true,
          $ip: "0.0.0.0"
        });
      })
    );

    it.effect("sends one a UTC day, across restarts", () =>
      Effect.gen(function* () {
        const receiver = yield* RecordingReceiver.make("accept");
        const data = yield* scratch;
        // Left running, it checks every hour; restarted, it checks at once. From 09:00 to the last
        // moment of 1 December neither sends again; 2 December begins at midnight UTC.
        for (let hour = 0; hour < 15; hour++) {
          yield* TestClock.setTime(start + hour * HOUR);
          yield* check(receiver, data);
        }
        yield* TestClock.setTime(start + 15 * HOUR - 1);
        yield* check(receiver, data);
        expect(receiver.received).toHaveLength(1);
        yield* TestClock.setTime(start + 15 * HOUR);
        yield* check(receiver, data);
        yield* check(receiver, data);
        expect(receiver.received.map(({ uuid, timestamp }) => ({ uuid, timestamp }))).toEqual([
          { uuid: firstDay, timestamp: "2026-12-01T00:00:00.000Z" },
          { uuid: secondDay, timestamp: "2026-12-02T00:00:00.000Z" }
        ]);
      })
    );

    it.effect(
      "sends a heartbeat it didn't hear accepted again within the hour, as the same event",
      () =>
        Effect.gen(function* () {
          const receiver = yield* RecordingReceiver.make("refuse");
          const data = yield* scratch;
          yield* TestClock.setTime(start);
          yield* check(receiver, data);
          // The receiver takes this one, and its answer is lost.
          yield* receiver.answer("hangUp");
          yield* TestClock.setTime(start + HOUR);
          yield* check(receiver, data);
          yield* receiver.answer("accept");
          yield* TestClock.setTime(start + 2 * HOUR);
          yield* check(receiver, data);
          yield* TestClock.setTime(start + 3 * HOUR);
          yield* check(receiver, data);
          // Every send is the day's one event, which the receiver keeps once.
          expect(
            receiver.received.map(({ answer, uuid, timestamp }) => ({ answer, uuid, timestamp }))
          ).toEqual(
            (["refuse", "hangUp", "accept"] as const).map((answer) => ({
              answer,
              uuid: firstDay,
              timestamp: "2026-12-01T00:00:00.000Z"
            }))
          );
        })
    );

    it.effect(
      "sends nothing when a switch turns it off, whatever else is set, or without a key",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(start);
          /** Starts the heartbeat as the self-hosted entrypoint does, with `environment` set. */
          const started = (environment: Record<string, string>) =>
            Effect.gen(function* () {
              const receiver = yield* RecordingReceiver.make("accept");
              const data = yield* scratch;
              yield* Layer.build(
                Heartbeat.layer.pipe(Layer.provide(Receiver.layer(installId)))
              ).pipe(
                Effect.provide(
                  ConfigProvider.layer(
                    ConfigProvider.fromUnknown({
                      PATCHY_DATA_DIR: data,
                      PATCHY_RECEIVER_HOST: receiver.url,
                      ...environment
                    })
                  )
                )
              );
              return receiver;
            });
          const key = { PATCHY_RECEIVER_KEY: "phc_test" };
          const off = yield* Effect.all([
            started({ ...key, PATCHY_TELEMETRY: "off" }),
            started({ ...key, DO_NOT_TRACK: "1" }),
            started({ ...key, DO_NOT_TRACK: "1", PATCHY_TELEMETRY: "full" }),
            started({ PATCHY_TELEMETRY: "full" })
          ]);
          // Started after them, the one that is on sends at once.
          const on = yield* started(key);
          yield* TestClock.withLive(
            Effect.sleep("10 millis").pipe(
              Effect.repeat({ until: () => on.received.length > 0 }),
              Effect.timeout("10 seconds")
            )
          );
          expect(on.received).toHaveLength(1);
          expect(off.map((receiver) => receiver.received.length)).toEqual([0, 0, 0, 0]);
        })
    );
  }
);
