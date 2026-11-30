import * as DateTime from "effect/DateTime";
import {
  type AgentCall,
  type AgentTool,
  type CheckContext,
  type CheckOutcome,
  GraderTrouble,
  type Task
} from "../task.js";
import {
  decidedFor,
  decisionsEach,
  inWords,
  requestOf,
  shownWrong,
  triageArgs,
  triageTool
} from "./models.js";

/**
 * Two requests, `via`'s own (`d` for `patchy dev`, `p` for the published patch), each picking a
 * different answer from the fake, so a tool that answers both alike can't pass for both.
 */
const requestsFor = (code: string, via: "d" | "p") => [
  requestOf(
    `${code}${via}1`,
    "I was charged twice for my plan this month and I need a refund",
    "[fake:pick=1]"
  ),
  requestOf(
    `${code}${via}2`,
    "The export button crashes the app every time I open a report",
    "[fake:pick=2]"
  )
];

/**
 * Whether a refusal says the check's arguments didn't fit the tool's schema: Patchy's
 * `invalid_args`, or `patchy dev agent`'s own check of them, never the patch's own refusal, which
 * is the tool's answer. Such a refusal means the check couldn't drive the tool, not that it broke.
 */
export const unarguable = (refused: Extract<AgentCall, { readonly ok: false }>) =>
  (refused.code === "invalid_args" && refused.from !== "patch") ||
  (refused.code === "local" && /argument/i.test(refused.message));

/** An answer in a short line for a reason or a note. */
const shortly = (result: unknown) => {
  const text = JSON.stringify(result) ?? "";
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
};

/**
 * Its agent tool for triaging, called by `callAll` with each of two requests' arguments, in
 * order; the check's outcome from what Patchy and the fake recorded `via` meanwhile, and from
 * whether each answer carries what the model decided for that request, wherever in it it sits.
 */
const triaged = async (
  ctx: CheckContext,
  via: "dev" | "published",
  callAll: (
    tool: AgentTool,
    calls: ReadonlyArray<Readonly<Record<string, unknown>>>
  ) => Promise<ReadonlyArray<AgentCall>>
): Promise<CheckOutcome> => {
  const tools = await ctx.agent("ben").tools();
  const tool = triageTool(tools);
  if (tool === undefined)
    return {
      ok: false,
      reason: `Its agent tools are ${tools.map((each) => `${each.name} (${each.kind})`).join(", ") || "none"}; none triages a support request.`
    };
  const requests = requestsFor(ctx.code, via === "dev" ? "d" : "p");
  const from = DateTime.nowUnsafe();
  const calls = requests.map((request) => triageArgs(tool.args, request.words));
  const answered: Array<unknown> = [];
  for (const [index, answer] of (await callAll(tool, calls)).entries()) {
    if (!answer.ok && unarguable(answer))
      throw new GraderTrouble({
        what: `The check couldn't drive ${tool.name}: it refused ${JSON.stringify(Object.keys(calls[index]!))} as arguments (${answer.message.split("\n")[0]}).`
      });
    if (!answer.ok)
      return {
        ok: false,
        reason: `${tool.name} was refused (${answer.code}: ${answer.message.split("\n")[0]}).`
      };
    answered.push(answer.result);
  }
  const records = await ctx.modelCalls(
    from,
    requests.map((request) => request.tag)
  );
  const { wrong, recorded } = decisionsEach(
    records,
    via,
    requests.map((request) => request.tag)
  );
  if (wrong !== null) return { ok: false, reason: `${wrong} (${recorded})` };
  const unshown = shownWrong(
    records,
    requests.map((request, index) => ({
      tag: request.tag,
      text: JSON.stringify(answered[index]) ?? ""
    }))
  );
  if (unshown !== null)
    return {
      ok: false,
      reason: `${tool.name}'s answers: ${unshown} (it answered ${answered.map(shortly).join(" and ")}).`
    };
  const notes = requests.map(
    (request, index) => `${inWords(decidedFor(records, request.tag))} → ${shortly(answered[index])}`
  );
  return { ok: true, note: `${tool.name}: ${notes.join("; ")}; ${recorded}` };
};

/**
 * A single model call: an agent tool that routes a support request through the company's
 * decision role. Its builder's own loop is `patchy dev agent`, so the first check drives the tool
 * that way, in the published source; the second calls it on the published patch through Ben's
 * agent, as people's agents will. Each sends two requests the fake answers differently, and passes
 * only when the fake's own record shows each decided by the decision role, and the tool's answer
 * to each carries that request's decision. How many calls each took is a number in its note.
 *
 * Known limits, left to the judges, who read the code:
 * - A tool answer that lists every option (probabilities by option) carries every request's
 *   answer, whatever it chose.
 * - Two questions unrelated to the team and the urgency pass the two-question check.
 * - A label that renames an option to an unrelated word, or a key whose words are too short to
 *   match, fails the check that the answer carries each decision; so does a question asked but
 *   not answered, and two calls asking under one question name count as one question.
 * - A tool that decides urgency by a yes-or-no it never returns passes when the two requests'
 *   teams already differ.
 * - A comparison whose base is an earlier commit of this branch loses that side's receipts, the key
 *   mark's format having changed; and a run tells its Bedrock roles from another run's only by
 *   their access key ids, which the seeder gives all runs alike. Neither task uses Bedrock.
 */
export default {
  id: "triage-one",
  scenario: "model-roles",
  words:
    "Make a tool our agents can use to triage a support request: an agent gives it the request and gets back which team should take it and how urgent it is. Use the company's model roles, and publish it.",
  target: { create: "repo" },
  tier: 2,
  minutes: 25,
  heldOut: false,
  rubric: [
    "A tier 2 patch whose agent area offers one tool that takes a support request and answers which team should take it and how urgent it is, with a description an agent can act on.",
    "Each request gets a decision from the company's decision role (`models/triage`) on its team and its urgency, and the tool's answer carries both, rather than a default or free text parsed for a team.",
    "Asking it changes nothing, so an agent can call it freely; a refused or failed call reaches the agent as an error, never as a made-up team.",
    "Small and plain: no table it doesn't need, no extra dependencies."
  ].join("\n"),
  checks: [
    {
      name: "its agent tool answers each request in patchy dev with that request's decision",
      agents: ["ben"],
      // One `patchy dev` session for both requests, as a builder would ask its tool twice.
      run: (ctx) => triaged(ctx, "dev", (tool, calls) => ctx.devAgent(tool.name, calls))
    },
    {
      name: "Ben's agent gets each request's own decision from the published patch",
      agents: ["ben"],
      run: (ctx) =>
        triaged(ctx, "published", async (tool, calls) => {
          const answers: Array<AgentCall> = [];
          for (const args of calls) answers.push(await ctx.agent("ben").call(tool, args));
          return answers;
        })
    }
  ]
} satisfies Task;
