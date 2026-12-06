import { Teams } from "@patchy/companies";
/**
 * The whole server for its tests: over a fresh migrated database and an
 * ephemeral port, configured as the test spells it. `HttpClient` points at
 * the socket, `SqlClient` at the database, and `TestClock` — which
 * `it.layer` brings — reaches every fiber the server forks.
 */
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { inject } from "vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import { CURRENT_RELEASE, MANIFEST_VERSION } from "@patchy/api";
import { ClientDocumentNetwork } from "@patchy/auth";
import { ImapNetwork, ModelsSource } from "@patchy/integrations";
import { clerkEnv } from "@patchy/auth/testing";
import * as Testing from "@patchy/sql/testing";
import { personasOrClerk } from "../launch.js";
import * as Server from "../Server.js";
import { Deployment, NodeCryptography } from "@patchy/core";

/**
 * `network` is where client documents come from: the real, pinned network unless a test
 * that connects agents serves fixtures (`layerClientDocumentNetwork`). `mail` is where
 * mailboxes are reached: production's network unless a test serves loopback ones. `models` is
 * where model calls go: nowhere, each refused at once, unless a test serves the fake, so no test
 * reaches a real provider. `listener` is the socket the server serves on and a client pointed at
 * it: `NodeHttpServer.layerTest` unless a test watches the Node server's requests. `deployment`
 * is development's, as the dev runner's, unless a test checks what Patchy Cloud refuses; people
 * sign in as development's entrypoints sign them in, with dev personas when the env sets their
 * secret and Clerk otherwise.
 */
export const server = (
  env: Record<string, string | undefined> = {},
  network: Layer.Layer<Server.DocumentNetwork> = ClientDocumentNetwork.layer,
  mail: Layer.Layer<Server.MailNetwork> = ImapNetwork.layer,
  models: Layer.Layer<Server.ModelProviders, never, ModelsSource.Signing> = ModelsSource.refusing,
  listener: typeof NodeHttpServer.layerTest = NodeHttpServer.layerTest,
  deployment: Layer.Layer<Deployment.Deployment> = Deployment.layerDevelopment
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const storageDir = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-server-" });
      return Server.layer.pipe(
        Layer.provide([network, mail, models]),
        Layer.provideMerge(personasOrClerk),
        Layer.provideMerge(deployment),
        Layer.provideMerge(listener),
        Layer.provideMerge(Teams.layer),
        Layer.provideMerge(Testing.layer()),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ...clerkEnv(),
              PATCHY_STORAGE_DIR: storageDir,
              PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
              // The logins `self-hosted/roles.sql` makes, so company databases get no more.
              PATCHY_COMPANY_DB_ADMIN_URL: inject("postgres").logins.provisioningUrl,
              PATCHY_COMPANY_DB_URL: inject("postgres").logins.dataUrl,
              PATCHY_CREDENTIAL_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`,
              // On in tests, as in the dev runner; production leaves it off.
              PATCHY_MODELS: "true",
              ...env
            })
          )
        )
      );
    })
  ).pipe(Layer.provide([NodeFileSystem.layer, NodeCrypto.layer, NodeCryptography.layer]));

/** One request to the server, as the socket sees it. */
export const send = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.execute(request));

/**
 * One request whose target goes on the wire exactly as written, dot segments and all, which fetch
 * and `HttpClient` would resolve first. `body`, when given, is sent as JSON.
 */
export const raw = (method: string, target: string, body?: unknown) =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("A TCP listener is expected.");
    return yield* Effect.callback<{
      readonly status: number;
      readonly location: string | undefined;
      readonly body: string;
    }>((resume) => {
      const sent = request(
        {
          host: "127.0.0.1",
          port: address.port,
          path: target,
          method,
          headers: body === undefined ? {} : { "content-type": "application/json" }
        },
        (response) => {
          let text = "";
          response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          response.on("end", () =>
            resume(
              Effect.succeed({
                status: response.statusCode ?? 0,
                location: response.headers.location,
                body: text
              })
            )
          );
        }
      );
      sent.end(body === undefined ? undefined : JSON.stringify(body));
      return Effect.sync(() => sent.destroy());
    });
  });

/** The status and decoded JSON body, for a response the test compares whole. */
export const answer = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.map(response.json, (body) => ({ status: response.status, body }));

export const html = (title: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><p>${title}</p></body></html>`;

export const publishBody = (body: Record<string, unknown>) => ({
  ...(body.patchId ? {} : { scope: "company" }),
  manifest: {
    manifestVersion: MANIFEST_VERSION,
    release: CURRENT_RELEASE,
    tier: 1,
    tables: {},
    files: {},
    uses: {}
  },
  publishKey: randomUUID(),
  metadata: {},
  ...body
});

export const publish = (token: string, body: Record<string, unknown>) =>
  send(
    HttpClientRequest.post("/api/publish").pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyJsonUnsafe(publishBody(body))
    )
  );
