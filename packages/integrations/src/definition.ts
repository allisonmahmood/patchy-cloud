import type { IntegrationWire } from "@patchy/api";
import { Runtime, type Binding } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ConnectionStore from "./ConnectionStore.js";

/** Which connection a call goes to and until when, for a caller its door already admitted. */
export interface Target<E = never> {
  readonly companyId: string;
  readonly connection: {
    readonly id: string;
    readonly handle: string;
    /** The snapshot the caller's client was generated from, for an integration that decodes by it. */
    readonly revision?: number;
  };
  /** When the caller stops waiting, in epoch milliseconds; a queued call gives up before it. */
  readonly deadline: number;
  readonly alias?: string;
  readonly wait?: { milliseconds: number };
  /** The caller, checked again once the call holds a slot and before anything is sent. */
  readonly recheck: Effect.Effect<void, E>;
}

/** How a door's recheck of its viewer refuses a call; any other failure leaves it unanswered. */
export const ViewerRefusal = Schema.Union([
  Runtime.AccessDenied,
  Runtime.SessionExpired,
  Runtime.SessionRefreshRequired,
  Runtime.PrincipalChanged,
  Runtime.SourceUnavailable
]);
const isViewerRefusal = Schema.is(ViewerRefusal);

/**
 * A loaded version's `Target.recheck`: its door asks again whether the same person may still
 * call it, as a member or the patch's guest. Someone deactivated, signed out or whose grant ended
 * while the call waited sends nothing.
 */
export const viewerRecheck = (binding: Binding.Binding["Service"]) =>
  binding.reauthorize.pipe(
    Effect.mapError((error) =>
      isViewerRefusal(error) ? error : new Runtime.SourceUnavailable({ cause: error })
    ),
    Effect.flatMap((current) =>
      current.user.id === binding.identity?.user.id && current.company.id === binding.companyId
        ? Effect.void
        : Effect.fail(new Runtime.AccessDenied({}))
    )
  );

/**
 * Refuses a call through a patch whose current owner can't build with the connection, as each
 * connection call checks when admitted. Its caller only needs to open the patch.
 */
export const ownerCheck: (
  binding: Binding.Binding["Service"],
  id: string
) => Effect.Effect<
  void,
  Runtime.AccessDenied | Runtime.SourceUnavailable,
  ConnectionStore.ConnectionStore
> = Effect.fn("Integrations.ownerCheck")(function* (binding, id) {
  const allowed = yield* (yield* ConnectionStore.ConnectionStore)
    .ownerCanUse(binding.companyId, binding.patchId, id)
    .pipe(
      Effect.catchTags({
        ConnectionNotFound: () => Effect.succeed(false),
        ConnectionStorageFailed: (cause) => Effect.fail(new Runtime.SourceUnavailable({ cause }))
      })
    );
  if (!allowed) return yield* new Runtime.AccessDenied({});
});

/** A connection call's `Target.recheck` once it holds its slot: its viewer, then the patch's owner. */
export const connectionRecheck = (binding: Binding.Binding["Service"], id: string) =>
  viewerRecheck(binding).pipe(Effect.andThen(ownerCheck(binding, id)));

/**
 * A `live` operation as the instance's dev door runs it (ADR-0013): its arguments arrive without
 * the repo's alias and are decoded here, the caller is the door's, never a loaded version's, and
 * the door's refusal of that caller and the connection's absence come back as they are, for the
 * door to say. `R` is the integration's source, which the door shares with published patches.
 */
export interface DevRead<R> {
  readonly resource: (args: unknown) => string | null;
  readonly rowCount: (value: unknown) => number | null;
  readonly sql?: (args: unknown) => string | undefined;
  readonly run: <E extends Runtime.RuntimeError>(
    target: Target<E>,
    args: unknown
  ) => Effect.Effect<
    unknown,
    | Runtime.RuntimeError
    | ConnectionStore.ConnectionNotFound
    | ConnectionStore.ConnectionNotConnected
    | E,
    R | ConnectionStore.ConnectionStore
  >;
}

/** Schemas determine the handler contract, never the other way around. */
export const operation = <
  Input extends Schema.Top,
  Output extends Schema.Top,
  Errors extends Schema.Top,
  R
>(definition: {
  readonly input: Input;
  readonly output: Output;
  readonly errors: Errors;
  readonly run: (
    input: NoInfer<Input["Type"]>
  ) => Effect.Effect<NoInfer<Output["Type"]>, NoInfer<Errors["Type"]>, R>;
}) => definition;

/** An integration keeps its source, pure generation and local binding together. */
export const defineIntegration = <
  const Name extends string,
  const Modes extends ReadonlyArray<"company">,
  Credentials extends Schema.Top,
  Metadata extends Schema.Top,
  DiscoverError,
  DiscoverRequirements,
  Operations extends Readonly<
    Record<
      string,
      {
        readonly output: Schema.Top;
        readonly run: (...args: never[]) => Effect.Effect<unknown, unknown, unknown>;
      }
    >
  >,
  Declaration,
  Generated,
  Fixture,
  Dev,
  DevError,
  DevRequirements,
  Extra extends object = object
>(
  definition: {
    readonly name: Name;
    readonly modes: Modes;
    readonly credentials: Credentials;
    readonly metadata?: {
      readonly schema: Metadata;
      readonly discover: (
        credentials: NoInfer<Credentials["Type"]>
      ) => Effect.Effect<NoInfer<Metadata["Type"]>, DiscoverError, DiscoverRequirements>;
    };
    readonly operations: Operations;
    readonly generate: (declaration: Declaration, metadata: NoInfer<Metadata["Type"]>) => Generated;
    /**
     * What patches rely on the connection to reach, by stable id: Replace key refuses a new key
     * that misses any of the current snapshot's unless the admin confirms (`Replacement.check`).
     * Absent: a replacement only has to point at the same target.
     */
    readonly reaches?: (
      snapshot: NoInfer<Metadata["Type"]>
    ) => ReadonlyArray<ConnectionStore.Reach>;
    /**
     * The local binding over fixtures: how dev runs an integration by default (ADR-0013). Absent
     * when the wire table marks reads as live in dev.
     */
    readonly dev?: (
      metadata: NoInfer<Metadata["Type"]>,
      fixture: Fixture
    ) => Layer.Layer<Dev, DevError, DevRequirements>;
  } & Extra &
    (Extra extends { readonly wire: infer W extends IntegrationWire }
      ? {
          readonly operations: {
            readonly [K in keyof W["operations"]]: W["operations"][K]["access"] extends "write"
              ? {
                  readonly simulate: (...args: never[]) => Effect.Effect<unknown, unknown, unknown>;
                }
              : unknown;
          };
        }
      : unknown)
) => definition;
