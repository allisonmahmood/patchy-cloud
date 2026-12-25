import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Compose from "./Compose.js";

/** What a stranger's message can and can't do to the reply Patchy writes. */

const original = {
  asked: ["ada@supplier.example"],
  subject: "Invoice",
  messageId: "<1@supplier.example>",
  references: []
};
const isEmail = (value: string) => /^[\w.]+@[\w.]+$/.test(value);
const answer = (over: Partial<Parameters<typeof Compose.answering>[0]>) =>
  Compose.answering({ ...original, ...over }, "invoices@example.test", isEmail);

it("answers the one address a message asks for answers at, exactly as it came", () => {
  const recipient = (over: Parameters<typeof answer>[0]) => Result.getOrThrow(answer(over)).to;
  assert.strictEqual(recipient({}), "ada@supplier.example");
  assert.strictEqual(
    recipient({ asked: ["billing@supplier.example", "Billing@supplier.example"] }),
    "billing@supplier.example"
  );
  const why = (over: Parameters<typeof answer>[0]) => {
    const refused = answer(over);
    return Result.isFailure(refused) ? refused.failure.why : undefined;
  };
  assert.strictEqual(why({ asked: [] }), "no_sender");
  assert.strictEqual(why({ asked: ["Invoices@example.test"] }), "own_message");
  assert.strictEqual(
    why({ asked: ["a@supplier.example", "everyone@elsewhere.example"] }),
    "several_senders"
  );
  assert.strictEqual(why({ asked: ["ada@supplier.example>\r\nBcc: x"] }), "unusable_address");
  // Cleaned for display it would read as another address.
  assert.strictEqual(why({ asked: ["ada\u200b@supplier.example"] }), "unusable_address");
});

it("keeps a subject to one line and Re: to one", () => {
  const subject = (value: string | null) => Result.getOrThrow(answer({ subject: value })).subject;
  assert.strictEqual(subject("Invoice"), "Re: Invoice");
  assert.strictEqual(subject("RE: re : Invoice"), "Re: Invoice");
  assert.strictEqual(
    subject("Invoice\r\nBcc: everyone@elsewhere.example"),
    "Re: Invoice Bcc: everyone@elsewhere.example"
  );
  assert.strictEqual(subject(null), "Re:");
  assert.isAtMost(subject("x".repeat(2_000)).length, 500);
});

it("threads by well-formed ids alone, keeping the thread's start and its latest", () => {
  assert.isUndefined(Result.getOrThrow(answer({ messageId: null })).thread);
  assert.isUndefined(Result.getOrThrow(answer({ messageId: "<a b@x>" })).thread);
  const ids = Array.from({ length: 40 }, (_, index) => `<${index}@supplier.example>`);
  const { references } = Result.getOrThrow(answer({ references: ["bad", ...ids] })).thread!;
  assert.lengthOf(references, 20);
  assert.strictEqual(references[0], "<0@supplier.example>");
  assert.deepStrictEqual(references.slice(-2), ["<39@supplier.example>", "<1@supplier.example>"]);
});

it.effect("writes nothing but the headers it means to, whatever a name or text holds", () =>
  Effect.gen(function* () {
    const bytes = yield* Compose.compose({
      from: { address: "invoices@example.test", name: 'Accounts, "Fernhill" <x@y>' },
      to: ["ada@supplier.example"],
      cc: [],
      subject: "Paid ✓",
      text: "Line one\nBcc: everyone@elsewhere.example\n\n.\nLäst",
      messageId: "id@example.test",
      date: new Date("2026-12-25T10:00:00Z")
    });
    const [head = ""] = new TextDecoder().decode(bytes).split("\r\n\r\n");
    const names = head.split(/\r\n(?!\s)/).map((line) => line.split(":")[0]);
    assert.sameMembers(names, [
      "From",
      "To",
      "Subject",
      "Message-ID",
      "Date",
      "MIME-Version",
      "Content-Type",
      "Content-Transfer-Encoding"
    ]);
    assert.include(head, "<invoices@example.test>");
    assert.notMatch(new TextDecoder().decode(bytes), /[^\r]\n/);
  })
);
