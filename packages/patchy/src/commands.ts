import { integrationNames } from "./integrations.generated.js";
/**
 * Each command handler yields what it needs — the resolved
 * `Instance`, the `State` dir, the derived client — and fails only with a
 * `CliError`, so the contract in `Output` is the whole of what an agent sees.
 * User-facing copy calls a token a publishing key.
 */
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Prompt from "effect/cli/Prompt";
import {
  type CliCommand,
  PatchName,
  Identity,
  Deleted,
  Retired,
  Restored,
  RolledBack,
  Described,
  LOG_PAGE_DEFAULT,
  LOG_PAGE_MAX,
  PatchLog,
  ForceRequest,
  RollbackRequest,
  DescriptionRequest,
  Shared,
  ShareRequest,
  SharingScope,
  PatchAudience,
  type ReportedAudience,
  AudienceOptions,
  GuestRemoved,
  GuestRequest,
  GuestShared,
  PatchGuest,
  PatchGuests,
  PublishMetadata,
  PublishRequest,
  PersonalBrainLookup,
  repoLimits,
  CompanyLook,
  LookNote,
  LookPublished,
  LookPublishRequest,
  LookRestored,
  LookRestoreRequest,
  type LookRestore,
  type Manifest,
  agentToolEntries,
  agentToolKind,
  type LookRevision,
  FileRequest,
  LinkRequest,
  PatchId,
  RequestLinked,
  RequestUnlinked,
  SendFeedback,
  FeedbackSent,
  SubmissionId,
  type SubmissionKind,
  Submissions,
  Withdrawn
} from "@patchy/api";
import { Cryptography, documentTitle } from "@patchy/core";
import { checkLook, type LookFiles } from "@patchy/core/look";
import * as Api from "./Api.js";
import { checkBundle } from "./bundleCheck.js";
import { htmlNavigationWarnings } from "./pageNavigation.js";
import {
  bodyCutOff,
  type CliError,
  LocalError,
  RejectedError,
  UnreachableError
} from "./CliError.js";
import * as Discovery from "./Discovery.js";
import { previewPage } from "./lookPreview.js";
import * as Git from "./Git.js";
import * as Instance from "./Instance.js";
import * as Login from "./Login.js";
import * as Output from "./Output.js";
import * as State from "./State.js";
import * as PersonalBrainImport from "./personalBrainImport.js";
import { PERSONAL_BRAIN_PURPOSE } from "./personalBrainTemplate.js";
import { RELEASE, MANIFEST_VERSION } from "./release.js";
import { requireCurrentCli } from "./ReleaseCheck.js";
import * as Project from "./Project.js";
import * as Setup from "./Setup.js";
import { checkRepoToolchain, prepareRepoPublish } from "./repoBuild.js";
import * as RepoSnapshot from "./repoSnapshot.js";
import { publishLookStamp, sentence } from "./lookNotices.js";
import * as Dev from "./devLifecycle.js";
import * as Logs from "./logs.js";
import {
  feedbackText,
  filedDocument,
  filedLines,
  kindNouns,
  linkedLines,
  listLines,
  outOfBounds,
  pastBound,
  requestText,
  type TextField,
  whyText
} from "./submissions.js";

/** The working directory the entrypoint started in; where the dev-env walk begins. */
export class Cwd extends Context.Service<Cwd, string>()("patchy/commands/Cwd") {}

/** The instance and the state dir, resolved once per command from the working directory. */
const local = Layer.provideMerge(
  Layer.unwrap(Effect.map(Cwd, (cwd) => Instance.layer(cwd))),
  State.layer
);

/** Every handler runs under the output contract with `Instance` and `State` resolved. */
const run = <A, R>(handler: Effect.Effect<A, CliError, R>) =>
  Output.contract(handler).pipe(Effect.provide(local));

/** Only repo commands read patchy.json; file-mode publish keeps its independent target. */
const runProject = <A, R>(handler: Effect.Effect<A, CliError, R>) =>
  Output.contract(
    handler.pipe(
      Effect.provide(
        Layer.provideMerge(
          Layer.unwrap(Effect.map(Cwd, (cwd) => Instance.layer(cwd, true))),
          State.layer
        )
      )
    )
  );

const encodeIdentity = Schema.encodeSync(Identity);
const encodeDeleted = Schema.encodeSync(Deleted);
const encodePatchLog = Schema.encodeSync(PatchLog);
const encodeShared = Schema.encodeSync(Shared);
const encodeGuestShared = Schema.encodeSync(GuestShared);
const encodeGuestRemoved = Schema.encodeSync(GuestRemoved);
const encodePatchGuests = Schema.encodeSync(PatchGuests);
const encodeRetired = Schema.encodeSync(Retired);
const encodeRestored = Schema.encodeSync(Restored);
const encodeRolledBack = Schema.encodeSync(RolledBack);
const encodeDescribed = Schema.encodeSync(Described);
const encodeCompanyLook = Schema.encodeSync(CompanyLook);
const encodeLookPublished = Schema.encodeSync(LookPublished);
const encodeLookRestored = Schema.encodeSync(LookRestored);
const decodeLookNote = Schema.decodeUnknownEffect(LookNote);
const decodePublishName = Schema.decodeUnknownEffect(PatchName);
/** A guest in one line: "Jo Rivera (jo@pine.example), Pine Studio". */
const guestLine = (guest: PatchGuest) => `${guest.name} (${guest.email}), ${guest.company.name}`;
const scopeLines = {
  company: "Scope: company (signed-in colleagues in your company)",
  public: "Scope: public (anyone with the link)",
  personal: "Scope: personal (only you and agents authorized as you)"
} satisfies Record<typeof SharingScope.Type, string>;
/**
 * Who can open a patch, from the audience a response reports, or from its scope when the
 * instance answered without one.
 */
const audienceLine = (audience: ReportedAudience | undefined, scope: typeof SharingScope.Type) =>
  audience?.kind === "teams"
    ? `Scope: teams ${audience.teams.map((team) => team.name).join(", ")} (signed-in members of these teams)`
    : scopeLines[scope];
/** A JSON document with its `audience` first, so an agent reads who can open it before `scope`. */
const audienceFirst = (document: unknown): unknown => {
  if (!Predicate.isObject(document) || !("audience" in document)) return document;
  const { audience, ...rest } = document;
  return { audience, ...rest };
};

/** Who can open a patch, as `--share` and `share`'s scope argument name it. */
const audienceKinds = ["company", "public", "teams"] as const;
const shareFlag = Flag.Literals("share", audienceKinds).pipe(
  Flag.withDescription(
    "Who can open the patch: your company, anyone with the link, or the teams named by --team"
  ),
  Flag.optional
);
const teamFlag = Flag.String("team").pipe(
  Flag.withDescription(
    "A team that can open it, by name or id; repeat for each, with --share teams"
  ),
  Flag.atLeast(0),
  Flag.withDefault([])
);
/**
 * The audience `--share` and `--team` ask for, team names resolved to ids through the instance,
 * or none when neither is given, which keeps an update's audience.
 */
const chosenAudience = Effect.fn("chosenAudience")(function* (
  token: Redacted.Redacted,
  kind: Option.Option<(typeof audienceKinds)[number]>,
  teams: ReadonlyArray<string>
) {
  const asked = Option.getOrElse(kind, () => (teams.length > 0 ? "teams" : undefined));
  if (asked === undefined) return undefined;
  if (asked !== "teams") {
    if (teams.length > 0)
      return yield* new LocalError({ message: `--team goes with --share teams, not ${asked}.` });
    return { kind: asked } satisfies PatchAudience;
  }
  if (teams.length === 0)
    return yield* new LocalError({ message: "Name at least one team with --team." });
  const client = yield* Api.client(token);
  const known = (yield* client
    .audienceOptions()
    .pipe(Effect.catch((error) => refused(error, "Could not read the company's teams.")))).teams;
  const teamIds: string[] = [];
  for (const named of teams) {
    const team =
      known.find((candidate) => candidate.id === named) ??
      known.find((candidate) => candidate.name.toLowerCase() === named.trim().toLowerCase());
    if (team === undefined)
      return yield* new LocalError({
        message: `No team is named ${named}. Run patchy audiences to list them.`
      });
    teamIds.push(team.id);
  }
  return { kind: "teams", teamIds } satisfies PatchAudience;
});

/** Wire literal of the 401 (`Unauthorized` in `@patchy/api`); the hint below keys on it. */
const UNAUTHORIZED = "Missing or invalid API token.";

/**
 * Appended to a 401/403 from the default instance only — the local server this
 * repo runs. A rejected request means the key that was sent is bad.
 */
const defaultHostHint = (apiUrl: string) =>
  apiUrl === Instance.DEFAULT_API_URL
    ? `\nThe publishing key sent to ${apiUrl} was not accepted. Save a working one with: patchy auth set --api-url ${apiUrl}\nTo publish to an instance somewhere else, point the CLI at it with --api-url or PATCHY_API_URL.`
    : "";

/** A refusal of a protected route, with the hint when the key itself was refused. */
const refused = (error: Api.ClientFailure, fallback: string) =>
  Effect.gen(function* () {
    const { apiUrl } = yield* Instance.Instance;
    if (
      Api.isRefusal(error) &&
      (error.status === 401 || (error.status === undefined && error.error === UNAUTHORIZED))
    ) {
      return yield* new RejectedError({
        refusal: {
          ok: false,
          error: `${error.error}${defaultHostHint(apiUrl)}`,
          ...(error.code === undefined ? {} : { code: error.code })
        },
        cause: error
      });
    }
    return yield* Api.classify(error, fallback);
  });

/** Credential precedence: environment, stored key, then the worktree's seed. */
const configuredCredential = Effect.gen(function* () {
  const env = yield* Instance.optionalSecret("PATCHY_API_TOKEN");
  if (Option.isSome(env)) return Option.some({ token: env.value, source: null });
  const instance = yield* Instance.Instance;
  const state = yield* State.State;
  const stored = yield* state.readCredential(instance.apiUrl);
  if (Option.isSome(stored)) {
    return Option.some({
      token: Redacted.make(stored.value.token),
      source: stored.value.source ?? null
    });
  }
  return Option.map(instance.token, (token) => ({ token, source: null }));
});

/** Protected commands fail locally before making a request without a key. */
const requiredToken = Effect.fn("requiredToken")(function* () {
  const credential = yield* configuredCredential;
  if (Option.isSome(credential)) return credential.value.token;
  const { apiUrl } = yield* Instance.Instance;
  return yield* new LocalError({
    message: `No publishing key is stored for ${apiUrl}.\nRun: patchy login`
  });
});

const readHtml = Effect.fn("readHtml")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(file);
  if (!(yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new LocalError({ message: `File does not exist: ${resolved}` });
  }
  const html = yield* fs
    .readFileString(resolved)
    .pipe(
      Effect.mapError((cause) => new LocalError({ message: `Could not read ${resolved}.`, cause }))
    );
  return { resolved, html };
});

/**
 * A single file publishes as a tier 1 page, script and all, so it passes the check a repo's built
 * page does. Its warnings are what publish would say about it.
 */
const checkedPage = Effect.fn("checkedPage")(function* (html: string) {
  if (html.trim() === "") return yield* new LocalError({ message: "HTML document is empty." });
  yield* checkBundle(html);
  return [
    ...(documentTitle(html) === null
      ? ["No <title> found; Patchy Cloud will use a generic title."]
      : []),
    ...htmlNavigationWarnings(html)
  ];
});

// --- auth set ---------------------------------------------------------------

const parseApiToken = (input: string, fromStdin: boolean) =>
  Effect.gen(function* () {
    const token = fromStdin ? input.replace(/\r?\n$/, "") : input;
    if (/[\r\n]/.test(token)) {
      return yield* new LocalError({ message: "API token must be provided as a single line." });
    }
    if (!token.trim()) return yield* new LocalError({ message: "API token cannot be empty." });
    if (token !== token.trim()) {
      return yield* new LocalError({ message: "API token cannot begin or end with whitespace." });
    }
    return Redacted.make(token);
  });

/**
 * The hidden prompt. Effect's terminal owns raw mode, so interruption restores
 * it by construction; Ctrl-C and end of input are `QuitError`, rendered as
 * interruption — exit 130, like any other signal.
 */
const promptForToken = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  if (!(yield* stdio.stdinIsTerminal)) {
    return yield* new LocalError({
      message:
        "Interactive token entry requires a terminal. For automation, pipe the token to patchy auth set --token-stdin."
    });
  }
  return yield* Prompt.run(Prompt.Password({ message: "Patchy Cloud API token" })).pipe(
    Effect.catchTags({ QuitError: () => Effect.interrupt })
  );
});

const readStdin = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) {
    return yield* new LocalError({
      message:
        "--token-stdin requires redirected input. Run patchy auth set to use the hidden interactive prompt."
    });
  }
  return yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.mapError((cause) => new LocalError({ message: "Could not read the API token.", cause }))
  );
});

const authSet = Command.make(
  "set",
  {
    tokenStdin: Flag.Boolean("token-stdin").pipe(
      Flag.withDescription("Read the Patchy Cloud API token from stdin"),
      Flag.withDefault(false)
    )
  },
  ({ tokenStdin }) =>
    run(
      Effect.gen(function* () {
        const token = tokenStdin
          ? yield* Effect.flatMap(readStdin, (input) => parseApiToken(input, true))
          : yield* promptForToken;
        const { apiUrl } = yield* Instance.Instance;
        const state = yield* State.State;
        if (Option.isSome(yield* Instance.ApiUrlFlag)) yield* state.saveConfigUrl(apiUrl);
        yield* state.saveCredential(apiUrl, token, { source: "auth-set" });
        yield* Output.report({ ok: true, instanceUrl: apiUrl }, [
          `Patchy Cloud credentials saved for ${apiUrl}.`
        ]);
      })
    )
).pipe(
  Command.withDescription(
    "Save an API token for the resolved instance; with --api-url, also save that instance."
  )
);

const auth = Command.make("auth").pipe(
  Command.withDescription("Manage CLI authentication."),
  Command.withSubcommands([authSet])
);

const login = Command.make(
  "login",
  {
    complete: Flag.Boolean("complete").pipe(
      Flag.withDescription("Finish the pending device login"),
      Flag.withDefault(false)
    ),
    code: Argument.String("code").pipe(
      Argument.withDescription(
        "With --complete, the code login printed; must match the pending one"
      ),
      Argument.optional
    ),
    wait: Flag.Finite("wait").pipe(
      Flag.withDescription("With --complete, seconds to poll; defaults to 60, and 0 polls once"),
      Flag.withDefault(60)
    ),
    setup: Flag.String("setup").pipe(
      Flag.withDescription(
        "The ?s= of the setup line /llms.txt printed, so the person's Final step panel follows this login"
      ),
      Flag.optional
    )
  },
  (options) => run(Login.login(options))
).pipe(
  Command.withDescription(
    "Log this machine in; relay the URL and code, then use --complete [code]."
  )
);

const logout = Command.make("logout", {}, () => run(Effect.flatMap(Cwd, Login.logout))).pipe(
  Command.withDescription("Forget this machine's publishing key, then revoke it as a courtesy.")
);

// --- whoami -----------------------------------------------------------------

const whoami = Command.make("whoami", {}, () =>
  run(
    Effect.gen(function* () {
      const token = yield* requiredToken();
      const client = yield* Api.client(token);
      const identity = yield* client
        .me()
        .pipe(Effect.catch((error) => refused(error, "Authentication failed.")));
      yield* Output.report(encodeIdentity(identity), [
        `User: ${identity.user.name} (${identity.user.email})`,
        `Company: ${identity.company.name} (${identity.company.handle})`,
        `Role: ${identity.role}`,
        `Machine: ${identity.machine.name} (${identity.machine.id})`
      ]);
    })
  )
).pipe(Command.withDescription("Check the configured Patchy Cloud credentials."));

// --- status -----------------------------------------------------------------

/**
 * Assembled from local state alone; nothing on this path may reach the
 * network. The probe never fails on state it cannot read: failing closed on a
 * corrupt credentials file protects the commands that would spend a token,
 * and those keep doing it; reporting the same condition here as "no token we
 * can vouch for" leaves the stored credential untouched.
 */
const status = Command.make("status", {}, () =>
  run(
    Effect.gen(function* () {
      const instance = yield* Instance.Instance;
      const state = yield* State.State;
      const credential = yield* configuredCredential.pipe(
        Effect.orElseSucceed(() => Option.none())
      );
      // JSON is the probe's only format, `--json` or not.
      yield* Console.log(
        Output.toJson({
          instanceUrl: instance.apiUrl,
          instanceSource: instance.source,
          hasToken: Option.isSome(credential),
          // Only a stored credential carries provenance; an environment token
          // and an entry written before `source` existed both report null.
          tokenSource: Option.getOrNull(Option.map(credential, (c) => c.source)),
          stateDir: state.dir,
          cliVersion: RELEASE
        })
      );
    })
  )
).pipe(
  Command.withDescription(
    "Report local publishing state for the resolved instance, as JSON. Never uses the network."
  )
);

// --- validate ---------------------------------------------------------------

const fileArgument = Argument.String("file").pipe(Argument.withDescription("HTML file path"));

/** `--force` accepts reported dependency impact on publication, sharing and lifecycle changes. */
const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription("Accept the reported dependant or source breakage; ask the person first"),
  Flag.withDefault(false)
);

const setup = Command.make(
  "setup",
  {
    remove: Flag.Boolean("remove").pipe(
      Flag.withDescription("Remove only the skill copy and links setup made"),
      Flag.withDefault(false)
    )
  },
  ({ remove }) =>
    Output.contract(
      remove
        ? Effect.gen(function* () {
            const { removed, warnings } = yield* Setup.unlink();
            for (const warning of warnings) yield* Output.warn(warning);
            yield* Output.report({ ok: true, removed, warnings }, [
              removed.length === 0 ? "No Patchy skill to remove." : "Removed:",
              ...removed.map((link) => `  ${link}`)
            ]);
          })
        : Effect.gen(function* () {
            const { linked, skill } = yield* Setup.link();
            yield* Output.report({ ok: true, linked, skill }, [
              "Linked the Patchy skill:",
              ...linked.map((link) => `  ${link}`),
              `Read it next: ${skill}`
            ]);
          })
    )
).pipe(
  Command.withDescription(
    "Copy the bundled Patchy skill to ~/.patchy/skills and link it into ~/.agents/skills and ~/.claude/skills, or remove them."
  )
);

const validate = Command.make("validate", { file: fileArgument }, ({ file }) =>
  run(
    Effect.gen(function* () {
      const { html } = yield* readHtml(file);
      const warnings = yield* checkedPage(html);
      yield* Output.report({ ok: true, warnings }, ["HTML passed Patchy Cloud validation."]);
      for (const warning of warnings) yield* Output.warn(`Warning: ${warning}`);
    })
  )
).pipe(
  Command.withDescription("Check that an HTML file publishes as a page, without publishing it.")
);

// --- publish ----------------------------------------------------------------

/**
 * What publish says about the agent tools in the manifest it sent, which a recovered publish
 * keeps even when today's source differs. JSON's `handlers` already lists them.
 */
const agentToolsLine = (handlers: typeof Manifest.Type.handlers, apiUrl: string) => {
  const tools = agentToolEntries(handlers);
  if (tools.length === 0) return [];
  const listed = tools.map(([name, descriptor]) => `${name} (${agentToolKind(descriptor)})`);
  return [
    `Agent tools: ${listed.join(", ")}. People's agents use these through Patchy's MCP at ${apiUrl.replace(/\/+$/, "")}/mcp.`
  ];
};

/** A replay uses only its saved request and application context, never today's file or flags. */
const sendPublish = Effect.fn("sendPublish")(function* (
  attempt: State.PendingPublish,
  token: Redacted.Redacted,
  ownerUserId: string,
  replay: boolean,
  repoRoot?: string,
  quiet = false
) {
  const warnings = attempt.warnings ?? [];
  yield* Output.rememberWarnings(warnings);
  const repo = attempt.target.mode === "repo" ? repoRoot : undefined;
  if (attempt.target.mode === "repo" && repo === undefined)
    return yield* new LocalError({
      message: "Recover this publish from the repo holding its attempt."
    });
  if (attempt.ownerUserId !== ownerUserId) {
    return yield* new LocalError({
      message:
        "The pending publish belongs to another account. Sign in to the same account that started it, then run publish again. The original attempt has been kept."
    });
  }
  const instance = yield* Instance.Instance;
  const state = yield* State.State;
  const { published, document } = yield* Api.publish(token, attempt.request, replay).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (Api.isDefinitivePublishRefusal(error, attempt.request.patchId !== undefined)) {
          yield* state.forgetPendingPublish(instance.apiUrl, attempt.request.publishKey, repo);
        }
        if (
          attempt.request.patchId !== undefined &&
          Api.isRefusal(error) &&
          error.status === 404 &&
          error.error === Api.PATCH_NOT_FOUND
        ) {
          return yield* new RejectedError({
            refusal: {
              ok: false,
              error:
                attempt.target.mode === "repo"
                  ? "Patch is unavailable for update. Remove patch from patchy.json to create a new patch."
                  : attempt.target.explicitPatch
                    ? "Patch is unavailable for update. --patch never creates a new patch."
                    : "Cached patch is unavailable for update. Use --new to create a new patch.",
              ...(error.code === undefined ? {} : { code: error.code })
            },
            cause: error
          });
        }
        return yield* refused(error, "Publish failed.");
      })
    )
  );
  // The server accepted it, so its warnings stand even if a local write below fails.
  yield* Output.rememberWarnings(published.warnings);
  // Reapply creates and updates before clearing; failed local writes remain recoverable.
  if (repo !== undefined) {
    yield* Project.recordPublish(repo, published, instance.apiUrl, published.descriptionUpdatedAt);
  } else if (attempt.target.mode === "file") {
    yield* state.cachePatch(
      instance.apiUrl,
      attempt.target.file,
      new State.CachedPatch({
        patchId: published.patchId,
        publicUrl: published.publicUrl,
        latestVersionNumber: published.versionNumber,
        updatedAt: yield* State.now
      })
    );
  }
  yield* state.forgetPendingPublish(instance.apiUrl, attempt.request.publishKey, repo);
  const allWarnings =
    warnings.length === 0 ? published.warnings : [...published.warnings, ...warnings];
  if (quiet) return { ...published, warnings: allWarnings };
  yield* Output.report(
    audienceFirst(
      warnings.length === 0 ? document : Object.assign({}, document, { warnings: allWarnings })
    ),
    [
      attempt.request.patchId !== undefined ? "Updated patch" : "Published patch",
      `URL: ${published.address}`,
      audienceLine(published.audience, published.scope),
      `Patch ID: ${published.patchId}`,
      `Tier: ${published.tier}`,
      `Version: ${published.versionNumber}`,
      ...(published.artifacts?.repo === undefined
        ? []
        : [
            `Repo: ${published.artifacts.repo.files} files, ${RepoSnapshot.formatBytes(published.artifacts.repo.bytes)}, kept with this version`
          ]),
      ...(["provisioned", "unused"] as const).flatMap((kind) =>
        Object.entries(published[kind]).map(
          ([resource, names]) =>
            `${kind === "provisioned" ? "Provisioned" : "Unused"} ${resource}: ${names.length ? names.join(", ") : "none"}.`
        )
      ),
      ...agentToolsLine(attempt.request.manifest.handlers, instance.apiUrl)
    ]
  );
  for (const warning of allWarnings) yield* Output.warn(`Warning: ${warning}`);
  return { ...published, warnings: allWarnings };
});

/** The same build, snapshot, durable key and request selection for ordinary and Brain creation. */
const prepareRepoAttempt = Effect.fn("prepareRepoAttempt")(function* (
  repo: string,
  token: Redacted.Redacted,
  ownerUserId: string,
  options: {
    readonly audience?: PatchAudience;
    readonly force?: boolean;
    readonly allowBehind?: boolean;
    readonly personalBrain?: { readonly initialTemplateVersion: number };
  }
) {
  const instance = yield* Instance.Instance;
  const state = yield* State.State;
  const cryptography = yield* Cryptography.Cryptography;
  const project = yield* Project.readRepo(repo);
  if (
    project.personalBrain !== undefined &&
    project.patch === undefined &&
    options.personalBrain === undefined
  )
    return yield* new LocalError({
      message:
        "This working copy is awaiting private Brain creation. Run patchy brain setup with this directory to complete setup."
    });
  const { manifest, html, server, snapshot, warnings } = yield* prepareRepoPublish(repo, token);
  const attempt = new State.PendingPublish({
    ownerUserId: ownerUserId,
    target: { mode: "repo" },
    warnings,
    request: new PublishRequest({
      manifest,
      html,
      ...(server === undefined ? {} : { server }),
      repo: snapshot.files,
      ...(project.patch === undefined ? {} : { patchId: project.patch }),
      // Left out, publish goes over whatever was published since this copy's version. A
      // first publish has none, and a bound repo without one was refused above.
      ...(project.version === undefined || options.allowBehind
        ? {}
        : { baseVersion: project.version }),
      ...(options.audience === undefined ? {} : { audience: options.audience }),
      ...(options.personalBrain === undefined ? {} : { personalBrain: options.personalBrain }),
      ...(options.force ? { force: true } : {}),
      publishKey: yield* cryptography.internalId("pub"),
      metadata: new PublishMetadata({
        ...(yield* Git.metadata(repo)),
        cliVersion: RELEASE,
        fileSha256: yield* cryptography.sha256(html),
        ...(yield* publishLookStamp(repo))
      })
    })
  });
  const selected = yield* state.lockPublish(instance.apiUrl, attempt, repo);
  return { selected, replay: selected.request.publishKey !== attempt.request.publishKey };
});

/**
 * What a repo publish and its dry run refuse before any work: file-mode options, and a bound repo
 * with no recorded version unless `--allow-behind`. Returns the repo's `patchy.json`.
 */
const checkRepoPublish = Effect.fn("checkRepoPublish")(function* (
  repo: string,
  options: {
    readonly name: Option.Option<string>;
    readonly patch: Option.Option<string>;
    readonly description: Option.Option<string>;
    readonly new: boolean;
    readonly allowBehind: boolean;
  }
) {
  if (Option.isSome(options.description))
    return yield* new LocalError({
      message:
        "Repo descriptions live in patchy.json. Edit its description field instead of passing --description."
    });
  if (options.new || Option.isSome(options.patch) || Option.isSome(options.name))
    return yield* new LocalError({
      message:
        "Repo publishing uses name from patchy.config.ts and patch from patchy.json. --name, --patch and --new are file-mode options."
    });
  const project = yield* Project.readRepo(repo);
  // A repo last published before patchy.json kept a version can't say what it's behind.
  if (project.patch !== undefined && project.version === undefined && !options.allowBehind)
    return yield* new LocalError({
      code: "unknown_base_version",
      message: `Unknown base version: patchy.json names patch ${project.patch} but no version, so publish can't tell whether anyone published since this copy. Pull a fresh copy into a new folder with \`patchy pull ${project.patch}\` and make the change there, or, once the person you are working for agrees to replace whatever is live, publish with --allow-behind; that publish records the version.`
    });
  return project;
});

/** What `publish --dry-run` checks, said wherever it reports. */
const dryRunScope =
  "Checks the release, TypeScript, version, description and repo snapshot without building or sending; publish still runs the build.";

/**
 * `publish --dry-run`: the refusals publish makes before it builds, in its order (the version, the
 * installed release, TypeScript, the description), then the snapshot it would keep, with
 * patchy.json measured as the description sync would leave it. It builds, sends and writes
 * nothing, and leaves a pending publish for the next real one. Each notice is remembered as
 * found, so a later refusal still carries it.
 */
const dryRunPublish = Effect.fn("dryRunPublish")(function* (
  repo: string,
  options: Parameters<typeof checkRepoPublish>[1]
) {
  const instance = yield* Instance.Instance;
  const state = yield* State.State;
  // Only looked at: reading an attempt can clear one that can't be sent again.
  const pending: ReadonlyArray<string> = (yield* state.hasPendingPublish(instance.apiUrl, repo))
    ? [
        "A publish is pending: the next `patchy publish` recovers it instead of publishing this repo as it is now."
      ]
    : [];
  yield* Output.rememberWarnings(pending);
  const token = yield* requiredToken();
  yield* checkRepoPublish(repo, options);
  yield* Output.notice(
    `Checking a publish to ${instance.apiUrl} (target came from ${Instance.describeSource(instance.source)}).`
  );
  yield* checkRepoToolchain(repo, token);
  const synced = yield* Project.previewDescriptionSync(repo, token);
  yield* Project.publishDescription(synced.description);
  const snapshot = yield* RepoSnapshot.survey(repo, synced.text);
  const warnings = [...pending, ...synced.warnings, ...snapshot.warnings];
  yield* Output.report(
    {
      ok: true,
      dryRun: true,
      note: dryRunScope,
      repo: {
        files: snapshot.files,
        bytes: snapshot.bytes,
        limits: repoLimits,
        entries: snapshot.entries
      },
      warnings
    },
    [
      `Dry run: ${dryRunScope}`,
      `Repo: ${snapshot.files} files, ${RepoSnapshot.formatBytes(snapshot.bytes)}, of the ${repoLimits.files} files and ${RepoSnapshot.formatBytes(repoLimits.bytes)} a version keeps:`,
      ...snapshot.entries.map((entry) => `  ${RepoSnapshot.formatEntry(entry)}`)
    ]
  );
  for (const warning of warnings) yield* Output.warn(`Warning: ${warning}`);
});

const encodeAudienceOptions = Schema.encodeSync(AudienceOptions);
const audiences = Command.make("audiences", {}, () =>
  run(
    Effect.gen(function* () {
      const client = yield* Api.client(yield* requiredToken());
      const choices = yield* client
        .audienceOptions()
        .pipe(Effect.catch((error) => refused(error, "Could not read audience choices.")));
      yield* Output.report(
        encodeAudienceOptions(choices),
        choices.teams.length === 0
          ? ["No teams yet. An admin creates them in Settings."]
          : choices.teams.map((team) => `${team.name}  ${team.id}`)
      );
    })
  )
).pipe(Command.withDescription("List the company's teams, for --share teams --team <name>"));

const publish = Command.make(
  "publish",
  {
    file: fileArgument.pipe(Argument.optional),
    name: Flag.String("name").pipe(
      Flag.withDescription("Set the patch's name in its company"),
      Flag.optional
    ),
    patch: Flag.String("patch").pipe(
      Flag.withDescription("Update an existing patch only; never creates a patch"),
      Flag.optional
    ),
    share: shareFlag,
    team: teamFlag,
    description: Flag.String("description").pipe(
      Flag.withDescription("Set the description when publishing an HTML file"),
      Flag.optional
    ),
    force: forceFlag,
    allowBehind: Flag.Boolean("allow-behind").pipe(
      Flag.withDescription(
        "Publish this repo over versions published since it was pulled or last published; ask the person first"
      ),
      Flag.withDefault(false)
    ),
    new: Flag.Boolean("new").pipe(
      Flag.withDescription("Always create a new patch"),
      Flag.withDefault(false)
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Check the release, TypeScript, version, description and repo snapshot without building or sending, and list what the version would keep; publish still runs the build"
      ),
      Flag.withDefault(false)
    )
  },
  (options) =>
    (Option.isNone(options.file) ? runProject : run)(
      Effect.gen(function* () {
        const instance = yield* Instance.Instance;
        const state = yield* State.State;
        const cryptography = yield* Cryptography.Cryptography;
        const cwd = yield* Cwd;
        const repo = Option.isNone(options.file) ? cwd : undefined;
        if (options.dryRun && repo === undefined)
          return yield* new LocalError({
            message:
              "--dry-run is for repo publishing; `patchy validate <file>` checks an HTML file without publishing it."
          });
        if (options.dryRun && repo !== undefined) return yield* dryRunPublish(repo, options);
        const pending = yield* state.readPendingPublish(instance.apiUrl, repo);
        const apiToken = yield* requiredToken();
        const client = yield* Api.client(apiToken);
        const identity = yield* client
          .me()
          .pipe(
            Effect.catch((error) => refused(error, "Could not verify the publishing key's owner."))
          );
        if (Option.isSome(pending)) {
          return yield* sendPublish(pending.value, apiToken, identity.user.id, true, repo);
        }
        // Sent whole, so `--share company` widens a patch open to teams; none keeps its audience.
        const audience = yield* chosenAudience(apiToken, options.share, options.team);

        if (repo !== undefined) {
          yield* checkRepoPublish(repo, options);
          yield* Output.notice(
            `Publishing to ${instance.apiUrl} (target came from ${Instance.describeSource(instance.source)}).`
          );
          const { selected, replay } = yield* prepareRepoAttempt(repo, apiToken, identity.user.id, {
            ...(audience === undefined ? {} : { audience }),
            force: options.force,
            allowBehind: options.allowBehind
          });
          return yield* sendPublish(selected, apiToken, identity.user.id, replay, repo);
        }

        if (options.allowBehind)
          return yield* new LocalError({
            message:
              "--allow-behind is for repo publishing; a file publish has no version to be behind."
          });
        if (Option.isSome(options.patch) && options.new) {
          return yield* new LocalError({ message: "--patch and --new cannot be used together." });
        }
        const description = Option.isSome(options.description)
          ? yield* Project.normalizeDescription(options.description.value, "--description")
          : undefined;
        const name = Option.isSome(options.name)
          ? yield* decodePublishName(options.name.value).pipe(
              Effect.mapError(
                (cause) =>
                  new LocalError({
                    message:
                      "--name must be 3–32 lowercase letters, digits or hyphens, with no hyphen at either end.",
                    cause
                  })
              )
            )
          : undefined;
        yield* requireCurrentCli(client);
        const path = yield* Path.Path;
        const { resolved, html } = yield* readHtml(Option.getOrThrow(options.file));
        const warnings = yield* checkedPage(html);
        yield* Output.notice(
          `Publishing to ${instance.apiUrl} (target came from ${Instance.describeSource(instance.source)}).`
        );

        const cached = yield* state.readCachedPatch(instance.apiUrl, resolved);
        const patchId = options.new
          ? null
          : Option.getOrElse(options.patch, () =>
              Option.getOrNull(Option.map(cached, (c) => c.patchId))
            );

        const attempt = new State.PendingPublish({
          ownerUserId: identity.user.id,
          target: {
            mode: "file",
            file: resolved,
            explicitPatch: Option.isSome(options.patch)
          },
          warnings,
          request: new PublishRequest({
            manifest: {
              manifestVersion: MANIFEST_VERSION,
              release: RELEASE,
              ...(name === undefined ? {} : { name }),
              tier: 1,
              tables: {},
              files: {},
              uses: {}
            },
            html,
            ...(patchId !== null ? { patchId } : {}),
            ...(audience === undefined ? {} : { audience }),
            ...(options.force ? { force: true } : {}),
            publishKey: yield* cryptography.internalId("pub"),
            metadata: new PublishMetadata({
              ...(yield* Git.metadata(path.dirname(resolved))),
              ...(description === undefined ? {} : { description }),
              filename: path.basename(resolved),
              cliVersion: RELEASE,
              fileSha256: yield* cryptography.sha256(html)
            })
          })
        });
        const selected = yield* state.lockPublish(instance.apiUrl, attempt);
        yield* sendPublish(
          selected,
          apiToken,
          identity.user.id,
          selected.request.publishKey !== attempt.request.publishKey
        );
      })
    )
).pipe(
  Command.withDescription("Publish the current patch repo, or a single self-contained HTML file.")
);

// --- patch targets ----------------------------------------------------------

/**
 * The patch to change: the one cached for the file, or the id given outright.
 * Exactly one of the two, so disagreeing targets never choose a patch silently.
 */
const patchTarget = Effect.fn("patchTarget")(function* (
  file: Option.Option<string>,
  patch: Option.Option<string>
) {
  if (Option.isSome(file) && Option.isSome(patch)) {
    return yield* new LocalError({
      message: "Pass the file the patch was published from, or --patch <patch-id>, not both."
    });
  }
  if (Option.isSome(patch)) return patch.value;
  if (Option.isNone(file)) {
    const project = yield* Project.readRepo(yield* Cwd);
    if (project.patch !== undefined) return project.patch;
    return yield* new LocalError({
      message: "This repo has not been published. Run: patchy publish"
    });
  }
  const path = yield* Path.Path;
  const { apiUrl } = yield* Instance.Instance;
  const state = yield* State.State;
  const resolved = path.resolve(file.value);
  const cached = yield* state.readCachedPatch(apiUrl, resolved);
  if (Option.isNone(cached)) {
    return yield* new LocalError({
      message:
        `No patch on ${apiUrl} was published from ${resolved}.\n` +
        "Pass --patch <patch-id> to use a patch ID."
    });
  }
  return cached.value.patchId;
});

// --- share ------------------------------------------------------------------

const isScope = Schema.is(Schema.Literals(audienceKinds));

/** What `share` was asked to do, read once from its arguments and flags, and the file it names. */
type ShareOperation = { readonly file: Option.Option<string> } & (
  | { readonly _tag: "Scope"; readonly scope: Option.Option<(typeof audienceKinds)[number]> }
  | { readonly _tag: "Add"; readonly email: string }
  | { readonly _tag: "Remove"; readonly guest: string }
  | { readonly _tag: "List" }
);

/** `share`'s arguments as the one operation they ask for, or why they don't. */
const shareOperation = (options: {
  readonly fileOrScope: Option.Option<string>;
  readonly scope: Option.Option<(typeof audienceKinds)[number]>;
  readonly share: Option.Option<(typeof audienceKinds)[number]>;
  readonly team: ReadonlyArray<string>;
  readonly add: Option.Option<string>;
  readonly remove: Option.Option<string>;
  readonly list: boolean;
}): Result.Result<ShareOperation, LocalError> => {
  const refuse = (message: string) => Result.fail(new LocalError({ message }));
  const guests = [
    ...Option.toArray(options.add).map((email) => ({ _tag: "Add", email }) as const),
    ...Option.toArray(options.remove).map((guest) => ({ _tag: "Remove", guest }) as const),
    ...(options.list ? [{ _tag: "List" } as const] : [])
  ];
  const [guest, ...others] = guests;
  if (guest !== undefined) {
    if (others.length > 0) return refuse("Pass one of --add, --remove or --list.");
    if (
      Option.isSome(options.scope) ||
      Option.isSome(options.share) ||
      options.team.length > 0 ||
      Option.exists(options.fileOrScope, isScope)
    )
      return refuse("Change who can open the patch, or its guests, not both.");
    return Result.succeed({ ...guest, file: options.fileOrScope });
  }
  if (Option.isSome(options.share) && Option.isSome(options.scope))
    return refuse("Pass --share or a positional scope, not both.");
  const named = Option.orElse(options.share, () => options.scope);
  const scope = Option.isSome(named) ? named : Option.filter(options.fileOrScope, isScope);
  // `--team` alone means the teams it names.
  if (Option.isNone(scope) && options.team.length === 0)
    return refuse(
      "Pass who can open it, company, public or teams with --team, or one of --add, --remove or --list."
    );
  return Result.succeed({
    _tag: "Scope",
    scope,
    file:
      Option.isSome(named) || (Option.isNone(scope) && options.team.length > 0)
        ? options.fileOrScope
        : Option.none()
  });
};

const share = Command.make(
  "share",
  {
    fileOrScope: Argument.String("file-or-scope").pipe(
      Argument.withDescription(
        "The published HTML file, or company|public|teams when using --patch"
      ),
      Argument.optional
    ),
    scope: Argument.Literals("scope", audienceKinds).pipe(
      Argument.withDescription("company, public or teams, after the published HTML file"),
      Argument.optional
    ),
    force: forceFlag,
    share: shareFlag,
    team: teamFlag,
    add: Flag.String("add").pipe(
      Flag.withDescription(
        "Share the patch with someone at another company, by the email they sign in to Patchy with"
      ),
      Flag.optional
    ),
    remove: Flag.String("remove").pipe(
      Flag.withDescription("Stop sharing the patch with one guest, by email or user id"),
      Flag.optional
    ),
    list: Flag.Boolean("list").pipe(
      Flag.withDescription("List the patch's guests"),
      Flag.withDefault(false)
    ),
    patch: Flag.String("patch").pipe(
      Flag.withDescription("Change sharing for this patch by ID instead of by file"),
      Flag.optional
    )
  },
  (options) => {
    const decoded = shareOperation(options);
    // Without a file or --patch, the repo's patchy.json names the patch.
    const untargeted =
      Result.isSuccess(decoded) &&
      Option.isNone(decoded.success.file) &&
      Option.isNone(options.patch);
    return (untargeted ? runProject : run)(
      Effect.gen(function* () {
        const operation = yield* Effect.fromResult(decoded);
        if (options.force && operation._tag !== "Scope")
          return yield* new LocalError({ message: "--force applies only to audience changes." });
        const patchId = yield* patchTarget(operation.file, options.patch);
        const token = yield* requiredToken();
        const client = yield* Api.client(token);
        yield* Match.valueTags(operation, {
          Scope: ({ scope }) =>
            Effect.gen(function* () {
              // Always the whole audience, so `share <file> company` widens one open to teams.
              const audience = yield* chosenAudience(token, scope, options.team);
              if (audience === undefined)
                return yield* new LocalError({ message: "Pass who can open it." });
              const shared = yield* client
                .share({
                  params: { patchId },
                  payload: new ShareRequest({
                    audience,
                    ...(options.force ? { force: true } : {})
                  })
                })
                .pipe(Effect.catch((error) => refused(error, "Sharing failed.")));
              yield* Output.report(audienceFirst(encodeShared(shared)), [
                "Changed patch sharing",
                `URL: ${shared.publicUrl}`,
                audienceLine(shared.audience, shared.scope),
                `Patch ID: ${shared.patchId}`
              ]);
              for (const warning of shared.warnings ?? [])
                yield* Output.warn(`Warning: ${warning}`);
            }),
          Add: ({ email }) =>
            client
              .addGuest({
                params: { patchId },
                query: { integrations: Api.decodable },
                payload: new GuestRequest({ email })
              })
              .pipe(
                Effect.catch((error) => refused(error, "Sharing failed.")),
                Effect.flatMap((added) =>
                  Output.report(encodeGuestShared(added), [
                    `Shared with ${guestLine(added.guest)}`,
                    `They open it as themselves at ${added.address}. Patchy sends nothing, so send them the link.`,
                    `Patch ID: ${added.patchId}`
                  ])
                )
              ),
          Remove: ({ guest }) =>
            client.removeGuest({ params: { patchId, guest } }).pipe(
              Effect.catch((error) => refused(error, "Removing the guest failed.")),
              Effect.flatMap((removed) =>
                Output.report(encodeGuestRemoved(removed), [
                  removed.removed
                    ? `Stopped sharing with ${guest}`
                    : `${guest} wasn't a guest of this patch`,
                  `Patch ID: ${removed.patchId}`
                ])
              )
            ),
          List: () =>
            client.listGuests({ params: { patchId } }).pipe(
              Effect.catch((error) => refused(error, "Listing the guests failed.")),
              Effect.flatMap((listed) =>
                Output.report(encodePatchGuests(listed), [
                  ...(listed.guests.length === 0
                    ? ["No guests"]
                    : listed.guests.map((guest) => `${guestLine(guest)} · ${guest.userId}`)),
                  `Patch ID: ${listed.patchId}`
                ])
              )
            )
        });
      })
    );
  }
).pipe(
  Command.withDescription(
    "Change who can open a patch, share [file] company|public, or its guests at other companies: share [file] --add <email>, --remove <email> or --list."
  )
);

// --- delete -----------------------------------------------------------------

/**
 * The cache forgets the patch only once the instance has said yes, so a
 * refusal leaves the local picture as it was.
 */
const del = Command.make(
  "delete",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("The HTML file the patch was published from"),
      Argument.optional
    ),
    patch: Flag.String("patch").pipe(
      Flag.withDescription("Delete this patch by ID instead of by file"),
      Flag.optional
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDescription(
        "Confirm deletion without prompting; required for agent, --json and non-terminal calls; does not imply --force"
      ),
      Flag.withDefault(false)
    ),
    force: forceFlag
  },
  (options) =>
    (Option.isNone(options.file) && Option.isNone(options.patch) ? runProject : run)(
      Effect.gen(function* () {
        const patchId = yield* patchTarget(options.file, options.patch);
        const instance = yield* Instance.Instance;
        const state = yield* State.State;
        const token = yield* requiredToken();
        if (!options.yes) {
          if ((yield* Login.notWaitingBecause) !== null)
            return yield* new LocalError({
              message:
                "Delete requires confirmation. Ask the person you are working for, then pass --yes for non-interactive use."
            });
          const confirmed = yield* Prompt.run(
            Prompt.Confirm({
              message: `Delete patch ${patchId}? It will be kept for 30 days, then reclaimed.`,
              initial: false
            })
          ).pipe(Effect.catchTags({ QuitError: () => Effect.interrupt }));
          if (!confirmed)
            return yield* new LocalError({ message: "Deletion cancelled. Nothing was done." });
        }
        yield* Output.notice(
          `Deleting from ${instance.apiUrl} (target came from ${Instance.describeSource(instance.source)}).`
        );
        const client = yield* Api.client(token);
        const deleted = yield* client
          .delete({ params: { patchId }, query: options.force ? { force: true } : {} })
          .pipe(
            Effect.catch((error) => {
              if (Api.isRefusal(error) && error.error === Api.PATCH_NOT_FOUND) {
                return new RejectedError({
                  refusal: {
                    ok: false,
                    error: `Patch ${patchId} is unavailable for deletion: it is not on ${instance.apiUrl}, or this publishing key does not own it.`,
                    ...(error.code === undefined ? {} : { code: error.code })
                  },
                  cause: error
                });
              }
              return refused(error, "Delete failed.");
            })
          );
        yield* state.forgetPatch(instance.apiUrl, patchId);
        yield* Output.report(encodeDeleted(deleted), [
          "Deleted patch",
          `Patch ID: ${patchId}`,
          `Recoverable until: ${deleted.purgeAt}`
        ]);
      })
    )
).pipe(
  Command.withDescription(
    "Delete a patch with a 30-day recovery window. Confirm with the user first."
  )
);

// --- retire, restore, rollback and describe ----------------------------------

const lifecycleTarget = {
  file: fileArgument.pipe(Argument.optional),
  patch: Flag.String("patch").pipe(
    Flag.withDescription("Name the patch by ID instead of by file or the current repo"),
    Flag.optional
  )
};

const retire = Command.make(
  "retire",
  {
    ...lifecycleTarget,
    force: forceFlag
  },
  (options) =>
    (Option.isNone(options.file) && Option.isNone(options.patch) ? runProject : run)(
      Effect.gen(function* () {
        const patchId = yield* patchTarget(options.file, options.patch);
        const client = yield* Api.client(yield* requiredToken());
        const retired = yield* client
          .retire({
            params: { patchId },
            payload: new ForceRequest(options.force ? { force: true } : {})
          })
          .pipe(Effect.catch((error) => refused(error, "Retire failed.")));
        yield* Output.report(encodeRetired(retired), [
          "Retired patch",
          `Patch ID: ${retired.patchId}`,
          `Retired at: ${retired.retiredAt}`,
          "Restore it with: patchy restore --patch " + retired.patchId
        ]);
      })
    )
).pipe(Command.withDescription("Retire a live patch, keeping its data, versions and address."));

const restore = Command.make(
  "restore",
  {
    ...lifecycleTarget,
    force: forceFlag
  },
  (options) =>
    (Option.isNone(options.file) && Option.isNone(options.patch) ? runProject : run)(
      Effect.gen(function* () {
        const patchId = yield* patchTarget(options.file, options.patch);
        const client = yield* Api.client(yield* requiredToken());
        const restored = yield* client
          .restore({
            params: { patchId },
            payload: new ForceRequest(options.force ? { force: true } : {})
          })
          .pipe(Effect.catch((error) => refused(error, "Restore failed.")));
        yield* Output.report(encodeRestored(restored), [
          "Restored patch",
          `Patch ID: ${restored.patchId}`,
          "State: live"
        ]);
      })
    )
).pipe(
  Command.withDescription(
    "Restore a retired patch or a deleted patch still in its recovery window."
  )
);

const rollback = Command.make(
  "rollback",
  {
    version: Argument.Int("n").pipe(Argument.withDescription("The retained version to serve")),
    ...lifecycleTarget
  },
  (options) =>
    (Option.isNone(options.file) && Option.isNone(options.patch) ? runProject : run)(
      Effect.gen(function* () {
        if (options.version <= 0 || !Number.isSafeInteger(options.version))
          return yield* new LocalError({
            message: "The rollback version must be a positive integer."
          });
        const patchId = yield* patchTarget(options.file, options.patch);
        const client = yield* Api.client(yield* requiredToken());
        const rolledBack = yield* client
          .rollback({
            params: { patchId },
            payload: new RollbackRequest({ versionNumber: options.version })
          })
          .pipe(Effect.catch((error) => refused(error, "Rollback failed.")));
        yield* Output.report(encodeRolledBack(rolledBack), [
          "Rolled back patch",
          `Patch ID: ${rolledBack.patchId}`,
          `Version: ${rolledBack.currentVersion}`,
          `URL: ${rolledBack.address}`,
          "Data and description are unchanged."
        ]);
      })
    )
).pipe(
  Command.withDescription("Serve a retained version of a live patch without changing its data.")
);

const describe = Command.make(
  "describe",
  {
    fileOrText: Argument.String("file-or-text").pipe(
      Argument.withDescription("The description, or the HTML file when text or --clear follows"),
      Argument.optional
    ),
    text: Argument.String("text").pipe(
      Argument.withDescription("The description, after the HTML file"),
      Argument.optional
    ),
    patch: Flag.String("patch").pipe(
      Flag.withDescription("Name the patch by ID instead of by file or the current repo"),
      Flag.optional
    ),
    clear: Flag.Boolean("clear").pipe(
      Flag.withDescription("Remove the description instead of supplying text"),
      Flag.withDefault(false)
    )
  },
  (options) => {
    const file =
      options.clear || Option.isSome(options.text) ? options.fileOrText : Option.none<string>();
    const text = options.clear
      ? options.text
      : Option.orElse(options.text, () => options.fileOrText);
    const repo = Option.isNone(file) && Option.isNone(options.patch);
    return (repo ? runProject : run)(
      Effect.gen(function* () {
        if (options.clear && Option.isSome(text))
          return yield* new LocalError({ message: "Pass description text or --clear, not both." });
        if (!options.clear && Option.isNone(text))
          return yield* new LocalError({
            message: "Pass description text, or --clear to remove it."
          });
        const description = options.clear
          ? ""
          : yield* Project.normalizeDescription(Option.getOrThrow(text));
        const patchId = yield* patchTarget(file, options.patch);
        const client = yield* Api.client(yield* requiredToken());
        const described = yield* client
          .describe({
            params: { patchId },
            payload: new DescriptionRequest({ description })
          })
          .pipe(Effect.catch((error) => refused(error, "Description change failed.")));
        if (repo)
          yield* Project.recordDescription(
            yield* Cwd,
            described,
            (yield* Instance.Instance).apiUrl
          );
        yield* Output.report(encodeDescribed(described), [
          "Changed patch description",
          `Patch ID: ${described.patchId}`,
          described.description || "(no description)"
        ]);
      })
    );
  }
).pipe(
  Command.withDescription("Change a published patch's description, or remove it with --clear.")
);

// --- logs -------------------------------------------------------------------

const logs = Command.make(
  "logs",
  {
    patch: Flag.String("patch").pipe(
      Flag.withDescription("Read this patch's log by ID instead of the current repo's"),
      Flag.optional
    ),
    failed: Flag.Boolean("failed").pipe(
      Flag.withDescription("Only calls that failed or timed out"),
      Flag.withDefault(false)
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription(
        `Entries per page, 1 to ${LOG_PAGE_MAX}; ${LOG_PAGE_DEFAULT} by default`
      ),
      Flag.optional
    ),
    before: Flag.String("before").pipe(
      Flag.withDescription("Continue from a previous page's next cursor"),
      Flag.optional
    )
  },
  (options) =>
    (Option.isNone(options.patch) ? runProject : run)(
      Effect.gen(function* () {
        const limit = Option.getOrUndefined(options.limit);
        if (limit !== undefined && (limit < 1 || limit > LOG_PAGE_MAX))
          return yield* new LocalError({
            message: `--limit must be between 1 and ${LOG_PAGE_MAX}.`
          });
        const patchId = yield* patchTarget(Option.none(), options.patch);
        const client = yield* Api.client(yield* requiredToken());
        const log = yield* client
          .log({
            params: { patchId },
            query: {
              ...(limit === undefined ? {} : { limit }),
              ...Option.match(options.before, {
                onNone: () => ({}),
                onSome: (before) => ({ before })
              }),
              ...(options.failed ? { failed: true } : {})
            }
          })
          .pipe(
            Effect.catch((error) =>
              refused(error, "Reading the log failed.").pipe(
                // The instance's own sentence: an admin can read the log, so reassignment isn't the fix.
                Effect.mapError((failure) =>
                  failure._tag === "RejectedError" && failure.refusal.code === "not_owner"
                    ? new RejectedError({
                        refusal: failure.refusal,
                        hint: failure.refusal.error,
                        cause: failure
                      })
                    : failure
                )
              )
            )
          );
        // Text is built only when it is what gets printed.
        const json = yield* Output.JsonFlag;
        yield* Output.report(
          encodePatchLog(log),
          json ? [] : Logs.render(log, { failed: options.failed, patch: options.patch })
        );
      })
    )
).pipe(
  Command.withDescription(
    "Print a page of a published patch's log, newest first: failures, ctx.log lines and the steps each call made."
  )
);

// --- requests and feedback ---------------------------------------------------

const encodeRequestLinked = Schema.encodeSync(RequestLinked);
const encodeRequestUnlinked = Schema.encodeSync(RequestUnlinked);
const encodeFeedbackSent = Schema.encodeSync(FeedbackSent);
const encodeSubmissions = Schema.encodeSync(Submissions);
const encodeWithdrawn = Schema.encodeSync(Withdrawn);
const isPatchId = Schema.is(PatchId);
const isSubmissionId = Schema.is(SubmissionId);

/** What an instance without the requests and feedback routes answers on them: its API's catch-all 404. */
const UNKNOWN_ROUTE = "Not found.";

/** Why a send got no usable answer, for its exit 3 message; refusals never get here. */
const unanswered = (error: Api.ClientFailure) => {
  if (Api.isRefusal(error) || error._tag === "SchemaError")
    return "answered with a body the CLI could not read";
  const { reason } = error;
  if (reason._tag === "TransportError") return "could not be reached, or dropped the connection";
  return "response" in reason ? `answered ${reason.response.status}` : "gave no answer";
};

/**
 * A failed call to the requests and feedback routes, from the client's whole cause. Ids are
 * checked before any call, so a 404 without a code means the instance doesn't have these routes:
 * exit 2, saying it doesn't take them yet. A refusal status whose body can't be read is no answer,
 * exit 3. A send whose answer was lost or unreadable may still have been stored: its exit 3 says
 * to read the list rather than send again, and the CLI never sends again itself. On a send, an
 * answer that isn't a refusal the CLI could read, such as an empty 403, is unreadable too: only a
 * decoded refusal says nothing was stored.
 */
const submissionFailure =
  (kind: SubmissionKind, fallback: string, send = false) =>
  (cause: Cause.Cause<Api.ClientFailure>) =>
    Effect.gen(function* () {
      const found = Cause.findError(cause);
      if (Result.isFailure(found)) return yield* Effect.failCause(found.failure);
      const error = found.success;
      const { apiUrl } = yield* Instance.Instance;
      if (Api.isRefusal(error) && error.code === undefined && error.error === UNKNOWN_ROUTE)
        return yield* new RejectedError({
          refusal: { ok: false, error: `${apiUrl} doesn't take ${kindNouns[kind]} yet.` },
          cause: error
        });
      const unreadable = Api.isUnreadableRefusal(cause);
      const undecoded =
        !Api.isRefusal(error) && error._tag === "HttpClientError" && "response" in error.reason;
      // An answer whose body stopped arriving is no answer at all, so it offers no feedback. The
      // client puts that failure first, as `Api.classify`'s callers see it.
      const cutOff = !Api.isRefusal(error) && bodyCutOff(error);
      const failure = unreadable
        ? new UnreachableError({
            instanceUrl: apiUrl,
            reason: cutOff ? "transport" : "decode",
            message: `${apiUrl} answered with a body the CLI could not read.`,
            cause: error
          })
        : yield* Effect.flip(refused(error, fallback));
      if (!send || (failure._tag !== "UnreachableError" && !undecoded)) return yield* failure;
      return yield* new UnreachableError({
        instanceUrl: apiUrl,
        // A refusal status the CLI couldn't decode is still the instance's answer.
        reason:
          failure._tag === "UnreachableError" ? failure.reason : cutOff ? "transport" : "response",
        message:
          `${apiUrl} ${unreadable ? "answered with a body the CLI could not read" : unanswered(error)}, ` +
          `so the ${kind} may have been stored anyway.\n` +
          `Run patchy ${kind} list to check before sending it again.`,
        cause: error
      });
    });

/**
 * All of stdin as `field`'s text. It must be UTF-8, and reading stops as soon as the text is past
 * the field's bound, so neither a wrong encoding nor an endless pipe gets sent or held.
 */
const readStdinText = Effect.fn("readStdinText")(function* (field: TextField) {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal)
    return yield* new LocalError({
      message: `\`-\` reads ${field.name.toLowerCase()} from stdin; pipe it in.`
    });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const decode = (bytes?: Uint8Array) =>
    Effect.try({
      try: () => (bytes === undefined ? decoder.decode() : decoder.decode(bytes, { stream: true })),
      catch: (cause) =>
        new LocalError({ message: "stdin isn't valid UTF-8. Nothing was sent.", cause })
    });
  const read = yield* stdio.stdin.pipe(
    Stream.mapError(
      (cause) =>
        new LocalError({ message: `Could not read ${field.name.toLowerCase()} from stdin.`, cause })
    ),
    Stream.scanEffect(
      () => "",
      (text, bytes) => Effect.map(decode(bytes), (part) => text + part)
    ),
    Stream.takeUntil((text) => pastBound(field, text)),
    Stream.runLast
  );
  const text = Option.getOrElse(read, () => "");
  if (pastBound(field, text))
    return yield* new LocalError({
      message: `${field.name} on stdin is longer than ${field.max.toLocaleString("en-US")} characters. Nothing was sent.`
    });
  return text + (yield* decode());
});

/** A text argument, or stdin when it is `-`, checked against the store's bounds before sending. */
const textOf = Effect.fn("textOf")(function* (value: string, field: TextField) {
  const text = value === "-" ? yield* readStdinText(field) : value;
  const refusal = outOfBounds(field, text);
  if (refusal !== undefined) return yield* new LocalError({ message: refusal });
  return text;
});

const idPrefixes = { request: "req_", feedback: "fbk_" } satisfies Record<SubmissionKind, string>;

/** One of the person's own ids, of the shape the store mints, checked before it goes in a path. */
const ownId = (kind: SubmissionKind, id: string) =>
  isSubmissionId(id) && id.startsWith(idPrefixes[kind])
    ? Effect.succeed(id)
    : Effect.fail(
        new LocalError({
          message: `${JSON.stringify(id)} isn't a ${kind} id: those are ${idPrefixes[kind]} and 24 lowercase letters and digits, as patchy ${kind} list shows them. Nothing was sent.`
        })
      );

/**
 * The published patch of the repo the command runs in, which a request or feedback names. Read
 * leniently: a missing or broken `patchy.json` names no patch and never stops a send.
 */
const repoPatch = Effect.gen(function* () {
  const repo = yield* Effect.option(Project.readRepo(yield* Cwd));
  return Option.isSome(repo) && isPatchId(repo.value.patch) ? { patch: repo.value.patch } : {};
});

const whyFlag = (description: string) =>
  Flag.String("why").pipe(Flag.withDescription(description), Flag.optional);
const submissionId = Argument.String("id").pipe(
  Argument.withDescription("The id a send or list gave")
);

/** `patchy <kind> list`: one page of what the person sent of that kind, newest first. */
const listSubmissions = (kind: SubmissionKind) =>
  Command.make(
    "list",
    {
      cursor: Flag.String("cursor").pipe(
        Flag.withDescription("Continue from a page's nextCursor"),
        Flag.optional
      )
    },
    ({ cursor }) =>
      run(
        Effect.gen(function* () {
          const client = yield* Api.client(yield* requiredToken());
          const page = yield* client
            .listSubmissions({
              query: { kind, ...(Option.isSome(cursor) ? { cursor: cursor.value } : {}) }
            })
            .pipe(
              Effect.catchCause(submissionFailure(kind, `Listing your ${kindNouns[kind]} failed.`))
            );
          yield* Output.report(encodeSubmissions(page), listLines(page, kind));
        })
      )
  ).pipe(Command.withDescription(`List the ${kindNouns[kind]} you sent, newest first, 50 a page.`));

/** `patchy <kind> withdraw <id>`: delete one of the person's own submissions. */
const withdrawSubmission = (kind: SubmissionKind) =>
  Command.make("withdraw", { id: submissionId }, ({ id }) =>
    run(
      Effect.gen(function* () {
        const own = yield* ownId(kind, id);
        const client = yield* Api.client(yield* requiredToken());
        const withdrawn = yield* client
          .withdraw({ params: { id: own } })
          .pipe(Effect.catchCause(submissionFailure(kind, "Withdrawing failed.")));
        yield* Output.report(encodeWithdrawn(withdrawn), [
          `Withdrew ${withdrawn.id}: it is deleted.`
        ]);
      })
    )
  ).pipe(
    Command.withDescription(
      `Withdraw ${kind === "request" ? "a request" : "feedback"} you sent: it is deleted.`
    )
  );

const requestLink = Command.make(
  "link",
  {
    id: submissionId,
    to: Argument.String("match-id").pipe(
      Argument.withDescription("The match's id, as the request or list gave it")
    ),
    why: whyFlag("Why the match meets the need; - reads it from stdin")
  },
  ({ id, to, why }) =>
    run(
      Effect.gen(function* () {
        const own = yield* ownId("request", id);
        const reason = Option.isSome(why) ? yield* textOf(why.value, whyText) : undefined;
        const client = yield* Api.client(yield* requiredToken());
        const linked = yield* client
          .linkRequest({
            params: { id: own },
            payload: new LinkRequest({ to, ...(reason === undefined ? {} : { why: reason }) })
          })
          .pipe(Effect.catchCause(submissionFailure("request", "Linking the request failed.")));
        yield* Output.report(encodeRequestLinked(linked), linkedLines(linked));
      })
    )
).pipe(
  Command.withDescription(
    "Link your request to a match that is the same need; linking again replaces the link."
  )
);

const requestUnlink = Command.make("unlink", { id: submissionId }, ({ id }) =>
  run(
    Effect.gen(function* () {
      const own = yield* ownId("request", id);
      const client = yield* Api.client(yield* requiredToken());
      const unlinked = yield* client
        .unlinkRequest({ params: { id: own } })
        .pipe(Effect.catchCause(submissionFailure("request", "Unlinking the request failed.")));
      yield* Output.report(encodeRequestUnlinked(unlinked), [`${unlinked.id} has no link.`]);
    })
  )
).pipe(Command.withDescription("Clear your request's link and its reason."));

const request = Command.make(
  "request",
  {
    text: Argument.String("text").pipe(
      Argument.withDescription("What Patchy should do, in one line; - reads it from stdin")
    ),
    why: whyFlag("The need behind it and its constraints; - reads it from stdin")
  },
  ({ text, why }) =>
    run(
      Effect.gen(function* () {
        if (text === "-" && Option.contains(why, "-"))
          return yield* new LocalError({
            message: "Only one of the request and --why can read stdin."
          });
        const title = yield* textOf(text, requestText);
        const reason = Option.isSome(why) ? yield* textOf(why.value, whyText) : undefined;
        const client = yield* Api.client(yield* requiredToken());
        const filed = yield* client
          .fileRequest({
            payload: new FileRequest({
              text: title,
              ...(reason === undefined ? {} : { why: reason }),
              ...(yield* repoPatch)
            })
          })
          .pipe(
            Effect.catchCause(submissionFailure("request", "Sending the request failed.", true))
          );
        const document = filedDocument(filed);
        yield* Output.report(document, filedLines(document));
      })
    )
).pipe(
  Command.withDescription(
    "Tell Patchy's team what Patchy can't do yet; prints the request's id and similar requests."
  ),
  Command.withSubcommands([
    requestLink,
    requestUnlink,
    listSubmissions("request"),
    withdrawSubmission("request")
  ])
);

const feedback = Command.make(
  "feedback",
  {
    text: Argument.String("text").pipe(
      Argument.withDescription(
        "What you ran, what you expected and what happened; - reads it from stdin"
      )
    )
  },
  ({ text }) =>
    run(
      Effect.gen(function* () {
        const note = yield* textOf(text, feedbackText);
        const client = yield* Api.client(yield* requiredToken());
        const sent = yield* client
          .sendFeedback({ payload: new SendFeedback({ text: note, ...(yield* repoPatch) }) })
          .pipe(
            Effect.catchCause(submissionFailure("feedback", "Sending the feedback failed.", true))
          );
        yield* Output.report(encodeFeedbackSent(sent), [
          `Sent feedback ${sent.id} to Patchy's team.`
        ]);
      })
    )
).pipe(
  Command.withDescription(
    "Tell Patchy's team about something Patchy did wrong, strangely or made hard; prints its id."
  ),
  Command.withSubcommands([listSubmissions("feedback"), withdrawSubmission("feedback")])
);

// --- the company look --------------------------------------------------------

const NO_LOOK = "New patches start from the Patchy look.";
const kib = (text: string) => `${(Buffer.byteLength(text) / 1024).toFixed(1)} KiB`;
const byline = (revision: LookRevision) =>
  `By ${revision.author.name} on ${revision.createdAt.slice(0, 10)}: ${revision.note}`;
/** The line under the byline when a restore set the current look; none from an older instance. */
const restoreLine = (restored: typeof LookRestore.Type | null | undefined) =>
  restored == null
    ? []
    : [
        sentence(
          `Restored by ${restored.by.name} on ${restored.at.slice(0, 10)}${restored.note === null ? "" : `: ${restored.note}`}`
        )
      ];

const LOOK_FILE_NAMES = new Set(["look.css", "LOOK.md", "logo.svg"]);

/**
 * A look folder's three files, and a warning naming anything else in it, which is not sent:
 * an agent that left a `logo.png` or a fonts folder learns the rule instead of publishing a
 * revision without them.
 */
const readLookFolder = Effect.fn("readLookFolder")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(dir);
  const ignored = (yield* fs.readDirectory(resolved).pipe(Effect.orElseSucceed(() => [])))
    .filter((name) => !LOOK_FILE_NAMES.has(name) && !name.startsWith("."))
    .sort();
  const read = Effect.fn("readLookFolder.read")(function* (name: string, required: boolean) {
    const file = path.join(resolved, name);
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
      if (!required) return undefined;
      return yield* new LocalError({
        message: `No ${name} in ${resolved}. A look folder holds look.css, LOOK.md and an optional logo.svg.`
      });
    }
    return yield* fs
      .readFileString(file)
      .pipe(
        Effect.mapError((cause) => new LocalError({ message: `Could not read ${file}.`, cause }))
      );
  });
  const css = yield* read("look.css", true);
  const brief = yield* read("LOOK.md", true);
  const logo = yield* read("logo.svg", false);
  return {
    files: {
      "look.css": css ?? "",
      "LOOK.md": brief ?? "",
      ...(logo === undefined ? {} : { "logo.svg": logo })
    } satisfies LookFiles,
    warnings:
      ignored.length === 0
        ? []
        : [
            `Not published: ${ignored.join(", ")}. A look is look.css, LOOK.md and an optional logo.svg; embed fonts and images in them as data: URLs.`
          ]
  };
});

const lookPublish = Command.make(
  "publish",
  {
    dir: Argument.String("dir").pipe(Argument.withDescription("The look folder to publish")),
    note: Flag.String("note").pipe(Flag.withDescription("Why this revision, such as darker green"))
  },
  (options) =>
    run(
      Effect.gen(function* () {
        const note = yield* decodeLookNote(options.note).pipe(
          Effect.mapError((cause) => new LocalError({ message: cause.message, cause }))
        );
        const { files, warnings } = yield* readLookFolder(options.dir);
        yield* Output.rememberWarnings(warnings);
        const errors = checkLook(files);
        if (errors.length > 0)
          return yield* new LocalError({
            code: "invalid_look",
            message: `The look failed its checks; nothing was published.\n- ${errors.join("\n- ")}`
          });
        const client = yield* Api.client(yield* requiredToken());
        yield* requireCurrentCli(client);
        const published = yield* client
          .publishLook({ payload: new LookPublishRequest({ note, files }) })
          .pipe(Effect.catch((error) => refused(error, "Look publish failed.")));
        yield* Output.report(
          { ...encodeLookPublished(published), ...(warnings.length === 0 ? {} : { warnings }) },
          [
            `Published look revision ${published.current.revision}: ${published.current.note}`,
            "It is now the company's look."
          ]
        );
        for (const warning of warnings) yield* Output.warn(`Warning: ${warning}`);
      })
    )
).pipe(
  Command.withDescription(
    "Admins: publish a look folder (look.css, LOOK.md, optional logo.svg) as the company's next revision."
  )
);

const lookRestore = Command.make(
  "restore",
  {
    revision: Argument.String("revision").pipe(
      Argument.withDescription("A revision number, or none for no look")
    ),
    note: Flag.String("note").pipe(
      Flag.withDescription("Why, as the person gave it, such as rev 8 failed dark mode"),
      Flag.optional
    )
  },
  (options) =>
    run(
      Effect.gen(function* () {
        const note = Option.isSome(options.note)
          ? yield* decodeLookNote(options.note.value).pipe(
              Effect.mapError((cause) => new LocalError({ message: cause.message, cause }))
            )
          : undefined;
        const revision =
          options.revision === "none"
            ? null
            : /^[1-9]\d{0,8}$/.test(options.revision)
              ? Number(options.revision)
              : yield* new LocalError({
                  message: `Pass a revision number, or none to leave the company with no look; got ${options.revision}.`
                });
        const client = yield* Api.client(yield* requiredToken());
        const restored = yield* client
          .restoreLook({
            payload: new LookRestoreRequest({ revision, ...(note === undefined ? {} : { note }) })
          })
          .pipe(Effect.catch((error) => refused(error, "Look restore failed.")));
        yield* Output.report(
          encodeLookRestored(restored),
          restored.current === null
            ? [`The company has no look now. ${NO_LOOK}`, ...restoreLine(restored.restored)]
            : [
                `Revision ${restored.current.revision} is the company's look again.`,
                byline(restored.current),
                ...restoreLine(restored.restored)
              ]
        );
      })
    )
).pipe(
  Command.withDescription(
    "Admins: make an earlier look revision current, or none to leave the company with no look; --note says why."
  )
);

/** The company's current look and its history, as any member reads them. */
const readCompanyLook = Effect.gen(function* () {
  const client = yield* Api.client(yield* requiredToken());
  return yield* client
    .getLook()
    .pipe(Effect.catch((error) => refused(error, "Reading the look failed.")));
});

const lookPreview = Command.make(
  "preview",
  {
    dir: Argument.String("dir").pipe(
      Argument.withDescription(
        "A candidate look folder; without one, the company's look, or the Patchy look when it has none"
      ),
      Argument.optional
    ),
    compare: Flag.Boolean("compare").pipe(
      Flag.withDescription(
        "Show the candidate beside the company's current look, or the Patchy look when it has none"
      ),
      Flag.withDefault(false)
    )
  },
  (options) =>
    run(
      Effect.gen(function* () {
        // The state dir is the one place every working CLI can write.
        const state = yield* State.State;
        if (options.compare && Option.isNone(options.dir))
          return yield* new LocalError({
            message:
              "--compare shows a candidate beside the company's look. Pass its folder: patchy look preview <dir> --compare"
          });
        const candidate = Option.isSome(options.dir)
          ? yield* readLookFolder(options.dir.value)
          : undefined;
        yield* Output.rememberWarnings(candidate?.warnings ?? []);
        // Only the company's look needs the instance; a candidate alone previews offline.
        const look = candidate === undefined || options.compare ? yield* readCompanyLook : null;
        // With no company look, the Patchy look stands in, as it does for the company's tools.
        const companyPane = look?.current
          ? {
              files: look.current.files,
              label: `Revision ${look.current.revision}, the company's look`
            }
          : look?.patchyLook
            ? {
                files: look.patchyLook,
                label: "The Patchy look",
                note: "The company has no look yet. New tools start from this one."
              }
            : undefined;
        const candidatePane = candidate && { files: candidate.files, label: "Candidate" };
        const first = candidatePane ?? companyPane;
        if (first === undefined)
          return yield* new LocalError({
            message: `The company has no look yet. ${NO_LOOK}\nPreview a candidate folder: patchy look preview <dir>`
          });
        const failures = candidate === undefined ? [] : checkLook(candidate.files);
        const file = yield* state.writeLookPreview(
          previewPage(first, candidatePane && companyPane)
        );
        const warnings = candidate?.warnings ?? [];
        yield* Output.report(
          { ok: true, path: file, failures, ...(warnings.length === 0 ? {} : { warnings }) },
          [
            `Wrote the look preview: ${file}`,
            "Open it in a browser. The next preview replaces it, so a reload shows the latest.",
            ...(failures.length === 0
              ? []
              : [
                  "",
                  "look publish would refuse this look:",
                  ...failures.map((line) => `- ${line}`)
                ])
          ]
        );
        for (const warning of warnings) yield* Output.warn(`Warning: ${warning}`);
      })
    )
).pipe(
  Command.withDescription(
    "Write the look specimen as a local HTML file: in a candidate folder's look, the company's look (the Patchy look when it has none), or both with --compare."
  )
);

const look = Command.make("look", {}, () =>
  run(
    Effect.gen(function* () {
      const look = yield* readCompanyLook;
      const current = look.current;
      yield* Output.report(encodeCompanyLook(look), [
        ...(current === null
          ? [
              "The company has no look. New patches start from the Patchy look, whose files are in patchy look --json.",
              ...restoreLine(look.restored)
            ]
          : [
              `Revision ${current.revision} is the company's look.`,
              byline(current),
              ...restoreLine(look.restored),
              `Files: ${Object.entries(current.files)
                .map(([name, text]) => `${name} (${kib(text)})`)
                .join(", ")}`,
              "Their contents are in patchy look --json."
            ]),
        ...(look.admins.length === 0
          ? []
          : [`Only an admin changes it: ${look.admins.map(({ name }) => name).join(", ")}.`]),
        ...(look.revisions.length === 0
          ? []
          : [
              "",
              "History:",
              ...look.revisions.map(
                (revision) =>
                  `  ${revision.revision}  ${revision.createdAt.slice(0, 10)}  ${revision.author.name}  ${revision.note}${revision.revision === current?.revision ? "  (current)" : ""}`
              )
            ])
      ]);
    })
  )
).pipe(
  Command.withDescription(
    "Show the company's look and its history; --json includes the files' contents."
  ),
  Command.withSubcommands([lookPublish, lookRestore, lookPreview])
);

// --- patch repos ------------------------------------------------------------

const encodePersonalBrainLookup = Schema.encodeSync(PersonalBrainLookup);
const lookupBrain = Effect.fn("lookupBrain")(function* (client: Api.Client) {
  return yield* client
    .personalBrain()
    .pipe(Effect.catch((error) => refused(error, "Could not find your Personal Brain.")));
});

const reportBrain = Effect.fn("reportBrain")(function* (
  lookup: typeof PersonalBrainLookup.Type,
  outcome: "created" | "existing",
  warnings: ReadonlyArray<string> = []
) {
  const instance = yield* Instance.Instance;
  const brain = lookup.brain;
  if (brain === null)
    return yield* new UnreachableError({
      instanceUrl: instance.apiUrl,
      reason: "response",
      message:
        "The instance did not confirm a persisted Personal Brain. Run patchy brain setup again to recover the saved attempt."
    });
  if (brain.state !== "live")
    return yield* new RejectedError({
      refusal: {
        ok: false,
        code: "personal_brain_unavailable",
        error:
          brain.state === "unavailable"
            ? "Your Personal Brain is unavailable. Contact Patchy about access to this existing Brain, then run patchy brain setup again."
            : `Your Personal Brain is ${brain.state}.${brain.purgeAt === undefined ? "" : ` Reclaim date: ${brain.purgeAt}.`} Restore the same Brain with patchy restore --patch ${brain.patchId}, then run patchy brain setup again.`
      }
    });
  const mcpUrl = `${instance.apiUrl}/mcp`;
  yield* Output.report(
    {
      ...encodePersonalBrainLookup(lookup),
      outcome,
      agentAccess: { verified: false, mcpUrl },
      warnings
    },
    [
      `${outcome === "created" ? "Created" : "Found"} your Personal Brain: ${brain.address}`,
      `Patch ID: ${brain.patchId}`,
      "Scope: personal (only you and agents authorized as you)",
      `Initial template: ${brain.initialTemplateVersion}; current version: ${brain.versionNumber}`,
      `Verify your agent's connection through ${mcpUrl}: find this patch, open its tools and read its brief tool. The publishing key does not establish agent access.`
    ]
  );
  for (const warning of warnings) yield* Output.warn(`Warning: ${warning}`);
});

const brainSetup = Command.make(
  "setup",
  {
    dir: Argument.String("dir").pipe(
      Argument.withDescription(
        "Empty directory for first creation; defaults to a working copy under CLI state for this person and company"
      ),
      Argument.optional
    )
  },
  ({ dir }) =>
    run(
      Effect.gen(function* () {
        const token = yield* requiredToken();
        const client = yield* Api.client(token);
        const identity = yield* client
          .me()
          .pipe(
            Effect.catch((error) => refused(error, "Could not verify the publishing key's owner."))
          );
        const existing = yield* lookupBrain(client);
        if (existing.brain !== null) return yield* reportBrain(existing, "existing");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const state = yield* State.State;
        const instance = yield* Instance.Instance;
        const crypto = yield* Cryptography.Cryptography;
        const owner = { userId: identity.user.id, companyId: identity.company.id };
        const key = yield* crypto.sha256(`${instance.apiUrl}/${owner.companyId}/${owner.userId}`);
        const repo = Option.isSome(dir)
          ? path.resolve(yield* Cwd, dir.value)
          : path.join(state.dir, "personal-brain", key);
        const localFailure = (cause: unknown) =>
          new LocalError({
            message: `Could not inspect the Personal Brain working copy at ${repo}. Check its permissions; no replacement was created.`,
            cause
          });
        const exists = yield* fs.exists(repo).pipe(Effect.mapError(localFailure));
        const occupied =
          exists && (yield* fs.readDirectory(repo).pipe(Effect.mapError(localFailure))).length > 0;
        if (!occupied) {
          if (Option.isNone(dir))
            yield* fs
              .makeDirectory(path.dirname(repo), { recursive: true, mode: 0o700 })
              .pipe(Effect.mapError(localFailure));
          const initialized = yield* Project.init(
            yield* Cwd,
            token,
            Option.some(repo),
            2,
            Option.some(PERSONAL_BRAIN_PURPOSE),
            owner
          ).pipe(Effect.result);
          // Concurrent setup can activate the same completed starter before this one does.
          if (
            initialized._tag === "Failure" &&
            !(yield* fs.exists(path.join(repo, "patchy.json")).pipe(Effect.mapError(localFailure)))
          )
            return yield* initialized.failure;
        }
        const project = yield* Project.readRepo(repo);
        if (
          project.instance !== instance.apiUrl ||
          project.personalBrain?.userId !== owner.userId ||
          project.personalBrain.companyId !== owner.companyId
        )
          return yield* new LocalError({
            message: `Refusing to use an unrelated directory: ${repo}. Choose an empty directory, or use the working copy that started this person's Brain setup.`
          });
        const pending = yield* state.readPendingPublish(instance.apiUrl, repo, true);
        let selected: State.PendingPublish;
        let replay: boolean;
        if (Option.isSome(pending)) {
          selected = pending.value;
          replay = true;
        } else {
          if (project.patch !== undefined)
            return yield* new LocalError({
              message: `The working copy at ${repo} already names a patch, but the instance did not find your Brain. Resolve its access with Patchy's team; setup will not create a replacement.`
            });
          ({ selected, replay } = yield* prepareRepoAttempt(repo, token, owner.userId, {
            personalBrain: { initialTemplateVersion: project.personalBrain.initialTemplateVersion }
          }));
        }
        if (
          selected.request.personalBrain === undefined ||
          selected.request.patchId !== undefined ||
          selected.target.mode !== "repo"
        )
          return yield* new LocalError({
            message: `An unrelated publish is pending in ${repo}. Resolve it with patchy publish there before running Brain setup. Its attempt has been kept.`
          });
        const result = yield* sendPublish(selected, token, owner.userId, replay, repo, true).pipe(
          Effect.result
        );
        if (
          result._tag === "Failure" &&
          !(
            result.failure._tag === "RejectedError" &&
            result.failure.refusal.code === "personal_brain_exists"
          )
        )
          return yield* result.failure;
        // A retained receipt can predate retirement, deletion or revocation: always inspect current state.
        yield* reportBrain(
          yield* lookupBrain(client),
          result._tag === "Success" ? "created" : "existing",
          result._tag === "Success" ? result.success.warnings : []
        );
      })
    )
).pipe(
  Command.withDescription(
    "Create or resume your private Personal Brain; preserve an existing Brain unchanged."
  )
);

const isCanonicalPatchId = Schema.is(PatchId);
const brainImport = Command.make(
  "import",
  {
    source: Flag.Literals("source", ["codex"]).pipe(Flag.withDefault("codex")),
    allowHistory: Flag.Boolean("allow-history").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Run the separately authorized bounded import; setup alone grants no history permission"
      )
    ),
    scan: Flag.Boolean("scan").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Report metadata coverage only; do not read messages or learn")
    ),
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription(
        "Published patch repo whose local coding history is authorized; defaults to this directory"
      )
    ),
    codex: Flag.String("codex").pipe(
      Flag.withDefault("codex"),
      Flag.withDescription(
        "Installed Codex executable, reusing its existing login and Patchy MCP connection"
      )
    ),
    afterEvent: Flag.String("after-event").pipe(
      Flag.optional,
      Flag.withDescription(
        "Opaque continuation anchor returned as next; traversal hint, not a delivery checkpoint"
      )
    ),
    maxEvents: Flag.Int("max-events").pipe(
      Flag.withDefault(100),
      Flag.withDescription("Bound this import to 1–1000 eligible source events")
    )
  },
  (options) =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          if (!options.scan && !options.allowHistory)
            return yield* new LocalError({
              code: "history_permission_required",
              message:
                "Setup does not authorize history access. Explain --scan coverage and exclusions, then obtain permission before --allow-history."
            });
          if (options.maxEvents < 1 || options.maxEvents > 1000)
            return yield* new LocalError({
              code: "invalid_history_limit",
              message: "--max-events must be between 1 and 1000."
            });
          if (Option.isSome(options.afterEvent) && !/^[a-f0-9]{64}$/.test(options.afterEvent.value))
            return yield* new LocalError({
              code: "invalid_history_cursor",
              message: "--after-event must be the opaque next fingerprint returned by this import."
            });
          const token = yield* requiredToken();
          const client = yield* Api.client(token);
          yield* client
            .me()
            .pipe(
              Effect.catch((error) =>
                refused(error, "Could not verify the intended person and company.")
              )
            );
          const lookup = yield* lookupBrain(client);
          if (lookup.brain === null || lookup.brain.state !== "live")
            return yield* new LocalError({
              code: "brain_import_unavailable",
              message:
                "Create or resume the existing private Brain with patchy brain setup before importing history."
            });
          const cwd = yield* Cwd;
          const path = yield* Path.Path;
          const repo = path.resolve(
            cwd,
            Option.getOrElse(options.repo, () => cwd)
          );
          const project = yield* Project.readRepo(repo);
          const instance = yield* Instance.Instance;
          if (
            project.instance.replace(/\/+$/, "") !== instance.apiUrl.replace(/\/+$/, "") ||
            project.patch === undefined ||
            !isCanonicalPatchId(project.patch)
          )
            return yield* new LocalError({
              code: "history_scope_required",
              message:
                "History import needs a published repo with a canonical patch id on this same instance. Preserve unpublished work and retry after publishing."
            });
          const scope = yield* client
            .detail({ params: { patchRef: project.patch }, query: { state: "live" } })
            .pipe(
              Effect.catch((error) => refused(error, "Could not verify the canonical patch scope."))
            );
          if (scope.id !== project.patch)
            return yield* new LocalError({
              code: "history_scope_required",
              message: "The instance did not confirm the canonical patch scope."
            });
          const result = yield* PersonalBrainImport.run({
            binary: options.codex,
            repo,
            patchId: scope.id,
            brainId: lookup.brain.patchId,
            apiUrl: instance.apiUrl,
            scan: options.scan,
            maxEvents: options.maxEvents,
            afterEvent: Option.getOrUndefined(options.afterEvent)
          });
          yield* Output.report(result, [
            options.scan
              ? "Codex history coverage; no messages read or lessons imported."
              : "Bounded Codex history import finished.",
            `Eligible conversations: ${result.eligibleThreads}; created: ${result.created}; existing: ${result.existing}; suppressed: ${result.suppressed}.`,
            `Skipped unsupported: ${result.unsupported}; oversized: ${result.oversized}; conflicts: ${result.conflicts}; failed: ${result.failed}; unavailable: ${result.unavailable}; deferred: ${result.deferred}.`,
            ...(result.next === null
              ? []
              : [`Continue the authorized traversal with --after-event ${result.next}.`]),
            ...result.exclusions
          ]);
        })
      )
    )
).pipe(
  Command.withDescription(
    "Inspect coverage or import separately authorized local coding history into the existing safeguarded Brain."
  )
);

const brain = Command.make("brain").pipe(
  Command.withDescription("Create or resume your private Personal Brain."),
  Command.withSubcommands([brainSetup, brainImport])
);

const init = Command.make(
  "init",
  {
    dir: Argument.String("dir").pipe(
      Argument.withDescription("Directory for the new repo; defaults to the current directory"),
      Argument.optional
    ),
    tier: Flag.Literals("tier", ["1", "2"]).pipe(
      Flag.withDescription("Runtime tier for the new repo; defaults to 1"),
      Flag.withDefault("1")
    ),
    purpose: Flag.String("purpose").pipe(
      Flag.withDescription(
        "What this patch is for; required for agent, --json and non-terminal calls; otherwise prompted"
      ),
      Flag.optional
    )
  },
  (options) =>
    run(
      Effect.gen(function* () {
        const token = yield* requiredToken();
        yield* Project.init(
          yield* Cwd,
          token,
          options.dir,
          options.tier === "1" ? 1 : 2,
          options.purpose
        );
      })
    )
).pipe(
  Command.withDescription(
    "Create a patch repo at tier 1 by default, or tier 2 with server handlers."
  )
);

const pull = Command.make(
  "pull",
  {
    patch: Argument.String("patch").pipe(
      Argument.withDescription("A patch id, name, or pasted patch address")
    ),
    dir: Argument.String("dir").pipe(
      Argument.withDescription("Directory to pull into; defaults to ./<patch name>"),
      Argument.optional
    ),
    version: Flag.Int("version").pipe(
      Flag.withDescription("Pull this version instead of the one being served"),
      Flag.optional
    ),
    state: Flag.Literals("state", ["live", "retired", "all"]).pipe(
      Flag.withDescription("Find a retired or deleted patch too; defaults to live"),
      Flag.optional
    )
  },
  (options) =>
    run(
      Effect.gen(function* () {
        if (Option.exists(options.version, (version) => version < 1))
          return yield* new LocalError({ message: "--version must be a version number, from 1." });
        const token = yield* requiredToken();
        const patchRef = yield* Discovery.patchReference(options.patch);
        yield* Project.pull(yield* Cwd, token, patchRef, {
          directory: options.dir,
          version: options.version,
          state: options.state
        });
      })
    )
).pipe(
  Command.withDescription(
    "Copy a patch's repo into a new folder, set up to run and change: the served version, or --version."
  )
);

const refresh = Command.make("refresh", {}, () =>
  runProject(
    Effect.gen(function* () {
      const token = yield* requiredToken();
      yield* Project.refresh(yield* Cwd, token);
    })
  )
).pipe(
  Command.withDescription(
    "Upgrade the pinned release and refresh the managed files as one transaction."
  )
);

const list = Command.make(
  "list",
  {
    target: Argument.String("target").pipe(
      Argument.withDescription(
        "patches, connections, a patch id or name, or a pasted patch address"
      ),
      Argument.optional
    ),
    detail: Argument.String("detail").pipe(
      Argument.withDescription("A primitive name for a patch, or a handle after connections"),
      Argument.optional
    ),
    state: Flag.Literals("state", ["live", "retired", "all"]).pipe(
      Flag.withDescription("Filter patches at every depth; defaults to live"),
      Flag.optional
    ),
    mine: Flag.Boolean("mine").pipe(
      Flag.withDescription("Only your patches; top level only"),
      Flag.optional
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("Include offered integrations; list connections only"),
      Flag.optional
    )
  },
  (options) =>
    run(
      Effect.gen(function* () {
        yield* Discovery.list(yield* requiredToken(), options);
      })
    )
).pipe(
  Command.withDescription("Discover patches, their primitives and reads, and company connections.")
);

const add = Command.make(
  "add",
  {
    integration: Argument.String("integration").pipe(
      Argument.withDescription(
        `members, ${integrationNames.map((name) => `${name}/<handle>`).join(", ")}, shared-table or shared-store`
      )
    ),
    target: Argument.String("target").pipe(
      Argument.withDescription("After shared-table or shared-store, <patchId>/<table or store>"),
      Argument.optional
    ),
    as: Flag.String("as").pipe(
      Flag.withDescription("Alias in uses; defaults to the camelCased handle or resource name"),
      Flag.optional
    )
  },
  (options) =>
    runProject(
      Effect.gen(function* () {
        const token = yield* requiredToken();
        yield* Project.add(yield* Cwd, token, options.integration, options.target, options.as);
      })
    )
).pipe(
  Command.withDescription(
    "Add members, a company connection, shared-table or shared-store declaration and generate its files."
  )
);

const remove = Command.make(
  "remove",
  {
    alias: Argument.String("alias").pipe(
      Argument.withDescription("The declaration's alias in uses")
    )
  },
  (options) =>
    runProject(
      Effect.gen(function* () {
        const token = yield* requiredToken();
        yield* Project.refresh(yield* Cwd, token, { kind: "remove", alias: options.alias });
      })
    )
).pipe(
  Command.withDescription(
    "Remove a declaration and its unused skill, preserving fixtures. Members requires no member columns."
  )
);

const generateProject = Command.make(
  "__generate",
  {
    release: Flag.String("release"),
    skills: Flag.String("skills"),
    change: Flag.String("change").pipe(Flag.optional)
  },
  (options) =>
    runProject(
      Effect.gen(function* () {
        const token = yield* requiredToken();
        yield* Project.generate(yield* Cwd, token, options.release, options.skills, options.change);
      })
    )
).pipe(Command.unlisted);

const devAgent = Command.make(
  "agent",
  {
    tool: Argument.String("tool").pipe(
      Argument.withDescription(
        "The agent tool to call; without one, print what open_patch answers"
      ),
      Argument.optional
    ),
    args: Argument.String("args").pipe(
      Argument.withDescription(
        "The tool's arguments as one JSON object, or - to read them from stdin"
      ),
      Argument.optional
    ),
    colleague: Flag.Boolean("colleague").pipe(
      Flag.withDescription("Call as the dev colleague instead of the primary dev viewer"),
      Flag.withDefault(false)
    )
  },
  (input) =>
    runProject(
      Effect.gen(function* () {
        yield* Project.readRepo(yield* Cwd);
        yield* Dev.agent(yield* Cwd, input);
      })
    )
).pipe(
  Command.withDescription(
    "Call this repo's agent tools as people's agents do, against the running dev binding."
  )
);

const dev = Command.make(
  "dev",
  {
    foreground: Flag.Boolean("foreground").pipe(
      Flag.withDescription(
        "Wait and stream logs after readiness; Ctrl-C stops only a session it started"
      ),
      Flag.withDefault(false)
    )
  },
  ({ foreground }) =>
    runProject(
      Effect.gen(function* () {
        yield* Project.readRepo(yield* Cwd);
        yield* Dev.start(yield* Cwd, requiredToken(), foreground);
      })
    )
).pipe(
  Command.withDescription(
    "Start this patch repo's local runtime over fixtures (detached and idempotent)."
  ),
  Command.withSubcommands([
    ...(["status", "stop", "logs", "reset"] as const).map((action) =>
      Command.make(action, {}, () =>
        runProject(
          Effect.gen(function* () {
            yield* Project.readRepo(yield* Cwd);
            yield* Dev.manage(yield* Cwd, action);
          })
        )
      ).pipe(
        Command.withDescription(
          {
            status: "Report this repo's healthy local runtime; exit 1 when stopped.",
            stop: "Stop this repo's local runtime, retaining its rows and files.",
            logs: "Print this repo's dev log.",
            reset: "Stop and wipe disposable local state; published resources are unchanged."
          }[action]
        )
      )
    ),
    devAgent
  ])
);

// --- the tree ---------------------------------------------------------------

/**
 * Names a command on the `Patchy-Cli` header of every request it sends; a
 * command must be in the contract's `CliCommand` list to reach the instance.
 */
const withCommandHeader = <Name extends CliCommand, Input, ContextInput, E, R>(
  command: Command.Command<Name, Input, ContextInput, E, R>
) => Command.provideSync(command, Api.CurrentCommand, command.name);

export const root = Command.make("patchy").pipe(
  Command.withDescription("Build patch repos and publish patches to a Patchy Cloud instance."),
  Command.withSubcommands([
    withCommandHeader(audiences),
    withCommandHeader(login),
    withCommandHeader(logout),
    auth,
    withCommandHeader(whoami),
    status,
    setup,
    validate,
    withCommandHeader(publish),
    withCommandHeader(share),
    withCommandHeader(del),
    withCommandHeader(retire),
    withCommandHeader(restore),
    withCommandHeader(rollback),
    withCommandHeader(describe),
    withCommandHeader(logs),
    withCommandHeader(init),
    withCommandHeader(brain),
    withCommandHeader(pull),
    withCommandHeader(dev),
    withCommandHeader(refresh),
    withCommandHeader(list),
    withCommandHeader(look),
    withCommandHeader(add),
    withCommandHeader(remove),
    withCommandHeader(request),
    withCommandHeader(feedback),
    withCommandHeader(generateProject)
  ]),
  Command.withGlobalFlags([Output.JsonFlag, Instance.ApiUrlFlag])
);
