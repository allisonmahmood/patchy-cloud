import * as IntegrationTesting from "@patchy/integrations/testing";
import { assert, it } from "@effect/vitest";
import { CURRENT_RELEASE, WIRE_VERSION } from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import { Teams } from "@patchy/companies";
import { NodeCryptography } from "@patchy/core";
import { FileStaging, RuntimeLog } from "@patchy/runtime";
import { Binding } from "@patchy/runtime/core";
import * as Testing from "@patchy/sql/testing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { ImapFlow } from "imapflow";
import { inject } from "vitest";
import * as ConnectionStore from "../src/ConnectionStore.js";
import * as CredentialKeys from "../src/CredentialKeys.js";
import * as Network from "../src/imap/Network.js";
import * as Operations from "../src/imap/Operations.js";
import * as Senders from "../src/imap/Senders.js";
import * as Sessions from "../src/imap/Sessions.js";
import * as Smtp from "../src/imap/Smtp.js";
import * as Source from "../src/imap/Source.js";
import * as PostgresSource from "../src/postgres/Source.js";
import * as SqlConnectionStore from "../src/SqlConnectionStore.js";
import * as GithubTest from "../src/test/github.js";
import * as ImapTest from "../src/test/imap.js";
import * as RuntimeTest from "../src/test/runtime.js";

/**
 * Sending against real servers in Docker (`imapHarness.ts`): Mailpit takes the email over TLS on
 * 465 and STARTTLS on 587 and says what it got, and Dovecot takes its copy in the folder it marks
 * Sent and gives a reply the message it answers. Every refusal's case is offline (`src/imap`).
 */

const mail = inject("imap");
const who = { companyId: DEV_SEED.companyId, userId: DEV_SEED.userId };
const viewer = {
  user: { id: who.userId, name: "Dev", email: "dev@patchy.local" },
  company: { id: who.companyId, name: "Patchy Dev", handle: "patchy-dev" },
  admin: false
};
const network = Network.loopback(() => [
  {
    host: mail.dovecot.host,
    ports: {
      993: mail.dovecot.tls,
      143: mail.dovecot.plain,
      465: mail.smtp.tls,
      587: mail.smtp.starttls
    },
    ca: mail.ca
  }
]);
const services = Layer.mergeAll(
  IntegrationTesting.defaultLayer,
  CredentialKeys.layerFromKeys(Redacted.make(`test:${Buffer.alloc(32, 8).toString("base64")}`)),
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
  Sessions.layer.pipe(
    Layer.provideMerge(Source.layer),
    Layer.provideMerge(Smtp.layer),
    Layer.provide(network)
  )
).pipe(Layer.provideMerge(Testing.layer()), Layer.provideMerge(NodeCryptography.layer));

const login = {
  host: mail.dovecot.host,
  port: 993,
  security: "tls",
  username: mail.dovecot.username,
  password: mail.dovecot.password
} as const;
const sending: Senders.Input = {
  host: mail.smtp.host,
  port: 465,
  username: mail.dovecot.username,
  password: mail.dovecot.password,
  address: mail.dovecot.username,
  name: "Fernhill Büro",
  saveCopy: true
};

interface Caught {
  readonly From: { readonly Name: string; readonly Address: string };
  readonly To: ReadonlyArray<{ readonly Address: string }>;
  readonly Subject: string;
  readonly MessageID: string;
  readonly Text: string;
}
/** The latest email a server took, as it read it, and its raw headers. */
const latest = (api: string) =>
  Effect.promise(async () => {
    const message = (await (await fetch(`${api}/api/v1/message/latest`)).json()) as Caught;
    const headers = (await (await fetch(`${api}/api/v1/message/latest/headers`)).json()) as Record<
      string,
      ReadonlyArray<string>
    >;
    return { message, headers };
  });

const connected = (handle: string, over: Partial<Senders.Input> = {}) =>
  Effect.gen(function* () {
    const store = yield* SqlConnectionStore.make.pipe(Effect.provide(Teams.layer));
    const connection = yield* store.connect({
      integration: "imap",
      ...who,
      handle,
      description: "Live mailbox",
      credentials: Senders.submit({ ...login, sending: { ...sending, ...over } })
    });
    yield* RuntimeTest.seedPatch("livemail0001");
    const handlers = yield* Operations.makeHandlers.pipe(
      Effect.provideService(ConnectionStore.ConnectionStore, store),
      Effect.provideService(FileStaging.FileStaging, ImapTest.recordingStaging().service)
    );
    const call = (op: keyof typeof handlers, args: object) =>
      handlers[op].run({ connection: "mail", ...args }).pipe(
        Effect.provideService(
          Binding.Binding,
          Binding.Binding.of({
            companyId: who.companyId,
            patchId: "livemail0001",
            versionId: "ver_aaaaaaaaaaaaaaaaaaaaaaaa",
            wireVersion: WIRE_VERSION,
            scope: "company",
            correlationId: "imap-live",
            principal: { userId: viewer.user.id },
            identity: viewer,
            reauthorize: Effect.succeed(viewer),
            manifest: {
              manifestVersion: 1,
              release: CURRENT_RELEASE,
              tier: 2,
              tables: {},
              files: {},
              uses: { mail: { kind: "imap", handle, id: connection.id, revision: 1 } }
            }
          })
        ),
        Effect.map((answer) => answer as unknown as Record<string, unknown>)
      );
    return { store, connection, call };
  });

it.layer(services, { timeout: "120 seconds", excludeTestServices: true })(
  "IMAP sends, live",
  (it) => {
    it.effect("sends over both ports, files the copy in Sent, and replies in its thread", () =>
      Effect.gen(function* () {
        const { call } = yield* connected("live-tls");
        const text = "Grüße,\n.\n.. and a line starting with dots\n\nBcc: not a header\n";
        const sent = yield* call("imap.send", {
          to: ["ada@supplier.example"],
          cc: ["bo@supplier.example"],
          subject: "Überweisung für Rechnung 42 ✓",
          text,
          idempotencyKey: "live-key-0001"
        });
        assert.deepInclude(sent, { refused: [], savedToSent: true, replayed: false });
        const { message, headers } = yield* latest(mail.smtp.tlsApi);
        assert.deepInclude(message, { Subject: "Überweisung für Rechnung 42 ✓" });
        assert.deepStrictEqual(message.From, {
          Name: "Fernhill Büro",
          Address: mail.dovecot.username
        });
        assert.strictEqual(message.Text.replaceAll("\r\n", "\n").trimEnd(), text.trimEnd());
        assert.strictEqual(`<${message.MessageID}>`, sent.messageId);
        assert.isUndefined(headers["Bcc"]);
        // The copy, as Patchy reads the mailbox: in Sent, already read, the same message.
        const found = (yield* call("imap.listMessages", { folder: "Sent" })) as {
          readonly messages?: ReadonlyArray<{
            readonly ref: object;
            readonly messageId: string;
            readonly flags: ReadonlyArray<string>;
            readonly subject: string;
          }>;
        };
        const copy = found.messages?.[0];
        assert.strictEqual(copy?.messageId, sent.messageId);
        assert.isTrue(copy?.flags.includes("\\Seen"));
        // Answering a supplier's message, over the other port.
        yield* Effect.promise(async () => {
          const owner = new ImapFlow({
            host: "127.0.0.1",
            port: mail.dovecot.tls,
            secure: true,
            servername: mail.dovecot.host,
            tls: { ca: [mail.ca], minVersion: "TLSv1.2" },
            auth: { user: mail.dovecot.username, pass: mail.dovecot.password },
            logger: false
          });
          await owner.connect();
          await owner.append(
            "INBOX",
            [
              "From: Ada <ada@supplier.example>",
              "Reply-To: Billing <billing@supplier.example>",
              `To: ${mail.dovecot.username}`,
              "Subject: =?UTF-8?Q?Rechnung_42_=E2=9C=93?=",
              "Message-ID: <live-sends-1@supplier.example>",
              "Date: Fri, 25 Dec 2026 09:00:00 +0000",
              "Content-Type: text/plain; charset=utf-8",
              "",
              "Bezahlt?",
              ""
            ].join("\r\n")
          );
          await owner.logout();
        });
        const other = yield* connected("live-starttls", { port: 587, saveCopy: false });
        const mine = (yield* other.call("imap.listMessages", { folder: "INBOX" })) as typeof found;
        yield* other.call("imap.reply", {
          ref: mine.messages![0]!.ref,
          text: "Danke",
          idempotencyKey: "live-key-0002"
        });
        const reply = yield* latest(mail.smtp.starttlsApi);
        assert.deepStrictEqual(
          reply.message.To.map(({ Address }) => Address),
          ["billing@supplier.example"]
        );
        assert.strictEqual(reply.message.Subject, "Re: Rechnung 42 ✓");
        assert.deepStrictEqual(reply.headers["In-Reply-To"], ["<live-sends-1@supplier.example>"]);
      })
    );

    it.effect("refuses a wrong SMTP password on both ports, connecting nothing", () =>
      Effect.gen(function* () {
        for (const port of [465, 587] as const) {
          const refused = yield* connected(`live-refused-${port}`, {
            port,
            password: "not-the-password"
          }).pipe(Effect.flip);
          assert.instanceOf(refused, Smtp.LoginRefused);
        }
      })
    );
  }
);
