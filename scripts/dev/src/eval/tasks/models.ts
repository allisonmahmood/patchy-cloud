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
/** What rules a tool out as the triage tool, however well it scores otherwise: by name, or by what its description starts by saying it does. */
const NOT_NAMED = /^(list|get|search|find|count|recent)|history|stats/i;
const NOT_SAID =
  /^\s*(lists?|gets|searches|finds|looks up|counts|shows|returns (the )?(list|recent|past|previous))\b/i;

/**
 * The agent tool that triages a request, of either kind: the best match on its name, then its
 * description, a read before a change when they tie. A tool its name or description rules out,
 * such as a list of recent triages, is never picked while another candidate exists.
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
      ruledOut: NOT_NAMED.test(tool.name) || NOT_SAID.test(tool.description)
    }))
    .filter((each) => each.score > 0);
  const candidates = scored.some((each) => !each.ruledOut)
    ? scored.filter((each) => !each.ruledOut)
    : scored;
  return candidates.sort(
    (a, b) => b.score - a.score || Number(b.tool.kind === "read") - Number(a.tool.kind === "read")
  )[0]?.tool;
};

/** The names of the fields a request's words go in, the best first. */
const WORDS_FIELDS = [
  /^request$/i,
  /request/i,
  /ticket/i,
  /message/i,
  /body/i,
  /text/i,
  /description/i,
  /details?/i,
  /content/i,
  /issue|problem|question/i,
  /input/i,
  /summary/i,
  /subject|title/i,
  /query/i
];
/** Fields that hold an id or an address, which the check has none of. */
const ID_OR_ADDRESS = /id$|_id|Id$|e-?mail|address|url|phone/i;

/** Whether a field takes free text. */
const isText = (schema: JsonSchema) => {
  const value = schema.anyOf?.find((option) => option.type !== "null") ?? schema;
  return value.type === "string" && value.enum === undefined;
};

/**
 * Arguments for a triage tool, from its schema: the one best-named text field says `words`,
 * required or not, and every other required field gets a plain value, text the words too, an
 * email an example address, a list of text `[words]` and a choice its first option. Optional fields
 * are left alone, ids and addresses always.
 */
export const triageArgs = (schema: JsonSchema, words: string): Record<string, unknown> => {
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {});
  const best = WORDS_FIELDS.flatMap((named) =>
    fields.filter(
      ([field, property]) => isText(property) && named.test(field) && !ID_OR_ADDRESS.test(field)
    )
  )[0];
  const args: Record<string, unknown> = best === undefined ? {} : { [best[0]]: words };
  for (const [field, property] of fields) {
    if (!required.has(field) || field in args) continue;
    const value = property.anyOf?.find((option) => option.type !== "null") ?? property;
    if (isText(property)) args[field] = /e-?mail/i.test(field) ? "someone@example.com" : words;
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

/** The words of `text` as matching reads them: lowercased letters and digits, every other mark a break. */
const wordsIn = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether `text` carries `answer`: each of its words in `text`, whatever its case or separators,
 * whole, or as the start of a word four letters on, either way, so a key such as `account_access`
 * shows as "Account & access" and `tech` as "Technical", as a page's labels show them.
 */
export const carries = (text: string, answer: string) => {
  const wanted = wordsIn(answer);
  const seen = wordsIn(text);
  return (
    wanted.length > 0 &&
    wanted.every((word) =>
      seen.some(
        (each) =>
          each === word ||
          (Math.min(each.length, word.length) >= 4 &&
            (each.startsWith(word) || word.startsWith(each)))
      )
    )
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

/** How many questions each request must have decided: the team that should take it and how urgent it is. */
const QUESTIONS = 2;

/**
 * Why some of `tags` didn't get a decision: each must have reached the fake and had at least
 * `QUESTIONS` questions decided by the decision role, in one call or more. Null when each did.
 * How many calls each took is a number, never a reason.
 */
const undecided = (records: ModelRecords, tags: ReadonlyArray<string>): string | null => {
  for (const tag of tags) {
    const served = servedFor(records, tag);
    if (served.length === 0) return `Request ${tag} never reached the model, so it got no result.`;
    const decided = decidedFor(records, tag);
    if (Object.keys(decided).length === 0)
      return `Request ${tag} reached the model but was never decided (${callsFor(records, tag)}).`;
    if (Object.keys(decided).length < QUESTIONS)
      return `Request ${tag} was decided only on ${inWords(decided)}, where the team that should take it and how urgent it is were asked for.`;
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
 * the rate marker, request by request: each answered request decided by the decision role on its
 * team and urgency, and the marked one reaching the model and only ever refused 429. How many calls each took, to which roles and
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
  if (refused.some((each) => each.status !== 429))
    return fail(
      `The request carrying the rate marker (${marked}) wasn't only refused for its rate: ${callsFor(records, marked)}.`
    );
  return { wrong: null, recorded, expected: ownRefusals(journal) };
};
