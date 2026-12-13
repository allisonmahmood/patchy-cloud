import { query, mutation, t } from "../patchy/_generated/server.js";
import { errors, load, save, refuse, line, opaque } from "../helpers/memory.js";
const id = t
  .text()
  .describe(
    "Opaque SHA-256 lesson id; keep stable across retries and corrections.",
  );
const epoch = t
  .integer()
  .describe(
    "Current status epoch, captured BEFORE preparing this update. Never refresh it to replay a rejected stale update.",
  );
const base = t
  .integer()
  .describe(
    "Current lesson revision; 0 creates, a positive revision corrects. Read before editing.",
  );
export const status = query({
  description:
    "Private, body-free memory health and write fence. Read before preparing new learning. This is a throwaway one-person prototype.",
  args: {},
  result: t.json(),
  errors,
  handler: async (ctx) => {
    const { state: s } = await load(ctx);
    return {
      prototype: true,
      epoch: s.epoch,
      lessons: s.lessons.length,
      revisions: s.lessons.reduce((n, l) => n + l.revisions.length, 0),
      suppressedSources: s.suppressedSources.length,
      forgottenIds: s.forgottenIds.length,
      lastSuccessfulUpdate: s.updatedAt,
    };
  },
});
export const recall = query({
  description:
    "Private briefing/search: current scoped lessons, stated guidance versus tentative inference or context, with evidence and authors. Literal case-insensitive substring search; page until nextOffset is null. No cached/shared index.",
  args: {
    search: t
      .text()
      .describe(
        "Text to match in current understanding, scope or evidence; empty briefs all.",
      ),
    offset: t.integer().describe("Start at 0, then nextOffset."),
  },
  result: t.json(),
  errors,
  handler: async (ctx, a) => {
    const { state: s } = await load(ctx);
    if (a.offset < 0) refuse("invalid_input", "offset must be nonnegative.");
    const q = a.search.toLowerCase();
    const found = s.lessons
      .map((l) => ({ id: l.id, ...l.revisions[l.revisions.length - 1]! }))
      .filter((l) => JSON.stringify(l).toLowerCase().includes(q));
    return {
      epoch: s.epoch,
      total: found.length,
      lessons: found.slice(a.offset, a.offset + 3),
      nextOffset: a.offset + 3 < found.length ? a.offset + 3 : null,
    };
  },
});
export const inspect = query({
  description:
    "Read private lesson history, three revisions per page with evidence and trusted attribution. Continue with nextOffset until null. Missing or forgotten ids reveal no history.",
  args: { id, offset: t.integer().optional().describe("History offset; omit or use 0, then nextOffset.") },
  result: t.json(),
  errors,
  handler: async (ctx, a) => {
    const { state: s } = await load(ctx);
    const lesson = s.lessons.find((l) => l.id === a.id);
    if (!lesson)
      refuse("not_found", "No retained lesson. Use recall for current memory.");
    const offset = a.offset ?? 0;
    if (offset < 0) refuse("invalid_input", "offset must be nonnegative.");
    return { epoch: s.epoch, lesson: { id: lesson.id, currentRevision: lesson.revisions.length, revisions: lesson.revisions.slice(offset, offset + 3) }, nextOffset: offset + 3 < lesson.revisions.length ? offset + 3 : null };
  },
});
export const remember = mutation({
  description:
    "Record or correct a scoped lesson atomically. Corrections retain revisions (max 10). Supply ALL known evidence and derivedFrom parents, including when paraphrasing. No secrets. Body-free receipt. Suppressed evidence is permanently refused; stale epoch/base requires discarding the prepared update and rereading current memory.",
  args: {
    id,
    epoch,
    base,
    body: t
      .text()
      .describe("Current understanding, up to 2000 characters; no secrets."),
    scope: t
      .text()
      .describe(
        "Applicability, e.g. personal communication, project:X, company rule or temporary context; max 300 characters.",
      ),
    status: t
      .enum(["stated", "inferred", "context"])
      .describe(
        "stated: explicit user guidance; inferred: tentative agent interpretation; context: fact/temporary constraint.",
      ),
    evidence: t
      .array(
        t.object({
          sourceId: t.text(),
          reference: t.text(),
          observation: t.text(),
        }),
      )
      .describe(
        "1–8 observations: stable SHA-256(namespace + conversation id + authored event id), source reference (max 500), and retained support (max 1000). No transcript archive. Same event id across edits/reimports; never hash changing prose.",
      ),
    derivedFrom: t
      .array(t.text())
      .describe(
        "All parent lesson ids when consolidating/deriving. Empty for independent evidence. Forgotten parents are refused.",
      ),
  },
  result: t.json(),
  errors,
  handler: async (ctx, a) => {
    const { row, state: s } = await load(ctx);
    opaque(a.id);
    if (a.epoch !== s.epoch)
      refuse(
        "stale_write",
        "Forget fence changed. Discard this prepared update and analyze current memory anew.",
      );
    if (s.forgottenIds.includes(a.id))
      refuse(
        "suppressed",
        "This lesson was forgotten. Do not recreate it under another id.",
      );
    const existing = s.lessons.find((l) => l.id === a.id);
    if (a.base !== (existing?.revisions.length ?? 0))
      refuse(
        "stale_write",
        "Revision changed. Reread with inspect before preparing a correction.",
      );
    line(a.body, 2000);
    line(a.scope, 300);
    if (
      a.evidence.length < 1 ||
      a.evidence.length > 8 ||
      a.derivedFrom.length > 10
    )
      refuse(
        "invalid_input",
        "Provide 1–8 evidence items and at most 10 parents.",
      );
    for (const e of a.evidence) {
      opaque(e.sourceId);
      line(e.reference, 500);
      line(e.observation, 1000);
      if (s.suppressedSources.includes(e.sourceId))
        refuse(
          "suppressed",
          "Evidence was explicitly forgotten. Skip this evidence permanently.",
        );
    }
    for (const parent of a.derivedFrom) {
      if (parent === a.id || !s.lessons.some((l) => l.id === parent))
        refuse(
          "suppressed",
          "A parent is missing, forgotten or self-referential. Do not recreate its understanding.",
        );
    }
    if (
      (existing?.revisions.length ?? 0) >= 10 ||
      (!existing && s.lessons.length >= 30)
    )
      refuse(
        "prototype_full",
        "Prototype permits 30 lessons and 10 revisions each. Forget unwanted lessons before adding more.",
      );
    const revision = {
      revision: a.base + 1,
      body: a.body,
      scope: a.scope,
      status: a.status,
      evidence: a.evidence.map((e) => ({ ...e })),
      derivedFrom: [...a.derivedFrom],
      who: ctx.viewer.user.id,
      via: ctx.agent?.name ?? "page",
      at: new Date().toISOString(),
    };
    if (existing) existing.revisions.push(revision);
    else s.lessons.push({ id: a.id, revisions: [revision] });
    await save(ctx, row, s);
    return { id: a.id, revision: revision.revision, epoch: s.epoch };
  },
});
export const forget = mutation({
  description:
    "Actually remove a lesson, ALL revisions/evidence, and the transitive closure of lessons sharing its evidence or deriving from it (including historical dependencies). Broader deletion favors forgetting. Stores only opaque source/lesson suppression ids. Increments the global write fence. Original transcripts remain untouched. Cannot undo.",
  args: { id, epoch },
  result: t.json(),
  errors,
  handler: async (ctx, a) => {
    const { row, state: s } = await load(ctx);
    opaque(a.id);
    if (a.epoch !== s.epoch)
      refuse(
        "stale_write",
        "Read status and reconsider the forget against current state.",
      );
    if (!s.lessons.some((l) => l.id === a.id))
      refuse("not_found", "No retained lesson to forget.");
    const ids = new Set([a.id]);
    const sources = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const l of s.lessons) {
        const related =
          ids.has(l.id) ||
          l.revisions.some(
            (r) =>
              r.evidence.some((e) => sources.has(e.sourceId)) ||
              r.derivedFrom.some((p) => ids.has(p)),
          );
        if (related) {
          if (!ids.has(l.id)) {
            ids.add(l.id);
            changed = true;
          }
          for (const r of l.revisions)
            for (const e of r.evidence)
              if (!sources.has(e.sourceId)) {
                sources.add(e.sourceId);
                changed = true;
              }
        }
      }
    }
    s.lessons = s.lessons.filter((l) => !ids.has(l.id));
    s.forgottenIds = [...new Set([...s.forgottenIds, ...ids])];
    s.suppressedSources = [...new Set([...s.suppressedSources, ...sources])];
    s.epoch++;
    await save(ctx, row, s);
    return {
      forgotten: ids.size,
      suppressedSources: sources.size,
      epoch: s.epoch,
      originalSources: "untouched",
    };
  },
});
