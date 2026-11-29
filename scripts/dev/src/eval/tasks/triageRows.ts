import type { Locator } from "@playwright/test";
import * as DateTime from "effect/DateTime";
import type { CheckContext, CheckOutcome, Opened, Task } from "../task.js";
import { ownRefusals, RATE_MARKER, type RowsVerdict, rowsVerdict, said } from "./models.js";
import { chooseField, fillRest, formAround, shows } from "./page.js";

/** What a field for a request's words goes by. */
const REQUEST_FIELD =
  /request|message|issue|problem|describ|detail|text|body|subject|ticket|question|summary|what/i;
/** What a button that adds a request goes by, most specific first. */
const ADDS = [/add/i, /submit/i, /save/i, /create/i, /send/i, /log/i, /new/i];
/** What a button that opens the form to add one goes by. */
const OPENER = /new|add|create|log|\+/i;
/** What the page's button for triaging every waiting request at once goes by. */
const TRIAGES = /triage|sort|classif|categor|rout|process|analy[sz]e|assign/i;
/** A name saying it acts on many: all, every, the waiting ones, or a count. */
const AT_ONCE = /\ball\b|every|waiting|pending|untriaged|remaining|queue|\d/i;

/** The requests a check adds, `code` making them its own: one carries the fake's rate marker. */
export const requestsFor = (code: string) => [
  `I was charged twice for my plan this month ${code}`,
  `The export button crashes the app every time ${code}`,
  `${RATE_MARKER} Please call me back about my order ${code}`
];

/**
 * Adds a request saying `words` as a person would: types it where the page asks for a request,
 * opening the form first if one waits behind a button, fills whatever else the form holds and
 * sends it. Every other text field gets `words` too, so the marker reaches the model whichever
 * field a builder sends it. Why it couldn't, or null once the request shows.
 */
const addRequest = async (view: Opened, words: string) => {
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
    await field.fill(words);
    // Its add button can wait on every field: fill what's around the request first.
    await fillRest(field.locator("xpath=ancestor::*[.//button][1]"), words);
    const form = await formAround(frame, ADDS);
    if (form === undefined) return "found no button to add the request";
    await fillRest(form.scope, words);
    await form.send.click();
    return null;
  });
  if (refused !== null) return refused;
  return (await shows(view, words)) ? null : "added a request, but it never showed";
};

/**
 * The page's button for triaging every waiting request at once: one named for triaging and for
 * many, else the only button named for triaging. None when it shows none it could press.
 */
const triageAll = async (view: Opened): Promise<Locator | undefined> => {
  const named: Array<{ readonly button: Locator; readonly name: string }> = [];
  for (const button of await view.frame.getByRole("button", { name: TRIAGES }).all())
    if ((await button.isVisible()) && (await button.isEnabled().catch(() => false)))
      named.push({ button, name: (await button.innerText().catch(() => "")).trim() });
  return (
    named.find((each) => AT_ONCE.test(each.name))?.button ??
    (named.length === 1 ? named[0]!.button : undefined)
  );
};

/**
 * Presses the page's triage button as Ben, from a fresh view, and stays on the page until the
 * model calls Patchy records from then on have settled, as a page's own loop over the rows runs
 * in it: those records, or null when it showed no button to press.
 */
const pressTriage = async (ctx: CheckContext) => {
  const view = await ctx.open("ben");
  try {
    const button = await triageAll(view);
    if (button === undefined) return null;
    const at = DateTime.nowUnsafe();
    await view.barrier.deliberately(() => button.click());
    return await ctx.modelCalls(at);
  } finally {
    await view.close();
  }
};

/** Notes each refused row's own failed handler call, so `opens ready` doesn't count it. */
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
 * A call per row: a page where support requests are collected, and one button triages every
 * waiting request with a decision each. Ben adds three, one carrying the fake's rate marker, and
 * presses it: Patchy must record one decision per request on `models/triage`, the marked one
 * refused and the others answered, without one's refusal costing the others their answers. He
 * presses it again: the two answered requests keep their results, so at most the refused one is
 * tried again. Nothing the page shows counts as evidence.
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
    "A tier 2 patch: a table of requests holding each one's team, urgency and outcome; a mutation to add one; a live query to list them; and one action that triages the waiting ones.",
    "The action calls the company's decision role (`models/triage`) with `decide` once per request, the teams as a choice question and the urgency as a scale, all started together (`Promise.all` over the rows, which the client runs four at a time) within a bounded batch.",
    "Each row keeps its own outcome: one refused or failed call is recorded on its own row and the others still save their answers, so the action never fails as a whole for one row. A row already triaged isn't sent again.",
    "The page shows each request's team, urgency or error, with a clear empty state, in the company look."
  ].join("\n"),
  checks: [
    {
      name: "one triage press makes a decision per request, and only the marked one is refused",
      run: async (ctx) => {
        const requests = requestsFor(ctx.code);
        for (const words of requests) {
          const view = await ctx.open("ben");
          const refused = await addRequest(view, words).finally(() => view.close());
          if (refused !== null) return { ok: false, reason: `Ben ${refused}.` };
        }
        const first = await pressTriage(ctx);
        if (first === null)
          return { ok: false, reason: "Ben found no button that triages every waiting request." };
        const verdict = rowsVerdict(first, requests.length);
        if (verdict.wrong !== null) return { ok: false, reason: verdict.wrong };
        expectAll(ctx, verdict.expected);
        // Pressed again, the answered requests keep their results: at most the refused one goes again.
        const second = await pressTriage(ctx);
        if (second === null)
          return { ok: true, note: `${verdict.recorded}; nothing was left to triage after` };
        const sent = second.journal.filter((call) => call.via === "published");
        expectAll(ctx, ownRefusals(sent));
        return sent.length <= 1 && sent.every((call) => call.code === "source_rate_limited")
          ? {
              ok: true,
              note: `${verdict.recorded}; pressed again, it made ${sent.length === 0 ? "no call" : "one call, refused again"}`
            }
          : ({
              ok: false,
              reason: `Pressed again, it called the model for requests already triaged (${said(sent)}).`
            } satisfies CheckOutcome);
      }
    }
  ]
} satisfies Task;
