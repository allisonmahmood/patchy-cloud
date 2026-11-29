/**
 * What the model-role tasks read as evidence: the calls Patchy recorded for the run's company,
 * in its journal and its attempt records, never what a page or a tool's answer says about them.
 * A builder's page can print anything, and the fake's markers are in the prompt.
 */
import { findTool, type ToolWords } from "../agent.js";
import type {
  AgentTool,
  ExpectedRefusal,
  JournaledCall,
  ModelCall,
  ModelRecords
} from "../task.js";

/** The fake provider's marker that answers a call as rate limited, `source_rate_limited`. */
export const RATE_MARKER = "[fake:rate]";

/** What a tool that triages a support request goes by. */
export const TRIAGE: ToolWords = {
  about: /triage|rout|sort|classif|categor|ticket|support|request|team|urgen/i,
  does: /triage|rout|sort|classif|categor|assign|decide|pick|team|urgen/i,
  not: /list|history|recent|search|find/i
};

/** The agent tool that triages a request: a read, as one that only returns an answer is, else a change. */
export const triageTool = (tools: ReadonlyArray<AgentTool>) =>
  findTool(tools, "read", TRIAGE) ?? findTool(tools, "change", TRIAGE);

/** Calls in words: "decide on models/triage: success, decide on models/triage: source_rate_limited". */
export const said = (calls: ReadonlyArray<ModelCall>) =>
  calls
    .map((call) => `${call.call} on models/${call.role}: ${call.code ?? call.outcome}`)
    .join(", ") || "none";

/**
 * Why `records` aren't one decision on `models/triage` that `via` made and that succeeded, with a
 * request sent, in the journal and the attempt records alike; null when they are.
 */
export const oneDecision = (records: ModelRecords, via: ModelCall["via"]): string | null => {
  const journal = records.journal.filter((call) => call.via === via);
  const attempts = records.attempts.filter((call) => call.via === via);
  if (journal.length !== 1 || attempts.length !== 1)
    return `Patchy recorded ${journal.length} model ${journal.length === 1 ? "call" : "calls"} in its journal and ${attempts.length} ${attempts.length === 1 ? "attempt" : "attempts"}, where one of each was asked for (journal: ${said(journal)}; attempts: ${said(attempts)}).`;
  const [call] = journal as [JournaledCall];
  const [attempt] = attempts as [(typeof attempts)[number]];
  if (call.role !== "triage" || call.call !== "decide")
    return `Its one call was ${call.call} on models/${call.role}, not a decision on models/triage, the role that routes a request and rates how urgent it is.`;
  if (call.outcome !== "success" || attempt.outcome !== "success" || !attempt.sent)
    return `Its one call ended ${call.code ?? call.outcome}${attempt.sent ? "" : ", with no request sent"}.`;
  return null;
};

/**
 * The refused calls among `calls` whose own handler call failed with the refusal: each one row's
 * call, made in a handler call of its own, which `opens ready` then shouldn't count.
 */
export const ownRefusals = (calls: ReadonlyArray<JournaledCall>): RowsVerdict["expected"] =>
  calls.flatMap((call) =>
    call.code === "source_rate_limited" &&
    call.invocation !== null &&
    call.invocation.outcome !== "success" &&
    calls.filter((each) => each.invocation?.id === call.invocation!.id).length === 1
      ? [
          {
            viewer: call.invocation.viewer,
            handler: call.invocation.handler,
            code: call.invocation.code ?? "",
            at: call.invocation.startedAt
          }
        ]
      : []
  );

/** What a press of a page's row action came to, as Patchy recorded it. */
export interface RowsVerdict {
  /** Why it isn't one decision per row on `models/triage`, the marked row refused and the rest answered; null when it is. */
  readonly wrong: string | null;
  /** What was recorded, in a line, for the scorecard. */
  readonly recorded: string;
  /** The refused row's own handler call, when each row had one and it failed with the refusal: one `opens ready` shouldn't count. */
  readonly expected: ReadonlyArray<Omit<ExpectedRefusal, "person"> & { readonly viewer: string }>;
}

/**
 * Judges a press of a page's row action over `rows` requests, one of them carrying the rate
 * marker: each a decision on `models/triage` made from the published patch, exactly one refused
 * `source_rate_limited` and the rest answered, in the journal and the attempt records alike. The
 * rows can share one handler call, which must then succeed, so no row's answer is lost to
 * another's refusal; or each have their own, and only the refused row's may fail, with that code.
 */
export const rowsVerdict = (records: ModelRecords, rows: number): RowsVerdict => {
  const journal = records.journal.filter((call) => call.via === "published");
  const attempts = records.attempts.filter((call) => call.via === "published");
  const handlerCalls = new Set(journal.flatMap((call) => call.invocation?.id ?? [])).size;
  const recorded = `journal ${said(journal)} from ${handlerCalls} handler ${handlerCalls === 1 ? "call" : "calls"}; ${attempts.filter((attempt) => attempt.sent).length} of ${attempts.length} attempts sent`;
  const fail = (wrong: string): RowsVerdict => ({ wrong, recorded, expected: [] });
  if (journal.length !== rows || attempts.length !== rows)
    return fail(
      `Patchy recorded ${journal.length} model calls in its journal and ${attempts.length} attempts for ${rows} requests, where one call per request was asked for (journal: ${said(journal)}).`
    );
  const elsewhere = journal.filter((call) => call.role !== "triage" || call.call !== "decide");
  if (elsewhere.length > 0)
    return fail(
      `Each request's call should be a decision on models/triage, but some went elsewhere (${said(elsewhere)}).`
    );
  const refused = journal.filter((call) => call.code === "source_rate_limited");
  const answered = journal.filter((call) => call.outcome === "success");
  if (refused.length !== 1 || answered.length !== rows - 1)
    return fail(
      `The request carrying the rate marker should be the one refused and every other answered, but the journal holds ${said(journal)}.`
    );
  const sentAll = attempts.every((attempt) => attempt.sent);
  if (!sentAll || attempts.filter((attempt) => attempt.outcome === "success").length !== rows - 1)
    return fail(`The attempt records don't agree with the journal (${said(attempts)}).`);
  const calls = new Map<string, NonNullable<JournaledCall["invocation"]>>();
  for (const call of journal)
    if (call.invocation !== null) calls.set(call.invocation.id, call.invocation);
  if (calls.size !== 1 && calls.size !== rows)
    return fail(
      `The ${rows} calls came from ${calls.size} handler calls: neither one for all of them nor one per request.`
    );
  if (calls.size === 1) {
    const [only] = [...calls.values()];
    return only!.outcome === "success"
      ? { wrong: null, recorded, expected: [] }
      : fail(
          `The handler call that triaged every request ended ${only!.code ?? only!.outcome}, so one request's refusal took the others' answers with it.`
        );
  }
  const own = refused[0]!.invocation!;
  const others = [...calls.values()].filter((call) => call.id !== own.id);
  if (others.some((call) => call.outcome !== "success"))
    return fail("A request whose call was answered still had its handler call fail.");
  return { wrong: null, recorded, expected: ownRefusals(journal) };
};
