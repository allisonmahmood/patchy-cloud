import { ImapStageAttachment, imapWire, encodeRecent } from "@patchy/api";
import * as Call from "../Call.js";
import * as DevDoor from "../DevDoor.js";
import * as DevHandlers from "../DevHandlers.js";
import { readHandlers } from "../DevReadHandlers.js";
/**
 * The operations patch code calls on one IMAP mailbox: its folders, a folder's status, the
 * ascending import, newest-first lists and searches, and whole messages. Every command is built
 * here from typed arguments; folders are opened with EXAMINE and messages fetched with BODY.PEEK,
 * so no read changes the mailbox or marks mail as read. Where an admin lets patches send, `send`
 * and `reply` (`Sends.ts`) go out over SMTP, and the one thing they do to the mailbox is file
 * their copy in its Sent folder. Each call borrows a session
 * from `Sessions` and runs a fresh EXAMINE of the folder it reads, so a cursor, checkpoint or ref
 * from an earlier UIDVALIDITY fails `mailbox_reset`. Results leave the host through their wire
 * schema only.
 */
import * as WideEvents from "@patchy/analytics/wide-events";
import {
  FileContentType,
  imapReads,
  imapStageAttachment,
  imapSends,
  imapSpecialUses,
  type DeclarationMetadata,
  type ImapFolderEntry,
  type ImapRead,
  type ImapSnapshot
} from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import { registry } from "@patchy/limits/registry";
import { Binding, FileStaging, Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as HttpClient from "effect/http/HttpClient";
import type { FetchQueryObject, ImapFlow, ImapFlowError, ListResponse } from "imapflow";
import * as ConnectionStore from "../ConnectionStore.js";
import { ViewerRefusal, type Target } from "../definition.js";
import {
  ForeignRef,
  InvalidCheckpoint,
  InvalidCursor,
  MailboxReset,
  ResultTooLarge
} from "./read/Errors.js";
import * as Message from "./read/Message.js";
import * as Plan from "./read/Plan.js";
import { refKey, uidSet } from "./read/Refs.js";
import * as Results from "./read/Results.js";
import { readStructure } from "./read/Structure.js";
import * as Summary from "./read/Summary.js";
import * as Attachments from "./Attachments.js";
import type { Original } from "./Compose.js";
import * as Sends from "./Sends.js";
import * as Smtp from "./Smtp.js";
import * as Sessions from "./Sessions.js";
import * as ImapSource from "./Source.js";
import { target } from "./Registration.js";

export class ConnectionNotDeclared extends Schema.TaggedError<ConnectionNotDeclared>()(
  "ImapConnectionNotDeclared",
  {}
) {
  readonly code = "connection_not_declared" as const;
  readonly status = 400;
  override get message() {
    return "This email connection is not declared by this version.";
  }
}

/** The folder couldn't be opened: it's gone, or it holds only other folders. */
export class FolderNotFound extends Schema.TaggedError<FolderNotFound>()("ImapFolderNotFound", {
  folder: Schema.String
}) {
  readonly code = "not_found" as const;
  readonly status = 404;
  override get message() {
    return `The mailbox has no folder ${this.folder} that can be opened. listFolders names the ones it has.`;
  }
  get details() {
    return { folder: this.folder };
  }
}

/**
 * The mailbox no longer meets a requirement it met when it was connected, such as its certificate
 * or address. `reason` is the refusal an admin's Test would name.
 */
export class MailboxUnreachable extends Schema.TaggedError<MailboxUnreachable>()(
  "ImapMailboxUnreachable",
  { reason: Schema.String }
) {
  readonly code = "source_unavailable" as const;
  readonly status = 503;
  override get message() {
    return "The mail server no longer meets what Patchy needs to log in to it. An admin can Test the connection at /settings/integrations, which names what changed.";
  }
  get details() {
    return { reason: this.reason };
  }
}

export const Errors = Schema.Union([
  ConnectionNotDeclared,
  FolderNotFound,
  MailboxUnreachable,
  InvalidCursor,
  InvalidCheckpoint,
  MailboxReset,
  ForeignRef,
  ResultTooLarge,
  Attachments.MessageNotFound,
  Attachments.PartNotFound,
  Attachments.NotAFile,
  Attachments.AttachmentTooLarge,
  Sessions.Busy,
  Sessions.SessionLost,
  Sessions.CommandRefused,
  ImapSource.LoginRefused,
  ImapSource.ConnectionPaused,
  ImapSource.Unavailable,
  ImapSource.Throttled,
  ImapSource.Timeout,
  ImapSource.Overflow,
  Runtime.InvalidRequest,
  ...Sends.Errors.members,
  ...ViewerRefusal.members,
  Runtime.TooLarge,
  Runtime.LimitExceeded
]);
/**
 * Failures after which the session's last command had finished, so it can go back to the pool:
 * the server answered, or Patchy refused what it answered.
 */
const isReusable = Schema.is(
  Schema.Union([
    FolderNotFound,
    InvalidCursor,
    InvalidCheckpoint,
    MailboxReset,
    ResultTooLarge,
    Runtime.TooLarge,
    Attachments.MessageNotFound,
    Attachments.PartNotFound,
    Attachments.NotAFile
  ])
);

const MAX_RESULT = registry["runtime.result.bytes"].default;
const MAX_FOLDERS = registry["imap.snapshot.folders"].default;
const MAX_PATH = registry["imap.text.folder"].default;
type Json = typeof Schema.Json.Type;
type Inputs = { readonly [K in ImapRead]: (typeof imapReads)[K]["input"]["Type"] };
type Outputs = { readonly [K in ImapRead]: (typeof imapReads)[K]["output"]["Type"] };
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

export type { Target } from "../definition.js";

// ---------- the mailbox, as one call reads it ----------

/** The result through its operation's wire schema, so nothing outside it leaves the host. */
const result = <K extends ImapRead>(name: K) => {
  const encode = Schema.encodeEffect(imapReads[name].output);
  return (value: Outputs[K]) =>
    Effect.flatMap(
      Effect.mapError(encode(value), (cause) => new Runtime.SourceUnavailable({ cause })),
      (encoded) =>
        Buffer.byteLength(encodeJson(encoded as Json), "utf8") > MAX_RESULT
          ? Effect.fail(
              new Runtime.TooLarge({ maxBytes: MAX_RESULT, limitId: "runtime.result.bytes" })
            )
          : Effect.succeed(encoded as Json)
    );
};

/** One command on the session; its failure says what it means for the session. */
const command = <A>(session: Sessions.Session, work: (client: ImapFlow) => Promise<A>) =>
  Effect.tryPromise({
    try: () => work(session.client),
    catch: (error) => Sessions.failure(session, error)
  });

const refusedNo = (error: unknown) =>
  error instanceof Error && (error as ImapFlowError).responseStatus === "NO";

/**
 * A fresh EXAMINE of `folder`, the call's mailbox boundary: ImapFlow's own lock could reuse a
 * folder already selected without one. A NO means it can't be opened; UIDNEXT comes from STATUS
 * where EXAMINE leaves it out.
 */
const examine = Effect.fnUntraced(function* (session: Sessions.Session, folder: string) {
  const opened = yield* Effect.tryPromise({
    try: () => session.client.mailboxOpen(folder, { readOnly: true }),
    catch: (error) =>
      refusedNo(error) ? new FolderNotFound({ folder }) : Sessions.failure(session, error)
  });
  let uidNext = opened.uidNext;
  if (!Number.isSafeInteger(uidNext) || uidNext < 1) {
    const status = yield* command(session, (client) => client.status(folder, { uidNext: true }));
    uidNext = status === false ? 1 : (status.uidNext ?? 1);
  }
  const mailbox: Plan.Mailbox = {
    uidValidity: Number(opened.uidValidity),
    uidNext,
    messages: opened.exists
  };
  return mailbox;
});

/** What a summary reads of each message: never its body, and only the References header. */
const summaryQuery: FetchQueryObject = {
  uid: true,
  flags: true,
  internalDate: true,
  size: true,
  envelope: true,
  bodyStructure: true,
  headers: ["references"]
};

/** The planners' commands, on the session's examined folder. */
const plannerSource = (
  session: Sessions.Session
): Plan.Source<
  Summary.Fetched,
  ImapSource.Overflow | Sessions.CommandRefused | Sessions.SessionLost,
  never
> => ({
  esearch: session.client.capabilities.has("ESEARCH"),
  search: (range, criteria) =>
    Effect.flatMap(
      command(session, (client) => client.search(Plan.searchQuery(range, criteria), { uid: true })),
      (found) =>
        Array.isArray(found)
          ? Effect.succeed(found)
          : // ImapFlow answers a refused search `false`: never "no matches".
            Effect.fail(new Sessions.CommandRefused({ host: session.host, answer: "NO" }))
    ),
  searchMin: (range, criteria) =>
    Effect.flatMap(
      command(session, (client) =>
        client.search(Plan.searchQuery(range, criteria), { uid: true, returnOptions: ["MIN"] })
      ),
      (found) =>
        found === false || found === undefined || Array.isArray(found)
          ? Effect.fail(new Sessions.CommandRefused({ host: session.host, answer: "NO" }))
          : Effect.succeed(found.min)
    ),
  uidAt: (sequence) =>
    Effect.map(
      command(session, (client) => client.fetchOne(String(sequence), { uid: true })),
      (found) => (found === false ? undefined : found.uid)
    ),
  fetch: (uids) => {
    const set = uidSet(uids);
    return set === undefined
      ? Effect.succeed([])
      : command(session, (client) => client.fetchAll(set, summaryQuery, { uid: true }));
  }
});

const folderOf = (entry: ListResponse): ImapFolderEntry => {
  const flags = new Set([...entry.flags].map((flag) => flag.toLowerCase()));
  return {
    path: entry.path,
    name: entry.name,
    delimiter: entry.delimiter === "" ? null : (entry.delimiter ?? null),
    specialUse: imapSpecialUses.filter((flag) => flags.has(flag.toLowerCase())),
    selectable: !flags.has("\\noselect") && !flags.has("\\nonexistent")
  };
};

/** Each operation on a session the call owns. */
const runners: {
  readonly [K in ImapRead]: (
    session: Sessions.Session,
    connectionId: string,
    input: Inputs[K]
  ) => Effect.Effect<
    Json,
    | ImapSource.Overflow
    | Sessions.CommandRefused
    | Sessions.SessionLost
    | FolderNotFound
    | InvalidCursor
    | InvalidCheckpoint
    | MailboxReset
    | ResultTooLarge
    | ForeignRef
    | Runtime.InvalidRequest
    | Runtime.SourceUnavailable
    | Runtime.TooLarge,
    Cryptography.Cryptography
  >;
} = {
  listFolders: (session) =>
    Effect.gen(function* () {
      const listed = yield* command(session, (client) => client.list({ listOnly: true }));
      const kept = listed.filter((entry) => entry.path.length <= MAX_PATH);
      return yield* result("listFolders")({
        ok: true,
        folders: kept.slice(0, MAX_FOLDERS).map(folderOf),
        truncated: kept.length > MAX_FOLDERS || kept.length < listed.length
      });
    }),
  folderStatus: (session, _connection, input) =>
    Effect.gen(function* () {
      // STATUS of a folder this session had open answers from that view: a folder deleted and
      // recreated since would keep its old UIDVALIDITY. A fresh EXAMINE first makes it current.
      yield* examine(session, input.folder);
      const status = yield* Effect.tryPromise({
        try: () =>
          session.client.status(input.folder, {
            messages: true,
            unseen: true,
            uidValidity: true,
            uidNext: true
          }),
        catch: (error) =>
          refusedNo(error)
            ? new FolderNotFound({ folder: input.folder })
            : Sessions.failure(session, error)
      });
      if (status === false || status.uidValidity === undefined)
        return yield* new FolderNotFound({ folder: input.folder });
      return yield* result("folderStatus")({
        ok: true,
        messages: status.messages ?? 0,
        unseen: status.unseen ?? 0,
        uidValidity: Number(status.uidValidity),
        uidNext: Math.max(1, status.uidNext ?? 1)
      });
    }),
  scanMessages: (session, connection, input) =>
    Effect.gen(function* () {
      const mailbox = yield* examine(session, input.folder);
      const page = yield* Plan.scanMessages({
        connection,
        folder: input.folder,
        ...(input.since === undefined ? {} : { since: input.since }),
        ...(input.after === undefined ? {} : { after: input.after }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        mailbox,
        source: plannerSource(session)
      });
      const folder = { connection, folder: input.folder, uidValidity: mailbox.uidValidity };
      return yield* result("scanMessages")({
        ok: true,
        messages: page.messages.map((message) => Summary.summarize(message, folder)),
        cursor: page.cursor,
        checkpoint: page.checkpoint,
        done: page.done
      });
    }),
  listMessages: (session, connection, input) =>
    Effect.gen(function* () {
      const mailbox = yield* examine(session, input.folder);
      const page = yield* Plan.listMessages({
        connection,
        folder: input.folder,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        mailbox,
        source: plannerSource(session)
      });
      const folder = { connection, folder: input.folder, uidValidity: mailbox.uidValidity };
      return yield* result("listMessages")({
        ok: true,
        messages: page.messages.map((message) => Summary.summarize(message, folder)),
        cursor: page.cursor,
        done: page.done
      });
    }),
  searchMessages: (session, connection, input) =>
    Effect.gen(function* () {
      const { folder: path, cursor, ...criteria } = input;
      const mailbox = yield* examine(session, path);
      const page = yield* Plan.searchMessages({
        connection,
        folder: path,
        criteria,
        ...(cursor === undefined ? {} : { cursor }),
        mailbox,
        source: plannerSource(session)
      });
      const folder = { connection, folder: path, uidValidity: mailbox.uidValidity };
      return yield* result("searchMessages")({
        ok: true,
        messages: page.messages.map((message) => Summary.summarize(message, folder)),
        cursor: page.cursor,
        done: page.done
      });
    }),
  getMessages: (session, connection, input) =>
    Effect.gen(function* () {
      const reads = yield* Effect.fromResult(Results.planGetMessages(input.refs, connection));
      const found = new Map<string, Results.Outcome>();
      for (const read of reads) {
        const mailbox = yield* examine(session, read.folder);
        if (mailbox.uidValidity !== read.uidValidity)
          return yield* new MailboxReset({ folder: read.folder });
        const folder = { connection, folder: read.folder, uidValidity: read.uidValidity };
        const fetched = yield* plannerSource(session).fetch(read.uids);
        // Messages whose text parts are the same fetch together: most bodies are part 1.
        const texts = new Map<
          string,
          { fetches: ReadonlyArray<Message.TextFetch>; uids: number[] }
        >();
        for (const message of fetched) {
          const fetches = Message.textFetches(message);
          if (fetches.length === 0) continue;
          const group = encodeJson(fetches.map((fetch) => [fetch.part, fetch.maxLength]));
          const entry = texts.get(group) ?? { fetches, uids: [] };
          entry.uids.push(message.uid);
          texts.set(group, entry);
        }
        const answered = new Map<number, Message.FetchedText>();
        for (const { fetches, uids } of texts.values()) {
          const set = uidSet(uids)!;
          const rows = yield* command(session, (client) =>
            client.fetchAll(
              set,
              {
                uid: true,
                bodyParts: fetches.map((fetch) => ({
                  key: fetch.part,
                  start: 0,
                  maxLength: fetch.maxLength
                }))
              },
              { uid: true }
            )
          );
          for (const row of rows) answered.set(row.uid, row);
        }
        for (const message of fetched)
          if (read.uids.includes(message.uid))
            found.set(
              refKey({ ...folder, uid: message.uid }),
              Message.readMessage(message, folder, answered.get(message.uid) ?? {})
            );
      }
      const answers = yield* Effect.fromResult(Results.answerGetMessages(input.refs, found));
      return yield* result("getMessages")({ ok: true, messages: answers });
    })
};

// ---------- the call, through the pool ----------

/** The company's connected IMAP connection by this id and handle, as it stands now. */
const unreachable = (error: ImapSource.OpenError) =>
  error._tag === "ImapLoginRefused" ||
  error._tag === "ImapUnavailable" ||
  error._tag === "ImapThrottled" ||
  error._tag === "ImapTimeout" ||
  error._tag === "ImapOverflow"
    ? error
    : new MailboxUnreachable({ reason: error.code });

type Connection = typeof ConnectionStore.ImapConnection.Type;
type Credentials = ImapSource.Credentials;
/** The mailbox's own operations, each on a session of the pool; sends hold none (`sendDefinition`). */
const mailboxWire = {
  ...imapWire,
  operations: Struct.omit(imapWire.operations, ["send", "reply"])
};
const hold: Call.Integration<
  typeof mailboxWire,
  Connection,
  Credentials,
  Sessions.Session,
  typeof Errors.Type,
  Cryptography.Cryptography,
  Sessions.Sessions | ConnectionStore.ConnectionStore,
  unknown
>["hold"] = (first, deadline, admit, use) =>
  Effect.gen(function* () {
    const connections = yield* ConnectionStore.ConnectionStore;
    const sessions = yield* Sessions.Sessions;
    let opened: { readonly credentialRevision: number; readonly logins: number } | undefined;
    let held: Call.Admitted<Connection, Credentials>;
    const admission = Effect.gen(function* () {
      const now = yield* admit;
      if (now.connection.display.paused !== undefined)
        return yield* new ImapSource.ConnectionPaused({ at: now.connection.display.paused.at });
      held = now;
      return now;
    });
    return yield* sessions.lease(
      {
        companyId: first.companyId,
        connectionId: first.id,
        host: first.display.host,
        username: first.display.username,
        deadline,
        admit: Effect.gen(function* () {
          const now = yield* admission;
          return {
            credentialRevision: now.connection.credentialRevision,
            settings: Effect.gen(function* () {
              const credentials = yield* now.credentials;
              opened = {
                credentialRevision: now.connection.credentialRevision,
                logins: now.connection.display.logins ?? 0
              };
              return ImapSource.settings(credentials);
            })
          };
        }),
        opened: Effect.gen(function* () {
          const now = yield* admission;
          // Rotated while it logged in: discarded, refused as a rotation is everywhere.
          if (now.connection.credentialRevision !== opened?.credentialRevision)
            return yield* new Runtime.SourceUnavailable({
              cause: new ConnectionStore.ConnectionChanged({})
            });
        }),
        reusable: isReusable,
        openError: (error) =>
          Effect.fail(error).pipe(
            Effect.catchTags({
              // A pause that can't be saved is tried once more, then logged: the caller still
              // hears `auth_failed`, and the next call may log in once more and pause it then.
              ImapLoginRefused: (refused) =>
                Effect.andThen(
                  opened === undefined
                    ? Effect.void
                    : connections
                        .pauseLogin({
                          companyId: first.companyId,
                          id: first.id,
                          credentialRevision: opened.credentialRevision,
                          logins: opened.logins,
                          reply: refused.reply
                        })
                        .pipe(
                          Effect.retry({ times: 1 }),
                          Effect.catch((error) =>
                            Effect.andThen(
                              Effect.logError(
                                "The mail server refused the login, and pausing the connection failed.",
                                error
                              ).pipe(Effect.annotateLogs({ connectionId: first.id })),
                              WideEvents.enrich({ imapPauseFailed: true })
                            )
                          )
                        ),
                  Effect.fail(refused)
                ),
              ImapHostNotFound: (error) => Effect.fail(unreachable(error)),
              ImapPrivateAddress: (error) => Effect.fail(unreachable(error)),
              ImapPortNotAllowed: (error) => Effect.fail(unreachable(error)),
              ImapTlsFailed: (error) => Effect.fail(unreachable(error)),
              ImapCertificateUntrusted: (error) => Effect.fail(unreachable(error)),
              ImapCertificateMismatch: (error) => Effect.fail(unreachable(error)),
              ImapStartTlsUnavailable: (error) => Effect.fail(unreachable(error)),
              ImapNotImap4: (error) => Effect.fail(unreachable(error)),
              ImapLoginDisabled: (error) => Effect.fail(unreachable(error)),
              ImapPreauthenticated: (error) => Effect.fail(unreachable(error))
            })
          )
      },
      (session) => use({ ...held, session })
    );
  });

/** One read on the mailbox its door admitted, through a session from the pool. */
export const atMailbox = <K extends ImapRead, E>(target: Target<E>, name: K, input: Inputs[K]) =>
  Call.run(callDefinition, name, target, input, {
    companyId: target.companyId,
    patchId: null,
    door: "dev",
    alias: target.alias ?? target.connection.handle,
    deadline: target.deadline
  });

type StageInput = typeof imapStageAttachment.input.Type;
const isContentType = Schema.is(FileContentType);

/**
 * The part a stage names, found in the message's structure as it is now, and its bytes. A ref to
 * another connection is refused before any session; a forwarded message's container isn't a file.
 */
const downloadOn = (session: Sessions.Session, connectionId: string, input: StageInput) =>
  Effect.gen(function* () {
    if (input.ref.connection !== connectionId) return yield* new ForeignRef({});
    const bounds = yield* Effect.all({
      maxBytes: ContractLimits.get("files.stage.bytes"),
      chunkSize: ContractLimits.get("imap.download.chunk")
    });
    return yield* Effect.gen(function* () {
      const mailbox = yield* examine(session, input.ref.folder);
      if (mailbox.uidValidity !== input.ref.uidValidity)
        return yield* new MailboxReset({ folder: input.ref.folder });
      const fetched = yield* command(session, (client) =>
        client.fetchOne(String(input.ref.uid), { uid: true, bodyStructure: true }, { uid: true })
      );
      if (fetched === false) return yield* new Attachments.MessageNotFound({});
      const structure = readStructure(fetched.bodyStructure);
      const part = Result.isSuccess(structure)
        ? structure.success.parts.find((each) => each.part === input.part)
        : undefined;
      if (part === undefined) return yield* new Attachments.PartNotFound({ part: input.part });
      if (part.contentType === "message/rfc822")
        return yield* new Attachments.NotAFile({ part: input.part });
      const bytes = yield* Attachments.download(session, input.ref.uid, part.part, bounds);
      return {
        bytes,
        // A media type a file can carry, or bytes of no stated kind.
        contentType: isContentType(part.contentType)
          ? part.contentType
          : "application/octet-stream",
        filename: part.filename
      };
    });
  });

export const downloadAttachment = <E>(
  target: Target<E>,
  input: StageInput,
  context?: Call.CallContext
) =>
  Call.run(
    callDefinition,
    "stageAttachment",
    target,
    input,
    context ?? {
      companyId: target.companyId,
      patchId: null,
      door: "dev",
      alias: target.alias ?? target.connection.handle,
      deadline: target.deadline
    }
  ).pipe(
    Effect.flatMap((value) =>
      decodeDownloaded(value).pipe(
        Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
      )
    )
  );

const encodeStaged = Schema.encodeEffect(imapStageAttachment.output);
// Checked against the input's type side: the gateway already decoded the arguments.
const validateStage = Schema.decodeUnknownEffect(Schema.toType(imapStageAttachment.input));
const isStagingRefusal = Schema.is(
  Schema.Union([
    Runtime.TooLarge,
    Runtime.LimitExceeded,
    Runtime.AccessDenied,
    Runtime.SourceUnavailable
  ])
);

// The page's staging refusals as they are: the bound, a quota, the viewer. Anything else is
// Patchy's side being unavailable.
const asStagingRefusal = Effect.mapError((error: Runtime.RuntimeError) =>
  isStagingRefusal(error) ? error : new Runtime.SourceUnavailable({ cause: error })
);

/**
 * One part of a message staged as an Upload for the call's viewer, patch and version. A call that
 * staging would refuse now, such as one past its viewer's quota, is refused before it takes a place
 * or downloads. The call holds one of the process's attachment places from before its download
 * until the bytes are staged, so the attachments a process buffers at once stay bounded.
 */
const stageDownloaded = (found: Downloaded) =>
  Effect.gen(function* () {
    const stagingOption = yield* Effect.serviceOption(FileStaging.FileStaging);
    const bindingOption = yield* Effect.serviceOption(Binding.Binding);
    if (Option.isNone(stagingOption) || Option.isNone(bindingOption))
      return yield* new Runtime.InvalidRequest({});
    const staging = stagingOption.value;
    const binding = bindingOption.value;
    const staged = yield* staging
      .stage(binding, found.bytes, found.contentType)
      .pipe(asStagingRefusal);
    yield* WideEvents.add({ stagedBytes: staged.upload.size });
    return yield* encodeStaged({
      ok: true,
      upload: staged.upload,
      size: staged.upload.size,
      sha256: staged.sha256,
      contentType: staged.upload.contentType,
      filename: found.filename
    }).pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
  });
const Downloaded = Schema.Struct({
  bytes: Schema.Uint8Array,
  contentType: FileContentType,
  filename: Schema.NullOr(Schema.String)
});
type Downloaded = typeof Downloaded.Type;
const decodeDownloaded = Schema.decodeUnknownEffect(Downloaded);

export const stageAttachmentAt = <E>(
  target: Target<E>,
  input: StageInput,
  context?: Call.CallContext
) =>
  Effect.gen(function* () {
    const sessions = yield* Sessions.Sessions;
    const staging = yield* FileStaging.FileStaging;
    const binding = yield* Binding.Binding;
    yield* staging.admits(binding, 1).pipe(asStagingRefusal);
    return yield* sessions.buffered(target.deadline)(
      downloadAttachment(target, input, context).pipe(Effect.flatMap(stageDownloaded))
    );
  });

type Needs = Cryptography.Cryptography;
const recent = (name: keyof typeof mailboxWire.operations): Call.Recent => ({
  parts: () => [name],
  rows: (value) => {
    const field =
      name === "listFolders"
        ? "folders"
        : name === "folderStatus" || name === "stageAttachment"
          ? null
          : "messages";
    return field !== null && Predicate.isObject(value) && Array.isArray(value[field])
      ? value[field].length
      : null;
  },
  ...(name === "stageAttachment"
    ? {
        bytes: (value: unknown) =>
          Predicate.isObject(value) && typeof value.size === "number" ? value.size : null
      }
    : {})
});
const readRow = <K extends ImapRead>(name: K) =>
  Call.read<Connection, Credentials, Sessions.Session, Inputs[K], typeof Errors.Type, Needs>({
    output: imapReads[name].output,
    // Refs of another connection, or of one folder under two values, are refused before a session.
    ...(name === "getMessages"
      ? {
          check: (input: Inputs[K], context: Call.PlanContext) =>
            Effect.fromResult(
              Results.planGetMessages((input as Inputs["getMessages"]).refs, context.connectionId)
            ).pipe(Effect.asVoid)
        }
      : {}),
    run: (held, input) => runners[name](held.session, held.connection.id, input),
    failure: (error) => error,
    recent: recent(name)
  });
export const operations = {
  listFolders: readRow("listFolders"),
  folderStatus: readRow("folderStatus"),
  scanMessages: readRow("scanMessages"),
  listMessages: readRow("listMessages"),
  searchMessages: readRow("searchMessages"),
  getMessages: readRow("getMessages"),
  stageAttachment: Call.read<
    Connection,
    Credentials,
    Sessions.Session,
    StageInput,
    typeof Errors.Type,
    Needs
  >({
    // The handler stages after hold releases the mailbox; the dev byte door consumes this download.
    output: Downloaded,
    tracksEffect: true,
    check: (input, context) =>
      input.ref.connection === context.connectionId ? Effect.void : Effect.fail(new ForeignRef({})),
    run: (held, input) => downloadOn(held.session, held.connection.id, input),
    failure: (error) => error,
    recent: recent("stageAttachment")
  })
};
export const callDefinition: Call.Integration<
  typeof mailboxWire,
  Connection,
  Credentials,
  Sessions.Session,
  typeof Errors.Type,
  Needs,
  Sessions.Sessions | ConnectionStore.ConnectionStore,
  unknown
> = {
  wire: mailboxWire,
  operations,
  target,
  parseCredentials: (secret) =>
    ImapSource.parseCredentials(secret).pipe(
      Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause }))
    ),
  hold
};

// ---------- sending ----------

/** What a reply takes from the message it answers, read from its envelope as it is now. */
const originalOn = (session: Sessions.Session, ref: StageInput["ref"]) =>
  Effect.gen(function* () {
    const mailbox = yield* examine(session, ref.folder);
    if (mailbox.uidValidity !== ref.uidValidity)
      return yield* new MailboxReset({ folder: ref.folder });
    const found = yield* command(session, (client) =>
      client.fetchOne(
        String(ref.uid),
        { uid: true, envelope: true, headers: ["references"] },
        { uid: true }
      )
    );
    if (found === false || found.envelope === undefined)
      return yield* new Attachments.MessageNotFound({});
    const { replyTo = [], from = [], subject, messageId } = found.envelope;
    return {
      asked: (replyTo.length > 0 ? replyTo : from).map(({ address }) => address ?? ""),
      subject: subject ?? null,
      messageId: Summary.messageId(messageId),
      references: Summary.references(found.headers)
    } satisfies Original;
  });

/**
 * Appends a sent email to the Sent folder, already read: the folder the server marks so, else the
 * one named so. Never fails, so the pool never runs it a second time: a copy whose answer was lost
 * may be there.
 */
const fileOn = (session: Sessions.Session, message: Uint8Array) =>
  Effect.gen(function* () {
    const folders = yield* command(session, (client) => client.list());
    const isSent = (flag: string) => flag.toLowerCase() === "\\sent";
    const sent =
      folders.find((folder) => [...folder.flags].some(isSent)) ??
      folders.find((folder) => folder.specialUse === "\\Sent");
    if (sent === undefined) return false;
    const appended = yield* command(session, (client) =>
      client.append(sent.path, Buffer.from(message), ["\\Seen"])
    );
    return appended !== false;
  }).pipe(Effect.catch(() => Effect.succeed(false)));

type SendNeeds =
  Needs | Sessions.Sessions | ConnectionStore.ConnectionStore | Smtp.Smtp | Binding.Binding;
type MailboxNeeds = Needs | Sessions.Sessions | ConnectionStore.ConnectionStore;
const sendWire = { ...imapWire, operations: imapSends };
/**
 * `send` and `reply`: admitted as any write, on a connection an admin lets patches send from. They
 * hold no mailbox session of their own. A reply borrows one to read the message it answers, and a
 * sent email one to file its copy, each checking the caller and the connection again.
 */
const sendDefinition: Call.Integration<
  typeof sendWire,
  Connection,
  Credentials,
  Sends.Mailbox<MailboxNeeds>,
  Runtime.RuntimeError,
  SendNeeds,
  never,
  ImapSnapshot
> = {
  wire: sendWire,
  operations: Sends.rows<MailboxNeeds>(),
  target,
  writable: (connection) => connection.sending !== null,
  parseCredentials: callDefinition.parseCredentials,
  hold: (first, deadline, admit, use) => {
    // The login pause stops every call, as its page says, though sending has a login of its own.
    const again = Effect.gen(function* () {
      const now = yield* Effect.mapError(admit, (error) => error as Runtime.RuntimeError);
      const { paused } = now.connection.display;
      if (paused !== undefined) return yield* new ImapSource.ConnectionPaused({ at: paused.at });
      return now;
    });
    return Effect.flatMap(again, (admitted) =>
      use({
        ...admitted,
        session: {
          again: Effect.asVoid(again),
          original: (ref) =>
            hold(first, deadline, again, ({ session }) => originalOn(session, ref)),
          file: (message) => hold(first, deadline, again, ({ session }) => fileOn(session, message))
        }
      })
    );
  }
};
export const devReads = Call.devReads(callDefinition);
export const makeHandlers = Effect.gen(function* () {
  const smtp = yield* Smtp.Smtp;
  const sessions = yield* Sessions.Sessions;
  const connections = yield* ConnectionStore.ConnectionStore;
  const cryptography = yield* Cryptography.Cryptography;
  const staging = yield* FileStaging.FileStaging;
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Sessions.Sessions, sessions),
      Effect.provideService(ConnectionStore.ConnectionStore, connections),
      Effect.provideService(Cryptography.Cryptography, cryptography),
      Effect.provideService(FileStaging.FileStaging, staging)
    );
  const { stageAttachment: download, ...reads } = operations;
  const readWire = { ...imapWire, operations: imapReads };
  const readDefinition: Call.Integration<
    typeof readWire,
    Connection,
    Credentials,
    Sessions.Session,
    typeof Errors.Type,
    Needs,
    Sessions.Sessions | ConnectionStore.ConnectionStore,
    unknown
  > = {
    ...callDefinition,
    wire: readWire,
    operations: reads
  };
  const handlers = Call.handlers(readDefinition, provide, () => new ConnectionNotDeclared({}));
  const sends = Call.handlers(
    sendDefinition,
    (effect) => provide(effect).pipe(Effect.provideService(Smtp.Smtp, smtp)),
    () => new ConnectionNotDeclared({})
  );
  return {
    ...handlers,
    ...sends,
    "imap.stageAttachment": Runtime.handler(
      {
        kind: "integration",
        access: imapWire.operations.stageAttachment.access,
        tracksEffect: download.tracksEffect,
        resource: (args) => encodeRecent(download.recent.parts(args)),
        rowCount: download.recent.rows,
        bytes: download.recent.bytes,
        connectionId: (args, binding) => {
          if (
            !Predicate.isObject(args) ||
            typeof args.connection !== "string" ||
            !Object.hasOwn(binding.manifest.uses, args.connection)
          )
            return null;
          const declaration = binding.manifest.uses[args.connection];
          return declaration?.kind === "imap" ? declaration.id : null;
        },
        argsLimitId: imapWire.operations.stageAttachment.argsLimitId,
        input: imapWire.operations.stageAttachment.guest,
        output: imapStageAttachment.output
      },
      (args) =>
        provide(
          Effect.gen(function* () {
            const { target, context, input } = yield* Call.publishedTarget(
              imapWire,
              args,
              validateStage,
              () => new ConnectionNotDeclared({})
            );
            return yield* stageAttachmentAt(target, input, context);
          })
        )
    )
  };
});
/**
 * What `patchy dev` runs. IMAP's dev binding is the real mailbox (ADR-0013): mail a builder's
 * agent invents never resembles a company's. `patchy dev` sends each read to the instance's dev
 * door as the machine token's person, whichever local viewer asked; the instance borrows a session
 * from the same pool and gates published patches use. `send` and `reply` are simulated here, so
 * nothing leaves while a patch is being built.
 *
 * An attachment comes back as bytes over the door's private transport, at most
 * `files.stage.bytes`, and is staged in the dev daemon's own store, the `FileStaging` it provides,
 * once its size and sha256 match what the instance stated: a transfer that ends short, differs or
 * runs over stages nothing. A local staging quota already full refuses before the door is asked,
 * so nothing is downloaded for it.
 */
export const devHandlers = Effect.fn("ImapDev.handlers")(function* (
  instance: DevDoor.Instance,
  connections: (typeof DeclarationMetadata.Type)["imap"] = {},
  simulated: (write: DevHandlers.Simulated) => Effect.Effect<void> = () => Effect.void
) {
  const staging = yield* FileStaging.FileStaging;
  const http = yield* HttpClient.HttpClient;
  const cryptography = yield* Cryptography.Cryptography;
  const stage = ({ connection: alias, ...args }: typeof ImapStageAttachment.Type) =>
    Effect.gen(function* () {
      const binding = yield* Binding.Binding;
      const declaration = binding.manifest.uses[alias];
      if (!Object.hasOwn(binding.manifest.uses, alias) || declaration?.kind !== "imap")
        return yield* new ConnectionNotDeclared({});
      // A full local quota refuses before the instance downloads anything for it.
      yield* staging.admits(binding, 1);
      const maxBytes = yield* ContractLimits.get("files.stage.bytes");
      const { bytes, meta } = yield* DevDoor.attachment(
        instance,
        {
          op: "imap.stageAttachment",
          connection: { id: declaration.id, handle: declaration.handle },
          args
        },
        maxBytes
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(Cryptography.Cryptography, cryptography)
      );
      const staged = yield* staging.stage(binding, bytes, meta.contentType);
      return yield* encodeStaged({
        ok: true,
        upload: staged.upload,
        size: staged.upload.size,
        sha256: staged.sha256,
        contentType: staged.upload.contentType,
        filename: meta.filename
      }).pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
    });
  const handler = <I extends Schema.Top & Schema.Codec<unknown, unknown>>(
    input: I,
    run: (
      args: I["Type"]
    ) => Effect.Effect<typeof Schema.Json.Type, Runtime.RuntimeError, Binding.Binding>,
    tracksEffect?: true
  ) =>
    Runtime.handler(
      {
        kind: "integration",
        access: imapWire.operations.stageAttachment.access,
        argsLimitId: imapWire.operations.stageAttachment.argsLimitId,
        input,
        output: Schema.Json,
        ...(tracksEffect ? { tracksEffect } : {})
      },
      run
    );
  return {
    ...(yield* readHandlers(imapWire, {
      instance,
      notDeclared: () => new ConnectionNotDeclared({})
    })),
    ...(yield* DevHandlers.handlers(sendDefinition, {
      instance,
      connections,
      simulated,
      writable: (snapshot) => snapshot.sending !== undefined,
      notDeclared: () => new ConnectionNotDeclared({})
    })),
    "imap.stageAttachment": handler(ImapStageAttachment, stage, true)
  };
});
