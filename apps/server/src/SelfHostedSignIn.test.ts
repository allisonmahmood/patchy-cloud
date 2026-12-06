import { inject, vi } from "vitest";
import { assert, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { TestConsole } from "effect/testing";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { ClientDocumentNetwork } from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { Companies, InviteMail, Teams } from "@patchy/companies";
import { Deployment, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Testing from "@patchy/sql/testing";
import * as Server from "./Server.js";

const PUBLIC = "http://patchy.example";
const email = "ada@example.com";
const password = "a password nobody logs";

/** The whole server as the self-hosted entrypoint signs people in, over a fresh database. */
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const storageDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-server-" });
    return Server.layer.pipe(
      Layer.provide([ClientDocumentNetwork.layer, ImapNetwork.layer, ModelsSource.refusing]),
      Layer.provideMerge(Layer.merge(PasswordSignIn.layer, InviteMail.layerFailing)),
      Layer.provideMerge(Companies.layer),
      Layer.provideMerge(Deployment.layerSelfHosted({ reachesPatchysTeam: false })),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(Teams.layer),
      Layer.provideMerge(Testing.layer()),
      // Where wide events and the server's logs are written, for the test to read back.
      Layer.provideMerge(TestConsole.layer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            PATCHY_STORAGE_DIR: storageDir,
            PATCHY_PUBLIC_BASE_URL: PUBLIC,
            PATCHY_SESSION_SECRET: "s".repeat(43),
            PATCHY_COMPANY_DB_ADMIN_URL: inject("postgres").adminUrl,
            PATCHY_COMPANY_DB_URL: inject("postgres").adminUrl,
            PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`
          })
        )
      )
    );
  })
).pipe(Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodeCryptography.layer)));

const send = (path: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    return yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: "manual", ...init })
    );
  });
const post = (path: string, form: Record<string, string>, cookie?: string) =>
  send(path, {
    method: "POST",
    headers: {
      origin: PUBLIC,
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie === undefined ? {} : { cookie })
    },
    body: new URLSearchParams(form).toString()
  });

const methods = ["log", "info", "warn", "error", "debug"] as const;
const text = (parts: ReadonlyArray<unknown>) =>
  parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");

/** A request's wide event, as much of it as says which request it was. */
interface RequestEvent {
  readonly type: "request";
  readonly route: string;
  readonly method: string;
  readonly status: number;
}
const requestEvent = (line: string): RequestEvent | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" &&
      parsed !== null &&
      Reflect.get(parsed, "type") === "request"
      ? (parsed as RequestEvent)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Companies as the seeded template made its own, many to an instance as on Patchy Cloud, for a
 * test's people to have companies of their own; the instance under test still holds one.
 */
const seeding = Companies.make.pipe(Effect.provide(Deployment.layerDevelopment));

/**
 * Every line written while `work` runs: the server's wide events and logs, which go to its
 * `Console`, and anything written to the process's console besides, such as a library's own.
 * Wide events are delivered after their response, so it waits up to five seconds for `expected`,
 * each a request whose event must be among them, and fails naming any that never came.
 */
const written = <A, E, R>(
  work: Effect.Effect<A, E, R>,
  expected: ReadonlyArray<Omit<RequestEvent, "type">>
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lines: Array<string> = [];
      const spies = methods.map((method) =>
        vi.spyOn(console, method).mockImplementation((...parts) => lines.push(text(parts)))
      );
      return { lines, spies };
    }),
    ({ lines }) =>
      Effect.gen(function* () {
        const value = yield* work;
        const server = Effect.map(
          Effect.all([
            TestConsole.logLines,
            TestConsole.infoLines,
            TestConsole.warnLines,
            TestConsole.errorLines,
            TestConsole.debugLines
          ]),
          (all) => all.flat().map((line) => text([line]))
        );
        const missing = (seen: ReadonlyArray<string>) => {
          const events = seen.flatMap((line) => requestEvent(line) ?? []);
          return expected.filter(
            (request) =>
              !events.some(
                (event) =>
                  event.route === request.route &&
                  event.method === request.method &&
                  event.status === request.status
              )
          );
        };
        let seen = yield* server;
        for (let tries = 0; tries < 250 && missing(seen).length > 0; tries += 1) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
          seen = yield* server;
        }
        assert.deepStrictEqual(missing(seen), [], "every expected request's wide event arrived");
        return { value, lines: [...lines, ...seen] };
      }),
    ({ spies }) => Effect.sync(() => spies.forEach((spy) => spy.mockRestore()))
  );

it.layer(layer)("a self-hosted server's sign-in", (it) => {
  it.effect("signs a person in and out, and no line it writes carries the token or password", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { userId } = yield* sql.withTransaction(
        (yield* PasswordSignIn.PasswordSignIn).createAccount({
          email,
          name: "Ada",
          password: Redacted.make(password)
        })
      );
      yield* (yield* seeding).create({
        clerkUserId: userId,
        email,
        userName: "Ada",
        name: "Acme",
        handle: "acme"
      });

      const { value, lines } = yield* written(
        Effect.gen(function* () {
          const door = yield* send("/");
          assert.strictEqual(door.status, 401);
          assert.strictEqual(
            door.headers.get("x-patchy-sign-in-url"),
            `${PUBLIC}/sign-in?return=%2F`
          );
          assert.strictEqual((yield* send("/sign-in?return=%2F")).status, 200);
          assert.strictEqual(
            (yield* post("/sign-in?return=%2F", { email, password: `${password}!` })).status,
            401
          );
          const signedIn = yield* post("/sign-in?return=%2F", { email, password });
          assert.strictEqual(signedIn.status, 303);
          const cookie = (signedIn.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
          const home = yield* send("/", { headers: { cookie } });
          assert.strictEqual(home.status, 200);
          assert.include(yield* Effect.promise(() => home.text()), "Acme");
          assert.strictEqual((yield* post("/logout", {}, cookie)).status, 303);
          assert.strictEqual((yield* send("/", { headers: { cookie } })).status, 401);
          return decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1));
        }),
        // The requests that carried the password, the one that set the cookie, and the sign-out.
        [
          { route: "/sign-in", method: "POST", status: 401 },
          { route: "/sign-in", method: "POST", status: 303 },
          { route: "/logout", method: "POST", status: 303 }
        ]
      );
      // The token, its signed cookie value, and the password, in any of their encodings.
      const [token = ""] = value.split(".");
      assert.isAbove(token.length, 16);
      const secrets = [token, value, encodeURIComponent(value), password];
      for (const line of lines) for (const secret of secrets) assert.notInclude(line, secret);
    })
  );
});
