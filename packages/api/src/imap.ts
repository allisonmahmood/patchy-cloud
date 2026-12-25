import * as Struct from "effect/Struct";
import { integrationWire, wireRuntimeOperations } from "./integrationWire.js";
/**
 * Email (IMAP): one mailbox, read through operations Patchy writes, and sent from where an admin
 * lets patches send. Patch code names a folder and plain criteria, never an IMAP command, a search
 * string or a section: Patchy builds every command from these arguments, opens every folder with
 * EXAMINE and fetches with BODY.PEEK, so no read changes the mailbox or marks mail as read.
 *
 * `send` and `reply` go out over SMTP as the one address the connection sends from. Both are plain
 * text, and an `idempotencyKey` names each email, so asking again never sends it twice.
 *
 * A message is named by a ref, `{ connection, folder, uidValidity, uid }`: its UID within the
 * folder under one UIDVALIDITY. A ref from an earlier UIDVALIDITY fails `mailbox_reset`. Message-ID
 * is threading metadata, never identity.
 */
import { registry } from "@patchy/limits/registry";
import * as Schema from "effect/Schema";
import { ImapFolder } from "./imapSnapshot.js";
import { DefinitionName, FileContentType, Upload } from "./schemas.js";

const bound = (id: keyof typeof registry) => registry[id].default;

/** IMAP's nz-number: UIDs and UIDVALIDITY are unsigned 32-bit and never 0. */
export const IMAP_MAX_UID = 4_294_967_295;
const NzNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: IMAP_MAX_UID }));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A folder's full path in UTF-8, as `listFolders` answers it. */
export const ImapFolderPath = Schema.String.check(
  Schema.isBetweenLength(1, bound("imap.text.folder")),
  Schema.makeFilter((path) => !/[\0\r\n]/.test(path) || "A folder path has no NUL, CR or LF.")
);
export const ImapUid = NzNumber;
export const ImapUidValidity = NzNumber;

/**
 * One message: its connection's id, its folder, the folder's UIDVALIDITY when the ref was made,
 * and its UID there. A password change keeps refs valid; deleting and recreating a connection
 * doesn't.
 */
export const ImapMessageRef = Schema.Struct({
  connection: Schema.String.check(Schema.isBetweenLength(1, 128)),
  folder: ImapFolderPath,
  uidValidity: ImapUidValidity,
  uid: ImapUid
});
export type ImapMessageRef = typeof ImapMessageRef.Type;

const isCalendarDay = (day: string) => {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return year >= 1 && days !== undefined && date >= 1 && date <= days;
};
/** A calendar day, `YYYY-MM-DD`, compared with messages' internal dates as IMAP does. */
export const ImapDay = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((day) => isCalendarDay(day) || "Not a calendar day.")
);
const SearchValue = Schema.String.check(
  Schema.isBetweenLength(1, bound("imap.text.search")),
  Schema.makeFilter((value) => !/[\0-\x1F\x7F]/.test(value) || "A search value has no controls.")
);

/**
 * What a search matches, ANDed. `from`, `to` and `subject` are case-insensitive substring
 * matches on those headers, and `text` on the headers and the body together; `since` is on or
 * after a day and `before` strictly before one, by internal date; `unseen` true matches unread
 * mail and false read mail.
 */
export const ImapCriteria = Schema.Struct({
  from: Schema.optionalKey(SearchValue),
  to: Schema.optionalKey(SearchValue),
  subject: Schema.optionalKey(SearchValue),
  text: Schema.optionalKey(SearchValue),
  since: Schema.optionalKey(ImapDay),
  before: Schema.optionalKey(ImapDay),
  unseen: Schema.optionalKey(Schema.Boolean)
});
export type ImapCriteria = typeof ImapCriteria.Type;

/**
 * One part of a message by its IMAP section, such as `2` or `3.1`, as `getMessages` lists it:
 * numbers joined by dots, so never a raw section such as `HEADER`, `TEXT` or `2.MIME`.
 */
export const ImapSection = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[1-9][0-9]*(?:\.[1-9][0-9]*)*$/)
);

/** Patchy's cursor for the next page, or a scan's checkpoint, passed back as it came. */
const Cursor = Schema.String.check(Schema.isBetweenLength(1, 1024));

// ---------- what reads answer ----------

/** One folder as LIST names it now, with the last level of its path as `name`. */
export const ImapFolderEntry = Schema.Struct({ ...ImapFolder.fields, name: Schema.String });
export type ImapFolderEntry = typeof ImapFolderEntry.Type;

/** One address. A group's name alone, with no address, isn't one. */
export const ImapAddress = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  address: Schema.String
});
export type ImapAddress = typeof ImapAddress.Type;

/** One part of a message, from its `BODYSTRUCTURE`. */
export const ImapPart = Schema.Struct({
  /** The IMAP section, such as `1` or `2.1`. */
  part: Schema.String,
  contentType: Schema.String,
  filename: Schema.NullOr(Schema.String),
  /** The part's size on the wire, transfer-encoded: base64 runs about a third over its bytes. */
  encodedSize: Schema.Int,
  disposition: Schema.NullOr(Schema.Literals(["inline", "attachment"])),
  contentId: Schema.NullOr(Schema.String),
  /**
   * Whether the part is what a person reading the mail calls an attachment: one attached by
   * disposition, or one with a filename or of a type other than text that isn't a resource the
   * body embeds (inside `multipart/related` with a Content-ID, such as a logo) or a `message/*`
   * report, such as a bounce's delivery status or a read receipt's. Never the message's body, a
   * signed message's signature or a forwarded message's container; a forwarded message's own
   * files are. `hasAttachments` is true exactly when a part is one.
   */
  attachment: Schema.Boolean
});
export type ImapPart = typeof ImapPart.Type;

export const ImapSummary = Schema.Struct({
  ref: ImapMessageRef,
  from: Schema.Array(ImapAddress),
  to: Schema.Array(ImapAddress),
  cc: Schema.Array(ImapAddress),
  /**
   * Whether From, To, Cc or Reply-To had more addresses than the summary keeps, so a name missing
   * from them may still be on the message.
   */
  recipientsTruncated: Schema.Boolean,
  subject: Schema.NullOr(Schema.String),
  /** The sender's `Date` as ISO 8601, or `null` when it's missing or isn't a date. */
  date: Schema.NullOr(Schema.String),
  /** When the server took the message in, as ISO 8601: what `since` and `before` compare. */
  internalDate: Schema.NullOr(Schema.String),
  /** The whole message's size on the server, in bytes. */
  size: Schema.Int,
  flags: Schema.Array(Schema.String),
  /** Threading metadata, never identity: the ref names the message. */
  messageId: Schema.NullOr(Schema.String),
  inReplyTo: Schema.NullOr(Schema.String),
  references: Schema.Array(Schema.String),
  hasAttachments: Schema.Boolean
});
export type ImapSummary = typeof ImapSummary.Type;

export const ImapMessage = Schema.Struct({
  ...ImapSummary.fields,
  replyTo: Schema.Array(ImapAddress),
  /** Cleaned, lossy plain text of the body. */
  text: Schema.String,
  /** Whether the fetch or the bound left any of the body's text out. */
  truncated: Schema.Boolean,
  parts: Schema.Array(ImapPart),
  /** How the body is encrypted, when it is: its text is then empty, never decrypted. */
  encrypted: Schema.NullOr(Schema.Literals(["smime", "pgp"]))
});
export type ImapMessage = typeof ImapMessage.Type;

/** A ref that didn't read as a message. */
export const ImapUnread = Schema.Struct({
  error: Schema.Literals(["not_found", "malformed", "too_large"])
});
export type ImapUnread = typeof ImapUnread.Type;

const pageFields = {
  ok: Schema.Literal(true),
  messages: Schema.Array(ImapSummary),
  /** Pass back as `cursor` for the next page of this call; `null` once `done`. */
  cursor: Schema.NullOr(Schema.String),
  /** Whether the call has read everything it will; a page can be empty and not done. */
  done: Schema.Boolean
};

/** Each operation's arguments, without the alias, and its result. */
const listFoldersInput = Schema.Record(Schema.String, Schema.Never);
const folderStatusInput = Schema.Struct({ folder: ImapFolderPath });
const scanMessagesInput = Schema.Struct({
  folder: ImapFolderPath,
  since: Schema.optionalKey(ImapDay),
  after: Schema.optionalKey(Cursor),
  cursor: Schema.optionalKey(Cursor)
});
const listMessagesInput = Schema.Struct({
  folder: ImapFolderPath,
  cursor: Schema.optionalKey(Cursor)
});
const searchMessagesInput = Schema.Struct({
  folder: ImapFolderPath,
  ...ImapCriteria.fields,
  cursor: Schema.optionalKey(Cursor)
});
const getMessagesInput = Schema.Struct({
  refs: Schema.Array(ImapMessageRef).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(bound("imap.getMessages.refs"))
  )
});

/**
 * Stages one part of a message, decoded from its transfer encoding, as an Upload bound to the
 * caller, which the action adopts once with `ctx.files.<store>.put(name, upload)`. `size` is the
 * staged bytes' true size and `sha256` their digest; `filename` is display text, never a name to
 * store under. A message/rfc822 part is a container: its own parts are what stage.
 */
export const imapStageAttachment = {
  input: Schema.Struct({ ref: ImapMessageRef, part: ImapSection }),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    upload: Upload,
    size: Count,
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    contentType: FileContentType,
    filename: Schema.NullOr(Schema.String)
  })
} as const;

// ---------- sending ----------

/** An address mail goes to: plain ASCII, which every mail server takes. */
export const ImapEmail = Schema.String.check(
  Schema.isMaxLength(254),
  Schema.isPattern(
    /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9-]{2,63}$/
  )
);
/**
 * Names one email a person is sending. Patchy sends each key's email at most once, and answers the
 * same email asked for again with what became of it.
 */
export const ImapSendKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,128}$/));
const Recipients = Schema.Array(ImapEmail).check(Schema.isMaxLength(bound("imap.send.recipients")));
/** A plain-text body, counted in characters however they encode. */
const Body = Schema.String.check(
  Schema.isBetweenLength(1, bound("imap.send.text")),
  Schema.makeFilter((text) => !text.includes("\0") || "A body has no NUL.")
);
const Subject = Schema.String.check(
  Schema.isBetweenLength(1, 500),
  Schema.makeFilter((subject) => !/[\0-\x1F\x7F]/.test(subject) || "A subject has no controls.")
);
const sendInput = Schema.Struct({
  to: Recipients.check(Schema.isMinLength(1)),
  cc: Schema.optionalKey(Recipients),
  subject: Subject,
  text: Body,
  idempotencyKey: ImapSendKey
});
const replyInput = Schema.Struct({
  ref: ImapMessageRef,
  text: Body,
  cc: Schema.optionalKey(Recipients),
  idempotencyKey: ImapSendKey
});
/**
 * An email the mail server took. `refused` names recipients it turned away while taking the rest,
 * which never got it. `savedToSent` is whether Patchy filed a copy in the mailbox's Sent folder.
 * `replayed` marks an answer to a key that was sent before: nothing went out again.
 */
export const ImapSent = Schema.Struct({
  ok: Schema.Literal(true),
  messageId: Schema.String,
  refused: Schema.Array(Schema.String),
  savedToSent: Schema.Boolean,
  replayed: Schema.Boolean
});
export type ImapSent = typeof ImapSent.Type;

/** An operation's arguments on a declared connection: its alias beside the input. */
const withAlias = <F extends Schema.Struct.Fields>(input: Schema.Struct<F>) =>
  Schema.Struct({ connection: DefinitionName, ...input.fields });
export const imapWire = integrationWire({
  name: "imap",
  label: "Email",
  operations: {
    listFolders: {
      op: "imap.listFolders",
      access: "read",
      input: listFoldersInput,
      guest: Schema.Struct({ connection: DefinitionName }),
      output: Schema.Struct({
        ok: Schema.Literal(true),
        folders: Schema.Array(ImapFolderEntry),
        /** Whether the mailbox has more folders than one answer holds. */
        truncated: Schema.Boolean
      }),
      argsLimitId: "runtime.imap.bytes",
      liveDev: true
    },
    folderStatus: {
      op: "imap.folderStatus",
      access: "read",
      input: folderStatusInput,
      guest: withAlias(folderStatusInput),
      output: Schema.Struct({
        ok: Schema.Literal(true),
        messages: Count,
        unseen: Count,
        uidValidity: ImapUidValidity,
        uidNext: NzNumber
      }),
      argsLimitId: "runtime.imap.bytes",
      liveDev: true
    },
    scanMessages: {
      op: "imap.scanMessages",
      access: "read",
      input: scanMessagesInput,
      guest: withAlias(scanMessagesInput),
      output: Schema.Struct({ ...pageFields, checkpoint: Schema.String }),
      argsLimitId: "runtime.imap.bytes",
      liveDev: true
    },
    listMessages: {
      op: "imap.listMessages",
      access: "read",
      input: listMessagesInput,
      guest: withAlias(listMessagesInput),
      output: Schema.Struct(pageFields),
      argsLimitId: "runtime.imap.bytes",
      liveDev: true
    },
    searchMessages: {
      op: "imap.searchMessages",
      access: "read",
      input: searchMessagesInput,
      guest: withAlias(searchMessagesInput),
      output: Schema.Struct(pageFields),
      argsLimitId: "runtime.imap.bytes",
      liveDev: true
    },
    getMessages: {
      op: "imap.getMessages",
      access: "read",
      input: getMessagesInput,
      guest: withAlias(getMessagesInput),
      output: Schema.Struct({
        ok: Schema.Literal(true),
        messages: Schema.Array(Schema.Union([ImapMessage, ImapUnread]))
      }),
      argsLimitId: "runtime.imap.bytes",
      liveDev: true
    },
    stageAttachment: {
      op: "imap.stageAttachment",
      access: "read",
      input: imapStageAttachment.input,
      guest: withAlias(imapStageAttachment.input),
      output: imapStageAttachment.output,
      argsLimitId: "runtime.imap.bytes"
    },
    send: {
      op: "imap.send",
      access: "write",
      input: sendInput,
      guest: withAlias(sendInput),
      output: ImapSent,
      argsLimitId: "runtime.imap.bytes"
    },
    reply: {
      op: "imap.reply",
      access: "write",
      input: replyInput,
      guest: withAlias(replyInput),
      output: ImapSent,
      argsLimitId: "runtime.imap.bytes"
    }
  }
});
export const imapReads = Struct.omit(imapWire.operations, ["stageAttachment", "send", "reply"]);
export const imapSends = Struct.pick(imapWire.operations, ["send", "reply"]);
export type ImapSend = keyof typeof imapSends;
export type ImapRead = keyof typeof imapReads;
export const ImapListFolders = imapReads.listFolders.guest;
export const ImapFolderStatus = imapReads.folderStatus.guest;
export const ImapScanMessages = imapReads.scanMessages.guest;
export const ImapListMessages = imapReads.listMessages.guest;
export const ImapSearchMessages = imapReads.searchMessages.guest;
export const ImapGetMessages = imapReads.getMessages.guest;
export const ImapStageAttachment = imapWire.operations.stageAttachment.guest;
export const imapOperations = wireRuntimeOperations(imapWire.operations);
export type ImapOperation = keyof typeof imapOperations;
