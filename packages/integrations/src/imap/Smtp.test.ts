import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ImapTest from "../test/imap.js";
import * as SmtpTest from "../test/smtp.js";
import * as Network from "./Network.js";
import * as Smtp from "./Smtp.js";

/**
 * SMTP submission over real sockets and TLS, against a scripted server: what Patchy needs before
 * it gives a server the password, and which of the three things it says happened to an email.
 */

const host = "smtp.example.test";
class Certs extends Context.Service<Certs, ImapTest.Certificates>()("test/imap/SmtpCerts") {}
const message = new TextEncoder().encode("Subject: Hello\r\n\r\nHi.\r\n.A dotted line.\r\n");
const envelope = { from: "invoices@example.test", to: ["ada@example.com", "bo@example.com"] };

const setup = (script: SmtpTest.Script = {}, signer?: ImapTest.Certificates) =>
  Effect.gen(function* () {
    const certs = yield* Certs;
    const served = yield* SmtpTest.serve(signer ?? certs, script);
    const network = Network.loopback(() => [
      { host, ports: { 465: served.tls, 587: served.plain }, ca: certs.ca }
    ]);
    const smtp = yield* Smtp.make.pipe(Effect.provide(network));
    const settings = (port: Smtp.Port = 465): Smtp.Settings => ({
      host,
      port,
      username: "invoices@example.test",
      password: Redacted.make("the-sending-password")
    });
    /** One email, with a real clock's deadline `within` milliseconds from now. */
    const send = (within = 5_000, port: Smtp.Port = 465) =>
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* smtp.open(settings(port), Date.now() + 5_000);
          return yield* session.send(envelope, message, Date.now() + within);
        })
      );
    return { served, smtp, settings, send };
  });

it.layer(Layer.effect(Certs, ImapTest.certificates([host])), { excludeTestServices: true })(
  "SMTP submission",
  (it) => {
    it.effect("sends over TLS at once on 465, and only after STARTTLS on 587", () =>
      Effect.gen(function* () {
        const { served, send } = yield* setup();
        assert.deepStrictEqual(yield* send(5_000, 465), { refused: [] });
        assert.deepStrictEqual(yield* send(5_000, 587), { refused: [] });
        assert.lengthOf(served.received, 2);
        for (const email of served.received) {
          assert.deepStrictEqual([email.from, email.to], [envelope.from, envelope.to]);
          assert.strictEqual(email.data, new TextDecoder().decode(message));
        }
        // Before TLS, nothing but the greeting and the ask for TLS.
        assert.deepStrictEqual(
          served.commands.filter((line) => line.startsWith("cleartext")),
          ["cleartext EHLO [127.0.0.1]", "cleartext STARTTLS"]
        );
        assert.deepStrictEqual(served.passwords, ["the-sending-password", "the-sending-password"]);
      })
    );

    it.effect("never gives the password to a server that isn't who it says, over TLS", () =>
      Effect.gen(function* () {
        const refused = (
          script: SmtpTest.Script,
          port: Smtp.Port,
          signer?: ImapTest.Certificates
        ) =>
          Effect.gen(function* () {
            const { served, smtp, settings } = yield* setup(script, signer);
            const error = yield* smtp.check(settings(port)).pipe(Effect.flip);
            assert.lengthOf(served.passwords, 0);
            return error instanceof Smtp.Unreachable ? error.reason : error._tag;
          });
        const stranger = yield* ImapTest.certificates([host]);
        const other = yield* ImapTest.certificates(["smtp.provider.test"]);
        for (const port of [465, 587] as const)
          assert.strictEqual(yield* refused({}, port, stranger), "certificate_untrusted");
        assert.strictEqual(yield* refused({ starttls: false }, 587), "starttls_unavailable");
        assert.strictEqual(yield* refused({ auth: false }, 465), "login_unsupported");
        // Trusted, but another host's: the refusal names whose it is.
        const named = yield* SmtpTest.serve(other);
        const smtp = yield* Smtp.make.pipe(
          Effect.provide(
            Network.loopback(() => [
              { host, ports: { 465: named.tls, 587: named.plain }, ca: other.ca }
            ])
          )
        );
        for (const port of [465, 587] as const) {
          const error = yield* smtp
            .check({ host, port, username: "a", password: Redacted.make("b") })
            .pipe(Effect.flip);
          assert.instanceOf(error, Smtp.Unreachable);
          assert.strictEqual(error.reason, "certificate_mismatch");
          assert.include(error.message, "smtp.provider.test");
        }
        assert.lengthOf(named.passwords, 0);
      })
    );

    it.effect("dials no private address", () =>
      Effect.gen(function* () {
        const smtp = yield* Smtp.make.pipe(
          Effect.provide(
            Layer.succeed(
              Network.Network,
              Network.Network.of({
                ...Context.get(yield* Layer.build(Network.layer), Network.Network),
                resolve: () => Effect.succeed(["93.184.216.34", "10.0.0.5"])
              })
            )
          )
        );
        const error = yield* smtp
          .check({ host, port: 465, username: "a", password: Redacted.make("b") })
          .pipe(Effect.flip);
        assert.instanceOf(error, Smtp.Unreachable);
        assert.strictEqual(error.reason, "private_address");
        assert.include(error.message, "10.0.0.5");
      })
    );

    it.effect("tells a refused login from one the server can't take now", () =>
      Effect.gen(function* () {
        const { served, smtp, settings } = yield* setup();
        served.script.login = "535 5.7.139 Authentication unsuccessful, SMTP is off";
        const refused = yield* smtp.check(settings()).pipe(Effect.flip);
        assert.instanceOf(refused, Smtp.LoginRefused);
        assert.include(refused.message, "SMTP is off");
        served.script.login = "454 4.7.0 Temporary authentication failure";
        const later = yield* smtp.check(settings()).pipe(Effect.flip);
        assert.instanceOf(later, Smtp.Unreachable);
        assert.strictEqual(later.reason, "unavailable");
      })
    );

    it.effect("says nothing left when the server refused the email at any step", () =>
      Effect.gen(function* () {
        const replies: ReadonlyArray<readonly [SmtpTest.Script, boolean]> = [
          [{ mail: "550 5.7.1 Not your address" }, true],
          [{ recipient: () => "550 5.1.1 Unknown user" }, true],
          [{ data: "451 4.3.0 Try later" }, false],
          [{ accepted: "554 5.7.1 Looks like spam" }, true],
          [{ accepted: "452 4.2.2 Over quota" }, false],
          [{ accepted: "550-5.7.1 Not\r\n550 5.7.1 today" }, true]
        ];
        // One command at a time, and the whole envelope at once, as most servers take it.
        const steps = replies.flatMap(([script, permanent]) => [
          [script, permanent] as const,
          [{ ...script, pipelining: true }, permanent] as const
        ]);
        for (const [script, permanent] of steps) {
          const { send } = yield* setup(script);
          const error = yield* send().pipe(Effect.flip);
          assert.instanceOf(error, Smtp.Refused);
          assert.strictEqual(error.permanent, permanent, error.reply);
        }
      })
    );

    it.effect("names the recipients refused while the rest were taken", () =>
      Effect.gen(function* () {
        const { served, send } = yield* setup({
          recipient: (address) =>
            address.startsWith("bo@") ? "550 5.1.1 Unknown user" : "250 2.1.5 OK"
        });
        assert.deepStrictEqual(yield* send(), { refused: ["bo@example.com"] });
        assert.deepStrictEqual(served.received[0]?.to, ["ada@example.com"]);
      })
    );

    it.effect("can't say what became of an email whose answer never came", () =>
      Effect.gen(function* () {
        const dropped = yield* setup({ accepted: "drop" });
        assert.instanceOf(yield* dropped.send().pipe(Effect.flip), Smtp.Unconfirmed);
        const silent = yield* setup({ accepted: "hang" });
        assert.instanceOf(yield* silent.send(300).pipe(Effect.flip), Smtp.Unconfirmed);
        // An answer that isn't one, and a yes to one recipient before the connection went.
        for (const script of [
          { accepted: "354 Go on" },
          { accepted: "OK, thanks" },
          { accepted: "550oops" },
          { accepted: "550-No\r\n250 Yes" },
          { accepted: "2 Sure" },
          {
            pipelining: true,
            accepted: "drop",
            recipient: (address: string) => (address.startsWith("bo@") ? "550 No" : "250 OK")
          }
        ]) {
          const unclear = yield* setup(script);
          assert.instanceOf(yield* unclear.send().pipe(Effect.flip), Smtp.Unconfirmed);
        }
        // The server had it both times.
        assert.lengthOf(dropped.served.received, 1);
        assert.lengthOf(silent.served.received, 1);
      })
    );

    it.effect("tells the server nothing once it's too late, and leaves no session open", () =>
      Effect.gen(function* () {
        const late = yield* setup();
        const error = yield* late.send(0).pipe(Effect.flip);
        assert.instanceOf(error, Smtp.Unreachable);
        assert.strictEqual(error.reason, "timeout");
        assert.isFalse(late.served.commands.some((line) => line.startsWith("MAIL")));
        const refused = yield* setup({ login: "535 5.7.8 Bad credentials" });
        yield* refused.smtp.check(refused.settings()).pipe(Effect.flip);
        const untaken = yield* setup({ auth: false });
        yield* untaken.smtp.check(untaken.settings()).pipe(Effect.flip);
        yield* Effect.sleep("100 millis");
        for (const { served } of [late, refused, untaken]) assert.strictEqual(served.sessions(), 0);
      })
    );

    it.effect("gives back a Message-ID the server put in place of Patchy's", () =>
      Effect.gen(function* () {
        const { send } = yield* setup({
          accepted: "250 2.0.0 OK <abc@x.prod.outlook.com> [Hostname=x.prod.outlook.com]"
        });
        assert.strictEqual((yield* send()).messageId, "<abc@x.prod.outlook.com>");
      })
    );
  }
);
