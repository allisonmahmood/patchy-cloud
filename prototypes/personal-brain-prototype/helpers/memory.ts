import {
  HandlerError,
  type QueryContext,
  type MutationContext,
} from "../patchy/_generated/server.js";
export const errors = [
  "private_memory",
  "invalid_input",
  "stale_write",
  "suppressed",
  "not_found",
  "prototype_full",
] as const;
export function refuse(code: (typeof errors)[number], message: string): never {
  throw new HandlerError(code, { message });
}
export function authorize(ctx: QueryContext | MutationContext) {
  if (
    ctx.viewer.user.id !== "usr_529w6jretxgv39dls3cog5i2" ||
    ctx.viewer.company.id !== "cmp_j83l8i7bom6ibmtij1vq0zjv" ||
    ctx.viewer.guest
  )
    refuse(
      "private_memory",
      "This prototype belongs to Srikar. Connect an agent as Srikar; company membership or admin status grants no memory access.",
    );
}
export type Evidence = {
  sourceId: string;
  reference: string;
  observation: string;
};
export type Revision = {
  revision: number;
  body: string;
  scope: string;
  status: "stated" | "inferred" | "context";
  evidence: Evidence[];
  derivedFrom: string[];
  who: string;
  via: string;
  at: string;
};
export type Lesson = { id: string; revisions: Revision[] };
export type State = {
  epoch: number;
  lessons: Lesson[];
  suppressedSources: string[];
  forgottenIds: string[];
  updatedAt: string | null;
};
export async function load(ctx: QueryContext | MutationContext) {
  authorize(ctx);
  const row = (
    await ctx.tables.memory.list({
      index: "byKey",
      eq: { key: "personal" },
      limit: 1,
    })
  ).rows[0];
  const state: State = row
    ? (row.state as unknown as State)
    : {
        epoch: 0,
        lessons: [],
        suppressedSources: [],
        forgottenIds: [],
        updatedAt: null,
      };
  return { row, state };
}
export async function save(
  ctx: MutationContext,
  row: Awaited<ReturnType<typeof load>>["row"],
  state: State,
) {
  state.updatedAt = new Date().toISOString();
  if (JSON.stringify(state).length > 500000)
    refuse(
      "prototype_full",
      "Prototype aggregate is full; forget unwanted lessons or reduce retained evidence.",
    );
  // Mutation replay stores only our body-free result, never a second memory copy.
  const value = JSON.parse(JSON.stringify(state));
  if (row) await ctx.tables.memory.update(row.id, { state: value });
  else await ctx.tables.memory.insert({ key: "personal", state: value });
}
export function line(s: string, max: number) {
  if (!s.trim() || s.length > max)
    refuse(
      "invalid_input",
      `Provide nonempty text of at most ${max} characters.`,
    );
}
export function opaque(s: string) {
  if (!/^[a-f0-9]{64}$/.test(s))
    refuse(
      "invalid_input",
      "Use a stable lowercase SHA-256 opaque id, never prose or a transcript path.",
    );
}
