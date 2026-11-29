import { githubWire } from "@patchy/api";
import * as Call from "../Call.js";
import * as SharedAccess from "../Access.js";
/**
 * The twelve reads patch code calls on a GitHub connection: repositories, CI and pull requests,
 * and a job's log, read and never written. Each call holds one of its installation's slots, has
 * its caller checked again, looks the repository's name up in the connection's current set before
 * GitHub hears anything, and reads it by numeric id with a token minted for the set. Patchy builds
 * every path; an answer that carries a repository's id must carry the one asked for. Results
 * leave the host through their wire schema only.
 */
import { GithubRepoName, githubReads, type GithubSnapshot, type GithubRead } from "@patchy/api";
import { canonicalArgs } from "@patchy/api/canonical-args";
import { Cryptography } from "@patchy/core";
import { registry } from "@patchy/limits/registry";
import { Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ConnectionStore from "../ConnectionStore.js";
import { ViewerRefusal } from "../definition.js";
import * as Access from "./Access.js";
import * as Connection from "./Connection.js";
import { ConnectionNotDeclared, InvalidCursor, NeedsAttention, NotFound } from "./Errors.js";
import * as Log from "./Log.js";
import { answers, summary } from "./Records.js";
import * as Source from "./Source.js";

export { ConnectionNotDeclared } from "./Errors.js";

const MAX_RESULT = registry["runtime.result.bytes"].default;
/** What one page of a list without a cursor holds. */
const ITEMS = registry["github.list.items"].default;
const LOG_BYTES = registry["github.log.bytes"].default;
/** GitHub's own caps: a run listing reaches its first 1,000 runs, a pull request's files 3,000. */
const RUNS_CAP = 1_000;
const FILES_CAP = 3_000;
/** The last page a cursor names: no list is followed past it, and none is issued a cursor that is. */
const PAGES_CAP = 100_000;
const LIMIT = 30;

type Json = typeof Schema.Json.Type;
type Inputs = { readonly [K in GithubRead]: (typeof githubReads)[K]["input"]["Type"] };
type Outputs = { readonly [K in GithubRead]: (typeof githubReads)[K]["output"]["Type"] };

export const Errors = Schema.Union([
  SharedAccess.ConnectionRemoved,
  SharedAccess.ConnectionPaused,
  ConnectionNotDeclared,
  NotFound,
  InvalidCursor,
  NeedsAttention,
  Connection.RepositoryNotFound,
  Source.RateLimited,
  Source.Unavailable,
  Source.Timeout,
  Source.Busy,
  Source.Overflow,
  Runtime.InvalidRequest,
  ...ViewerRefusal.members,
  Runtime.TooLarge
]);

const encoder = new TextEncoder();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

// ---------- reading GitHub's answers ----------

/** GitHub's success, decoded and made a record, or unavailable when it doesn't read as one. */
const decoded = <A, B>(
  answer: Source.Answer,
  shape: { readonly decode: (value: unknown) => Option.Option<A> },
  make: (body: A) => B
) =>
  Option.match(Option.flatMap(decodeJson(answer.text), shape.decode), {
    onNone: () => Effect.fail(new Source.Unavailable({ stage: "response", upstreamStatus: 200 })),
    onSome: (body) => Effect.succeed(make(body))
  });

/** A 200 to read, a 404 as `missing`, anything else unavailable. */
const success = (answer: Source.Answer, missing: NotFound["resource"], also: number[] = []) =>
  answer.status === 200
    ? Effect.succeed(answer)
    : answer.status === 404 || also.includes(answer.status)
      ? Effect.fail(new NotFound({ resource: missing }))
      : Effect.fail(new Source.Unavailable({ stage: "status", upstreamStatus: answer.status }));

/**
 * Refuses an answer about another repository than the one asked for, which by-id addressing
 * should never give: GitHub changed something, and nothing it said is used.
 */
const same = (asked: number, found: ReadonlyArray<number>) =>
  found.every((id) => id === asked)
    ? Effect.void
    : Effect.logWarning("GitHub answered for another repository than the one asked; refused.").pipe(
        Effect.andThen(Effect.fail(new Source.Unavailable({ stage: "response" })))
      );

const query = (params: Readonly<Record<string, string | number | undefined>>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) search.set(key, String(value));
  return search.toString();
};
/** A ref as a path: its slashes kept, each part encoded. */
const refPath = (ref: string) => ref.split("/").map(encodeURIComponent).join("/");
/** GitHub's date-range syntax for `created`, built from its two ends. */
const created = (span: Inputs["listRuns"]["created"]) =>
  span === undefined || (span.from === undefined && span.to === undefined)
    ? undefined
    : span.from !== undefined && span.to !== undefined
      ? `${span.from}..${span.to}`
      : span.from !== undefined
        ? `>=${span.from}`
        : `<=${span.to}`;

// ---------- cursors ----------

const CursorJson = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    page: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: PAGES_CAP })),
    binding: Schema.String
  })
);
const encodeCursor = Schema.encodeSync(CursorJson);
const decodeCursor = Schema.decodeUnknownEffect(CursorJson, { onExcessProperty: "error" });

/**
 * What a cursor is bound to: the connection, the repository's id, the operation and every
 * argument but the cursor. Stateless and unsealed, as Attio's and IMAP's are: a forged one names
 * only another page of a list its caller may read.
 */
const binding = Effect.fnUntraced(function* (
  connectionId: string,
  repositoryId: number,
  name: GithubRead,
  args: Readonly<Record<string, unknown>>
) {
  // The repository by its id, which a rename keeps; the cursor isn't part of the call.
  const rest = Object.fromEntries(
    Object.entries(args).filter(([key]) => key !== "cursor" && key !== "repo")
  );
  return yield* (yield* Cryptography.Cryptography).sha256(
    canonicalArgs(["github", 1, connectionId, repositoryId, name, rest])
  );
});
const pageOf = Effect.fnUntraced(function* (cursor: string | undefined, bound: string) {
  if (cursor === undefined) return 1;
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return yield* new InvalidCursor({});
  const decoded = yield* decodeCursor(Buffer.from(cursor, "base64url").toString("utf8")).pipe(
    Effect.mapError(() => new InvalidCursor({}))
  );
  if (decoded.binding !== bound) return yield* new InvalidCursor({});
  return decoded.page;
});
const cursorFor = (bound: string, page: number) =>
  Buffer.from(encodeCursor({ v: 1, page, binding: bound }), "utf8").toString("base64url");
/** Whether GitHub says a page follows this one, for a list whose answer carries no total. */
const hasNext = (answer: Source.Answer) => /rel="next"/.test(answer.headers["link"] ?? "");

// ---------- the twelve reads ----------

interface ReadContext {
  readonly reading: Access.Reading;
  readonly connectionId: string;
}
type Failure =
  NotFound | InvalidCursor | Source.AppError | Access.TokenRefused | Runtime.SourceUnavailable;

/** The repository a named call is on: `call` looked it up in the set before anything was sent. */
const repositoryOf = (reading: Access.Reading) => reading.repository?.id ?? 0;

/** A paged list's page and how its cursor is bound. */
const paged = Effect.fnUntraced(function* <K extends "listRuns" | "listPulls" | "listPullFiles">(
  call: ReadContext,
  name: K,
  input: Inputs[K]
) {
  const bound = yield* binding(call.connectionId, repositoryOf(call.reading), name, input);
  return { bound, page: yield* pageOf(input.cursor, bound), limit: input.limit ?? LIMIT };
});

const reads: {
  readonly [K in GithubRead]: (
    call: ReadContext,
    input: Inputs[K]
  ) => Effect.Effect<Outputs[K], Failure, Cryptography.Cryptography>;
} = {
  listRepos: ({ reading }) =>
    Effect.gen(function* () {
      // A token minted for the set lists exactly the set's repositories still in the installation.
      const answer = yield* reading.get(`/installation/repositories?${query({ per_page: 100 })}`);
      if (answer.status !== 200)
        return yield* new Source.Unavailable({ stage: "status", upstreamStatus: answer.status });
      const body = yield* decoded(answer, answers.installationRepos, (value) => value);
      const ids = new Set(reading.set.map((item) => item.id));
      return {
        ok: true,
        repositories: body.repositories
          .filter((item) => ids.has(item.id))
          .map(answers.installationRepos.make),
        complete: body.total_count <= body.repositories.length
      } as const;
    }),
  getRepo: ({ reading }) =>
    Effect.gen(function* () {
      const id = repositoryOf(reading);
      const answer = yield* success(yield* reading.get(`/repositories/${id}`), "repository");
      const repository = yield* decoded(answer, answers.repo, answers.repo.make);
      yield* same(id, [repository.id]);
      return { ok: true, repository } as const;
    }),
  listWorkflows: ({ reading }) =>
    Effect.gen(function* () {
      const id = repositoryOf(reading);
      const answer = yield* success(
        yield* reading.get(`/repositories/${id}/actions/workflows?${query({ per_page: ITEMS })}`),
        "repository"
      );
      const body = yield* decoded(answer, answers.workflows, (value) => value);
      return {
        ok: true,
        workflows: body.workflows.map(answers.workflows.make),
        complete: body.total_count <= body.workflows.length
      } as const;
    }),
  listRuns: (call, input) =>
    Effect.gen(function* () {
      const { reading } = call;
      const id = repositoryOf(reading);
      const { bound, page, limit } = yield* paged(call, "listRuns", input);
      const base =
        input.workflow === undefined
          ? `/repositories/${id}/actions/runs`
          : `/repositories/${id}/actions/workflows/${encodeURIComponent(String(input.workflow))}/runs`;
      const answer = yield* success(
        yield* reading.get(
          `${base}?${query({
            branch: input.branch,
            head_sha: input.sha,
            event: input.event,
            status: input.status,
            created: created(input.created),
            per_page: limit,
            page
          })}`
        ),
        input.workflow === undefined ? "repository" : "workflow"
      );
      const body = yield* decoded(answer, answers.runs, (value) => value);
      yield* same(
        id,
        body.workflow_runs.map((item) => item.repository.id)
      );
      const reachable = Math.min(body.total_count, RUNS_CAP);
      return {
        ok: true,
        runs: body.workflow_runs.map((item) => answers.runs.make(item, id)),
        cursor:
          body.workflow_runs.length === limit && page * limit < reachable
            ? cursorFor(bound, page + 1)
            : null,
        complete: body.total_count < RUNS_CAP
      } as const;
    }),
  getRun: ({ reading }, input) =>
    Effect.gen(function* () {
      const id = repositoryOf(reading);
      const answer = yield* success(
        yield* reading.get(`/repositories/${id}/actions/runs/${input.runId}`),
        "run"
      );
      const body = yield* decoded(answer, answers.run, (value) => value);
      yield* same(id, [body.repository.id]);
      if (body.id !== input.runId) return yield* new Source.Unavailable({ stage: "response" });
      return { ok: true, run: answers.run.make(body, id) } as const;
    }),
  listJobs: ({ reading }, input) =>
    Effect.gen(function* () {
      const id = repositoryOf(reading);
      const answer = yield* success(
        yield* reading.get(
          `/repositories/${id}/actions/runs/${input.runId}/jobs?${query({ filter: "latest", per_page: ITEMS })}`
        ),
        "run"
      );
      const body = yield* decoded(answer, answers.jobs, (value) => value);
      // A job names no repository, only its run: each must be the run asked for.
      if (body.jobs.some((item) => item.run_id !== input.runId))
        return yield* new Source.Unavailable({ stage: "response" });
      return {
        ok: true,
        jobs: body.jobs.map(answers.jobs.make),
        complete: body.total_count <= body.jobs.length
      } as const;
    }),
  getJobLog: ({ reading }, input) =>
    Effect.map(
      Log.read(reading, repositoryOf(reading), input.jobId, LOG_BYTES),
      (log) => ({ ok: true, ...log }) as const
    ),
  listChecks: ({ reading }, input) =>
    Effect.gen(function* () {
      const id = repositoryOf(reading);
      // An unknown ref answers 422 on GitHub's check runs, as an unknown commit.
      const answer = yield* success(
        yield* reading.get(
          `/repositories/${id}/commits/${refPath(input.ref)}/check-runs?${query({ per_page: ITEMS })}`
        ),
        "commit",
        [422]
      );
      const body = yield* decoded(answer, answers.checks, (value) => value);
      return {
        ok: true,
        checks: body.check_runs.map(answers.checks.make),
        complete: body.total_count <= body.check_runs.length
      } as const;
    }),
  listPulls: (call, input) =>
    Effect.gen(function* () {
      const { reading } = call;
      const id = repositoryOf(reading);
      const { bound, page, limit } = yield* paged(call, "listPulls", input);
      const head =
        input.head === undefined || input.head.includes(":")
          ? input.head
          : `${reading.account.login}:${input.head}`;
      const answer = yield* success(
        yield* reading.get(
          `/repositories/${id}/pulls?${query({
            state: input.state,
            base: input.base,
            head,
            sort: input.orderBy?.field,
            direction:
              input.orderBy?.direction ?? (input.orderBy === undefined ? undefined : "desc"),
            per_page: limit,
            page
          })}`
        ),
        "repository"
      );
      const body = yield* decoded(answer, answers.pulls, (value) => value);
      yield* same(
        id,
        body.map((item) => item.base.repo.id)
      );
      // A full page may have more behind it; past the last page a cursor names, Patchy stops.
      const more = body.length === limit;
      return {
        ok: true,
        pulls: body.map(answers.pulls.make),
        cursor: more && page < PAGES_CAP ? cursorFor(bound, page + 1) : null,
        complete: !more || page < PAGES_CAP
      } as const;
    }),
  getPull: ({ reading }, input) =>
    Effect.gen(function* () {
      const id = repositoryOf(reading);
      const answer = yield* success(
        yield* reading.get(`/repositories/${id}/pulls/${input.number}`),
        "pull_request"
      );
      const body = yield* decoded(answer, answers.pull, (value) => value);
      yield* same(id, [body.base.repo.id]);
      const reviewed = yield* success(
        yield* reading.get(
          `/repositories/${id}/pulls/${input.number}/reviews?${query({ per_page: ITEMS })}`
        ),
        "pull_request"
      );
      const reviews = yield* decoded(reviewed, answers.reviews, (value) =>
        value.map(answers.reviews.make)
      );
      return {
        ok: true,
        pull: {
          ...answers.pull.make(body),
          additions: body.additions,
          deletions: body.deletions,
          changedFiles: body.changed_files,
          reviews: { ...summary(reviews), complete: !hasNext(reviewed) }
        }
      } as const;
    }),
  listPullFiles: (call, input) =>
    Effect.gen(function* () {
      const { reading } = call;
      const id = repositoryOf(reading);
      const { bound, page, limit } = yield* paged(call, "listPullFiles", input);
      // The pull request says how many files it changed, so every page can say whether the
      // listing reaches them all.
      const pull = yield* decoded(
        yield* success(
          yield* reading.get(`/repositories/${id}/pulls/${input.number}`),
          "pull_request"
        ),
        answers.pull,
        (value) => value
      );
      yield* same(id, [pull.base.repo.id]);
      const answer = yield* success(
        yield* reading.get(
          `/repositories/${id}/pulls/${input.number}/files?${query({ per_page: limit, page })}`
        ),
        "pull_request"
      );
      const files = yield* decoded(answer, answers.files, (value) => value.map(answers.files.make));
      const reachable = Math.min(pull.changed_files, FILES_CAP);
      return {
        ok: true,
        files,
        cursor:
          files.length === limit && page * limit < reachable ? cursorFor(bound, page + 1) : null,
        complete: pull.changed_files <= FILES_CAP
      } as const;
    }),
  listPullReviews: ({ reading }, input) =>
    Effect.gen(function* () {
      const id = repositoryOf(reading);
      const answer = yield* success(
        yield* reading.get(
          `/repositories/${id}/pulls/${input.number}/reviews?${query({ per_page: ITEMS })}`
        ),
        "pull_request"
      );
      const reviews = yield* decoded(answer, answers.reviews, (value) =>
        value.map(answers.reviews.make)
      );
      return { ok: true, reviews, complete: !hasNext(answer) } as const;
    })
};

/** Each result through its own wire schema, so nothing outside it leaves the host. */
const outputs: {
  readonly [K in GithubRead]: (value: Outputs[K]) => Effect.Effect<Json, Schema.SchemaError>;
} = {
  listRepos: Schema.encodeEffect(githubReads.listRepos.output),
  getRepo: Schema.encodeEffect(githubReads.getRepo.output),
  listWorkflows: Schema.encodeEffect(githubReads.listWorkflows.output),
  listRuns: Schema.encodeEffect(githubReads.listRuns.output),
  getRun: Schema.encodeEffect(githubReads.getRun.output),
  listJobs: Schema.encodeEffect(githubReads.listJobs.output),
  getJobLog: Schema.encodeEffect(githubReads.getJobLog.output),
  listChecks: Schema.encodeEffect(githubReads.listChecks.output),
  listPulls: Schema.encodeEffect(githubReads.listPulls.output),
  getPull: Schema.encodeEffect(githubReads.getPull.output),
  listPullFiles: Schema.encodeEffect(githubReads.listPullFiles.output),
  listPullReviews: Schema.encodeEffect(githubReads.listPullReviews.output)
};
const result = <K extends GithubRead>(name: K, value: Outputs[K]) =>
  outputs[name](value).pipe(
    Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })),
    Effect.flatMap((encoded) =>
      encoder.encode(encodeJson(encoded)).byteLength > MAX_RESULT
        ? Effect.fail(
            new Runtime.TooLarge({ maxBytes: MAX_RESULT, limitId: "runtime.result.bytes" })
          )
        : Effect.succeed(encoded)
    )
  );

const isRepoName = Schema.is(GithubRepoName);
/** The array a read answers rows in, if it answers any. */
const rowsOf: { readonly [K in GithubRead]: string | null } = {
  listRepos: "repositories",
  getRepo: null,
  listWorkflows: "workflows",
  listRuns: "runs",
  getRun: null,
  listJobs: "jobs",
  getJobLog: null,
  listChecks: "checks",
  listPulls: "pulls",
  getPull: null,
  listPullFiles: "files",
  listPullReviews: "reviews"
};
/**
 * How a call reads in recent calls: the repository it named and how many rows came back, or one
 * for a read of one thing. Never a filter, an id, a branch, code or a log. It runs on arguments
 * not yet checked, so it keeps only a name shaped like a repository's.
 */

type Stored = Extract<ConnectionStore.Connection, { readonly integration: "github" }>;
type RowFailure = typeof Errors.Type | Access.ReachError | Runtime.RuntimeError;
interface Sender {
  readonly read: <A, E>(
    repository: string | null,
    body: (reading: Access.Reading) => Effect.Effect<A, E | Access.TokenRefused>
  ) => Effect.Effect<A, Exclude<E, Access.TokenRefused> | Access.ReachError | Runtime.RuntimeError>;
}
const recent = (name: GithubRead): Call.Recent => ({
  parts: (args) => [
    Predicate.isObject(args) && isRepoName(args.repo) ? `${args.repo}.${name}` : name
  ],
  rows: (value) => {
    const key = rowsOf[name];
    if (name === "getJobLog" || !Predicate.isObject(value)) return null;
    if (key === null) return 1;
    const rows = value[key];
    return Array.isArray(rows) ? rows.length : null;
  }
});
const isFailure = Schema.is(Errors);
const isGone = Schema.is(Connection.InstallationGone);
const isPermissionsChanged = Schema.is(Connection.PermissionsChanged);
const isRepositoryNotFound = Schema.is(Connection.RepositoryNotFound);
const project = (error: RowFailure): Runtime.RuntimeError => {
  if (isGone(error)) return new NeedsAttention({ reason: "uninstalled", account: error.account });
  if (isPermissionsChanged(error))
    return new NeedsAttention({ reason: "permissions", account: error.account });
  return isFailure(error) ? error : new Runtime.SourceUnavailable({ cause: error });
};
const row = <N extends GithubRead>(
  name: N
): Call.Row<
  Stored,
  Connection.Credentials,
  Sender,
  Inputs[N],
  RowFailure,
  Cryptography.Cryptography
> =>
  Call.read<
    Stored,
    Connection.Credentials,
    Sender,
    Inputs[N],
    RowFailure,
    Cryptography.Cryptography
  >({
    output: Schema.Json,
    run: (held, input, context) =>
      Effect.gen(function* () {
        const cryptography = yield* Cryptography.Cryptography;
        const repository = "repo" in input && typeof input.repo === "string" ? input.repo : null;
        return yield* held.session
          .read(repository, (reading) =>
            reads[name]({ reading, connectionId: held.connection.id }, input).pipe(
              Effect.provideService(Cryptography.Cryptography, cryptography)
            )
          )
          .pipe(
            Effect.catchTags({
              GithubConnectionMissing: () =>
                Effect.fail(
                  new SharedAccess.ConnectionRemoved({
                    label: githubWire.label,
                    alias: context.alias,
                    door: context.door
                  })
                ),
              GithubNotConnected: () =>
                Effect.fail(
                  new SharedAccess.ConnectionPaused({
                    label: githubWire.label,
                    alias: context.alias,
                    door: context.door
                  })
                )
            }),
            Effect.flatMap((value) => result(name, value)),
            Effect.catchIf(
              (error) => repository === null && isRepositoryNotFound(error),
              () => result("listRepos", { ok: true, repositories: [], complete: true })
            )
          );
      }),
    failure: project,
    recent: recent(name)
  });
export const operations = {
  listRepos: row("listRepos"),
  getRepo: row("getRepo"),
  listWorkflows: row("listWorkflows"),
  listRuns: row("listRuns"),
  getRun: row("getRun"),
  listJobs: row("listJobs"),
  getJobLog: row("getJobLog"),
  listChecks: row("listChecks"),
  listPulls: row("listPulls"),
  getPull: row("getPull"),
  listPullFiles: row("listPullFiles"),
  listPullReviews: row("listPullReviews")
};
/** One slot per installation, beside GitHub's slots for the whole host. */
const slot = Call.slotted<
  Stored,
  Connection.Credentials,
  Sender,
  Source.Busy | Source.Timeout,
  Access.Access
>(
  (display) => String(display.installationId),
  Effect.map(Access.Access, (access) => ({
    withSlot: access.withSlot,
    session: (held) => ({ read: (repository, body) => access.read(held, repository, body) })
  }))
);
export const callDefinition: Call.Integration<
  typeof githubWire,
  Stored,
  Connection.Credentials,
  Sender,
  RowFailure,
  Cryptography.Cryptography,
  Access.Access,
  GithubSnapshot
> = {
  wire: githubWire,
  operations,
  target: (display) => String(display.installationId),
  place: slot.place,
  parseCredentials: (secret) =>
    Connection.parseCredentials(secret).pipe(
      Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
    ),
  // An installation's cooldown refuses a call before it waits, and again once it is admitted:
  // after the caller and connection checks, so a call whose connection changed meanwhile hears
  // that instead, and before anything is sent.
  hold: (first, deadline, admit, use) =>
    Effect.gen(function* () {
      const access = yield* Access.Access;
      const cooled = (connection: Stored) =>
        access
          .cooling(connection.display.installationId)
          .pipe(
            Effect.catchTag("GithubStorageFailed", (cause) =>
              Effect.fail(new Runtime.SourceUnavailable({ cause }))
            )
          );
      yield* cooled(first);
      return yield* slot.hold(first, deadline, admit, (held) =>
        cooled(held.connection).pipe(Effect.andThen(use(held)))
      );
    })
};
export const devReads = Call.devReads(callDefinition);
export const makeHandlers = Effect.gen(function* () {
  const access = yield* Access.Access;
  const connections = yield* ConnectionStore.ConnectionStore;
  const cryptography = yield* Cryptography.Cryptography;
  return Call.handlers(
    callDefinition,
    (effect) =>
      effect.pipe(
        Effect.provideService(Access.Access, access),
        Effect.provideService(ConnectionStore.ConnectionStore, connections),
        Effect.provideService(Cryptography.Cryptography, cryptography)
      ),
    () => new ConnectionNotDeclared({})
  );
});
