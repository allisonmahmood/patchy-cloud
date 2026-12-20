// @effect-diagnostics nodeBuiltinImport:off -- the door answers only its own Host, which fetch never sends.
/**
 * Requests and feedback on a server built as the self-hosted entrypoint builds it: its settings,
 * its deployment, the relay and the heartbeat, with a recording receiver in place of Patchy's
 * analytics. With nothing set, what the CLI, the dashboard and Patchy MCP send reaches Patchy's
 * team as events with exactly their fields, and each surface says whether the team was confirmed
 * to have it; with `PATCHY_FEEDBACK=off`, or no receiver key, nothing offers them and nothing is
 * sent.
 */
import { request } from "node:http";
import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Struct from "effect/Struct";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { inject } from "vitest";
import * as RecordingReceiver from "@patchy/analytics/testing";
import { CURRENT_RELEASE } from "@patchy/api";
import { AgentConnections, ClientDocumentNetwork, MachineTokens } from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { Companies, InviteMail, Teams } from "@patchy/companies";
import { Deployment, NodeCryptography } from "@patchy/core";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import * as Testing from "@patchy/sql/testing";
import * as Heartbeat from "./Heartbeat.js";
import * as SelfHosted from "./SelfHosted.js";
import * as Server from "./Server.js";

const PUBLIC = "http://patchy.example";
const password = "a password nobody logs";
const turnedOff =
  "Requests and feedback are turned off on this Patchy, so nothing sent from it reaches Patchy's team.";

/** The recording receiver standing in for Patchy's analytics. */
class Recorder extends Context.Service<Recorder, RecordingReceiver.RecordingReceiver>()(
  "@patchy/server/test/Recorder"
) {}

/**
 * The whole self-hosted server over `environment`, as `selfhost.ts` builds it: its settings over
 * the environment, the deployment they decide, the relay beneath the server and the heartbeat
 * after it. `keyed` gives the image a receiver key; the receiver's address is always the
 * recording receiver's.
 */
const instance = (environment: Record<string, string>, keyed = true) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-feedback-" });
      const recorder = yield* RecordingReceiver.make("accept");
      const settings = SelfHosted.settings({ root: "/nonexistent", self: "/nonexistent" }).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ...(keyed ? { PATCHY_RECEIVER_KEY: "phc_test" } : {}),
              PATCHY_RECEIVER_HOST: recorder.url,
              PATCHY_DATA_DIR: dataDir,
              PATCHY_PUBLIC_BASE_URL: PUBLIC,
              PATCHY_SESSION_SECRET: "s".repeat(43),
              PATCHY_COMPANY_DB_ADMIN_URL: inject("postgres").adminUrl,
              PATCHY_COMPANY_DB_URL: inject("postgres").adminUrl,
              PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`,
              ...environment
            })
          )
        )
      );
      return Heartbeat.layer.pipe(
        Layer.provide(SelfHosted.receiver),
        Layer.provideMerge(Server.layer),
        Layer.provide([
          ClientDocumentNetwork.layer,
          ImapNetwork.layer,
          ModelsSource.refusing,
          SelfHosted.relay
        ]),
        Layer.provideMerge(Layer.merge(PasswordSignIn.layer, InviteMail.layerFailing)),
        Layer.provideMerge(
          Layer.mergeAll(Companies.layer, AgentConnections.layer, MachineTokens.layer)
        ),
        Layer.provideMerge(SelfHosted.deployment),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Teams.layer),
        Layer.provideMerge(Testing.layer()),
        Layer.provideMerge(Layer.succeed(Recorder, recorder)),
        Layer.provide(settings)
      );
    })
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptography.layer)));

/** The server's own address, for a request from this process. */
const origin = Effect.gen(function* () {
  const { address } = yield* HttpServer.HttpServer;
  if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
  return `http://127.0.0.1:${address.port}`;
});

/** One request from this process, answered with its status, body and receipt cookie. */
const send = (path: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const base = yield* origin;
    const response = yield* Effect.promise(() =>
      fetch(`${base}${path}`, { redirect: "manual", ...init })
    );
    const receipt = response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("patchy_receipt="))
      ?.split(";")[0]
      ?.slice("patchy_receipt=".length);
    return {
      status: response.status,
      location: response.headers.get("location") ?? undefined,
      body: yield* Effect.promise(() => response.text()),
      receipt:
        receipt === undefined
          ? undefined
          : (JSON.parse(Buffer.from(receipt, "base64url").toString("utf8")) as { t: string }).t
    };
  });

/** A POST over Node's own client, which sends the `Host` given, as fetch never does. */
const posted = (path: string, headers: Record<string, string>, body: string) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected a TCP listener");
    return yield* Effect.callback<string>((resume) => {
      const sent = request(
        { host: "127.0.0.1", port: address.port, path, method: "POST", headers },
        (response) => {
          let text = "";
          response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          response.on("end", () => resume(Effect.succeed(text)));
        }
      );
      sent.end(body);
      return Effect.sync(() => sent.destroy());
    });
  });

/**
 * Companies as the seeded template made its own, many to an instance as on Patchy Cloud, for a
 * test's people to have companies of their own; the instance under test still holds one.
 */
const seeding = Companies.make.pipe(Effect.provide(Deployment.layerDevelopment));

/**
 * Ada, the admin of a company named for `key` with agent access on, signed in, with the CLI's
 * token and two agent connections: one Claude Code, whose name is one the CLI detects, and one
 * named by its company.
 */
const ada = Effect.fn("SelfHostedFeedback.ada")(function* (key: string) {
  const email = `ada-${key}@example.com`;
  const sql = yield* SqlClient.SqlClient;
  const { userId } = yield* sql.withTransaction(
    (yield* PasswordSignIn.PasswordSignIn).createAccount({
      email,
      name: "Ada",
      password: Redacted.make(password)
    })
  );
  const { company, user } = yield* (yield* seeding).create({
    clerkUserId: userId,
    email,
    userName: "Ada",
    name: `Acme ${key}`,
    handle: `acme-${key}`
  });
  // Her agents reach the door only once an admin turns agent access on.
  yield* sql`UPDATE companies SET agent_access_on = true WHERE id = ${company.id}`;
  const base = yield* origin;
  const signedIn = yield* Effect.promise(() =>
    fetch(`${base}/sign-in?return=%2F`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: PUBLIC, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email, password }).toString()
    })
  );
  assert.strictEqual(signedIn.status, 303);
  const cookie = (signedIn.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
  const { token } = yield* (yield* MachineTokens.MachineTokens).mint({
    userId: user.id,
    name: "Ada's laptop"
  });
  const connections = yield* AgentConnections.AgentConnections;
  const claude = yield* connections.create({
    userId: user.id,
    clientId: "https://claude.ai/oauth/claude-code-client-metadata",
    clientName: "Claude Code"
  });
  const own = yield* connections.create({
    userId: user.id,
    clientId: "https://agents.acme.example/metadata",
    clientName: "Acme's own bot"
  });
  return {
    cookie,
    token,
    claude: claude.tokens.accessToken,
    own: own.tokens.accessToken
  } satisfies Ada;
});

/** Ada's ways in: her browser's cookie, her CLI's token and her two agents' tokens. */
interface Ada {
  readonly cookie: string;
  readonly token: string;
  readonly claude: string;
  readonly own: string;
}

/** `patchy request` or `patchy feedback` as Codex and Claude Code run them: the API's answer. */
const cli = (
  person: Ada,
  route: "/api/requests" | "/api/feedback",
  body: Record<string, string>,
  agent = route === "/api/requests" ? "claude-code" : "codex"
) =>
  Effect.map(
    send(route, {
      method: "POST",
      headers: {
        authorization: `Bearer ${person.token}`,
        "content-type": "application/json",
        "patchy-cli": `0.51.0 ${route === "/api/requests" ? "request" : "feedback"} ${agent}`
      },
      body: JSON.stringify(body)
    }),
    ({ status, body: answer }) => ({
      status,
      answer: JSON.parse(answer) as Record<string, unknown>
    })
  );

/** Tell Patchy's panel sending `kind` with `text`: the markup it shows in place. */
const panel = (person: Ada, kind: "request" | "feedback", text: string) =>
  send("/feedback", {
    method: "POST",
    headers: {
      cookie: person.cookie,
      origin: PUBLIC,
      "patchy-panel": "tell",
      "content-type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({ kind, text }).toString()
  });

/** One JSON-RPC call at Patchy MCP's door with an agent connection's token. */
const mcp = (accessToken: string, method: string, params: Record<string, unknown>) =>
  posted(
    "/mcp",
    {
      host: new URL(PUBLIC).host,
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18"
    },
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  ).pipe(
    Effect.map(
      (body) =>
        JSON.parse(body) as {
          readonly result?: Record<string, unknown>;
          readonly error?: { readonly message: string };
        }
    )
  );

/** `tell_patchy` at the door: its structured answer, or its refusal. */
const tell = (accessToken: string, args: Record<string, string>) =>
  Effect.map(
    mcp(accessToken, "tools/call", { name: "tell_patchy", arguments: args }),
    (answer) =>
      (answer.result ?? answer.error) as {
        readonly isError?: true;
        readonly structuredContent?: Record<string, unknown>;
        readonly message?: string;
      }
  );

/** The events the receiver has had since `from`, but the heartbeat's, which comes on its own. */
const since = (recorder: RecordingReceiver.RecordingReceiver, from: number) =>
  recorder.received.slice(from).filter(({ event }) => event !== "instance.heartbeat");

/** An event's own fields, without the two PostHog properties every event carries. */
const fields = ({ properties }: RecordingReceiver.Received) =>
  Struct.omit(properties, ["$geoip_disable", "$ip"]);

it.layer(instance({}))("requests and feedback on a self-hosted instance with nothing set", (it) => {
  it.effect(
    "reach Patchy's team from the CLI, the dashboard and Patchy MCP with exactly their fields",
    () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const person = yield* ada("sends");
        const from = recorder.received.length;

        const cliRequest = yield* cli(person, "/api/requests", {
          text: "Gmail integration",
          why: "Sales reads replies"
        });
        const cliFeedback = yield* cli(person, "/api/feedback", { text: "publish said nothing" });
        const pageRequest = yield* panel(person, "request", "Calendar integration");
        const pageFeedback = yield* panel(person, "feedback", "The People page is slow");
        const mcpRequest = yield* tell(person.claude, {
          kind: "request",
          text: "Slack integration",
          why: "Support lives in Slack"
        });
        const mcpFeedback = yield* tell(person.own, {
          kind: "feedback",
          text: "find_patches missed a patch"
        });

        // Every surface says what Patchy Cloud's says, and the wire says Patchy's team has it.
        assert.strictEqual(cliRequest.status, 201);
        assert.include(cliRequest.answer, { ok: true, reachedPatchysTeam: "confirmed" });
        assert.strictEqual(cliFeedback.status, 201);
        assert.include(cliFeedback.answer, { ok: true, reachedPatchysTeam: "confirmed" });
        assert.include(pageRequest.body, "Request sent: Calendar integration");
        assert.include(pageFeedback.body, "Feedback sent");
        for (const page of [pageRequest, pageFeedback]) {
          assert.strictEqual(page.status, 200);
          assert.notInclude(page.body, "saved here");
        }
        for (const answer of [mcpRequest, mcpFeedback]) {
          assert.include(answer.structuredContent, { reachedPatchysTeam: "confirmed" });
          assert.include(
            String(answer.structuredContent?.next),
            "tell them whether delivery was confirmed"
          );
        }
        assert.match(
          String(mcpRequest.structuredContent?.next),
          /^Patchy's team has this request, sent as the person you act for\./
        );
        assert.match(
          String(mcpFeedback.structuredContent?.next),
          /^Patchy's team has this feedback, sent as the person you act for\./
        );

        const ids = (yield* (yield* SqlClient.SqlClient)<{ id: string; text: string }>`
          SELECT id, text FROM feedback.submissions ORDER BY created_at, id`).filter((row) =>
          [
            "Gmail integration",
            "publish said nothing",
            "Calendar integration",
            "The People page is slow",
            "Slack integration",
            "find_patches missed a patch"
          ].includes(row.text)
        );
        const idOf = (text: string) => ids.find((row) => row.text === text)?.id;
        assert.strictEqual(cliRequest.answer.id, idOf("Gmail integration"));
        assert.strictEqual(mcpRequest.structuredContent?.id, idOf("Slack integration"));

        const events = since(recorder, from);
        assert.deepStrictEqual(
          events.map((event): unknown => ({
            event: event.event,
            key: event.key,
            keys: event.keys,
            answer: event.answer,
            fields: fields(event)
          })),
          (
            [
              ["request", "Gmail integration", "Sales reads replies", "cli", "claude-code"],
              ["feedback", "publish said nothing", null, "cli", "codex"],
              ["request", "Calendar integration", null, "dashboard", null],
              ["feedback", "The People page is slow", null, "dashboard", null],
              ["request", "Slack integration", "Support lives in Slack", "mcp", "claude-code"],
              ["feedback", "find_patches missed a patch", null, "mcp", "other"]
            ] as const
          ).map(([kind, text, why, surface, agent]) => ({
            event: "instance.submission",
            key: "phc_test",
            keys: ["event", "uuid", "distinct_id", "timestamp", "options", "properties"],
            answer: "accept",
            fields: {
              kind,
              text,
              why,
              surface,
              agent,
              release: CURRENT_RELEASE,
              submissionId: idOf(text)
            }
          }))
        );
        // Every event comes from the install id the instance keeps, the heartbeat's sender too.
        assert.strictEqual(new Set(recorder.received.map(({ distinctId }) => distinctId)).size, 1);
        // Nothing names the person, their company, their email, a host or an agent's own name.
        for (const event of events)
          for (const leak of ["Ada", "Acme", "example.com", "patchy.example", "Acme's own bot"])
            assert.notInclude(JSON.stringify(event), leak);
      })
  );

  it.effect(
    "keep what the receiver didn't take, and say on every surface it couldn't confirm it",
    () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const person = yield* ada("refused");
        const from = recorder.received.length;
        yield* recorder.answer("refuse");
        const cliRequest = yield* cli(person, "/api/requests", { text: "Gmail integration" });
        const cliFeedback = yield* cli(person, "/api/feedback", { text: "publish said nothing" });
        yield* recorder.answer("hangUp");
        const pageRequest = yield* panel(person, "request", "Calendar integration");
        const pageFeedback = yield* panel(person, "feedback", "The People page is slow");
        const mcpRequest = yield* tell(person.claude, { kind: "request", text: "Slack" });
        const mcpFeedback = yield* tell(person.claude, { kind: "feedback", text: "It broke" });
        // The panel's forms without its script: a request lands on its own address, feedback on
        // What you sent with a receipt.
        const form = (kind: "request" | "feedback", text: string) =>
          send("/feedback", {
            method: "POST",
            headers: {
              cookie: person.cookie,
              origin: PUBLIC,
              "content-type": "application/x-www-form-urlencoded"
            },
            body: new URLSearchParams({ kind, text }).toString()
          });
        const plainRequest = yield* form("request", "Notion integration");
        const plainFeedback = yield* form("feedback", "The switcher is slow");
        yield* recorder.answer("accept");

        assert.strictEqual(cliRequest.status, 201);
        assert.include(cliRequest.answer, { ok: true, reachedPatchysTeam: "unconfirmed" });
        assert.include(cliFeedback.answer, { ok: true, reachedPatchysTeam: "unconfirmed" });
        assert.include(pageRequest.body, "Request saved here: Calendar integration");
        assert.include(pageFeedback.body, "Feedback saved here");
        for (const page of [pageRequest, pageFeedback]) {
          assert.strictEqual(page.status, 200);
          assert.include(page.body, "This Patchy couldn’t confirm it reached Patchy’s team.");
          assert.notInclude(page.body, " sent");
        }
        for (const answer of [mcpRequest, mcpFeedback]) {
          assert.include(answer.structuredContent, { reachedPatchysTeam: "unconfirmed" });
          assert.include(
            String(answer.structuredContent?.next),
            "you don’t need to interrupt them"
          );
          assert.match(
            String(answer.structuredContent?.next),
            /^This Patchy saved this (request|feedback), sent as the person you act for, but couldn't confirm it reached Patchy's team\./
          );
        }
        assert.strictEqual(plainRequest.status, 303);
        assert.strictEqual(
          plainFeedback.receipt,
          "Feedback saved here. This Patchy couldn’t confirm it reached Patchy’s team."
        );
        const accepted = yield* send("/feedback", {
          method: "POST",
          headers: {
            cookie: person.cookie,
            origin: PUBLIC,
            "content-type": "application/x-www-form-urlencoded"
          },
          body: new URLSearchParams({ kind: "request", text: "Notion integration" }).toString()
        });
        // Each lands on its own address, which says what the instance kept of the answer: the
        // refused one saved here, the accepted one sent, whatever the address carries.
        const location = plainRequest.location ?? "";
        assert.match(location, /^\/feedback\/req_[a-z0-9]{24}\/sent$/);
        assert.match(accepted.location ?? "", /^\/feedback\/req_[a-z0-9]{24}\/sent$/);
        const page = (path: string) => send(path, { headers: { cookie: person.cookie } });
        const savedPage = yield* page(location);
        assert.include(savedPage.body, "Request saved here: Notion integration");
        assert.include(savedPage.body, "This Patchy couldn’t confirm it reached Patchy’s team.");
        const sentPage = yield* page(`${accepted.location ?? ""}?unconfirmed`);
        assert.include(sentPage.body, "Request sent: Notion integration");
        assert.notInclude(sentPage.body, "saved here");
        assert.notInclude(savedPage.body, 'name="unconfirmed"');
        // Each page reads the answer kept on its row, not an empty column.
        const reached = (path: string) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            Effect.map(
              sql<{ reached: boolean | null }>`
                SELECT reached_patchys_team AS reached FROM feedback.submissions
                WHERE id = ${/\/feedback\/(req_[a-z0-9]{24})\/sent$/.exec(path)?.[1] ?? ""}`,
              ([row]) => row?.reached
            )
          );
        assert.isFalse(yield* reached(location));
        assert.isTrue(yield* reached(accepted.location ?? ""));
        // Its Same need returns to its address, which still says it is saved here.
        const sameNeed = yield* send(`${location.replace(/\/sent$/, "")}/link`, {
          method: "POST",
          headers: {
            cookie: person.cookie,
            origin: PUBLIC,
            "content-type": "application/x-www-form-urlencoded"
          },
          body: new URLSearchParams({
            to: /\/feedback\/(req_[a-z0-9]{24})\/sent$/.exec(accepted.location ?? "")?.[1] ?? ""
          }).toString()
        });
        assert.strictEqual(sameNeed.location, location);
        assert.include((yield* page(location)).body, "Request saved here: Notion integration");
        // Each was sent once, and each is still on the instance.
        assert.deepStrictEqual(
          since(recorder, from).map(({ answer }) => answer),
          ["refuse", "refuse", "hangUp", "hangUp", "hangUp", "hangUp", "hangUp", "hangUp", "accept"]
        );
        const [kept] = yield* (yield* SqlClient.SqlClient)<{ count: number }>`
          SELECT count(*)::int AS count FROM feedback.submissions
          WHERE id IN (${String(cliRequest.answer.id)}, ${String(mcpFeedback.structuredContent?.id)})`;
        assert.strictEqual(kept?.count, 2);
      })
  );

  it.effect(
    "sends a withdrawal from the CLI and the dashboard, and says Patchy's team was told",
    () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const person = yield* ada("withdraws");
        const first = yield* cli(person, "/api/feedback", { text: "Said too much" });
        const second = yield* cli(person, "/api/requests", { text: "Gmail integration" });
        const from = recorder.received.length;
        // Before the person confirms, the dialog says what this instance does and can't.
        const asked = yield* send(`/feedback/${String(second.answer.id)}/withdraw`, {
          headers: { cookie: person.cookie }
        });
        assert.include(
          asked.body,
          "This Patchy deletes it and asks Patchy’s team to drop it. You can’t undo this."
        );
        const viaCli = yield* send(`/api/submissions/${String(first.answer.id)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${person.token}` }
        });
        const viaPage = yield* send(`/feedback/${String(second.answer.id)}/withdraw`, {
          method: "POST",
          headers: {
            cookie: person.cookie,
            origin: PUBLIC,
            "content-type": "application/x-www-form-urlencoded"
          },
          body: ""
        });
        assert.deepStrictEqual(JSON.parse(viaCli.body), {
          ok: true,
          id: first.answer.id,
          reachedPatchysTeam: "confirmed"
        });
        assert.strictEqual(viaPage.status, 303);
        assert.strictEqual(
          viaPage.receipt,
          "Withdrew your request. Patchy’s team has been asked to drop it."
        );
        assert.deepStrictEqual(
          since(recorder, from).map((event) => [event.event, fields(event)]),
          [
            ["instance.withdrawal", { submissionId: first.answer.id }],
            ["instance.withdrawal", { submissionId: second.answer.id }]
          ]
        );
        // The team's query keeps the submissions no withdrawal names: neither of these.
        const withdrawn = new Set(
          recorder.received
            .filter(({ event }) => event === "instance.withdrawal")
            .map(({ properties }) => properties.submissionId)
        );
        const kept = recorder.received
          .filter(
            ({ event, properties }) =>
              event === "instance.submission" && !withdrawn.has(properties.submissionId)
          )
          .map(({ properties }) => properties.submissionId);
        assert.notInclude(kept, first.answer.id);
        assert.notInclude(kept, second.answer.id);
      })
  );

  it.effect("refuses a credential on every surface and sends nothing", () =>
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      const person = yield* ada("leaks");
      const from = recorder.received.length;
      const token = ["gh", "p_", "a1B2".repeat(9)].join("");
      const fromCli = yield* cli(person, "/api/requests", {
        text: "Gmail integration",
        why: `use ${token}`
      });
      const fromPage = yield* panel(person, "feedback", `my key is ${token}`);
      const fromMcp = yield* tell(person.claude, { kind: "feedback", text: token });
      assert.strictEqual(fromCli.status, 422);
      assert.include(fromCli.answer, { code: "contains_secret" });
      assert.strictEqual(fromPage.status, 422);
      assert.include(fromPage.body, "Nothing was saved.");
      assert.isTrue(fromMcp.isError);
      assert.deepStrictEqual(since(recorder, from), []);
    })
  );
});

it.layer(instance({ PATCHY_TELEMETRY: "off" }))(
  "requests and feedback with the heartbeat off",
  (it) => {
    it.effect("reach Patchy's team, and the receiver gets nothing else", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const person = yield* ada("quiet");
        const filed = yield* cli(person, "/api/requests", { text: "Gmail integration" });
        yield* panel(person, "feedback", "The People page is slow");
        yield* tell(person.claude, { kind: "request", text: "Slack integration" });
        yield* send(`/api/submissions/${String(filed.answer.id)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${person.token}` }
        });
        assert.deepStrictEqual(
          recorder.received.map(({ event, properties }) => [event, properties.surface ?? null]),
          [
            ["instance.submission", "cli"],
            ["instance.submission", "dashboard"],
            ["instance.submission", "mcp"],
            ["instance.withdrawal", null]
          ]
        );
      })
    );
  }
);

/** What a self-hosted instance with requests and feedback off offers of them: nothing. */
const offersNothing = Effect.gen(function* () {
  const recorder = yield* Recorder;
  const person = yield* ada("off");
  const release = yield* send("/api/release");
  assert.include(JSON.parse(release.body), { feedback: false });
  const home = yield* send("/", { headers: { cookie: person.cookie } });
  assert.strictEqual(home.status, 200);
  assert.notInclude(home.body.slice(home.body.indexOf("<body>")), "Tell Patchy");
  assert.strictEqual((yield* panel(person, "request", "Gmail integration")).status, 404);
  const fromCli = yield* cli(person, "/api/requests", { text: "Gmail integration" });
  assert.deepStrictEqual(fromCli, { status: 404, answer: { ok: false, error: turnedOff } });
  const listed = yield* mcp(person.claude, "tools/list", {});
  const tools = (listed.result?.tools ?? []) as ReadonlyArray<{ readonly name: string }>;
  assert.deepStrictEqual(
    tools.map(({ name }) => name),
    ["find_patches", "open_patch", "read_patch", "change_patch"]
  );
  const told = yield* tell(person.claude, { kind: "request", text: "Gmail integration" });
  assert.isUndefined(told.structuredContent?.id);
  const [stored] = yield* (yield* SqlClient.SqlClient)<{ count: number }>`
    SELECT count(*)::int AS count FROM feedback.submissions`;
  assert.strictEqual(stored?.count, 0);
  assert.deepStrictEqual(since(recorder, 0), []);
});

it.layer(instance({ PATCHY_FEEDBACK: "off" }))("requests and feedback turned off", (it) => {
  it.effect("are offered nowhere and send nothing", () => offersNothing);
});

it.layer(instance({}, false))("requests and feedback in an image without a receiver key", (it) => {
  it.effect("are offered nowhere and send nothing", () => offersNothing);
});
