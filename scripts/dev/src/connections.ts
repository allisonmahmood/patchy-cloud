import { saved } from "./ProviderCatalog.js";
import { installationOf } from "./providers/github.js";
/**
 * A scenario's offline connections (`OfflineConnection`): rows written straight into the
 * database as connect saves them, with invented credentials sealed by the instance's own keys and
 * an invented snapshot, so the connections pages and the patches that declare them read them
 * without their integration. Nothing here reaches the network. `saveConnections` saves each one
 * connected before patches publish; `settleConnections` then leaves it in its scenario state.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Cryptography } from "@patchy/core";
import {
  AttioSource,
  ConnectionStore,
  StoreCatalog,
  CredentialKeys,
  GithubAccess,
  GithubConnection,
  GithubSource,
  ImapSource,
  Models
} from "@patchy/integrations";
import * as FakeModels from "@patchy/integrations/models-fake";
import {
  ids,
  type LiveConnection,
  type ModelRole,
  offlineConnections,
  type OfflineConnection,
  type Scenario
} from "./scenario.js";

const HOUR = 3_600_000;

/** A connection's id, stable so a resumed `up` finds the one it saved. */
export const connectionId = (scenario: Scenario, connection: OfflineConnection) =>
  `conn_env_${scenario.company.handle}_${connection.integration}_${connection.handle}`;

const Target = StoreCatalog.targets;
// Encoding checks a value against its schema's filters, so an invented one that breaks them fails
// here. The SQL takes the part of the JSON its column holds.
const targetJson = Schema.encodeSync(Schema.fromJsonString(Target));
const metadataJson = Schema.encodeSync(Schema.fromJsonString(ConnectionStore.Metadata));
const writableJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ writable: AttioSource.Display.fields.writable }))
);
const pausedJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ paused: ImapSource.Display.fields.paused }))
);
const attentionJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ attention: GithubConnection.Attention }))
);
/** An invented GitHub installation's id, the same for a connection on every `up`. */
/**
 * Saves each offline connection connected, as the publisher, the way connect saves one. A
 * connection already saved under its id is left be, so a resumed `up` changes nothing.
 */
export const saveConnections = Effect.fn("saveConnections")(
  function* (scenario: Scenario) {
    const sql = yield* SqlClient.SqlClient;
    const keys = yield* CredentialKeys.CredentialKeys;
    const cryptography = yield* Cryptography.Cryptography;
    const publisher = scenario.people.find((person) => person.key === scenario.publisher)!;
    const { companyId, userId } = ids(scenario, publisher);
    for (const connection of offlineConnections(scenario)) {
      const id = connectionId(scenario, connection);
      const { target, credentials, metadata } = saved(
        scenario,
        connection,
        yield* cryptography.token(24)
      );
      const sealed = yield* keys.encrypt(
        { companyId, id, integration: connection.integration },
        credentials
      );
      const inserted = yield* sql`INSERT INTO connections
      (id, company_id, integration, handle, description, mode, status, display, credentials, key_id,
       credential_revision, metadata_revision, created_by, last_tested_at, last_discovered_at)
      VALUES (${id}, ${companyId}, ${connection.integration}, ${connection.handle},
        ${connection.description}, 'company', 'connected', ${targetJson(target)}::jsonb -> 'display',
        ${sealed.credentials}, ${sealed.keyId}, 1, 1, ${userId}, now(), now())
      ON CONFLICT DO NOTHING RETURNING id`;
      if (inserted.length > 0)
        yield* sql`INSERT INTO connection_snapshots
        (company_id, connection_id, integration, revision, snapshot, created_at)
        VALUES (${companyId}, ${id}, ${connection.integration}, 1,
          ${metadataJson(metadata)}::jsonb -> 'snapshot', now())`;
      // A GitHub connection's installation is the company's, as a connect claims it.
      if (inserted.length > 0 && target.integration === "github") {
        yield* sql`INSERT INTO github_installations (installation_id)
          VALUES (${target.display.installationId}) ON CONFLICT DO NOTHING`;
        yield* sql`INSERT INTO github_installation_claims (installation_id, company_id)
          VALUES (${target.display.installationId}, ${companyId}) ON CONFLICT DO NOTHING`;
      }
    }
  },
  // Every connection with its snapshot, or none, so a resumed `up` never finds one without it.
  (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect))
);

/** The scenario's provider of a type's id, and a role's, stable so a resumed `up` finds them. */
export const modelsProviderId = (scenario: Scenario, provider: Models.Provider) =>
  `conn_env_${scenario.company.handle}_${provider}_main`;
export const modelRoleId = (scenario: Scenario, role: ModelRole) =>
  `conn_env_${scenario.company.handle}_models_${role.handle}`;

/**
 * A provider's invented credentials as its connect form would seal them: an Azure OpenAI key with
 * an invented resource's name beside it, a Bedrock one in `us-east-1` with AWS's example access key
 * id, an OpenAI-compatible one at the fake's gateway, and every other a key alone.
 */
const devCredentials = (
  scenario: Scenario,
  provider: Models.Provider,
  key: string
): Redacted.Redacted<string> => {
  switch (provider) {
    case "azure-openai":
      return Models.azureCredentials({ resource: `${scenario.company.handle}-dev`, key });
    case "bedrock":
      return Models.bedrockCredentials({
        region: "us-east-1",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: key
      });
    case "openai-compatible":
      return Models.openAiCompatibleCredentials({
        address: `https://${FakeModels.GATEWAY_HOST}/v1`,
        key
      });
    case "openai":
    case "anthropic":
    case "openrouter":
      return Redacted.make(key);
  }
};

/**
 * Saves the scenario's providers, one `main` of each type its model roles name, with invented keys
 * sealed by the instance's own keys (`devCredentials`), and each role on its provider, the rows the
 * store's connect and create write. A row already saved under its id is left be, so a resumed `up`
 * changes nothing.
 */
export const saveModels = Effect.fn("saveModels")(
  function* (scenario: Scenario) {
    const roles = scenario.models ?? [];
    if (roles.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const keys = yield* CredentialKeys.CredentialKeys;
    const cryptography = yield* Cryptography.Cryptography;
    const publisher = scenario.people.find((person) => person.key === scenario.publisher)!;
    const { companyId, userId } = ids(scenario, publisher);
    for (const provider of new Set(roles.map((role) => role.provider ?? "openai"))) {
      const providerId = modelsProviderId(scenario, provider);
      const key = `sk-dev-${yield* cryptography.token(24)}`;
      const sealed = yield* keys.encrypt(
        { companyId, id: providerId, integration: provider },
        devCredentials(scenario, provider, key)
      );
      yield* sql`INSERT INTO connections
        (id, company_id, integration, handle, description, mode, status, display, credentials,
          key_id, credential_revision, metadata_revision, created_by)
        VALUES (${providerId}, ${companyId}, ${provider}, 'main', '', 'company', 'connected', '{}',
          ${sealed.credentials}, ${sealed.keyId}, 1, 1, ${userId})
        ON CONFLICT DO NOTHING`;
    }
    for (const role of roles) {
      const id = modelRoleId(scenario, role);
      const inserted = yield* sql`INSERT INTO connections
        (id, company_id, integration, handle, description, mode, status, display, credentials,
          key_id, credential_revision, metadata_revision, created_by)
        VALUES (${id}, ${companyId}, 'models', ${role.handle}, ${role.description}, 'company',
          'connected', '{}', '', '', 1, 1, ${userId})
        ON CONFLICT DO NOTHING RETURNING id`;
      if (inserted.length === 0) continue;
      yield* sql`INSERT INTO model_roles (connection_id, company_id, kind, provider_id, model)
        VALUES (${id}, ${companyId}, ${role.kind},
          ${modelsProviderId(scenario, role.provider ?? "openai")}, ${role.model})`;
      yield* sql`INSERT INTO connection_snapshots
        (company_id, connection_id, integration, revision, snapshot, created_at)
        VALUES (${companyId}, ${id}, 'models', 1,
          ${metadataJson({ integration: "models", snapshot: { version: 1, kind: role.kind } })}::jsonb -> 'snapshot',
          now())`;
    }
  },
  // The provider with every role and its snapshot, or none of them.
  (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect))
);

/**
 * Leaves each offline connection in its scenario state, once patches that declare it have
 * published, as the store leaves one: paused is disconnected, an Attio key a Test found writable is
 * named and disconnected, and an IMAP login the server refused pauses it, connected. One that
 * keeps guests off says so.
 */
export const settleConnections = Effect.fn("settleConnections")(function* (scenario: Scenario) {
  const sql = yield* SqlClient.SqlClient;
  const publisher = scenario.people.find((person) => person.key === scenario.publisher)!;
  const { companyId, userId } = ids(scenario, publisher);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const ago = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(now - ms));
  for (const connection of offlineConnections(scenario)) {
    const id = connectionId(scenario, connection);
    const disconnect = sql`status = 'disconnected', credential_revision = credential_revision + 1`;
    if (connection.suspended === true && connection.integration === "github")
      yield* sql`UPDATE github_installations SET suspended_seen_at = now() - interval '12 minutes'
        WHERE installation_id = ${installationOf(scenario, connection)}`;
    if (connection.blockGuests === true)
      yield* sql`UPDATE connections SET block_guests = true
        WHERE id = ${id} AND company_id = ${companyId}`;
    if (connection.state === "paused")
      yield* sql`UPDATE connections SET ${disconnect}
        WHERE id = ${id} AND company_id = ${companyId} AND status = 'connected'`;
    else if (connection.state === "needs-attention" && connection.integration === "attio")
      yield* sql`UPDATE connections SET ${disconnect},
        display = display || ${writableJson({
          writable: {
            scopes: ["record_permission:read-write"],
            by: userId,
            at: ago(48 * HOUR),
            during: "test"
          }
        })}::jsonb
        WHERE id = ${id} AND company_id = ${companyId} AND status = 'connected'`;
    else if (
      connection.state === "needs-attention" &&
      connection.integration === "github" &&
      connection.reason !== "left"
    )
      yield* sql`UPDATE connections SET ${disconnect},
        display = display || ${attentionJson({
          attention:
            connection.reason === "permissions"
              ? {
                  reason: "permissions",
                  at: ago(26 * HOUR),
                  during: "test",
                  by: userId,
                  missing: ["actions"],
                  above: []
                }
              : { reason: "uninstalled", at: ago(5 * HOUR), during: "call" }
        })}::jsonb
        WHERE id = ${id} AND company_id = ${companyId} AND status = 'connected'`;
    else if (connection.state === "needs-attention" && connection.integration === "imap")
      yield* sql`UPDATE connections SET display = display || ${pausedJson({
        paused: { at: ago(3 * HOUR), reply: "AUTHENTICATIONFAILED", during: "call" }
      })}::jsonb
        WHERE id = ${id} AND company_id = ${companyId}`;
  }
});

/**
 * The `github` scenario's connection, seeded from the developer's development App: its
 * installation and repositories are read through the App, live, as connect checks and discovers
 * them, and saved as the publisher's, as connect saves one. GitHub's sign-in can't run here, so
 * nobody is shown administering anything: this is the developer's word for their own App. A
 * connection already saved under its id is left be.
 */
export const seedGithub = Effect.fn("seedGithub")(function* (
  scenario: Scenario,
  connection: Extract<LiveConnection, { readonly integration: "github" }>,
  seed: { readonly installationId: number; readonly repositoryIds: ReadonlyArray<number> },
  app: GithubSource.App
) {
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* CredentialKeys.CredentialKeys;
  const publisher = scenario.people.find((person) => person.key === scenario.publisher)!;
  const { companyId, userId } = ids(scenario, publisher);
  const id = `conn_env_${scenario.company.handle}_github_${connection.handle}`;
  const found = yield* sql`SELECT 1 FROM connections WHERE id = ${id}`;
  if (found.length > 0) return false;
  const inspected = yield* Effect.gen(function* () {
    const access = yield* GithubAccess.Access;
    return yield* access.inspect(seed.installationId, seed.repositoryIds, "the development App");
  }).pipe(
    Effect.provide(
      GithubAccess.layer.pipe(
        Layer.provide(
          Layer.effect(GithubSource.Source, GithubSource.makeWith(Option.some(app))).pipe(
            Layer.provide(FetchHttpClient.layer)
          )
        )
      )
    )
  );
  const display = {
    installationId: seed.installationId,
    account: inspected.account,
    repositories: inspected.repositories.map(({ id: repository, name, private: hidden }) => ({
      id: repository,
      name,
      private: hidden
    })),
    successes: 1
  };
  const sealed = yield* keys.encrypt(
    { companyId, id, integration: "github" },
    GithubConnection.credentials({
      installationId: seed.installationId,
      repositoryIds: seed.repositoryIds
    })
  );
  const metadata: ConnectionStore.Metadata = {
    integration: "github",
    snapshot: { version: 1, account: inspected.account, repositories: inspected.repositories }
  };
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO github_installations (installation_id)
        VALUES (${seed.installationId}) ON CONFLICT DO NOTHING`;
      yield* sql`INSERT INTO github_installation_claims (installation_id, company_id)
        VALUES (${seed.installationId}, ${companyId}) ON CONFLICT DO NOTHING`;
      yield* sql`INSERT INTO connections
        (id, company_id, integration, handle, description, mode, status, display, credentials, key_id,
         credential_revision, metadata_revision, created_by, last_tested_at, last_discovered_at)
        VALUES (${id}, ${companyId}, 'github', ${connection.handle}, ${connection.description},
          'company', 'connected', ${targetJson({ integration: "github", display })}::jsonb -> 'display',
          ${sealed.credentials}, ${sealed.keyId}, 1, 1, ${userId}, now(), now())`;
      yield* sql`INSERT INTO connection_snapshots
        (company_id, connection_id, integration, revision, snapshot, created_at)
        VALUES (${companyId}, ${id}, 'github', 1, ${metadataJson(metadata)}::jsonb -> 'snapshot', now())`;
    })
  );
  return true;
});
