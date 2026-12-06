/**
 * The daily heartbeat. Nothing connects a self-hosted instance to Patchy, so once a UTC day it
 * tells Patchy that it exists and roughly how much it is used, and nothing about who uses it:
 * one `instance.heartbeat` event, through `Receiver.send`, under the instance's install id. Only
 * the self-hosted entrypoint runs it, and not while telemetry is off (`SelfHosted.telemetry`).
 *
 * The instance checks every hour, starting as it starts. A heartbeat belongs to a UTC day, and is
 * due when none has been accepted for today, by the day last accepted, kept on the data volume; so
 * a restart sends nothing new, and one the receiver didn't accept goes again within the hour. Every
 * send of a day's heartbeat is the same event: its key is the day and its timestamp the day's start
 * (`Receiver.Event`), so when one goes twice, because its answer was lost, the day couldn't be kept
 * or two processes share the volume, the receiver keeps one. Nothing locks against that.
 */
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Receiver } from "@patchy/analytics";
import { CURRENT_RELEASE } from "@patchy/api";
import * as SelfHosted from "./SelfHosted.js";
import * as Server from "./Server.js";

const EVENT = "instance.heartbeat";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The file in the data directory that holds the UTC day the receiver last accepted a heartbeat for. */
const SENT_FILE = "heartbeat-sent";

/**
 * What a heartbeat carries, and nothing else. Counts are of the whole instance, which holds one
 * company; invocations are an order of magnitude (`bucket`), never exact.
 */
const Heartbeat = Schema.Struct({
  /** The release the instance runs, as `/api/release` reports it. */
  release: Schema.String,
  /** People who can sign in: not deactivated. */
  people: Schema.Number,
  /** Live patches by the tier of the version each serves, `tier1` and `tier2` always present. */
  patches: Schema.Record(Schema.String, Schema.Number),
  /** Agent connections not revoked, of people not deactivated. */
  agentConnections: Schema.Number,
  /** Connected integrations by kind, such as `postgres`; a kind with none is left out. */
  integrations: Schema.Record(Schema.String, Schema.Number),
  /** The handler calls pages and agents started in the 24 hours before it, by kind. */
  invocations: Schema.Struct({
    query: Schema.String,
    mutation: Schema.String,
    action: Schema.String
  })
});
const encodeHeartbeat = Schema.encodeSync(Schema.fromJsonString(Heartbeat));

/** The order of magnitude a count falls in: `0`, `1-9`, `10-99` and so on, up to `1000000+`. */
const bucket = (count: number) => {
  if (count <= 0) return "0";
  const digits = Math.min(Math.floor(Math.log10(count)), 6);
  const floor = 10 ** digits;
  return digits === 6 ? `${floor}+` : `${floor}-${floor * 10 - 1}`;
};

const Counts = Schema.Struct({
  people: Schema.Number,
  patches: Schema.Record(Schema.String, Schema.Number),
  agentConnections: Schema.Number,
  integrations: Schema.Record(Schema.String, Schema.Number),
  invocations: Schema.Record(Schema.String, Schema.Number)
});
const decodeCounts = Schema.decodeUnknownEffect(Counts);

/**
 * Reads the heartbeat's counts at `now` in one statement over the platform database. Invocations
 * are the top-level rows of the runtime log, through its index on company and start, and the
 * query rollups' runs, which count the quiet top-level queries the log leaves out; nested calls
 * aren't counted. The rollups have no index on their minute, so that one table is read whole,
 * once a day.
 */
const gather = Effect.fn("Heartbeat.gather")(function* (now: number) {
  const sql = yield* SqlClient.SqlClient;
  const since = DateTime.formatIso(DateTime.makeUnsafe(now - DAY_MS));
  const [row] = yield* sql`
    SELECT
      (SELECT count(*)::int FROM users WHERE deactivated_at IS NULL) AS people,
      (SELECT coalesce(jsonb_object_agg('tier' || tier, live), '{}'::jsonb)
        FROM (SELECT v.tier, count(*) AS live
          FROM patches p JOIN patch_versions v ON v.id = p.current_version_id
          WHERE p.deleted_at IS NULL AND p.retired_at IS NULL
          GROUP BY v.tier) AS tiers) AS patches,
      (SELECT count(*)::int
        FROM agent_connections a JOIN users u ON u.id = a.user_id
        WHERE a.revoked_at IS NULL AND u.deactivated_at IS NULL) AS "agentConnections",
      (SELECT coalesce(jsonb_object_agg(integration, connected), '{}'::jsonb)
        FROM (SELECT integration, count(*) AS connected FROM connections
          WHERE status = 'connected' GROUP BY integration) AS kinds) AS integrations,
      (SELECT coalesce(jsonb_object_agg(kind, calls), '{}'::jsonb)
        FROM (SELECT kind, sum(calls) AS calls FROM (
            SELECT i.kind, count(*) AS calls
              FROM companies c JOIN runtime_invocations i ON i.company_id = c.id
              WHERE i.parent_id IS NULL AND i.started_at >= ${since}::timestamptz
              GROUP BY i.kind
            UNION ALL
            SELECT 'query', sum(runs) FROM runtime_query_rollups WHERE minute >= ${since}::timestamptz
          ) AS counted WHERE calls IS NOT NULL GROUP BY kind) AS kinds) AS invocations`;
  const counts = yield* decodeCounts(row).pipe(Effect.catchTags({ SchemaError: Effect.die }));
  return {
    release: CURRENT_RELEASE,
    people: counts.people,
    patches: { tier1: 0, tier2: 0, ...counts.patches },
    agentConnections: counts.agentConnections,
    integrations: counts.integrations,
    invocations: {
      query: bucket(counts.invocations.query ?? 0),
      mutation: bucket(counts.invocations.mutation ?? 0),
      action: bucket(counts.invocations.action ?? 0)
    }
  } satisfies typeof Heartbeat.Type;
});

/** A day's heartbeat as first gathered, held while its sends are refused. */
type Gathered = Option.Option<{ readonly day: string; readonly heartbeat: typeof Heartbeat.Type }>;

/**
 * One check: when no heartbeat has been accepted for today, the UTC day by the clock, gather one,
 * send it as today's, and keep the day. A kept day other than today, as after the clock was set
 * back, counts as none: today's heartbeat goes, and is the same event however often it does. What
 * was gathered is held in `gathered` for the day, so an instance that can't reach the receiver
 * counts once a day, not at every hour's check.
 */
const check = (gathered: Ref.Ref<Gathered>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const receiver = yield* Receiver.Receiver;
    const sentFile = path.join(yield* SelfHosted.dataDir, SENT_FILE);
    const now = yield* Clock.currentTimeMillis;
    const today = DateTime.startOf(DateTime.makeUnsafe(now), "day");
    const day = DateTime.formatIsoDateUtc(today);
    const last = yield* fs.readFileString(sentFile).pipe(
      Effect.map((text) => text.trim()),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("")
      )
    );
    if (last === day) return;
    const held = yield* Ref.get(gathered);
    const heartbeat =
      Option.isSome(held) && held.value.day === day ? held.value.heartbeat : yield* gather(now);
    yield* Ref.set(gathered, Option.some({ day, heartbeat }));
    if (!(yield* receiver.send({ event: EVENT, key: day, timestamp: today, fields: heartbeat })))
      return;
    yield* Console.log(`Patchy accepted the heartbeat for ${day}: ${encodeHeartbeat(heartbeat)}`);
    // Whole or not at all: a torn file would read as no day and send the day's heartbeat again.
    const temporary = `${sentFile}.${now}`;
    yield* fs.writeFileString(temporary, `${day}\n`);
    yield* fs.rename(temporary, sentFile);
  });

/** One check that holds nothing from an earlier one. */
export const pass = Effect.flatMap(Ref.make<Gathered>(Option.none()), check);

/** Checks every hour, from start, unless telemetry is off. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const telemetry = yield* SelfHosted.telemetry;
    if (telemetry.mode === "off") return;
    yield* Server.sweep("heartbeat", check(yield* Ref.make<Gathered>(Option.none())), "1 hour");
  })
);
