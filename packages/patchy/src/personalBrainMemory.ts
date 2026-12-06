import { Secrets } from "@patchy/core";

/** Maintained company code emitted into the Brain, using Patchy's existing credential shapes. */
export const brainHelpers = (owner: {
  userId: string;
  companyId: string;
}) => String.raw`import type { Id } from "patchy/config";
import { HandlerError, t, type QueryContext, type MutationContext } from "../patchy/_generated/server.js";

export const errors = ["invalid_input", "not_found", "contains_secret", "source_conflict", "private_memory"] as const;
export const lessonResult = t.row("lessons");
export const observationResult = t.row("observations");
export const briefResult = t.object({
  empty: t.boolean(), origin: t.enum(["personal"]), scopeRequired: t.boolean(),
  knowledge: t.array(lessonResult), cursor: t.nullable(t.text())
});
const owner = ${JSON.stringify(owner)};
const secretPatterns = ${JSON.stringify(Secrets.patterns.map(({ kind, pattern }) => ({ kind, source: pattern.source, flags: pattern.flags })))};
type ReadContext = QueryContext | MutationContext;

export function authorize(ctx: ReadContext) {
  if (ctx.viewer.user.id !== owner.userId || ctx.viewer.company.id !== owner.companyId || ctx.viewer.guest)
    throw new HandlerError("private_memory");
}
export function text(value: string, field: string, max: number) {
  if (!value.trim() || value.length > max) throw new HandlerError("invalid_input", { field, max });
}
export function noSecrets(fields: Record<string, string | null>) {
  for (const [field, value] of Object.entries(fields)) {
    if (value === null) continue;
    const decoded = value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    for (const { kind, source, flags } of secretPatterns)
      if (new RegExp(source, flags).test(decoded)) throw new HandlerError("contains_secret", { field, kind });
  }
}
export async function status(ctx: ReadContext) {
  authorize(ctx);
  return { empty: (await ctx.tables.lessons.list({ limit: 1 })).rows.length === 0 };
}
export async function select(ctx: QueryContext, args: { patchId?: string; cursor?: string; words?: string }) {
  authorize(ctx);
  const { empty } = await status(ctx);
  if (args.patchId === undefined)
    return { empty, origin: "personal" as const, scopeRequired: true, knowledge: [], cursor: null };
  text(args.patchId, "patchId", 100);
  if (args.words !== undefined) text(args.words, "words", 200);
  const page = await ctx.tables.lessons.list({ index: "byPatch", eq: { patchId: args.patchId }, order: "desc", limit: 10, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) });
  const words = args.words?.toLowerCase().split(/\s+/) ?? [];
  return {
    empty, origin: "personal" as const, scopeRequired: false,
    knowledge: page.rows.filter(lesson => words.every(word => (lesson.guidance + " " + lesson.appliesWhen).toLowerCase().includes(word))),
    cursor: page.cursor
  };
}
export async function inspect(ctx: QueryContext, lessonId: string) {
  authorize(ctx);
  text(lessonId, "lessonId", 100);
  const lesson = await ctx.tables.lessons.get(lessonId as Id<"lessons">);
  if (lesson === null) throw new HandlerError("not_found");
  const observations = await ctx.tables.observations.list({ index: "lessonId", eq: { lessonId: lesson.id }, limit: 1 });
  return { lesson, observationIds: observations.rows.map(row => row.id) };
}
export async function readSource(ctx: QueryContext, observationId: string) {
  authorize(ctx);
  text(observationId, "observationId", 100);
  const observation = await ctx.tables.observations.get(observationId as Id<"observations">);
  if (observation === null || await ctx.tables.lessons.get(observation.lessonId) === null)
    throw new HandlerError("not_found");
  return observation;
}
`;

export const brainReads = `import { query, t } from "../patchy/_generated/server.js";
import * as brain from "../helpers/brain.js";

export const status = query({
  description: "Check whether your private Personal Brain has retained lessons. Does not return memory bodies.",
  args: {}, result: t.object({ empty: t.boolean() }), errors: brain.errors, handler: brain.status
});
export const brief = query({
  description: "At the start of patch work, read scoped personal lesson candidates. Give the canonical patchId from the working patch. Assess appliesWhen against the task; inference is tentative. Current instructions and applicable company rules govern. Without patchId returns readiness only. Continue with cursor until null. Consult Company Brain separately under existing access; never copy it into this Brain.",
  args: { patchId: t.text().optional().describe("Canonical working patch id. Omit for readiness only."), cursor: t.text().optional().describe("Continue with the previous answer cursor, using the same patch id.") },
  result: brain.briefResult, errors: brain.errors, handler: brain.select
});
export const search = query({
  description: "Find personal lessons within one patch. All words must occur in guidance or applicability, ignoring case. This is text search, not semantic ranking. A page can have no matches and still a cursor: continue until null before concluding there are none.",
  args: { patchId: t.text().describe("Canonical working patch id; search never crosses this scope."), words: t.text().describe("Space-separated words to match in guidance and applicability."), cursor: t.text().optional().describe("Continue the same patch and word query with the previous answer cursor.") },
  result: brain.briefResult, errors: brain.errors, handler: brain.select
});
export const inspect = query({
  description: "Explain a personal lesson: its guidance, stated or inferred basis, applicability, revision and recorder. Read its observationIds with readSource for the person's correction and context. Cite the lesson id and revision when it materially influences a decision; retrieval alone is not evidence of improvement.",
  args: { lessonId: t.text().describe("Lesson id returned by a brief, search or learning receipt.") },
  result: t.object({ lesson: brain.lessonResult, observationIds: t.array(t.text()) }),
  errors: brain.errors, handler: (ctx, args) => brain.inspect(ctx, args.lessonId)
});
export const readSource = query({
  description: "Read the short supporting correction and context retained for a lesson. The sourceReference points to the original conversation where available; this tool does not reopen it or verify its current accessibility. The original transcript stays at source.",
  args: { observationId: t.text().describe("Supporting observation id returned by inspect or a learning receipt.") }, result: brain.observationResult,
  errors: brain.errors, handler: (ctx, args) => brain.readSource(ctx, args.observationId)
});
export const listLessons = query({
  args: { cursor: t.text().optional() },
  result: t.object({ lessons: t.array(brain.lessonResult), cursor: t.nullable(t.text()) }), errors: brain.errors,
  handler: async (ctx, args) => {
    brain.authorize(ctx);
    const page = await ctx.tables.lessons.list({ limit: 10, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) });
    return { lessons: page.rows, cursor: page.cursor };
  }
});
`;

export const brainAgent = `import { mutation, t, HandlerError } from "../patchy/_generated/server.js";
import { authorize, errors, text, noSecrets } from "../helpers/brain.js";
export { brief, status, search, inspect, readSource } from "../server/brain.js";

export const remember = mutation({
  description: "After an explicit correction during authorized patch work, record one scoped lesson about the person's preferences or taste with the correction that supports it. You interpret the lesson; this tool validates and stores it. Search first. Mark inferred interpretations as inferred, never turn one correction into a universal rule, and never learn from your own suggestions or the person's silence. One correction per call; stable eventKey across retries. A repeated identical capture returns its receipt; conflicting content is refused. No edits, forgetting, history import or consolidation here. Receipt contains no memory bodies.",
  args: {
    eventKey: t.text().describe("Stable source event key, at most 200 characters. Use native conversation/event identity when available; otherwise mint one manual: key for this capture and reuse it. Never use changing prose as identity."),
    patchId: t.text().describe("Canonical id of the patch this lesson applies to, from its persisted working copy. No names, paths or guessed ids."),
    correction: t.text().describe("The person's explicit corrective feedback, at most 2000 characters. No secrets."),
    context: t.text().describe("Brief situation needed to interpret the correction, at most 1000 characters. No transcript archive."),
    sourceReference: t.text().optional().describe("Original source locator, at most 500 characters, if actually available. Omit rather than invent one."),
    guidance: t.text().describe("Useful taste or preference learned from this correction, at most 2000 characters."),
    appliesWhen: t.text().describe("Which decisions this helps and its limits, at most 500 characters. Remains within patchId."),
    basis: t.enum(["stated", "inferred"]).describe("stated only for a preference the person directly expressed; inferred for your interpretation of their feedback.")
  },
  result: t.object({ lessonId: t.text(), observationId: t.text(), revision: t.integer(), outcome: t.enum(["created", "already_recorded"]) }),
  errors,
  handler: async (ctx, args) => {
    authorize(ctx);
    text(args.eventKey, "eventKey", 200); text(args.patchId, "patchId", 100);
    text(args.correction, "correction", 2000); text(args.context, "context", 1000);
    text(args.guidance, "guidance", 2000); text(args.appliesWhen, "appliesWhen", 500);
    if (args.sourceReference !== undefined) text(args.sourceReference, "sourceReference", 500);
    noSecrets({ ...args, sourceReference: args.sourceReference ?? null });
    const prior = (await ctx.tables.observations.list({ index: "byEvent", eq: { eventKey: args.eventKey }, limit: 1 })).rows[0];
    if (prior !== undefined) {
      const lesson = await ctx.tables.lessons.get(prior.lessonId);
      if (lesson === null || prior.correction !== args.correction || prior.context !== args.context || prior.sourceReference !== (args.sourceReference ?? null) || lesson.patchId !== args.patchId || lesson.guidance !== args.guidance || lesson.appliesWhen !== args.appliesWhen || lesson.basis !== args.basis)
        throw new HandlerError("source_conflict");
      return { lessonId: lesson.id, observationId: prior.id, revision: lesson.revision, outcome: "already_recorded" as const };
    }
    const recordedBy = ctx.viewer.user.id;
    const recordedVia = ctx.agent?.name ?? null;
    const lesson = await ctx.tables.lessons.insert({ patchId: args.patchId, guidance: args.guidance, appliesWhen: args.appliesWhen, basis: args.basis, revision: 1, recordedBy, recordedVia });
    const observation = await ctx.tables.observations.insert({ lessonId: lesson.id, eventKey: args.eventKey, correction: args.correction, context: args.context, sourceReference: args.sourceReference ?? null, recordedBy, recordedVia });
    return { lessonId: lesson.id, observationId: observation.id, revision: lesson.revision, outcome: "created" as const };
  }
});
`;

export const brainPage = `import { useState, useQuery } from "patchy/preact";
import { patchy } from "../patchy/_generated/client.js";

function Evidence({ id }: { id: string }) {
  const source = useQuery(patchy.server.brain.readSource, { observationId: id });
  if (source.error) return <p role="alert">Could not read the supporting correction.</p>;
  if (!source.data) return <p role="status">Loading correction…</p>;
  return <section><h3>Your correction</h3><blockquote>{source.data.correction}</blockquote>
    <p>{source.data.context}</p><p>Source: {source.data.sourceReference ?? "Manually captured; original source locator unavailable."}</p>
    <p>The original conversation remains at source. Its availability has not been checked.</p></section>;
}
function Detail({ id }: { id: string }) {
  const detail = useQuery(patchy.server.brain.inspect, { lessonId: id });
  if (detail.error) return <p role="alert">Could not read this lesson.</p>;
  if (!detail.data) return <p role="status">Loading lesson…</p>;
  const { lesson, observationIds } = detail.data;
  return <section aria-label="Lesson details"><h2>{lesson.guidance}</h2>
    <dl><dt>Applies when</dt><dd>{lesson.appliesWhen}</dd><dt>Patch</dt><dd>{lesson.patchId}</dd>
    <dt>Basis</dt><dd>{lesson.basis === "stated" ? "Directly stated" : "Agent interpretation"}</dd>
    <dt>Recorded by</dt><dd>{lesson.recordedBy}{lesson.recordedVia ? " via " + lesson.recordedVia : ""}</dd>
    <dt>Citation</dt><dd>{lesson.id} · revision {lesson.revision}</dd></dl>
    {observationIds.map(id => <Evidence key={id} id={id} />)}</section>;
}
export function App() {
  const [cursor, setCursor] = useState<string | undefined>();
  const [selected, setSelected] = useState<string | null>(null);
  const lessons = useQuery(patchy.server.brain.listLessons, cursor === undefined ? {} : { cursor });
  return <main><h1>Personal Brain</h1><p>Private to you and agents authorized as you.</p>
    <p>Personal lessons help your agent understand your preferences and taste. Current instructions and applicable company rules govern the work.</p>
    {lessons.error ? <p role="alert">Could not read your Brain. Try opening it again.</p>
      : !lessons.data ? <p role="status">Loading your Brain…</p>
      : <><p role="status">{lessons.data.lessons.length === 0 ? (cursor === undefined ? "No knowledge retained yet." : "No more lessons on this page.") : "Your personal lessons"}</p>
        <ul>{lessons.data.lessons.map(lesson => <li key={lesson.id}><button type="button" onClick={() => setSelected(lesson.id)}>{lesson.guidance}</button> · {lesson.basis === "stated" ? "Directly stated" : "Agent interpretation"}</li>)}</ul>
        {lessons.data.cursor && <button type="button" onClick={() => setCursor(lessons.data!.cursor!)}>More lessons</button>}
        {cursor !== undefined && <button type="button" onClick={() => setCursor(undefined)}>First page</button>}</>}
    {selected && <><button type="button" onClick={() => setSelected(null)}>Close lesson</button><Detail key={selected} id={selected} /></>}
    <p>History import, automatic background learning, and editing or forgetting lessons are not available in this version.</p>
  </main>;
}
`;
