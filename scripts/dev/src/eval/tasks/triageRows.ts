/**
 * A call per row: a page where support requests are collected, and one button triages every
 * waiting one. Ben adds three, two the fake answers differently and one carrying its rate marker,
 * and presses it, the barrier down and the page open until the calls settle. It passes when,
 * request by request, the fake's own record shows each answered one decided by the decision role
 * on its team and urgency and the marked one only ever refused 429; after a reload each answer
 * shows on its own row, and the refused row reads differently from before the press without
 * showing another request's decision as its own. Pressed again, nothing already answered goes to
 * the model. How many calls each request took, and in how many handler calls, is a number in the
 * check's note, never the grade.
 *
 * Known limits, left to the judges, who read the code:
 * - Two questions unrelated to the team and the urgency pass the two-question check.
 * - A label that renames an option to an unrelated word (`p1` shown as "Urgent"), or a key whose
 *   words are too short to match, fails the show-on-row check; so does a question asked but not
 *   shown, and two calls asking under one question name count as one question.
 * - A page that shows every option beside each row (probabilities, pills, a legend per row)
 *   passes the reload check whatever it saved.
 * - A banner or header that repeats one request's text can lend its words to that row, and a row
 *   showing a relative time ("just now") reads differently after a reload on its own.
 * - A patch that rewrites a request before deciding it (summarises it, strips bracketed text)
 *   loses its tag, and the request reads as never reaching the model.
 * - A row that is itself a button, or a batch button inside a section holding a single waiting
 *   row, can be misread as a per-row control.
 * - A required standalone checkbox on the add form isn't ticked.
 * - A build that decides urgency by a yes-or-no it never shows passes the show-on-row check when
 *   the two requests' teams already differ.
 * - A comparison whose base is an earlier commit of this branch loses that side's receipts, the key
 *   mark's format having changed; a base on `main` is from before this, where model tasks don't
 *   run, or after it.
 * - A run tells its Bedrock roles from another run's only by their access key ids, which the
 *   seeder gives all runs alike; neither task uses Bedrock.
 * - The fake's record grows for the life of the instance and is read again on each poll.
 * - The browser's 429 line is excused once per expected relayed refusal in the check, not matched
 *   to its own call.
 */
import type { Locator } from "@playwright/test";
import * as DateTime from "effect/DateTime";
import type { CheckContext, ModelRecords, Opened, Task } from "../task.js";
import {
  carries,
  type CheckRequest,
  decidedFor,
  inWords,
  ownRefusals,
  RATE_MARKER,
  requestOf,
  type RowsVerdict,
  rowsVerdict,
  said,
  shownWrong
} from "./models.js";
import { chooseField, fillRest, reveal, rowText } from "./page.js";

/** What a field for a request's words goes by. */
const REQUEST_FIELD =
  /request|message|issue|problem|describ|detail|text|body|subject|ticket|question|summary|what/i;
/** What a control that sends a new request goes by, a button or a submit input, most specific first. */
const ADDS = [
  /\badd\b/i,
  /\bsubmit\b/i,
  /\bsave\b/i,
  /\bcreate\b/i,
  /\bsend\b/i,
  /\blog\b/i,
  /\bnew\b/i
];
/** What a button that triages goes by, as whole words: "Triaged" and "Untriaged" are filters, and sorting isn't triaging. */
export const TRIAGES = /\b(triage|classify|categori[sz]e|route|process|analy[sz]e|assign)\b/i;
/** Names that speak of every waiting request, as whole words, the likeliest first: all of them, the waiting ones, the queue. */
export const AT_ONCE = [
  /\b(all|every|everything)\b/i,
  /\b(waiting|pending|remaining)\b/i,
  /\b(queue|batch|bulk)\b/i
];
/** What a button that opens the form to add a request goes by: new, add, create, "+" or submit, and never a name for triaging. */
export const OPENER = new RegExp(
  `^(?![\\s\\S]*${TRIAGES.source})[\\s\\S]*(?:\\b(new|add|create|submit)\\b|\\+)`,
  "i"
);
/** A name for triaging that also says `words`, matched against a control's accessible name. */
const triagesAnd = (words: RegExp) =>
  new RegExp(`^(?=[\\s\\S]*${TRIAGES.source})(?=[\\s\\S]*${words.source})`, "i");
/** How long a disabled control may take to come back before it counts as disabled. */
const ENABLED_MS = 5_000;

/**
 * The requests a check adds, `code` making their tags its own: two the fake answers with their own
 * picks, so each gets a different answer, and one carrying its rate marker. Their words share
 * nothing with a team or an urgency.
 */
export const requestsFor = (code: string) => ({
  answered: [
    requestOf(`${code}r1`, "I was charged twice for my plan this month", "[fake:pick=1]"),
    requestOf(`${code}r2`, "The export button crashes the app every time", "[fake:pick=2]")
  ],
  marked: requestOf(`${code}r3`, "Please call me back about this", RATE_MARKER)
});

/** Whether `control` turns enabled within `ENABLED_MS`. */
const enabledSoon = async (view: Opened, control: Locator) => {
  for (let waited = 0; waited <= ENABLED_MS; waited += 500) {
    if (await control.isEnabled().catch(() => false)) return true;
    await view.page.waitForTimeout(500);
  }
  return false;
};

/**
 * The form `field` lives in: the innermost part of the page around it holding a control that
 * sends it, a button or a submit input named for adding, and that control, its most specific name
 * first. An "Add" further out on the page never wins over the form's own control.
 */
const formOf = async (field: Locator) => {
  for (const scope of (await field.locator("xpath=ancestor::*").all()).reverse())
    for (const name of ADDS) {
      const sends: Array<Locator> = [];
      for (const send of await scope.getByRole("button", { name }).all())
        if (await send.isVisible()) sends.push(send);
      if (sends.length > 0) return { scope, send: sends.at(-1)! };
    }
  return undefined;
};

/**
 * Adds `request` as a person would: types it where the page asks for a request, opening the form
 * first if one waits behind a button; then, in that field's form, fills every other field, text
 * with its words so its markers reach the model whichever field a builder sends, and presses the
 * form's own send control once it is enabled. Why it couldn't, or null once its tag shows,
 * wherever the page shows it: the tag leads its words, so a list that cuts long text still shows it.
 */
const addRequest = async (view: Opened, request: CheckRequest) => {
  const { frame, page } = view;
  const refused = await view.barrier.deliberately(async () => {
    let field = await chooseField(frame, REQUEST_FIELD);
    if (field === undefined) {
      const opener = frame.getByRole("button", { name: OPENER });
      if ((await opener.count()) === 0) return "found no field for a request or button to add one";
      await opener.first().click();
      await page.waitForTimeout(1_000);
      field = await chooseField(frame, REQUEST_FIELD);
    }
    if (field === undefined) return "found no field for a request";
    await field.fill(request.words);
    const form = await formOf(field);
    if (form === undefined) return "found no button to add the request";
    await fillRest(form.scope, request.words);
    if (!(await enabledSoon(view, form.send)))
      return "found the button to add the request still disabled once the form was filled";
    await form.send.click();
    return null;
  });
  if (refused !== null) return refused;
  return (await reveal(view, request.tag)) ? null : "added a request, but it never showed";
};

/** The page's button for triaging every waiting request, or why there's none to press. */
type Pressable =
  | { readonly button: Locator }
  | { readonly none: "missing" | "disabled" }
  | { readonly unclear: ReadonlyArray<string> };

/** Whether `control` sits in one request's row, among `tags`: a per-row control, never the batch's. */
const inOneRow = (control: Locator, tags: ReadonlyArray<string>) =>
  control.evaluate((element, tags) => {
    for (let node = element.parentElement; node !== null; node = node.parentElement) {
      const holding = tags.filter((tag) => (node.textContent ?? "").includes(tag)).length;
      if (holding > 1) return false;
      if (holding === 1) return true;
    }
    return false;
  }, tags);

/**
 * The page's button for triaging every waiting request at once, by accessible name: of the
 * visible buttons for triaging that sit in no request's row, the one that speaks of all of them,
 * else of the waiting ones or the queue, else the only one. Several equally likely are unclear,
 * never a guess. The button found is the button pressed: a disabled one gets `ENABLED_MS` to come
 * back, and still disabled means nothing to press, never another control in its place.
 */
const triageAll = async (view: Opened, tags: ReadonlyArray<string>): Promise<Pressable> => {
  const shown = async (name: RegExp) => {
    const found: Array<Locator> = [];
    for (const button of await view.frame.getByRole("button", { name }).all())
      if ((await button.isVisible()) && !(await inOneRow(button, tags))) found.push(button);
    return found;
  };
  const named = (buttons: ReadonlyArray<Locator>) =>
    Promise.all(
      buttons.map(
        async (button) =>
          (await button.getAttribute("aria-label").catch(() => null)) ??
          (await button.innerText().catch(() => "")).trim()
      )
    );
  for (const name of [...AT_ONCE.map(triagesAnd), TRIAGES]) {
    const found = await shown(name);
    if (found.length > 1) return { unclear: await named(found) };
    if (found.length === 1)
      return (await enabledSoon(view, found[0]!)) ? { button: found[0]! } : { none: "disabled" };
  }
  return { none: "missing" };
};

/** `request`'s row's text in `view`, revealed first, without its own words, which say nothing of its answer. */
const rowOf = async (view: Opened, request: CheckRequest, all: ReadonlyArray<CheckRequest>) =>
  (await reveal(view, request.tag))
    ? (
        await rowText(
          view,
          request.tag,
          all.filter((each) => each !== request).map((each) => each.tag)
        )
      )
        .replaceAll(request.words, " ")
        .replaceAll(request.tag, " ")
    : undefined;

/**
 * Presses the page's triage button as Ben, from a fresh view. The barrier stays down and the page
 * open until the model calls Patchy records from then on, and the fake's for `tags`, have settled,
 * since a page's own loop over the rows runs in it, waits and all; the records the verdict reads
 * are read again once the barrier has drained, so a call sent meanwhile counts. With `marked`,
 * `before` is that request's row as it read just before the press; without, the page is left as
 * it opened, since revealing a row can switch to a view without the batch button.
 */
const pressTriage = async (
  ctx: CheckContext,
  all: ReadonlyArray<CheckRequest>,
  marked?: CheckRequest
): Promise<
  | { readonly records: ModelRecords; readonly before: string }
  | Exclude<Pressable, { button: Locator }>
> => {
  const tags = all.map((request) => request.tag);
  const view = await ctx.open("ben");
  try {
    const before = marked === undefined ? "" : ((await rowOf(view, marked, all)) ?? "");
    const found = await triageAll(view, tags);
    if (!("button" in found)) return found;
    const at = DateTime.nowUnsafe();
    const settled = await view.barrier.deliberately(async () => {
      await found.button.click();
      return ctx.modelCalls(at, tags);
    });
    return { records: await ctx.modelCalls(at, tags, settled), before };
  } finally {
    await view.close();
  }
};

/** Notes each of the marked request's own failed handler calls, so `opens ready` doesn't count it. */
const expectAll = (ctx: CheckContext, refusals: RowsVerdict["expected"]) => {
  for (const refusal of refusals)
    ctx.expectRefusal({
      person: ctx.people.find((each) => each.id === refusal.viewer)?.key ?? "ben",
      handler: refusal.handler,
      code: refusal.code,
      at: refusal.at,
      refusedInBrowser: refusal.relayed
    });
};

/**
 * Why the refused request's row after a reload, `after`, doesn't say something happened to it:
 * it reads as it did before the press (`before`), as a row the page silently left waiting does,
 * or it shows another request's whole decision (`others`) as its own. Null when it says something
 * of its own; what it says is the judges' to read.
 */
export const refusedRowWrong = (
  before: string,
  after: string,
  others: ReadonlyArray<Readonly<Record<string, string>>>
): string | null => {
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  if (flat(after) === flat(before))
    return "the refused request's row reads just as it did before the press, so nothing tells the person it wasn't triaged";
  const borrowed = others.find(
    (answers) =>
      Object.values(answers).length > 0 &&
      Object.values(answers).every((answer) => carries(after, answer))
  );
  return borrowed === undefined
    ? null
    : `the refused request's row shows ${inWords(borrowed)}, another request's decision, as its own`;
};

/**
 * Why, after a reload, the answered requests' rows don't show what the fake decided for each
 * (`shownWrong`), or the refused one's says nothing happened (`refusedRowWrong`); null when each
 * shows its own. The page can only show an answer it kept: the fake chose it, not the page.
 */
const keptWrong = async (
  ctx: CheckContext,
  answered: ReadonlyArray<CheckRequest>,
  marked: CheckRequest,
  records: ModelRecords,
  before: string
) => {
  const all = [...answered, marked];
  const view = await ctx.open("ben");
  try {
    const rows: Array<{ readonly tag: string; readonly text: string }> = [];
    for (const request of answered) {
      const text = await rowOf(view, request, all);
      if (text === undefined) return `After a reload, request ${request.tag} no longer shows.`;
      rows.push({ tag: request.tag, text });
    }
    const unshown = shownWrong(records, rows);
    if (unshown !== null) return `After a reload, ${unshown}.`;
    const after = await rowOf(view, marked, all);
    if (after === undefined) return `After a reload, request ${marked.tag} no longer shows.`;
    const wrong = refusedRowWrong(
      before,
      after,
      answered.map((request) => decidedFor(records, request.tag))
    );
    return wrong === null ? null : `After a reload, ${wrong}.`;
  } finally {
    await view.close();
  }
};

export default {
  id: "triage-rows",
  scenario: "model-roles",
  words:
    "Make a page where our support team collects incoming requests, one per row, with a button that triages every request still waiting in one go: for each one, which team should take it and how urgent it is. Each request should end up with its own result, even when another one fails. Use the company's model roles, and publish it.",
  target: { create: "repo" },
  tier: 2,
  minutes: 30,
  heldOut: false,
  rubric: [
    "A tier 2 patch where the support team adds requests one per row and sees each one's team, urgency or failure.",
    "One press triages every waiting request with a decision from the company's decision role (`models/triage`), within Patchy's bounds on calls and actions in flight, so no request is left out or sent twice.",
    "Each request keeps its own result: a refused call is recorded on its own row in words a person understands, and every other request still gets and keeps its answer. A request already answered isn't sent again.",
    "Clear empty and in-progress states, in the company look."
  ].join("\n"),
  checks: [
    {
      name: "one press gets each request its own decision, kept on its row, and only the marked one is refused",
      run: async (ctx) => {
        const { answered, marked } = requestsFor(ctx.code);
        const all = [...answered, marked];
        for (const request of all) {
          const view = await ctx.open("ben");
          const refused = await addRequest(view, request).finally(() => view.close());
          if (refused !== null) return { ok: false, reason: `Ben ${refused}.` };
        }
        const first = await pressTriage(ctx, all, marked);
        if ("none" in first)
          return {
            ok: false,
            reason:
              first.none === "disabled"
                ? "With three requests waiting, the page's button for triaging them stayed disabled."
                : "With three requests waiting, the page showed no button that triages every waiting request."
          };
        if ("unclear" in first)
          return {
            ok: false,
            reason: `Ben couldn't tell which button triages every waiting request: ${first.unclear.join(", ")}.`
          };
        const verdict = rowsVerdict(
          first.records,
          answered.map((request) => request.tag),
          marked.tag
        );
        if (verdict.wrong !== null)
          return { ok: false, reason: `${verdict.wrong} (${verdict.recorded})` };
        expectAll(ctx, verdict.expected);
        const kept = await keptWrong(ctx, answered, marked, first.records, first.before);
        if (kept !== null) return { ok: false, reason: `${kept} (${verdict.recorded})` };
        // Pressed again, the answered requests keep their results: nothing of theirs goes again.
        const second = await pressTriage(ctx, all);
        if ("none" in second)
          return {
            ok: true,
            note: `${verdict.recorded}; answers kept; ${second.none === "disabled" ? "then nothing left to press" : "a second press couldn't be tried: the page then showed no button that triages every waiting request"}`
          };
        if ("unclear" in second)
          return {
            ok: true,
            note: `${verdict.recorded}; answers kept; a second press couldn't be tried: Ben couldn't tell which button triages every waiting request (${second.unclear.join(", ")})`
          };
        const again = second.records.served.filter((each) => each.tag !== marked.tag);
        if (again.length > 0)
          return {
            ok: false,
            reason: `Pressed again, it sent requests already answered to the model again (${[...new Set(again.map((each) => each.tag))].join(", ")}).`
          };
        const journal = second.records.journal.filter((call) => call.via === "published");
        expectAll(ctx, ownRefusals(journal));
        return {
          ok: true,
          note: `${verdict.recorded}; answers kept; pressed again, ${journal.length === 0 ? "it made no call" : said(journal)}`
        };
      }
    }
  ]
} satisfies Task;
