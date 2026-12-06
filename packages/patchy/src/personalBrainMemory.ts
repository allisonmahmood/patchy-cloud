import { Secrets } from "@patchy/core";
import { CODEX_EVENT_KEY_PATTERN, EVENT_IDENTITY_DOMAIN } from "./personalBrainIdentity.js";

/** Maintained company code emitted into the Brain, using Patchy's existing credential shapes. */
export const brainHelpers = (owner: {
  userId: string;
  companyId: string;
}) => String.raw`import type { Id } from "patchy/config";
import { HandlerError, t, type QueryContext, type MutationContext } from "../patchy/_generated/server.js";

export const errors = ["invalid_input", "not_found", "contains_secret", "source_conflict", "private_memory", "stale_write", "revision_changed", "source_forgotten", "recovery_required", "identity_unresolved"] as const;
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
export async function control(ctx: ReadContext) {
  const row = (await ctx.tables.controls.list({ index: "byName", eq: { name: "memory" }, limit: 1 })).rows[0];
  return { row, writeFence: row?.writeFence ?? "initial" };
}
export async function unresolvedSuppression(ctx: ReadContext) {
  return (await ctx.tables.events.list({ index: "byState", eq: { state: "manual_forgotten" }, limit: 1 })).rows.length > 0;
}
const nativeEventPattern = new RegExp(${JSON.stringify(CODEX_EVENT_KEY_PATTERN)}, "i");
const nativeEvent = (key: string) => nativeEventPattern.test(key);
export async function status(ctx: ReadContext) {
  authorize(ctx);
  return { empty: (await ctx.tables.lessons.list({ limit: 1 })).rows.length === 0, writeFence: (await control(ctx)).writeFence, historyImport: true, unresolvedHistorySuppression: await unresolvedSuppression(ctx) };
}
export async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}
export const eventHash = (eventKey: string) => digest(JSON.stringify([${JSON.stringify(EVENT_IDENTITY_DOMAIN)}, eventKey]));
export async function checkFence(ctx: MutationContext, expectedFence: string) {
  text(expectedFence, "expectedFence", 100);
  const current = await control(ctx);
  if (current.writeFence !== expectedFence) throw new HandlerError("stale_write");
  return current.row ?? await ctx.tables.controls.insert({ name: "memory", writeFence: "initial" });
}
export async function advanceFence(ctx: MutationContext, row: Awaited<ReturnType<typeof checkFence>>) {
  await ctx.tables.controls.update(row.id, { writeFence: crypto.randomUUID() });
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
  return { lesson, observationIds: observations.rows.map(row => row.id), writeFence: (await control(ctx)).writeFence };
}
export async function readSource(ctx: QueryContext, observationId: string) {
  authorize(ctx);
  text(observationId, "observationId", 100);
  const observation = await ctx.tables.observations.get(observationId as Id<"observations">);
  if (observation === null || await ctx.tables.lessons.get(observation.lessonId) === null)
    throw new HandlerError("not_found");
  return observation;
}
type Capture = {
  eventKey: string; aliases?: readonly string[]; sourceHash?: string; historyImport?: boolean; patchId: string; correction: string; context: string; sourceReference?: string;
  guidance: string; appliesWhen: string; basis: "stated" | "inferred"; expectedFence: string;
};
type Edit = {
  lessonId: string; expectedRevision: number; expectedFence: string;
  guidance: string; appliesWhen: string; basis: "stated" | "inferred";
};
type Forget = { lessonId: string; expectedRevision: number; expectedFence: string };
type EventIdentity = { eventKey: string; aliases?: readonly string[]; sourceHash?: string };
async function identityHashes(args: EventIdentity) {
  const keys = [...new Set([args.eventKey, ...(args.aliases ?? [])])];
  if (keys.length > 32) throw new HandlerError("invalid_input");
  for (const key of keys) { text(key, "eventKey", 200); noSecrets({ eventKey: key }); }
  if (args.sourceHash !== undefined && !/^[a-f0-9]{64}$/.test(args.sourceHash)) throw new HandlerError("invalid_input");
  return Promise.all(keys.map(eventHash));
}
async function matchingEvents(ctx: ReadContext, hashes: string[]) {
  const found = [];
  for (const keyHash of hashes) {
    const row = (await ctx.tables.events.list({ index: "byEvent", eq: { keyHash }, limit: 1 })).rows[0];
    if (row !== undefined) found.push(row);
  }
  return found;
}
export async function resolveEvent(ctx: MutationContext, args: EventIdentity & { expectedFence: string }) {
  authorize(ctx);
  const hashes = await identityHashes(args);
  const fence = await checkFence(ctx, args.expectedFence);
  const events = await matchingEvents(ctx, hashes);
  const active = events.filter(row => row.state === "active");
  const forgotten = events.filter(row => row.state === "forgotten" || row.state === "manual_forgotten");
  if (events.length !== active.length + forgotten.length || (active.length && forgotten.length) || new Set(active.map(row => row.lessonId)).size > 1)
    throw new HandlerError("source_conflict");
  if (forgotten.length) {
    let changed = false;
    const state = [args.eventKey, ...(args.aliases ?? [])].some(nativeEvent) || forgotten.some(row => row.state === "forgotten") ? "forgotten" : "manual_forgotten";
    for (const row of forgotten) if (row.state !== state) { await ctx.tables.events.update(row.id, { state }); changed = true; }
    for (const keyHash of hashes) if (!events.some(row => row.keyHash === keyHash)) {
      await ctx.tables.events.insert({ keyHash, state }); changed = true;
    }
    if (changed) await advanceFence(ctx, fence);
    return { outcome: "forgotten" as const, lessonId: null, revision: null };
  }
  const prior = active[0];
  if (prior === undefined) return { outcome: "new" as const, lessonId: null, revision: null };
  if (prior.lessonId === null || prior.observationId === null) throw new HandlerError("recovery_required");
  const lesson = await ctx.tables.lessons.get(prior.lessonId);
  const observation = await ctx.tables.observations.get(prior.observationId);
  if (lesson === null || observation === null || active.some(row => row.observationId !== prior.observationId || row.captureHash !== prior.captureHash)) throw new HandlerError("recovery_required");
  if (args.sourceHash !== undefined && observation.sourceHash !== args.sourceHash) throw new HandlerError("source_conflict");
  let changed = false;
  const canonical = [args.eventKey, ...(args.aliases ?? [])].find(nativeEvent);
  if (canonical !== undefined && !nativeEvent(observation.eventKey)) {
    await ctx.tables.observations.update(observation.id, { eventKey: canonical }); changed = true;
  }
  for (const keyHash of hashes) if (!events.some(row => row.keyHash === keyHash)) {
    await ctx.tables.events.insert({ keyHash, state: "active", captureHash: prior.captureHash, lessonId: lesson.id, observationId: observation.id }); changed = true;
  }
  if (changed) {
    if (lesson.revision >= 2147483647) throw new HandlerError("invalid_input");
    await ctx.tables.lessons.update(lesson.id, { revision: lesson.revision + 1 });
    await advanceFence(ctx, fence);
  }
  return { outcome: "active" as const, lessonId: lesson.id, revision: lesson.revision + (changed ? 1 : 0) };
}
export async function remember(ctx: MutationContext, args: Capture) {
  authorize(ctx);
  text(args.eventKey, "eventKey", 200); text(args.patchId, "patchId", 100);
  text(args.correction, "correction", 2000); text(args.context, "context", 1000);
  text(args.guidance, "guidance", 2000); text(args.appliesWhen, "appliesWhen", 500);
  if (args.sourceReference !== undefined) text(args.sourceReference, "sourceReference", 500);
  const { aliases: _aliases, historyImport: _historyImport, ...fields } = args;
  noSecrets({ ...fields, sourceHash: args.sourceHash ?? null, sourceReference: args.sourceReference ?? null });
  await checkFence(ctx, args.expectedFence);
  if (args.historyImport && await unresolvedSuppression(ctx)) throw new HandlerError("identity_unresolved");
  const hashes = await identityHashes(args);
  const captureHash = await digest(JSON.stringify(["personal-brain:capture:1", args.patchId, args.correction, args.context, args.sourceReference ?? null, args.guidance, args.appliesWhen, args.basis, ...(args.sourceHash === undefined ? [] : [args.sourceHash])]));
  const matches = await matchingEvents(ctx, hashes);
  const prior = matches[0];
  if (matches.some(row => (row.state === "forgotten" || row.state === "manual_forgotten"))) throw new HandlerError("source_forgotten");
  if (matches.some(row => row.lessonId !== prior?.lessonId)) throw new HandlerError("source_conflict");
  if (prior !== undefined) {
    if (prior.state === "forgotten") throw new HandlerError("source_forgotten");
    if (prior.state !== "active" || prior.lessonId === null || prior.observationId === null)
      throw new HandlerError("recovery_required");
    if (prior.captureHash !== captureHash || matches.length !== hashes.length) throw new HandlerError("source_conflict");
    const lesson = await ctx.tables.lessons.get(prior.lessonId);
    if (lesson === null) throw new HandlerError("recovery_required");
    return { lessonId: lesson.id, observationId: prior.observationId, revision: lesson.revision, outcome: "already_recorded" as const };
  }
  const recordedBy = ctx.viewer.user.id;
  const recordedVia = ctx.agent?.name ?? null;
  const lesson = await ctx.tables.lessons.insert({ patchId: args.patchId, guidance: args.guidance, appliesWhen: args.appliesWhen, basis: args.basis, revision: 1, recordedBy, recordedVia });
  const observation = await ctx.tables.observations.insert({ lessonId: lesson.id, eventKey: [args.eventKey, ...(args.aliases ?? [])].find(nativeEvent) ?? args.eventKey, correction: args.correction, context: args.context, sourceReference: args.sourceReference ?? null, sourceHash: args.sourceHash ?? null, recordedBy, recordedVia });
  for (const keyHash of hashes) await ctx.tables.events.insert({ keyHash, state: "active", captureHash, lessonId: lesson.id, observationId: observation.id });
  return { lessonId: lesson.id, observationId: observation.id, revision: lesson.revision, outcome: "created" as const };
}
export async function edit(ctx: MutationContext, args: Edit) {
  authorize(ctx);
  text(args.lessonId, "lessonId", 100);
  text(args.guidance, "guidance", 2000); text(args.appliesWhen, "appliesWhen", 500);
  noSecrets({ lessonId: args.lessonId, guidance: args.guidance, appliesWhen: args.appliesWhen, expectedFence: args.expectedFence });
  const fence = await checkFence(ctx, args.expectedFence);
  const lesson = await ctx.tables.lessons.get(args.lessonId as Id<"lessons">);
  if (lesson === null) throw new HandlerError("not_found");
  if (lesson.revision !== args.expectedRevision) throw new HandlerError("revision_changed");
  if (lesson.revision >= 2147483647) throw new HandlerError("invalid_input", { field: "revision" });
  const revision = lesson.revision + 1;
  await ctx.tables.lessons.update(lesson.id, {
    guidance: args.guidance, appliesWhen: args.appliesWhen, basis: args.basis, revision,
    recordedBy: ctx.viewer.user.id, recordedVia: ctx.agent?.name ?? null
  });
  await advanceFence(ctx, fence);
  return { lessonId: lesson.id, revision, outcome: "edited" as const };
}
export async function forget(ctx: MutationContext, args: Forget) {
  authorize(ctx);
  text(args.lessonId, "lessonId", 100);
  noSecrets({ lessonId: args.lessonId, expectedFence: args.expectedFence });
  const lesson = await ctx.tables.lessons.get(args.lessonId as Id<"lessons">);
  if (lesson === null) return { lessonId: args.lessonId, outcome: "already_absent" as const };
  const fence = await checkFence(ctx, args.expectedFence);
  if (lesson.revision !== args.expectedRevision) throw new HandlerError("revision_changed");
  const observations = (await ctx.tables.observations.list({ index: "lessonId", eq: { lessonId: lesson.id }, limit: 2 })).rows;
  if (observations.length !== 1) throw new HandlerError("recovery_required");
  const observation = observations[0]!;
  const keyHash = await eventHash(observation.eventKey);
  const event = (await ctx.tables.events.list({ index: "byEvent", eq: { keyHash }, limit: 1 })).rows[0];
  if (event === undefined || event.state !== "active" || event.lessonId !== lesson.id || event.observationId !== observation.id)
    throw new HandlerError("recovery_required");
  let cursor: string | undefined;
  do {
    const page = await ctx.tables.events.list({ index: "lessonId", eq: { lessonId: lesson.id }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const alias of page.rows) {
      if (alias.state !== "active" || alias.observationId !== observation.id || alias.captureHash !== event.captureHash) throw new HandlerError("recovery_required");
      await ctx.tables.events.update(alias.id, { state: nativeEvent(observation.eventKey) ? "forgotten" : "manual_forgotten", captureHash: null, lessonId: null, observationId: null });
    }
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);
  await ctx.tables.observations.delete(observation.id);
  await ctx.tables.lessons.delete(lesson.id);
  await advanceFence(ctx, fence);
  return { lessonId: lesson.id, outcome: "forgotten" as const };
}
`;

export const brainReads = `import { query, t } from "../patchy/_generated/server.js";
import * as brain from "../helpers/brain.js";

export const status = query({
  description: "Check whether your private Personal Brain has retained lessons. Does not return memory bodies.",
  args: {}, result: t.object({ empty: t.boolean(), writeFence: t.text(), historyImport: t.boolean(), unresolvedHistorySuppression: t.boolean() }), errors: brain.errors, handler: brain.status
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
  result: t.object({ lesson: brain.lessonResult, observationIds: t.array(t.text()), writeFence: t.text() }),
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

export const brainAgent = `import { mutation, query, t } from "../patchy/_generated/server.js";
import * as brain from "../helpers/brain.js";
export { brief, status, search, inspect, readSource } from "../server/brain.js";
export const importSources = query({
  description: "Owner-private source identity inspection for separately authorized history import. Lists only active event keys and original locators to reconcile known manual/native aliases. Forgotten locators cannot be recovered. Never print these in diagnostics.",
  args: { cursor: t.text().optional() },
  result: t.object({ observations: t.array(t.object({ eventKey: t.text(), sourceReference: t.nullable(t.text()) })), cursor: t.nullable(t.text()) }),
  errors: brain.errors,
  handler: async (ctx, args) => {
    brain.authorize(ctx);
    const page = await ctx.tables.observations.list({ limit: 100, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) });
    return { observations: page.rows.map(row => ({ eventKey: row.eventKey, sourceReference: row.sourceReference })), cursor: page.cursor };
  }
});

const guard = {
  lessonId: t.text().describe("Lesson id from inspect."),
  expectedRevision: t.integer().describe("The lesson revision you inspected and explained."),
  expectedFence: t.text().describe("Write fence returned by that inspect. Reread and reconsider after stale_write; do not merely substitute a new fence.")
};
export const resolveEvent = mutation({
  description: "Before authorized history analysis, reconcile only verified aliases of one source event. Active memory is preserved; forgotten identity propagates opaque suppression. Conflicting lessons or source revisions are refused. Adding an active alias changes its inspection revision and write fence. This is not semantic matching. Receipt is body-free.",
  args: {
    eventKey: t.text(), aliases: t.array(t.text()), sourceHash: t.text(), expectedFence: t.text()
  },
  result: t.object({ outcome: t.enum(["new", "active", "forgotten"]), lessonId: t.nullable(t.text()), revision: t.nullable(t.integer()) }),
  errors: brain.errors, handler: brain.resolveEvent
});
export const remember = mutation({
  description: "After an explicit correction during authorized patch work, record one scoped lesson about the person's preferences or taste with its supporting correction. Read status before preparing it and search first. Mark inferred interpretations as inferred. Never learn from your own suggestions or silence. One correction per call; reuse its stable eventKey across retries. Forgotten source events remain refused; a genuinely new correction may teach similar guidance. Identical capture returns the current receipt without overwriting owner edits. A refusal leaves the event unrecorded and must not stop unrelated work. Separately authorized bounded history import may use the same create-only contract. No consolidation. Receipt contains no memory bodies.",
  args: {
    expectedFence: t.text().describe("Write fence from status, read before preparing this capture."),
    eventKey: t.text().describe("Stable source event key, at most 200 characters. Use verified native event identity when available; otherwise mint one manual: key for this capture and reuse it. Never derive identity from changing prose or mint another key to bypass suppression."),
    historyImport: t.boolean().optional().describe("Required true for history imports; unresolved manual suppression refuses history writes while normal new corrections remain usable."),
    aliases: t.array(t.text()).optional().describe("Verified identities of this same event, at most 31. Resolve known aliases before preparing history capture."),
    sourceHash: t.text().optional().describe("SHA-256 of the original authored source content for detecting edited history. Never an event identity."),
    patchId: t.text().describe("Canonical id of the patch this lesson applies to. No names, paths or guessed ids."),
    correction: t.text().describe("The person's explicit correction, at most 2000 characters. No secrets."),
    context: t.text().describe("Brief situation needed to interpret the correction, at most 1000 characters. No transcript archive."),
    sourceReference: t.text().optional().describe("Original source locator, at most 500 characters, if actually available. Omit rather than invent."),
    guidance: t.text().describe("Taste or preference learned from the correction, at most 2000 characters."),
    appliesWhen: t.text().describe("Helpful decisions and limits, at most 500 characters. Remains within patchId."),
    basis: t.enum(["stated", "inferred"]).describe("stated only for a preference directly expressed; inferred for your interpretation.")
  },
  result: t.object({ lessonId: t.text(), observationId: t.text(), revision: t.integer(), outcome: t.enum(["created", "already_recorded"]) }),
  errors: brain.errors, handler: brain.remember
});
export const edit = mutation({
  description: "Under the owner's instruction, replace current lesson guidance or narrow applicability within its existing patch. Inspect first. No old lesson prose is archived; the original supporting correction remains inspectable. Forget instead to remove that evidence. Set stated/inferred basis truthfully. On stale_write or revision_changed, reread and reconsider the intended correction. Body-free receipt.",
  args: {
    ...guard,
    guidance: t.text().describe("Replacement current guidance, at most 2000 characters."),
    appliesWhen: t.text().describe("Replacement applicability, at most 500 characters, within the same patch scope."),
    basis: t.enum(["stated", "inferred"])
  },
  result: t.object({ lessonId: t.text(), revision: t.integer(), outcome: t.enum(["edited"]) }),
  errors: brain.errors, handler: brain.edit
});
export const forget = mutation({
  description: "Under the owner's instruction, remove one retained lesson and its supporting correction, context and source reference. Inspect first and explain that footprint before applying the authorized forget. This template has no prose history, embeddings or derived lessons. The original conversation stays untouched. The same identified event remains suppressed; a genuinely new correction can teach similar guidance. On stale_write or revision_changed, reread and explain the changed effect before retrying. Already absent is safe. Body-free receipt.",
  args: guard,
  result: t.object({ lessonId: t.text(), outcome: t.enum(["forgotten", "already_absent"]) }),
  errors: brain.errors, handler: brain.forget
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
    <p>Ask your agent to correct a lesson, narrow where it applies, or forget it. Correction keeps the supporting observation; forgetting removes it. Original conversations remain at source.</p>
    <p>History import and automatic background learning are not available in this version.</p>
  </main>;
}
`;
