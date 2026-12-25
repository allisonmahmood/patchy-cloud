import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import MailComposer from "nodemailer/lib/mail-composer";

/**
 * One plain-text email as the bytes a mail server takes, and what a reply takes from the message
 * it answers. Nothing here reads a file or a URL, and no value a patch gives can add a header:
 * the wire refuses controls in subjects and addresses, and what a reply copies from the original,
 * which a stranger wrote, is checked here.
 */
export interface Email {
  readonly from: { readonly address: string; readonly name: string | null };
  readonly to: ReadonlyArray<string>;
  readonly cc: ReadonlyArray<string>;
  readonly subject: string;
  readonly text: string;
  /** Without angle brackets. */
  readonly messageId: string;
  readonly date: Date;
  readonly thread?: { readonly inReplyTo: string; readonly references: ReadonlyArray<string> };
}

export const compose = (email: Email) =>
  Effect.promise(() =>
    new MailComposer({
      from: { address: email.from.address, name: email.from.name ?? "" },
      to: [...email.to],
      ...(email.cc.length === 0 ? {} : { cc: [...email.cc] }),
      subject: email.subject,
      // CRLF throughout: a bare LF is fixed on its way to SMTP, but not in the copy IMAP files.
      text: email.text.replace(/\r\n?|\n/g, "\r\n"),
      messageId: `<${email.messageId}>`,
      date: email.date,
      ...(email.thread === undefined
        ? {}
        : {
            inReplyTo: email.thread.inReplyTo,
            references: [...email.thread.references]
          }),
      disableFileAccess: true,
      disableUrlAccess: true
    })
      .compile()
      .build()
  );

/** Addresses once each, whatever their case, and none that `taken` already has. */
export const distinct = (
  addresses: ReadonlyArray<string>,
  taken: ReadonlyArray<string> = []
): ReadonlyArray<string> => {
  const seen = new Set(taken.map((address) => address.toLowerCase()));
  return addresses.filter((address) => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** The original can't be answered safely; `why` finishes "This message can't be replied to". */
export class CannotReply extends Schema.TaggedError<CannotReply>()("ImapCannotReply", {
  why: Schema.Literals(["no_sender", "several_senders", "own_message", "unusable_address"])
}) {
  readonly code = "invalid_request" as const;
  readonly status = 400;
  get details() {
    return { reason: this.why };
  }
  override get message() {
    const why = {
      no_sender: "it names no address to answer",
      own_message: "it asks for answers at this mailbox itself",
      several_senders: "it asks for answers at more than one address",
      unusable_address: "the address it asks for answers at isn't one Patchy can send to"
    }[this.why];
    return `This message can't be replied to: ${why}. Use send with the address you mean.`;
  }
}

const isMessageId = (value: string) => /^<[^<>\s\x00-\x1f\x7f-\uffff]{1,300}>$/.test(value);
/** References kept on a reply: the thread's start and its latest, as mail apps trim them. */
const MAX_REFERENCES = 20;

/** What a reply takes from the message it answers. */
export interface Original {
  /**
   * The addresses it asks for answers at, its Reply-To or else its From, exactly as the mail server
   * gave them: cleaned as a summary's are, one could come out as somebody else's.
   */
  readonly asked: ReadonlyArray<string>;
  readonly subject: string | null;
  readonly messageId: string | null;
  readonly references: ReadonlyArray<string>;
}

/**
 * Who a reply goes to and how it threads: the one address the original asks for answers at; `Re:`
 * once; and the original's Message-ID after its references. One that asks for them at the mailbox
 * itself, `own`, is refused: a stranger can write that too, so it never says who the message went
 * to should get one.
 */
export const answering = (
  original: Original,
  own: string,
  isEmail: (value: string) => boolean
): Result.Result<Pick<Email, "subject" | "thread"> & { readonly to: string }, CannotReply> => {
  const addresses = distinct(original.asked);
  const to = addresses[0];
  if (to === undefined) return Result.fail(new CannotReply({ why: "no_sender" }));
  if (addresses.length > 1) return Result.fail(new CannotReply({ why: "several_senders" }));
  if (to.toLowerCase() === own.toLowerCase())
    return Result.fail(new CannotReply({ why: "own_message" }));
  if (!isEmail(to)) return Result.fail(new CannotReply({ why: "unusable_address" }));
  const subject = (original.subject ?? "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/^\s*(?:re\s*:\s*)+/i, "")
    .trim();
  const { messageId } = original;
  const earlier = original.references.filter(isMessageId);
  return Result.succeed({
    to,
    subject: `Re: ${subject}`.trim().slice(0, 500),
    ...(messageId === null || !isMessageId(messageId)
      ? {}
      : {
          thread: {
            inReplyTo: messageId,
            references: [
              ...(earlier.length < MAX_REFERENCES
                ? earlier
                : [earlier[0]!, ...earlier.slice(2 - MAX_REFERENCES)]),
              messageId
            ]
          }
        })
  });
};
