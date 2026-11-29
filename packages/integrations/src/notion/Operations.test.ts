import { assert, it } from "@effect/vitest";
import {
  CURRENT_RELEASE,
  WIRE_VERSION,
  decodeRecent,
  encodeRecent,
  type NotionAccess
} from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import { Teams } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import { RuntimeLog } from "@patchy/runtime";
import { Binding, Runtime } from "@patchy/runtime/core";
import * as Testing from "@patchy/sql/testing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ConnectionStore from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";
import * as SqlConnectionStore from "../SqlConnectionStore.js";
import * as AttioSource from "../attio/Source.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as PostgresSource from "../postgres/Source.js";
import * as PostHogSource from "../posthog/Source.js";
import * as GithubTest from "../test/github.js";
import * as ImapTest from "../test/imap.js";
import * as NotionDouble from "../test/notion.js";
import * as Operations from "./Operations.js";
import * as Source from "./Source.js";

/**
 * When a published patch's Notion call may reach Notion: only through a connection that is still
 * connected once the call holds its slot. Each case counts what reached the sender.
 */

const who = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
const fixture = SqlConnectionStore.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      CredentialKeys.layerFromKeys(Redacted.make(`test:${Buffer.alloc(32, 7).toString("base64")}`)),
      RuntimeLog.layer,
      // Never called: these tests connect only Notion.
      Layer.succeed(
        PostgresSource.Source,
        PostgresSource.Source.of({
          test: () => Effect.die("no Postgres here"),
          inspect: () => Effect.die("no Postgres here")
        })
      ),
      PostHogSource.layer,
      PidgeonSource.layer,
      AttioSource.layer,
      // Connect discovers through the offline workspace.
      NotionDouble.layer,
      ImapTest.offline,
      GithubTest.unconfigured
    )
  ),
  Layer.provideMerge(Teams.layer),
  Layer.provideMerge(Testing.layer()),
  Layer.provideMerge(NodeCryptography.layer)
);

type Viewer = NonNullable<Binding.Binding["Service"]["identity"]>;
const viewer: Viewer = {
  user: { id: who.userId, name: "Dev", email: "dev@patchy.local" },
  company: { id: who.companyId, name: "Patchy Dev", handle: "patchy-dev" },
  admin: false
};
const binding = (connection: ConnectionStore.Connection) =>
  Binding.Binding.of({
    companyId: who.companyId,
    patchId: "notionpatch01",
    versionId: "ver_aaaaaaaaaaaaaaaaaaaaaaaa",
    wireVersion: WIRE_VERSION,
    scope: "company",
    correlationId: "notion-test",
    principal: { userId: viewer.user.id },
    identity: viewer,
    reauthorize: Effect.succeed(viewer),
    manifest: {
      manifestVersion: 1,
      release: CURRENT_RELEASE,
      tier: 2,
      tables: {},
      files: {},
      uses: {
        tasks: { kind: "notion", handle: connection.handle, id: connection.id, revision: 1 }
      }
    }
  });

/** Waits, on the real clock, for work a test can't join. */
const eventually = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 400; tries++) {
      if (done()) return;
      yield* TestClock.withLive(Effect.sleep("5 millis"));
    }
    return assert.fail("It never happened.");
  });

let made = 0;
/**
 * A connected Notion connection at `access`, and the handlers over a source with one slot per bot
 * whose sender counts each request and, when `hold` is set, waits for it before answering.
 */
const setup = Effect.fnUntraced(function* (access: NotionAccess = "read") {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO patches (id, company_id, owner_user_id, title, name) VALUES ('notionpatch01', ${who.companyId}, ${who.userId}, 'Notion operations', 'notionpatch01') ON CONFLICT (id) DO NOTHING`;
  const store = yield* ConnectionStore.ConnectionStore;
  const connection = yield* store.connect({
    ...who,
    integration: "notion",
    handle: `tasks${++made}`,
    description: "Tasks",
    credentials: Source.connectSecret({ key: NotionDouble.internalToken, access })
  });
  const slots = yield* Source.make.pipe(
    Effect.provideService(ContractLimits.overrides, { "notion.calls.concurrent": 1 }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Sent past the counting sender."))
    )
  );
  const sent: string[] = [];
  const held: { hold?: Deferred.Deferred<void> } = {};
  const source = Source.Source.of({
    ...slots,
    send: (_key, request) =>
      Effect.gen(function* () {
        sent.push(`${request.method} ${request.url}`);
        if (held.hold !== undefined) yield* Deferred.await(held.hold);
        return { results: [], has_more: false, next_cursor: null };
      })
  });
  const handlers = yield* Operations.makeHandlers.pipe(
    Effect.provideService(Source.Source, source)
  );
  const call = (op: keyof typeof handlers, args: Record<string, unknown>) =>
    handlers[op]
      .run({ connection: "tasks", ...args })
      .pipe(Effect.provideService(Binding.Binding, binding(connection)));
  const disconnect = store.disconnect({ ...who, id: connection.id });
  const readOnly = store.rotate({
    ...who,
    id: connection.id,
    credentials: Source.changeSecret({ access: "read" })
  });
  return { call, disconnect, readOnly, sent, held, connection };
});
const create = { source: "Tasks", properties: { Name: "Review signage" } };

it.layer(fixture)("Notion operations", (it) => {
  it.effect("refuses a call through a disconnected connection with nothing sent", () =>
    Effect.gen(function* () {
      const { call, disconnect, sent } = yield* setup();
      yield* call("notion.listPeople", {});
      assert.deepStrictEqual(sent, ["GET /users"]);
      yield* disconnect;
      const refused = yield* call("notion.listPeople", {}).pipe(Effect.flip);
      assert.include(Runtime.toFailure(refused), { code: "access_denied" });
      assert.lengthOf(sent, 1);
    })
  );

  it.effect("refuses a call that waited for its slot while the connection was disconnected", () =>
    Effect.gen(function* () {
      const { call, disconnect, sent, held } = yield* setup();
      held.hold = yield* Deferred.make<void>();
      const holding = yield* call("notion.listPeople", {}).pipe(Effect.forkChild);
      yield* eventually(() => sent.length === 1);
      // The only slot is taken, so this call waits for it.
      const queued = yield* call("notion.listPeople", {}).pipe(Effect.flip, Effect.forkChild);
      yield* disconnect;
      yield* Deferred.succeed(held.hold, undefined);
      yield* Fiber.join(holding);
      assert.include(Runtime.toFailure(yield* Fiber.join(queued)), { code: "access_denied" });
      assert.lengthOf(sent, 1);
    })
  );

  it.effect("refuses a write through a read connection with nothing sent", () =>
    Effect.gen(function* () {
      const { call, sent } = yield* setup("read");
      const refused = yield* call("notion.create", create).pipe(Effect.flip);
      assert.include(Runtime.toFailure(refused), { code: "access_denied" });
      assert.lengthOf(sent, 0);
    })
  );

  it.effect("refuses a write that waited for its slot while the connection became read-only", () =>
    Effect.gen(function* () {
      const { call, readOnly, sent, held } = yield* setup("write");
      held.hold = yield* Deferred.make<void>();
      const holding = yield* call("notion.listPeople", {}).pipe(Effect.forkChild);
      yield* eventually(() => sent.length === 1);
      const queued = yield* call("notion.create", create).pipe(Effect.flip, Effect.forkChild);
      yield* readOnly;
      yield* Deferred.succeed(held.hold, undefined);
      yield* Fiber.join(holding);
      assert.include(Runtime.toFailure(yield* Fiber.join(queued)), { code: "access_denied" });
      assert.deepStrictEqual(sent, ["GET /users"]);
    })
  );

  it.effect("simulates all four writes locally, including dev ids, without provider access", () =>
    Effect.gen(function* () {
      const { connection } = yield* setup("write");
      const metadata = yield* (yield* ConnectionStore.ConnectionStore).snapshot(
        who.companyId,
        connection.id,
        1
      );
      if (metadata.integration !== "notion") return assert.fail("Expected Notion");
      const lines: string[] = [];
      const handlers = yield* Operations.devHandlers(
        { apiUrl: "http://127.0.0.1:1", token: Option.none() },
        {
          tasks: {
            declaration: {
              kind: "notion",
              id: connection.id,
              handle: connection.handle,
              revision: 1
            },
            snapshot: metadata.snapshot
          }
        },
        (write) =>
          Effect.sync(() => {
            lines.push(write.summary);
          })
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Simulation reached the provider"))
        )
      );
      const call = (op: keyof typeof handlers, args: Record<string, unknown>) =>
        handlers[op]
          .run({ connection: "tasks", ...args })
          .pipe(Effect.provideService(Binding.Binding, binding(connection)));
      const made = yield* call("notion.create", create);
      assert.isObject(made);
      const id = (made as { id: string }).id;
      assert.match(id, /^dev_/);
      assert.deepEqual(
        yield* call("notion.update", { source: "Tasks", id, properties: { Name: "private" } }),
        { id }
      );
      assert.deepEqual(yield* call("notion.trash", { source: "Tasks", id }), { id, inTrash: true });
      assert.deepEqual(yield* call("notion.restore", { source: "Tasks", id }), {
        id,
        inTrash: false
      });
      assert.lengthOf(lines, 4);
      assert.notInclude(lines.join(" "), "private");
    })
  );

  it("labels a write by its data source, row and property names, never a value", () => {
    assert.strictEqual(
      decodeRecent(
        encodeRecent(
          Operations.recent("update").parts({
            source: "Tasks",
            id: "20000000-0000-4000-8000-000000000001",
            properties: { Name: "Confidential plan", Status: "Done" }
          })
        )
      ),
      "update Tasks 20000000-0000-4000-8000-000000000001 Name Status"
    );
  });

  it("labels a list by its data source and property names, never a value or search text", () => {
    assert.strictEqual(
      decodeRecent(
        encodeRecent(
          Operations.recent("listRows").parts({
            source: "Tasks",
            eq: { Status: "Confidential plan" },
            contains: { Name: "secret" },
            range: { property: "Due", gte: "2026-01-01" },
            orderBy: { property: "createdTime" },
            select: ["Name"]
          })
        )
      ),
      "listRows Tasks Status Name Due createdTime"
    );
    assert.deepEqual(Operations.recent("search").parts({ text: "secret" }), ["search"]);
  });
});

it("keeps a row id and property names when a source label is omitted", () => {
  assert.equal(
    decodeRecent(
      encodeRecent(
        Operations.recent("update").parts({
          source: "Q&A",
          id: "20000000-0000-4000-8000-000000000001",
          properties: { Name: "secret" }
        })
      )
    ),
    "update 20000000-0000-4000-8000-000000000001 Name"
  );
});

it("names the operation first, so a read, a trash and a restore of one row read apart", () => {
  const id = "20000000-0000-4000-8000-000000000001";
  const line = (name: "getRow" | "trash" | "restore" | "markdown", args: object) =>
    decodeRecent(encodeRecent(Operations.recent(name).parts(args)));
  assert.deepEqual(
    [
      line("getRow", { source: "Tasks", id }),
      line("trash", { source: "Tasks", id }),
      line("restore", { source: "Tasks", id }),
      line("markdown", { id })
    ],
    [`getRow Tasks ${id}`, `trash Tasks ${id}`, `restore Tasks ${id}`, `markdown ${id}`]
  );
});
