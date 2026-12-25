// @effect-diagnostics nodeBuiltinImport:off -- a scripted SMTP server over real sockets and TLS.
import { createServer as createTcpServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import * as Effect from "effect/Effect";
import type { Certificates } from "./imap.js";

/** One email the scripted server took, or was being given when its script stopped it. */
export interface Received {
  readonly from: string;
  readonly to: ReadonlyArray<string>;
  /** The message as sent, dot-unstuffed, without the final dot. */
  readonly data: string;
}

/** What the scripted server says; a test may change it between emails. Every default says yes. */
export interface Script {
  /** The reply to a login: `235 …`, `535 …`, `454 …`. */
  login?: string;
  /** Whether it says it takes a login at all. */
  auth?: boolean;
  /** Whether 587 offers STARTTLS. */
  starttls?: boolean;
  /** Whether it takes the whole envelope at once, as most servers do. */
  pipelining?: boolean;
  mail?: string;
  /** The reply to one recipient. */
  recipient?: (address: string) => string;
  data?: string;
  /**
   * The reply to a whole message. `"drop"` closes the connection without one, as a server that
   * died would, and `"hang"` never answers.
   */
  accepted?: string;
  /** Runs once a login worked, before its reply. */
  onLogin?: () => Promise<void> | void;
}

export interface Served {
  /** Implicit TLS, what 465 dials. */
  readonly tls: number;
  /** Cleartext with STARTTLS, what 587 dials. */
  readonly plain: number;
  readonly script: Script;
  /** Every message whose final dot arrived, whatever the server then said. */
  readonly received: Array<Received>;
  /** Every command but a login's words, with `cleartext ` before one sent outside TLS. */
  readonly commands: Array<string>;
  /** The passwords logins gave, in order. */
  readonly passwords: Array<string>;
  /** Sessions still open now. */
  readonly sessions: () => number;
}

/** A minimal submission server on loopback, closed with the scope: what nodemailer needs of RFC 5321. */
export const serve = (certs: Certificates, script: Script = {}) =>
  Effect.gen(function* () {
    const received: Received[] = [];
    const commands: string[] = [];
    const passwords: string[] = [];
    const open = new Set<Socket>();
    const session = (socket: Socket, secure: boolean, greet: boolean) => {
      // One session is its outermost socket: STARTTLS's runs over the same connection.
      if (greet) {
        open.add(socket);
        socket.once("close", () => open.delete(socket));
      }
      socket.on("error", () => {});
      const say = (line: string) => socket.write(`${line}\r\n`);
      if (greet) say("220 smtp.scripted.test ready");
      let buffer = "";
      let mail: { from: string; to: string[] } | undefined;
      let inData = false;
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("latin1");
        for (;;) {
          if (inData) {
            const end = buffer.startsWith(".\r\n") ? 0 : buffer.indexOf("\r\n.\r\n");
            if (end === -1) return;
            const data = buffer.slice(0, end === 0 ? 0 : end + 2).replace(/^\./gm, "");
            buffer = buffer.slice(end === 0 ? 3 : end + 5);
            inData = false;
            received.push({ from: mail!.from, to: mail!.to, data });
            const answer = script.accepted ?? "250 2.0.0 Queued";
            if (answer === "drop") return void socket.destroy();
            if (answer !== "hang") say(answer);
            continue;
          }
          const end = buffer.indexOf("\r\n");
          if (end === -1) return;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const command = line.split(" ")[0]!.toUpperCase();
          commands.push(
            `${secure ? "" : "cleartext "}${command === "AUTH" ? line.split(" ").slice(0, 2).join(" ") : line}`
          );
          switch (command) {
            case "EHLO":
              say("250-smtp.scripted.test");
              if (!secure && script.starttls !== false) say("250-STARTTLS");
              if (secure && script.auth !== false) say("250-AUTH PLAIN LOGIN");
              if (secure && script.pipelining === true) say("250-PIPELINING");
              say("250 SIZE 10485760");
              break;
            case "HELO":
              say("250 smtp.scripted.test");
              break;
            case "STARTTLS":
              if (secure || script.starttls === false) {
                say("502 5.5.1 Not supported");
                break;
              }
              socket.off("data", onData);
              say("220 2.0.0 Go ahead");
              session(
                new TLSSocket(socket, { isServer: true, key: certs.key, cert: certs.cert }),
                true,
                false
              );
              return;
            case "AUTH": {
              const [, , words = ""] = line.split(" ");
              passwords.push(Buffer.from(words, "base64").toString("utf8").split("\0")[2] ?? "");
              void Promise.resolve(script.onLogin?.()).then(() =>
                say(script.login ?? "235 2.7.0 Accepted")
              );
              break;
            }
            case "MAIL":
              mail = { from: /<(.*?)>/.exec(line)?.[1] ?? "", to: [] };
              say(script.mail ?? "250 2.1.0 OK");
              break;
            case "RCPT": {
              const address = /<(.*?)>/.exec(line)?.[1] ?? "";
              const answer = script.recipient?.(address) ?? "250 2.1.5 OK";
              if (answer.startsWith("2")) mail?.to.push(address);
              say(answer);
              break;
            }
            case "DATA": {
              const answer = script.data ?? "354 Go on";
              inData = answer.startsWith("3");
              say(answer);
              break;
            }
            case "QUIT":
              say("221 2.0.0 Bye");
              socket.end();
              return;
            default:
              say("250 OK");
          }
        }
      };
      socket.on("data", onData);
    };
    const listen = (server: Server) =>
      Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<number>((resolve) => {
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                resolve(typeof address === "object" && address !== null ? address.port : 0);
              });
            })
        ),
        () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.close(() => resolve());
                for (const socket of open) socket.destroy();
              })
          )
      );
    const implicit = createTlsServer({ key: certs.key, cert: certs.cert }, (socket) =>
      session(socket, true, true)
    );
    implicit.on("tlsClientError", () => {});
    const plain = createTcpServer((socket) => session(socket, false, true));
    return {
      tls: yield* listen(implicit),
      plain: yield* listen(plain),
      script,
      received,
      commands,
      passwords,
      sessions: () => open.size
    } satisfies Served;
  });
