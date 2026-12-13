/**
 * The server's launch: the server layer on Postgres from `DATABASE_URL` and a Node HTTP server
 * on `PORT`, under `NodeRuntime.runMain`, which turns SIGINT and SIGTERM into interruption.
 * Interruption closes the scope, and the scope closes everything in it: the listener, the sweep,
 * the analytics flush (bounded, so a slow backend never holds the exit), the database pool. A
 * missing `DATABASE_URL`, an incomplete S3 configuration or a migration that fails all fail here,
 * before the server listens. Patchy Cloud's deployment also refuses to start without Neon Object
 * Storage or on a plain-HTTP public origin, and `PATCHY_ENVIRONMENT=production` refuses Clerk's
 * test keys.
 *
 * What the deployment allows, who signs people in, where mailboxes are reached, and where model
 * calls go are the entrypoint's: `start.ts` brings Patchy Cloud's deployment, Clerk, production's
 * network and each model provider's address; `selfhost.ts` the self-hosted deployment with its own
 * email and password sign-in, production's networks, and settings and a database check of its
 * own, which refuses a database a newer release has run; `development.ts`
 * development's deployment with production's networks; and the dev runner's entrypoint
 * development's deployment, its loopback mailboxes and its fake provider. Nothing a host reads
 * chooses between them. Only `selfhost.ts` brings the daily heartbeat, the relay that passes
 * requests and feedback on to Patchy's team, first-run setup's line with its link, and the daily
 * update check.
 */
// @effect-diagnostics nodeBuiltinImport:off -- the Node server is Node's to create.
import { createServer } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { type Cryptography, Deployment, NodeCryptography } from "@patchy/core";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";
import type * as SqlClient from "effect/sql/SqlClient";
import { ClientDocumentNetwork, DemoLink, DevPersonas, OAuthMetadata, Session } from "@patchy/auth";
import { InviteMail } from "@patchy/companies";
import { PgCompanyDatabases } from "@patchy/company-database";
import { S3ContentStore } from "@patchy/content-store";
import { CredentialKeys, Models, ModelsSource } from "@patchy/integrations";
import * as Sql from "@patchy/sql";
import { Runtime, RuntimeStream } from "@patchy/runtime";
import * as Server from "./Server.js";

/** Patchy Cloud's sign-in: Clerk signs people in and sends their invitations. */
export const clerk = Layer.merge(Session.layer, InviteMail.layer);

/** Persona environments record invitations instead of mailing them through Clerk. */
const recordedInvites = Layer.effect(
  InviteMail.InviteMail,
  Effect.provide(Effect.service(InviteMail.InviteMail), InviteMail.layerRecording)
);

/**
 * Development's sign-in: Clerk, unless the dev runner's environment set the personas secret;
 * then anyone signs in as any email. Personas refuse a deployment that doesn't allow them, and
 * public origins.
 */
export const personasOrClerk = Layer.unwrap(
  Effect.map(
    DevPersonas.enabled,
    (
      personas
    ): Layer.Layer<
      Server.SignIn,
      | Config.ConfigError
      | Session.SessionError
      | DevPersonas.DevPersonasOutsideDevelopment
      | DevPersonas.DevPersonasOnPublicOrigin,
      Cryptography.Cryptography | Deployment.Deployment
    > => (personas ? Layer.merge(DevPersonas.layer, recordedInvites) : clerk)
  )
);

/**
 * Who signs people in, as an entrypoint brings it: run before Postgres, it checks its settings and
 * answers with its layer, which the server builds on its own SQL client. The layer may bring pages
 * of its own (`Session.Pages`).
 */
export type SignIn<G> = Effect.Effect<
  Layer.Layer<
    Server.SignIn,
    G,
    Cryptography.Cryptography | Deployment.Deployment | SqlClient.SqlClient
  >,
  G,
  Cryptography.Cryptography | Deployment.Deployment | Scope.Scope
>;

/** A sign-in that needs no database, such as Clerk or the personas, built whole before Postgres. */
export const beforePostgres = <G>(
  layer: Layer.Layer<Server.SignIn, G, Cryptography.Cryptography | Deployment.Deployment>
): SignIn<G> => Effect.map(Layer.build(layer), Layer.succeedContext);

/** What an entrypoint brings to the server. Only the self-hosted one brings the optional parts. */
export interface Entry<E, F, G, H = never, I = never, J = never, K = never, L = never, M = never> {
  /** Built once, before anything else is read, through the entrypoint's settings. */
  readonly deployment: Layer.Layer<Deployment.Deployment, Config.ConfigError>;
  readonly signIn: SignIn<G>;
  readonly mail: Layer.Layer<Server.MailNetwork, E>;
  readonly models: Layer.Layer<Server.ModelProviders, F, ModelsSource.Signing>;
  /** A config provider over the environment's, for settings the entrypoint fills in itself. */
  readonly settings?: Layer.Layer<never, H>;
  /**
   * What the entrypoint checks of the platform database once settings pass, before serving. The
   * self-hosted one migrates it there too, refusing a database a newer release has run.
   */
  readonly checkDatabase?: Effect.Effect<void, I>;
  /** The daily heartbeat, which starts once the server is built on its migrated database. */
  readonly heartbeat?: Layer.Layer<never, J, SqlClient.SqlClient>;
  /**
   * Where requests and feedback go besides the server's own database (`Feedback.Relay`): none
   * unless given, as on Patchy Cloud, whose team reads that database.
   */
  readonly relay?: Layer.Layer<never, K, Deployment.Deployment>;
  /**
   * First-run setup's start-up line, built once the server is on its migrated database, as the
   * heartbeat is: until the instance's one company exists, the link that makes it.
   */
  readonly firstRun?: Layer.Layer<never, L, SqlClient.SqlClient | Deployment.Deployment>;
  /**
   * The daily check for a newer release, which gives an admin's pages Update available
   * (`RequireSession.UpdateShown`). None unless given: Patchy Cloud and development are updated
   * by whoever runs them.
   */
  readonly updateCheck?: Layer.Layer<never, M, Deployment.Deployment>;
}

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

const server = <E, F, G, J, K, L, M>(
  signIn: Layer.Layer<
    Server.SignIn,
    G,
    Cryptography.Cryptography | Deployment.Deployment | SqlClient.SqlClient
  >,
  mail: Layer.Layer<Server.MailNetwork, E>,
  models: Layer.Layer<Server.ModelProviders, F, ModelsSource.Signing>,
  heartbeat: Layer.Layer<never, J, SqlClient.SqlClient>,
  relay: Layer.Layer<never, K, Deployment.Deployment>,
  firstRun: Layer.Layer<never, L, SqlClient.SqlClient | Deployment.Deployment>,
  updateCheck: Layer.Layer<never, M, Deployment.Deployment> | undefined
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
    // Built after the server, so each reads what the server's migrations made.
    Layer.provide(Layer.merge(heartbeat, firstRun)),
    Layer.provideMerge(Server.layer),
    // Who signs people in reads and writes through the server's own pool.
    Layer.provide(signIn),
    Layer.provide([Sql.layer, ClientDocumentNetwork.layer, mail, models, relay]),
    (layer) => (updateCheck === undefined ? layer : Layer.provide(layer, updateCheck)),
    Layer.provide(httpServer)
  );

/**
 * Fills in the entrypoint's settings and checks required settings, who signs people in included,
 * before acquiring Postgres, so an unreachable database cannot hide a missing Clerk key (or
 * personas secret, or session secret) or public origin behind a connection error. Then the
 * entrypoint checks the database, if it does, and the server runs until a signal, with who signs
 * people in built on its SQL client.
 */
export const launch = <E, F, G, H, I, J, K, L, M>(entry: Entry<E, F, G, H, I, J, K, L, M>) =>
  NodeRuntime.runMain(
    Effect.gen(function* () {
      yield* Config.all([
        Config.Redacted("DATABASE_URL"),
        PgCompanyDatabases.config,
        CredentialKeys.config,
        // The demo link is Clerk's, so a deployment without Clerk ignores its setting.
        ...((yield* Deployment.Deployment).allowsClerk ? [DemoLink.config] : []),
        OAuthMetadata.desktopClient,
        Models.enabled
      ]);
      // A stray personas secret refuses here, whoever the entrypoint has signing people in,
      // before a missing Clerk key or an unreachable database can be named in its place.
      if ((yield* DevPersonas.enabled) && !(yield* Deployment.Deployment).allowsDevPersonas)
        return yield* new DevPersonas.DevPersonasOutsideDevelopment();
      yield* Session.servedUrl;
      const signIn = yield* entry.signIn;
      // Where the deployment requires it, patch bytes go to Neon Object Storage, never to a disk
      // the next deploy discards.
      if ((yield* Deployment.Deployment).requiresObjectStorage) yield* S3ContentStore.config;
      if (entry.checkDatabase !== undefined) yield* entry.checkDatabase;
      return yield* Layer.launch(
        server(
          signIn,
          entry.mail,
          entry.models,
          entry.heartbeat ?? Layer.empty,
          entry.relay ?? Layer.empty,
          entry.firstRun ?? Layer.empty,
          entry.updateCheck
        )
      );
    }).pipe(
      Effect.scoped,
      // The one crypto layer, for sign-in, the server and signing a model provider's requests.
      Effect.provide(Layer.merge(entry.deployment, NodeCryptography.layer)),
      // Outermost, so every setting read above and in the server reads through it.
      (program) =>
        entry.settings === undefined ? program : Effect.provide(program, entry.settings)
    )
  );
