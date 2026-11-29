import { integrationWire, wireRuntimeOperations } from "./integrationWire.js";
/**
 * GitHub: a connection's repositories, read through twelve fixed operations Patchy writes. Patch
 * code names a repository by its name in the connection and plain filters, never a path, a query
 * string, GraphQL or a search: Patchy builds every request from these arguments, addresses the
 * repository by its numeric id, and decodes only the fields each record keeps. Nothing can be
 * written.
 *
 * Every list answers `complete`: whether everything that matches is in it, or, for a list with a
 * cursor, reached by following the cursor to its end.
 */
import * as Schema from "effect/Schema";
import { DefinitionName } from "./schemas.js";

/** A repository by its name in the connection, case-insensitive as GitHub's are. */
export const GithubRepoName = Schema.String.check(
  Schema.isBetweenLength(1, 100),
  Schema.isPattern(/^[A-Za-z0-9._-]+$/)
);
/** A branch or tag name, as git allows them: no spaces, controls or `~^:?*[\`, no `..`. */
export const GithubRefName = Schema.String.check(
  Schema.isBetweenLength(1, 255),
  Schema.isPattern(/^[^\0- \x7F~^:?*[\\]+$/),
  Schema.makeFilter(
    (ref) =>
      (!ref.includes("..") && !ref.startsWith("/") && !ref.endsWith("/")) ||
      "A ref has no `..` and doesn't start or end with `/`."
  )
);
/** A commit's full SHA. */
export const GithubSha = Schema.String.check(
  Schema.isPattern(/^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$/)
);
/** A run's, job's or workflow's numeric id, as GitHub gives it. */
export const GithubId = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
);
const PullNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }));
/** Patchy's cursor for the next page, passed back as it came. */
const Cursor = Schema.String.check(Schema.isBetweenLength(1, 1024));
/** 1–100 a page; 30 when left out. */
const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));

/** A day, `YYYY-MM-DD`, or a full ISO time with its offset. */
export const GithubTime = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/),
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) || "Not a day or time.")
);
/** Runs created within a span: on or after `from`, on or before `to`, either left open. */
export const GithubCreated = Schema.Struct({
  from: Schema.optionalKey(GithubTime),
  to: Schema.optionalKey(GithubTime)
});

/** The run statuses and conclusions `runs.list` filters by, as GitHub names them. */
export const githubRunStatuses = [
  "queued",
  "in_progress",
  "completed",
  "requested",
  "waiting",
  "pending",
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out"
] as const;

// ---------- what reads answer: Patchy's own trimmed records ----------

/** A GitHub account as a record names it: its login and numeric id, which never changes. */
export const GithubUser = Schema.Struct({ login: Schema.String, id: Schema.Int });
export type GithubUser = typeof GithubUser.Type;

const Time = Schema.String;
const OrNull = <S extends Schema.Top>(schema: S) => Schema.NullOr(schema);

export const GithubRepo = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  /** `owner/name`. */
  fullName: Schema.String,
  url: Schema.String,
  description: OrNull(Schema.String),
  private: Schema.Boolean,
  archived: Schema.Boolean,
  defaultBranch: Schema.String,
  pushedAt: OrNull(Time)
});
export type GithubRepo = typeof GithubRepo.Type;

export const GithubWorkflow = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  /** Its file, such as `.github/workflows/ci.yml`. */
  path: Schema.String,
  /** `active`, or how it was disabled. */
  state: Schema.String,
  url: Schema.String
});
export type GithubWorkflow = typeof GithubWorkflow.Type;

export const GithubRun = Schema.Struct({
  id: Schema.Int,
  /** The run's title, as GitHub shows it: a commit's message or a pull request's title. */
  title: OrNull(Schema.String),
  number: Schema.Int,
  url: Schema.String,
  workflow: Schema.Struct({ id: Schema.Int, name: OrNull(Schema.String), path: Schema.String }),
  event: Schema.String,
  branch: OrNull(Schema.String),
  headSha: Schema.String,
  attempt: Schema.Int,
  status: OrNull(Schema.String),
  conclusion: OrNull(Schema.String),
  actor: OrNull(GithubUser),
  /** The numbers of this repository's pull requests the run is for. */
  pullRequests: Schema.Array(Schema.Int),
  createdAt: Time,
  startedAt: OrNull(Time),
  updatedAt: Time
});
export type GithubRun = typeof GithubRun.Type;

export const GithubStep = Schema.Struct({
  number: Schema.Int,
  name: Schema.String,
  status: Schema.String,
  conclusion: OrNull(Schema.String),
  startedAt: OrNull(Time),
  completedAt: OrNull(Time)
});
export const GithubJob = Schema.Struct({
  id: Schema.Int,
  runId: Schema.Int,
  attempt: Schema.Int,
  name: Schema.String,
  url: OrNull(Schema.String),
  status: Schema.String,
  conclusion: OrNull(Schema.String),
  startedAt: OrNull(Time),
  completedAt: OrNull(Time),
  steps: Schema.Array(GithubStep)
});
export type GithubJob = typeof GithubJob.Type;

export const GithubCheck = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  status: Schema.String,
  conclusion: OrNull(Schema.String),
  startedAt: OrNull(Time),
  completedAt: OrNull(Time),
  url: OrNull(Schema.String),
  /** The App that reported it, by slug, such as `github-actions`. */
  app: OrNull(Schema.String)
});
export type GithubCheck = typeof GithubCheck.Type;

export const GithubPull = Schema.Struct({
  number: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  /** Null when the account that opened it is gone. */
  author: OrNull(GithubUser),
  draft: Schema.Boolean,
  state: Schema.Literals(["open", "closed"]),
  merged: Schema.Boolean,
  mergedAt: OrNull(Time),
  /** Label names. */
  labels: Schema.Array(Schema.String),
  /** Logins of the people asked to review who haven't yet. */
  requestedReviewers: Schema.Array(Schema.String),
  /** Slugs of the teams asked to review. */
  requestedTeams: Schema.Array(Schema.String),
  base: Schema.Struct({ branch: Schema.String }),
  head: Schema.Struct({
    branch: Schema.String,
    sha: Schema.String,
    /** The repository the branch is on, `owner/name`, a fork's too; null once it's gone. */
    repository: OrNull(Schema.Struct({ id: Schema.Int, fullName: Schema.String }))
  }),
  createdAt: Time,
  updatedAt: Time,
  closedAt: OrNull(Time)
});
export type GithubPull = typeof GithubPull.Type;

/**
 * Patchy's count over a pull request's reviews, not GitHub's merge rule: each reviewer's latest
 * review that is an approval or a request for changes and isn't dismissed, over at most
 * `github.list.items` reviews, `complete` false past that.
 */
export const GithubReviewSummary = Schema.Struct({
  approved: Schema.Int,
  changesRequested: Schema.Int,
  complete: Schema.Boolean
});
export const GithubPullDetail = Schema.Struct({
  ...GithubPull.fields,
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
  reviews: GithubReviewSummary
});
export type GithubPullDetail = typeof GithubPullDetail.Type;

export const GithubFile = Schema.Struct({
  filename: Schema.String,
  /** `added`, `removed`, `modified`, `renamed`, `copied`, `changed` or `unchanged`. */
  status: Schema.String,
  additions: Schema.Int,
  deletions: Schema.Int,
  changes: Schema.Int,
  /** The diff's hunks; null when GitHub sends none, as for a binary or very large file. */
  patch: OrNull(Schema.String),
  /** The name before a rename. */
  previousFilename: OrNull(Schema.String)
});
export type GithubFile = typeof GithubFile.Type;

export const GithubReview = Schema.Struct({
  id: Schema.Int,
  author: OrNull(GithubUser),
  state: Schema.Literals(["approved", "changes_requested", "commented", "dismissed", "pending"]),
  submittedAt: OrNull(Time),
  commitId: OrNull(Schema.String),
  url: Schema.String
});
export type GithubReview = typeof GithubReview.Type;

const ok = Schema.Literal(true);
/** Whether everything that matches is here, or reached by following `cursor`. */
const complete = Schema.Boolean;
/** Pass back as `cursor` for the next page of the same call; `null` on the last. */
const next = Schema.NullOr(Schema.String);
const repo = { repo: GithubRepoName };
const paging = { limit: Schema.optionalKey(Limit), cursor: Schema.optionalKey(Cursor) };

/** Each operation's arguments, without the alias, and its result. */
const listReposInput = Schema.Record(Schema.String, Schema.Never);
const getRepoInput = Schema.Struct(repo);
const listWorkflowsInput = Schema.Struct(repo);
const listRunsInput = Schema.Struct({
  ...repo,
  branch: Schema.optionalKey(GithubRefName),
  sha: Schema.optionalKey(GithubSha),
  /** A workflow by its id or its file's name, such as `ci.yml`. */
  workflow: Schema.optionalKey(
    Schema.Union([
      GithubId,
      Schema.String.check(Schema.isMaxLength(255), Schema.isPattern(/^[A-Za-z0-9._-]+\.ya?ml$/))
    ])
  ),
  event: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z_]{1,64}$/))),
  status: Schema.optionalKey(Schema.Literals(githubRunStatuses)),
  created: Schema.optionalKey(GithubCreated),
  ...paging
});
const getRunInput = Schema.Struct({ ...repo, runId: GithubId });
const listJobsInput = Schema.Struct({ ...repo, runId: GithubId });
const getJobLogInput = Schema.Struct({ ...repo, jobId: GithubId });
const listChecksInput = Schema.Struct({ ...repo, ref: GithubRefName });
const listPullsInput = Schema.Struct({
  ...repo,
  /** `open` when left out. */
  state: Schema.optionalKey(Schema.Literals(["open", "closed", "all"])),
  /** The branch they merge into. */
  base: Schema.optionalKey(GithubRefName),
  /** The branch they merge from: `branch` on the connection's account, or `owner:branch`. */
  head: Schema.optionalKey(
    Schema.String.check(
      Schema.isBetweenLength(1, 356),
      Schema.isPattern(/^(?:[A-Za-z0-9-]{1,100}:)?[^\0- \x7F~^:?*[\\]+$/)
    )
  ),
  /** Newest created first when left out. */
  orderBy: Schema.optionalKey(
    Schema.Struct({
      field: Schema.Literals(["created", "updated", "popularity", "long-running"]),
      direction: Schema.optionalKey(Schema.Literals(["asc", "desc"]))
    })
  ),
  ...paging
});
const getPullInput = Schema.Struct({ ...repo, number: PullNumber });
const listPullFilesInput = Schema.Struct({ ...repo, number: PullNumber, ...paging });
const listPullReviewsInput = Schema.Struct({ ...repo, number: PullNumber });

/** An operation's arguments on a declared connection: its alias beside the input. */
const withAlias = <F extends Schema.Struct.Fields>(input: Schema.Struct<F>) =>
  Schema.Struct({ connection: DefinitionName, ...input.fields });
export const githubWire = integrationWire({
  name: "github",
  label: "GitHub",
  operations: {
    listRepos: {
      op: "github.listRepos",
      access: "read",
      input: listReposInput,
      guest: Schema.Struct({ connection: DefinitionName }),
      output: Schema.Struct({ ok, repositories: Schema.Array(GithubRepo), complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    getRepo: {
      op: "github.getRepo",
      access: "read",
      input: getRepoInput,
      guest: withAlias(getRepoInput),
      output: Schema.Struct({ ok, repository: GithubRepo }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    listWorkflows: {
      op: "github.listWorkflows",
      access: "read",
      input: listWorkflowsInput,
      guest: withAlias(listWorkflowsInput),
      output: Schema.Struct({ ok, workflows: Schema.Array(GithubWorkflow), complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    listRuns: {
      op: "github.listRuns",
      access: "read",
      input: listRunsInput,
      guest: withAlias(listRunsInput),
      output: Schema.Struct({ ok, runs: Schema.Array(GithubRun), cursor: next, complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    getRun: {
      op: "github.getRun",
      access: "read",
      input: getRunInput,
      guest: withAlias(getRunInput),
      output: Schema.Struct({ ok, run: GithubRun }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    listJobs: {
      op: "github.listJobs",
      access: "read",
      input: listJobsInput,
      guest: withAlias(listJobsInput),
      output: Schema.Struct({ ok, jobs: Schema.Array(GithubJob), complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    getJobLog: {
      op: "github.getJobLog",
      access: "read",
      input: getJobLogInput,
      guest: withAlias(getJobLogInput),
      output: Schema.Struct({
        ok,
        text: Schema.String,
        truncated: Schema.Boolean,
        size: Schema.Int
      }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    listChecks: {
      op: "github.listChecks",
      access: "read",
      input: listChecksInput,
      guest: withAlias(listChecksInput),
      output: Schema.Struct({ ok, checks: Schema.Array(GithubCheck), complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    listPulls: {
      op: "github.listPulls",
      access: "read",
      input: listPullsInput,
      guest: withAlias(listPullsInput),
      output: Schema.Struct({ ok, pulls: Schema.Array(GithubPull), cursor: next, complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    getPull: {
      op: "github.getPull",
      access: "read",
      input: getPullInput,
      guest: withAlias(getPullInput),
      output: Schema.Struct({ ok, pull: GithubPullDetail }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    listPullFiles: {
      op: "github.listPullFiles",
      access: "read",
      input: listPullFilesInput,
      guest: withAlias(listPullFilesInput),
      output: Schema.Struct({ ok, files: Schema.Array(GithubFile), cursor: next, complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    },
    listPullReviews: {
      op: "github.listPullReviews",
      access: "read",
      input: listPullReviewsInput,
      guest: withAlias(listPullReviewsInput),
      output: Schema.Struct({ ok, reviews: Schema.Array(GithubReview), complete }),
      argsLimitId: "runtime.github.bytes",
      liveDev: true
    }
  }
});
export const githubReads = githubWire.operations;
export type GithubRead = keyof typeof githubReads;
export const GithubListRepos = githubReads.listRepos.guest;
export const GithubGetRepo = githubReads.getRepo.guest;
export const GithubListWorkflows = githubReads.listWorkflows.guest;
export const GithubListRuns = githubReads.listRuns.guest;
export const GithubGetRun = githubReads.getRun.guest;
export const GithubListJobs = githubReads.listJobs.guest;
export const GithubGetJobLog = githubReads.getJobLog.guest;
export const GithubListChecks = githubReads.listChecks.guest;
export const GithubListPulls = githubReads.listPulls.guest;
export const GithubGetPull = githubReads.getPull.guest;
export const GithubListPullFiles = githubReads.listPullFiles.guest;
export const GithubListPullReviews = githubReads.listPullReviews.guest;
export const githubOperations = wireRuntimeOperations(githubWire.operations);
export type GithubOperation = keyof typeof githubOperations;
