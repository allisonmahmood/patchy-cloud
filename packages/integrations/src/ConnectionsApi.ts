import {
  ConnectionDetail,
  Connections,
  ConnectionUnavailable,
  CurrentIdentity,
  decodesIntegration,
  NotFound,
  PatchyApi,
  refuse,
  connectionName,
  integrationCalled,
  integrationNamed,
  type Integration
} from "@patchy/api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ConnectionStore from "./ConnectionStore.js";
import * as GithubSource from "./github/Source.js";

const encodeConnections = Schema.encodeSync(Connections);
const encodeDetail = Schema.encodeSync(ConnectionDetail);
const noStore = { headers: { "cache-control": "private, no-store" } };
const unavailable = (error: ConnectionStore.ConnectionStorageFailed) =>
  Effect.succeed(
    refuse(
      ConnectionUnavailable,
      { ok: false, code: error.code, error: error.message },
      noStore.headers
    )
  );

/** Where an admin resumes a role or its provider; only admins open it. */
const modelsPage = "/settings/integrations/models";

/**
 * A role's listing in discovery: its kind, and while it can serve, the add hint every connection
 * gets. Paused, or on a provider that's paused or unknown to this release, it reads as paused,
 * saying which and where an admin resumes it, never naming the provider.
 */
const roleListing = (row: ConnectionStore.ModelsConnection) =>
  ConnectionStore.serving(row)
    ? { kind: row.role.kind, hint: `patchy add models/${row.handle}` }
    : {
        kind: row.role.kind,
        status: "disconnected" as const,
        reason: "not_connected" as const,
        hint:
          row.status !== "connected"
            ? `It's paused. Ask an administrator to resume it at ${modelsPage}.`
            : row.role.provider === null
              ? "Its model provider isn't available on this server."
              : `Its model provider is paused. Ask an administrator to resume the provider at ${modelsPage}.`
      };

/**
 * Active members read safe metadata; administration remains browser-only. Only the integrations
 * the store reads are answered and offered: a model provider never is, nor a role while Models is
 * off, as an older release answers integrations it doesn't know. A caller names the integrations
 * it decodes, and a role is answered only to one that names `models`.
 */
export const layer = HttpApiBuilder.group(PatchyApi, "connections", (handlers) =>
  Effect.gen(function* () {
    const connections = yield* ConnectionStore.ConnectionStore;
    // GitHub is offered only while its App is configured.
    const github = Option.isSome((yield* GithubSource.Source).app);
    const detail = (
      integration: string,
      handle: string,
      decodes?: string | ReadonlyArray<string>
    ) =>
      Effect.gen(function* () {
        const identity = yield* CurrentIdentity;
        // Asked by either name. An integration it doesn't serve answers like an unknown handle, before any lookup, and
        // so does a role to a caller that can't read one, as a CLI from before Models.
        const known = connections.integrations.find(
          (name) =>
            name === integrationNamed(integration) &&
            (name !== "models" || decodesIntegration(decodes, "models"))
        );
        if (known === undefined)
          return yield* new ConnectionStore.ConnectionNotFound({
            companyId: identity.company.id,
            lookup: { integration, handle }
          });
        const found = yield* connections.detail(
          identity.company.id,
          known,
          handle,
          identity.user.id
        );
        return HttpServerResponse.jsonUnsafe(encodeDetail(found), noStore);
      }).pipe(
        Effect.catchTags({
          ConnectionStorageFailed: unavailable,
          ConnectionNotFound: (error) =>
            Effect.succeed(refuse(NotFound, { ok: false, error: error.message }, noStore.headers))
        })
      );
    return handlers
      .handle("listConnections", ({ query }) =>
        Effect.gen(function* () {
          const identity = yield* CurrentIdentity;
          // A caller names the integrations it decodes. CLIs from before PostHog decode Postgres
          // only: they send nothing, or release 10's `all`.
          const asked =
            query.integrations === undefined || query.integrations === "all"
              ? ["postgres"]
              : query.integrations.split(",");
          /**
           * A connection as this caller's `patchy add` takes it: a CLI from before an integration
           * had another name doesn't list that name, and knows only the stored one.
           */
          const addable = (row: { readonly integration: Integration; readonly handle: string }) =>
            asked.includes(integrationCalled(row.integration))
              ? connectionName(row)
              : `${row.integration}/${row.handle}`;
          const decoded = asked.map(integrationNamed);
          const shown = connections.integrations.filter(
            (integration) => decoded.includes(integration) && (integration !== "github" || github)
          );
          const rows = (yield* connections.list(identity.company.id, identity.user.id)).filter(
            (row) => shown.includes(row.integration)
          );
          return HttpServerResponse.jsonUnsafe(
            encodeConnections({
              connections: rows.map((row) => {
                const role = row.integration === "models" ? roleListing(row) : undefined;
                // An IMAP login its mail server refused fails every call until an admin fixes it, so it says so.
                const paused = row.integration === "imap" && row.display.paused !== undefined;
                // A GitHub account that suspended the App refuses every call until it's unsuspended there.
                const suspended =
                  row.integration === "github" &&
                  row.status === "connected" &&
                  row.suspendedAt !== null;
                return {
                  id: row.id,
                  handle: row.handle,
                  integration: row.integration,
                  description: row.description,
                  status: row.status,
                  ...(row.integration === "pidgeon" && row.display.test
                    ? { test: true as const }
                    : {}),
                  ...(paused ? { paused: true as const } : {}),
                  ...(suspended ? { suspended: true as const } : {}),
                  ...(role !== undefined
                    ? role
                    : row.status !== "connected"
                      ? {
                          reason: "not_connected" as const,
                          hint: "It's paused. Ask an administrator to resume it at /settings/integrations."
                        }
                      : paused
                        ? {
                            hint: "Its mail server refused the password, so every call fails auth_failed. Ask an administrator to replace the password or test it at /settings/integrations."
                          }
                        : suspended
                          ? {
                              hint: `The account suspended Patchy Cloud on GitHub, so every call fails source_unavailable until it's unsuspended there. patchy add ${addable(row)} still declares it.`
                            }
                          : { hint: `patchy add ${addable(row)}` })
                };
              }),
              ...(query.all
                ? {
                    offered: shown.map((integration) => ({
                      integration,
                      connected: rows.some(
                        (row) => row.integration === integration && ConnectionStore.serving(row)
                      )
                    }))
                  }
                : {})
            }),
            noStore
          );
        }).pipe(Effect.catchTags({ ConnectionStorageFailed: unavailable }), Effect.orDie)
      )
      .handle("getConnection", ({ params }) => detail("postgres", params.handle))
      .handle("getIntegrationConnection", ({ params, query }) =>
        detail(params.integration, params.handle, query.integrations)
      );
  })
);
