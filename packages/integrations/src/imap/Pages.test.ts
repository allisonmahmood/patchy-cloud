import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AttioSource from "../attio/Source.js";
import * as ImapTest from "../test/imap.js";
import { createCompany, follow, post, read, send, services } from "../test/pages.js";
import * as PidgeonTest from "../test/pidgeon.js";
import * as SmtpTest from "../test/smtp.js";
import * as Network from "./Network.js";
import * as Smtp from "./Smtp.js";
import * as Source from "./Source.js";

/**
 * The IMAP pages over scripted mail servers: the shared connect frame with IMAP's walkthrough and
 * fields, a refusal under its field without the password, and the shared connection page with
 * its folders, its own recent-calls wording, and a pause with its two ways out.
 */

const host = "mail.example.test";
/** A host reached through the company's own name, whose server presents the provider's certificate. */
const aliased = "mail.acme.test";
const mailbox = { reply: "OK Logged in" };
const smtpHost = "smtp.example.test";
const smtpScript: SmtpTest.Script = {};
const imap = Layer.unwrap(
  Effect.gen(function* () {
    const honest = yield* ImapTest.certificates([host, smtpHost]);
    const smtp = yield* SmtpTest.serve(honest, smtpScript);
    const provider = yield* ImapTest.certificates(["imap.provider.test", "*.provider.test"]);
    const served = yield* ImapTest.serve(honest, {
      login: () => mailbox.reply,
      folders: [
        "INBOX",
        "Invoices",
        "Invoices/2026",
        "Receipts",
        "Sent",
        "Statements",
        "Trash"
      ].map((path) => ({ path }))
    });
    const elsewhere = yield* ImapTest.serve(provider);
    return Layer.merge(Source.layer, Smtp.layer).pipe(
      Layer.provide(
        Network.loopback(() => [
          { host: smtpHost, ports: { 465: smtp.tls, 587: smtp.plain }, ca: honest.ca },
          { host, ports: { 993: served.tls, 143: served.plain }, ca: honest.ca },
          { host: aliased, ports: { 993: elsewhere.tls }, ca: provider.ca }
        ])
      )
    );
  })
);
const connectPath = "/settings/integrations/connect/email";
const fields = (handle: string, over: Record<string, string> = {}) => ({
  handle,
  description: "Supplier invoices",
  host,
  port: "993",
  username: "invoices@example.test",
  password: "the-right-password",
  ...over
});

it.layer(services(PidgeonTest.canned().layer, AttioSource.layer, imap))(
  "IMAP connection pages",
  (it) => {
    it.effect("asks for the login in the shared frame, with one port choice", () =>
      Effect.gen(function* () {
        const owner = yield* createCompany("imap-page");
        const page = yield* read(connectPath, owner.user);
        assert.strictEqual(page.status, 200);
        const at = (part: string) => {
          const index = page.html.indexOf(part);
          assert.isAbove(index, -1, part);
          return index;
        };
        const order = [
          '<h1 class="title">Connect Email</h1>',
          '<span class="flow-number">1</span>Check the mailbox',
          "IMAP over TLS 1.2 or later, on port 993, or 143 with STARTTLS",
          "A certificate from a public authority naming the host you type",
          "A username and password, or an app password",
          "An address reachable from the internet, with no IP allowlist",
          "Accounts that need Google or Microsoft sign-in can't connect this way.",
          '<span class="flow-number">2</span>Fill in its login',
          'id="connection-host" name="host"',
          '<select class="field field-w-sm" id="connection-port" name="port">',
          '<option value="993" selected>993 (TLS)</option><option value="143">143 (STARTTLS)</option>',
          'id="connection-username" aria-describedby="connection-username-hint" name="username"',
          'type="password" id="connection-password"',
          '<input class="field-checkbox" type="checkbox" name="send" value="1">Enable sending too',
          'id="connection-smtpHost" name="smtpHost"',
          '<option value="465" selected>465 (TLS)</option><option value="587">587 (STARTTLS)</option>',
          'name="smtpUsername" value="" placeholder="Same as above"',
          'id="connection-from" name="from"',
          'name="saveCopy" value="1" checked>Save a copy in Sent (Gmail saves its own)',
          '<span class="flow-number">3</span>Name it',
          '<label class="field-prefix" for="connection-handle">email/</label>',
          'id="connection-description"',
          "Once connected",
          "Every member reads the whole mailbox through patches that use it",
          "Guests of those patches too, unless you block guests",
          "If you enable sending, all of them can send from it too",
          "Reading never changes anything in the mailbox",
          "Use a shared or dedicated mailbox, not a person's own.",
          '<button class="btn btn-primary" type="submit" data-pending="Testing…"><span>Test and connect</span></button>'
        ].map(at);
        assert.deepStrictEqual(
          order,
          [...order].sort((a, b) => a - b)
        );
        for (const gone of ['name="security"', "step-done", "after a disconnect", "<script>"])
          assert.notInclude(page.html.slice(page.html.indexOf("<body>")), gone);
        const catalogue = yield* read("/settings/integrations/connect", owner.user);
        assert.include(catalogue.html, `href="${connectPath}"`);
        // The address it had as imap still opens it, and its form posts to today's.
        const older = yield* read("/settings/integrations/connect/imap", owner.user);
        assert.strictEqual(older.status, 200);
        assert.include(older.html, `<form method="post" action="${connectPath}"`);
      })
    );

    it.effect(
      "refuses a certificate for another name under Server, naming the names it carries",
      () =>
        Effect.gen(function* () {
          const owner = yield* createCompany("imap-certificate");
          const response = yield* send(
            connectPath,
            post(owner.user, fields("invoices", { host: aliased }))
          );
          assert.strictEqual(response.status, 422);
          const html = yield* Effect.promise(() => response.text());
          assert.include(html, '<p class="field-error" id="connection-host-error">');
          assert.include(html, "The certificate names another server");
          assert.include(html, "It names imap.provider.test, *.provider.test.");
          assert.include(html, `value="${aliased}"`);
          assert.include(html, 'value="invoices@example.test"');
          assert.notInclude(html, "the-right-password");
        })
    );

    it.effect("shows a security that disagrees with the port under Port, where the choice is", () =>
      Effect.gen(function* () {
        const owner = yield* createCompany("imap-security");
        const response = yield* send(
          connectPath,
          post(owner.user, fields("invoices", { port: "993", security: "starttls" }))
        );
        assert.strictEqual(response.status, 422);
        const html = yield* Effect.promise(() => response.text());
        assert.include(html, '<p class="field-error" id="connection-port-error">');
        assert.include(html, "The security follows the port: 993 opens TLS");
        assert.include(html, `value="${host}"`);
        assert.notInclude(html, "the-right-password");
      })
    );

    it.effect("refuses a login the server refused under the password, keeping all but it", () =>
      Effect.gen(function* () {
        const owner = yield* createCompany("imap-refused");
        mailbox.reply = "NO [AUTHENTICATIONFAILED] Authentication failed.";
        const response = yield* send(
          connectPath,
          post(owner.user, fields("invoices", { password: "a-wrong-password" }))
        );
        mailbox.reply = "OK Logged in";
        assert.strictEqual(response.status, 422);
        const html = yield* Effect.promise(() => response.text());
        assert.include(html, '<p class="field-error" id="connection-password-error">');
        assert.include(html, "The mail server refused the login");
        assert.include(html, `value="${host}"`);
        assert.notInclude(html, "a-wrong-password");
      })
    );

    it.effect(
      "shows the connected mailbox on the shared page, its folders and its own calls wording",
      () =>
        Effect.gen(function* () {
          const owner = yield* createCompany("imap-connected");
          // The one choice picks the port and its security: 143 starts TLS.
          const connected = yield* send(
            connectPath,
            post(owner.user, fields("invoices", { port: "143" }))
          );
          const page = yield* follow(connected, owner.user);
          for (const part of [
            "Mailbox connected and its folders listed.",
            `<dt>Server</dt><dd>${host}, port 143 (STARTTLS)</dd>`,
            "<dt>Username</dt><dd>invoices@example.test</dd>",
            "<dt>Added by</dt>",
            "7 folders. Found",
            '<span class="row-name">INBOX</span>',
            '<span class="row-name">Receipts</span>',
            "And 2 more."
          ])
            assert.include(page.html, part);
          // Its calls are introduced in its own words for what they keep.
          const path = connected.headers.get("location")!.split("?")[0]!;
          const calls = yield* read(`${path}/calls`, owner.user);
          assert.include(
            calls.html,
            "Of what patches read, subjects, bodies, addresses, search values, attachment filenames and upload tokens are never logged."
          );
          assert.notInclude(calls.html, "Query text keeps its first 8 KiB");
        })
    );

    it.effect(
      "needs attention with its reason and fixes, never Paused, until Test again or a new password",
      () =>
        Effect.gen(function* () {
          const owner = yield* createCompany("imap-paused");
          const connected = yield* send(connectPath, post(owner.user, fields("invoices")));
          const path = connected.headers.get("location")!.split("?")[0]!;
          mailbox.reply = "NO Login failed.";
          const tested = yield* send(`${path}/test`, post(owner.user));
          mailbox.reply = "OK Logged in";
          const html = yield* Effect.promise(() => tested.text());
          // The refused Test is the page's one notice, with the way out it names.
          assert.include(html, '<h1 class="title">email/invoices</h1>');
          assert.include(html, '<span class="badge badge-danger">Needs attention</span>');
          assert.include(html, "The mail server refused the login");
          assert.include(html, `<a class="btn btn-sm" href="${path}/rotate">Replace password…</a>`);
          // From then on it says why it needs attention, with both fixes, and never Paused.
          const page = yield* read(path, owner.user);
          assert.include(
            page.html,
            '<p class="notice-title">The mail server refused the password</p>'
          );
          assert.include(page.html, "calls stop until Test or Replace password succeeds");
          assert.include(
            page.html,
            `<a class="btn btn-primary btn-sm" href="${path}/rotate">Replace password…</a>`
          );
          assert.include(
            page.html,
            `<form method="post" action="${path}/test"><button class="btn btn-sm" type="submit">Test again</button></form>`
          );
          assert.notInclude(page.html, '<span class="badge">Paused</span>');
          const index = yield* read("/settings/integrations", owner.user);
          assert.include(index.html, '<span class="badge badge-danger">Needs attention</span>');
          assert.notInclude(index.html, '<span class="badge">Paused</span>');
          for (const filter of [
            "source=email",
            "source=imap",
            "q=email/invoices",
            "q=imap/invoices"
          ]) {
            const filtered = yield* read(`/settings/integrations?${filter}`, owner.user);
            assert.include(filtered.html, `href="${path}"`, filter);
          }
          const attention = yield* read("/settings/integrations?view=attention", owner.user);
          assert.include(attention.html, `href="${path}"`);
          // Replace password is the shared page, and a new password that works resumes it.
          const replace = yield* read(`${path}/rotate`, owner.user);
          for (const part of [
            "Replace the password for email/invoices",
            `Patchy logs in to ${host} as invoices@example.test with the new password before saving it.`,
            'type="password" id="connection-password"',
            "Test and replace password"
          ])
            assert.include(replace.html, part);
          const replaced = yield* send(
            `${path}/rotate`,
            post(owner.user, { password: "a-new-password" })
          );
          const after = yield* follow(replaced, owner.user);
          assert.include(after.html, "Password replaced and tested.");
          assert.notInclude(after.html, "The mail server refused the password");
          const deleted = yield* send(`${path}/delete`, post(owner.user));
          assert.match(deleted.headers.get("location")!, /\?result=delete&integration=email$/);
        })
    );

    const unticked = {
      smtpHost,
      smtpPort: "465",
      smtpUsername: "",
      smtpPassword: "",
      from: "invoices@example.test",
      fromName: "Accounts",
      saveCopy: "1"
    };
    const sending = { ...unticked, send: "1" };

    it.effect("connects a mailbox that sends too, with the login just typed", () =>
      Effect.gen(function* () {
        const owner = yield* createCompany("imap-sending");
        const connected = yield* send(connectPath, post(owner.user, fields("invoices", sending)));
        const page = yield* follow(connected, owner.user);
        for (const part of [
          "Patches can send from it as Accounts &lt;invoices@example.test&gt;.",
          "<dt>Sends as</dt><dd>Accounts &lt;invoices@example.test&gt;</dd>",
          `<dt>SMTP server</dt><dd>${smtpHost}, port 465 (TLS)</dd>`,
          "<dt>Sent today</dt><dd>0 of 200 · resets at 00:00 UTC</dd>"
        ])
          assert.include(page.html, part);
        // Replace password says where else the new one would go, and asks.
        const path = connected.headers.get("location")!.split("?")[0]!;
        const replace = yield* read(`${path}/rotate`, owner.user);
        const asked = /name="sendWithIt" value="snd_[a-z0-9]+"/;
        assert.match(replace.html, asked);
        assert.include(replace.html, ` checked>Send with it too, through ${smtpHost}`);
        const refused = yield* send(`${path}/rotate`, post(owner.user, { password: "" }));
        // A refusal keeps the answer: here, not to.
        const again = yield* Effect.promise(() => refused.text());
        assert.match(again, asked);
        assert.notInclude(again, " checked>Send with it too");
        // Unticked, whatever was typed under it is left alone: the mailbox only reads.
        const reads = yield* follow(
          yield* send(connectPath, post(owner.user, fields("reads-only", unticked))),
          owner.user
        );
        assert.notInclude(reads.html, "<dt>Sends as</dt>");
      })
    );

    it.effect("refuses sending at its own field, open, keeping all but the passwords", () =>
      Effect.gen(function* () {
        const owner = yield* createCompany("imap-sending-refused");
        const refused = (over: Record<string, string>) =>
          Effect.gen(function* () {
            const response = yield* send(
              connectPath,
              post(owner.user, fields("invoices", { ...sending, ...over }))
            );
            assert.strictEqual(response.status, 422);
            const html = yield* Effect.promise(() => response.text());
            assert.include(html, 'name="send" value="1" checked>Enable sending too');
            assert.include(html, 'value="Accounts"');
            assert.notInclude(html, "the-right-password");
            assert.notInclude(html, "a-relay-password");
            return html;
          });
        assert.include(yield* refused({ smtpHost: "10.0.0.5" }), 'id="connection-smtpHost-error"');
        assert.include(yield* refused({ from: "not an address" }), 'id="connection-from-error"');
        // Another username needs its own password: the mailbox's is never tried for it.
        assert.include(
          yield* refused({ smtpUsername: "relay" }),
          'id="connection-smtpPassword-error"'
        );
        smtpScript.login = "535 5.7.8 Bad credentials";
        const html = yield* refused({ smtpUsername: "relay", smtpPassword: "a-relay-password" });
        delete smtpScript.login;
        assert.include(html, 'id="connection-smtpPassword-error"');
        assert.include(html, "The SMTP server refused the login");
      })
    );

    it.effect("turns sending on, changes it and turns it off from Settings", () =>
      Effect.gen(function* () {
        const owner = yield* createCompany("imap-sending-settings");
        const connected = yield* send(connectPath, post(owner.user, fields("invoices")));
        const path = connected.headers.get("location")!.split("?")[0]!;
        const settings = yield* read(`${path}/settings`, owner.user);
        assert.include(settings.html, "Enable sending…");
        const enable = yield* read(`${path}/access`, owner.user);
        for (const part of [
          "Enable sending for email/invoices",
          "Patches that use this mailbox can send from it, and so can their guests.",
          'name="smtpUsername" value="invoices@example.test"',
          'name="from" value="invoices@example.test"',
          "Test and save"
        ])
          assert.include(enable.html, part);
        assert.notInclude(enable.html, "Enable sending too");
        // The mailbox's own password isn't used unasked.
        const without = yield* send(`${path}/access`, post(owner.user, sending));
        assert.strictEqual(without.status, 422);
        const on = yield* follow(
          yield* send(
            `${path}/access`,
            post(owner.user, {
              ...sending,
              smtpUsername: "relay",
              smtpPassword: "a-relay-password"
            })
          ),
          owner.user
        );
        assert.include(on.html, "Patches can send as Accounts &lt;invoices@example.test&gt;");
        assert.include(on.html, "Change sending…");
        const change = yield* read(`${path}/access`, owner.user);
        assert.include(change.html, 'name="send" value="1" checked>Enable sending too');
        assert.include(change.html, 'placeholder="Unchanged"');
        assert.notInclude(change.html, "a-relay-password");
        // The login refused later: only sending needs attention, with its two ways out.
        smtpScript.login = "535 5.7.8 Bad credentials";
        yield* send(`${path}/test`, post(owner.user));
        delete smtpScript.login;
        const halted = yield* read(path, owner.user);
        assert.include(halted.html, "The SMTP server refused the login");
        assert.include(halted.html, "they still read it");
        assert.include(halted.html, `href="${path}/access">Change sending…</a>`);
        const off = yield* follow(
          yield* send(`${path}/access`, post(owner.user, { ...unticked, sending: "1" })),
          owner.user
        );
        assert.include(off.html, "Sending is off, and Patchy forgot its SMTP login.");
        assert.include(off.html, "Enable sending…");
        assert.notInclude(off.html, "The SMTP server refused the login");
      })
    );
  }
);
