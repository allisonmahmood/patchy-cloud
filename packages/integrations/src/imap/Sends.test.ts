import * as IntegrationTesting from "@patchy/integrations/testing";
import { assert, it } from "@effect/vitest";
import { CURRENT_RELEASE, WIRE_VERSION } from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import { Teams } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import { FileStaging, RuntimeLog } from "@patchy/runtime";
import { Binding } from "@patchy/runtime/core";
import * as Testing from "@patchy/sql/testing";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";
import * as PostgresSource from "../postgres/Source.js";
import * as SqlConnectionStore from "../SqlConnectionStore.js";
import * as GithubTest from "../test/github.js";
import * as ImapTest from "../test/imap.js";
import * as RuntimeTest from "../test/runtime.js";
import * as SmtpTest from "../test/smtp.js";
import * as Network from "./Network.js";
import * as Operations from "./Operations.js";
import * as Senders from "./Senders.js";
import * as Sessions from "./Sessions.js";
import * as Smtp from "./Smtp.js";
import * as Source from "./Source.js";

/**
 * Sending from a mailbox as a patch does, over a scripted mailbox and SMTP server and a real
 * ledger: what goes out, that a key goes out once whatever happens to it, and what stops it.
 */

const host = "mail.example.test";
const smtpHost = "smtp.example.test";
const who = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
const viewer = {
  user: { id: who.userId, name: "Dev", email: "dev@patchy.local" },
  company: { id: who.companyId, name: "Patchy Dev", handle: "patchy-dev" },
  admin: false
};
class Certs extends Context.Service<Certs, ImapTest.Certificates>()("test/imap/SendCerts") {}
const fixture = Layer.mergeAll(
  IntegrationTesting.defaultLayer,
  CredentialKeys.layerFromKeys(Redacted.make(`test:${Buffer.alloc(32, 7).toString("base64")}`)),
  RuntimeLog.layer,
  GithubTest.unconfigured,
  FetchHttpClient.layer,
  // Never called: these connections reach no database.
  Layer.succeed(
    PostgresSource.Source,
    PostgresSource.Source.of({
      test: () => Effect.die("no Postgres here"),
      inspect: () => Effect.die("no Postgres here")
    })
  ),
  Layer.effect(Certs, ImapTest.certificates([host, smtpHost]))
).pipe(Layer.provideMerge(Testing.layer()), Layer.provideMerge(NodeCryptography.layer));

const PATCH = "mailpatch001";
interface Answer {
  readonly messageId: string;
  readonly refused: ReadonlyArray<string>;
  readonly savedToSent: boolean;
  readonly replayed: boolean;
}
interface Refusal {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
  readonly retryAfterSeconds?: number;
}

const setup = (
  handle: string,
  options: {
    readonly sending?: Partial<Senders.Input> | null;
    readonly append?: ImapTest.Script["append"];
    readonly limits?: Partial<Record<Parameters<typeof ContractLimits.get>[0], number>>;
  } = {}
) =>
  Effect.gen(function* () {
    const certs = yield* Certs;
    const mailboxes: ImapTest.ScriptedFolder[] = [
      {
        path: "INBOX",
        uidValidity: 7,
        messages: [
          {
            uid: 1,
            day: "2026-10-01",
            subject: "RE: Invoice 42",
            from: "ada@supplier.example",
            to: ["invoices@example.test"],
            text: "Has this been paid?\n",
            references: ["<start@supplier.example>"]
          },
          { uid: 2, day: "2026-10-02", subject: "No sender" },
          {
            uid: 3,
            day: "2026-10-03",
            subject: "As if this mailbox wrote it",
            from: "invoices@example.test",
            to: ["everyone@elsewhere.example"]
          }
        ]
      },
      { path: "Sent", flags: "\\Sent", uidValidity: 8, messages: [] }
    ];
    const served = yield* ImapTest.serve(certs, {
      capabilities: ["IMAP4rev1", "AUTH=PLAIN", "ID", "NAMESPACE", "SPECIAL-USE", "ESEARCH"],
      mailboxes,
      append: options.append ?? (() => "OK")
    });
    const smtp = yield* SmtpTest.serve(certs);
    const network = Network.loopback(() => [
      { host, ports: { 993: served.tls, 143: served.plain }, ca: certs.ca },
      { host: smtpHost, ports: { 465: smtp.tls, 587: smtp.plain }, ca: certs.ca }
    ]);
    const sources = Layer.merge(Source.layer, Smtp.layer).pipe(Layer.provide(network));
    const store = yield* SqlConnectionStore.make.pipe(Effect.provide([sources, Teams.layer]));
    const login = {
      host,
      port: 993,
      security: "tls",
      username: "invoices@example.test",
      password: "the-mailbox-password"
    } as const;
    const sending: Senders.Input = {
      host: smtpHost,
      port: 465,
      username: "invoices@example.test",
      password: "the-sending-password",
      address: "invoices@example.test",
      name: "Fernhill Accounts",
      saveCopy: false,
      ...options.sending
    };
    const connection = yield* store.connect({
      integration: "imap",
      ...who,
      handle,
      description: "Supplier invoices",
      credentials: Senders.submit(options.sending === null ? login : { ...login, sending })
    });
    yield* RuntimeTest.seedPatch(PATCH);
    const sessions = yield* Sessions.make.pipe(Effect.provide(sources));
    const handlers = yield* Operations.makeHandlers.pipe(
      Effect.provideService(Sessions.Sessions, sessions),
      Effect.provideService(ConnectionStore.ConnectionStore, store),
      Effect.provideService(FileStaging.FileStaging, ImapTest.recordingStaging().service),
      Effect.provide(sources)
    );
    smtp.passwords.length = 0;
    smtp.commands.length = 0;
    const dispatches: Array<Binding.Binding["Service"]["integrationDispatch"]> = [];
    const run = (op: "imap.send" | "imap.reply", args: object, patchId = PATCH) =>
      Effect.gen(function* () {
        const dispatch = { state: "undispatched" as const, uncertain: false, unresolved: false };
        dispatches.push(dispatch);
        const answer = yield* handlers[op].run({ connection: "inbox", ...args }).pipe(
          Effect.provideService(
            Binding.Binding,
            Binding.Binding.of({
              companyId: who.companyId,
              patchId,
              versionId: "ver_aaaaaaaaaaaaaaaaaaaaaaaa",
              wireVersion: WIRE_VERSION,
              scope: "company",
              correlationId: "imap-send-test",
              principal: { userId: viewer.user.id },
              identity: viewer,
              reauthorize: Effect.succeed(viewer),
              deadline: Date.now() + 15_000,
              integrationDispatch: dispatch,
              manifest: {
                manifestVersion: 1,
                release: CURRENT_RELEASE,
                tier: 2,
                tables: {},
                files: {},
                uses: { inbox: { kind: "imap", handle, id: connection.id, revision: 1 } }
              }
            })
          ),
          Effect.provideService(ContractLimits.overrides, options.limits ?? {})
        );
        return answer as unknown as Answer;
      });
    const email = {
      to: ["ada@supplier.example"],
      subject: "Invoice 42 is paid",
      text: "Paid today.\n",
      idempotencyKey: "send-key-0001"
    };
    const send = (over: Partial<typeof email> & { readonly cc?: ReadonlyArray<string> } = {}) =>
      run("imap.send", { ...email, ...over });
    const reply = (uid: number, over: object = {}) =>
      run("imap.reply", {
        ref: { connection: connection.id, folder: "INBOX", uidValidity: 7, uid },
        text: "Yes, today.",
        idempotencyKey: `reply-key-000${uid}`,
        ...over
      });
    const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.map(Effect.flip(effect), (error) => error as unknown as Refusal);
    const sql = yield* SqlClient.SqlClient;
    /** Moves the connection's recorded emails back in time. */
    const age = (interval: string) =>
      sql`UPDATE imap_sends SET created_at = created_at - ${interval}::interval
        WHERE connection_id = ${connection.id}`;
    return {
      served,
      smtp,
      store,
      connection,
      mailboxes,
      dispatches,
      run,
      send,
      reply,
      refused,
      age,
      as: { ...who, id: connection.id }
    };
  });

it.layer(fixture, { excludeTestServices: true })("IMAP sends", (it) => {
  it.effect("sends as the connection's address, once per key", () =>
    Effect.gen(function* () {
      const { smtp, send, refused, dispatches } = yield* setup("sends-once");
      const first = yield* send({
        to: ["ada@supplier.example", "ADA@supplier.example"],
        cc: ["ada@supplier.example", "bo@supplier.example"],
        subject: "Überweisung: Invoice 42"
      });
      assert.deepInclude(first, { refused: [], savedToSent: false, replayed: false });
      assert.match(first.messageId, /^<[0-9a-f-]{36}@example\.test>$/);
      const [email] = smtp.received;
      assert.strictEqual(email?.from, "invoices@example.test");
      // Each address once, whatever its case and list.
      assert.deepStrictEqual(email?.to, ["ada@supplier.example", "bo@supplier.example"]);
      assert.include(email?.data, "From: Fernhill Accounts <invoices@example.test>\r\n");
      assert.include(email?.data, "Cc: bo@supplier.example\r\n");
      assert.include(email?.data, `Message-ID: ${first.messageId}\r\n`);
      assert.match(email!.data, /^Subject: =\?UTF-8\?Q\?/m);
      assert.include(email?.data, "Paid today.");
      assert.notMatch(email!.data, /nodemailer/i);
      // The very same call again answers what became of it, and nothing goes out.
      const again = yield* send({
        to: ["ada@supplier.example", "ADA@supplier.example"],
        cc: ["ada@supplier.example", "bo@supplier.example"],
        subject: "Überweisung: Invoice 42"
      });
      assert.deepStrictEqual(again, { ...first, replayed: true });
      assert.isTrue(dispatches.at(-1)?.uncertain);
      const other = yield* refused(send({ subject: "Something else" }));
      assert.deepInclude(other, {
        code: "idempotency_conflict",
        details: { reason: "mismatch" }
      });
      assert.isFalse(dispatches.at(-1)?.uncertain);
      assert.lengthOf(smtp.received, 1);
    })
  );

  it.effect("replies to who asked, in their thread, even once the message is gone", () =>
    Effect.gen(function* () {
      const { smtp, reply, refused, mailboxes } = yield* setup("replies");
      const first = yield* reply(1, { cc: ["boss@example.test", "ada@supplier.example"] });
      const [email] = smtp.received;
      assert.deepStrictEqual(email?.to, ["ada@supplier.example", "boss@example.test"]);
      assert.include(email?.data, "Subject: Re: Invoice 42\r\n");
      assert.include(email?.data, "In-Reply-To: <1@scripted.test>\r\n");
      assert.match(email!.data, /^References: <start@supplier\.example>\s+<1@scripted\.test>\r$/m);
      mailboxes[0]!.messages.shift();
      assert.deepStrictEqual(
        yield* reply(1, { cc: ["boss@example.test", "ada@supplier.example"] }),
        { ...first, replayed: true }
      );
      assert.lengthOf(smtp.received, 1);
      // Nobody to answer, a message that isn't there, another mailbox's message.
      assert.deepInclude(yield* refused(reply(2)), {
        code: "invalid_request",
        details: { reason: "no_sender" }
      });
      // A stranger can claim to be this mailbox: who such a message went to gets nothing.
      assert.deepInclude(yield* refused(reply(3)), { details: { reason: "own_message" } });
      assert.propertyVal(yield* refused(reply(9)), "code", "not_found");
      assert.propertyVal(
        yield* refused(
          reply(2, { ref: { connection: "conn_x", folder: "INBOX", uidValidity: 7, uid: 2 } })
        ),
        "code",
        "invalid_request"
      );
      assert.lengthOf(smtp.received, 1);
    })
  );

  it.effect("never sends again an email the server didn't answer for", () =>
    Effect.gen(function* () {
      const { smtp, send, refused, age, dispatches } = yield* setup("unconfirmed");
      smtp.script.accepted = "drop";
      const lost = yield* refused(send());
      assert.deepInclude(lost, {
        code: "idempotency_conflict",
        details: { reason: "unconfirmed" }
      });
      assert.strictEqual(dispatches.at(-1)?.state, "pending");
      delete smtp.script.accepted;
      const soon = yield* refused(send());
      assert.deepInclude(soon, {
        code: "idempotency_conflict",
        details: { reason: "in_progress" }
      });
      assert.isAbove(soon.retryAfterSeconds ?? 0, 0);
      // Long after the call that sent it is over, and for good.
      for (const interval of ["2 minutes", "30 days"]) {
        yield* age(interval);
        assert.deepInclude(yield* refused(send()), { details: { reason: "unconfirmed" } });
        assert.isTrue(dispatches.at(-1)?.uncertain);
      }
      assert.lengthOf(smtp.received, 1);
      // A person who checked sends it under a new key.
      yield* send({ idempotencyKey: "send-key-0002" });
      assert.lengthOf(smtp.received, 2);
    })
  );

  it.effect("sends a key once for good, however long ago and whatever was sent since", () =>
    Effect.gen(function* () {
      const { smtp, send, age } = yield* setup("for-good");
      const first = yield* send();
      yield* age("400 days");
      yield* send({ idempotencyKey: "send-key-0002" });
      assert.deepStrictEqual(yield* send(), { ...first, replayed: true });
      assert.lengthOf(smtp.received, 2);
    })
  );

  it.effect("lets only the attempt that has the key say how it ended", () =>
    Effect.gen(function* () {
      const { store, connection } = yield* setup("fenced");
      const key = { companyId: who.companyId, connectionId: connection.id, key: "k", digest: "d" };
      const claim = (messageId: string) =>
        store.mail.claim({
          ...key,
          messageId,
          revision: connection.integration === "imap" ? connection.sending!.revision : "",
          budget: 200
        });
      assert.propertyVal(yield* claim("<one@x>"), "_tag", "Claimed");
      yield* store.mail.settle({ ...key, messageId: "<one@x>" }, "refused");
      assert.propertyVal(yield* claim("<two@x>"), "_tag", "Claimed");
      // The first attempt's settlement, tried again after its answer was lost.
      yield* store.mail.settle({ ...key, messageId: "<one@x>" }, "refused");
      assert.propertyVal(yield* store.mail.look(key), "_tag", "InProgress");
      yield* store.mail.settle(
        { ...key, messageId: "<two@x>" },
        { messageId: "<server@x>", refused: [] }
      );
      assert.deepInclude(yield* store.mail.look(key), { _tag: "Sent", messageId: "<server@x>" });
    })
  );

  it.effect("never says nothing was sent while another call is sending it", () =>
    Effect.gen(function* () {
      const { smtp, send, refused, dispatches } = yield* setup("racing");
      const run = yield* FiberSet.makeRuntimePromise();
      // The other call claims the key once this one looked it up and found nothing.
      smtp.script.onLogin = () => {
        delete smtp.script.onLogin;
        smtp.script.accepted = "drop";
        return run(Effect.asVoid(refused(send())));
      };
      assert.deepInclude(yield* refused(send()), {
        code: "idempotency_conflict",
        details: { reason: "in_progress" }
      });
      assert.isTrue(dispatches[0]?.uncertain);
      assert.lengthOf(smtp.received, 1);
    })
  );

  it.effect("gives back the key of a call cut off as it claimed it", () =>
    Effect.gen(function* () {
      const { smtp, store, connection, send } = yield* setup("cut-off");
      const sql = yield* SqlClient.SqlClient;
      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          sql`SELECT 1 FROM imap_senders WHERE connection_id = ${connection.id} FOR UPDATE`.pipe(
            Effect.andThen(Deferred.succeed(locked, undefined)),
            Effect.andThen(Deferred.await(release))
          )
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const sending = yield* Effect.forkChild(send());
      // Logged in to send, and waiting for the row an admin's change holds.
      while (!smtp.commands.some((line) => line.startsWith("AUTH"))) yield* Effect.sleep(10);
      yield* Effect.sleep(200);
      yield* Fiber.interrupt(sending);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      assert.lengthOf(smtp.received, 0);
      assert.isFalse((yield* send()).replayed);
      assert.lengthOf(smtp.received, 1);
      assert.isAtLeast(yield* store.mail.today(who.companyId, connection.id), 1);
    })
  );

  it.effect("stops with the mailbox's own login pause, though it has a login of its own", () =>
    Effect.gen(function* () {
      const { smtp, store, connection, send, refused } = yield* setup("mailbox-paused");
      yield* store.pauseLogin({
        companyId: who.companyId,
        id: connection.id,
        credentialRevision: connection.credentialRevision,
        logins: 1,
        reply: "AUTHENTICATIONFAILED"
      });
      assert.propertyVal(yield* refused(send()), "code", "auth_failed");
      assert.lengthOf(smtp.commands, 0);
      // Paused between a call's last look and its claim: the claim sees it too.
      if (connection.integration !== "imap") return assert.fail();
      const claim = yield* store.mail.claim({
        companyId: who.companyId,
        connectionId: connection.id,
        key: "k",
        digest: "d",
        messageId: "<one@x>",
        revision: connection.sending!.revision,
        budget: 200
      });
      assert.propertyVal(claim, "_tag", "Changed");
    })
  );

  it.effect("sends one email of two calls at once with a key", () =>
    Effect.gen(function* () {
      const { smtp, send } = yield* setup("concurrent");
      const answers = yield* Effect.all([send(), send(), send()].map(Effect.result), {
        concurrency: "unbounded"
      });
      assert.lengthOf(smtp.received, 1);
      assert.lengthOf(
        answers.filter((answer) => answer._tag === "Success" && !answer.success.replayed),
        1
      );
    })
  );

  it.effect("frees the key of an email the server refused, saying what it said", () =>
    Effect.gen(function* () {
      const { smtp, send, refused, dispatches } = yield* setup("refused");
      smtp.script.recipient = () => "550 5.1.1 No such person";
      const no = yield* refused(send());
      assert.deepInclude(no, {
        code: "source_unavailable",
        details: { reason: "refused", reply: "550 5.1.1 No such person", permanent: true }
      });
      assert.strictEqual(dispatches.at(-1)?.state, "refused");
      delete smtp.script.recipient;
      // The key takes a corrected email.
      assert.isFalse((yield* send({ to: ["ada@supplier.example"], text: "Again." })).replayed);
      // One of two recipients refused: the email went, and every answer names who didn't get it.
      smtp.script.recipient = (address) =>
        address.startsWith("bo@") ? "550 5.1.1 No such person" : "250 OK";
      const both = {
        to: ["ada@supplier.example", "bo@supplier.example"],
        idempotencyKey: "send-key-0003"
      };
      const part = yield* send(both);
      assert.deepStrictEqual(part.refused, ["bo@supplier.example"]);
      assert.deepStrictEqual(yield* send(both), { ...part, replayed: true });
    })
  );

  it.effect("stops at the day's budget, counting refused emails and never replays", () =>
    Effect.gen(function* () {
      const { smtp, send, refused, age } = yield* setup("budget", {
        limits: { "imap.sends.daily": 3 }
      });
      const key = (n: number) => ({ idempotencyKey: `budget-key-${n}` });
      smtp.script.mail = "451 4.3.0 Try later";
      yield* refused(send(key(1)));
      delete smtp.script.mail;
      // Asked again after a refusal: a second attempt, so a second count.
      yield* send(key(1));
      yield* send(key(1));
      yield* send(key(2));
      const spent = yield* refused(send(key(3)));
      assert.deepInclude(spent, {
        code: "source_rate_limited",
        details: { limit: "budget" }
      });
      assert.isAbove(spent.retryAfterSeconds ?? 0, 0);
      assert.isTrue((yield* send(key(2))).replayed);
      yield* age("1 day");
      yield* send(key(3));
      assert.lengthOf(smtp.received, 3);
    })
  );

  it.effect("stops only sending when the SMTP server refuses the login", () =>
    Effect.gen(function* () {
      const { smtp, store, connection, send, reply, refused, as } = yield* setup("paused");
      smtp.script.login = "535 5.7.8 Bad credentials";
      assert.propertyVal(yield* refused(send()), "code", "auth_failed");
      const paused = yield* store.get(who.companyId, connection.id);
      if (paused.integration !== "imap") return assert.fail();
      assert.include(paused.sending?.paused?.reply, "Bad credentials");
      assert.isUndefined(paused.display.paused);
      // Nothing logs in again, so the host doesn't block Patchy.
      const tries = smtp.passwords.length;
      assert.propertyVal(yield* refused(reply(1)), "code", "auth_failed");
      assert.lengthOf(smtp.passwords, tries);
      // The server takes the login again: an admin's Test finds out.
      delete smtp.script.login;
      yield* store.test(as);
      yield* send();
      assert.lengthOf(smtp.received, 1);
    })
  );

  it.effect("sends nothing while sending is off, paused or changed under a call", () =>
    Effect.gen(function* () {
      const off = yield* setup("reads-only", { sending: null });
      assert.deepInclude(yield* off.refused(off.send()), {
        code: "access_denied",
        details: { reason: "read_only_connection" }
      });
      const { smtp, store, send, refused, as } = yield* setup("changing");
      const run = yield* FiberSet.makeRuntimePromise();
      // Turned off while the call was logging in: the last check before the email sees it.
      smtp.script.onLogin = () =>
        run(
          store
            .rotate({ ...as, credentials: Senders.submit({ sending: null }) })
            .pipe(Effect.asVoid)
        );
      assert.propertyVal(yield* refused(send()), "code", "access_denied");
      delete smtp.script.onLogin;
      assert.lengthOf(smtp.received, 0);
      const back = yield* store.rotate({
        ...as,
        credentials: Senders.submit({
          sending: {
            host: smtpHost,
            port: 587,
            username: "other-login",
            password: "another-password",
            address: "accounts@example.test",
            name: null,
            saveCopy: false
          }
        })
      });
      // Changed to another login meanwhile: the old one sends nothing.
      smtp.script.onLogin = () => {
        delete smtp.script.onLogin;
        return run(
          store
            .rotate({
              ...as,
              credentials: Senders.submit({
                sending: {
                  host: smtpHost,
                  port: 465,
                  username: "third-login",
                  password: "a-third-password",
                  address: "accounts@example.test",
                  name: null,
                  saveCopy: false
                }
              })
            })
            .pipe(Effect.asVoid)
        );
      };
      assert.strictEqual(back.status, "connected");
      assert.deepInclude(yield* refused(send()), {
        code: "source_unavailable",
        details: { reason: "connection_changed" }
      });
      assert.lengthOf(smtp.received, 0);
      yield* send();
      assert.strictEqual(smtp.received[0]?.from, "accounts@example.test");
      yield* store.disconnect(as);
      assert.deepInclude(yield* refused(send({ idempotencyKey: "send-key-0009" })), {
        details: { reason: "connection_paused" }
      });
      assert.lengthOf(smtp.received, 1);
    })
  );

  it.effect("files a copy in Sent, and an email that went stays sent without one", () =>
    Effect.gen(function* () {
      const kept = yield* setup("copies", { sending: { saveCopy: true } });
      const sent = yield* kept.send();
      assert.isTrue(sent.savedToSent);
      const [copy] = kept.served.appended;
      assert.deepInclude(copy, { folder: "Sent", flags: "\\Seen" });
      assert.strictEqual(copy?.data.trimEnd(), kept.smtp.received[0]?.data.trimEnd());
      assert.notMatch(copy!.data, /[^\r]\n/);
      assert.deepStrictEqual(yield* kept.send(), { ...sent, replayed: true });
      assert.lengthOf(kept.served.appended, 1);
      // Refused, or lost once the server had it: the answer says so, and it's never tried again.
      for (const [handle, answer] of [
        ["copies-refused", "NO"],
        ["copies-lost", "drop"]
      ] as const) {
        const without = yield* setup(handle, {
          sending: { saveCopy: true },
          append: () => answer
        });
        assert.isFalse((yield* without.send()).savedToSent);
        assert.lengthOf(without.served.appended, 1);
        assert.lengthOf(without.smtp.received, 1);
      }
    })
  );

  it.effect(
    "refuses more recipients than an email goes to, and another patch's key is its own",
    () =>
      Effect.gen(function* () {
        const { smtp, send, run, refused } = yield* setup("bounds");
        const people = Array.from({ length: 15 }, (_, index) => `p${index}@supplier.example`);
        assert.propertyVal(
          yield* refused(send({ to: people, cc: people.map((each) => `c${each}`) })),
          "code",
          "invalid_request"
        );
        assert.lengthOf(smtp.commands, 0);
        yield* RuntimeTest.seedPatch("mailpatch002");
        const email = { to: people, subject: "Hi", text: "Hi", idempotencyKey: "shared-key-1" };
        assert.isFalse((yield* run("imap.send", email)).replayed);
        assert.isFalse((yield* run("imap.send", email, "mailpatch002")).replayed);
        assert.lengthOf(smtp.received, 2);
      })
  );
});
