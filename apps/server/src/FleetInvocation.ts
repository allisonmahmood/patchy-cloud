import type * as WideEvents from "@patchy/analytics/wide-events";
import { Users } from "@patchy/companies";
import type { CompanyDatabases, Inventory } from "@patchy/company-database";
import { Cryptography, Deployment } from "@patchy/core";
import * as ActiveMembers from "@patchy/execution/active-members";
import * as Fleet from "@patchy/execution/fleet";
import * as Ecs from "@patchy/execution/ecs";
import * as EcsTaskProvider from "@patchy/execution/ecs-task-provider";
import * as LocalTaskProvider from "@patchy/execution/local-task-provider";
import * as TaskProvider from "@patchy/execution/task-provider";
import type { OperatingLimits } from "@patchy/limits";
import type { InvalidLimit } from "@patchy/limits/deployment-config";
import { MutationTransaction, QuerySnapshot } from "@patchy/primitives";
import {
  CallbackGateway,
  CallbackGatewayApi,
  ConnectedVersions,
  ExecutionLifecycle,
  Executor,
  Invocation,
  InvocationCapabilities,
  InvocationLog,
  type LoadedVersions,
  Prewarm,
  Runtime,
  type MutationTransaction as RuntimeMutationTransaction,
  type QuerySnapshot as RuntimeQuerySnapshot,
  type RuntimeLog,
  type ServerBundles,
  StreamLimits,
  type Wakes
} from "@patchy/runtime";
import * as Config from "effect/Config";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as PrivateInterface from "./PrivateInterface.js";

export type StartupError =
  | Config.ConfigError
  | InvalidLimit
  | Executor.ExecutionError
  | TaskProvider.TaskProviderError
  | PrivateInterface.PrivateInterfaceError
  | SqlError.SqlError
  | CallbackGatewayApi.ListenerRefused
  | CallbackGatewayApi.ListenerUnavailable;

type Dependencies =
  | Cryptography.Cryptography
  | Deployment.Deployment
  | Scope.Scope
  | SecureRandom.SecureRandom
  | Digest.Digest
  | HttpClient.HttpClient
  | RuntimeLog.RuntimeLog
  | ServerBundles.ServerBundles
  | InvocationCapabilities.InvocationCapabilities
  | InvocationLog.InvocationLog
  | SqlClient.SqlClient
  | RuntimeQuerySnapshot.QuerySnapshot
  | RuntimeMutationTransaction.MutationTransaction
  | OperatingLimits.OperatingLimits
  | LoadedVersions.LoadedVersions
  | WideEvents.WideEvents
  | ActiveMembers.ActiveMembers;

export const enabled = Config.map(
  Config.String("EXECUTION_PROVIDER").pipe(Config.withDefault("local")),
  (provider) => provider === "local-fleet" || provider === "ecs"
);

/**
 * The same controller runs on ECS on Patchy Cloud and on isolated local tasks where the
 * deployment allows local execution, with the portal's prewarms beside it.
 */
export const make: (
  handlers: Readonly<Record<string, Runtime.Handler>>
) => Effect.Effect<
  Context.Context<
    | Invocation.Invocation
    | ExecutionLifecycle.ExecutionLifecycle
    | ConnectedVersions.ConnectedVersions
    | Prewarm.Prewarm
  >,
  StartupError,
  Dependencies
> = Effect.fn("FleetInvocation.make")(function* (
  handlers: Readonly<Record<string, Runtime.Handler>>
) {
  const cryptography = yield* Cryptography.Cryptography;
  const deployment = yield* Deployment.Deployment;
  const providerKind = yield* Config.String("EXECUTION_PROVIDER");
  if (!deployment.allowsLocalExecution && providerKind !== "ecs")
    return yield* new Executor.ExecutionError({ operation: "bind", reason: "production_refused" });
  const replicaId = yield* Config.String("PATCHY_REPLICA").pipe(
    Config.withDefault(yield* cryptography.internalId("host"))
  );
  const deploymentRevision = yield* Config.String("PATCHY_DEPLOYMENT_REVISION").pipe(
    Config.withDefault("development")
  );
  const callbackUrls = yield* Config.schema(
    Schema.fromJsonString(Schema.Array(Schema.String)),
    "EXECUTION_CALLBACK_URLS"
  );
  const callbackPort = yield* Config.Int("EXECUTION_CALLBACK_PORT");
  const callbackHost = yield* PrivateInterface.resolve(
    yield* Config.String("EXECUTION_CALLBACK_HOST").pipe(Config.withDefault("127.0.0.1"))
  );
  const privateInterface = yield* Config.Boolean("EXECUTION_CALLBACK_PRIVATE_INTERFACE").pipe(
    Config.withDefault(false)
  );
  const gateway = yield* CallbackGateway.make(handlers);
  const listener = yield* CallbackGatewayApi.listen({
    port: callbackPort,
    host: callbackHost,
    privateInterface
  }).pipe(Effect.provideService(CallbackGateway.CallbackGateway, gateway));
  const provider =
    providerKind === "ecs"
      ? yield* Effect.gen(function* () {
          const options = yield* EcsTaskProvider.config;
          const ecs = yield* Ecs.make(options.region);
          return yield* EcsTaskProvider.make({
            ...options,
            callbackUrls: [...new Set([...callbackUrls, listener.url])]
          }).pipe(Effect.provideService(Ecs.Ecs, ecs));
        })
      : yield* Effect.gen(function* () {
          if (!callbackUrls.includes(listener.url))
            return yield* new Executor.ExecutionError({ operation: "bind", reason: "protocol" });
          const directory = yield* Config.String("EXECUTION_LOCAL_DIRECTORY");
          return yield* LocalTaskProvider.make({ directory, callbackUrls });
        });
  const fleet = yield* Fleet.make({ replicaId, deploymentRevision }).pipe(
    Effect.provideService(TaskProvider.TaskProvider, provider)
  );
  const invocation = yield* Invocation.make({ callbackUrl: listener.url }).pipe(
    Effect.provideService(Executor.Executor, fleet.executor),
    Effect.provideService(ExecutionLifecycle.ExecutionLifecycle, fleet.lifecycle)
  );
  const streamLimits = yield* StreamLimits.make;
  const connectedVersions = yield* ConnectedVersions.make.pipe(
    Effect.provideService(Executor.Executor, fleet.executor),
    Effect.provideService(ExecutionLifecycle.ExecutionLifecycle, fleet.lifecycle),
    Effect.provideService(StreamLimits.StreamLimits, streamLimits)
  );
  const prewarm = yield* Prewarm.make.pipe(
    Effect.provideService(ExecutionLifecycle.ExecutionLifecycle, fleet.lifecycle),
    Effect.provideService(ConnectedVersions.ConnectedVersions, connectedVersions),
    Effect.provideService(StreamLimits.StreamLimits, streamLimits)
  );
  return Context.make(Invocation.Invocation, invocation).pipe(
    Context.add(ExecutionLifecycle.ExecutionLifecycle, fleet.lifecycle),
    Context.add(ConnectedVersions.ConnectedVersions, connectedVersions),
    Context.add(Prewarm.Prewarm, prewarm)
  );
});

// Companies counts the active members a claim sizes its box by, on the claim's own transaction.
const activeMembers = Layer.effect(
  ActiveMembers.ActiveMembers,
  Effect.map(Users.Users, (users) => ActiveMembers.ActiveMembers.of({ count: users.activeMembers }))
);

export const layer = (
  handlers: Readonly<Record<string, Runtime.Handler>>
): Layer.Layer<
  | Invocation.Invocation
  | ExecutionLifecycle.ExecutionLifecycle
  | ConnectedVersions.ConnectedVersions
  | Prewarm.Prewarm,
  StartupError,
  | SecureRandom.SecureRandom
  | CompanyDatabases.CompanyDatabases
  | Inventory.Inventory
  | Wakes.Wakes
  | OperatingLimits.OperatingLimits
  | LoadedVersions.LoadedVersions
  | RuntimeLog.RuntimeLog
  | ServerBundles.ServerBundles
  | SqlClient.SqlClient
  | WideEvents.WideEvents
  | Cryptography.Cryptography
  | Deployment.Deployment
  | Digest.Digest
  | Users.Users
> =>
  Layer.effectContext(make(handlers)).pipe(
    Layer.provide([InvocationLog.layer, QuerySnapshot.layer, MutationTransaction.layer]),
    Layer.provide(activeMembers),
    Layer.provide(InvocationCapabilities.layer),
    Layer.provide(FetchHttpClient.layer)
  );
