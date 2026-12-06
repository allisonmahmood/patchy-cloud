import * as Inventory from "../../packages/company-database/src/Inventory.js";
import * as Cryptography from "../../packages/core/src/Cryptography.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sql from "../../packages/sql/src/index.js";
import { eventIdentity } from "../../packages/patchy/src/personalBrainIdentity.js";

export { eventIdentity } from "../../packages/patchy/src/personalBrainIdentity.js";

export class RecoveryRejected extends Schema.TaggedError<RecoveryRejected>()(
  "BrainRecoveryRejected",
  {
    reason: Schema.Literals([
      "invalid_state",
      "identity_mismatch",
      "unsupported_template",
      "source_is_target"
    ])
  }
) {
  override get message() {
    return `Personal Brain recovery refused: ${this.reason}. Keep memory serving stopped.`;
  }
}

export class RecoveryFailed extends Schema.TaggedError<RecoveryFailed>()("BrainRecoveryFailed", {
  stage: Schema.Literals(["read", "restore", "verify"]),
  patchId: Schema.optional(Schema.String),
  cause: Schema.Defect()
}) {
  override get message() {
    return `Personal Brain recovery ${this.stage} failed. Keep memory serving stopped.`;
  }
}

const system = { id: Schema.String, createdAt: Schema.String, updatedAt: Schema.String };
const attribution = { recordedBy: Schema.String, recordedVia: Schema.NullOr(Schema.String) };
const Lesson = Schema.Struct({
  ...system,
  ...attribution,
  patchId: Schema.String,
  guidance: Schema.String,
  appliesWhen: Schema.String,
  basis: Schema.Literals(["stated", "inferred"]),
  revision: Schema.Int.check(Schema.isGreaterThan(0))
});
const Observation = Schema.Struct({
  ...system,
  ...attribution,
  lessonId: Schema.String,
  eventKey: Schema.String,
  correction: Schema.String,
  context: Schema.String,
  sourceReference: Schema.NullOr(Schema.String),
  sourceHash: Schema.optionalKey(Schema.NullOr(Schema.String))
});
const Fingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Event = Schema.Struct({
  ...system,
  keyHash: Fingerprint,
  state: Schema.Literals(["active", "forgotten", "manual_forgotten"]),
  captureHash: Schema.NullOr(Fingerprint),
  lessonId: Schema.NullOr(Schema.String),
  observationId: Schema.NullOr(Schema.String)
});
const Control = Schema.Struct({
  ...system,
  name: Schema.Literal("memory"),
  writeFence: Schema.String
});
const Snapshot = Schema.Struct({
  patchId: Schema.String,
  lessons: Schema.Array(Lesson),
  observations: Schema.Array(Observation),
  events: Schema.Array(Event),
  controls: Schema.Array(Control)
});
export type Snapshot = typeof Snapshot.Type;
const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot, { onExcessProperty: "error" });
const encodeRows = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const tables = ["lessons", "observations", "events", "controls"] as const;
const qualified = (patchId: string, table: string) =>
  `${Inventory.quoteIdentifier(Inventory.namespace(patchId))}.${Inventory.quoteIdentifier(table)}`;

/** Only the stopped recovery tool receives bodies. They never enter its diagnostic report. */
const readTables = Effect.fn("BrainRecovery.readTables")(function* (patchId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows: Record<string, ReadonlyArray<unknown>> = {};
  for (const table of tables) {
    rows[table] = (yield* sql.unsafe<{ row: unknown }>(
      `SELECT to_jsonb(stored) AS row FROM ${qualified(patchId, table)} stored ORDER BY id`
    )).map(({ row }) => row);
  }
  return yield* decodeSnapshot({ patchId, ...rows });
});

const validate = Effect.fn("BrainRecovery.validate")(function* (snapshot: Snapshot) {
  const crypto = yield* Cryptography.Cryptography;
  if (
    snapshot.controls.length > 1 ||
    (snapshot.events.length > 0 && snapshot.controls.length !== 1)
  )
    return yield* new RecoveryRejected({ reason: "invalid_state" });
  const lessons = new Map(snapshot.lessons.map((row) => [row.id, row]));
  const observations = new Map(snapshot.observations.map((row) => [row.id, row]));
  const seenLessons = new Set<string>();
  const seenObservations = new Set<string>();
  const seenEvents = new Set<string>();
  for (const event of snapshot.events) {
    if (seenEvents.has(event.keyHash))
      return yield* new RecoveryRejected({ reason: "invalid_state" });
    seenEvents.add(event.keyHash);
    if (event.state === "forgotten" || event.state === "manual_forgotten") {
      if (event.lessonId !== null || event.observationId !== null || event.captureHash !== null)
        return yield* new RecoveryRejected({ reason: "invalid_state" });
      continue;
    }
    const lesson = event.lessonId === null ? undefined : lessons.get(event.lessonId);
    const observation =
      event.observationId === null ? undefined : observations.get(event.observationId);
    if (
      lesson === undefined ||
      observation === undefined ||
      event.captureHash === null ||
      observation.lessonId !== lesson.id
    )
      return yield* new RecoveryRejected({ reason: "invalid_state" });
    const canonicalHash = yield* crypto.sha256(eventIdentity(observation.eventKey));
    const canonical = snapshot.events.find((row) => row.keyHash === canonicalHash);
    if (
      canonical === undefined ||
      canonical.state !== "active" ||
      canonical.lessonId !== lesson.id ||
      canonical.observationId !== observation.id ||
      canonical.captureHash !== event.captureHash
    )
      return yield* new RecoveryRejected({ reason: "invalid_state" });
    seenLessons.add(lesson.id);
    seenObservations.add(observation.id);
  }
  if (seenLessons.size !== lessons.size || seenObservations.size !== observations.size)
    return yield* new RecoveryRejected({ reason: "invalid_state" });
});

export const readSnapshot = Effect.fn("BrainRecovery.readSnapshot")(
  function* (patchId: string) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const snapshot = yield* readTables(patchId);
        yield* validate(snapshot);
        return snapshot;
      })
    );
  },
  (effect, patchId) =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(new RecoveryFailed({ stage: "read", patchId, cause })),
        SchemaError: (cause) => Effect.fail(new RecoveryFailed({ stage: "read", patchId, cause }))
      })
    )
);

/** Replaces the restored copy with the authoritative current state; reruns are safe. */
export const restoreSnapshot = Effect.fn("BrainRecovery.restoreSnapshot")(
  function* (snapshot: Snapshot) {
    yield* validate(snapshot);
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Cryptography.Cryptography;
    const writeFence = yield* crypto.randomUUID;
    const controlId = snapshot.controls[0]?.id ?? (yield* crypto.internalId("memory_control"));
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        // Validate the destination before deleting anything. Both sides must already have compatible maintained memory tables.
        yield* readTables(snapshot.patchId);
        for (const table of ["events", "observations", "lessons", "controls"])
          yield* sql.unsafe(`DELETE FROM ${qualified(snapshot.patchId, table)}`);
        for (const table of ["lessons", "observations", "events"] as const) {
          const rows = snapshot[table];
          for (let offset = 0; offset < rows.length; offset += 100)
            yield* sql.unsafe(
              `INSERT INTO ${qualified(snapshot.patchId, table)} SELECT * FROM jsonb_populate_recordset(NULL::${qualified(snapshot.patchId, table)}, $1::jsonb)`,
              [encodeRows(rows.slice(offset, offset + 100))]
            );
        }
        yield* sql.unsafe(
          `INSERT INTO ${qualified(snapshot.patchId, "controls")} (id, name, "writeFence") VALUES ($1, 'memory', $2)`,
          [controlId, writeFence]
        );
        const restored = yield* readTables(snapshot.patchId);
        for (const table of ["lessons", "observations", "events"] as const)
          if (encodeRows(restored[table]) !== encodeRows(snapshot[table]))
            return yield* new RecoveryRejected({ reason: "invalid_state" });
        return {
          lessons: snapshot.lessons.length,
          observations: snapshot.observations.length,
          suppressedEvents: snapshot.events.filter((event) => event.state !== "active").length
        };
      })
    );
  },
  (effect, snapshot) =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(new RecoveryFailed({ stage: "restore", patchId: snapshot.patchId, cause })),
        SchemaError: (cause) =>
          Effect.fail(new RecoveryFailed({ stage: "restore", patchId: snapshot.patchId, cause }))
      })
    )
);

const BrainIdentity = Schema.Struct({
  patchId: Schema.String,
  companyId: Schema.String,
  ownerId: Schema.String,
  initialTemplateVersion: Schema.Int,
  databaseName: Schema.String
});
const decodeBrains = Schema.decodeUnknownEffect(Schema.Array(BrainIdentity));
const readBrains = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* decodeBrains(
    yield* sql`
    SELECT p.id AS "patchId", p.company_id AS "companyId", p.owner_user_id AS "ownerId",
      p.personal_brain_template_version AS "initialTemplateVersion",
      CASE WHEN c.status = 'ready' THEN c.database_name END AS "databaseName"
    FROM patches p LEFT JOIN company_databases c ON c.company_id = p.company_id
    WHERE p.scope = 'personal' AND p.personal_brain_template_version >= 3
    ORDER BY p.id`
  );
});

/** The current production topology keeps company databases on the platform's Neon branch. */
const companyUrl = (platformUrl: Redacted.Redacted<string>, database: string) => {
  const url = new URL(Redacted.value(platformUrl));
  url.pathname = `/${encodeURIComponent(database)}`;
  url.searchParams.delete("dbname");
  return Redacted.make(url.toString());
};
const databaseIdentity = (value: Redacted.Redacted<string>) => {
  const url = new URL(Redacted.value(value));
  return [
    url.searchParams.get("host") ?? url.hostname,
    url.port || "5432",
    url.searchParams.get("dbname") ?? decodeURIComponent(url.pathname)
  ].join("\0");
};

/**
 * Offline only: all hosts/executors stay stopped until this completes. Source is the latest
 * pre-restore/displaced branch, never the older backup. Bodies move in memory, not a file.
 */
export const recover = Effect.fn("BrainRecovery.recover")(
  function* (input: {
    readonly sourceUrl: Redacted.Redacted<string>;
    readonly targetUrl: Redacted.Redacted<string>;
  }) {
    const identities = yield* Effect.try({
      try: () => [databaseIdentity(input.sourceUrl), databaseIdentity(input.targetUrl)],
      catch: (cause) => new RecoveryFailed({ stage: "read", cause })
    });
    if (identities[0] === identities[1])
      return yield* new RecoveryRejected({ reason: "source_is_target" });
    const targets = yield* readBrains.pipe(Effect.provide(Sql.layerFromUrl(input.targetUrl)));
    const sources = yield* readBrains.pipe(Effect.provide(Sql.layerFromUrl(input.sourceUrl)));
    if (sources.length !== targets.length)
      return yield* new RecoveryRejected({ reason: "identity_mismatch" });
    const byId = new Map(sources.map((brain) => [brain.patchId, brain]));
    const reports = [];
    for (const target of targets) {
      const source = byId.get(target.patchId);
      if (
        source === undefined ||
        source.companyId !== target.companyId ||
        source.ownerId !== target.ownerId ||
        source.initialTemplateVersion !== target.initialTemplateVersion
      )
        return yield* new RecoveryRejected({ reason: "identity_mismatch" });
      if (
        ![3, 4].includes(source.initialTemplateVersion) ||
        ![3, 4].includes(target.initialTemplateVersion)
      )
        return yield* new RecoveryRejected({ reason: "unsupported_template" });
      const snapshot = yield* readSnapshot(source.patchId).pipe(
        Effect.provide(Sql.layerFromUrl(companyUrl(input.sourceUrl, source.databaseName)))
      );
      reports.push(
        yield* restoreSnapshot(snapshot).pipe(
          Effect.provide(Sql.layerFromUrl(companyUrl(input.targetUrl, target.databaseName)))
        )
      );
    }
    return {
      brains: reports.length,
      lessons: reports.reduce((sum, report) => sum + report.lessons, 0),
      observations: reports.reduce((sum, report) => sum + report.observations, 0),
      suppressedEvents: reports.reduce((sum, report) => sum + report.suppressedEvents, 0)
    };
  },
  Effect.catchTags({
    SqlError: (cause) => Effect.fail(new RecoveryFailed({ stage: "read", cause })),
    SchemaError: (cause) => Effect.fail(new RecoveryFailed({ stage: "read", cause })),
    UnsupportedUrlParameters: (cause) => Effect.fail(new RecoveryFailed({ stage: "read", cause }))
  })
);
