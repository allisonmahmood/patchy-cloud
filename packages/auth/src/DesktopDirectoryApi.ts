/** A person's computers, scoped to their company. Only Desktop knows how to connect
 * or what the other computer will let it do. Cloud never contacts a published URL. */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import {
  BadRequest,
  Conflict,
  DesktopDirectory,
  DesktopDirectoryRequest,
  DesktopForbidden,
  PatchyApi,
  PayloadTooLarge,
  decodeBody,
  readBody,
  refuse
} from "@patchy/api";
import { Cryptography, Secrets } from "@patchy/core";
import * as AgentConnections from "./AgentConnections.js";
import * as Authorization from "./Authorization.js";
import * as OAuthMetadata from "./OAuthMetadata.js";
import * as Session from "./Session.js";

const decode = decodeBody(DesktopDirectoryRequest, { onExcessProperty: "error" });
const encodeHosts = Schema.encodeSync(Schema.fromJsonString(DesktopDirectory.fields.hosts));
const encodePrimary = Schema.encodeSync(Schema.fromJsonString(DesktopDirectory.fields.primary));
const owner = Schema.Struct({ userId: Schema.String, companyId: Schema.String });
const conflict = refuse(Conflict, { ok: false, error: "Directory changed. Read it again." });
const forbidden = refuse(DesktopForbidden, { ok: false, error: "Desktop request refused." });
const malformed = refuse(BadRequest, { ok: false, error: "Invalid directory request." });
const success = (body: typeof DesktopDirectory.Type | { proof: string } | { verified: true }) =>
  HttpServerResponse.jsonUnsafe(body, { headers: { "cache-control": "private, no-store" } });

export const layer = HttpApiBuilder.group(PatchyApi, "desktop", (handlers) =>
  Effect.gen(function* () {
    const desktop = yield* OAuthMetadata.desktopClient;
    const base = yield* Session.publicUrlConfig;
    const connections = yield* AgentConnections.AgentConnections;
    const crypto = yield* Cryptography.Cryptography;
    const sql = yield* SqlClient.SqlClient;

    const load = SqlSchema.findOneOption({
      Request: Schema.Struct({ ...owner.fields, lock: Schema.Boolean }),
      Result: DesktopDirectory,
      execute: ({ userId, companyId, lock }) => sql`
        SELECT user_id AS "userId", company_id AS "companyId", hosts, primary_assistant AS "primary"
        FROM desktop_directories WHERE user_id = ${userId} AND company_id = ${companyId}
        ${lock ? sql`FOR UPDATE` : sql``}`
    });

    const consume = SqlSchema.findOneOption({
      Request: Schema.Struct({
        ...owner.fields,
        environmentId: Schema.String,
        proofHash: Schema.String,
        proofKeyThumbprint: Schema.String
      }),
      Result: Schema.Struct({ connectionId: Schema.String }),
      execute: ({ userId, companyId, environmentId, proofHash, proofKeyThumbprint }) => sql`
        DELETE FROM desktop_proofs WHERE proof_hash = ${proofHash}
          AND user_id = ${userId} AND company_id = ${companyId}
          AND environment_id = ${environmentId} AND key_thumbprint = ${proofKeyThumbprint}
          AND expires_at > clock_timestamp()
        RETURNING connection_id AS "connectionId"`
    });

    const change = Effect.fn("DesktopDirectory.change")(function* (
      person: typeof owner.Type,
      connectionId: string,
      input: Exclude<typeof DesktopDirectoryRequest.Type, { action: "read" }>
    ) {
      const { userId, companyId } = person;
      // Even two first writers serialize on the same row. Removal invalidates
      // outstanding proofs under this lock, including across a later republish.
      yield* sql`INSERT INTO desktop_directories(user_id, company_id)
        VALUES (${userId}, ${companyId}) ON CONFLICT DO NOTHING`;
      const directory = yield* load({ ...person, lock: true }).pipe(
        Effect.flatMap(Effect.fromOption)
      );
      const { hosts, primary } = directory;
      switch (input.action) {
        case "proof": {
          if (!hosts.some((h) => h.environmentId === input.environmentId)) return conflict;
          const proof = `pdp_${yield* crypto.token(32)}`;
          yield* sql`DELETE FROM desktop_proofs WHERE expires_at <= now()`;
          yield* sql`INSERT INTO desktop_proofs
            (proof_hash, user_id, company_id, environment_id, key_thumbprint, connection_id, expires_at)
            VALUES (${yield* crypto.sha256(proof)}, ${userId}, ${companyId}, ${input.environmentId},
              ${input.proofKeyThumbprint}, ${connectionId}, clock_timestamp() + interval '1 minute')`;
          return success({ proof });
        }
        case "verify": {
          const used = yield* consume({
            ...person,
            environmentId: input.environmentId,
            proofHash: yield* crypto.sha256(input.proof),
            proofKeyThumbprint: input.proofKeyThumbprint
          });
          if (Option.isNone(used)) return forbidden;
          const issuer = yield* connections.current(used.value.connectionId);
          if (issuer?.user.id !== userId || issuer.company.id !== companyId) return forbidden;
          return success({ verified: true });
        }
        case "primary": {
          const next = input.primary;
          if (
            primary?.environmentId !== input.expected?.environmentId ||
            primary?.assistantId !== input.expected?.assistantId
          )
            return conflict;
          if (
            next &&
            !hosts.some(
              (h) =>
                h.environmentId === next.environmentId &&
                h.assistants.some((a) => a.id === next.assistantId)
            )
          )
            return conflict;
          yield* sql`UPDATE desktop_directories SET primary_assistant = ${next && encodePrimary(next)}::jsonb
            WHERE user_id = ${userId} AND company_id = ${companyId}`;
          return success({ ...directory, primary: next });
        }
        case "publish":
        case "remove": {
          const id = input.action === "publish" ? input.host.environmentId : input.environmentId;
          const next = hosts.filter((h) => h.environmentId !== id);
          if (input.action === "publish") {
            if (next.length >= 64)
              return refuse(Conflict, { ok: false, error: "Remove a computer first." });
            next.push(input.host);
            next.sort((a, b) => a.environmentId.localeCompare(b.environmentId));
          } else {
            yield* sql`DELETE FROM desktop_proofs WHERE user_id = ${userId} AND company_id = ${companyId}
              AND environment_id = ${id}`;
          }
          // Keep the explicit selection, even when its computer goes away.
          yield* sql`UPDATE desktop_directories SET hosts = ${encodeHosts(next)}::jsonb
            WHERE user_id = ${userId} AND company_id = ${companyId}`;
          return success({ ...directory, hosts: next });
        }
      }
    });

    return handlers.handleRaw("desktopDirectory", () =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        const identified = yield* Authorization.identify("work").pipe(
          Effect.provideService(AgentConnections.AgentConnections, connections)
        );
        if (Option.isNone(identified)) return Authorization.unauthorized;
        if (
          Option.isNone(desktop) ||
          (headers.origin !== undefined && headers.origin !== base.origin)
        )
          return forbidden;
        const identity = identified.value;
        const person = { userId: identity.user.id, companyId: identity.company.id };
        // A live OAuth bearer can lack this consent. Keep it usable for MCP and
        // signal a permission refusal, so Desktop won't try to refresh it.
        const consent = yield* sql`
          SELECT 1 FROM agent_consents c JOIN companies co ON co.id = c.directory_company_id
          WHERE c.connection_id = ${identity.agentConnection.id} AND c.client_id = ${desktop.value}
            AND c.user_id = ${person.userId} AND co.id = ${person.companyId} AND co.agent_access_on`;
        if (consent.length === 0) return forbidden;
        const input = yield* readBody(32 * 1024).pipe(Effect.flatMap(decode));
        if (input.action === "read") {
          const found = yield* load({ ...person, lock: false });
          return success(Option.getOrElse(found, () => ({ ...person, hosts: [], primary: null })));
        }
        if (input.action === "publish") {
          const { environmentId, label, url, assistants } = input.host;
          if (
            Secrets.scan({ environmentId, label, url }).length ||
            assistants.some(({ id, name }) => Secrets.scan({ id, name }).length)
          )
            return malformed;
        }
        return yield* sql.withTransaction(change(person, identity.agentConnection.id, input));
      }).pipe(
        Effect.catchTags({
          BodyTooLarge: () =>
            Effect.succeed(
              refuse(PayloadTooLarge, { ok: false, error: "Request body is too large." })
            ),
          MalformedBody: () => Effect.succeed(malformed),
          SqlError: Effect.die,
          SchemaError: Effect.die,
          NoSuchElementError: Effect.die
        })
      )
    );
  })
);
