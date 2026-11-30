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
  said
} from "./models.js";
import { chooseField, fillRest, formAround, rowText, shows } from "./page.js";

/** What a field for a request's words goes by. */
const REQUEST_FIELD =
  /request|message|issue|problem|describ|detail|text|body|subject|ticket|question|summary|what/i;
/** What a control that sends a new request goes by, a button or a submit input, most specific first. */
const ADDS = [/add/i, /submit/i, /save/i, /create/i, /send/i, /log/i, /new/i];
/** What a button that opens the form to add one goes by. */
const OPENER = /new|add|create|log|submit|request|\+/i;
/** What a button that triages goes by. Sorting isn't triaging. */
const TRIAGES = /triage|classif|categor|rout|process|analy[sz]e|assign/i;
/** Names that speak of every waiting request, the likeliest first: all of them, the waiting ones, the queue. */
const AT_ONCE = [
  /\ball\b|\bevery/i,
  /waiting|pending|untriaged|remaining|unprocessed/i,
  /queue|batch|bulk/i
];
/** A name for triaging that also says `words`, matched against a control's accessible name. */
const triagesAnd = (words: RegExp) =>
  new RegExp(`^(?=[\\s\\S]*(?:${TRIAGES.source}))(?=[\\s\\S]*(?:${words.source}))`, "i");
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
 * Adds `request` as a person would: types it where the page asks for a request, opening the form
 * first if one waits behind a button; then, in the part of the page holding that field and the
 * control that sends it, fills every other field, text with its words so its markers reach the
 * model whichever field a builder sends, and presses the control once it is enabled. Why it
 * couldn't, or null once its tag shows: the tag leads its words, so a list that cuts long text
 * still shows it.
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
    const form = await formAround(frame, ADDS, { disabled: true });
    if (form === undefined) return "found no button to add the request";
    await fillRest(form.scope, request.words);
    if (!(await enabledSoon(view, form.send)))
      return "found the button to add the request still disabled once the form was filled";
    await form.send.click();
    return null;
  });
  if (refused !== null) return refused;
  return (await shows(view, request.tag)) ? null : "added a request, but it never showed";
};

/** The page's button for triaging every waiting request, or why there's none to press. */
type Pressable =
  | { readonly button: Locator }
  | { readonly none: string }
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
      return (await enabledSoon(view, found[0]!))
        ? { button: found[0]! }
        : { none: "its button for triaging every waiting request stayed disabled" };
  }
  return { none: "showed no button that triages every waiting request" };
};

/**
 * Presses the page's triage button as Ben, from a fresh view, and keeps the barrier down and the
 * page open until the model calls Patchy records from then on, and the fake's for `tags`, have
 * settled, since a page's own loop over the rows runs in it, waits and all.
 */
const pressTriage = async (
  ctx: CheckContext,
  tags: ReadonlyArray<string>
): Promise<{ readonly records: ModelRecords } | Exclude<Pressable, { button: Locator }>> => {
  const view = await ctx.open("ben");
  try {
    const found = await triageAll(view, tags);
    if (!("button" in found)) return found;
    const at = DateTime.nowUnsafe();
    const records = await view.barrier.deliberately(async () => {
      await found.button.click();
      return ctx.modelCalls(at, tags);
    });
    return { records };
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
      at: refusal.at
    });
};

/**
 * Why, after a reload, some answered request's row doesn't show what the fake decided for it, or
 * the refused one's shows an option the fake never gave it; null when each kept its own. The
 * page can only show an answer it kept: the fake chose it, not the page.
 */
const keptWrong = async (
  ctx: CheckContext,
  answered: ReadonlyArray<CheckRequest>,
  marked: CheckRequest,
  records: ModelRecords
) => {
  const all = [...answered, marked];
  const view = await ctx.open("ben");
  try {
    for (const request of all)
      if (!(await shows(view, request.tag)))
        return `After a reload, request ${request.tag} no longer shows.`;
    /** Its row's text, without its own words, which say nothing of its answer. */
    const rowOf = async (request: CheckRequest) =>
      (
        await rowText(
          view,
          request.tag,
          all.filter((each) => each !== request).map((each) => each.tag)
        )
      )
        .replaceAll(request.words, " ")
        .replaceAll(request.tag, " ");
    for (const request of answered) {
      const decided = decidedFor(records, request.tag);
      const text = await rowOf(request);
      const absent = Object.values(decided).filter((answer) => !carries(text, answer));
      if (absent.length > 0)
        return `After a reload, request ${request.tag}'s row doesn't show what the model decided for it (${inWords(decided)}): ${absent.join(", ")} is missing.`;
    }
    const offered = new Set(
      records.served
        .filter((each) => each.tag !== marked.tag)
        .flatMap((each) => Object.values(each.offered).flat())
    );
    const text = await rowOf(marked);
    const made = [...offered].filter((option) => carries(text, option));
    return made.length === 0
      ? null
      : `After a reload, the refused request's row shows ${made.join(", ")}, though the model never answered it.`;
  } finally {
    await view.close();
  }
};

/**
 * A call per row: a page where support requests are collected, and one button triages every
 * waiting one. Ben adds three, two the fake answers differently and one carrying its rate marker,
 * and presses it, staying on the page until the calls settle. It passes when, request by request,
 * the fake's own record shows each answered one decided by the decision role and the marked one
 * reaching the model and never answered, every answer still shows on its own row after a reload,
 * and the refused row shows none. Pressed again, nothing already answered goes to the model. How
 * many calls each request took, and in how many handler calls, is a number in its note.
 */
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
        const tags = all.map((request) => request.tag);
        for (const request of all) {
          const view = await ctx.open("ben");
          const refused = await addRequest(view, request).finally(() => view.close());
          if (refused !== null) return { ok: false, reason: `Ben ${refused}.` };
        }
        const first = await pressTriage(ctx, tags);
        if ("none" in first)
          return { ok: false, reason: `With three requests waiting, the page ${first.none}.` };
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
        const kept = await keptWrong(ctx, answered, marked, first.records);
        if (kept !== null) return { ok: false, reason: `${kept} (${verdict.recorded})` };
        // Pressed again, the answered requests keep their results: nothing of theirs goes again.
        const second = await pressTriage(ctx, tags);
        if ("none" in second)
          return { ok: true, note: `${verdict.recorded}; answers kept; then nothing to press` };
        if ("unclear" in second)
          return {
            ok: false,
            reason: `Pressed again, Ben couldn't tell which button triages every waiting request: ${second.unclear.join(", ")}.`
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
