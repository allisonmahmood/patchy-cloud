import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CURRENT_RELEASE } from "@patchy/api";
import { Deployment } from "@patchy/core";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { body } from "../../../scripts/self-hosted-release-notes.mjs";
import * as UpdateCheck from "./UpdateCheck.js";

const id = Number(/^0\.(\d+)\.0$/.exec(CURRENT_RELEASE)?.[1]);
/** The release `n` after this instance's, or before it when negative. */
const after = (n: number) => `0.${id + n}.0`;
const image = "ghcr.io/example/patchy-self-hosted";
const DAY = 24 * 60 * 60 * 1000;
const start = Date.UTC(2026, 11, 7, 9);

/** A change as scripts/whats-new-json.mjs prints it. */
const change = (title: string, needs: ReadonlyArray<string> = []) => ({
  kind: "New",
  title,
  detail: `${title}, in detail.`,
  needs
});
/** What scripts/whats-new-json.mjs prints, for every release up to `newest`. */
const whatsNew = (newest: number) =>
  Array.from({ length: newest + 3 }, (_, index) => {
    const n = newest - index;
    return {
      release: after(n),
      date: "2026-12-07",
      changes:
        n === newest
          ? [
              change(`Change of ${after(n)}`),
              change("Patchy's servers are faster", ["runByPatchy"]),
              change("Something a later release asks about", ["holdsRobots"])
            ]
          : [change(`Change of ${after(n)}`)]
    };
  });
/** The notes the publishing workflow writes for the release `n` after this instance's. */
const notesOf = (n: number) => body({ release: after(n), image, releases: whatsNew(n) });
/** GitHub's answer for `release`, with `notes`. */
const githubRelease = (release: string, notes: string) =>
  JSON.stringify({
    url: "https://api.github.com/repos/example/patchy/releases/1",
    tag_name: `v${release}`,
    name: `Patchy ${release}`,
    draft: false,
    prerelease: false,
    author: { login: "github-actions[bot]" },
    assets: [],
    body: notes
  });

type Answer = (response: ServerResponse) => void;
const json =
  (text: string, status = 200): Answer =>
  (response) =>
    response.writeHead(status, { "content-type": "application/json" }).end(text);

/**
 * A loopback stand-in for GitHub's API, answering each request with the next of `answers`, and
 * recording it.
 */
const standIn = Effect.gen(function* () {
  const requests: Array<{ readonly url: string; readonly headers: IncomingHttpHeaders }> = [];
  const answers: Array<Answer> = [];
  /** The request a test waits for, if one does. */
  let asked: Deferred.Deferred<void> | undefined;
  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const server = createServer((request, response) => {
        requests.push({ url: request.url ?? "", headers: request.headers });
        if (asked !== undefined) Deferred.doneUnsafe(asked, Effect.void);
        const next = answers.shift();
        // Unanswered, a request waits, as a slow GitHub does.
        if (next !== undefined) next(response);
      });
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      })
  );
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/example/patchy/releases/latest`;
  return {
    url,
    requests,
    answer: (...next: ReadonlyArray<Answer>) => answers.push(...next),
    /** Waits for the next request to arrive. */
    asked: Effect.map(Deferred.make<void>(), (done) => {
      asked = done;
      return Deferred.await(done);
    })
  };
});

const selfHosted = Effect.provide(
  Effect.service(Deployment.Deployment),
  Deployment.layerSelfHosted({ reachesPatchysTeam: true })
);

/** A check on a data directory of its own, starting from nothing kept, with its log lines. */
const checker = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-update-check-" });
  const file = path.join(dir, "update-check.json");
  const kept = yield* Ref.make<Parameters<typeof UpdateCheck.answer>[0]>({
    checkedOn: "",
    latest: null
  });
  const lines: Array<string> = [];
  const stdout = yield* Console.Console;
  const check = (url: string) =>
    UpdateCheck.check(kept, url, file).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(Console.Console, {
        ...stdout,
        log: (text: string) => {
          lines.push(text);
        }
      })
    );
  return { kept, file, lines, check };
});

it.layer(NodeServices.layer)("the update check", (it) => {
  it.effect("tells an admin what changed in each release they lack, and a member nothing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { kept, lines, check } = yield* checker;
      github.answer(json(githubRelease(after(2), notesOf(2))));
      yield* check(github.url);
      const deployment = yield* selfHosted;
      const now = yield* Ref.get(kept);
      expect(UpdateCheck.answer(now, { role: "admin" }, deployment)).toEqual(
        Option.some({
          running: CURRENT_RELEASE,
          latest: after(2),
          releases: [
            {
              release: after(2),
              date: "2026-12-07",
              // Not what only Patchy Cloud has, nor what this release can't answer.
              changes: [
                {
                  kind: "New",
                  title: `Change of ${after(2)}`,
                  detail: `Change of ${after(2)}, in detail.`
                }
              ]
            },
            {
              release: after(1),
              date: "2026-12-07",
              changes: [
                {
                  kind: "New",
                  title: `Change of ${after(1)}`,
                  detail: `Change of ${after(1)}, in detail.`
                }
              ]
            }
          ],
          complete: true
        })
      );
      expect(UpdateCheck.answer(now, { role: "member" }, deployment)).toEqual(Option.none());
      expect(lines).toEqual([
        `Patchy ${after(2)} is out; this instance runs ${CURRENT_RELEASE}. To update it, run sh update.sh beside its compose.yaml.`
      ]);
      // GitHub's own headers and a bare user agent: nothing about the instance, no trace.
      const [request] = github.requests;
      expect(request?.url).toBe("/repos/example/patchy/releases/latest");
      expect(request?.headers["user-agent"]).toBe("patchy");
      expect(request?.headers.accept).toBe("application/vnd.github+json");
      expect(request?.headers["x-github-api-version"]).toBe("2022-11-28");
      for (const header of ["traceparent", "b3", "cookie", "authorization"])
        expect(request?.headers[header]).toBeUndefined();
    })
  );

  it.effect("asks once a UTC day, and keeps what it learned across a restart", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { kept, file, check } = yield* checker;
      github.answer(
        json(githubRelease(after(1), notesOf(1))),
        json(githubRelease(after(2), notesOf(2)))
      );
      yield* check(github.url);
      yield* TestClock.adjust(10 * 60 * 60 * 1000);
      yield* check(github.url);
      expect(github.requests).toHaveLength(1);
      // A restart reads the kept file and asks nothing more today.
      const fs = yield* FileSystem.FileSystem;
      expect(JSON.parse(yield* fs.readFileString(file))).toEqual(yield* Ref.get(kept));
      yield* TestClock.adjust(DAY);
      yield* check(github.url);
      expect(github.requests).toHaveLength(2);
      expect((yield* Ref.get(kept)).latest?.release).toBe(after(2));
    })
  );

  it.effect("finds no update in the same release or an older one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { kept, lines, check } = yield* checker;
      const deployment = yield* selfHosted;
      for (const [n, release] of [after(0), after(-1)].entries()) {
        yield* TestClock.setTime(start + n * DAY);
        github.answer(json(githubRelease(release, body({ release, image, releases: null }))));
        yield* check(github.url);
        expect(UpdateCheck.answer(yield* Ref.get(kept), { role: "admin" }, deployment)).toEqual(
          Option.none()
        );
      }
      expect(lines).toEqual([]);
    })
  );

  it.effect(
    "keeps what it knew through a refusal, a malformed, oversized or slow answer, and asks again the next day",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(start);
        const github = yield* standIn;
        const { kept, lines, check } = yield* checker;
        github.answer(json(githubRelease(after(1), notesOf(1))));
        yield* check(github.url);
        const known = (yield* Ref.get(kept)).latest;
        expect(known?.release).toBe(after(1));
        lines.length = 0;

        const twice = (text: string) => text + text.slice(0, -1);
        const refusals: ReadonlyArray<readonly [Answer, string]> = [
          [json('{"message":"API rate limit exceeded"}', 403), "GitHub answered 403"],
          [json('{"message":"Not Found"}', 404), "GitHub answered 404"],
          [json("<html>not json</html>"), "its answer wasn't a release it can read"],
          [
            json(JSON.stringify({ tag_name: "latest", draft: false, prerelease: false, body: "" })),
            "its answer wasn't a release it can read"
          ],
          [
            json(
              JSON.stringify({ tag_name: `v${after(3)}`, draft: true, prerelease: false, body: "" })
            ),
            "its answer wasn't a release it can read"
          ],
          [json("x".repeat(2 * 1024 * 1024)), "its answer was over 1 MiB"],
          [
            // Two sets of notes: one could be a change's own text pretending to be them.
            json(githubRelease(after(3), twice(notesOf(3)))),
            "its notes weren't notes it can read"
          ],
          [json(githubRelease(after(3), notesOf(4))), "its notes weren't notes it can read"],
          [
            (response) =>
              response.writeHead(302, { location: "https://elsewhere.example/latest" }).end(),
            "GitHub redirected it to another address"
          ]
        ];
        for (const [n, [answer, reason]] of refusals.entries()) {
          yield* TestClock.setTime(start + (n + 1) * DAY);
          github.answer(answer);
          yield* check(github.url);
          expect(lines.at(-1)).toBe(
            `The update check couldn't learn the newest release: ${reason}. It asks again tomorrow.`
          );
          expect((yield* Ref.get(kept)).latest).toEqual(known);
          // Refused today, it asks nothing more until tomorrow.
          yield* check(github.url);
        }
        expect(github.requests).toHaveLength(refusals.length + 1);

        // GitHub never answers: it gives up after ten seconds.
        yield* TestClock.setTime(start + 20 * DAY);
        const asked = yield* github.asked;
        const checking = yield* Effect.forkChild(check(github.url));
        yield* asked;
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(checking);
        expect(lines.at(-1)).toBe(
          "The update check couldn't learn the newest release: GitHub didn't answer within 10 seconds. It asks again tomorrow."
        );
        expect((yield* Ref.get(kept)).latest).toEqual(known);
      })
  );

  it.effect("follows a redirect on GitHub's own origin", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { kept, check } = yield* checker;
      github.answer(
        (response) =>
          response.writeHead(301, { location: "/repositories/1/releases/latest" }).end(),
        json(githubRelease(after(1), notesOf(1)))
      );
      yield* check(github.url);
      expect(github.requests.map((request) => request.url)).toEqual([
        "/repos/example/patchy/releases/latest",
        "/repositories/1/releases/latest"
      ]);
      expect((yield* Ref.get(kept)).latest?.release).toBe(after(1));
    })
  );

  it.effect("still offers the update when the newest release alone exceeds the notes budget", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { kept, check } = yield* checker;
      const release = after(1);
      const changes = Array.from({ length: 50 }, (_, index) => ({
        ...change(`Change ${index}`),
        detail: "界".repeat(1000)
      }));
      const notes = body({ release, image, releases: [{ release, date: "2026-12-07", changes }] });
      expect(Buffer.byteLength(notes)).toBeLessThanOrEqual(125_000);
      expect(notes).toContain("Change 0");
      expect(notes).toContain("remaining changes");
      expect(notes).not.toContain("patchy-whats-new:");
      github.answer(json(githubRelease(release, notes)));
      yield* check(github.url);
      const available = UpdateCheck.answer(
        yield* Ref.get(kept),
        { role: "admin" },
        yield* selfHosted
      );
      expect(Option.getOrThrow(available)).toMatchObject({
        latest: release,
        complete: false,
        releases: []
      });
    })
  );

  it.effect("says it lists only part when the instance is older than the notes reach", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { kept, check } = yield* checker;
      const notes = notesOf(2).replace(
        /<!-- patchy-whats-new:1 (\S+) -->/,
        (_, encoded: string) => {
          const read = JSON.parse(Buffer.from(encoded, "base64").toString());
          const cut = { ...read, after: after(1), releases: read.releases.slice(0, 1) };
          return `<!-- patchy-whats-new:1 ${Buffer.from(JSON.stringify(cut)).toString("base64")} -->`;
        }
      );
      github.answer(json(githubRelease(after(2), notes)));
      yield* check(github.url);
      const available = UpdateCheck.answer(
        yield* Ref.get(kept),
        { role: "admin" },
        yield* selfHosted
      );
      expect(
        Option.map(available, ({ releases, complete }) => ({
          releases: releases.map((entry) => entry.release),
          complete
        }))
      ).toEqual(Option.some({ releases: [after(2)], complete: false }));
    })
  );

  it.effect("refuses notes with a character that reorders the text around it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { kept, lines, check } = yield* checker;
      // A right-to-left mark, which isn't among the embedding and isolate characters.
      const notes = notesOf(1).replace(
        /<!-- patchy-whats-new:1 (\S+) -->/,
        (_, encoded: string) => {
          const read = JSON.parse(Buffer.from(encoded, "base64").toString());
          read.releases[0].changes[0].title = "Looks \u{200F}reversed";
          return `<!-- patchy-whats-new:1 ${Buffer.from(JSON.stringify(read)).toString("base64")} -->`;
        }
      );
      github.answer(json(githubRelease(after(1), notes)));
      yield* check(github.url);
      expect(lines).toEqual([
        "The update check couldn't learn the newest release: its notes weren't notes it can read. It asks again tomorrow."
      ]);
      expect((yield* Ref.get(kept)).latest).toBeNull();
    })
  );

  it.effect("lets go of a refusal or a redirect that keeps sending as it returns", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { check } = yield* checker;
      for (const [n, status] of [403, 302].entries()) {
        yield* TestClock.setTime(start + n * DAY);
        const closed = yield* Deferred.make<void>();
        github.answer((response) => {
          response.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
          response.writeHead(status, {
            "content-type": "application/json",
            location: "https://elsewhere.example/latest"
          });
          // Never ends: a body sent for as long as anyone reads it.
          response.write(" ".repeat(64 * 1024));
        });
        yield* check(github.url);
        yield* Deferred.await(closed).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
      }
    })
  );

  it.effect("keeps the transport's failure as the cause behind its one line", () =>
    Effect.gen(function* () {
      const failed = yield* UpdateCheck.ask(
        "http://127.0.0.1:1/repos/example/patchy/releases/latest"
      ).pipe(Effect.provide(FetchHttpClient.layer), Effect.flip);
      expect(failed.message).toBe(
        "The update check couldn't learn the newest release: GitHub didn't answer. It asks again tomorrow."
      );
      expect(failed.cause).toBeDefined();
    })
  );

  it.effect("writes what it learned whole and private, leaving nothing beside it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const { file, check } = yield* checker;
      github.answer(json(githubRelease(after(1), notesOf(1))));
      yield* check(github.url);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.readDirectory(path.dirname(file))).toEqual(["update-check.json"]);
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
    })
  );

  it.effect("reads the kept file only up to 2 MiB, counting a larger one as nothing asked", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const fs = yield* FileSystem.FileSystem;
      const today = new Date(start).toISOString().slice(0, 10);
      const keptToday = JSON.stringify({ checkedOn: today, latest: null });
      const asksAtStart = (padding: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-update-check-kept-" });
            // Kept today, so a start that reads it asks nothing; JSON allows the trailing spaces.
            yield* fs.writeFileString(`${dir}/update-check.json`, keptToday + " ".repeat(padding));
            const before = github.requests.length;
            github.answer(json(githubRelease(after(1), notesOf(1))));
            yield* Layer.build(
              UpdateCheck.layer.pipe(
                Layer.provide(Deployment.layerSelfHosted({ reachesPatchysTeam: true })),
                Layer.provide(
                  ConfigProvider.layer(
                    ConfigProvider.fromUnknown({
                      PATCHY_UPDATE_CHECK_URL: github.url,
                      PATCHY_DATA_DIR: dir
                    })
                  )
                )
              )
            );
            // The day's check, if it asks, asks as the layer starts.
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 300)));
            return github.requests.length > before;
          })
        );
      expect(yield* asksAtStart(1024)).toBe(false);
      expect(yield* asksAtStart(3 * 1024 * 1024)).toBe(true);
    })
  );

  it.effect("asks nothing and answers nothing when PATCHY_UPDATE_CHECK=off", () =>
    Effect.gen(function* () {
      const github = yield* standIn;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-update-check-off-" });
      const available = yield* Effect.flatMap(Effect.service(UpdateCheck.UpdateCheck), (check) =>
        check.available({ role: "admin" })
      ).pipe(
        Effect.provide(
          UpdateCheck.layer.pipe(
            Layer.provide(Deployment.layerSelfHosted({ reachesPatchysTeam: true })),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  PATCHY_UPDATE_CHECK: "off",
                  PATCHY_UPDATE_CHECK_URL: github.url,
                  PATCHY_DATA_DIR: dir
                })
              )
            )
          )
        )
      );
      expect(available).toEqual(Option.none());
      expect(github.requests).toEqual([]);
      expect(yield* fs.exists(`${dir}/update-check.json`)).toBe(false);
    })
  );

  it.effect("asks as it starts when on, and refuses a setting it doesn't know", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const github = yield* standIn;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-update-check-on-" });
      const environment = (setting: string) =>
        UpdateCheck.layer.pipe(
          Layer.provide(Deployment.layerSelfHosted({ reachesPatchysTeam: true })),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                PATCHY_UPDATE_CHECK: setting,
                PATCHY_UPDATE_CHECK_URL: github.url,
                PATCHY_DATA_DIR: dir
              })
            )
          )
        );
      github.answer(json(githubRelease(after(1), notesOf(1))));
      const asked = yield* github.asked;
      const available = yield* Effect.scoped(
        Effect.gen(function* () {
          const check = yield* Effect.provide(
            Effect.service(UpdateCheck.UpdateCheck),
            yield* Layer.build(environment("on"))
          );
          yield* asked;
          // The day's check finishes writing what it learned.
          for (
            let tries = 0;
            tries < 100 && !(yield* fs.exists(`${dir}/update-check.json`));
            tries++
          )
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
          return yield* check.available({ role: "admin" });
        })
      );
      expect(Option.map(available, (update) => update.latest)).toEqual(Option.some(after(1)));
      const refused = yield* Effect.scoped(Layer.build(environment("yes"))).pipe(Effect.flip);
      expect(String(refused)).toContain("PATCHY_UPDATE_CHECK");
    })
  );
});
