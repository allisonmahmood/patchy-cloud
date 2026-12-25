import * as IntegrationTesting from "@patchy/integrations/testing";
import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import { Teams } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { RuntimeLog } from "@patchy/runtime";
import * as Testing from "@patchy/sql/testing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";
import * as PostgresSource from "../postgres/Source.js";
import * as SqlConnectionStore from "../SqlConnectionStore.js";
import * as GithubTest from "../test/github.js";
import * as ImapTest from "../test/imap.js";
import * as SmtpTest from "../test/smtp.js";
import * as Network from "./Network.js";
import * as Senders from "./Senders.js";
import * as Smtp from "./Smtp.js";
import * as Source from "./Source.js";

/**
 * Sending as an admin turns it on, changes it and turns it off, over scripted servers: its login
 * is tried before it's kept, and only ever at the server it was typed for.
 */

const host = "mail.example.test";
const smtpHost = "smtp.example.test";
const elsewhere = "smtp.elsewhere.test";
const who = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
class Certs extends Context.Service<Certs, ImapTest.Certificates>()("test/imap/SenderCerts") {}
const fixture = Layer.mergeAll(
  IntegrationTesting.defaultLayer,
  CredentialKeys.layerFromKeys(Redacted.make(`test:${Buffer.alloc(32, 5).toString("base64")}`)),
  RuntimeLog.layer,
  GithubTest.unconfigured,
  // Never called: these connections reach no database.
  Layer.succeed(
    PostgresSource.Source,
    PostgresSource.Source.of({
      test: () => Effect.die("no Postgres here"),
      inspect: () => Effect.die("no Postgres here")
    })
  ),
  Layer.effect(Certs, ImapTest.certificates([host, smtpHost, elsewhere]))
).pipe(Layer.provideMerge(Testing.layer()), Layer.provideMerge(NodeCryptography.layer));

const PASSWORD = "the-mailbox-password";
const login = {
  host,
  port: 993,
  security: "tls",
  username: "invoices@example.test",
  password: PASSWORD
} as const;
const unchanged: Senders.Input = {
  host: smtpHost,
  port: 465,
  username: login.username,
  address: "invoices@example.test",
  name: "Accounts",
  saveCopy: true
};
const sending: Senders.Input = { ...unchanged, password: PASSWORD };

const setup = Effect.gen(function* () {
  const certs = yield* Certs;
  const mailbox = yield* ImapTest.serve(certs, { folders: [{ path: "INBOX" }] });
  const smtp = yield* SmtpTest.serve(certs);
  const other = yield* SmtpTest.serve(certs);
  const network = Network.loopback(() => [
    { host, ports: { 993: mailbox.tls }, ca: certs.ca },
    { host: smtpHost, ports: { 465: smtp.tls, 587: smtp.plain }, ca: certs.ca },
    { host: elsewhere, ports: { 465: other.tls, 587: other.plain }, ca: certs.ca }
  ]);
  const sources = Layer.merge(Source.layer, Smtp.layer).pipe(Layer.provide(network));
  const store = yield* SqlConnectionStore.make.pipe(Effect.provide([sources, Teams.layer]));
  const connect = (handle: string, submitted: Senders.Submission) =>
    store
      .connect({
        integration: "imap",
        ...who,
        handle,
        description: "",
        credentials: Senders.submit(submitted)
      })
      .pipe(Effect.map(imap));
  const change = (id: string, submitted: Senders.Submission) =>
    store.rotate({ ...who, id, credentials: Senders.submit(submitted) }).pipe(Effect.map(imap));
  /** Who a revision's snapshot tells builders' agents the mailbox sends as. */
  const told = (connection: ReturnType<typeof imap>) =>
    store
      .snapshot(who.companyId, connection.id, connection.metadataRevision)
      .pipe(
        Effect.map((found) =>
          found.integration === "imap" ? found.snapshot.sending : assert.fail("not IMAP")
        )
      );
  const stored = (connection: ReturnType<typeof imap>) =>
    store.mail
      .credentials(connection, connection.sending!.revision)
      .pipe(Effect.flatMap(Smtp.unseal));
  return { mailbox, smtp, other, store, connect, change, told, stored };
});
const imap = (connection: ConnectionStore.Connection) =>
  connection.integration === "imap" ? connection : assert.fail("not an IMAP connection");

it.layer(fixture, { excludeTestServices: true })("Sending from a mailbox", (it) => {
  it.effect("is turned on with the mailbox, its password sealed apart", () =>
    Effect.gen(function* () {
      const { smtp, connect, told, stored } = yield* setup;
      const connection = yield* connect("with-sending", { ...login, sending });
      const { revision, ...shown } = connection.sending!;
      assert.deepStrictEqual(shown, {
        host: smtpHost,
        port: 465,
        username: login.username,
        address: "invoices@example.test",
        name: "Accounts",
        saveCopy: true,
        paused: null
      });
      assert.isNotEmpty(revision);
      assert.deepStrictEqual(yield* told(connection), {
        address: "invoices@example.test",
        name: "Accounts"
      });
      assert.deepStrictEqual(smtp.passwords, [PASSWORD]);
      assert.strictEqual((yield* stored(connection)).password, PASSWORD);
      // The mailbox's own seal and Sending's never open as each other.
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{ readonly credentials: string; readonly keyId: string }>`
        SELECT credentials, key_id AS "keyId" FROM imap_senders
        WHERE connection_id = ${connection.id}`;
      assert.notInclude(row!.credentials, PASSWORD);
      const keys = yield* CredentialKeys.CredentialKeys;
      assert.instanceOf(
        yield* keys.decrypt(connection, row!).pipe(Effect.flip),
        CredentialKeys.CredentialDecryptionFailed
      );
    })
  );

  it.effect("saves nothing when the SMTP login doesn't work", () =>
    Effect.gen(function* () {
      const { smtp, store, connect } = yield* setup;
      smtp.script.login = "535 5.7.8 Bad credentials";
      const refused = yield* connect("never-saved", { ...login, sending }).pipe(Effect.flip);
      assert.instanceOf(refused, Smtp.LoginRefused);
      const names = (yield* store.list(who.companyId)).map((connection) => connection.handle);
      assert.notInclude(names, "never-saved");
    })
  );

  it.effect("is turned on, changed and off for a mailbox already connected", () =>
    Effect.gen(function* () {
      const { smtp, connect, change, told, store } = yield* setup;
      const reads = yield* connect("later", login);
      assert.isNull(reads.sending);
      assert.isUndefined(yield* told(reads));
      const on = yield* change(reads.id, { sending });
      assert.strictEqual(on.sending?.address, "invoices@example.test");
      assert.strictEqual(on.metadataRevision, reads.metadataRevision + 1);
      assert.strictEqual(on.credentialRevision, reads.credentialRevision);
      // A copy setting says nothing to builders, so what they generated stays current.
      const quiet = yield* change(reads.id, { sending: { ...unchanged, saveCopy: false } });
      assert.isFalse(quiet.sending?.saveCopy);
      assert.strictEqual(quiet.metadataRevision, on.metadataRevision);
      assert.notStrictEqual(quiet.sending?.revision, on.sending?.revision);
      // The stored password was tried again for the same login, without being typed.
      assert.deepStrictEqual(smtp.passwords, [PASSWORD, PASSWORD]);
      const refreshed = imap(yield* store.refresh({ ...who, id: reads.id }));
      assert.propertyVal(yield* told(refreshed), "address", "invoices@example.test");
      const off = yield* change(reads.id, { sending: null });
      assert.isNull(off.sending);
      assert.isUndefined(yield* told(off));
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(yield* sql`SELECT 1 FROM imap_senders WHERE connection_id = ${reads.id}`, 0);
    })
  );

  it.effect("never gives a stored password to a server it wasn't typed for", () =>
    Effect.gen(function* () {
      const { smtp, other, connect, change } = yield* setup;
      const { id } = yield* connect("harvest", { ...login, sending });
      const before = smtp.passwords.length;
      for (const moved of [
        { host: elsewhere },
        { port: 587 as const },
        { username: "someone-else" }
      ]) {
        const refused = yield* change(id, { sending: { ...unchanged, ...moved } }).pipe(
          Effect.flip
        );
        assert.instanceOf(refused, Senders.PasswordNeeded);
      }
      assert.lengthOf(other.passwords, 0);
      assert.lengthOf(smtp.passwords, before);
      // Nor the mailbox's own, when a mailbox that only reads is asked to send without one.
      const reads = yield* connect("harvest-reads", login);
      assert.instanceOf(
        yield* change(reads.id, { sending: { ...unchanged, host: elsewhere } }).pipe(Effect.flip),
        Senders.PasswordNeeded
      );
      assert.lengthOf(other.passwords, 0);
    })
  );

  it.effect("takes the mailbox's new password only when told to, at the server it has", () =>
    Effect.gen(function* () {
      const { smtp, other, connect, change, stored } = yield* setup;
      const { id, sending: before } = yield* connect("rotated", { ...login, sending });
      const tried = smtp.passwords.length;
      const kept = yield* change(id, { ...login, password: "a-new-password" });
      assert.strictEqual((yield* stored(kept)).password, PASSWORD);
      assert.strictEqual(kept.sending?.revision, before?.revision);
      assert.lengthOf(smtp.passwords, tried);
      const both = yield* change(id, {
        ...login,
        password: "a-newer-password",
        sendWithIt: before!.revision
      });
      assert.deepInclude(yield* stored(both), { host: smtpHost, password: "a-newer-password" });
      assert.isNull(both.sending?.paused);
      // The SMTP server doesn't know the new one: reading goes on, and sending says why not.
      smtp.script.login = "535 5.7.8 Bad credentials";
      const halted = yield* change(id, {
        ...login,
        password: "the-newest-password",
        sendWithIt: both.sending!.revision
      });
      assert.strictEqual(halted.credentialRevision, both.credentialRevision + 1);
      assert.include(halted.sending?.paused?.reply, "Bad credentials");
      delete smtp.script.login;
      // Moved to another server since the dialog named this one: the new password goes to neither,
      // and the mailbox keeps the one it has.
      yield* change(id, { sending: { ...sending, host: elsewhere, password: "relay" } });
      const [here, there, read] = [smtp, other].map((server) => server.passwords.length);
      const stale = yield* change(id, {
        ...login,
        password: "typed-into-a-stale-dialog",
        sendWithIt: halted.sending!.revision
      }).pipe(Effect.flip);
      assert.instanceOf(stale, ConnectionStore.ConnectionChanged);
      assert.isUndefined(read);
      assert.deepStrictEqual([smtp.passwords.length, other.passwords.length], [here, there]);
    })
  );

  it.effect("never writes over a change saved while this one's login was tried", () =>
    Effect.gen(function* () {
      const { smtp, connect, change, store, stored } = yield* setup;
      const run = yield* FiberSet.makeRuntimePromise();
      const { id } = yield* connect("two-admins", { ...login, sending });
      smtp.script.onLogin = () => {
        delete smtp.script.onLogin;
        return run(
          Effect.asVoid(change(id, { sending: { ...sending, password: "the-other-admins" } }))
        );
      };
      const late = yield* change(id, { sending: { ...unchanged, saveCopy: false } }).pipe(
        Effect.flip
      );
      assert.instanceOf(late, ConnectionStore.ConnectionChanged);
      const now = imap(yield* store.get(who.companyId, id));
      assert.strictEqual((yield* stored(now)).password, "the-other-admins");
      assert.isTrue(now.sending?.saveCopy);
    })
  );

  it.effect("keeps the first of two changes saved at the same moment", () =>
    Effect.gen(function* () {
      const { connect, change, store, stored, smtp } = yield* setup;
      const { id } = yield* connect("same-moment", { ...login, sending });
      // Both have tried their logins before either saves: neither changes what builders are told,
      // so only the sender's own revision tells the second it lost.
      let waiting = 0;
      let release = () => {};
      const both = new Promise<void>((resolve) => (release = resolve));
      smtp.script.onLogin = () => {
        if (++waiting === 2) release();
        return both;
      };
      const results = yield* Effect.all(
        ["first-password", "second-password"].map((password) =>
          Effect.result(change(id, { sending: { ...sending, password } }))
        ),
        { concurrency: "unbounded" }
      );
      const won = results.findIndex((result) => result._tag === "Success");
      assert.lengthOf(
        results.filter((result) => result._tag === "Success"),
        1
      );
      const now = imap(yield* store.get(who.companyId, id));
      assert.strictEqual((yield* stored(now)).password, ["first-password", "second-password"][won]);
    })
  );

  it.effect("isn't paused by a refusal from before a Test that worked", () =>
    Effect.gen(function* () {
      const { connect, store } = yield* setup;
      const { id, sending: before } = yield* connect("stale-refusal", { ...login, sending });
      yield* store.test({ ...who, id });
      yield* store.mail.pause(id, before!.revision, "535 5.7.8 Bad credentials");
      const now = imap(yield* store.get(who.companyId, id));
      assert.isNull(now.sending?.paused);
      yield* store.mail.pause(id, now.sending!.revision, "535 5.7.8 Bad credentials");
      assert.isNotNull(imap(yield* store.get(who.companyId, id)).sending?.paused);
    })
  );

  it.effect("goes with its connection", () =>
    Effect.gen(function* () {
      const { store, connect } = yield* setup;
      const { id } = yield* connect("deleted", { ...login, sending });
      yield* store.delete({ ...who, id });
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(yield* sql`SELECT 1 FROM imap_senders WHERE connection_id = ${id}`, 0);
    })
  );
});
