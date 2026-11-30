/**
 * A run's own company and people, seeded into its side's instance. Runs share
 * an instance, so each gets the task scenario's companies and people under its
 * own names: every company handle suffixed with the run's id and every email
 * plus-addressed with it (emails are unique across an instance), keys, names
 * and roles kept, and its model roles where the side has Models on. No run
 * sees another's patches in `patchy list`, and two runs never collide on a
 * patch name. Once graded, the run's people are deactivated, which also takes
 * them off the instance's personas list.
 */
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";
import { CredentialKeys } from "@patchy/integrations";
import { keyMark } from "@patchy/integrations/models-fake";
import { layerFromUrl } from "@patchy/sql";
import { saveModels } from "../connections.js";
import { FakeServed, FakeStart, layout, readPlan } from "../state.js";
import { ids, type Person, publisherToken, type Scenario, seedScenario } from "../scenario.js";
import type { JournaledCall, ModelRecords, RunPerson, ServedRequest } from "./task.js";

export class SideNotRunning extends Schema.TaggedError<SideNotRunning>()("SideNotRunning", {
  clone: Schema.String
}) {
  override get message() {
    return `The instance in ${this.clone} has no plan.json; it isn't running.`;
  }
}

/** A random lowercase id, for run ids, door keys and anonymous names. */
export const randomId = (length: number) =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(length)),
    (byte) => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]
  ).join("");

const HANDLE_MAX = 32;

/** A handle under a run's id, within the 32 characters a handle may have. */
export const runHandle = (handle: string, run: string) =>
  `${handle.slice(0, HANDLE_MAX - run.length - 1).replace(/-+$/, "")}-${run}`;

/** An email under a run's id: plus-addressed, so it keeps its reserved example domain. */
export const runEmail = (email: string, run: string) => {
  const [local = "", domain = ""] = email.toLowerCase().split("@");
  return `${local}+${run}@${domain}`;
};

/**
 * The scenario's companies, people and model roles under a run's id. Its
 * patches and connections are left out: a run's fixtures are staged by the
 * evaluator, not by the scenario. Its people all start past the terms prompt,
 * since the task's checks open pages as them and no task is about the prompt.
 * Its model roles keep their handles, which are the company's own, and are
 * seeded only where the side has Models on (`seedRunModels`).
 */
export const namespaceScenario = (scenario: Scenario, run: string): Scenario => ({
  company: { ...scenario.company, handle: runHandle(scenario.company.handle, run) },
  ...(scenario.companies === undefined
    ? {}
    : {
        companies: scenario.companies.map((company) => ({
          ...company,
          handle: runHandle(company.handle, run)
        }))
      }),
  people: Arr.map(scenario.people, (person) => ({
    ...Struct.omit(person, ["termsPending"]),
    email: runEmail(person.email, run),
    ...(person.company === undefined ? {} : { company: runHandle(person.company, run) })
  })),
  publisher: scenario.publisher,
  ...(scenario.models === undefined ? {} : { models: scenario.models }),
  patches: []
});

/** A run's identities as the grader and the record see them. */
export interface RunIdentities {
  readonly company: { readonly name: string; readonly handle: string };
  /** The run's people at its own company. */
  readonly people: ReadonlyArray<RunPerson>;
  /** The run's people at its other companies, whom a scenario patch may be shared with. */
  readonly guests: ReadonlyArray<RunPerson>;
  readonly publisher: RunPerson;
  /** The publisher's machine token, for the run's CLI. Dev-only and loopback-only, like the seed's. */
  readonly token: string;
}

/** The database a side's instance runs on, from the `plan.json` its runner recorded. */
export const sideDatabase = Effect.fn("Eval.sideDatabase")(function* (clone: string) {
  const path = yield* Path.Path;
  const plan = yield* readPlan(path.join(clone, ".local", "dev"));
  if (Option.isNone(plan)) return yield* new SideNotRunning({ clone });
  return plan.value.databaseUrl;
});

/** A side's database, for seeding and retiring runs: one pool for the suite. */
export const sideSql = (databaseUrl: string) => layerFromUrl(Redacted.make(databaseUrl));

export class SideKeysMissing extends Schema.TaggedError<SideKeysMissing>()("SideKeysMissing", {
  clone: Schema.String
}) {
  override get message() {
    return `The instance in ${this.clone} has no credential keys in its state, so nothing can be sealed for it.`;
  }
}

export class SideKeysUnreadable extends Schema.TaggedError<SideKeysUnreadable>()(
  "SideKeysUnreadable",
  { clone: Schema.String, cause: Schema.Defect() }
) {
  override get message() {
    return `The instance in ${this.clone} keeps credential keys this eval can't read.`;
  }
}

/**
 * The keys a side's instance seals credentials with, from the state its runner keeps them in, as
 * `up` reads them. Read once and never written: a side without them refuses, so the eval never
 * makes a keyring its instance doesn't use. They stay in this process; no sandbox mounts them.
 */
export const sideKeys = Effect.fn("Eval.sideKeys")(function* (clone: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plan = yield* readPlan(path.join(clone, ".local", "dev"));
  if (Option.isNone(plan)) return yield* new SideNotRunning({ clone });
  const text = yield* fs.readFileString(path.join(plan.value.stateDir, "dev.env")).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.fail(error.reason._tag === "NotFound" ? new SideKeysMissing({ clone }) : error)
    })
  );
  const keys = yield* CredentialKeys.config.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromDotEnvContents(text))),
    Effect.flatMap(CredentialKeys.makeFromKeys),
    Effect.mapError((cause) => new SideKeysUnreadable({ clone, cause }))
  );
  return Context.make(CredentialKeys.CredentialKeys, keys);
});

const decodeFakeStart = Schema.decodeUnknownOption(Schema.fromJsonString(FakeStart));
const decodeFakeServed = Schema.decodeUnknownOption(Schema.fromJsonString(FakeServed));

/**
 * The record a side's running fake model provider keeps of itself (`FakeStart`): where it listens
 * and each request it settled, or none when the side's state holds no record of the running
 * supervisor's. A line still being written reads as nothing until it is whole.
 */
export const fakeRecord = Effect.fn("Eval.fakeRecord")(function* (clone: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plan = yield* readPlan(path.join(clone, ".local", "dev"));
  if (Option.isNone(plan)) return yield* new SideNotRunning({ clone });
  const text = yield* fs
    .readFileString(layout(plan.value, path).modelsRecord)
    .pipe(Effect.orElseSucceed(() => ""));
  const [first = "", ...rest] = text.split("\n");
  const start = decodeFakeStart(first);
  if (Option.isNone(start) || start.value.supervisor !== plan.value.pids?.supervisor)
    return Option.none();
  return Option.some({
    url: start.value.url,
    served: rest.flatMap((line) => Option.toArray(decodeFakeServed(line)))
  });
});

/**
 * The fake model provider a side's running supervisor started, when it is on loopback. The
 * supervisor that keeps the fake's record hands its address to its server, which sends every model
 * call there and stops on an address off loopback (`devModels.ts`): the record, the address and
 * that source came in together. A runner from before the record, or whose instance had the live
 * providers, keeps none. So the side's own record, never a list of commits, is what lets a side's
 * runs have model roles.
 */
export const sideFake = Effect.fn("Eval.sideFake")(function* (clone: string) {
  const record = yield* fakeRecord(clone);
  const named = Option.isNone(record) ? undefined : record.value.url;
  const url = named === undefined || !URL.canParse(named) ? undefined : new URL(named);
  return url !== undefined && url.protocol === "http:" && url.hostname === "127.0.0.1"
    ? Option.some(url.origin)
    : Option.none();
});

/**
 * What a side gives its runs' model roles: the keys its instance seals with, or why it gives none.
 * Only a side with Models on whose model calls go to its loopback fake gets keys.
 */
export type SideModels =
  { readonly keys: Context.Context<CredentialKeys.CredentialKeys> } | { readonly none: string };

/** A side's `SideModels`, once, from whether it has Models on and where its model calls go. */
export const sideModels = Effect.fn("Eval.sideModels")(function* (
  name: string,
  clone: string,
  on: boolean
) {
  if (!on) return { none: `the ${name} side has Models off` } satisfies SideModels;
  if (Option.isNone(yield* sideFake(clone)))
    return {
      none: `the ${name} side's model calls don't go to a loopback fake`
    } satisfies SideModels;
  return { keys: yield* sideKeys(clone) } satisfies SideModels;
});

/** Seeds a run's companies and people into its side's database. */
export const seedRun = Effect.fn("Eval.seedRun")(function* (scenario: Scenario, run: string) {
  const namespaced = namespaceScenario(scenario, run);
  yield* seedScenario(namespaced);
  const runPerson = (person: Person): RunPerson => ({
    id: ids(namespaced, person).userId,
    key: person.key,
    name: person.name,
    email: person.email,
    role: person.role
  });
  const people = namespaced.people.filter((person) => person.company === undefined).map(runPerson);
  return {
    company: { name: namespaced.company.name, handle: namespaced.company.handle },
    people,
    guests: namespaced.people.filter((person) => person.company !== undefined).map(runPerson),
    publisher: people.find((person) => person.key === namespaced.publisher)!,
    token: publisherToken(namespaced)
  } satisfies RunIdentities;
});

/**
 * Gives a run's company the task scenario's model roles, through the path `up` saves them by: each
 * provider with an invented key sealed with its side's own keys, and each role on its provider.
 * The side's instance sends every model call to its own loopback fake, so none reaches a real
 * provider. A side without keys gets none, and the suite runs no task that needs them there.
 * Saving again changes nothing.
 */
export const seedRunModels = Effect.fn("Eval.seedRunModels")(function* (
  scenario: Scenario,
  run: string,
  side: SideModels
) {
  if ((scenario.models ?? []).length === 0 || !("keys" in side)) return;
  yield* saveModels(namespaceScenario(scenario, run)).pipe(Effect.provideContext(side.keys));
});

/** `patchy list connections --json`, as far as a run's roles are concerned. */
const Listing = Schema.Struct({
  connections: Schema.Array(
    Schema.Struct({ integration: Schema.String, handle: Schema.String, status: Schema.String })
  )
});
const decodeListing = Schema.decodeUnknownOption(Schema.fromJsonString(Listing));

/**
 * Why a run's publisher can't build with its scenario's roles, from what `patchy list connections
 * --json` printed as them before the builder started, or null when every role is listed
 * connected. A run without them would measure its setup, not its builder, so it doesn't start.
 */
export const rolesMissing = (scenario: Scenario, listed: string | null): string | null => {
  const expected = (scenario.models ?? []).map((role) => role.handle);
  if (expected.length === 0) return null;
  const listing = listed === null ? Option.none() : decodeListing(listed);
  if (Option.isNone(listing)) return "The run's publisher couldn't list its connections.";
  const connected = new Set(
    listing.value.connections
      .filter((connection) => connection.integration === "models")
      .filter((connection) => connection.status === "connected")
      .map((connection) => connection.handle)
  );
  const missing = expected.filter((handle) => !connected.has(handle));
  return missing.length === 0
    ? null
    : `The run's publisher didn't see ${missing.map((handle) => `models/${handle}`).join(" and ")} connected.`;
};

/** A provider's opened credentials where they are an object: Azure's, Bedrock's and an OpenAI-compatible one's. */
const ProviderCredentials = Schema.Struct({
  key: Schema.optionalKey(Schema.String),
  accessKeyId: Schema.optionalKey(Schema.String)
});
const decodeProviderCredentials = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProviderCredentials)
);

/**
 * The marks (`keyMark`) of the keys a run's company's model providers send, opened with its
 * side's keys: the run's own, so the fake's record speaks for this run alone.
 */
export const runKeyMarks = Effect.fn("Eval.runKeyMarks")(function* (
  scenario: Scenario,
  run: string
) {
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* CredentialKeys.CredentialKeys;
  const companyId = `cmp_env_${namespaceScenario(scenario, run).company.handle}`;
  const providers = yield* sql<{
    readonly id: string;
    readonly integration: CredentialKeys.Identity["integration"];
    readonly credentials: string;
    readonly keyId: string;
  }>`SELECT id, integration, credentials, key_id AS "keyId" FROM connections
    WHERE company_id = ${companyId}
      AND integration IN ('openai', 'anthropic', 'azure-openai', 'bedrock', 'openrouter',
        'openai-compatible')`;
  return yield* Effect.forEach(providers, (provider) =>
    keys
      .decrypt(
        { companyId, id: provider.id, integration: provider.integration },
        { credentials: provider.credentials, keyId: provider.keyId }
      )
      .pipe(
        Effect.map((opened) => {
          const text = Redacted.value(opened);
          const parsed = decodeProviderCredentials(text);
          return keyMark(
            Option.isSome(parsed) ? (parsed.value.key ?? parsed.value.accessKeyId ?? text) : text
          );
        })
      )
  );
});

/** A run's company id, from its publisher's. */
export const runCompany = Effect.fn("Eval.runCompany")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly companyId: string }>`SELECT company_id AS "companyId"
    FROM users WHERE id = ${userId}`;
  return row?.companyId;
});

/** The side keeps no record of its running fake, so what reached the fake can't be read. */
export class FakeRecordUnreadable extends Schema.TaggedError<FakeRecordUnreadable>()(
  "FakeRecordUnreadable",
  { clone: Schema.String }
) {
  get message() {
    return `The side at ${this.clone} keeps no record of its running fake model provider, so what reached it can't be read.`;
  }
}

/**
 * `companyId`'s model calls from `since` on, as Patchy's journal keeps them (`runtime_calls`), with
 * the published handler call each was made in, leaving out an admin's test calls from the Models
 * page, which are no patch's; and the requests that came with one of the run's own keys (`marks`)
 * and one of `tags` and reached the fake meanwhile, as the fake's own record keeps them. `counts`
 * set the journal's answered and rate-refused calls beside the fake's answers and 429s for the
 * run's keys: once both have settled they agree exactly, or one of them is wrong.
 */
export const modelRecords = Effect.fn("Eval.modelRecords")(function* (
  clone: string,
  companyId: string,
  since: DateTime.Utc,
  tags: ReadonlyArray<string>,
  marks: ReadonlyArray<string>
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly handle: string | null;
    readonly op: string;
    readonly outcome: string;
    readonly code: string | null;
    readonly credential: string;
    readonly invocationId: string | null;
    readonly handler: string | null;
    readonly viewer: string | null;
    readonly handled: string | null;
    readonly handledCode: string | null;
    readonly startedAt: Date | null;
  }>`SELECT role.handle, call.op, call.outcome, call.outcome_code AS code,
      call.credential_kind AS credential, call.invocation_id AS "invocationId",
      made.handler, made.initiating_viewer_id AS viewer, made.outcome AS handled,
      made.outcome_code AS "handledCode", made.started_at AS "startedAt"
    FROM runtime_calls call
    LEFT JOIN connections role ON role.id = call.connection_id
    LEFT JOIN runtime_invocations made ON made.id = call.invocation_id
    WHERE call.company_id = ${companyId} AND call.op LIKE 'models.%'
      AND call.credential_kind <> 'admin' AND call.at >= ${DateTime.toDateUtc(since)}
    ORDER BY call.at, call.id`;
  const journal = rows.map((row): JournaledCall => ({
    role: row.handle ?? "none",
    call: row.op === "models.generate" ? "generate" : "decide",
    via: row.credential === "machine" ? "dev" : "published",
    outcome: row.outcome,
    code: row.code,
    invocation:
      row.invocationId === null
        ? null
        : {
            id: row.invocationId,
            handler: row.handler ?? "",
            viewer: row.viewer ?? "",
            outcome: row.handled ?? "pending",
            code: row.handledCode,
            startedAt: row.startedAt === null ? "" : row.startedAt.toISOString()
          }
  }));
  const record = yield* fakeRecord(clone);
  if (Option.isNone(record)) return yield* new FakeRecordUnreadable({ clone });
  const from = DateTime.toEpochMillis(since);
  const recent = record.value.served.filter(
    (entry) => entry.at >= from && entry.key !== undefined && marks.includes(entry.key)
  );
  const served = recent.flatMap((entry): ReadonlyArray<ServedRequest> =>
    entry.tag !== undefined && tags.includes(entry.tag)
      ? [
          {
            tag: entry.tag,
            kind: entry.path.includes("decisions") ? "decision" : "text",
            status: entry.status,
            mode: entry.mode,
            answers: entry.answers ?? {},
            offered: entry.offered ?? {}
          }
        ]
      : []
  );
  return {
    records: { journal, served } satisfies ModelRecords,
    counts: {
      journalAnswered: journal.filter((call) => call.outcome === "success").length,
      journalRefused: journal.filter((call) => call.code === "source_rate_limited").length,
      fakeAnswered: recent.filter((entry) => entry.status === 200).length,
      fakeRefused: recent.filter((entry) => entry.status === 429).length
    }
  };
});

/**
 * How many of `companyId`'s mutations and actions started from `since` on are still running: a
 * page's own loop over rows makes its calls in handler calls of their own, one after another.
 */
export const handlerCallsRunning = Effect.fn("Eval.handlerCallsRunning")(function* (
  companyId: string,
  since: DateTime.Utc
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly running: number }>`SELECT count(*)::int AS running
    FROM runtime_invocations
    WHERE company_id = ${companyId} AND started_at >= ${DateTime.toDateUtc(since)}
      AND kind IN ('mutation', 'action') AND outcome = 'pending'`;
  return row?.running ?? 0;
});

/** Deactivates a graded run's people and revokes its publisher's token. */
export const retireRun = Effect.fn("Eval.retireRun")(function* (scenario: Scenario, run: string) {
  const sql = yield* SqlClient.SqlClient;
  const namespaced = namespaceScenario(scenario, run);
  const users = namespaced.people.map((person) => ids(namespaced, person).userId);
  yield* sql`UPDATE users SET deactivated_at = now() WHERE id IN ${sql.in(users)}`;
  yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id IN ${sql.in(users)}`;
});
