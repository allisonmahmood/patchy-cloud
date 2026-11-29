import {
  encodeRecent,
  mapWireRows,
  type IntegrationWire,
  type WireCodec,
  type RuntimeBodyLimitId
} from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { registry } from "@patchy/limits/registry";
import { Binding, Runtime } from "@patchy/runtime/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Access from "./Access.js";
import * as ConnectionStore from "./ConnectionStore.js";
import { viewerRecheck, type Target, type DevRead } from "./definition.js";

const isRemoved = Schema.is(Access.ConnectionRemoved);
const isPaused = Schema.is(Access.ConnectionPaused);
const isChanged = Schema.is(Access.ConnectionChanged);
export interface CallContext {
  readonly companyId: string;
  readonly patchId: string | null;
  readonly door: "published" | "dev";
  readonly revision?: number;
  readonly alias: string;
  readonly deadline: number;
}
export interface Recent {
  readonly parts: (args: unknown) => ReadonlyArray<string | null>;
  readonly rows: (value: unknown) => number | null;
  readonly sql?: (args: unknown) => string | undefined;
  readonly bytes?: (value: unknown) => number | null;
}
export interface Admitted<C, K> {
  readonly connection: C;
  readonly credentials: Effect.Effect<K, Runtime.RuntimeError>;
}
export interface Held<C, K, S> extends Admitted<C, K> {
  readonly session: S;
}
export interface PlanContext {
  readonly connectionId: string;
  readonly operation: string;
  readonly revision: number | undefined;
}
export interface Row<C, K, S, I, E, R, P = void> {
  readonly output: WireCodec;
  readonly tracksEffect?: true;
  readonly encode: (value: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  readonly plan?: (
    snapshot: ConnectionStore.Metadata,
    input: I,
    context: PlanContext
  ) => Effect.Effect<P, E, R>;
  readonly run: (
    held: Held<C, K, S>,
    input: I,
    context: CallContext,
    plan: P
  ) => Effect.Effect<unknown, E, R>;
  readonly failure: (error: E) => Runtime.RuntimeError;
  readonly recent: Recent;
}
export type Rows<W extends IntegrationWire, C, K, S, E, R, Snapshot, Plan = void> = {
  readonly [P in keyof W["operations"]]: Row<
    C,
    K,
    S,
    W["operations"][P]["input"]["Type"],
    E,
    R,
    Plan
  > &
    (W["operations"][P]["access"] extends "write"
      ? {
          readonly simulate: (
            snapshot: Snapshot,
            input: W["operations"][P]["input"]["Type"]
          ) => Effect.Effect<unknown, E, Cryptography.Cryptography>;
        }
      : { readonly simulate?: never });
};
export const read = <C, K, S, I, E, R, P = void>(
  row: Omit<Row<C, K, S, I, E, R, P>, "encode">
): Row<C, K, S, I, E, R, P> => {
  const encode = Schema.encodeUnknownEffect(row.output);
  return { ...row, encode };
};
export const write = <C, K, S, I, E, R, Snapshot, P = void>(
  row: Omit<Row<C, K, S, I, E, R, P>, "encode"> & {
    readonly simulate: (
      snapshot: Snapshot,
      input: I
    ) => Effect.Effect<unknown, E, Cryptography.Cryptography>;
  }
) => ({ ...read(row), simulate: row.simulate });

export interface Integration<
  W extends IntegrationWire,
  C extends ConnectionStore.Connection,
  K,
  S,
  E,
  R,
  HR,
  Snapshot,
  Plan = void
> {
  readonly wire: W;
  readonly operations: Rows<W, C, K, S, E, R, Snapshot, Plan>;
  readonly target: (display: C["display"]) => string;
  readonly place?: (display: C["display"]) => string;
  readonly writable?: (connection: C) => boolean;
  readonly parseCredentials: (
    secret: Redacted.Redacted<string>
  ) => Effect.Effect<K, Runtime.RuntimeError>;
  readonly hold: <A, E2, R2, DE>(
    first: C,
    deadline: number,
    admit: Effect.Effect<Admitted<C, K>, Runtime.RuntimeError | DE>,
    use: (held: Held<C, K, S>) => Effect.Effect<A, E2, R2>
  ) => Effect.Effect<A, E2 | DE | Runtime.RuntimeError, R2 | HR>;
}

/** What a request API gives `slotted`, built per call: its slots, and the sender a call holds. */
export interface Slot<C, K, S, HE> {
  readonly withSlot: (
    place: string,
    deadline: number
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | HE, R>;
  readonly session: (admitted: Admitted<C, K>, deadline: number) => S;
}

/**
 * A request API's `place` and `hold`, made from one `place`, so the slot a call waits for and the
 * check after the wait read the same key. Each call waits for its connection's slot, then is
 * admitted inside it. Spread both into the integration, or wrap `hold` and keep `place`.
 */
export const slotted = <
  C extends ConnectionStore.Connection,
  K,
  S,
  HE extends Runtime.RuntimeError,
  HR
>(
  place: (display: C["display"]) => string,
  slot: Effect.Effect<Slot<C, K, S, HE>, never, HR>
) => ({
  place,
  hold: <A, E, R, DE>(
    first: C,
    deadline: number,
    admit: Effect.Effect<Admitted<C, K>, Runtime.RuntimeError | DE>,
    use: (held: Held<C, K, S>) => Effect.Effect<A, E, R>
  ) =>
    Effect.flatMap(slot, ({ withSlot, session }) =>
      withSlot(
        place(first.display),
        deadline
      )(
        Effect.gen(function* () {
          const admitted = yield* admit;
          return yield* use({ ...admitted, session: session(admitted, deadline) });
        })
      )
    )
});

export const run = Effect.fn("Integrations.Call.run")(function* <
  W extends IntegrationWire,
  C extends ConnectionStore.Connection,
  K,
  S,
  E,
  R,
  HR,
  Snapshot,
  Plan,
  P extends keyof W["operations"] & string,
  DE
>(
  integration: Integration<W, C, K, S, E, R, HR, Snapshot, Plan>,
  op: P,
  target: Target<DE>,
  input: W["operations"][P]["input"]["Type"],
  context: CallContext
) {
  const store = yield* ConnectionStore.ConnectionStore;
  const fields = {
    label: integration.wire.label,
    alias: target.alias ?? target.connection.handle,
    door: context.door
  };
  const load = Effect.gen(function* () {
    const found = yield* store.get(target.companyId, target.connection.id).pipe(
      Effect.catchTags({
        ConnectionNotFound: () => Effect.fail(new Access.ConnectionRemoved(fields))
      }),
      Effect.mapError((error) =>
        isRemoved(error) ? error : new Runtime.SourceUnavailable({ cause: error })
      )
    );
    if (
      found.companyId !== target.companyId ||
      found.integration !== integration.wire.name ||
      found.mode !== "company" ||
      found.handle !== target.connection.handle
    )
      return yield* new Access.ConnectionRemoved(fields);
    return found as C;
  });
  const first = yield* load;
  if (first.status !== "connected") return yield* new Access.ConnectionPaused(fields);
  const row = integration.operations[op];
  let planned: Plan | undefined;
  if (row.plan !== undefined) {
    const revision = target.connection.revision ?? first.metadataRevision;
    // Snapshots outlive their connection, which `load` just found: a miss is a revision this
    // connection never had, not a removed connection.
    const snapshot = yield* store
      .snapshot(target.companyId, first.id, revision)
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "ConnectionNotFound"
            ? new Access.RevisionNotFound({ ...fields, revision })
            : new Runtime.SourceUnavailable({ cause })
        )
      );
    planned = yield* row
      .plan(snapshot, input, {
        connectionId: first.id,
        operation: integration.wire.operations[op]!.op,
        revision: target.connection.revision
      })
      .pipe(Effect.mapError(row.failure));
  }
  const began = yield* Clock.currentTimeMillis;
  let admitted = false;
  const admit = Effect.gen(function* () {
    if (!admitted && target.wait !== undefined)
      target.wait.milliseconds = (yield* Clock.currentTimeMillis) - began;
    admitted = true;
    yield* target.recheck;
    const current = yield* load;
    if (
      integration.target(current.display) !== integration.target(first.display) ||
      integration.place?.(current.display) !== integration.place?.(first.display)
    )
      return yield* new Access.ConnectionChanged(fields);
    if (current.status !== "connected") return yield* new Access.ConnectionPaused(fields);
    if (integration.wire.operations[op]!.access === "write" && !integration.writable?.(current))
      return yield* new Access.ReadOnlyConnection(fields);
    const credentials = yield* Effect.cached(
      Effect.suspend(() =>
        store.poolCredentials(
          target.companyId,
          {
            kind: integration.wire.name as Parameters<typeof store.poolCredentials>[1]["kind"],
            id: current.id,
            handle: current.handle,
            revision: current.metadataRevision
          } as Parameters<typeof store.poolCredentials>[1],
          current.credentialRevision
        )
      ).pipe(
        Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })),
        Effect.flatMap(integration.parseCredentials)
      )
    );
    return { connection: current, credentials };
  });
  return yield* integration
    .hold(first, target.deadline, admit, (held) =>
      row
        .run(
          held,
          input,
          { ...context, revision: target.connection.revision ?? first.metadataRevision },
          planned as Plan
        )
        .pipe(
          Effect.mapError(row.failure),
          Effect.flatMap((value) =>
            row
              .encode(value)
              .pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })))
          )
        )
    )
    .pipe(
      Effect.mapError((error) =>
        isRemoved(error)
          ? new Access.ConnectionRemoved(fields)
          : isPaused(error)
            ? new Access.ConnectionPaused(fields)
            : isChanged(error)
              ? new Access.ConnectionChanged(fields)
              : error
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          if (!admitted && target.wait !== undefined)
            target.wait.milliseconds = (yield* Clock.currentTimeMillis) - began;
        })
      )
    );
});

const declarationFor = (binding: Binding.Binding["Service"], alias: string, name: string) => {
  const declared = binding.manifest.uses[alias];
  return Object.hasOwn(binding.manifest.uses, alias) &&
    declared?.kind === name &&
    "id" in declared &&
    "handle" in declared
    ? declared
    : undefined;
};
export const publishedTarget = Effect.fn("Integrations.Call.publishedTarget")(function* (
  wire: IntegrationWire,
  args: { readonly connection: string },
  notDeclared: () => Runtime.RuntimeError
) {
  const binding = yield* Binding.Binding;
  const alias = (args as { readonly connection: string }).connection;
  const declaration = declarationFor(binding, alias, wire.name);
  if (declaration === undefined) return yield* Effect.fail(notDeclared());
  if (
    binding.scope === "public" ||
    binding.identity === null ||
    binding.principal === null ||
    binding.identity.company.id !== binding.companyId ||
    binding.identity.user.id !== binding.principal.userId
  )
    return yield* new Runtime.AccessDenied({});
  const store = yield* ConnectionStore.ConnectionStore;
  const fields = { label: wire.label, alias, door: "published" as const };
  const owner = store.ownerCanUse(binding.companyId, binding.patchId, declaration.id).pipe(
    Effect.catchTags({
      ConnectionNotFound: () => Effect.fail(new Access.ConnectionRemoved(fields)),
      ConnectionStorageFailed: (cause) => Effect.fail(new Runtime.SourceUnavailable({ cause }))
    }),
    Effect.flatMap((allowed) =>
      allowed ? Effect.void : Effect.fail(new Access.OwnerCannotUse(fields))
    )
  );
  yield* owner;
  const deadline =
    binding.deadline ?? (yield* Clock.currentTimeMillis) + registry["integration.deadline"].default;
  const context: CallContext = {
    companyId: binding.companyId,
    patchId: binding.patchId,
    door: "published",
    alias,
    deadline
  };
  const input: Record<string, unknown> = { ...args };
  delete input.connection;
  return {
    target: {
      companyId: binding.companyId,
      connection: declaration,
      alias,
      deadline,
      recheck: viewerRecheck(binding).pipe(Effect.andThen(owner)),
      wait: binding.integrationWait
    },
    input,
    context
  };
});

export const published = Effect.fn("Integrations.Call.published")(function* <
  W extends IntegrationWire,
  C extends ConnectionStore.Connection,
  K,
  S,
  E,
  R,
  HR,
  Snapshot,
  Plan,
  P extends keyof W["operations"] & string
>(
  integration: Integration<W, C, K, S, E, R, HR, Snapshot, Plan>,
  op: P,
  args: W["operations"][P]["guest"]["Type"],
  notDeclared: () => Runtime.RuntimeError
) {
  const admitted = yield* publishedTarget(
    integration.wire,
    args as { readonly connection: string },
    notDeclared
  );
  return yield* run(
    integration,
    op,
    admitted.target,
    admitted.input as W["operations"][P]["input"]["Type"],
    admitted.context
  );
});

export const handlers = <
  W extends IntegrationWire,
  C extends ConnectionStore.Connection,
  K,
  S,
  E,
  R,
  HR,
  Snapshot,
  Plan
>(
  integration: Integration<W, C, K, S, E, R, HR, Snapshot, Plan>,
  provide: (
    effect: Effect.Effect<
      unknown,
      Runtime.RuntimeError,
      R | HR | ConnectionStore.ConnectionStore | Binding.Binding
    >
  ) => Effect.Effect<unknown, Runtime.RuntimeError, Binding.Binding>,
  notDeclared: () => Runtime.RuntimeError
) =>
  mapWireRows<W["operations"], Runtime.JsonHandler>(integration.wire.operations, (wire, name) => {
    const row = integration.operations[name];
    return Runtime.handler(
      {
        kind: "integration",
        access: wire.access,
        ...(row.tracksEffect === undefined ? {} : { tracksEffect: row.tracksEffect }),
        argsLimitId: wire.argsLimitId as RuntimeBodyLimitId,
        input: wire.guest,
        output: Schema.Unknown,
        resource: (args) => encodeRecent(row.recent.parts(args)),
        rowCount: row.recent.rows,
        ...(row.recent.sql === undefined ? {} : { sql: row.recent.sql }),
        ...(row.recent.bytes === undefined ? {} : { bytes: row.recent.bytes }),
        connectionId: (args, binding) =>
          Predicate.isObject(args) && typeof args.connection === "string"
            ? (declarationFor(binding, args.connection, integration.wire.name)?.id ?? null)
            : null
      },
      (args) => provide(published(integration, name, args, notDeclared))
    );
  });

/** Live dev uses the same runnable rows with its own door's recheck. */
export const devReads = <
  W extends IntegrationWire,
  C extends ConnectionStore.Connection,
  K,
  S,
  E,
  R,
  HR,
  Snapshot,
  Plan
>(
  integration: Integration<W, C, K, S, E, R, HR, Snapshot, Plan>
) => {
  const rows: Record<string, DevRead<R | HR>> = {};
  for (const name of Object.keys(integration.wire.operations) as Array<
    keyof W["operations"] & string
  >) {
    const wire = integration.wire.operations[name]!;
    if (wire.access !== "read" || !wire.liveDev) continue;
    const row = integration.operations[name];
    const decode = Schema.decodeUnknownEffect(wire.input, { onExcessProperty: "error" });
    rows[wire.op] = {
      resource: (args) => encodeRecent(row.recent.parts(args)),
      rowCount: row.recent.rows,
      ...(row.recent.sql === undefined ? {} : { sql: row.recent.sql }),
      run: (target, args) =>
        decode(args).pipe(
          Effect.mapError((cause) => new Runtime.InvalidRequest({ cause })),
          Effect.flatMap((input) =>
            run(integration, name, target, input, {
              companyId: target.companyId,
              patchId: null,
              deadline: target.deadline,
              door: "dev",
              alias: target.alias ?? target.connection.handle
            })
          )
        )
    };
  }
  return rows as {
    readonly [
      Row in W["operations"][keyof W["operations"]] as Row extends { readonly liveDev: true }
        ? Row["op"]
        : never
    ]: DevRead<Exclude<R | HR, ConnectionStore.ConnectionStore>>;
  };
};
