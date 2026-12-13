/**
 * Update available, for a self-hosted instance. Once a UTC day it asks the repository's latest
 * GitHub release which release is newest, sending nothing about itself, and keeps the answer in
 * `update-check.json` in the data directory: the release, and the What's new of it and the releases
 * before it, which the publishing workflow writes into the release's notes
 * (`scripts/self-hosted-release-notes.mjs`). `available` answers an admin with the release they
 * could update to and the changes of every release they are missing, as this instance would show
 * them; a member gets nothing. `PATCHY_UPDATE_CHECK=off` asks nothing and answers nothing. An
 * admin's pages offer what it answers as Update available, at the sidebar's foot (`shown`).
 *
 * What GitHub answers is text from the internet. The check reads at most 1 MiB for 10 seconds,
 * releases every answer it is sent, redirects and refusals included, as it finishes, follows a
 * redirect only on GitHub's own origin, parses the release and its notes by schema, and keeps the
 * entries as plain text with no control or bidirectional control characters. That text may still
 * hold markup, so a page escapes it. Any refusal, a rate limit, an outage, a private repository's
 * 404, a release it can't read, keeps what it knew, logs one line and asks again the next day. The
 * kept file is read up to 2 MiB, and written whole through a private file of its own.
 */
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { CURRENT_RELEASE } from "@patchy/api";
import { RequireSession } from "@patchy/auth";
import type { Users } from "@patchy/companies";
import { Deployment } from "@patchy/core";
import * as SelfHosted from "./SelfHosted.js";
import * as Server from "./Server.js";
import { compareReleases, Release } from "./StartedRelease.js";

/**
 * What takes an update, run beside the instance's `compose.yaml`, as docs/OPERATIONS.md says under
 * Updating, "The update command". The log line and Update available's panel both give it.
 */
export const command = "sh update.sh";

/** Where the check asks: this repository's latest GitHub release. */
export const latestReleaseUrl =
  "https://api.github.com/repos/allisonmahmood/patchy-cloud/releases/latest";

/** What the check reads at most, and for how long. */
const MAX_BYTES = 1024 * 1024;
/** What it reads of the kept file at most: what it learned from one answer, with room to spare. */
const MAX_KEPT_BYTES = 2 * MAX_BYTES;
const TIMEOUT = "10 seconds";
const MAX_REDIRECTS = 3;

/** The file in the data directory that keeps what the check last learned, and the day it asked. */
const KEPT_FILE = "update-check.json";

/** The marker the release's notes carry their What's new in, as base64 JSON. */
const NOTES = /<!-- patchy-whats-new:1 ([A-Za-z0-9+/]*={0,2}) -->/g;

/**
 * Plain text: no control characters, and none that reorder what's around it (Unicode's
 * `Bidi_Control`). It may still hold markup, which a page escapes.
 */
const Text = (max: number) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(max),
    Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}]*$/u)
  );

const Change = Schema.Struct({
  kind: Schema.Literals(["New", "Improved", "Fixed"]),
  title: Text(300),
  detail: Text(3000),
  /** The deployment's questions it needs answered yes (`WhatsNew.Need`). */
  needs: Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,64}$/))).check(
    Schema.isMaxLength(16)
  )
});

const ReleaseNotes = Schema.Struct({
  release: Release,
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  changes: Schema.Array(Change).check(Schema.isMaxLength(100))
});

/**
 * A release's notes: the changes of `release` and of each release before it down to `after`,
 * exclusive, newest first. A release with no changes is left out.
 */
const Notes = Schema.Struct({
  release: Release,
  after: Release,
  releases: Schema.Array(ReleaseNotes).check(Schema.isMaxLength(1000))
});
type Notes = typeof Notes.Type;

/** The newest release, and its notes, or null when it carried none this instance can read. */
const Latest = Schema.Struct({ release: Release, notes: Schema.NullOr(Notes) });
type Latest = typeof Latest.Type;

/** What the data directory keeps: the UTC day the check last asked, and what it last learned. */
const Kept = Schema.Struct({
  checkedOn: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  latest: Schema.NullOr(Latest)
});
type Kept = typeof Kept.Type;
const KeptJson = Schema.fromJsonString(Kept);
const decodeKept = Schema.decodeUnknownOption(KeptJson);
const encodeKept = Schema.encodeSync(KeptJson);

/** The fields of GitHub's release this reads; GitHub's others are ignored. */
const GithubRelease = Schema.fromJsonString(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.Boolean,
    prerelease: Schema.Boolean,
    body: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200_000)))
  })
);
const decodeGithubRelease = Schema.decodeUnknownOption(GithubRelease);
const decodeNotes = Schema.decodeUnknownOption(Schema.fromJsonString(Notes));
const isRelease = Schema.is(Release);

/** One release's changes, as this instance shows them: plain text from GitHub, which a page escapes. */
export interface Missing {
  readonly release: string;
  readonly date: string;
  readonly changes: ReadonlyArray<{
    readonly kind: "New" | "Improved" | "Fixed";
    readonly title: string;
    readonly detail: string;
  }>;
}

/** An update this instance's admins can take. */
export interface Available {
  /** The release this instance runs. */
  readonly running: string;
  /** The newest published release. */
  readonly latest: string;
  /** The changes of every release after `running`, newest first; a release with none is left out. */
  readonly releases: ReadonlyArray<Missing>;
  /**
   * Whether `releases` is every release this instance is missing. The latest release's notes
   * reach back a bounded way, and a release whose notes couldn't be read has none.
   */
  readonly complete: boolean;
}

/** Why a check learned nothing, said in its one log line; a transport's own failure is its cause. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message() {
    return `The update check couldn't learn the newest release: ${this.reason}. It asks again tomorrow.`;
  }
}

export class UpdateCheck extends Context.Service<
  UpdateCheck,
  {
    /**
     * For `viewer`, the update their instance can take: for an admin, when a newer release is
     * published, the release and the changes they are missing; for a member, never anything. The
     * changes are text from GitHub: a page shows them escaped.
     */
    readonly available: (viewer: {
      readonly role: Users.Role;
    }) => Effect.Effect<Option.Option<Available>>;
  }
>()("@patchy/server/UpdateCheck") {}

/** Whether the check runs: `on` by default, `off` asks nothing. Any other value stops the start. */
export const setting = Config.schema(Schema.Literals(["on", "off"]), "PATCHY_UPDATE_CHECK").pipe(
  Config.withDefault("on" as const)
);

/**
 * Where it asks: GitHub's latest release of this repository, unless `PATCHY_UPDATE_CHECK_URL`
 * names another address answering as GitHub's API does, such as a test's stand-in.
 */
export const source = Config.schema(
  Schema.String.check(
    Schema.makeFilter(
      (url) =>
        URL.canParse(url) &&
        ["http:", "https:"].includes(new URL(url).protocol) &&
        new URL(url).username === "" &&
        new URL(url).password === "",
      { expected: "an http or https URL with no credentials" }
    )
  ),
  "PATCHY_UPDATE_CHECK_URL"
).pipe(Config.withDefault(latestReleaseUrl));

/** The one line start-up logs about the check. */
export const settingLine = (state: "on" | "off") =>
  state === "on"
    ? "The update check is on: once a day this instance asks GitHub which Patchy release is newest, sending nothing about itself. Set PATCHY_UPDATE_CHECK=off to turn it off."
    : "The update check is off, as PATCHY_UPDATE_CHECK=off: this instance asks nothing.";

/** What `body`'s notes say, or none when it carries none; a failure when they can't be read. */
const notesOf = (body: string, release: string) => {
  const found = [...body.matchAll(NOTES)];
  if (found.length === 0) return Effect.succeed<Notes | null>(null);
  const encoded = found[0]?.[1] ?? "";
  const bytes = Buffer.from(encoded, "base64");
  const notes = Option.flatMap(
    found.length === 1 && bytes.toString("base64") === encoded
      ? Option.liftThrowable(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes))()
      : Option.none<string>(),
    decodeNotes
  );
  // Newest first, each after `after` and none past the release that carries them.
  const ordered = Option.filter(
    notes,
    (read) =>
      read.release === release &&
      compareReleases(read.after, release) < 0 &&
      read.releases.every(
        (entry, index) =>
          compareReleases(entry.release, release) <= 0 &&
          compareReleases(entry.release, read.after) > 0 &&
          (index === 0 || compareReleases(entry.release, read.releases[index - 1]!.release) < 0)
      )
  );
  return Option.match(ordered, {
    onNone: () => Effect.fail(new CheckFailed({ reason: "its notes weren't notes it can read" })),
    onSome: (read) => Effect.succeed<Notes | null>(read)
  });
};

/**
 * Asks `url` for the latest release, as GitHub's API answers: a redirect is followed only on the
 * same origin, at most three times; the answer is read up to 1 MiB, within 10 seconds in all; the
 * request carries GitHub's own headers and a bare user agent, and no trace header. Every answer,
 * read or not, is released when it returns.
 */
export const ask = Effect.fn("UpdateCheck.ask")(
  function* (url: string) {
    // Each response belongs to the asking's scope, which aborts what is left of it at the end.
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    let at = url;
    for (let hop = 0; ; hop++) {
      const response = yield* http
        .execute(
          HttpClientRequest.get(at).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/vnd.github+json",
              "x-github-api-version": "2022-11-28",
              "user-agent": "patchy"
            })
          )
        )
        .pipe(
          Effect.mapError((cause) => new CheckFailed({ reason: "GitHub didn't answer", cause }))
        );
      const location = response.headers.location;
      if (response.status >= 300 && response.status < 400 && location !== undefined) {
        const next = URL.canParse(location, at) ? new URL(location, at) : undefined;
        if (hop >= MAX_REDIRECTS || next?.origin !== new URL(url).origin)
          return yield* new CheckFailed({ reason: `GitHub redirected it to another address` });
        at = next.href;
        continue;
      }
      if (response.status !== 200)
        return yield* new CheckFailed({ reason: `GitHub answered ${response.status}` });
      const read = yield* Stream.runFoldEffect(
        Stream.mapError(
          response.stream,
          (cause) => new CheckFailed({ reason: "its answer broke off", cause })
        ),
        () => ({ size: 0, chunks: [] as Array<Uint8Array> }),
        (sofar, chunk) =>
          sofar.size + chunk.length > MAX_BYTES
            ? Effect.fail(new CheckFailed({ reason: "its answer was over 1 MiB" }))
            : Effect.succeed({ size: sofar.size + chunk.length, chunks: [...sofar.chunks, chunk] })
      );
      const text = Option.liftThrowable(() =>
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(read.chunks))
      )();
      const release = Option.flatMap(text, decodeGithubRelease);
      if (Option.isNone(release) || release.value.draft || release.value.prerelease)
        return yield* new CheckFailed({ reason: "its answer wasn't a release it can read" });
      const tagged = /^v(.*)$/.exec(release.value.tag_name)?.[1];
      if (tagged === undefined || !isRelease(tagged))
        return yield* new CheckFailed({
          reason: "its answer wasn't a release it can read"
        });
      return {
        release: tagged,
        notes: yield* notesOf(release.value.body ?? "", tagged)
      } satisfies Latest;
    }
  },
  (asking) =>
    asking.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () =>
          Effect.fail(new CheckFailed({ reason: "GitHub didn't answer within 10 seconds" }))
      }),
      Effect.scoped
    )
);

/** What `kept` answers `viewer` with, on an instance whose deployment answers as `deployment`. */
export const answer = (
  kept: Kept,
  viewer: { readonly role: Users.Role },
  deployment: Deployment.Deployment["Service"],
  running: string = CURRENT_RELEASE
): Option.Option<Available> => {
  const latest = kept.latest;
  if (viewer.role !== "admin" || latest === null || compareReleases(latest.release, running) <= 0)
    return Option.none();
  // A need this instance doesn't know is a question it answers no to.
  const meets = (need: string) =>
    Object.hasOwn(deployment, need) && deployment[need as keyof typeof deployment] === true;
  const releases = (latest.notes?.releases ?? []).flatMap(({ release, date, changes }) => {
    const shown = changes.flatMap(({ kind, title, detail, needs }) =>
      needs.every(meets) ? [{ kind, title, detail }] : []
    );
    return compareReleases(release, running) > 0 && shown.length > 0
      ? [{ release, date, changes: shown }]
      : [];
  });
  return Option.some({
    running,
    latest: latest.release,
    releases,
    complete: latest.notes !== null && compareReleases(running, latest.notes.after) >= 0
  });
};

/** Nothing asked yet. */
const nothing: Kept = { checkedOn: "", latest: null };

/**
 * One check: on a UTC day it hasn't asked yet, it asks `url` and keeps the day with what it
 * learned, or, refused, with what it knew before. A kept file that can't be read counts as nothing
 * asked.
 */
export const check = Effect.fn("UpdateCheck.check")(function* (
  kept: Ref.Ref<Kept>,
  url: string,
  file: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const today = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const before = yield* Ref.get(kept);
  if (before.checkedOn === today) return;
  const learned = yield* ask(url).pipe(
    Effect.tap((latest) =>
      compareReleases(latest.release, CURRENT_RELEASE) > 0
        ? Console.log(
            `Patchy ${latest.release} is out; this instance runs ${CURRENT_RELEASE}. To update it, run ${command} beside its compose.yaml.`
          )
        : Effect.void
    ),
    Effect.catchTags({
      CheckFailed: (failed) => Effect.as(Console.log(failed.message), before.latest)
    })
  );
  const now: Kept = { checkedOn: today, latest: learned };
  yield* Ref.set(kept, now);
  // Whole or not at all: a torn file would read as nothing asked, and ask again today. Written in a
  // directory only this process made, so nothing else shares or replaces the file on its way.
  yield* Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: path.dirname(file),
        prefix: ".update-check-"
      });
      const temporary = path.join(directory, path.basename(file));
      yield* fs.writeFileString(temporary, `${encodeKept(now)}\n`, { flag: "wx", mode: 0o600 });
      yield* fs.rename(temporary, file);
    })
  );
});

/** What the data directory's `update-check.json` keeps, read up to 2 MiB, or nothing asked. */
const load = Effect.fn("UpdateCheck.load")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = yield* Stream.runFold(
    fs.stream(file, { bytesToRead: MAX_KEPT_BYTES + 1 }),
    () => ({ size: 0, chunks: [] as Array<Uint8Array> }),
    (sofar, chunk) => ({ size: sofar.size + chunk.length, chunks: [...sofar.chunks, chunk] })
  ).pipe(Effect.option);
  const text = Option.flatMap(
    Option.filter(read, ({ size }) => size <= MAX_KEPT_BYTES),
    ({ chunks }) =>
      Option.liftThrowable(() =>
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
      )()
  );
  return Option.getOrElse(Option.flatMap(text, decodeKept), () => nothing);
});

/**
 * The update check, built at start: it logs whether it is on, and when on asks every hour from
 * start whether a day's check is due (`check`), keeping what it learns across restarts.
 */
export const layer = Layer.effect(
  UpdateCheck,
  Effect.gen(function* () {
    const state = yield* setting;
    yield* Console.log(settingLine(state));
    if (state === "off") return UpdateCheck.of({ available: () => Effect.succeed(Option.none()) });
    const path = yield* Path.Path;
    const url = yield* source;
    const deployment = yield* Deployment.Deployment;
    const file = path.join(yield* SelfHosted.dataDir, KEPT_FILE);
    const kept = yield* Ref.make(yield* load(file));
    yield* Server.sweep(
      "update check",
      check(kept, url, file).pipe(Effect.provide(FetchHttpClient.layer)),
      "1 hour"
    );
    return UpdateCheck.of({
      available: (viewer) => Effect.map(Ref.get(kept), (now) => answer(now, viewer, deployment))
    });
  })
);

/**
 * What signed-in pages offer as Update available (`RequireSession.UpdateShown`): `available`, with
 * the command that takes it. It reads what the check keeps in memory, so a page never waits on
 * GitHub or the disk.
 */
export const shown = Layer.effect(
  RequireSession.UpdateShown,
  Effect.map(
    UpdateCheck,
    (check) => (viewer: { readonly role: Users.Role }) =>
      Effect.map(
        check.available(viewer),
        Option.map((update) => ({ ...update, command }))
      )
  )
);
