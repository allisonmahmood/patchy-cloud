import { ImapEmail, type ImapSnapshot } from "@patchy/api";
import { ago, checkbox, checkboxFields, type ProductMark } from "@patchy/core";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as ConnectionStore from "../ConnectionStore.js";
import type * as ConnectFrame from "../ConnectFrame.js";
import * as View from "../ConnectionsView.js";
import * as Fields from "../Fields.js";
import * as Senders from "./Senders.js";
import type * as Smtp from "./Smtp.js";
import * as Source from "./Source.js";

/**
 * What the connections pages say about an IMAP mailbox; the layout around it is every
 * integration's. The connect page is the shared frame: what a mailbox needs,
 * then its login (one choice for port and security, which follows the port), then its name. The
 * password is typed into this page only and never written back. The connection page names the
 * server and username, counts the folders, and keeps a refused login's way out on top.
 *
 * Sending is one checkbox, "Enable sending too", and the SMTP login and address it asks for: on
 * the connect page beside the mailbox's own login, and over Settings for a mailbox already
 * connected, where unticking it turns sending off.
 */

type Connection = Extract<ConnectionStore.Connection, { readonly integration: "imap" }>;
type Submitted = Readonly<Record<string, string | undefined>>;

export const integration = { key: "imap", label: "Email (IMAP)", mark: { icon: "mail" } } as const;
/** A mailbox's mark: Gmail's logo on Gmail's server, which Google Workspace mailboxes share, else the envelope. */
export const mark = (connection: Connection): ProductMark =>
  connection.display.host === "imap.gmail.com" ? { logo: "gmail" } : integration.mark;
export const offer = { integration, line: "A mailbox's messages and attachments" };
const sendingOf = (connection: ConnectionStore.Connection) =>
  connection.integration === "imap" ? connection.sending : null;
/** `Accounts <invoices@example.com>`, or the address alone. */
const senderOf = (sending: Pick<Senders.Sending, "address" | "name">) =>
  sending.name === null ? sending.address : `${sending.name} <${sending.address}>`;
export const accessAction = (connection: ConnectionStore.Connection) =>
  sendingOf(connection) === null ? "Enable sending" : "Change sending";
export const actions: View.Actions = {
  refresh: "Refresh folders",
  rotate: "Replace password",
  access: "Enable sending"
};
export const results = {
  connect: (connection: ConnectionStore.Connection) => {
    const sending = sendingOf(connection);
    return `Mailbox connected and its folders listed.${sending === null ? "" : ` Patches can send from it as ${senderOf(sending)}.`}`;
  },
  test: (connection: ConnectionStore.Connection) =>
    `Mailbox tested: it logged in, listed its folders and opened INBOX${sendingOf(connection) === null ? "" : ", and its SMTP login worked"}.`,
  access: (connection: ConnectionStore.Connection) => {
    const sending = sendingOf(connection);
    return sending === null
      ? "Sending is off, and Patchy forgot its SMTP login. Patches still read the mailbox."
      : `The SMTP login worked. Patches can send as ${senderOf(sending)}; refresh one to get its new client.`;
  },
  rotate: (connection: ConnectionStore.Connection) =>
    connection.status === "connected"
      ? "Password replaced and tested. Patches keep reading the same mailbox."
      : "Password replaced and tested. The connection stays paused until you resume it.",
  refresh:
    "Folders refreshed. Existing patches keep their pinned folders; regenerate before publishing against the new ones.",
  reconnect: "Mailbox tested and resumed. Its snapshot revision is unchanged."
};
/** What recent calls keep of an IMAP call, an attachment's stage and a sent email included. */
export const logged =
  "Each call keeps its operation, who made it, when, how long it took and how much it read: rows, or an attachment's size. A send also keeps the subject and first three recipients it was asked for, and a reply the people it copies. Of what patches read, subjects, bodies, addresses, search values, attachment filenames and upload tokens are never logged.";

/** The SMTP port choice, as `ports` is IMAP's: 465 opens TLS at once, 587 starts it. */
const smtpPorts: ReadonlyArray<{ readonly port: Smtp.Port; readonly label: string }> = [
  { port: 465, label: "465 (TLS)" },
  { port: 587, label: "587 (STARTTLS)" }
];
/** The port choice, which decides the security too: 993 opens TLS at once, 143 starts it. */
const ports = [
  { port: 993, security: "tls", label: "993 (TLS)" },
  { port: 143, security: "starttls", label: "143 (STARTTLS)" }
] as const;

export const source = (connection: Connection) =>
  `${connection.display.username} at ${connection.display.host}`;
export const facts = (connection: Connection): ReadonlyArray<readonly [string, string]> => [
  [
    "Server",
    `${connection.display.host}, port ${ports.find((item) => item.port === connection.display.port)?.label ?? connection.display.port}`
  ],
  ["Username", connection.display.username],
  ...(connection.sending === null
    ? []
    : ([
        ["Sends as", senderOf(connection.sending)],
        [
          "SMTP server",
          `${connection.sending.host}, port ${smtpPorts.find((item) => item.port === connection.sending?.port)?.label}`
        ]
      ] as const))
];
/** Today's emails against the day's budget, while it sends; `count` is undefined when unread. */
export const sentToday = (
  connection: Connection,
  count: number | undefined,
  budget: number
): ReadonlyArray<readonly [string, string]> =>
  connection.sending === null
    ? []
    : [
        [
          "Sent today",
          count === undefined ? "Couldn't be read" : `${count} of ${budget} · resets at 00:00 UTC`
        ]
      ];
/** What patches may do with it, which Enable or Change sending changes. */
export const allowed = (connection: Connection) =>
  connection.sending === null ? "Read" : `Read, and send as ${senderOf(connection.sending)}`;
/** What it holds, as Settings names it: the password, never shown, and whose login it is. */
export const credential = (connection: Connection) => ({
  label: "Password",
  detail: `Stored · for ${connection.display.username}`
});

const whose = { test: "Test", refresh: "Refresh", reconnect: "Resume" } as const;
/**
 * A login the mail server refused, until a Test or Replace password logs in: whose login it was,
 * when, and the two ways out. Patchy stops logging in meanwhile, its login pause, which the pages
 * call Needs attention: Paused is what an admin does, and stays separate, since an admin's pause
 * changes the connection's status and the login pause doesn't.
 */
export const attention = (
  connection: Connection,
  people: ReadonlyMap<string, string>,
  now: number
): View.Attention | undefined => {
  const paused = connection.display.paused;
  if (paused === undefined) return sendingAttention(connection, now);
  const who =
    paused.during === "call"
      ? "a patch's call"
      : `${(paused.by === undefined ? undefined : people.get(paused.by)) ?? "an admin"}'s ${whose[paused.during]}`;
  return {
    tone: "danger",
    title: "The mail server refused the password",
    text: `It refused ${who} ${ago(paused.at, now)}${paused.reply === null ? "" : ` (${paused.reply})`}. Patchy stopped logging in so the mail host won't block it, and calls stop until Test or Replace password succeeds.`,
    fixes: [
      {
        href: View.connectionPath(connection.id, "rotate"),
        label: "Replace password…",
        primary: true
      },
      { href: View.connectionPath(connection.id, "test"), label: "Test again", post: true }
    ]
  };
};

/** An SMTP login the server refused: only sending stops, until its Test or Change sending works. */
const sendingAttention = (connection: Connection, now: number): View.Attention | undefined => {
  const sending = connection.sending;
  if (sending === null || sending.paused === null) return undefined;
  return {
    tone: "warning",
    title: "The SMTP server refused the login",
    text: `Patches can't send from this mailbox; they still read it. ${sending.host} refused it ${ago(sending.paused.at, now)} and said: ${sending.paused.reply}`,
    fixes: [
      {
        href: View.connectionPath(connection.id, "access"),
        label: "Change sending…",
        primary: true
      },
      { href: View.connectionPath(connection.id, "test"), label: "Test again", post: true }
    ]
  };
};

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
const SHOWN = 5;

/** "13 folders.", then the first folders by path. */
export const reads = (snapshot: ImapSnapshot) => ({
  summary: `${plural(snapshot.folders.length, "folder")}${snapshot.truncated ? ", and more the snapshot doesn't keep" : ""}.`,
  items: snapshot.folders.slice(0, SHOWN).map((folder) => folder.path),
  more: Math.max(0, snapshot.folders.length - SHOWN)
});

export const consequences = {
  disconnect:
    "Patches that declare it can't read the mailbox or send from it until an admin resumes it. What they already imported stays in each patch. Resuming logs in again first."
};

// ---------- connecting ----------

const requirements = [
  "IMAP over TLS 1.2 or later, on port 993, or 143 with STARTTLS",
  "A certificate from a public authority naming the host you type",
  "A username and password, or an app password",
  "An address reachable from the internet, with no IP allowlist"
];

/** The login, as the connect page asks for it: one choice for the port, whose security follows. */
const login: Fields.Layout = [
  [
    {
      kind: "text",
      name: "host",
      field: "host",
      label: "Server",
      placeholder: "imap.example.com",
      maxlength: 253,
      mono: true
    },
    {
      kind: "select",
      name: "port",
      field: "port",
      label: "Port",
      choices: ports.map((item) => ({ value: String(item.port), label: item.label })),
      initial: "993",
      width: "sm"
    }
  ],
  {
    kind: "text",
    name: "username",
    field: "username",
    label: "Username",
    hint: "Often the whole address.",
    maxlength: 320
  },
  {
    kind: "secret",
    name: "password",
    field: "password",
    label: "Password",
    hint: "Or an app password. Encrypted, and never shown again.",
    autocomplete: "new-password",
    maxlength: 1024
  }
];

// ---------- sending ----------

/** What sending asks for. On the connect page an empty login is the mailbox's own, just typed. */
const sendingFields = (own: boolean, stored: boolean): Fields.Layout => [
  [
    {
      kind: "text",
      name: "smtpHost",
      field: "smtpHost",
      label: "SMTP server",
      placeholder: "smtp.example.com",
      maxlength: 253,
      mono: true
    },
    {
      kind: "select",
      name: "smtpPort",
      field: "smtpPort",
      label: "Port",
      choices: smtpPorts.map((item) => ({ value: String(item.port), label: item.label })),
      initial: "465",
      width: "sm"
    }
  ],
  [
    {
      kind: "text",
      name: "smtpUsername",
      field: "smtpUsername",
      label: "Username",
      maxlength: 320,
      exact: true,
      ...(own ? { optional: "Same as above" } : {})
    },
    {
      kind: "secret",
      name: "smtpPassword",
      field: "smtpPassword",
      label: "Password",
      autocomplete: "new-password",
      maxlength: 1024,
      ...(own ? { optional: "Same as above" } : stored ? { optional: "Unchanged" } : {})
    }
  ],
  [
    {
      kind: "text",
      name: "from",
      field: "from",
      label: "From address",
      placeholder: "invoices@example.com",
      maxlength: 254,
      exact: true
    },
    {
      kind: "text",
      name: "fromName",
      field: "fromName",
      label: "From name",
      placeholder: "Accounts",
      maxlength: 100,
      optional: true
    }
  ]
];
const sendingShows: ReadonlyArray<View.Field> = [
  "smtpHost",
  "smtpPort",
  "smtpUsername",
  "smtpPassword",
  "from",
  "fromName"
];
/** The copy is on until the form was sent without it. */
const saveCopy = (submitted: Submitted) =>
  checkbox({
    name: "saveCopy",
    value: "1",
    label: "Save a copy in Sent (Gmail saves its own)",
    checked: submitted.smtpHost === undefined || submitted.saveCopy === "1"
  });
const sendingForm = (
  submitted: Submitted,
  refusal: View.Notice | undefined,
  look: { readonly own: boolean; readonly stored: boolean }
) =>
  `${Fields.renderAll(sendingFields(look.own, look.stored), submitted, refusal)}${saveCopy(submitted)}`;
const enableSending = (submitted: Submitted, fields: string) =>
  checkboxFields({
    name: "send",
    value: "1",
    label: "Enable sending too",
    checked: submitted.send === "1",
    fields
  });

/** What the connect page asks for, in the shared frame. */
export const connect: ConnectFrame.ConnectSpec = {
  getIt: {
    title: "Check the mailbox",
    steps: ["Patchy works with a mailbox that has:"],
    list: requirements,
    note: "Accounts that need Google or Microsoft sign-in can't connect this way."
  },
  paste: {
    title: "Fill in its login",
    fields: login,
    after: (submitted, refusal) =>
      enableSending(submitted, sendingForm(submitted, refusal, { own: true, stored: false })),
    shows: sendingShows
  },
  name: { example: "invoices", describe: "Supplier invoices and statements" },
  once: {
    reads: "the whole mailbox",
    devReads: true,
    also: ["If you enable sending, all of them can send from it too"],
    cannot: ["Reading never changes anything in the mailbox"],
    caveat: "Use a shared or dedicated mailbox, not a person's own."
  }
};

/** Refusals a new password fixes, with the next step that offers one. */
export const credentialNextSteps: ReadonlyMap<string, string> = new Map([
  ["auth_failed", "Replace password…"]
]);

/** Refusals about the login, shown under the field they're about rather than atop the page. */
export const credentialRefusals: ReadonlyMap<string, View.Field> = new Map([
  ["imap_host_not_found", "host"],
  ["imap_private_address", "host"],
  ["imap_tls_failed", "host"],
  ["imap_certificate_untrusted", "host"],
  ["imap_certificate_mismatch", "host"],
  ["imap_not_imap4", "host"],
  ["imap_preauth", "host"],
  ["imap_port_not_allowed", "port"],
  ["imap_starttls_unavailable", "port"],
  ["imap_login_disabled", "username"],
  ["imap_no_inbox", "username"],
  ["auth_failed", "password"],
  ["smtp_host_not_found", "smtpHost"],
  ["smtp_private_address", "smtpHost"],
  ["smtp_tls_failed", "smtpHost"],
  ["smtp_certificate_untrusted", "smtpHost"],
  ["smtp_certificate_mismatch", "smtpHost"],
  ["smtp_unavailable", "smtpHost"],
  ["smtp_timeout", "smtpHost"],
  ["smtp_starttls_unavailable", "smtpPort"],
  ["smtp_login_unsupported", "smtpUsername"],
  ["smtp_auth_failed", "smtpPassword"],
  ["smtp_password_needed", "smtpPassword"]
]);
export const refusalTitles: ReadonlyMap<string, string> = new Map([
  ["imap_certificate_mismatch", "The certificate names another server"],
  ["auth_failed", "The mail server refused the login"],
  ["smtp_certificate_mismatch", "The certificate names another server"],
  ["smtp_auth_failed", "The SMTP server refused the login"]
]);

/** The password, as Replace password asks for it. */
const newPassword: Fields.Spec = {
  kind: "secret",
  name: "password",
  field: "password",
  label: "New password",
  hint: "Or an app password.",
  autocomplete: "new-password",
  maxlength: 1024
};

/**
 * Sending that logs in under the mailbox's own username, which Replace password asks about, naming
 * where the new password would go. The answer names the very sending it was asked about, so one
 * changed since the dialog was drawn never gets the password.
 */
const sharesLogin = (connection: ConnectionStore.Connection) => {
  const sending = sendingOf(connection);
  return connection.integration === "imap" && sending?.username === connection.display.username
    ? sending
    : undefined;
};

export const rotate = {
  title: (name: string) => `Replace the password for ${name}`,
  consequence: (connection: ConnectionStore.Connection) =>
    `Patchy logs in${connection.integration === "imap" ? ` to ${connection.display.host} as ${connection.display.username}` : ""} with the new password before saving it. If it works, Patchy logs in with it again.`,
  fields: (
    submitted: Submitted,
    refusal: View.Notice | undefined,
    connection: ConnectionStore.Connection
  ) => {
    const field = Fields.render(newPassword, submitted, refusal, true);
    const sending = sharesLogin(connection);
    return sending === undefined
      ? field
      : `${field}${checkbox({ name: "sendWithIt", value: sending.revision, label: `Send with it too, through ${sending.host}`, checked: submitted.sendWithIt !== undefined })}`;
  },
  shows: ["password"],
  initial: (connection: ConnectionStore.Connection): Submitted =>
    sharesLogin(connection) === undefined ? {} : { sendWithIt: "1" }
} as const;

/**
 * Enable sending, for a mailbox already connected, and Change sending, whose checkbox also turns
 * it off. A stored SMTP password stays for the login it was given with; any other needs its own.
 */
export const access = {
  title: (name: string, connection: ConnectionStore.Connection) =>
    sendingOf(connection) === null ? `Enable sending for ${name}` : `Change sending for ${name}`,
  consequence: (connection: ConnectionStore.Connection) =>
    connection.blockGuests
      ? "Patches that use this mailbox can send from it."
      : "Patches that use this mailbox can send from it, and so can their guests.",
  submit: "Test and save",
  fields: (submitted: Submitted, refusal?: View.Notice) => {
    const stored = submitted.sending === "1";
    const fields = sendingForm(submitted, refusal, { own: false, stored });
    return stored
      ? `<input type="hidden" name="sending" value="1">${enableSending(submitted, fields)}`
      : `<input type="hidden" name="send" value="1">${fields}`;
  },
  shows: sendingShows,
  initial: (connection: ConnectionStore.Connection): Submitted => {
    if (connection.integration !== "imap") return {};
    const { sending, display } = connection;
    if (sending === null)
      return {
        smtpUsername: display.username,
        ...(isEmail(display.username) ? { from: display.username } : {})
      };
    return {
      sending: "1",
      send: "1",
      smtpHost: sending.host,
      smtpPort: String(sending.port),
      smtpUsername: sending.username,
      from: sending.address,
      fromName: sending.name ?? "",
      // Gmail's is Gmail's doing: moved to another server, copies go on.
      ...(sending.saveCopy || filesItsOwn(sending.host) ? { saveCopy: "1" } : {})
    };
  }
} as const;

const refusedSending = (field: View.Field, message: string): View.Notice => ({
  message,
  code: "invalid_credentials",
  status: 422,
  field
});
const isEmail = Schema.is(ImapEmail);
const isName = Schema.is(Senders.Name);
/** Gmail files what it sends itself: a copy of Patchy's would be a second one. */
const filesItsOwn = (host: string) => host === "smtp.gmail.com";
/**
 * The submitted sending, or the refusal at the field that stops it. `login` is the mailbox's own,
 * typed on the same form, which empty fields stand for; without one, an empty password asks to
 * keep the one stored.
 */
const submittedSending = (
  form: Submitted,
  login?: { readonly username: string; readonly password: string }
): Senders.Input | View.Notice => {
  const host = (form.smtpHost ?? "").trim().toLowerCase().replace(/\.$/, "");
  const choice = smtpPorts.find((item) => item.port === Number(form.smtpPort));
  const username = (form.smtpUsername ?? "").trim() || (login?.username ?? "");
  const typed = form.smtpPassword ?? "";
  const password = typed || (username === login?.username ? login.password : undefined);
  const address = (form.from ?? "").trim();
  const name = (form.fromName ?? "").trim();
  if (!isHost(host))
    return refusedSending(
      "smtpHost",
      "Type the SMTP server's name, such as smtp.example.com, not its address."
    );
  if (choice === undefined)
    return refusedSending(
      "smtpPort",
      "Patchy sends on port 465 with TLS, or on 587 with STARTTLS."
    );
  if (!isUsername(username))
    return refusedSending("smtpUsername", "Type the username the SMTP server knows.");
  if (password === undefined ? login !== undefined : !isPassword(password))
    return refusedSending("smtpPassword", "Type the password for this SMTP login.");
  if (!isEmail(address))
    return refusedSending(
      "from",
      "Type the address the mail comes from, such as invoices@example.com."
    );
  if (name !== "" && !isName(name))
    return refusedSending("fromName", "Use up to 100 characters on one line.");
  return {
    host,
    port: choice.port,
    username,
    ...(password === undefined ? {} : { password }),
    address,
    name: name === "" ? null : name,
    saveCopy: form.saveCopy === "1" && !filesItsOwn(host)
  };
};

const refused = (field: Source.InvalidCredentials["field"]): View.Notice => ({
  message: new Source.InvalidCredentials({ field }).message,
  code: "invalid_credentials",
  status: 422,
  field
});
const isHost = Schema.is(Source.Host);
const isUsername = Schema.is(Source.Username);
const isPassword = Schema.is(Source.Password);

/**
 * The submitted login as one secret, or the refusal at the field that stops it. The form's one
 * port choice decides the security; a `security` sent beside it must agree. Replace password
 * keeps the connection's host, port, security and username, and takes only the new password. A
 * connected mailbox's form without one is Enable or Change sending, which the login isn't part of.
 */
export const credentials = (
  form: Submitted,
  current?: ConnectionStore.Connection
): Redacted.Redacted<string> | View.Notice => {
  if (current !== undefined && form.password === undefined) {
    const sending = form.send === "1" ? submittedSending(form) : null;
    return sending !== null && "message" in sending ? sending : Senders.submit({ sending });
  }
  const kept = current?.integration === "imap" ? current.display : undefined;
  const host = kept?.host ?? (form.host ?? "").trim().toLowerCase().replace(/\.$/, "");
  const choice = ports.find((item) => item.port === (kept?.port ?? Number(form.port)));
  const username = kept?.username ?? (form.username ?? "").trim();
  const password = form.password ?? "";
  if (!isHost(host)) return refused("host");
  if (choice === undefined) return refused("port");
  // The form has no security control: the port choice carries it, so a refusal sits there.
  if (kept === undefined && form.security !== undefined && form.security !== choice.security)
    return {
      ...refused("security"),
      message: "The security follows the port: 993 opens TLS, and 143 starts it with STARTTLS.",
      field: "port"
    };
  if (!isUsername(username)) return refused("username");
  if (!isPassword(password)) return refused("password");
  const typed = { host, port: choice.port, security: choice.security, username, password };
  if (current !== undefined)
    return Senders.submit({
      ...typed,
      ...(form.sendWithIt === undefined ? {} : { sendWithIt: form.sendWithIt })
    });
  if (form.send !== "1") return Senders.submit(typed);
  const sending = submittedSending(form, typed);
  return "message" in sending ? sending : Senders.submit({ ...typed, sending });
};

/** The provider-owned content inside the shared connection page. */
export const connectionAbout = (
  connection: Connection,
  people: ReadonlyMap<string, string>,
  now: number
) => ({
  source: source(connection),
  facts: facts(connection),
  credential: credential(connection),
  access: allowed(connection),
  attention: attention(connection, people, now)
});
