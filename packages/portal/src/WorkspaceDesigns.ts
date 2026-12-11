/** Immutable personal proposals and one revision-protected saved head in the platform DB. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import {
  WorkspaceProposeRequest,
  WorkspaceDesignIssue,
  WorkspaceProposal,
  WorkspaceRevision,
  readWorkspaceDesign,
  type WorkspaceContext
} from "@patchy/api/workspace";
import { validateWorkspaceDesign, workspaceDesignSchema } from "@patchy/api/workspace-design";
import { canonicalArgs } from "@patchy/api/canonical-args";
import { Cryptography, places } from "@patchy/core";

export class WorkspaceAccessDenied extends Schema.TaggedError<WorkspaceAccessDenied>()(
  "WorkspaceAccessDenied",
  { companyId: Schema.String, userId: Schema.String }
) {
  override get message() {
    return "This workspace is unavailable for the current account.";
  }
}
export class WorkspaceProposalNotFound extends Schema.TaggedError<WorkspaceProposalNotFound>()(
  "WorkspaceProposalNotFound",
  { proposalId: Schema.String }
) {
  override get message() {
    return "This workspace proposal is unavailable for the current account.";
  }
}
export class WorkspaceInvalidDesign extends Schema.TaggedError<WorkspaceInvalidDesign>()(
  "WorkspaceInvalidDesign",
  { issues: Schema.optionalKey(Schema.Array(WorkspaceDesignIssue)) }
) {
  override get message() {
    return `${this.issues?.map((issue) => `${issue.path}: ${issue.message}`).join(" ") ?? "The design is incompatible."} Read workspace context for the supported interface, then submit a complete revised proposal.`;
  }
}
export class WorkspaceInvalidRequest extends Schema.TaggedError<WorkspaceInvalidRequest>()(
  "WorkspaceInvalidRequest",
  {}
) {
  override get message() {
    return "Provide a bounded requestId, a safe nonnegative baseRevision and a JSON design.";
  }
}
export class WorkspaceStaleRevision extends Schema.TaggedError<WorkspaceStaleRevision>()(
  "WorkspaceStaleRevision",
  { expectedRevision: WorkspaceRevision, actualRevision: WorkspaceRevision }
) {
  override get message() {
    return `The saved workspace is revision ${this.actualRevision}; this change expected revision ${this.expectedRevision}. Read current context and submit a new proposal.`;
  }
}
export class WorkspaceRequestConflict extends Schema.TaggedError<WorkspaceRequestConflict>()(
  "WorkspaceRequestConflict",
  {}
) {
  override get message() {
    return "This requestId already names a different proposal. Use a new requestId for a revision.";
  }
}
export class WorkspaceProposalClosed extends Schema.TaggedError<WorkspaceProposalClosed>()(
  "WorkspaceProposalClosed",
  { proposalId: Schema.String, status: Schema.Literals(["applied", "discarded"]) }
) {
  override get message() {
    return `This proposal was already ${this.status}.`;
  }
}
export class WorkspaceRevisionExhausted extends Schema.TaggedError<WorkspaceRevisionExhausted>()(
  "WorkspaceRevisionExhausted",
  {}
) {
  override get message() {
    return "This workspace has reached its revision limit.";
  }
}

export interface Actor {
  readonly companyId: string;
  readonly userId: string;
}
const Actor = Schema.Struct({ companyId: Schema.String, userId: Schema.String });
const ProposalRef = Schema.Struct({ ...Actor.fields, proposalId: Schema.String });
const RequestRef = Schema.Struct({ ...Actor.fields, requestId: Schema.String });
const HeadRow = Schema.Struct({ revision: WorkspaceRevision, design: Schema.Unknown });
const SnapshotRow = Schema.Struct({
  ...HeadRow.fields,
  proposalId: Schema.NullOr(Schema.String),
  baseRevision: Schema.NullOr(WorkspaceRevision),
  proposalDesign: Schema.Unknown,
  status: Schema.NullOr(Schema.Literals(["open", "applied", "discarded"])),
  appliedRevision: Schema.NullOr(WorkspaceRevision)
});
const validRequest = Schema.is(WorkspaceProposeRequest);
const validJson = Schema.is(Schema.Json);
const validRevision = Schema.is(WorkspaceRevision);
const rowFailures = { SchemaError: Effect.die } as const;
export type WorkspaceFailure =
  | SqlError
  | WorkspaceAccessDenied
  | WorkspaceProposalNotFound
  | WorkspaceInvalidDesign
  | WorkspaceInvalidRequest
  | WorkspaceStaleRevision
  | WorkspaceRequestConflict
  | WorkspaceProposalClosed
  | WorkspaceRevisionExhausted;

export class WorkspaceDesigns extends Context.Service<
  WorkspaceDesigns,
  {
    readonly context: (
      actor: Actor,
      proposalId?: string
    ) => Effect.Effect<
      WorkspaceContext,
      SqlError | WorkspaceAccessDenied | WorkspaceProposalNotFound
    >;
    readonly propose: (
      actor: Actor,
      input: WorkspaceProposeRequest
    ) => Effect.Effect<
      WorkspaceProposal,
      | SqlError
      | WorkspaceAccessDenied
      | WorkspaceInvalidRequest
      | WorkspaceRequestConflict
      | WorkspaceInvalidDesign
      | WorkspaceStaleRevision
    >;
    readonly apply: (
      actor: Actor,
      proposalId: string
    ) => Effect.Effect<
      { readonly revision: number },
      | SqlError
      | WorkspaceAccessDenied
      | WorkspaceProposalNotFound
      | WorkspaceProposalClosed
      | WorkspaceInvalidDesign
      | WorkspaceStaleRevision
      | WorkspaceRevisionExhausted
    >;
    readonly discard: (
      actor: Actor,
      proposalId: string
    ) => Effect.Effect<
      { readonly revision: number },
      SqlError | WorkspaceAccessDenied | WorkspaceProposalNotFound | WorkspaceProposalClosed
    >;
    readonly restore: (
      actor: Actor,
      expectedRevision: number
    ) => Effect.Effect<
      { readonly revision: number },
      | SqlError
      | WorkspaceAccessDenied
      | WorkspaceInvalidRequest
      | WorkspaceStaleRevision
      | WorkspaceRevisionExhausted
    >;
  }
>()("@patchy/portal/WorkspaceDesigns") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Cryptography.Cryptography;
  const member = SqlSchema.findOneOption({
    Request: Actor,
    Result: Schema.Struct({ id: Schema.String, active: Schema.Boolean }),
    // Lock a stable existing row before initializing a missing saved head. This also serializes
    // against deactivation and account ending, whose writes take the same user lock.
    execute: ({ companyId, userId }) => sql`
      SELECT id, deactivated_at IS NULL AS active FROM users
      WHERE id = ${userId} AND company_id = ${companyId} FOR UPDATE`
  });
  const head = SqlSchema.findOne({
    Request: Actor,
    Result: HeadRow,
    execute: ({ companyId, userId }) => sql`
      SELECT revision::float8 AS revision, design FROM workspace_designs
      WHERE company_id = ${companyId} AND user_id = ${userId} FOR UPDATE`
  });
  const proposal = SqlSchema.findOneOption({
    Request: ProposalRef,
    Result: WorkspaceProposal,
    execute: ({ companyId, userId, proposalId }) => sql`
      SELECT id, base_revision::float8 AS "baseRevision", design, status,
        applied_revision::float8 AS "appliedRevision" FROM workspace_proposals
      WHERE id = ${proposalId} AND company_id = ${companyId} AND user_id = ${userId}
      FOR UPDATE`
  });
  const retried = SqlSchema.findOneOption({
    Request: RequestRef,
    Result: WorkspaceProposal,
    execute: ({ companyId, userId, requestId }) => sql`
      SELECT id, base_revision::float8 AS "baseRevision", design, status,
        applied_revision::float8 AS "appliedRevision" FROM workspace_proposals
      WHERE request_id = ${requestId} AND company_id = ${companyId} AND user_id = ${userId}
      FOR UPDATE`
  });
  const snapshot = SqlSchema.findOneOption({
    Request: Schema.Struct({ ...Actor.fields, proposalId: Schema.NullOr(Schema.String) }),
    Result: SnapshotRow,
    // One MVCC statement reads head and proposal together, with current membership. Raw JSON
    // deliberately survives a newer/older semantic contract for diagnosis and agent repair.
    execute: ({ companyId, userId, proposalId }) => sql`
      SELECT COALESCE(d.revision, 0)::float8 AS revision, d.design,
        p.id AS "proposalId", p.base_revision::float8 AS "baseRevision",
        p.design AS "proposalDesign", p.status, p.applied_revision::float8 AS "appliedRevision"
      FROM users u LEFT JOIN workspace_designs d ON d.company_id = u.company_id AND d.user_id = u.id
      LEFT JOIN workspace_proposals p ON p.company_id = u.company_id AND p.user_id = u.id AND p.id = ${proposalId}
      WHERE u.id = ${userId} AND u.company_id = ${companyId} AND u.deactivated_at IS NULL`
  });
  const lockedHead = Effect.fn("WorkspaceDesigns.lockedHead")(function* (actor: Actor) {
    const user = yield* member(actor).pipe(Effect.catchTags(rowFailures));
    if (Option.isNone(user) || !user.value.active) return yield* new WorkspaceAccessDenied(actor);
    yield* sql`INSERT INTO workspace_designs (company_id, user_id) VALUES (${actor.companyId}, ${actor.userId}) ON CONFLICT DO NOTHING`;
    return yield* head(actor).pipe(
      Effect.catchTags({ ...rowFailures, NoSuchElementError: Effect.die })
    );
  });
  const ownedProposal = Effect.fn("WorkspaceDesigns.ownedProposal")(function* (
    actor: Actor,
    proposalId: string
  ) {
    const found = yield* proposal({ ...actor, proposalId }).pipe(Effect.catchTags(rowFailures));
    if (Option.isNone(found)) return yield* new WorkspaceProposalNotFound({ proposalId });
    return found.value;
  });
  const nextRevision = Effect.fn("WorkspaceDesigns.nextRevision")(function* (revision: number) {
    if (revision === Number.MAX_SAFE_INTEGER) return yield* new WorkspaceRevisionExhausted();
    return revision + 1;
  });
  const context = Effect.fn("WorkspaceDesigns.context")(function* (
    actor: Actor,
    proposalId?: string
  ) {
    const found = yield* snapshot({ ...actor, proposalId: proposalId ?? null }).pipe(
      Effect.catchTags(rowFailures)
    );
    if (Option.isNone(found)) return yield* new WorkspaceAccessDenied(actor);
    const row = found.value;
    if (proposalId !== undefined && row.proposalId === null)
      return yield* new WorkspaceProposalNotFound({ proposalId });
    const selected: WorkspaceProposal | null =
      row.proposalId === null || row.baseRevision === null || row.status === null
        ? null
        : {
            id: row.proposalId,
            baseRevision: row.baseRevision,
            design: row.proposalDesign,
            status: row.status,
            appliedRevision: row.appliedRevision
          };
    const problems: WorkspaceContext["problems"][number][] = [];
    if (row.design !== null && readWorkspaceDesign(row.design) === undefined)
      problems.push({
        source: "saved",
        message:
          "The saved design is incompatible. Standard controls are shown; its bytes and revision are preserved. Revise from this context or explicitly Restore standard."
      });
    if (selected !== null && readWorkspaceDesign(selected.design) === undefined)
      problems.push({
        source: "proposal",
        message:
          "This proposal is incompatible and cannot Apply. Submit a revised proposal using the supported interface."
      });
    if (selected?.status === "open" && selected.baseRevision !== row.revision)
      problems.push({
        source: "proposal",
        message: `This proposal expects revision ${selected.baseRevision}; the saved workspace is revision ${row.revision}. Submit a new proposal against the current revision.`
      });
    return {
      saved: { revision: row.revision, design: row.design },
      proposal: selected,
      interface: {
        version: 1 as const,
        schema: workspaceDesignSchema,
        destinations: places.map(({ section, label }) => ({ id: section, label }))
      },
      problems
    };
  });
  const propose = Effect.fn("WorkspaceDesigns.propose")(function* (
    actor: Actor,
    input: WorkspaceProposeRequest
  ) {
    if (!validRequest(input) || !validJson(input.design))
      return yield* new WorkspaceInvalidRequest();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* lockedHead(actor);
        const existing = yield* retried({ ...actor, requestId: input.requestId }).pipe(
          Effect.catchTags(rowFailures)
        );
        // Retry identity precedes compatibility and revision checks: a committed immutable proposal
        // remains the response even after Apply, Restore or a maintained-interface update.
        if (Option.isSome(existing)) {
          if (
            existing.value.baseRevision !== input.baseRevision ||
            canonicalArgs(existing.value.design) !== canonicalArgs(input.design)
          )
            return yield* new WorkspaceRequestConflict();
          return existing.value;
        }
        const checked = validateWorkspaceDesign(input.design);
        if (checked.kind === "invalid")
          return yield* new WorkspaceInvalidDesign({ issues: checked.issues });
        const design = checked.design;
        if (saved.revision !== input.baseRevision)
          return yield* new WorkspaceStaleRevision({
            expectedRevision: input.baseRevision,
            actualRevision: saved.revision
          });
        const id = yield* crypto.internalId("wsp");
        yield* sql`INSERT INTO workspace_proposals (id, company_id, user_id, request_id, base_revision, design)
        VALUES (${id}, ${actor.companyId}, ${actor.userId}, ${input.requestId}, ${input.baseRevision}, ${canonicalArgs(design)}::jsonb)`;
        return {
          id,
          baseRevision: input.baseRevision,
          design,
          status: "open" as const,
          appliedRevision: null
        };
      })
    );
  });
  const apply = Effect.fn("WorkspaceDesigns.apply")(function* (actor: Actor, proposalId: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* lockedHead(actor);
        const selected = yield* ownedProposal(actor, proposalId);
        if (selected.status === "applied" && selected.appliedRevision !== null)
          return { revision: selected.appliedRevision };
        if (selected.status === "discarded")
          return yield* new WorkspaceProposalClosed({ proposalId, status: selected.status });
        const checked = validateWorkspaceDesign(selected.design);
        if (checked.kind === "invalid")
          return yield* new WorkspaceInvalidDesign({ issues: checked.issues });
        if (selected.baseRevision !== saved.revision)
          return yield* new WorkspaceStaleRevision({
            expectedRevision: selected.baseRevision,
            actualRevision: saved.revision
          });
        const revision = yield* nextRevision(saved.revision);
        yield* sql`UPDATE workspace_designs SET revision = ${revision}, design = ${canonicalArgs(selected.design)}::jsonb
        WHERE company_id = ${actor.companyId} AND user_id = ${actor.userId}`;
        yield* sql`UPDATE workspace_proposals SET status = 'applied', applied_revision = ${revision} WHERE id = ${proposalId}`;
        return { revision };
      })
    );
  });
  const discard = Effect.fn("WorkspaceDesigns.discard")(function* (
    actor: Actor,
    proposalId: string
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* lockedHead(actor);
        const selected = yield* ownedProposal(actor, proposalId);
        if (selected.status === "applied")
          return yield* new WorkspaceProposalClosed({ proposalId, status: selected.status });
        if (selected.status === "open")
          yield* sql`UPDATE workspace_proposals SET status = 'discarded' WHERE id = ${proposalId}`;
        return { revision: saved.revision };
      })
    );
  });
  const restore = Effect.fn("WorkspaceDesigns.restore")(function* (
    actor: Actor,
    expectedRevision: number
  ) {
    if (!validRevision(expectedRevision)) return yield* new WorkspaceInvalidRequest();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* lockedHead(actor);
        if (expectedRevision !== saved.revision)
          return yield* new WorkspaceStaleRevision({
            expectedRevision,
            actualRevision: saved.revision
          });
        const revision = yield* nextRevision(saved.revision);
        yield* sql`UPDATE workspace_designs SET revision = ${revision}, design = NULL WHERE company_id = ${actor.companyId} AND user_id = ${actor.userId}`;
        return { revision };
      })
    );
  });
  return WorkspaceDesigns.of({ context, propose, apply, discard, restore });
});
export const layer = Layer.effect(WorkspaceDesigns, make);
