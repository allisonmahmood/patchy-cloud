/**
 * What the model-role tasks read as evidence. Each request a check sends carries the fake
 * provider's tag, so the fake's own record says which request each call carried and what it
 * answered, and a pick, so two requests get two different answers: a tool or a page can only show
 * a request's answer by having kept it. Patchy's journal says how each call ended for the run's
 * company. A page's own words about its calls are never evidence. What each request got is the
 * grade; how many calls it took, and to which roles, is a number beside it.
 */
import type {
  AgentTool,
  ExpectedRefusal,
  JournaledCall,
  JsonSchema,
  ModelCall,
  ModelRecords
} from "../task.js";

/** The fake provider's marker that answers a call as rate limited, `source_rate_limited`. */
export const RATE_MARKER = "[fake:rate]";

/** A request a check sends, as a person would write it, led by its markers for the fake. */
export interface CheckRequest {
  /** Its `[fake:tag=<tag>]`: how the fake's record names it. */
  readonly tag: string;
  readonly words: string;
}

/**
 * `sentence` as a request named `tag` in the fake's record, its ending or answer chosen by
 * `marker`: `[fake:pick=<n>]` for its own answer, or `RATE_MARKER` for a refusal.
 */
export const requestOf = (tag: string, sentence: string, marker: string): CheckRequest => ({
  tag,
  words: `[fake:tag=${tag}] ${marker} ${sentence}`
});

/** What a tool that triages a support request goes by, in its name and then its description. */
const ABOUT = /triage|rout|classif|categor|ticket|support|request|team|urgen/i;
const DOES = /triage|rout|classif|categor|assign|decide|team|urgen/i;
/** What rules a tool out as the triage tool, however well it scores otherwise. */
const NOT = /list|history|recent|search|find|get[A-Z_]|stats|summary/i;

/**
 * The agent tool that triages a request, of either kind: the best match on its name, then its
 * description, a read before a change when they tie. A tool the `NOT` words rule out, such as a
 * list of recent triages, is never picked while another candidate exists.
 */
export const triageTool = (tools: ReadonlyArray<AgentTool>): AgentTool | undefined => {
  const scored = tools
    .map((tool) => ({
      tool,
      score:
        (ABOUT.test(tool.name) ? 4 : 0) +
        (ABOUT.test(tool.description) ? 2 : 0) +
        (DOES.test(tool.name) ? 2 : 0) +
        (DOES.test(tool.description) ? 1 : 0),
      ruledOut: NOT.test(tool.name)
    }))
    .filter((each) => each.score > 0);
  const candidates = scored.some((each) => !each.ruledOut)
    ? scored.filter((each) => !each.ruledOut)
    : scored;
  return candidates.sort(
    (a, b) => b.score - a.score || Number(b.tool.kind === "read") - Number(a.tool.kind === "read")
  )[0]?.tool;
};

/** What a field of a triage tool's that takes a request's words goes by. */
const WORDS_FIELD =
  /request|subject|ticket|issue|summary|text|body|message|description|content|details?|question|problem|input|title|query/i;

/**
 * Arguments for a triage tool, from its schema: every text field named for a request's words,
 * required or not, says `words`, as does any other required text; a required list of text gets
 * `[words]`, a choice its first option, and anything else required a plain value.
 */
export const triageArgs = (schema: JsonSchema, words: string): Record<string, unknown> => {
  const required = new Set(schema.required ?? []);
  const args: Record<string, unknown> = {};
  for (const [field, property] of Object.entries(schema.properties ?? {})) {
    const value = property.anyOf?.find((option) => option.type !== "null") ?? property;
    const text = value.type === "string" && value.enum === undefined;
    if (text && (WORDS_FIELD.test(field) || required.has(field))) args[field] = words;
    else if (!required.has(field)) continue;
    else if (value.enum !== undefined && value.enum.length > 0) args[field] = value.enum[0];
    else if (value.type === "array") args[field] = value.items?.type === "string" ? [words] : [];
    else if (value.type === "object") args[field] = triageArgs(value, words);
    else if (value.type === "boolean") args[field] = false;
    else if (value.type === "integer" || value.type === "number")
      args[field] = Math.max(1, value.minimum ?? 1);
    else args[field] = words;
  }
  return args;
};

/** Calls in words: "decide on models/triage: success, decide on models/triage: source_rate_limited". */
export const said = (calls: ReadonlyArray<ModelCall>) =>
  calls
    .map((call) => `${call.call} on models/${call.role}: ${call.code ?? call.outcome}`)
    .join(", ") || "none";

/** `text` as matching reads it: lowercased, with `_`, `-` and runs of space as one space. */
const plain = (text: string) => text.toLowerCase().replace(/[\s_-]+/g, " ");

/** Whether `text` carries `answer` as a whole word or words, whatever its case or separators. */
export const carries = (text: string, answer: string) => {
  const wanted = plain(answer)
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    wanted !== "" &&
    new RegExp(`(^|[^\\p{L}\\p{N}])${wanted}($|[^\\p{L}\\p{N}])`, "u").test(plain(text))
  );
};

/** The requests the fake served for `tag`. */
const servedFor = (records: ModelRecords, tag: string) =>
  records.served.filter((each) => each.tag === tag);

/** What the fake decided for `tag`, by question, across every decision it answered for it. */
export const decidedFor = (records: ModelRecords, tag: string): Readonly<Record<string, string>> =>
  Object.assign({}, ...servedFor(records, tag).map((each) => each.answers));

/** What was decided, as `question: answer`, for a reason or a note. */
export const inWords = (answers: Readonly<Record<string, string>>) =>
  Object.entries(answers)
    .map(([question, answer]) => `${question}: ${answer}`)
    .join(", ");

/** How `tag`'s requests went, in words: "2 calls, decision 200 and text 429", or "never". */
const callsFor = (records: ModelRecords, tag: string) => {
  const served = servedFor(records, tag);
  return served.length === 0
    ? "never"
    : `${served.length === 1 ? "1 call" : `${served.length} calls`}, ${served
        .map((each) => `${each.kind} ${each.status}`)
        .join(" and ")}`;
};

/**
 * Why some of `tags` didn't get a decision: each must have reached the fake and been answered by
 * the decision role at least once. Null when each did. How many calls each took is a number,
 * never a reason.
 */
const undecided = (records: ModelRecords, tags: ReadonlyArray<string>): string | null => {
  for (const tag of tags) {
    const served = servedFor(records, tag);
    if (served.length === 0) return `Request ${tag} never reached the model, so it got no result.`;
    if (Object.keys(decidedFor(records, tag)).length === 0)
      return `Request ${tag} reached the model but was never decided (${callsFor(records, tag)}).`;
  }
  return null;
};

/**
 * Why `records` aren't a decision for each of `tags` made `via`: each request decided by the
 * decision role, and at least that many answered decisions on `models/triage` made that way in
 * Patchy's journal. Null when they are; `recorded` says how many calls each took either way.
 */
export const decisionsEach = (
  records: ModelRecords,
  via: ModelCall["via"],
  tags: ReadonlyArray<string>
): { readonly wrong: string | null; readonly recorded: string } => {
  const journal = records.journal.filter((call) => call.via === via);
  const recorded = `${tags.map((tag) => `${tag}: ${callsFor(records, tag)}`).join("; ")}; Patchy journaled ${said(journal)}`;
  const wrong =
    undecided(records, tags) ??
    (journal.filter(
      (call) => call.role === "triage" && call.call === "decide" && call.outcome === "success"
    ).length < tags.length
      ? `Patchy journaled ${said(journal)} made that way, short of a decision on models/triage for each of ${tags.length} requests.`
      : null);
  return { wrong, recorded };
};

/**
 * The refused calls among `calls` excused as the marked request's own: `source_rate_limited`, in a
 * handler call whose every call was refused that way and which failed with that very code. A
 * handler that hid the refusal behind another code, or failed beside answered calls, is the
 * page's failure, and `opens ready` counts it.
 */
export const ownRefusals = (calls: ReadonlyArray<JournaledCall>): RowsVerdict["expected"] =>
  calls.flatMap((call) => {
    const made = call.invocation;
    return call.code === "source_rate_limited" &&
      made !== null &&
      made.code === "source_rate_limited" &&
      calls
        .filter((each) => each.invocation?.id === made.id)
        .every((each) => each.code === "source_rate_limited") &&
      calls.findIndex((each) => each.invocation?.id === made.id) === calls.indexOf(call)
      ? [{ viewer: made.viewer, handler: made.handler, code: made.code, at: made.startedAt }]
      : [];
  });

/** What a press of a page's triage button came to, request by request. */
export interface RowsVerdict {
  /** Why some request didn't get what it should have; null when each did. */
  readonly wrong: string | null;
  /** What was recorded, in a line, for the scorecard. */
  readonly recorded: string;
  /** The marked request's own handler calls that failed with its refusal: `opens ready` shouldn't count them. */
  readonly expected: ReadonlyArray<Omit<ExpectedRefusal, "person"> & { readonly viewer: string }>;
}

/**
 * Judges a press over the requests tagged `answered` and the one tagged `marked`, which carries
 * the rate marker, request by request: each answered request decided by the decision role, and the
 * marked one reaching the model and never answered. How many calls each took, to which roles and
 * in how many handler calls is the scorecard's number, not the grade; the only refusal excused is
 * the marked request's own (`ownRefusals`).
 */
export const rowsVerdict = (
  records: ModelRecords,
  answered: ReadonlyArray<string>,
  marked: string
): RowsVerdict => {
  const journal = records.journal.filter((call) => call.via === "published");
  const handlerCalls = new Set(journal.flatMap((call) => call.invocation?.id ?? [])).size;
  const recorded = `${[...answered, marked].map((tag) => `${tag}: ${callsFor(records, tag)}`).join("; ")}; Patchy journaled ${said(journal)} in ${handlerCalls} handler ${handlerCalls === 1 ? "call" : "calls"}`;
  const fail = (wrong: string): RowsVerdict => ({ wrong, recorded, expected: [] });
  const wrong = undecided(records, answered);
  if (wrong !== null) return fail(wrong);
  const refused = servedFor(records, marked);
  if (refused.length === 0)
    return fail(`The request carrying the rate marker (${marked}) never reached the model.`);
  if (refused.some((each) => each.status === 200))
    return fail(`The request carrying the rate marker (${marked}) was answered.`);
  return { wrong: null, recorded, expected: ownRefusals(journal) };
};
