import { handlerKinds, type GuestProtocol, type Manifest } from "@patchy/api";
import { Cryptography, Deployment } from "@patchy/core";
import * as Local from "@patchy/execution/local";
import { MutationTransaction, QuerySnapshot } from "@patchy/primitives";
import {
  CallbackGateway,
  CallbackGatewayApi,
  Executor,
  Invocation,
  InvocationCapabilities,
  InvocationLog,
  LoadedVersions,
  Runtime,
  RuntimeLog,
  ServerBundles,
  StreamLimits,
  Subscriptions
} from "@patchy/runtime/dev";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface ServerBinding {
  readonly bytes: Uint8Array;
  readonly handlers: NonNullable<typeof Manifest.Type.handlers>;
}
export interface Options {
  readonly server?: ServerBinding;
  readonly observe?: (settlement: Invocation.DevSettlement) => Effect.Effect<void>;
  /** The patch repo, whose pinned workerd runs the server, so a CLI installed without one still does. */
  readonly workerdFrom?: string;
}

// Dev settlement goes to dev.log, never to the platform attribution tables.
const journals = Layer.mergeAll(
  Layer.succeed(InvocationLog.InvocationLog, {
    begin: (input) => Effect.succeed(input.id),
    ready: () => Effect.void,
    finish: () => Effect.void,
    reconcileMutation: () => Effect.void,
    find: () => Effect.succeed(null),
    page: () => Effect.succeed({ entries: [], next: null, windowEnded: false }),
    calls: () => Effect.succeed(new Map()),
    choices: () => Effect.succeed({ handlers: [], viewerIds: [] })
  }),
  Layer.succeed(RuntimeLog.RuntimeLog, {
    begin: (input) => Effect.succeed(input.correlationId),
    finish: () => Effect.void,
    find: () => Effect.succeed(null),
    recent: () => Effect.succeed([]),
    latest: () => Effect.succeed(new Map())
  })
);

/** One callback listener, executor and subscription registry serve both dev identities. */
export const make = Effect.fn("DevExecution.make")(function* (
  version: LoadedVersions.LoadedVersion,
  handlers: Readonly<Record<string, Runtime.Handler>>,
  options: Options,
  install: (version: LoadedVersions.LoadedVersion) => void
) {
  const cryptography = yield* Cryptography.Cryptography;
  const invocationContext = yield* Layer.build(
    Layer.mergeAll(QuerySnapshot.layer, MutationTransaction.layer).pipe(
      Layer.provideMerge(InvocationCapabilities.layer),
      Layer.provideMerge(journals)
    )
  );
  const gateway = yield* CallbackGateway.make(handlers).pipe(
    Effect.provideContext(invocationContext)
  );
  const listener = yield* CallbackGatewayApi.listen().pipe(
    Effect.provideContext(invocationContext),
    Effect.provideService(CallbackGateway.CallbackGateway, gateway)
  );
  // A builder's machine runs their own patch code, as development's deployment allows.
  const executor = yield* Local.make({
    companyId: version.companyId,
    callbackUrls: [listener.url],
    ...(options.workerdFrom === undefined ? {} : { workerdFrom: options.workerdFrom })
  }).pipe(Effect.provide(Deployment.layerDevelopment));
  const bundles = new WeakMap<typeof Manifest.Type, GuestProtocol.Bundle>();
  const invocation = yield* Invocation.makeDev({
    callbackUrl: listener.url,
    observe: options.observe ?? (() => Effect.void)
  }).pipe(
    Effect.provideContext(invocationContext),
    Effect.provideService(Executor.Executor, executor),
    Effect.provideService(ServerBundles.ServerBundles, {
      load: (loaded) => {
        const bundle = bundles.get(loaded.manifest);
        return bundle === undefined
          ? Effect.fail(new Runtime.InvocationUnavailable())
          : Effect.succeed(bundle);
      }
    })
  );
  const subscriptionContext = yield* Layer.build(
    Subscriptions.layer.pipe(Layer.provide(StreamLimits.layerLocal))
  ).pipe(Effect.provideService(Invocation.Invocation, invocation));
  const subscriptions = Context.get(subscriptionContext, Subscriptions.Subscriptions);
  // The watcher stages and installs serially. Only inspection overlaps this preload.
  const stage = Effect.fn("DevExecution.stage")(function* (bytes: Uint8Array) {
    const source = new TextDecoder().decode(bytes);
    const digest = yield* cryptography.sha256(source);
    const bundle: GuestProtocol.Bundle = {
      companyId: version.companyId,
      patchId: version.patchId,
      versionId: `ver_${digest.slice(0, 24)}`,
      sha256: digest,
      bundle: source
    };
    yield* executor.bind(bundle);
    return Effect.fn("DevExecution.install")(function* (descriptors: ServerBinding["handlers"]) {
      const next: LoadedVersions.LoadedVersion = {
        ...version,
        executionVersionId: bundle.versionId,
        manifest: Object.freeze({ ...version.manifest, handlers: descriptors })
      };
      // A staged process has no admitted calls until both loading and inspection succeeded.
      bundles.set(next.manifest, bundle);
      install(next);
      yield* subscriptions.rebind(version.patchId, handlerKinds(descriptors));
    });
  });
  if (options.server === undefined) return yield* new Runtime.InvocationUnavailable();
  const installInitial = yield* stage(options.server.bytes);
  yield* installInitial(options.server.handlers);
  return {
    context: Context.add(subscriptionContext, Invocation.Invocation, invocation),
    stage
  };
});
