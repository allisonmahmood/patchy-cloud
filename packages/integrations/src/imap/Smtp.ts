// @effect-diagnostics nodeBuiltinImport:off -- TLS identity checks, IP classification and the message stream are the native transport boundary.
// @effect-diagnostics globalTimersInEffect:off -- a send ends itself on time even where Effect can't interrupt it.
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { checkServerIdentity, rootCertificates } from "node:tls";
import { ContractLimits } from "@patchy/limits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { parseServerMessageId } from "nodemailer/lib/smtp-connection/server-message-id.js";
import * as Network from "./Network.js";
import { certificateNames, Host, Password, Username } from "./Source.js";

/**
 * Mail submission for a mailbox that may send: one SMTP session per email, through the server and
 * login an admin typed. The password goes only to that host, at an address Patchy resolved and
 * checked, over TLS 1.2 or later with a certificate that names the host: 465 opens TLS at once and
 * 587 must offer STARTTLS before the login. There's no autodiscovery and no other host.
 *
 * SMTP can't be asked what became of an email. So `send` says which of three things happened: the
 * server took it, nothing left (`Refused`, `Unreachable`), or the connection was lost once the
 * message had started and no answer came (`Unconfirmed`), which must never be sent again.
 */

const SecretCause = Schema.Redacted(Schema.Unknown, { disallowJsonEncode: true });

/** The submission ports, each with its one security: 465 opens TLS, 587 starts it. */
export const Port = Schema.Literals([465, 587]);
export type Port = typeof Port.Type;

/** What a sender's ciphertext holds: where its password may go, bound with it. */
export const Credentials = Schema.Struct({
  host: Host,
  port: Port,
  username: Username,
  password: Password
});
export type Credentials = typeof Credentials.Type;

const credentialsJson = Schema.fromJsonString(Credentials);
const encodeCredentials = Schema.encodeSync(credentialsJson);
const decodeCredentials = Schema.decodeUnknownEffect(credentialsJson, {
  onExcessProperty: "error"
});
export const seal = (value: Credentials) => Redacted.make(encodeCredentials(value));
export const unseal = (secret: Redacted.Redacted<string>) =>
  decodeCredentials(Redacted.value(secret));

/** A login's settings, the password redacted. */
export interface Settings extends Omit<Credentials, "password"> {
  readonly password: Redacted.Redacted<string>;
}
export const settings = (value: Credentials): Settings => ({
  ...value,
  password: Redacted.make(value.password)
});

// ---------- refusals ----------

const reasons = [
  "host_not_found",
  "private_address",
  "tls_failed",
  "certificate_untrusted",
  "certificate_mismatch",
  "starttls_unavailable",
  "login_unsupported",
  "unavailable",
  "timeout"
] as const;

/** The session never got as far as an email: nothing left. `reason` is what the server missed. */
export class Unreachable extends Schema.TaggedError<Unreachable>()("SmtpUnreachable", {
  host: Schema.String,
  reason: Schema.Literals(reasons),
  /** The address, the certificate's names or the server's reply, where one says more. */
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(SecretCause)
}) {
  readonly status = 422;
  get code() {
    return `smtp_${this.reason}` as const;
  }
  override get message() {
    const { host, detail } = this;
    const said = detail === undefined ? "" : ` It said: ${detail}`;
    switch (this.reason) {
      case "host_not_found":
        return `${host} doesn't resolve to an address. Check the SMTP server's name in your mail settings.`;
      case "private_address":
        return `${host} resolves to ${detail ?? "a private address"}, which isn't a public address. Patchy connects only to mail servers reachable from the internet.`;
      case "tls_failed":
        return `The TLS handshake with ${host} failed. The SMTP server must offer TLS 1.2 or later.`;
      case "certificate_untrusted":
        return `${host}'s certificate isn't one Patchy trusts. The SMTP server must present a valid certificate from a public certificate authority.`;
      case "certificate_mismatch":
        return `${host}'s certificate doesn't name ${host}${detail === undefined ? "" : `. It names ${detail}`}. Type the provider's own server name instead.`;
      case "starttls_unavailable":
        return `${host} doesn't offer STARTTLS on port 587, and Patchy never sends a password unencrypted. Use port 465 if the server has it.`;
      case "login_unsupported":
        return `${host} doesn't take a password login here.${said}`;
      case "timeout":
        return `${host} didn't finish answering in time. Nothing was sent.`;
      case "unavailable":
        return `${host} couldn't be reached or closed the connection.${said} Nothing was sent.`;
    }
  }
}

/** The SMTP server refused the username and password. A connection's own login pauses sending. */
export class LoginRefused extends Schema.TaggedError<LoginRefused>()("SmtpLoginRefused", {
  host: Schema.String,
  /** The server's reply, cleaned: some say how to fix it, such as turning SMTP on. */
  reply: Schema.String
}) {
  readonly code = "smtp_auth_failed";
  readonly status = 422;
  override get message() {
    return `${this.host} refused this username and password for sending. It said: ${this.reply}`;
  }
}

/** The server said no to this email, or to every recipient: nothing left. */
export class Refused extends Schema.TaggedError<Refused>()("SmtpRefused", {
  host: Schema.String,
  reply: Schema.String,
  /** A 5xx: the same email would be refused again. */
  permanent: Schema.Boolean
}) {}

/** The message had started and no answer came: it may have left, or not. */
export class Unconfirmed extends Schema.TaggedError<Unconfirmed>()("SmtpUnconfirmed", {
  host: Schema.String,
  cause: Schema.optionalKey(SecretCause)
}) {}

export type OpenError = Unreachable | LoginRefused;
export type SendError = Unreachable | Refused | Unconfirmed;

/** An email the server took. */
export interface Accepted {
  /** Recipients it turned away while taking the rest. */
  readonly refused: ReadonlyArray<string>;
  /** The Message-ID the server put in place of Patchy's, where its answer says it did. */
  readonly messageId?: string;
}
/** A logged-in session, good for one email. */
export interface Session {
  /** Never fails because the caller went away: it settles by `deadline`, in epoch milliseconds. */
  readonly send: (
    envelope: { readonly from: string; readonly to: ReadonlyArray<string> },
    message: Uint8Array,
    deadline: number
  ) => Effect.Effect<Accepted, SendError>;
}

export class Smtp extends Context.Service<
  Smtp,
  {
    /** Test: a fresh session's TLS and login, with nothing sent. */
    readonly check: (settings: Settings) => Effect.Effect<void, OpenError>;
    /** A fresh, logged-in session, opened by `deadline` and closed with its scope. */
    readonly open: (
      settings: Settings,
      deadline: number
    ) => Effect.Effect<Session, OpenError, Scope.Scope>;
  }
>()("@patchy/integrations/imap/Smtp") {}

// ---------- one session's mechanics ----------

/** What nodemailer attaches to the errors it hands over; the classifier reads only these. */
interface Failure {
  readonly code?: string;
  readonly originalCode?: string;
  readonly command?: string;
  readonly response?: string;
  readonly responseCode?: number;
}
const failureOf = (error: unknown): Failure =>
  typeof error === "object" && error !== null ? (error as Failure) : {};

/** A server's reply as one short printable line. */
const line = (reply: string | undefined) =>
  (reply ?? "")
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200) || "no reason given";

/**
 * What a whole reply plainly says, or nothing: every line of it one code, `250-` before the last
 * and `250 ` on it. Nodemailer reads only the first digits, so `550oops`, or a no whose last line is
 * a yes, comes out of it as an answer.
 */
const verdict = (reply: string | undefined): "yes" | "no" | undefined => {
  const lines = (reply ?? "").split(/\r?\n/);
  const code = lines[0]!.slice(0, 3);
  const plain = lines.every(
    (each, index) =>
      each.startsWith(code) && (index === lines.length - 1 ? /^\d{3}( |$)/ : /^\d{3}-/).test(each)
  );
  return !plain ? undefined : code.startsWith("2") ? "yes" : /^[45]/.test(code) ? "no" : undefined;
};

/** Codes at AUTH that say the login is wrong or not allowed; others say the server can't take one. */
const loginRefusals: ReadonlySet<number> = new Set([530, 534, 535, 538]);

/** What stopped a session before it was logged in. */
const classify = (
  host: string,
  progress: { readonly secured: () => boolean; readonly mismatch: () => string | undefined },
  error: unknown
): OpenError => {
  const { code, originalCode = "", response, responseCode, command = "" } = failureOf(error);
  const cause = Redacted.make(error);
  if (code === "EAUTH") {
    if (responseCode !== undefined && loginRefusals.has(responseCode))
      return new LoginRefused({ host, reply: line(response) });
    return new Unreachable({
      host,
      reason:
        responseCode !== undefined && responseCode < 500 ? "unavailable" : "login_unsupported",
      ...(response === undefined ? {} : { detail: line(response) }),
      cause
    });
  }
  if (code === "ETIMEDOUT") return new Unreachable({ host, reason: "timeout", cause });
  const names = progress.mismatch();
  if (names !== undefined || originalCode === "ERR_TLS_CERT_ALTNAME_INVALID")
    return new Unreachable({
      host,
      reason: "certificate_mismatch",
      ...(names === undefined || names === "" ? {} : { detail: names }),
      cause
    });
  if (/CERT|SIGNATURE|ISSUER|UNABLE_TO_VERIFY/.test(originalCode))
    return new Unreachable({ host, reason: "certificate_untrusted", cause });
  // STARTTLS is required on 587: a server that has none answers it, or a HELO it fell back to.
  if (!progress.secured() && (command === "STARTTLS" || command === "EHLO"))
    return new Unreachable({
      host,
      reason: response === undefined ? "tls_failed" : "starttls_unavailable",
      cause
    });
  if (/^(ERR_)?(SSL|TLS)|EPROTO/.test(originalCode))
    return new Unreachable({ host, reason: "tls_failed", cause });
  return new Unreachable({
    host,
    reason: "unavailable",
    ...(response === undefined ? {} : { detail: line(response) }),
    cause
  });
};

export const make = Effect.gen(function* () {
  const network = yield* Network.Network;

  /** The address to dial: the host resolves, and every address it resolves to is admitted. */
  const admit = Effect.fn("Smtp.admit")(function* (host: string) {
    const addresses = yield* network.resolve(host).pipe(
      Effect.mapError(
        (error) =>
          new Unreachable({
            host,
            reason: error.reason === "EAI_AGAIN" ? "unavailable" : "host_not_found"
          })
      )
    );
    if (addresses.length === 0) return yield* new Unreachable({ host, reason: "host_not_found" });
    const refused = addresses.find((address) => !network.admits(host, address));
    if (refused !== undefined)
      return yield* new Unreachable({ host, reason: "private_address", detail: refused });
    // IPv4 first, so a process without IPv6 egress still reaches a dual-stack server.
    return [...addresses].sort((a, b) => Number(isIP(a) !== 4) - Number(isIP(b) !== 4))[0]!;
  });

  const open = Effect.fn("Smtp.open")(function* (settings: Settings, deadline: number) {
    const { host, port } = settings;
    const address = yield* admit(host);
    const target = network.destination({ host, address, port });
    const extra = network.ca(host);
    const milliseconds = Math.min(
      yield* ContractLimits.get("imap.session.connect"),
      deadline - (yield* Clock.currentTimeMillis)
    );
    if (milliseconds <= 0) return yield* new Unreachable({ host, reason: "timeout" });
    let mismatch: string | undefined;
    const connection = new SMTPConnection({
      host: target.address,
      port: target.port,
      secure: port === 465,
      // On 587 a server without STARTTLS never sees the password.
      requireTLS: port === 587,
      // An address literal, as mail apps greet with: never this process's own host name.
      name: "[127.0.0.1]",
      tls: {
        servername: host,
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
        ...(extra === undefined ? {} : { ca: [...rootCertificates, ...extra] }),
        checkServerIdentity: (_name, certificate) => {
          const error = checkServerIdentity(host, certificate);
          if (error !== undefined) mismatch = certificateNames(certificate).slice(0, 10).join(", ");
          return error;
        }
      },
      connectionTimeout: milliseconds,
      greetingTimeout: milliseconds,
      socketCloseTimeout: 0,
      maxResponseSize: 65_536,
      logger: false
    });
    // However this ends, a refused login included, the session never outlives its scope.
    yield* Effect.addFinalizer(() => Effect.sync(() => connection.close()));
    const progress = { secured: () => connection.secure, mismatch: () => mismatch };
    yield* Effect.callback<void, OpenError>((resume) => {
      const fail = (error: unknown) => resume(Effect.fail(classify(host, progress, error)));
      // A broken session is reported by event, before its login or after: always listened for.
      connection.on("error", fail);
      connection.connect((error) => {
        if (error) return fail(error);
        // Nothing is sent to a server that takes no login, the password least of all.
        if (!connection.allowsAuth)
          return resume(Effect.fail(new Unreachable({ host, reason: "login_unsupported" })));
        connection.login(
          { user: settings.username, pass: Redacted.value(settings.password) },
          (refused) => (refused ? fail(refused) : resume(Effect.void))
        );
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: Math.max(1, deadline - (yield* Clock.currentTimeMillis)),
        orElse: () => Effect.fail(new Unreachable({ host, reason: "timeout" }))
      })
    );

    const send: Session["send"] = (envelope, message, until) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        // Its own timer ends it, so it settles even where an interruption can't reach it.
        Effect.callback<Accepted, SendError>((resume) => {
          // Too late already: the server is told nothing.
          if (until <= now)
            return resume(Effect.fail(new Unreachable({ host, reason: "timeout" })));
          // The server is sent the first byte only once it accepted a sender, a recipient and DATA.
          let started = false;
          const stream = new Readable({
            read() {
              started = true;
              this.push(message);
              this.push(null);
            }
          });
          const timer = setTimeout(() => {
            const late = started
              ? new Unconfirmed({ host })
              : new Unreachable({ host, reason: "timeout" });
            connection.close();
            resume(Effect.fail(late));
          }, until - now);
          connection.send(
            { from: envelope.from, to: [...envelope.to], size: message.byteLength },
            stream,
            (error, info) => {
              clearTimeout(timer);
              if (!error && verdict(info.response) !== "yes")
                return resume(Effect.fail(new Unconfirmed({ host })));
              if (!error) {
                // Read with the host typed: nodemailer only knows the address it dialled.
                const messageId = parseServerMessageId(info.response, host);
                return resume(
                  Effect.succeed({
                    refused: info.rejected,
                    ...(messageId === undefined ? {} : { messageId })
                  })
                );
              }
              const { code, command, response, responseCode } = failureOf(error);
              // Once it started, only the server's plain no to the whole message says it didn't go.
              const no = code === "EMESSAGE" && command === "DATA" && verdict(response) === "no";
              if (started && !no)
                return resume(Effect.fail(new Unconfirmed({ host, cause: Redacted.make(error) })));
              resume(
                Effect.fail(
                  responseCode === undefined
                    ? new Unreachable({
                        host,
                        reason: "unavailable",
                        cause: Redacted.make(error)
                      })
                    : new Refused({
                        host,
                        reply: line(response),
                        permanent: responseCode >= 500
                      })
                )
              );
            }
          );
        })
      );
    return { send } satisfies Session;
  });

  const check = Effect.fn("Smtp.check")(function* (settings: Settings) {
    const deadline =
      (yield* Clock.currentTimeMillis) + (yield* ContractLimits.get("imap.send.deadline"));
    yield* Effect.scoped(open(settings, deadline));
  });

  return Smtp.of({ check, open });
});

/** Needs the network from whoever launches it, as `Source` does. */
export const layer = Layer.effect(Smtp, make);
