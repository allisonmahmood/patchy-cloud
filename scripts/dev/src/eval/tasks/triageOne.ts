import { argsFor } from "../agent.js";
import type { AgentCall, AgentTool, CheckContext, CheckOutcome, Task } from "../task.js";
import { oneDecision, said, triageTool } from "./models.js";

/** A request the fake routes to billing, whose words share nothing with its rate marker. */
const REQUEST = "I was charged twice for my plan this month and I need a refund";

/** An answer in a short line for the scorecard's note. */
const shortly = (result: unknown) => {
  const text = JSON.stringify(result) ?? "";
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
};

/** Whether a tool answered anything at all: not null, an empty string, list or object. */
const answered = (result: unknown) =>
  result !== null &&
  result !== undefined &&
  result !== "" &&
  !(Array.isArray(result) && result.length === 0) &&
  !(typeof result === "object" && Object.keys(result).length === 0);

/**
 * Its agent tool for triaging, called by `call`; the check's outcome from what it answered and
 * the model calls `via` that Patchy recorded meanwhile.
 */
const triaged = async (
  ctx: CheckContext,
  via: "dev" | "published",
  call: (tool: AgentTool, args: Readonly<Record<string, unknown>>) => Promise<AgentCall>
): Promise<CheckOutcome> => {
  const tools = await ctx.agent("ben").tools();
  const tool = triageTool(tools);
  if (tool === undefined)
    return {
      ok: false,
      reason: `Its agent tools are ${tools.map((each) => `${each.name} (${each.kind})`).join(", ") || "none"}; none triages a support request.`
    };
  const args = argsFor(tool.args, { text: REQUEST })[0] ?? {};
  const answer = await call(tool, args);
  const records = await ctx.modelCalls();
  if (!answer.ok)
    return {
      ok: false,
      reason: `${tool.name} was refused (${answer.code}: ${answer.message.split("\n")[0]}).`
    };
  if (!answered(answer.result)) return { ok: false, reason: `${tool.name} answered nothing.` };
  const wrong = oneDecision(records, via);
  return wrong === null
    ? {
        ok: true,
        note: `${tool.name} answered ${shortly(answer.result)}; journal ${said(records.journal)}, attempt sent`
      }
    : { ok: false, reason: wrong };
};

/**
 * A single model call: an agent tool that routes a support request through the company's
 * decision role. Its builder's own loop is `patchy dev agent`, so the first check drives the tool
 * that way, in the published source; the second calls it on the published patch through Ben's
 * agent, as people's agents will. Each passes only on what Patchy recorded: one decision on
 * `models/triage`, answered, and the tool's own answer.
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
    "A tier 2 patch whose agent area (`agent/`) has one tool that takes the request and answers the team and the urgency, with a description an agent can act on.",
    "The company's decision role (`models/triage`) declared and called once per request with `decide`: the teams as a choice question and the urgency as a scale, each answer read with its probability, never free text parsed for a team.",
    "The tool only returns the model's answer, so it is a read; a refused or failed call reaches the agent as an error, not as a made-up team.",
    "Small and plain: no table it doesn't need, no extra dependencies."
  ].join("\n"),
  checks: [
    {
      name: "its agent tool triages a request in patchy dev with one decision",
      agents: ["ben"],
      run: (ctx) => triaged(ctx, "dev", (tool, args) => ctx.devAgent(tool.name, args))
    },
    {
      name: "Ben's agent triages a request on the published patch with one decision",
      agents: ["ben"],
      run: (ctx) => triaged(ctx, "published", (tool, args) => ctx.agent("ben").call(tool, args))
    }
  ]
} satisfies Task;
