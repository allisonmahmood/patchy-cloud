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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";
import { CredentialKeys } from "@patchy/integrations";
import { layerFromUrl } from "@patchy/sql";
import { saveModels } from "../connections.js";
import { FAKE_PROVIDER, readPlan, sectionOf } from "../state.js";
import { ids, type Person, publisherToken, type Scenario, seedScenario } from "../scenario.js";
import type { RunPerson } from "./task.js";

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

/** The supervisor's own `[dev]` line naming the fake model provider it started, and its address. */
const FAKE_LINE = new RegExp(`^\\S+ \\[dev\\] ${FAKE_PROVIDER}(\\S+)$`, "gm");

/**
 * The fake model provider a side's own runner said it started for the running instance, when it
 * is on loopback. The runner that writes this line hands the fake's address to its server, which
 * sends every model call there and stops on an address off loopback (`devModels.ts`): the line,
 * the address and that source came in together. A runner whose instance has the live providers,
 * as Models had before its fake, never writes it. The log is appended to across restarts, so only
 * the running supervisor's part of it counts: the plan's supervisor's, or the last one's. So this
 * line, from the side's own log and never a list of commits, is what lets a side's runs have
 * model roles.
 */
export const sideFake = Effect.fn("Eval.sideFake")(function* (clone: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plan = yield* readPlan(path.join(clone, ".local", "dev"));
  if (Option.isNone(plan)) return yield* new SideNotRunning({ clone });
  const log = yield* fs
    .readFileString(path.join(plan.value.stateDir, "dev.log"))
    .pipe(Effect.orElseSucceed(() => ""));
  const named = [...sectionOf(log, plan.value.pids?.supervisor).matchAll(FAKE_LINE)].at(-1)?.[1];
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

/** What a run's record says about its model roles: nothing, or why its company has none. */
export const modelNotes = (scenario: Scenario, side: SideModels): ReadonlyArray<string> =>
  (scenario.models ?? []).length === 0 || "keys" in side
    ? []
    : [`This run's company has no model roles: ${side.none}.`];

/**
 * Gives a run's company the task scenario's model roles, through the path `up` saves them by: each
 * provider with an invented key sealed with its side's own keys, and each role on its provider.
 * The side's instance sends every model call to its own loopback fake, so none reaches a real
 * provider. A side without keys gets none, which `modelNotes` says. Saving again changes nothing.
 */
export const seedRunModels = Effect.fn("Eval.seedRunModels")(function* (
  scenario: Scenario,
  run: string,
  side: SideModels
) {
  if ((scenario.models ?? []).length === 0 || !("keys" in side)) return;
  yield* saveModels(namespaceScenario(scenario, run)).pipe(Effect.provideContext(side.keys));
});

/** Deactivates a graded run's people and revokes its publisher's token. */
export const retireRun = Effect.fn("Eval.retireRun")(function* (scenario: Scenario, run: string) {
  const sql = yield* SqlClient.SqlClient;
  const namespaced = namespaceScenario(scenario, run);
  const users = namespaced.people.map((person) => ids(namespaced, person).userId);
  yield* sql`UPDATE users SET deactivated_at = now() WHERE id IN ${sql.in(users)}`;
  yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id IN ${sql.in(users)}`;
});
