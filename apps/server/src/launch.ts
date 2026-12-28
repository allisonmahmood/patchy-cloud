/**
 * The server's launch: the server layer on Postgres from `DATABASE_URL` and a Node HTTP server
 * on `PORT`, under `NodeRuntime.runMain`, which turns SIGINT and SIGTERM into interruption.
 * Interruption closes the scope, and the scope closes everything in it: the listener, the sweep,
 * the analytics flush (bounded, so a slow backend never holds the exit), the database pool. A
 * missing `DATABASE_URL`, an incomplete S3 configuration or a migration that fails all fail here,
 * before the server listens. A `NODE_ENV=production` host also refuses to start without Neon
 * Object Storage or on a plain-HTTP public origin, and `PATCHY_ENVIRONMENT=production` refuses
 * Clerk's test keys.
 *
 * Where mailboxes are reached, and where model calls go, are the launcher's: `start.ts` brings
 * production's network and each model provider's address, and the dev runner's entrypoint its
 * loopback mailboxes and its fake provider. Nothing a host reads chooses between them.
 */
// @effect-diagnostics nodeBuiltinImport:off -- the Node server is Node's to create.
import { createServer } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { NodeCryptography } from "@patchy/core";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServer from "effect/http/HttpServer";
import { ClientDocumentNetwork, DemoLink, DevPersonas, OAuthMetadata, Session } from "@patchy/auth";
import { PgCompanyDatabases } from "@patchy/company-database";
import { S3ContentStore } from "@patchy/content-store";
import { CredentialKeys, Models, ModelsSource } from "@patchy/integrations";
import * as Sql from "@patchy/sql";
import { Runtime, RuntimeStream } from "@patchy/runtime";
import * as Server from "./Server.js";

/** The line the packed-CLI e2e and the dev runner wait for, exactly as written. */
const announce = HttpServer.addressFormattedWith((address) =>
  Console.log(`Patchy Cloud server listening on ${address}`)
);

/** Dev personas sign anyone in, so their environments listen on loopback only. */
const httpServer = Layer.unwrap(
  Effect.map(Effect.all([Server.port, DevPersonas.enabled]), ([port, personas]) =>
    NodeHttpServer.layer(createServer, { port, host: personas ? "127.0.0.1" : "0.0.0.0" })
  )
);

const server = <E, F>(
  mail: Layer.Layer<Server.MailNetwork, E>,
  models: Layer.Layer<Server.ModelProviders, F, ModelsSource.Signing>
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const streams = yield* RuntimeStream.RuntimeStream;
      const runtime = yield* Runtime.Runtime;
      const context = yield* Effect.context<never>();
      // NodeRuntime also handles these signals. Fence streams before its interruption
      // closes the HTTP listener; EOF remains an ordinary reconnect for the browser.
      const onSignal = () => {
        Effect.runSyncWith(context)(Effect.andThen(runtime.drain, streams.drain));
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.prependListener("SIGTERM", onSignal);
          process.prependListener("SIGINT", onSignal);
        }),
        () =>
          Effect.sync(() => {
            process.removeListener("SIGTERM", onSignal);
            process.removeListener("SIGINT", onSignal);
          })
      );
      yield* announce;
    })
  ).pipe(
    Layer.provideMerge(Server.layer),
    Layer.provide([Sql.layer, ClientDocumentNetwork.layer, mail, models]),
    // The one crypto layer, for the server and for signing a model provider's requests.
    Layer.provide(NodeCryptography.layer),
    Layer.provide(httpServer)
  );

/**
 * Checks required settings before acquiring Postgres, so an unreachable database cannot hide a
 * missing Clerk key (or personas secret) or public origin behind a connection error, then runs
 * the server until a signal.
 */
export const launch = <E, F>(
  mail: Layer.Layer<Server.MailNetwork, E>,
  models: Layer.Layer<Server.ModelProviders, F, ModelsSource.Signing>
) =>
  NodeRuntime.runMain(
    Effect.gen(function* () {
      yield* Config.all([
        Config.Redacted("DATABASE_URL"),
        PgCompanyDatabases.config,
        CredentialKeys.config,
        DemoLink.config,
        OAuthMetadata.desktopClient,
        Models.enabled
      ]);
      if (yield* DevPersonas.enabled) yield* DevPersonas.config;
      else yield* Session.config;
      // A production host keeps patch bytes in Neon Object Storage, never on a disk the next deploy discards.
      if (
        (yield* Config.String("NODE_ENV").pipe(Config.withDefault("development"))) === "production"
      )
        yield* S3ContentStore.config;
      return yield* Layer.launch(server(mail, models));
      // Nothing exports spans. Building one for every function and statement cost CPU on every
      // call, and each held its function's result, a model's answer included, until it was freed.
    }).pipe(Effect.withTracerEnabled(false))
  );
