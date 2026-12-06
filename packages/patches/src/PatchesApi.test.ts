import { assert, expect, it } from "@effect/vitest";
import { build } from "esbuild";
import { sha256 } from "../../../test/crypto.js";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { TestClock } from "effect/testing";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as SqlClient from "effect/sql/SqlClient";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { Analytics } from "@patchy/analytics";
import {
  Authorization,
  type Identity,
  PatchyApi,
  PatchesGroup,
  GuestRequest,
  ShareRequest,
  ForceRequest,
  DescriptionRequest,
  RollbackRequest,
  AudienceRefused,
  BadRequest,
  PublishCreated,
  PublishRequest,
  PublishUpdated,
  NotAdditive,
  PatchSummary,
  Shared,
  CURRENT_RELEASE,
  WIRE_VERSION,
  Manifest,
  integrations,
  sharedTableId,
  sharedStoreId,
  repoLimits,
  feedbackSwitchOn
} from "@patchy/api";
import { Companies, Looks, Teams, Users } from "@patchy/companies";
import { CompanyDatabases } from "@patchy/company-database";
import { ContentStore } from "@patchy/content-store";
import { Limits } from "@patchy/limits";
import { InvocationLog, RuntimeLog } from "@patchy/runtime";
import * as Testing from "@patchy/sql/testing";
import { Deployment } from "@patchy/core";
import { ConnectionStore, SqlConnectionStore, PostgresSource } from "@patchy/integrations";
import * as PostHogDouble from "../../integrations/src/test/posthog.js";
import * as PidgeonTest from "../../integrations/src/test/pidgeon.js";
import * as IntegrationsQuery from "../../integrations/src/test/integrationsQuery.js";
import * as Release45 from "../../integrations/src/test/release45Connections.js";
import * as Content from "./Content.js";
import * as GuestGrants from "./GuestGrants.js";
import * as Patches from "./Patches.js";
import * as PatchesApi from "./PatchesApi.js";
import * as PatchesConfig from "./PatchesConfig.js";
import * as DeletionSweep from "./DeletionSweep.js";
import * as Fixtures from "./test/fixtures.js";
import { readLookFixture } from "../../../test/look-fixtures.js";

const { admin, reader, sibling, uploader } = Fixtures.identities;

const memoryStore = Layer.sync(ContentStore.ContentStore, () => Fixtures.memoryStore().service);
const looks = Looks.layer.pipe(Layer.provide([NodeFileSystem.layer, NodePath.layer]));

const client = Fixtures.ownRouter(HttpApiTest.groups(PatchyApi, ["patches"]));
/** The patches API as `identity` calls it, with `integrations` set raw on every request. */
const rawClient = (identity: Identity, integrations: ReadonlyArray<string>) =>
  client.pipe(Effect.provide(IntegrationsQuery.rawIntegrations(identity.machine.id, integrations)));
const decodeNotAdditive = Schema.decodeUnknownEffect(NotAdditive);
const decodeAudienceRefused = Schema.decodeUnknownSync(AudienceRefused);
const decodeCreated = Schema.decodeUnknownSync(PublishCreated);
/**
 * The responses a CLI released before team audiences decodes: these schemas as they were then,
 * with a two-valued scope and no `audience`. A team patch must still read as one of its scopes.
 */
const releasedScope = Schema.Literals(["company", "public"]);
const released = {
  publish: Schema.decodeUnknownSync(
    Schema.Struct({ ...Struct.omit(PublishCreated.fields, ["audience"]), scope: releasedScope })
  ),
  list: Schema.decodeUnknownSync(
    Schema.Struct({
      patches: Schema.Array(
        Schema.Struct({ ...Struct.omit(PatchSummary.fields, ["audience"]), scope: releasedScope })
      )
    })
  ),
  share: Schema.decodeUnknownSync(
    Schema.Struct({ ...Struct.omit(Shared.fields, ["audience", "warnings"]), scope: releasedScope })
  ),
  refusal: Schema.decodeUnknownSync(
    Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })
  )
};

const html = (title: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><p>${title}</p></body></html>`;

type PublishPayload = Pick<PublishRequest, "html"> & Partial<PublishRequest>;
const publishRequest = (payload: PublishPayload) =>
  new PublishRequest({
    manifest: Fixtures.manifest,
    publishKey: crypto.randomUUID(),
    metadata: {},
    ...payload
  });
const publish = (payload: PublishPayload) =>
  Effect.flatMap(client, (api) => api.publish({ payload: publishRequest(payload) }));
/** A publish that declares `uses`: consuming connections or other patches is tier 2's. */
const consumingRequest = (payload: PublishPayload & Pick<PublishRequest, "manifest">) =>
  Effect.map(tier2Bundle, (server) =>
    publishRequest({
      ...payload,
      server,
      manifest: { ...payload.manifest, tier: 2, handlers: tier2Handlers }
    })
  );

/** Records a settled handler call in a published patch's log, initiated by the reader. */
const logCall = (
  published: { readonly patchId: string; readonly versionId: string },
  call: {
    readonly at: number;
    readonly outcome: InvocationLog.Finish["outcome"];
    readonly code?: string;
    readonly logLines?: InvocationLog.Finish["logLines"];
    /** The reader's worker agent made the call; absent for the reader's page. */
    readonly agent?: { readonly name: string };
    /** Who made the call, the reader unless another person did. */
    readonly viewerId?: string;
  }
) =>
  Effect.gen(function* () {
    const id = `inv_${crypto.randomUUID()}`;
    const log = yield* InvocationLog.InvocationLog;
    yield* log.begin({
      id,
      companyId: uploader.company.id,
      patchId: published.patchId,
      versionId: published.versionId,
      handler: "leads.import",
      kind: "action",
      initiatingViewerId: call.viewerId ?? reader.user.id,
      agent: call.agent ?? null,
      parentId: null,
      correlationId: `cor_${id}`,
      startedAt: call.at,
      deadline: call.at + 60_000,
      argsBytes: 2
    });
    yield* log.finish({
      id,
      outcome: call.outcome,
      outcomeCode: call.code ?? null,
      settledAt: call.at + 5,
      durationMs: 5,
      guestMs: 3,
      dbMs: 1,
      callbacks: 1,
      resultBytes: 0,
      attempts: 1,
      logLines: call.logLines ?? [],
      replyDelivered: true
    });
    return id;
  });

const events: Analytics.AnalyticsEvent[] = [];
const recordingAnalytics = Layer.succeed(
  Analytics.Analytics,
  Analytics.Analytics.of({
    track: (event) => Effect.sync(() => void events.push(event))
  })
);
/** The lifecycle events reported about one patch, in order, without its publishes. */
const lifecycleEvents = (patchId: string) =>
  events.filter(
    (event) =>
      event.name !== "patch.created" &&
      event.name !== "patch.updated" &&
      "patchId" in event.properties &&
      event.properties.patchId === patchId
  );

const layer = Layer.mergeAll(PatchesApi.layer, HttpServer.layerServices).pipe(
  Layer.provideMerge(Fixtures.authorization),
  Layer.provideMerge(feedbackSwitchOn),
  Layer.provideMerge(Layer.mergeAll(Content.layer, Limits.layer)),
  Layer.provideMerge(
    Layer.mergeAll(GuestGrants.layer.pipe(Layer.provideMerge(Patches.layer)), looks, memoryStore)
  ),
  Layer.provideMerge(recordingAnalytics),
  Layer.provideMerge(
    Layer.mergeAll(InvocationLog.layer, Layer.merge(Users.layer, Teams.layer), Companies.layer)
  ),
  Layer.provideMerge(Fixtures.database),
  Layer.provide([
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        PATCHY_PUBLIC_BASE_URL: "https://patchy.example/",
        PATCHY_PATCH_CREATE_RATE_LIMIT_PER_MINUTE: "3",
        PATCHY_LIVE_PATCHES_PER_USER: "2"
      })
    ),
    Deployment.layerDevelopment
  ])
);

it.layer(layer)("patches group", (it) => {
  it.effect("creates with 201 and updates with 200, on the configured public origin", () =>
    Effect.gen(function* () {
      const created = yield* publish({
        html: html("First"),
        metadata: { filename: "Launch Plan.HTML" }
      }).pipe(
        Effect.provide(Fixtures.as(uploader)),
        // The request event provides the CLI its Patchy-Cli header named.
        Effect.provideService(Analytics.CurrentCli, { cliVersion: "0.0.1", agent: "claude-code" })
      );
      assert.instanceOf(created, PublishCreated);
      assert.strictEqual(created.title, "First");
      assert.strictEqual(created.scope, "company");
      assert.deepStrictEqual(created.audience, { kind: "company" });
      assert.strictEqual(created.name, "launch-plan");
      assert.strictEqual(
        created.address,
        `https://patchy.example/${uploader.company.handle}/launch-plan`
      );
      assert.strictEqual(created.publicUrl, created.address);
      assert.deepStrictEqual(created.warnings, []);

      const updated = yield* publish({
        html: html("Second"),
        patchId: created.patchId,
        scope: "public"
      }).pipe(Effect.provide(Fixtures.as(sibling)));
      assert.instanceOf(updated, PublishUpdated);
      assert.strictEqual(updated.versionNumber, 2);
      assert.strictEqual(updated.scope, "public");
      assert.strictEqual(updated.name, created.name);
      assert.strictEqual(updated.address, created.address);

      const preserved = yield* publish({ html: html("Third"), patchId: created.patchId }).pipe(
        Effect.provide(Fixtures.as(sibling))
      );
      assert.strictEqual(preserved.scope, "public");
      const restricted = yield* publish({
        html: html("Fourth"),
        patchId: created.patchId,
        scope: "company",
        manifest: { ...Fixtures.manifest, name: "launch-notes" }
      }).pipe(Effect.provide(Fixtures.as(uploader)));
      assert.strictEqual(restricted.scope, "company");
      assert.deepStrictEqual(
        events.flatMap((event) =>
          (event.name === "patch.created" || event.name === "patch.updated") &&
          event.properties.patchId === created.patchId
            ? [
                [
                  event.name,
                  event.companyId,
                  event.properties.ownerUserId,
                  event.properties.scope,
                  event.properties.cliVersion,
                  event.properties.agent
                ]
              ]
            : []
        ),
        [
          [
            "patch.created",
            uploader.company.id,
            uploader.user.id,
            "company",
            "0.0.1",
            "claude-code"
          ],
          ["patch.updated", uploader.company.id, uploader.user.id, "public", undefined, undefined],
          ["patch.updated", uploader.company.id, uploader.user.id, "public", undefined, undefined],
          ["patch.updated", uploader.company.id, uploader.user.id, "company", undefined, undefined]
        ]
      );
      // Only the updates that moved the scope report a sharing change; the create carries its own.
      const change = { patchId: created.patchId, ownerUserId: uploader.user.id, byAdmin: false };
      assert.deepStrictEqual(lifecycleEvents(created.patchId), [
        {
          name: "patch.shared",
          principalId: uploader.user.id,
          companyId: uploader.company.id,
          properties: { ...change, scope: "public", previousScope: "company" }
        },
        {
          name: "patch.shared",
          principalId: uploader.user.id,
          companyId: uploader.company.id,
          properties: { ...change, scope: "company", previousScope: "public" }
        }
      ]);

      const served = Option.getOrThrow(yield* (yield* Patches.Patches).find(created.patchId));
      assert.strictEqual(served.patch.audience.kind, "company");
      assert.strictEqual(restricted.name, "launch-notes");
      assert.strictEqual(served.patch.name, restricted.name);
      assert.strictEqual(served.patch.companyHandle, uploader.company.handle);
      assert.deepStrictEqual(
        {
          ...Option.getOrThrow(
            yield* (yield* Patches.Patches).resolveName(uploader.company.handle, created.name)
          )
        },
        { patchId: created.patchId, name: restricted.name, current: false }
      );
      assert.include(yield* (yield* Content.Content).read(served.version), "Fourth");
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const outsider = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const viewer = { companyId: uploader.company.id, actorId: admin.user.id };
      const t = yield* (yield* Teams.Teams).create({ ...viewer, name: "API audience recovery" });
      yield* (yield* Teams.Teams).setMemberships({
        ...viewer,
        teamId: t.id,
        add: [uploader.user.id]
      });
      const restrictedAudience = yield* owner.share({
        params: { patchId: created.patchId },
        payload: new ShareRequest({ audience: { kind: "teams", teamIds: [t.id] } })
      });
      // Clients released before team audiences read `company`; the audience names the team.
      assert.equal(restrictedAudience.scope, "company");
      assert.deepStrictEqual(restrictedAudience.audience, {
        kind: "teams",
        teams: [{ id: t.id, name: t.name }]
      });
      // A scope alone, as those clients send, never widens it.
      const upgrade = yield* owner.share({
        params: { patchId: created.patchId },
        payload: new ShareRequest({ scope: "company" }),
        responseMode: "response-only"
      });
      assert.equal(upgrade.status, 400);
      assert.equal(decodeAudienceRefused(yield* upgrade.json).code, "upgrade_required");
      yield* (yield* Teams.Teams).setMemberships({
        ...viewer,
        teamId: t.id,
        remove: [uploader.user.id]
      });
      const lost = yield* owner.share({
        params: { patchId: created.patchId },
        payload: new ShareRequest({ scope: "company" }),
        responseMode: "response-only"
      });
      assert.equal(lost.status, 400);
      assert.equal(decodeAudienceRefused(yield* lost.json).code, "owner_access_lost");
      const hidden = yield* outsider.share({
        params: { patchId: created.patchId },
        payload: new ShareRequest({ scope: "company" }),
        responseMode: "response-only"
      });
      assert.equal(hidden.status, 404);
      yield* (yield* Teams.Teams).setMemberships({
        ...viewer,
        teamId: t.id,
        add: [uploader.user.id]
      });
      const invalid = yield* owner.share({
        params: { patchId: created.patchId },
        payload: new ShareRequest({ audience: { kind: "teams", teamIds: ["unknown-team"] } }),
        responseMode: "response-only"
      });
      assert.equal(invalid.status, 400);
      assert.equal(decodeAudienceRefused(yield* invalid.json).code, "invalid_audience_teams");
    })
  );

  it.effect(
    "creates public patches and lets another machine of the owner share them both ways",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const sameUser = yield* client.pipe(Effect.provide(Fixtures.as(sibling)));
        const created = yield* owner.publish({
          payload: publishRequest({ html: html("Public"), scope: "public" })
        });
        assert.strictEqual(created.scope, "public");
        const patches = yield* Patches.Patches;
        assert.strictEqual(
          Option.getOrThrow(yield* patches.find(created.patchId)).patch.audience.kind,
          "public"
        );

        const params = { patchId: created.patchId };
        // Sharing to the scope it already has changes nothing and reports nothing.
        for (const scope of ["company", "public", "public"] as const) {
          const shared = yield* sameUser.share({ params, payload: new ShareRequest({ scope }) });
          assert.deepStrictEqual(
            { ...shared },
            {
              ok: true,
              patchId: created.patchId,
              scope,
              audience: { kind: scope },
              publicUrl: created.publicUrl
            }
          );
          assert.strictEqual(
            Option.getOrThrow(yield* patches.find(created.patchId)).patch.audience.kind,
            scope
          );
        }
        const change = { patchId: created.patchId, ownerUserId: uploader.user.id, byAdmin: false };
        assert.deepStrictEqual(lifecycleEvents(created.patchId), [
          {
            name: "patch.shared",
            principalId: uploader.user.id,
            companyId: uploader.company.id,
            properties: { ...change, scope: "company", previousScope: "public" }
          },
          {
            name: "patch.shared",
            principalId: uploader.user.id,
            companyId: uploader.company.id,
            properties: { ...change, scope: "public", previousScope: "company" }
          }
        ]);
      })
  );

  it.effect("rejects null or unknown scopes on publish and share", () =>
    Effect.gen(function* () {
      for (const scope of [null, "everyone"]) {
        const malformedScope = HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
          next(
            request.pipe(
              HttpClientRequest.bearerToken(uploader.machine.id),
              HttpClientRequest.bodyJsonUnsafe(
                request.url.endsWith("/share")
                  ? { scope }
                  : { ...publishRequest({ html: html("Invalid scope") }), scope }
              )
            )
          )
        );
        const api = yield* client.pipe(
          Effect.provide(malformedScope),
          Effect.provide(
            Layer.fresh(
              PatchesApi.layer.pipe(Layer.provide(Limits.layer), Layer.provide(publishConfig()))
            )
          )
        );
        const publishResponse = yield* api.publish({
          payload: publishRequest({ html: html("Invalid scope") }),
          responseMode: "response-only"
        });
        assert.strictEqual(publishResponse.status, 400);
        expect(yield* publishResponse.json).toEqual({ ok: false, error: expect.any(String) });
        const shareResponse = yield* api.share({
          params: { patchId: "abcdefabcdef" },
          payload: new ShareRequest({ scope: "company" }),
          responseMode: "response-only"
        });
        assert.strictEqual(shareResponse.status, 400);
        expect(yield* shareResponse.json).toEqual({ ok: false, error: expect.any(String) });
      }
    })
  );

  it.effect(
    "throttles creates per machine and keeps the owner's quota across machine changes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2026, 0, 1));
        const as = Fixtures.as(Fixtures.identities.quota);
        const first = yield* publish({ html: html("One") }).pipe(Effect.provide(as));
        yield* publish({ html: html("Two") }).pipe(Effect.provide(as));
        const quota = yield* publish({ html: html("Three") }).pipe(Effect.provide(as), Effect.flip);
        assert.include(quota, { ok: false, code: "live_patch_quota_exceeded", quota: 2 });
        const asSibling = Fixtures.as(Fixtures.identities.quotaSibling);
        const newMachineQuota = yield* publish({ html: html("New machine") }).pipe(
          Effect.provide(asSibling),
          Effect.flip
        );
        assert.include(newMachineQuota, { ok: false, code: "live_patch_quota_exceeded", quota: 2 });
        // The bucket is spent before the quota is counted.
        const throttled = yield* publish({ html: html("Four") }).pipe(
          Effect.provide(as),
          Effect.flip
        );
        assert.include(throttled, { ok: false, code: "rate_limited", retryAfterSeconds: 60 });
        // An update costs nothing against either.
        const updated = yield* publish({ html: html("Still one"), patchId: first.patchId }).pipe(
          Effect.provide(asSibling)
        );
        assert.strictEqual(updated.versionNumber, 2);

        // Deleting one returns its slot.
        yield* TestClock.adjust("1 minute");
        const api = yield* client.pipe(Effect.provide(as));
        yield* api.delete({ params: { patchId: first.patchId }, query: {} });
        yield* publish({ html: html("Three again") }).pipe(Effect.provide(as));
      })
  );
});

const publishConfig = (
  release = CURRENT_RELEASE,
  quota = 100,
  publishLimit = 100,
  createLimit = 100,
  bounds: Readonly<Record<string, string>> = {}
) =>
  Layer.mergeAll(
    Layer.succeed(PatchesConfig.release, release),
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        PATCHY_PUBLIC_BASE_URL: "https://patchy.example",
        PATCHY_PATCH_CREATE_RATE_LIMIT_PER_MINUTE: String(createLimit),
        PATCHY_AUTHENTICATED_PUBLISH_RATE_LIMIT_PER_MINUTE: String(publishLimit),
        PATCHY_LIVE_PATCHES_PER_USER: String(quota),
        ...bounds
      })
    ),
    Deployment.layerDevelopment
  );
const publishLayer = Layer.mergeAll(PatchesApi.layer, HttpServer.layerServices).pipe(
  Layer.provideMerge(Fixtures.authorization),
  Layer.provideMerge(feedbackSwitchOn),
  Layer.provideMerge(Layer.mergeAll(Content.layer, Limits.layer)),
  Layer.provideMerge(
    Layer.mergeAll(GuestGrants.layer.pipe(Layer.provideMerge(Patches.layer)), looks, memoryStore)
  ),
  Layer.provideMerge(recordingAnalytics),
  Layer.provideMerge(
    Layer.mergeAll(InvocationLog.layer, Layer.merge(Users.layer, Teams.layer), Companies.layer)
  ),
  Layer.provideMerge(Fixtures.database),
  Layer.provide(publishConfig())
);

const lifecycleSocketLayer = HttpRouter.serve(
  HttpApiBuilder.layer(HttpApi.make("patchy").add(PatchesGroup)),
  { disableLogger: true, disableListenLog: true }
).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(publishLayer));

it.layer(Layer.fresh(lifecycleSocketLayer))("owner lifecycle body bounds on a socket", (it) => {
  // Every lifecycle route reads its body through one bounded reader. The
  // description route is the one whose padding can sit inside the field.
  it.effect("bounds description bodies before mutation and accepts an ordinary request", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const created = yield* owner.publish({
        payload: publishRequest({
          html: html("Bounded description"),
          manifest: { ...Fixtures.manifest, description: "Original description" }
        })
      });
      const http = yield* HttpClient.HttpClient;
      const sql = yield* SqlClient.SqlClient;
      const patches = yield* Patches.Patches;
      const snapshot = sql`
        SELECT current_version_id, description, description_updated_at,
          retired_at, deleted_at, last_changed_at
        FROM patches WHERE id = ${created.patchId}`;
      const before = yield* snapshot;
      const description = String.fromCodePoint(0x20000).repeat(500);
      const padded = JSON.stringify({ description: " ".repeat(4 * 1024 * 1024) + description });
      const bytes = new TextEncoder().encode(padded);
      const request = HttpClientRequest.make("PUT")(
        `/api/patches/${created.patchId}/description`
      ).pipe(HttpClientRequest.bearerToken(uploader.machine.id));

      const declared = yield* http.execute(
        request.pipe(HttpClientRequest.bodyText(padded, "application/json"))
      );
      assert.strictEqual(declared.status, 413);
      expect(yield* declared.json).toEqual({ ok: false, error: expect.any(String) });
      assert.deepStrictEqual(yield* snapshot, before);

      const chunked = request.pipe(
        HttpClientRequest.bodyStream(
          Stream.fromIterable([bytes.subarray(0, 1024), bytes.subarray(1024)]),
          { contentType: "application/json" }
        )
      );
      // An undeclared body that crosses the cap stops being read and answers as malformed.
      const cut = yield* http.execute(chunked);
      assert.strictEqual(cut.status, 400);
      expect(yield* cut.json).toEqual({ ok: false, error: "Malformed request body." });
      assert.deepStrictEqual(yield* snapshot, before);

      for (const malformed of ["{", '{"description":null}']) {
        const response = yield* http.execute(
          request.pipe(HttpClientRequest.bodyText(malformed, "application/json"))
        );
        assert.strictEqual(response.status, 400);
        expect(yield* response.json).toEqual({ ok: false, error: expect.any(String) });
      }
      assert.deepStrictEqual(yield* snapshot, before);

      const accepted = yield* http.execute(
        request.pipe(HttpClientRequest.bodyJsonUnsafe({ description }))
      );
      assert.strictEqual(accepted.status, 200);
      expect(yield* accepted.json).toMatchObject({ ok: true, patchId: created.patchId });
      const current = Option.getOrThrow(yield* patches.find(created.patchId));
      assert.strictEqual(current.patch.description, description);
      assert.strictEqual(current.version.id, created.versionId);
      assert.isTrue(Option.isNone(yield* patches.find(created.patchId, 2)));
    })
  );
});

it.layer(Layer.fresh(publishLayer))("owner lifecycle over machine tokens", (it) => {
  it.effect("retires, describes, restores, rolls back and deletes without replacing versions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 0, 1));
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const first = yield* owner.publish({
        payload: publishRequest({
          html: html("Lifecycle first"),
          manifest: { ...Fixtures.manifest, description: "  Tracks\u2003orders.  " }
        })
      });
      assert.strictEqual(first.description, "Tracks orders.");
      assert.strictEqual(first.descriptionUpdatedAt, "2026-01-01T00:00:00.000Z");
      const params = { patchId: first.patchId };
      yield* TestClock.adjust("1 minute");
      const second = yield* owner.publish({
        payload: publishRequest({ ...params, html: html("Lifecycle second") })
      });
      assert.strictEqual(second.description, first.description);
      assert.strictEqual(second.descriptionUpdatedAt, first.descriptionUpdatedAt);
      const retired = yield* owner.retire({ params, payload: new ForceRequest({}) });
      expect(retired).toMatchObject({
        ok: true,
        ...params,
        state: "retired",
        retiredAt: "2026-01-01T00:01:00.000Z"
      });
      const patches = yield* Patches.Patches;
      assert.isTrue(Option.isNone(yield* patches.find(first.patchId)));
      const described = yield* owner.describe({
        params,
        payload: new DescriptionRequest({ description: "<b>Tracks</b>\n\torders." })
      });
      assert.strictEqual(described.description, "<b>Tracks</b> orders.");
      const detail = yield* owner.detail({
        params: { patchRef: first.patchId },
        query: { state: "all" }
      });
      assert.strictEqual(detail.description, "<b>Tracks</b> orders.");
      assert.strictEqual(detail.descriptionUpdatedAt, "2026-01-01T00:01:00.000Z");
      expect(yield* owner.restore({ params, payload: new ForceRequest({}) })).toMatchObject({
        ok: true,
        ...params,
        state: "live"
      });
      expect(
        yield* owner.rollback({ params, payload: new RollbackRequest({ versionNumber: 1 }) })
      ).toMatchObject({
        ok: true,
        ...params,
        currentVersion: 1,
        address: first.address
      });
      const rolledBack = Option.getOrThrow(yield* patches.find(first.patchId));
      assert.strictEqual(rolledBack.version.id, first.versionId);
      assert.strictEqual(rolledBack.patch.description, described.description);
      const next = yield* owner.publish({
        payload: publishRequest({ ...params, html: html("After rollback") })
      });
      assert.strictEqual(next.versionNumber, 3);
      assert.strictEqual(next.description, described.description);
      assert.strictEqual(next.descriptionUpdatedAt, described.descriptionUpdatedAt);
      const deleted = yield* owner.delete({ params, query: {} });
      expect(deleted).toMatchObject({
        ok: true,
        ...params,
        state: "deleted",
        deletedAt: "2026-01-01T00:01:00.000Z",
        purgeAt: "2026-01-31T00:01:00.000Z"
      });
      yield* owner.restore({ params, payload: new ForceRequest({}) });
      assert.strictEqual(
        Option.getOrThrow(yield* patches.find(first.patchId)).version.id,
        next.versionId
      );
      const envelope = { principalId: uploader.user.id, companyId: uploader.company.id };
      const change = { patchId: first.patchId, ownerUserId: uploader.user.id, byAdmin: false };
      // Each change reports once; describing is not a lifecycle change.
      assert.deepStrictEqual(lifecycleEvents(first.patchId), [
        { name: "patch.retired", ...envelope, properties: change },
        { name: "patch.restored", ...envelope, properties: { ...change, from: "retired" } },
        {
          name: "patch.rolled_back",
          ...envelope,
          properties: { ...change, versionNumber: 1, fromVersionNumber: 2 }
        },
        { name: "patch.deleted", ...envelope, properties: change },
        { name: "patch.restored", ...envelope, properties: { ...change, from: "deleted" } }
      ]);
    })
  );

  it.effect("shares an owned patch with someone at another company, and says why it won't", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const nonOwner = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      const created = yield* owner.publish({ payload: publishRequest({ html: html("Guests") }) });
      const params = { patchId: created.patchId };
      const companies = yield* Companies.Companies;
      const jo = yield* companies.create({
        handle: "guest-share",
        name: "Pine Studio",
        clerkUserId: "user_guest_share",
        email: "jo@guest-share.example",
        userName: "Jo"
      });
      const gone = yield* companies.create({
        handle: "guest-gone",
        name: "Gone Co",
        clerkUserId: "user_guest_gone",
        email: "lee@guest-gone.example",
        userName: "Lee"
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${gone.user.id}`;
      const add = (email: string, api = owner) =>
        api.addGuest({
          params,
          query: {},
          payload: new GuestRequest({ email }),
          responseMode: "response-only"
        });

      // A deactivated account answers as an unknown one does, so no company's state shows.
      for (const [email, status, code] of [
        ["nobody@nowhere.example", 422, "not_on_patchy"],
        [gone.user.email, 422, "not_on_patchy"],
        [admin.user.email, 409, "already_member"]
      ] as const) {
        const refused = yield* add(email);
        assert.strictEqual(refused.status, status);
        expect(yield* refused.json).toMatchObject({ ok: false, code });
      }
      const notOwner = yield* add(jo.user.email, nonOwner);
      assert.strictEqual(notOwner.status, 403);
      expect(yield* notOwner.json).toMatchObject({ code: "not_owner" });
      assert.deepStrictEqual((yield* owner.listGuests({ params })).guests, []);

      const shared = yield* owner.addGuest({
        params,
        query: {},
        payload: new GuestRequest({ email: "Jo@Guest-Share.example" })
      });
      assert.strictEqual(shared.address, created.publicUrl);
      assert.deepInclude(shared.guest, {
        userId: jo.user.id,
        name: "Jo",
        email: "jo@guest-share.example",
        company: { name: "Pine Studio" }
      });
      // Sharing again keeps the grant as it was.
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(
        (yield* owner.addGuest({
          params,
          query: {},
          payload: new GuestRequest({ email: jo.user.email })
        })).guest,
        shared.guest
      );
      assert.deepStrictEqual((yield* owner.listGuests({ params })).guests, [shared.guest]);

      // Removing by email ends it; again, by id, there's no one to remove.
      const remove = (guest: string) => owner.removeGuest({ params: { ...params, guest } });
      assert.isTrue((yield* remove(jo.user.email)).removed);
      assert.isFalse((yield* remove(jo.user.id)).removed);
      assert.deepStrictEqual((yield* owner.listGuests({ params })).guests, []);

      // Sharing again after a removal brings them back, as of now.
      yield* TestClock.adjust("1 hour");
      const back = yield* owner.addGuest({
        params,
        query: {},
        payload: new GuestRequest({ email: jo.user.email })
      });
      assert.notStrictEqual(back.guest.grantedAt, shared.guest.grantedAt);
      assert.deepStrictEqual((yield* owner.listGuests({ params })).guests, [back.guest]);

      // A retired patch answers its state, never not found, and keeps its guests.
      yield* owner.retire({ params, payload: new ForceRequest({}) });
      const retired = yield* add(jo.user.email);
      assert.strictEqual(retired.status, 409);
      expect(yield* retired.json).toMatchObject({ code: "wrong_state", state: "retired" });
      assert.deepStrictEqual((yield* owner.listGuests({ params })).guests, [back.guest]);
    })
  );

  it.effect("returns each owner refusal before inspecting invalid publish bytes", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const nonOwner = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      const patches = yield* Patches.Patches;
      const store = yield* ContentStore.ContentStore;
      for (const state of ["live", "retired", "deleted"] as const) {
        const created = yield* owner.publish({
          payload: publishRequest({ html: html(`Owner refusal ${state}`) })
        });
        const params = { patchId: created.patchId };
        if (state === "retired") yield* owner.retire({ params, payload: new ForceRequest({}) });
        if (state === "deleted") yield* owner.delete({ params, query: {} });
        const before = yield* Stream.runCollect(store.list("patches/"));
        const options = { params, responseMode: "response-only" as const };
        for (const response of [
          yield* nonOwner.publish({
            payload: publishRequest({
              ...params,
              html: "<script>bad()</script>",
              manifest: { ...Fixtures.manifest, release: "not-current" }
            }),
            responseMode: "response-only"
          }),
          yield* nonOwner.retire({ ...options, payload: new ForceRequest({}) }),
          yield* nonOwner.delete({ ...options, query: {} }),
          yield* nonOwner.restore({ ...options, payload: new ForceRequest({}) }),
          yield* nonOwner.rollback({
            ...options,
            payload: new RollbackRequest({ versionNumber: 999 })
          }),
          yield* nonOwner.describe({
            ...options,
            payload: new DescriptionRequest({ description: "\u0000" })
          }),
          yield* nonOwner.share({ ...options, payload: new ShareRequest({ scope: "public" }) })
        ]) {
          assert.strictEqual(response.status, 403);
          expect(yield* response.json).toMatchObject({
            ok: false,
            code: "not_owner",
            owner: { id: uploader.user.id, name: uploader.user.name }
          });
        }
        if (state !== "live") {
          const response = yield* owner.publish({
            payload: publishRequest({ ...params, html: "<script>bad()</script>" }),
            responseMode: "response-only"
          });
          assert.strictEqual(response.status, 409);
          expect(yield* response.json).toMatchObject({
            code: state === "retired" ? "patch_retired" : "patch_deleted",
            ...(state === "deleted" ? { purgeAt: expect.any(String) } : {})
          });
        }
        assert.deepStrictEqual(yield* Stream.runCollect(store.list("patches/")), before);
        assert.strictEqual(Option.isSome(yield* patches.find(created.patchId)), state === "live");
        // Only the owner's own change reports; every refusal reports nothing.
        assert.deepStrictEqual(
          lifecycleEvents(created.patchId).map((event) => event.name),
          { live: [], retired: ["patch.retired"], deleted: ["patch.deleted"] }[state]
        );
      }
    })
  );

  it.effect("reports wrong states, unavailable versions and the recovery deadline", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const created = yield* owner.publish({
        payload: publishRequest({ html: html("State gates") })
      });
      const params = { patchId: created.patchId };
      const live = yield* owner.restore({
        params,
        payload: new ForceRequest({}),
        responseMode: "response-only"
      });
      assert.strictEqual(live.status, 409);
      assert.include(yield* live.json, { code: "wrong_state", state: "live" });
      const absent = yield* owner.rollback({
        params,
        payload: new RollbackRequest({ versionNumber: 999 }),
        responseMode: "response-only"
      });
      assert.strictEqual(absent.status, 422);
      assert.include(yield* absent.json, { code: "version_unavailable" });
      const deleted = yield* owner.delete({ params, query: {} });
      yield* TestClock.adjust("30 days");
      assert.include(
        yield* owner.restore({ params, payload: new ForceRequest({}) }).pipe(Effect.flip),
        {
          code: "patch_deleted",
          purgeAt: deleted.purgeAt
        }
      );
    })
  );

  it.effect("keeps a person's icon across publishes and reveals the latest drawing on reset", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const patches = yield* Patches.Patches;
      const original = { glyph: "chart", tint: "mint" };
      const { patchId } = yield* owner.publish({
        payload: publishRequest({ html: html("Numbers"), metadata: { icon: original } })
      });
      const current = Effect.map(patches.find(patchId), (found) => Option.getOrThrow(found).patch);
      assert.deepStrictEqual((yield* current).publishedIcon, original);
      const actor = { userId: uploader.user.id, admin: false };
      const picked = { glyph: "receipt", tint: "yellow" };
      yield* patches.setIcon(patchId, { userId: admin.user.id, admin: true }, picked, null);
      const icon = { path: "M2 2H22V22H2Z", cutout: "M7 12H17", tint: "#bbedff" };
      const updated = yield* owner.publish({
        payload: publishRequest({ patchId, html: html("Numbers v2"), metadata: { icon } })
      });
      assert.include(updated.warnings.join(" "), "icon chosen in Patchy");
      const unchanged = yield* owner.publish({
        payload: publishRequest({ patchId, html: html("Numbers v3"), metadata: { icon } })
      });
      assert.notInclude(unchanged.warnings.join(" "), "icon chosen in Patchy");
      yield* owner.publish({ payload: publishRequest({ patchId, html: html("Legacy CLI") }) });
      yield* owner.rollback({
        params: { patchId },
        payload: new RollbackRequest({ versionNumber: 1 })
      });
      expect(yield* current).toMatchObject({ publishedIcon: icon, iconOverride: picked });
      assert.instanceOf(
        yield* patches.setIcon(patchId, actor, original, null).pipe(Effect.flip),
        Patches.StaleAction
      );
      const reset = yield* patches.setIcon(patchId, actor, null, picked);
      assert.isUndefined(reset.iconOverride);
      assert.deepStrictEqual(reset.publishedIcon, icon);
      yield* owner.publish({
        payload: publishRequest({ patchId, html: html("Automatic"), metadata: { icon: null } })
      });
      assert.isUndefined((yield* current).publishedIcon);
    })
  );

  it.effect("rejects malformed or mixed icon drawings before they can replace the patch", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const { patchId, versionId } = yield* owner.publish({
        payload: publishRequest({ html: html("Original") })
      });
      for (const icon of [
        { glyph: "notaglyph" },
        { glyph: "chart", path: "M2 2H22V22H2Z" },
        { glyph: "chart", tint: "#010101" },
        { path: "M2 2L8" },
        { path: "<svg onload='alert()'/>" }
      ]) {
        const payload = publishRequest({ patchId, html: html("Replacement") });
        const raw = yield* client.pipe(
          Effect.provide(
            HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
              next(
                request.pipe(
                  HttpClientRequest.bearerToken(uploader.machine.id),
                  HttpClientRequest.bodyJsonUnsafe({ ...payload, metadata: { icon } })
                )
              )
            )
          )
        );
        const refusal = yield* raw.publish({ payload, responseMode: "response-only" });
        assert.strictEqual(refusal.status, 422);
        assert.include(yield* refusal.json, { code: "invalid_manifest" });
      }
      assert.strictEqual(
        Option.getOrThrow(yield* (yield* Patches.Patches).find(patchId)).version.id,
        versionId
      );
    })
  );

  // Code-point counting, control characters and stamps are the Patches service's.
  it.effect(
    "prefers the metadata description and refuses invalid text and names in wire words",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const created = yield* owner.publish({
          payload: publishRequest({
            html: html("Description bounds"),
            manifest: { ...Fixtures.manifest, description: "Manifest text" },
            metadata: { description: " File\u00a0description " }
          })
        });
        assert.strictEqual(created.description, "File description");
        const params = { patchId: created.patchId };
        const atLimit = "\u{1F680}".repeat(500);
        const described = yield* owner.describe({
          params,
          payload: new DescriptionRequest({ description: atLimit })
        });
        assert.strictEqual(described.description, atLimit);
        for (const description of [atLimit + "x", "bad\u0000text"]) {
          const response = yield* owner.describe({
            params,
            payload: new DescriptionRequest({ description }),
            responseMode: "response-only"
          });
          assert.strictEqual(response.status, 422);
          assert.include(yield* response.json, { code: "invalid_description" });
        }
        const invalidPublish = yield* owner.publish({
          payload: publishRequest({
            ...params,
            html: html("Invalid description"),
            metadata: { description: "bad\u0000text" }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(invalidPublish.status, 422);
        assert.include(yield* invalidPublish.json, { code: "invalid_description" });
        const current = Option.getOrThrow(yield* (yield* Patches.Patches).find(created.patchId));
        assert.strictEqual(current.patch.description, atLimit);
        assert.strictEqual(current.version.id, created.versionId);
        const reserved = yield* owner.publish({
          payload: publishRequest({
            html: html("Reserved name"),
            manifest: { ...Fixtures.manifest, name: "patches" }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(reserved.status, 422);
        assert.include(yield* reserved.json, { code: "reserved_name" });
      })
  );

  it.effect("requires tokens and hides unknown and foreign patches on every owner route", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const anonymous = yield* client.pipe(
        Effect.provide(
          HttpApiMiddleware.layerClient(Authorization, ({ next, request }) => next(request))
        )
      );
      const created = yield* owner.publish({ payload: publishRequest({ html: html("Foreign") }) });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO companies (id, handle, name)
        VALUES ('cmp_owner_wire_foreign', 'owner-wire-foreign', 'Foreign')`;
      yield* sql`UPDATE patches SET company_id = 'cmp_owner_wire_foreign' WHERE id = ${created.patchId}`;
      for (const [api, patchId, status] of [
        [owner, created.patchId, 404],
        [owner, "abcdefghijkl", 404],
        [anonymous, created.patchId, 401]
      ] as const) {
        const options = { params: { patchId }, responseMode: "response-only" as const };
        for (const response of [
          yield* api.publish({
            payload: publishRequest({ patchId, html: "" }),
            responseMode: "response-only"
          }),
          yield* api.retire({ ...options, payload: new ForceRequest({}) }),
          yield* api.delete({ ...options, query: {} }),
          yield* api.restore({ ...options, payload: new ForceRequest({}) }),
          yield* api.rollback({ ...options, payload: new RollbackRequest({ versionNumber: 1 }) }),
          yield* api.describe({
            ...options,
            payload: new DescriptionRequest({ description: "No leak" })
          }),
          yield* api.share({ ...options, payload: new ShareRequest({ scope: "public" }) })
        ]) {
          assert.strictEqual(response.status, status);
          const body = yield* response.json;
          expect(body).toEqual({ ok: false, error: expect.any(String) });
        }
      }
    })
  );
  it.effect("names dependants and off sources and admits force only when requested", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const consumerOwner = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const source = yield* owner.publish({
        payload: publishRequest({
          html: html("Lifecycle source"),
          manifest: {
            ...Fixtures.manifest,
            name: "lifecycle-source",
            tables: {
              orders: { description: "Notes keyed by id.", columns: {}, indexes: {}, shared: true }
            },
            files: { receipts: { description: "Receipt documents.", shared: true } }
          }
        })
      });
      const consumer = yield* consumerOwner.publish({
        payload: yield* consumingRequest({
          html: html("Lifecycle reader"),
          manifest: {
            ...Fixtures.manifest,
            name: "lifecycle-reader",
            uses: {
              orders: {
                kind: "sharedTable",
                patchId: source.patchId,
                table: "orders",
                id: sharedTableId(source.patchId, "orders"),
                revision: source.schemaRevision
              },
              receipts: {
                kind: "sharedStore",
                patchId: source.patchId,
                store: "receipts",
                id: sharedStoreId(source.patchId, "receipts"),
                revision: source.schemaRevision
              }
            }
          }
        })
      });
      const params = { patchId: source.patchId };
      for (const response of [
        yield* owner.retire({
          params,
          payload: new ForceRequest({}),
          responseMode: "response-only"
        }),
        yield* owner.delete({ params, query: { force: false }, responseMode: "response-only" })
      ]) {
        assert.strictEqual(response.status, 409);
        expect(yield* response.json).toMatchObject({
          code: "has_dependants",
          dependants: [
            {
              patchId: consumer.patchId,
              name: consumer.name,
              owner: { id: reader.user.id, name: reader.user.name }
            }
          ]
        });
      }
      // Force arrives in a body, a query value or a bare query flag.
      yield* owner.retire({ params, payload: new ForceRequest({ force: true }) });
      yield* owner.restore({ params, payload: new ForceRequest({}) });
      const bareForce = yield* client.pipe(
        Effect.provide(
          HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
            next(
              request.pipe(
                HttpClientRequest.bearerToken(uploader.machine.id),
                HttpClientRequest.setUrlParam("force", "")
              )
            )
          )
        )
      );
      yield* bareForce.delete({ params, query: {} });
      yield* owner.restore({ params, payload: new ForceRequest({}) });
      yield* owner.delete({ params, query: { force: true } });
      const consumerParams = { patchId: consumer.patchId };
      yield* consumerOwner.retire({ params: consumerParams, payload: new ForceRequest({}) });
      const warning = yield* consumerOwner.restore({
        params: consumerParams,
        payload: new ForceRequest({}),
        responseMode: "response-only"
      });
      assert.strictEqual(warning.status, 409);
      expect(yield* warning.json).toMatchObject({
        code: "sources_off",
        sources: [
          { patchId: source.patchId, name: source.name, table: "orders", state: "deleted" },
          { patchId: source.patchId, name: source.name, store: "receipts", state: "deleted" }
        ]
      });
      expect(
        yield* consumerOwner.restore({
          params: consumerParams,
          payload: new ForceRequest({ force: true })
        })
      ).toMatchObject({ ok: true, patchId: consumer.patchId, state: "live" });
      assert.strictEqual(
        Option.getOrThrow(yield* (yield* Patches.Patches).find(consumer.patchId)).version.id,
        consumer.versionId
      );
    })
  );
});

it.layer(Layer.fresh(publishLayer))("patch discovery over machine tokens", (it) => {
  it.effect("reports unavailable inventory without inventing an empty database", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const colleague = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const created = yield* owner.publish({
        payload: publishRequest({
          html: html("No company database"),
          manifest: { ...Fixtures.manifest, name: "discovery-no-database" }
        })
      });
      const [detail, response] = yield* colleague.detail({
        params: { patchRef: created.patchId },
        query: {},
        responseMode: "decoded-and-response"
      });
      assert.isNull(detail.inventory);
      assert.strictEqual(response.headers["cache-control"], "private, no-store");
      const primitive = yield* colleague.primitive({
        params: { patchRef: created.patchId, name: "notes" },
        query: {},
        responseMode: "response-only"
      });
      assert.strictEqual(primitive.status, 503);
      expect(yield* primitive.json).toMatchObject({ code: "source_unavailable" });
    })
  );

  it.effect("answers a CLI released before team audiences with responses it reads", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const actor = { companyId: uploader.company.id, actorId: admin.user.id };
      const team = yield* (yield* Teams.Teams).create({ ...actor, name: "Released clients" });
      yield* (yield* Teams.Teams).setMemberships({
        ...actor,
        teamId: team.id,
        add: [uploader.user.id]
      });
      const payload = publishRequest({
        html: html("Released clients"),
        manifest: { ...Fixtures.manifest, name: "released-clients" },
        audience: { kind: "teams", teamIds: [team.id] }
      });
      const body = (response: { readonly json: Effect.Effect<unknown, unknown> }) => response.json;
      const created = released.publish(
        yield* body(yield* owner.publish({ payload, responseMode: "response-only" }))
      );
      assert.strictEqual(created.scope, "company");
      // The stored receipt a retried attempt gets back, and a later publish without a scope.
      const replayed = yield* owner.publish({ payload, responseMode: "response-only" });
      assert.strictEqual(released.publish(yield* body(replayed)).scope, "company");
      const updated = yield* owner.publish({
        payload: publishRequest({ html: html("Released clients v2"), patchId: created.patchId }),
        responseMode: "response-only"
      });
      assert.strictEqual(released.publish(yield* body(updated)).scope, "company");
      const listed = released.list(
        yield* body(yield* owner.list({ query: {}, responseMode: "response-only" }))
      );
      assert.strictEqual(listed.patches.find((p) => p.id === created.patchId)?.scope, "company");
      const shared = yield* owner.share({
        params: { patchId: created.patchId },
        payload: new ShareRequest({ audience: { kind: "teams", teamIds: [team.id] } }),
        responseMode: "response-only"
      });
      assert.strictEqual(released.share(yield* body(shared)).scope, "company");
      // Its `share company` is refused in words it shows, and the patch stays with its team.
      const upgrade = yield* owner.share({
        params: { patchId: created.patchId },
        payload: new ShareRequest({ scope: "company" }),
        responseMode: "response-only"
      });
      assert.strictEqual(upgrade.status, 400);
      assert.include(
        released.refusal(yield* body(upgrade)).error,
        `Install patchy ${CURRENT_RELEASE}`
      );
      const after = Option.getOrThrow(yield* (yield* Patches.Patches).find(created.patchId));
      assert.deepStrictEqual(after.patch.audience, { kind: "teams", teamIds: [team.id] });
    })
  );

  it.effect("resolves names before state filters and deleted patches only by id", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const colleague = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const created = yield* owner.publish({
        payload: publishRequest({
          html: html("State resolution"),
          manifest: {
            ...Fixtures.manifest,
            name: "discovery-states",
            tables: { notes: { description: "Notes.", columns: {}, indexes: {}, shared: true } }
          }
        })
      });
      const params = { patchId: created.patchId };
      const mine = (api: typeof owner) =>
        Effect.map(api.list({ query: { mine: true } }), ({ patches }) =>
          patches.map((patch) => patch.id)
        );
      expect(yield* mine(owner)).toContain(created.patchId);
      expect(yield* mine(colleague)).not.toContain(created.patchId);
      for (const [state, filter] of [
        ["live", "retired"],
        ["retired", "live"],
        ["deleted", "live"]
      ] as const) {
        const patchRef = state === "deleted" ? created.patchId : created.name;
        for (const response of [
          yield* colleague.detail({
            params: { patchRef },
            query: { state: filter },
            responseMode: "response-only"
          }),
          yield* colleague.primitive({
            params: { patchRef, name: "notes" },
            query: { state: filter },
            responseMode: "response-only"
          })
        ]) {
          assert.strictEqual(response.status, 409);
          expect(yield* response.json).toMatchObject({ code: "wrong_state", state });
        }
        if (state === "live") {
          yield* owner.retire({ params, payload: new ForceRequest({}) });
          const retired = yield* colleague.detail({
            params: { patchRef: created.name },
            query: { state: "retired" }
          });
          expect(retired.inventory?.tables).toContainEqual(
            expect.objectContaining({ name: "notes", declarable: false, reason: "source_off" })
          );
        } else if (state === "retired") {
          yield* owner.delete({ params, query: {} });
        }
      }
      const deleted = yield* colleague.detail({
        params: { patchRef: created.patchId },
        query: { state: "all" }
      });
      assert.strictEqual(
        Date.parse(deleted.purgeAt!) - Date.parse(deleted.deletedAt!),
        30 * 24 * 60 * 60 * 1000
      );
      const byName = yield* colleague.detail({
        params: { patchRef: created.name },
        query: { state: "all" },
        responseMode: "response-only"
      });
      assert.strictEqual(byName.status, 404);
      assert.deepStrictEqual(yield* byName.json, { ok: false, error: "Patch not found." });
      expect((yield* colleague.list({ query: {} })).patches.map((patch) => patch.id)).not.toContain(
        created.patchId
      );
      expect(
        (yield* colleague.list({ query: { state: "all" } })).patches.map((patch) => patch.id)
      ).toContain(created.patchId);
    })
  );

  it.effect("shows colleagues cumulative definitions, retained reads and declaration hints", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const colleague = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const source = yield* owner.publish({
        payload: publishRequest({
          html: html("Shared inventory"),
          manifest: {
            ...Fixtures.manifest,
            name: "discovery-inventory",
            description: "Records for other tools.",
            tables: {
              notes: {
                description: "Notes keyed by id.",
                columns: {
                  title: { kind: "text" },
                  parent: { kind: "ref", table: "notes", optional: true },
                  priority: { kind: "integer", default: 1 }
                },
                indexes: { byTitle: { columns: ["title"], unique: true } },
                shared: true
              },
              privateNotes: {
                description: "Private notes.",
                columns: {},
                indexes: {},
                shared: false
              }
            },
            files: {
              photos: { description: "Receipt photos.", shared: true },
              privateFiles: { description: "Private documents.", shared: false }
            }
          }
        })
      });
      const consumer = yield* colleague.publish({
        payload: yield* consumingRequest({
          html: html("Reader"),
          manifest: {
            ...Fixtures.manifest,
            name: "discovery-reader",
            uses: {
              sourceNotes: {
                kind: "sharedTable",
                patchId: source.patchId,
                table: "notes",
                id: sharedTableId(source.patchId, "notes"),
                revision: source.schemaRevision
              },
              sourcePhotos: {
                kind: "sharedStore",
                patchId: source.patchId,
                store: "photos",
                id: sharedStoreId(source.patchId, "photos"),
                revision: source.schemaRevision
              }
            }
          }
        })
      });
      for (const [api, patch] of [
        [owner, source],
        [colleague, consumer]
      ] as const) {
        yield* api.publish({
          payload: publishRequest({
            patchId: patch.patchId,
            html: html("Dropped declarations"),
            manifest: { ...Fixtures.manifest, name: patch.name }
          })
        });
      }
      const detail = yield* colleague.detail({
        params: { patchRef: source.name },
        query: {}
      });
      expect(detail).toMatchObject({
        id: source.patchId,
        title: "Dropped declarations",
        description: "Records for other tools.",
        mine: false,
        currentVersion: 2,
        owner: { id: uploader.user.id, name: uploader.user.name },
        inventory: {
          tables: expect.arrayContaining([
            {
              name: "notes",
              description: "Notes keyed by id.",
              shared: true,
              declarable: true,
              hint: `patchy add shared-table ${source.patchId}/notes`
            },
            expect.objectContaining({
              name: "privateNotes",
              declarable: false,
              reason: "not_shared",
              hint: expect.stringContaining(uploader.user.name)
            })
          ]),
          stores: [
            {
              name: "photos",
              description: "Receipt photos.",
              shared: true,
              declarable: true,
              hint: `patchy add shared-store ${source.patchId}/photos`
            },
            {
              name: "privateFiles",
              description: "Private documents.",
              shared: false,
              declarable: false,
              reason: "not_shared",
              hint: expect.stringContaining(uploader.user.name)
            }
          ]
        }
      });
      const primitive = yield* colleague.primitive({
        params: { patchRef: source.patchId, name: "notes" },
        query: {}
      });
      expect(primitive).toMatchObject({
        kind: "table",
        name: "notes",
        shared: true,
        schemaRevision: source.schemaRevision,
        columns: expect.arrayContaining([
          { name: "title", kind: "text", optional: false },
          { name: "parent", kind: "ref", optional: true, ref: "notes" },
          { name: "priority", kind: "integer", optional: false, default: 1 }
        ]),
        indexes: [{ name: "byTitle", columns: ["title"], unique: true }]
      });
      assert.isFalse(
        Object.hasOwn(
          primitive.columns.find((column) => column.name === "title")!,
          "default"
        )
      );
      const store = yield* colleague.primitive({
        params: { patchRef: source.patchId, name: "photos" },
        query: {}
      });
      expect(store).toMatchObject({
        kind: "store",
        name: "photos",
        shared: true,
        declarable: true,
        hint: `patchy add shared-store ${source.patchId}/photos`,
        columns: [],
        indexes: []
      });
      const retained = yield* owner.detail({
        params: { patchRef: consumer.patchId },
        query: {}
      });
      assert.deepStrictEqual(retained.reads, [
        {
          alias: "sourceNotes",
          patchId: source.patchId,
          name: source.name,
          table: "notes",
          state: "live"
        },
        {
          alias: "sourcePhotos",
          patchId: source.patchId,
          name: source.name,
          store: "photos",
          state: "live"
        }
      ]);
      const missing = yield* colleague.primitive({
        params: { patchRef: source.patchId, name: "absent" },
        query: {},
        responseMode: "response-only"
      });
      assert.strictEqual(missing.status, 404);
      yield* owner.delete({ params: { patchId: source.patchId }, query: { force: true } });
      expect(
        yield* colleague.primitive({
          params: { patchRef: source.patchId, name: "photos" },
          query: { state: "all" }
        })
      ).toMatchObject({ kind: "store", shared: true, declarable: false, reason: "source_off" });
      yield* TestClock.adjust("30 days");
      yield* (yield* Patches.Patches).purgeDeleted(source.patchId);
      const afterPurge = yield* colleague.detail({
        params: { patchRef: consumer.patchId },
        query: {}
      });
      assert.deepStrictEqual(afterPurge.reads, [
        { alias: "sourceNotes", patchId: source.patchId, table: "notes", state: "gone" },
        { alias: "sourcePhotos", patchId: source.patchId, store: "photos", state: "gone" }
      ]);
    })
  );
});

/** Publish routes whose content writes wait for each other, so two publishes reach the database together. */
const pairedRoutes = Effect.fn("pairedRoutes")(function* (quota = 100) {
  const store = yield* ContentStore.ContentStore;
  const ready = yield* Deferred.make<void>();
  let puts = 0;
  const paired = ContentStore.ContentStore.of({
    ...store,
    put: (key, body) =>
      store
        .put(key, body)
        .pipe(
          Effect.andThen(
            Effect.suspend(() => (++puts === 2 ? Deferred.succeed(ready, undefined) : Effect.void))
          ),
          Effect.andThen(Deferred.await(ready))
        )
  });
  return Layer.fresh(
    PatchesApi.layer.pipe(
      Layer.provide(
        Content.layer.pipe(Layer.provide(Layer.succeed(ContentStore.ContentStore, paired)))
      ),
      Layer.provide(publishConfig(CURRENT_RELEASE, quota))
    )
  );
});

/** One paired client per identity: two users of one company by default, or one owner twice. */
const racingClients = Effect.fn("racingClients")(function* (
  identities: ReadonlyArray<Identity> = [uploader, reader],
  quota = 100
) {
  const routes = yield* pairedRoutes(quota);
  return yield* Effect.forEach(identities, (identity) =>
    Effect.map(
      client.pipe(Effect.provide(Fixtures.as(identity)), Effect.provide(routes)),
      (api) => ({ identity, api })
    )
  );
});

it.layer(publishLayer)("publish attempts", (it) => {
  it.effect(
    "replaces primitive descriptions without changing schema and preserves them on omission and rollback",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const manifest = {
          ...Fixtures.manifest,
          name: "primitive-descriptions",
          tables: { notes: { description: "Notes keyed by id.", columns: {}, indexes: {} } },
          files: { attachments: { description: "Attachments keyed by file name." } }
        };
        const first = yield* owner.publish({
          payload: publishRequest({ html: html("Descriptions"), manifest })
        });
        const params = { patchId: first.patchId };
        const revised = {
          ...manifest,
          tables: {
            notes: { ...manifest.tables.notes, description: "Meeting notes keyed by id." }
          },
          files: {
            attachments: {
              description: "Meeting recordings keyed by file name; durations are seconds."
            }
          }
        };
        const second = yield* owner.publish({
          payload: publishRequest({
            ...params,
            html: html("Revised descriptions"),
            manifest: revised
          })
        });
        assert.strictEqual(second.schemaRevision, first.schemaRevision);
        const expected = {
          schemaRevision: first.schemaRevision,
          tables: { notes: { ...revised.tables.notes, shared: true } },
          files: { attachments: { ...revised.files.attachments, shared: true } }
        };
        expect(yield* owner.inventory({ params })).toEqual(expected);
        const omitted = yield* owner.publish({
          payload: publishRequest({
            ...params,
            html: html("Omitted definitions"),
            manifest: { ...Fixtures.manifest, name: manifest.name }
          })
        });
        assert.strictEqual(omitted.schemaRevision, first.schemaRevision);
        expect(yield* owner.inventory({ params })).toEqual(expected);
        yield* owner.rollback({ params, payload: new RollbackRequest({ versionNumber: 1 }) });
        expect(yield* owner.inventory({ params })).toEqual(expected);
      })
  );

  it.effect(
    "publishes tables and stores, replays their reports, and keeps the owner's cumulative inventory",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const other = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
        const manifest = {
          ...Fixtures.manifest,
          name: "inventory-notes",
          tables: {
            notes: {
              description: "Notes keyed by id.",
              columns: {
                title: { kind: "text" as const },
                parent: { kind: "ref" as const, table: "notes", optional: true },
                priority: { kind: "integer" as const, default: 1 }
              },
              indexes: { byTitle: { columns: ["title"] } },
              shared: true
            }
          },
          files: { attachments: { description: "Attachments keyed by file name." } }
        };
        const payload = publishRequest({ html: html("Primitive repo"), manifest });
        const [created, response] = yield* owner.publish({
          payload,
          responseMode: "decoded-and-response"
        });
        assert.strictEqual(response.status, 201);
        assert.strictEqual(created.schemaRevision, 1);
        assert.deepStrictEqual(created.provisioned.tables, ["notes"]);
        assert.deepStrictEqual(created.provisioned.stores, ["attachments"]);
        const replayed = yield* owner.publish({ payload, responseMode: "response-only" });
        assert.strictEqual(yield* replayed.text, yield* response.text);
        const params = { patchId: created.patchId };
        const baseline = yield* owner.inventory({ params });
        assert.strictEqual(baseline.schemaRevision, 1);
        assert.deepStrictEqual(baseline.tables.notes?.columns, manifest.tables.notes.columns);
        assert.deepStrictEqual(baseline.tables.notes?.indexes.byTitle?.columns, ["title"]);
        assert.strictEqual(baseline.tables.notes?.shared, true);
        assert.deepStrictEqual(baseline.files, {
          attachments: { ...manifest.files.attachments, shared: true }
        });
        assert.deepStrictEqual(yield* other.inventory({ params }), baseline);
        assert.deepStrictEqual(
          yield* other.inventory({ params: { patchId: "not-a-patch" } }).pipe(Effect.flip),
          { ok: false, error: "Patch not found." }
        );
        const omitted = yield* owner.publish({
          payload: publishRequest({
            patchId: created.patchId,
            html: html("No longer uses primitives"),
            manifest: { ...Fixtures.manifest, name: manifest.name }
          })
        });
        assert.strictEqual(omitted.schemaRevision, 1);
        assert.deepStrictEqual(omitted.unused.tables, ["notes"]);
        assert.deepStrictEqual(omitted.unused.stores, ["attachments"]);
        assert.deepStrictEqual(yield* owner.inventory({ params }), baseline);
        const restored = yield* owner.publish({
          payload: publishRequest({
            patchId: created.patchId,
            html: html("Uses primitives again"),
            manifest
          })
        });
        assert.strictEqual(restored.schemaRevision, 1);
        assert.deepStrictEqual(restored.provisioned, {
          tables: [],
          columns: [],
          indexes: [],
          stores: []
        });
        assert.deepStrictEqual(restored.unused.stores, []);
        const store = yield* ContentStore.ContentStore;
        const before = yield* Stream.runCollect(store.list("patches/"));
        for (const name of [undefined, "named-file"]) {
          const refused = yield* owner.publish({
            payload: publishRequest({
              patchId: created.patchId,
              html: html("Single file"),
              manifest: { ...Fixtures.manifest, ...(name === undefined ? {} : { name }) },
              metadata: { filename: "notes.html" }
            }),
            responseMode: "response-only"
          });
          assert.strictEqual(refused.status, 422);
          assert.include(yield* refused.json, { code: "has_primitives" });
        }
        const incompatible = yield* owner.publish({
          payload: publishRequest({
            patchId: created.patchId,
            html: html("Changed kind"),
            manifest: {
              ...manifest,
              tables: {
                notes: {
                  ...manifest.tables.notes,
                  columns: { ...manifest.tables.notes.columns, title: { kind: "integer" } }
                }
              }
            }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(incompatible.status, 422);
        const refusal = yield* incompatible.json.pipe(Effect.flatMap(decodeNotAdditive));
        assert.strictEqual(refusal.code, "not_additive");
        assert.deepStrictEqual(
          refusal.changes.map((change) => change.object),
          ["notes.title"]
        );
        assert.include(refusal.error, "notes.title");
        assert.deepStrictEqual(yield* Stream.runCollect(store.list("patches/")), before);
        yield* owner.delete({ params, query: {} });
        assert.deepStrictEqual(yield* owner.inventory({ params }), baseline);
      })
  );

  it.effect("recovers one repo patch when response delivery fails after the commit", () =>
    Effect.gen(function* () {
      const analytics = yield* Analytics.Analytics;
      const failedDelivery = Layer.succeed(Analytics.Analytics, {
        track: (event: Analytics.AnalyticsEvent) =>
          analytics.track(event).pipe(Effect.andThen(Effect.die(new Error("publish reply lost"))))
      });
      // The publish reports with its commit, so a failure there lands after the commit.
      const unavailable = yield* client.pipe(
        Effect.provide(Fixtures.as(uploader)),
        Effect.provide(
          Layer.fresh(
            PatchesApi.layer.pipe(
              Layer.provide(Content.layer),
              Layer.provide(Patches.layer),
              Layer.provide(failedDelivery),
              Layer.provide(publishConfig())
            )
          )
        )
      );
      const payload = publishRequest({
        html: "<!doctype html><html><body><script>window.answer = 42;</script></body></html>",
        manifest: {
          ...Fixtures.manifest,
          tier: 1,
          name: "lost-repo-reply",
          tables: {
            notes: {
              description: "Records keyed by id.",
              columns: { title: { kind: "text" } },
              indexes: {}
            }
          },
          files: { attachments: { description: "Attachments keyed by file name." } }
        }
      });
      const patches = yield* Patches.Patches;
      const before = yield* patches.countQuotaPatches(uploader.user.id);
      const failed = yield* unavailable
        .publish({ payload, responseMode: "response-only" })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      const stored = Option.getOrThrow(yield* patches.replay(uploader.user.id, payload.publishKey));
      const committed = decodeCreated(stored.response);
      const { versionId, patchId } = committed;
      assert.strictEqual(yield* patches.countQuotaPatches(uploader.user.id), before + 1);
      const objects = yield* ContentStore.ContentStore;
      const committedObjects = yield* Stream.runCollect(objects.list("patches/"));
      const upgraded = yield* client.pipe(
        Effect.provide(Fixtures.as(sibling)),
        Effect.provide(
          Layer.fresh(PatchesApi.layer.pipe(Layer.provide(publishConfig("9.0.0", 0, 0, 0))))
        )
      );
      const replayed = yield* upgraded.publish({ payload, responseMode: "response-only" });
      assert.strictEqual(replayed.status, 201);
      assert.strictEqual(yield* replayed.text, stored.body);
      assert.strictEqual(yield* patches.countQuotaPatches(uploader.user.id), before + 1);
      assert.deepStrictEqual(yield* Stream.runCollect(objects.list("patches/")), committedObjects);
      const latest = Option.getOrThrow(yield* patches.find(patchId));
      assert.strictEqual(latest.version.id, versionId);
      assert.strictEqual(latest.version.versionNumber, 1);
      assert.strictEqual(yield* (yield* Content.Content).read(latest.version), payload.html);
      const inventory = yield* patches.inventory(patchId, uploader.user.id);
      assert.strictEqual(inventory.schemaRevision, 1);
      assert.strictEqual(inventory.tables.notes?.columns.title?.kind, "text");
      assert.deepStrictEqual(inventory.files, {
        attachments: { description: "Attachments keyed by file name.", shared: true }
      });
    })
  );

  it.effect("reports a publish interrupted during COMMIT once, and its replay never", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const patches = yield* Patches.Patches;
      /** The business events reported about one patch, by name. */
      const reported = (patchId: string) =>
        events.flatMap((event) =>
          "patchId" in event.properties && event.properties.patchId === patchId ? [event.name] : []
        );
      const create = publishRequest({ html: html("Interrupted create") });
      yield* Testing.interruptDuringCommit("patch_versions", api.publish({ payload: create }));
      // The version committed and reported, though its request never answered.
      const { patchId } = decodeCreated(
        Option.getOrThrow(yield* patches.replay(uploader.user.id, create.publishKey)).response
      );
      assert.deepStrictEqual(reported(patchId), ["patch.created"]);
      // The client retries with the same publish key and gets that answer, reporting nothing new.
      assert.strictEqual((yield* api.publish({ payload: create })).patchId, patchId);
      assert.deepStrictEqual(reported(patchId), ["patch.created"]);
      const update = publishRequest({ html: html("Interrupted update"), patchId, scope: "public" });
      yield* Testing.interruptDuringCommit("patch_versions", api.publish({ payload: update }));
      const updated = ["patch.created", "patch.updated", "patch.shared"];
      assert.deepStrictEqual(reported(patchId), updated);
      assert.strictEqual((yield* api.publish({ payload: update })).versionNumber, 2);
      assert.deepStrictEqual(reported(patchId), updated);
    })
  );

  it.effect(
    "replays stored JSONB bytes across release and response schema changes without another version",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const first = publishRequest({ html: html("Original") });
        const [created, createdResponse] = yield* api.publish({
          payload: first,
          responseMode: "decoded-and-response"
        });
        const second = publishRequest({
          html: html("Updated"),
          patchId: created.patchId,
          scope: "public"
        });
        const [updated, updatedResponse] = yield* api.publish({
          payload: second,
          responseMode: "decoded-and-response"
        });
        const upgraded = yield* client.pipe(
          Effect.provide(Fixtures.as(sibling)),
          Effect.provide(Layer.fresh(PatchesApi.layer.pipe(Layer.provide(publishConfig("9.0.0")))))
        );
        const sql = yield* SqlClient.SqlClient;
        for (const [payload, expected, initial, status] of [
          [first, created, createdResponse, 201],
          [second, updated, updatedResponse, 200]
        ] as const) {
          const [stored] = yield* sql<{ body: string }>`
            SELECT publish_response::text AS body FROM patch_versions
            WHERE owner_user_id = ${uploader.user.id} AND publish_key = ${payload.publishKey}`;
          assert.strictEqual(initial.status, status);
          assert.strictEqual(yield* initial.text, stored!.body);
          const replayed = yield* upgraded.publish({ payload, responseMode: "response-only" });
          assert.strictEqual(replayed.status, status);
          assert.deepStrictEqual(yield* replayed.json, { ...expected });
          assert.strictEqual(yield* replayed.text, stored!.body);

          // A historic response can lack fields required today and retain retired fields.
          const [historic] = yield* sql<{ body: string }>`
            UPDATE patch_versions
            SET publish_response = (publish_response - 'warnings') ||
              '{"retiredReport":{"completed":true,"entries":["legacy"]}}'::jsonb
            WHERE owner_user_id = ${uploader.user.id} AND publish_key = ${payload.publishKey}
            RETURNING publish_response::text AS body`;
          const historicReplay = yield* upgraded.publish({
            payload,
            responseMode: "response-only"
          });
          assert.strictEqual(historicReplay.status, status);
          assert.strictEqual(yield* historicReplay.text, historic!.body);
        }
        const latest = Option.getOrThrow(yield* (yield* Patches.Patches).find(created.patchId));
        assert.strictEqual(latest.version.versionNumber, 2);
        assert.strictEqual(latest.version.release, CURRENT_RELEASE);
        assert.strictEqual(latest.version.wireVersion, WIRE_VERSION);
        assert.strictEqual(latest.version.tier, 1);
        assert.deepStrictEqual(latest.version.manifest, Fixtures.manifest);
        const refused = yield* upgraded
          .publish({
            payload: publishRequest({ html: html("New attempt"), patchId: created.patchId })
          })
          .pipe(Effect.flip);
        assert.include(refused, { code: "release_mismatch" });
      })
  );

  it.effect(
    "rejects changed payloads under one owner's key but permits the same key for another owner",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const payload = publishRequest({ html: html("One") });
        const created = yield* owner.publish({ payload });
        const changed = yield* owner.publish({
          payload: new PublishRequest({ ...payload, html: html("Different") }),
          responseMode: "response-only"
        });
        assert.strictEqual(changed.status, 409);
        assert.include(yield* changed.json, { code: "publish_key_conflict" });
        assert.include(
          yield* owner
            .publish({
              payload: new PublishRequest({ ...payload, html: html("Different") })
            })
            .pipe(Effect.flip),
          { code: "publish_key_conflict" }
        );
        const foreign = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
        const other = yield* foreign.publish({ payload });
        assert.notStrictEqual(other.patchId, created.patchId);
        assert.strictEqual(
          Option.getOrThrow(yield* (yield* Patches.Patches).find(created.patchId)).version
            .versionNumber,
          1
        );
      })
  );

  it.effect(
    "settles identical concurrent first publishes even when the winner fills the quota",
    () =>
      Effect.gen(function* () {
        for (const [identity, quota] of [
          [reader, 100],
          [Fixtures.identities.quota, 1]
        ] as const) {
          const api = yield* client.pipe(
            Effect.provide(Fixtures.as(identity)),
            Effect.provide(yield* pairedRoutes(quota))
          );
          const payload = publishRequest({
            html: html("Concurrent"),
            manifest: {
              ...Fixtures.manifest,
              name: `concurrent-${identity.user.id.replace(/_/g, "-")}`
            }
          });
          const [a, b] = yield* Effect.all(
            [
              api.publish({ payload, responseMode: "response-only" }),
              api.publish({ payload, responseMode: "response-only" })
            ],
            { concurrency: "unbounded" }
          );
          assert.strictEqual(a.status, 201);
          assert.strictEqual(b.status, 201);
          assert.strictEqual(yield* a.text, yield* b.text);
          assert.strictEqual(
            yield* (yield* Patches.Patches).countQuotaPatches(identity.user.id),
            1
          );
        }
      })
  );

  it.effect("admits one of two different creates racing for an owner's last quota slot", () =>
    Effect.gen(function* () {
      const owner = Fixtures.identities.quota;
      const patches = yield* Patches.Patches;
      const quota = (yield* patches.countQuotaPatches(owner.user.id)) + 1;
      // Both creates pass the route's unlocked count; the record transaction decides.
      const contenders = yield* racingClients([owner, owner], quota);
      const responses = yield* Effect.all(
        contenders.map(({ api }, index) =>
          api.publish({
            payload: publishRequest({
              html: html(`Last quota slot ${index}`),
              manifest: { ...Fixtures.manifest, name: `last-quota-slot-${index}` }
            }),
            responseMode: "response-only"
          })
        ),
        { concurrency: "unbounded" }
      );
      assert.deepStrictEqual(responses.map((response) => response.status).toSorted(), [201, 403]);
      const refused = responses.find((response) => response.status === 403)!;
      assert.include(yield* refused.json, { code: "live_patch_quota_exceeded", quota });
      assert.strictEqual(yield* patches.countQuotaPatches(owner.user.id), quota);
    })
  );

  it.effect("arbitrates exact-name creates across owners", () =>
    Effect.gen(function* () {
      const contenders = yield* racingClients();
      const patches = yield* Patches.Patches;
      const before = yield* Effect.forEach(contenders, ({ identity }) =>
        patches.countQuotaPatches(identity.user.id)
      );
      const responses = yield* Effect.all(
        contenders.map(({ identity, api }) =>
          api.publish({
            payload: publishRequest({
              html: html(`Exact name from ${identity.user.name}`),
              manifest: { ...Fixtures.manifest, name: "company-name-race" }
            }),
            responseMode: "response-only"
          })
        ),
        { concurrency: "unbounded" }
      );
      assert.deepStrictEqual(responses.map((response) => response.status).toSorted(), [201, 409]);
      const winner = responses[0]!.status === 201 ? 0 : 1;
      const loser = 1 - winner;
      assert.include(yield* responses[loser]!.json, { ok: false, code: "name_taken" });
      const created = Schema.decodeUnknownSync(PublishCreated)(yield* responses[winner]!.json);
      assert.strictEqual(created.name, "company-name-race");
      const current = Option.getOrThrow(yield* patches.find(created.patchId));
      assert.strictEqual(current.patch.ownerUserId, contenders[winner]!.identity.user.id);
      assert.include(
        yield* (yield* Content.Content).read(current.version),
        `Exact name from ${contenders[winner]!.identity.user.name}`
      );
      for (let index = 0; index < contenders.length; index++) {
        assert.strictEqual(
          yield* patches.countQuotaPatches(contenders[index]!.identity.user.id),
          before[index]! + (index === winner ? 1 : 0)
        );
      }
    })
  );

  it.effect("allocates derived filename collisions across owners as base, -2 and -3", () =>
    Effect.gen(function* () {
      const contenders = yield* racingClients();
      const results = yield* Effect.all(
        contenders.map(({ identity, api }) =>
          api.publish({
            payload: publishRequest({
              html: html(`Derived name from ${identity.user.name}`),
              metadata: { filename: "  Résumé___Review!! .HTML  " }
            }),
            responseMode: "decoded-and-response"
          })
        ),
        { concurrency: "unbounded" }
      );
      assert.deepStrictEqual(results.map(([created]) => created.name).toSorted(), [
        "resume-review",
        "resume-review-2"
      ]);
      assert.notStrictEqual(results[0]![0].patchId, results[1]![0].patchId);
      const patches = yield* Patches.Patches;
      const content = yield* Content.Content;
      for (let index = 0; index < results.length; index++) {
        const [created, response] = results[index]!;
        assert.strictEqual(response.status, 201);
        const current = Option.getOrThrow(yield* patches.find(created.patchId));
        assert.strictEqual(current.patch.ownerUserId, contenders[index]!.identity.user.id);
        assert.include(
          yield* content.read(current.version),
          `Derived name from ${contenders[index]!.identity.user.name}`
        );
        assert.strictEqual(
          Option.getOrThrow(yield* patches.resolveName(uploader.company.handle, created.name))
            .patchId,
          created.patchId
        );
      }
      const [third, response] = yield* contenders[0]!.api.publish({
        payload: publishRequest({
          html: html("Third derived name"),
          metadata: { filename: "Résumé Review.html" }
        }),
        responseMode: "decoded-and-response"
      });
      assert.strictEqual(response.status, 201);
      assert.strictEqual(third.name, "resume-review-3");
      assert.notStrictEqual(third.patchId, results[0]![0].patchId);
      assert.notStrictEqual(third.patchId, results[1]![0].patchId);
    })
  );

  it.effect("bounds filename names including suffixes and falls back for an unusable title", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      for (const [title, name] of [
        ["Long filename first", "abcdefghijklmnopqrstuvwxyz012345"],
        ["Long filename second", "abcdefghijklmnopqrstuvwxyz0123-2"]
      ] as const) {
        const created = yield* api.publish({
          payload: publishRequest({
            html: html(title),
            metadata: { filename: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.html" }
          })
        });
        assert.strictEqual(created.name, name);
        assert.strictEqual(
          created.address,
          `https://patchy.example/${admin.company.handle}/${name}`
        );
      }
      const fallback = yield* api.publish({
        payload: publishRequest({ html: html("東京") })
      });
      assert.strictEqual(fallback.name, "patch");
      assert.strictEqual(
        Option.getOrThrow(yield* (yield* Patches.Patches).find(fallback.patchId)).patch.name,
        "patch"
      );
    })
  );

  it.effect("refuses opposing renames without deadlocking or changing either address", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const alpha = yield* owner.publish({
        payload: publishRequest({
          html: html("Alpha"),
          manifest: { ...Fixtures.manifest, name: "rename-alpha" }
        })
      });
      const beta = yield* owner.publish({
        payload: publishRequest({
          html: html("Beta"),
          manifest: { ...Fixtures.manifest, name: "rename-beta" }
        })
      });
      const api = yield* client.pipe(
        Effect.provide(Fixtures.as(uploader)),
        Effect.provide(yield* pairedRoutes())
      );
      const responses = yield* Effect.all(
        (
          [
            [alpha, beta.name],
            [beta, alpha.name]
          ] as const
        ).map(([patch, name]) =>
          api.publish({
            payload: publishRequest({
              patchId: patch.patchId,
              html: html("Rename"),
              manifest: { ...Fixtures.manifest, name }
            }),
            responseMode: "response-only"
          })
        ),
        { concurrency: "unbounded" }
      );
      for (const response of responses) {
        assert.strictEqual(response.status, 409);
        assert.include(yield* response.json, { code: "name_taken" });
      }
      const patches = yield* Patches.Patches;
      for (const patch of [alpha, beta]) {
        const unchanged = Option.getOrThrow(yield* patches.find(patch.patchId));
        assert.strictEqual(unchanged.patch.name, patch.name);
        assert.strictEqual(unchanged.version.id, patch.versionId);
      }
      const renamed = yield* owner.publish({
        payload: publishRequest({
          patchId: alpha.patchId,
          html: html("Gamma"),
          manifest: { ...Fixtures.manifest, name: "rename-gamma" }
        })
      });
      assert.strictEqual(renamed.name, "rename-gamma");
      assert.isTrue(
        Option.getOrThrow(yield* patches.resolveName(uploader.company.handle, renamed.name)).current
      );
      const former = Option.getOrThrow(
        yield* patches.resolveName(uploader.company.handle, alpha.name)
      );
      assert.isFalse(former.current);
      assert.strictEqual(former.name, renamed.name);
      const restored = yield* owner.publish({
        payload: publishRequest({
          patchId: alpha.patchId,
          html: html("Alpha restored"),
          manifest: { ...Fixtures.manifest, name: alpha.name }
        })
      });
      assert.isTrue(
        Option.getOrThrow(yield* patches.resolveName(uploader.company.handle, restored.name))
          .current
      );
      assert.isFalse(
        Option.getOrThrow(yield* patches.resolveName(uploader.company.handle, renamed.name)).current
      );
    })
  );

  it.effect("titles a scripted patch from its page, its name, or the version rolled back to", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      const manifest = { ...Fixtures.manifest, tier: 1 as const, name: "titled-script" };
      const created = yield* api.publish({
        payload: publishRequest({
          html: "<!doctype html><title>Launch queue</title><div id=root></div><script>1</script>",
          manifest
        })
      });
      assert.strictEqual(created.title, "Launch queue");
      const params = { patchId: created.patchId };
      const untitled = yield* api.publish({
        payload: publishRequest({ ...params, html: "<!doctype html><script>2</script>", manifest })
      });
      assert.strictEqual(untitled.title, "titled-script");
      yield* api.rollback({ params, payload: new RollbackRequest({ versionNumber: 1 }) });
      const patches = yield* Patches.Patches;
      assert.strictEqual(
        Option.getOrThrow(yield* patches.find(created.patchId)).patch.title,
        "Launch queue"
      );
    })
  );

  it.effect("publishes tier-one scripts without changing their bytes and replays the attempt", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      const raw =
        '\uFEFF<!DOCTYPE html>\r\n<HTML><body><script>window.answer = "東京 & < >";</script></body></HTML>\r\n';
      const payload = publishRequest({
        html: raw,
        manifest: { ...Fixtures.manifest, tier: 1, name: "raw-script" }
      });
      const [created, response] = yield* api.publish({
        payload,
        responseMode: "decoded-and-response"
      });
      assert.strictEqual(created.tier, 1);
      const patches = yield* Patches.Patches;
      const version = Option.getOrThrow(yield* patches.find(created.patchId)).version;
      assert.strictEqual(yield* (yield* Content.Content).read(version), raw);
      const replayed = yield* api.publish({ payload, responseMode: "response-only" });
      assert.strictEqual(replayed.status, response.status);
      assert.strictEqual(yield* replayed.text, yield* response.text);
      const conflict = yield* api.publish({
        payload: publishRequest({ ...payload, html: raw + " " }),
        responseMode: "response-only"
      });
      assert.strictEqual(conflict.status, 409);
      assert.include(yield* conflict.json, { code: "publish_key_conflict" });
      assert.strictEqual(
        Option.getOrThrow(yield* patches.find(created.patchId)).version.id,
        created.versionId
      );
    })
  );

  it.effect("enforces the UTF-8 bundle cap and the enclosing request cap", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(
        Effect.provide(Fixtures.as(admin)),
        Effect.provide(
          Layer.fresh(
            PatchesApi.layer.pipe(
              Layer.provide(
                publishConfig(CURRENT_RELEASE, 100, 100, 100, {
                  PATCHY_MAX_BUNDLE_BYTES: "1024"
                })
              )
            )
          )
        )
      );
      const raw = "<script>/*" + "é".repeat(501) + "*/</script>";
      const atLimit = raw + " ";
      const payload = publishRequest({
        html: atLimit,
        manifest: { ...Fixtures.manifest, tier: 1 }
      });
      const created = yield* api.publish({ payload });
      const version = Option.getOrThrow(
        yield* (yield* Patches.Patches).find(created.patchId)
      ).version;
      assert.strictEqual(yield* (yield* Content.Content).read(version), atLimit);
      const oversized = yield* api.publish({
        payload: publishRequest({
          ...payload,
          publishKey: crypto.randomUUID(),
          html: atLimit + "x"
        }),
        responseMode: "response-only"
      });
      assert.strictEqual(oversized.status, 413);
      expect(yield* oversized.json).toEqual({
        ok: false,
        error: expect.stringContaining("maximum is 1024 bytes")
      });
      const envelope = publishRequest({
        ...payload,
        publishKey: crypto.randomUUID(),
        metadata: { filename: "" }
      });
      // Three times both bundle caps, plus room for a full repo snapshot in base64.
      const bodyCap = (1024 + 1024) * 3 + 2 * repoLimits.bytes;
      const padding = "x".repeat(bodyCap - Buffer.byteLength(JSON.stringify(envelope), "utf8"));
      const atBodyLimit = publishRequest({ ...envelope, metadata: { filename: padding } });
      const accepted = yield* api.publish({ payload: atBodyLimit });
      assert.strictEqual(accepted.tier, 1);
      const bodyTooLarge = yield* api.publish({
        payload: publishRequest({
          ...atBodyLimit,
          metadata: { filename: padding + "x" }
        }),
        responseMode: "response-only"
      });
      assert.strictEqual(bodyTooLarge.status, 413);
    })
  );

  it.effect("refuses unsupported tiers and missing connections before writing content", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      const patches = yield* Patches.Patches;
      const before = yield* patches.countQuotaPatches(admin.user.id);
      const sales = {
        sales: { kind: "postgres" as const, handle: "warehouse", id: "conn_1", revision: 1 }
      };
      const cases = [
        {
          payload: publishRequest({
            html: html("Unsupported"),
            manifest: { ...Fixtures.manifest, tier: 2 }
          }),
          code: "invalid_manifest"
        },
        {
          payload: publishRequest({
            html: html("Unsupported"),
            manifest: { ...Fixtures.manifest, tier: 3 }
          }),
          code: "tier_mismatch"
        },
        {
          payload: yield* consumingRequest({
            html: html("Unsupported"),
            manifest: { ...Fixtures.manifest, uses: sales }
          }),
          code: "connection_not_connected"
        }
      ];
      for (const { payload, code } of cases) {
        const response = yield* api.publish({ payload, responseMode: "response-only" });
        assert.strictEqual(response.status, 422);
        assert.include(yield* response.json, { code });
      }
      // A manifest from before tier 0 became tier 1 is told the fix, as the release before says it.
      const tierZero = publishRequest({ html: html("Unsupported") });
      const raw = yield* client.pipe(
        Effect.provide(
          HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
            next(
              request.pipe(
                HttpClientRequest.bearerToken(admin.machine.id),
                HttpClientRequest.bodyJsonUnsafe({
                  ...tierZero,
                  manifest: { ...tierZero.manifest, tier: 0 }
                })
              )
            )
          )
        )
      );
      const refused = yield* raw.publish({ payload: tierZero, responseMode: "response-only" });
      assert.strictEqual(refused.status, 422);
      assert.deepStrictEqual(yield* refused.json, {
        ok: false,
        code: "tier_mismatch",
        error:
          "Tier 0 is now tier 1. Publish with a tier 1 manifest; a current patchy CLI sends one."
      });
      assert.strictEqual(yield* patches.countQuotaPatches(admin.user.id), before);
    })
  );

  it.effect("refuses uses below tier 2, so a page reaches only its own patch", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      const patches = yield* Patches.Patches;
      const before = yield* patches.countQuotaPatches(admin.user.id);
      const declared: ReadonlyArray<PublishRequest["manifest"]["uses"]> = [
        { members: { kind: "members" as const } },
        {
          analytics: { kind: "posthog" as const, handle: "product", id: "conn_2", revision: 1 }
        },
        {
          contacts: {
            kind: "sharedTable" as const,
            patchId: "abcdefghijkl",
            table: "contacts",
            id: sharedTableId("abcdefghijkl", "contacts"),
            revision: 1
          }
        }
      ];
      for (const uses of declared) {
        const response = yield* api.publish({
          payload: publishRequest({
            html: html("Own patch only"),
            manifest: { ...Fixtures.manifest, uses }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(response.status, 422);
        const body = yield* response.json;
        assert.include(body, { code: "tier_mismatch" });
        assert.include(JSON.stringify(body), "uses requires tier 2");
      }
      assert.strictEqual(yield* patches.countQuotaPatches(admin.user.id), before);
    })
  );

  it.effect("refuses to publish a model role declaration while Models is off", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      const patches = yield* Patches.Patches;
      const before = yield* patches.countQuotaPatches(admin.user.id);
      const response = yield* api.publish({
        payload: publishRequest({
          html: html("Declares a role"),
          manifest: {
            ...Fixtures.manifest,
            uses: {
              triage: { kind: "models" as const, handle: "triage", id: "conn_role", revision: 1 }
            }
          }
        }),
        responseMode: "response-only"
      });
      assert.strictEqual(response.status, 422);
      const body = yield* response.json;
      assert.include(body, {
        code: "invalid_manifest",
        error: "Models isn't available on this server, so a model role can't be declared."
      });
      assert.strictEqual(yield* patches.countQuotaPatches(admin.user.id), before);
    })
  );

  it.effect("recovers a stored attempt even after the publishing machine is rate limited", () =>
    Effect.gen(function* () {
      const api = yield* client.pipe(
        Effect.provide(Fixtures.as(Fixtures.identities.quotaSibling)),
        Effect.provide(
          Layer.fresh(PatchesApi.layer.pipe(Layer.provide(publishConfig(CURRENT_RELEASE, 100, 1))))
        )
      );
      const payload = publishRequest({ html: html("Recoverable") });
      const first = yield* api.publish({ payload, responseMode: "response-only" });
      const refused = yield* api
        .publish({ payload: publishRequest({ html: html("New") }) })
        .pipe(Effect.flip);
      assert.include(refused, { code: "rate_limited" });
      const replayed = yield* api.publish({ payload, responseMode: "response-only" });
      assert.strictEqual(replayed.status, first.status);
      assert.strictEqual(yield* replayed.text, yield* first.text);
    })
  );

  it.effect("charges refused creates before validation but never charges stored replays", () =>
    Effect.gen(function* () {
      for (const [manifest, code] of [
        [{ ...Fixtures.manifest, release: "9.0.0" }, "release_mismatch"],
        [null, "invalid_manifest"]
      ] as const) {
        yield* Effect.gen(function* () {
          const payload = publishRequest({ html: html("Recoverable create") });
          const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
          const first = yield* api.publish({ payload });
          assert.deepStrictEqual(yield* api.publish({ payload }), first);
          const invalid = publishRequest({ html: html("Refused create") });
          const raw = yield* client.pipe(
            Effect.provide(
              HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
                next(
                  request.pipe(
                    HttpClientRequest.bearerToken(uploader.machine.id),
                    HttpClientRequest.bodyJsonUnsafe({ ...invalid, manifest })
                  )
                )
              )
            )
          );
          const rejected = yield* raw.publish({ payload: invalid, responseMode: "response-only" });
          assert.strictEqual(rejected.status, 422);
          assert.include(yield* rejected.json, { code });
          const throttled = yield* api.publish({
            payload: publishRequest({ html: html("New create") }),
            responseMode: "response-only"
          });
          assert.strictEqual(throttled.status, 429);
          assert.include(yield* throttled.json, { code: "rate_limited" });
          assert.deepStrictEqual(yield* api.publish({ payload }), first);
          const updated = yield* api.publish({
            payload: publishRequest({ html: html("Update still admitted"), patchId: first.patchId })
          });
          assert.strictEqual(updated.versionNumber, 2);
        }).pipe(
          Effect.provide(
            Layer.fresh(
              PatchesApi.layer.pipe(
                Layer.provide(Limits.layer),
                Layer.provide(publishConfig(CURRENT_RELEASE, 100, 100, 2))
              )
            )
          )
        );
      }
    })
  );

  it.effect(
    "checks the raw manifest and stamps the wire itself, never trusting a client field",
    () =>
      Effect.gen(function* () {
        const payload = publishRequest({ html: html("Wire stamp") });
        // Manifest shape rules are the api schema's; one case proves the raw body is checked.
        for (const [body, status] of [
          [{ ...payload, manifest: { ...Fixtures.manifest, files: { docs: {} } } }, 422],
          [{ ...payload, wireVersion: 999 }, 201],
          [{ publishKey: payload.publishKey, manifest: null }, 409]
        ] as const) {
          const api = yield* client.pipe(
            Effect.provide(
              HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
                next(
                  request.pipe(
                    HttpClientRequest.bearerToken(admin.machine.id),
                    HttpClientRequest.bodyJsonUnsafe(body)
                  )
                )
              )
            )
          );
          const response = yield* api.publish({ payload, responseMode: "response-only" });
          assert.strictEqual(response.status, status);
          const json = yield* response.json;
          if (status === 201) {
            const published = Schema.decodeUnknownSync(PublishCreated)(json);
            const version = Option.getOrThrow(
              yield* (yield* Patches.Patches).find(published.patchId)
            ).version;
            assert.strictEqual(version.wireVersion, WIRE_VERSION);
          } else {
            assert.include(json, {
              code: status === 422 ? "invalid_manifest" : "publish_key_conflict"
            });
          }
        }
      })
  );
});

// Shared tables live in the company's database: the block creates it once, with its layer.
const sharedTableLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* CompanyDatabases.CompanyDatabases).ensureReady(admin.company.id);
  })
).pipe(Layer.provideMerge(Layer.fresh(publishLayer)));

it.layer(sharedTableLayer, { timeout: "30 seconds" })("shared table publishing", (it) => {
  it.effect(
    "keeps shared metadata after omission and counts declaring patches across stored versions",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const consumer = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
        const patches = yield* Patches.Patches;
        const sourceManifest = {
          ...Fixtures.manifest,
          name: "shared-contacts",
          tables: {
            contacts: {
              description: "Notes keyed by id.",
              columns: { name: { kind: "text" as const } },
              indexes: { byName: { columns: ["name"] } },
              shared: true
            }
          }
        };
        const source = yield* owner.publish({
          payload: publishRequest({ html: html("Contacts"), manifest: sourceManifest })
        });
        const declaration = {
          kind: "sharedTable" as const,
          patchId: source.patchId,
          table: "contacts",
          id: sharedTableId(source.patchId, "contacts"),
          revision: source.schemaRevision
        };
        const evolvedManifest = {
          ...sourceManifest,
          tables: {
            contacts: {
              ...sourceManifest.tables.contacts,
              columns: {
                ...sourceManifest.tables.contacts.columns,
                email: { kind: "text" as const, optional: true }
              }
            }
          }
        };
        const evolved = yield* owner.publish({
          payload: publishRequest({
            patchId: source.patchId,
            html: html("Contacts with email"),
            manifest: evolvedManifest
          })
        });
        assert.strictEqual(evolved.schemaRevision, source.schemaRevision + 1);
        const omitted = yield* owner.publish({
          payload: publishRequest({
            patchId: source.patchId,
            html: html("Source omits contacts"),
            manifest: { ...Fixtures.manifest, name: source.name }
          })
        });
        assert.deepStrictEqual(omitted.unused.tables, ["contacts"]);
        const metadata = yield* patches.sharedTable(
          source.patchId,
          "contacts",
          reader.company.id,
          reader.user.id
        );
        assert.strictEqual(metadata.id, declaration.id);
        assert.strictEqual(metadata.schemaRevision, evolved.schemaRevision);
        assert.deepStrictEqual(
          metadata.definition.columns,
          evolvedManifest.tables.contacts.columns
        );
        assert.deepStrictEqual(metadata.definition.indexes.byName?.columns, ["name"]);
        assert.isTrue(metadata.definition.shared);
        yield* owner.share({
          params: { patchId: source.patchId },
          payload: new ShareRequest({ scope: "public" })
        });
        const consumerManifest = {
          ...Fixtures.manifest,
          name: "shared-consumer",
          tables: {
            notes: {
              description: "Records keyed by id.",
              columns: { contact: { kind: "ref" as const, table: declaration.id } },
              indexes: {}
            }
          },
          uses: { contacts: declaration, duplicate: declaration }
        };
        const undeclaredRef = yield* consumer.publish({
          payload: publishRequest({
            html: html("Undeclared shared ref"),
            manifest: { ...consumerManifest, uses: {} }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(undeclaredRef.status, 422);
        const refRefusal = yield* undeclaredRef.json.pipe(Effect.flatMap(decodeNotAdditive));
        assert.deepStrictEqual(
          refRefusal.changes.map((change) => change.object),
          ["notes.contact"]
        );
        const payload = yield* consumingRequest({
          html: html("Consumer"),
          manifest: consumerManifest
        });
        const [created, response] = yield* consumer.publish({
          payload,
          responseMode: "decoded-and-response"
        });
        assert.isTrue(
          created.warnings.some(
            (warning) =>
              warning.includes("revision 1") &&
              warning.includes("revision 2") &&
              warning.includes(declaration.id)
          )
        );
        const baseline = yield* consumer.inventory({ params: { patchId: created.patchId } });
        assert.deepStrictEqual(baseline.tables.notes?.columns.contact, {
          kind: "ref",
          table: declaration.id
        });
        const loaded = Option.getOrThrow(yield* patches.find(created.patchId));
        assert.deepInclude(loaded.version.manifest.uses.contacts, { id: declaration.id });
        yield* consumer.publish({
          payload: yield* consumingRequest({
            patchId: created.patchId,
            html: html("Another declaring version"),
            manifest: consumerManifest
          })
        });
        const historical = yield* consumer.publish({
          payload: yield* consumingRequest({
            html: html("Historical declaration"),
            manifest: {
              ...Fixtures.manifest,
              name: "historical-declaration",
              uses: { contacts: declaration }
            }
          })
        });
        yield* consumer.publish({
          payload: publishRequest({
            patchId: historical.patchId,
            html: html("No current declaration"),
            manifest: { ...Fixtures.manifest, name: historical.name }
          })
        });
        const sql = yield* SqlClient.SqlClient;
        for (const state of ["deleted", "retired", "disabled"] as const) {
          const inactive = yield* consumer.publish({
            payload: yield* consumingRequest({
              html: html(state),
              manifest: {
                ...Fixtures.manifest,
                name: `shared-${state}`,
                uses: { contacts: declaration }
              }
            })
          });
          if (state === "deleted")
            yield* consumer.delete({ params: { patchId: inactive.patchId }, query: {} });
          else if (state === "retired")
            yield* consumer.retire({
              params: { patchId: inactive.patchId },
              payload: new ForceRequest({})
            });
          else yield* sql`UPDATE patches SET disabled_at = now() WHERE id = ${inactive.patchId}`;
        }
        const unsharePayload = publishRequest({
          patchId: source.patchId,
          html: html("No longer shared"),
          manifest: {
            ...evolvedManifest,
            tables: { contacts: { ...evolvedManifest.tables.contacts, shared: false } }
          }
        });
        const blocked = yield* owner.publish({
          payload: unsharePayload,
          responseMode: "response-only"
        });
        assert.strictEqual(blocked.status, 409);
        expect(yield* blocked.json).toMatchObject({
          code: "has_dependants",
          dependants: [
            {
              patchId: historical.patchId,
              name: historical.name,
              owner: { id: reader.user.id, name: reader.user.name }
            },
            {
              patchId: created.patchId,
              name: created.name,
              owner: { id: reader.user.id, name: reader.user.name }
            }
          ]
        });
        yield* owner.publish({ payload: new PublishRequest({ ...unsharePayload, force: true }) });
        assert.deepStrictEqual(
          yield* consumer.inventory({ params: { patchId: created.patchId } }),
          baseline
        );
        assert.instanceOf(
          yield* patches
            .sharedTable(source.patchId, "contacts", reader.company.id, reader.user.id)
            .pipe(Effect.flip),
          Patches.PatchNotOpenable
        );
        const replay = yield* consumer.publish({ payload, responseMode: "response-only" });
        assert.strictEqual(yield* replay.text, yield* response.text);
        const store = yield* ContentStore.ContentStore;
        const before = yield* Stream.runCollect(store.list("patches/"));
        const refused = yield* consumer.publish({
          payload: yield* consumingRequest({
            patchId: created.patchId,
            html: html("Fresh attempt after unshare"),
            manifest: consumerManifest
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(refused.status, 422);
        assert.include(yield* refused.json, { code: "patch_not_openable" });
        assert.deepStrictEqual(yield* Stream.runCollect(store.list("patches/")), before);
      })
  );

  it.effect(
    "refuses unavailable shared identities before bytes and never rebinds a recreated name",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const consumer = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
        const manifest = {
          ...Fixtures.manifest,
          name: "stable-source-name",
          tables: {
            contacts: { description: "Notes keyed by id.", columns: {}, indexes: {}, shared: true }
          }
        };
        const source = yield* owner.publish({
          payload: publishRequest({ html: html("Source"), manifest })
        });
        const declaration = {
          kind: "sharedTable" as const,
          patchId: source.patchId,
          table: "contacts",
          id: sharedTableId(source.patchId, "contacts"),
          revision: source.schemaRevision
        };
        const store = yield* ContentStore.ContentStore;
        const before = yield* Stream.runCollect(store.list("patches/"));
        for (const unavailable of [
          { ...declaration, id: "forged-id" },
          { ...declaration, table: "missing", id: sharedTableId(source.patchId, "missing") },
          { ...declaration, patchId: "abcdefghijkl", id: "abcdefghijkl/contacts" }
        ]) {
          const refused = yield* consumer.publish({
            payload: yield* consumingRequest({
              html: html("Refused consumer"),
              manifest: { ...Fixtures.manifest, uses: { contacts: unavailable } }
            }),
            responseMode: "response-only"
          });
          assert.strictEqual(refused.status, 422);
          assert.include(yield* refused.json, { code: "patch_not_openable" });
        }
        assert.deepStrictEqual(yield* Stream.runCollect(store.list("patches/")), before);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO companies (id, handle, name)
        VALUES ('cmp_shared_foreign', 'shared-foreign', 'Foreign company')`;
        yield* sql`UPDATE patches SET company_id = 'cmp_shared_foreign' WHERE id = ${source.patchId}`;
        const foreign = yield* consumer.publish({
          payload: yield* consumingRequest({
            html: html("Foreign consumer"),
            manifest: { ...Fixtures.manifest, uses: { contacts: declaration } }
          }),
          responseMode: "response-only"
        });
        assert.include(yield* foreign.json, { code: "patch_not_openable" });
        assert.deepStrictEqual(yield* Stream.runCollect(store.list("patches/")), before);
        yield* sql`UPDATE patches SET company_id = ${uploader.company.id} WHERE id = ${source.patchId}`;
        yield* owner.retire({ params: { patchId: source.patchId }, payload: new ForceRequest({}) });
        const retired = yield* consumer.publish({
          payload: yield* consumingRequest({
            html: html("Retired source"),
            manifest: { ...Fixtures.manifest, uses: { contacts: declaration } }
          }),
          responseMode: "response-only"
        });
        assert.include(yield* retired.json, { code: "patch_not_openable" });
        assert.deepStrictEqual(yield* Stream.runCollect(store.list("patches/")), before);
        yield* owner.delete({ params: { patchId: source.patchId }, query: {} });
        yield* TestClock.adjust("30 days");
        yield* (yield* Patches.Patches).purgeDeleted(source.patchId);
        const replacement = yield* owner.publish({
          payload: publishRequest({ html: html("Replacement"), manifest })
        });
        assert.strictEqual(replacement.name, source.name);
        assert.notStrictEqual(replacement.patchId, source.patchId);
        const refused = yield* consumer.publish({
          payload: yield* consumingRequest({
            html: html("Old identity"),
            manifest: { ...Fixtures.manifest, uses: { contacts: declaration } }
          }),
          responseMode: "response-only"
        });
        assert.include(yield* refused.json, { code: "patch_not_openable" });
        const patches = yield* Patches.Patches;
        assert.instanceOf(
          yield* patches
            .sharedTable(source.patchId, "contacts", reader.company.id, reader.user.id)
            .pipe(Effect.flip),
          Patches.PatchNotOpenable
        );
        assert.strictEqual(
          (yield* patches.sharedTable(
            replacement.patchId,
            "contacts",
            reader.company.id,
            reader.user.id
          )).id,
          sharedTableId(replacement.patchId, "contacts")
        );
      })
  );
});

const sourceConnection = Effect.fn("test.sourceConnection")(function* (handle: string) {
  const display = { host: "warehouse.example", port: 5432, database: "warehouse", role: "reader" };
  const snapshot = { version: 1 as const, relations: [], enums: [], exclusions: [] };
  // Substitute only the outside source; encryption, persistence and publishing remain real.
  const connections = yield* SqlConnectionStore.make.pipe(
    Effect.provideService(PostgresSource.Source, {
      test: () => Effect.succeed(display),
      inspect: () => Effect.succeed({ display, snapshot })
    })
  );
  const connection = yield* connections.connect({
    integration: "postgres",
    companyId: admin.company.id,
    userId: admin.user.id,
    handle,
    description: "Publish contract source",
    credentials: Redacted.make(
      "postgresql://reader:private-test-password@warehouse.example/warehouse"
    )
  });
  return {
    connections,
    connection,
    snapshot,
    identity: { companyId: admin.company.id, userId: admin.user.id, id: connection.id },
    declaration: {
      kind: "postgres" as const,
      handle,
      id: connection.id,
      revision: connection.metadataRevision
    }
  };
});

it.layer(Layer.fresh(publishLayer))("Postgres declaration publishing", (it) => {
  it.effect("a narrowing that waits on a publish still refuses to cut that publish off", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { connections, identity, declaration } = yield* sourceConnection("narrowing-race");
      const team = yield* (yield* Teams.Teams).create({
        companyId: admin.company.id,
        actorId: admin.user.id,
        name: "Race builders"
      });
      const narrowing = { ...identity, audience: { kind: "teams" as const, teamIds: [team.id] } };
      const input = Fixtures.recordInput(uploader, {
        manifest: { ...Fixtures.manifest, tier: 2, uses: { sales: declaration } }
      });
      // The owner, on no team, publishes with the connection and holds the company until it commits.
      const ran = yield* Deferred.make<number>();
      const commit = yield* Deferred.make<void>();
      const publishing = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Fixtures.record(input);
            const [session] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`;
            if (session !== undefined) yield* Deferred.succeed(ran, session.pid);
            yield* Deferred.await(commit);
          })
        )
        .pipe(Effect.forkScoped);
      const holder = yield* Deferred.await(ran);
      const saving = yield* connections
        .setAudience(narrowing)
        .pipe(Effect.result, Effect.forkScoped);
      yield* sql`SELECT pid FROM pg_stat_activity WHERE ${holder} = ANY(pg_blocking_pids(pid))`.pipe(
        Effect.repeat({ until: (rows) => rows.length > 0 })
      );
      yield* Deferred.succeed(commit, undefined);
      yield* Fiber.join(publishing);
      const saved = yield* Fiber.join(saving);
      const refused = Result.isFailure(saved) ? saved.failure : undefined;
      assert.strictEqual(refused?._tag ?? "saved", "ConnectionCutsOff");
      assert.lengthOf(refused?._tag === "ConnectionCutsOff" ? refused.patches : [], 1);
      assert.deepStrictEqual(yield* connections.audience(admin.company.id, identity.id), {
        kind: "company"
      });
      // Saving again with the acknowledgement goes ahead.
      yield* connections.setAudience({ ...narrowing, acknowledged: true });
      assert.deepStrictEqual(
        yield* connections.audience(admin.company.id, identity.id),
        narrowing.audience
      );
    }).pipe(Effect.scoped)
  );

  it.effect("publish requires the owner's current connection build access", () =>
    Effect.gen(function* () {
      const { connections, identity, declaration } = yield* sourceConnection("owner-build-access");
      const team = yield* (yield* Teams.Teams).create({
        companyId: admin.company.id,
        actorId: admin.user.id,
        name: "Connection builders"
      });
      yield* connections.setAudience({
        ...identity,
        audience: { kind: "teams", teamIds: [team.id] }
      });
      const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const request = yield* consumingRequest({
        html: html("Owner connection access"),
        manifest: { ...Fixtures.manifest, name: "owner-build-access", uses: { sales: declaration } }
      });
      const denied = yield* api.publish({ payload: request, responseMode: "response-only" });
      assert.equal(denied.status, 400);
      assert.include(yield* denied.json, { code: "connection_access_denied" });
      yield* (yield* Teams.Teams).setMemberships({
        companyId: admin.company.id,
        actorId: admin.user.id,
        teamId: team.id,
        add: [uploader.user.id]
      });
      const published = yield* api.publish({
        payload: new PublishRequest({ ...request, publishKey: crypto.randomUUID() }),
        responseMode: "response-only"
      });
      assert.equal(published.status, 201);
    })
  );

  it.effect("publishes a version its guests can't open, and says why only when it has guests", () =>
    Effect.gen(function* () {
      const { connections, identity, declaration } = yield* sourceConnection("guest-warehouse");
      const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const version = (patchId?: string) =>
        Effect.flatMap(
          consumingRequest({
            html: html("Guest report"),
            manifest: { ...Fixtures.manifest, name: "guest-report", uses: { sales: declaration } },
            ...(patchId === undefined ? {} : { patchId })
          }),
          (payload) => api.publish({ payload })
        );
      const created = yield* version();
      yield* connections.blockGuests({ ...identity, block: true });
      const warning = GuestGrants.warning({
        code: "connection_blocked",
        integration: "postgres",
        handle: "guest-warehouse"
      });
      assert.notInclude((yield* version(created.patchId)).warnings, warning);

      const guest = yield* (yield* Companies.Companies).create({
        handle: "guest-publish",
        name: "Guest Publish",
        clerkUserId: "user_guest_publish",
        email: "gina@guest-publish.example",
        userName: "Gina"
      });
      // Share refuses with the reason's code and source, which the caller words.
      const refused = yield* api.addGuest({
        params: { patchId: created.patchId },
        query: {},
        payload: new GuestRequest({ email: guest.user.email }),
        responseMode: "response-only"
      });
      assert.strictEqual(refused.status, 422);
      const refusedBody = yield* refused.json;
      expect(refusedBody).toMatchObject({
        ok: false,
        code: "guests_unavailable",
        reason: { code: "connection_blocked", integration: "postgres", handle: "guest-warehouse" }
      });
      // A value that isn't one valid list names nothing and refuses nothing: the same answer.
      for (const values of IntegrationsQuery.malformed) {
        const raw = yield* rawClient(uploader, values);
        const again = yield* raw.addGuest({
          params: { patchId: created.patchId },
          query: {},
          payload: new GuestRequest({ email: guest.user.email }),
          responseMode: "response-only"
        });
        assert.strictEqual(again.status, 422, values.join("&"));
        assert.deepStrictEqual(yield* again.json, refusedBody);
      }
      yield* (yield* GuestGrants.GuestGrants).grant({
        patchId: created.patchId,
        userId: guest.user.id,
        grantedBy: uploader.user.id
      });
      const updated = yield* version(created.patchId);
      assert.instanceOf(updated, PublishUpdated);
      assert.include(updated.warnings, warning);
    })
  );
  it.effect(
    "binds an immutable connection snapshot and refuses new publishes after disconnect or discovery",
    () =>
      Effect.gen(function* () {
        const { connections, connection, snapshot, identity, declaration } =
          yield* sourceConnection("publish-warehouse");
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const payload = yield* consumingRequest({
          html: html("Warehouse report"),
          manifest: { ...Fixtures.manifest, name: "warehouse-report", uses: { sales: declaration } }
        });
        const created = yield* api.publish({ payload });
        const patches = yield* Patches.Patches;
        const loaded = Option.getOrThrow(yield* patches.find(created.patchId));
        assert.deepStrictEqual(loaded.version.manifest.uses.sales, declaration);
        assert.deepStrictEqual(yield* connections.snapshot(admin.company.id, connection.id, 1), {
          integration: "postgres",
          snapshot
        });

        yield* connections.disconnect(identity);
        const objects = yield* ContentStore.ContentStore;
        const before = yield* Stream.runCollect(objects.list("patches/"));
        const refused = yield* api.publish({
          payload: publishRequest({
            ...payload,
            patchId: created.patchId,
            publishKey: crypto.randomUUID()
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(refused.status, 422);
        assert.include(yield* refused.json, { code: "connection_not_connected" });
        assert.deepStrictEqual(yield* Stream.runCollect(objects.list("patches/")), before);
        assert.deepStrictEqual(yield* api.publish({ payload }), created);

        yield* connections.reconnect(identity);
        const refreshed = yield* connections.refresh(identity);
        const stale = yield* api.publish({
          payload: publishRequest({
            ...payload,
            patchId: created.patchId,
            publishKey: crypto.randomUUID()
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(stale.status, 422);
        assert.include(yield* stale.json, { code: "stale_generated" });
        const ahead = yield* api.publish({
          payload: yield* consumingRequest({
            ...payload,
            patchId: created.patchId,
            publishKey: crypto.randomUUID(),
            manifest: {
              ...payload.manifest,
              uses: { sales: { ...declaration, revision: refreshed.metadataRevision + 1 } }
            }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(ahead.status, 422);
        assert.include(yield* ahead.json, { code: "stale_generated" });
        const updated = yield* api.publish({
          payload: yield* consumingRequest({
            ...payload,
            patchId: created.patchId,
            publishKey: crypto.randomUUID(),
            manifest: {
              ...payload.manifest,
              uses: { sales: { ...declaration, revision: refreshed.metadataRevision } }
            }
          })
        });
        assert.strictEqual(updated.versionNumber, 2);
        assert.deepStrictEqual(
          Option.getOrThrow(yield* patches.find(created.patchId, 1)).version.manifest.uses.sales,
          declaration
        );
        yield* api.publish({
          payload: publishRequest({
            html: html("No current declaration"),
            patchId: created.patchId,
            manifest: { ...Fixtures.manifest, name: "warehouse-report" }
          })
        });
        assert.instanceOf(
          yield* connections.delete(identity).pipe(Effect.flip),
          ConnectionStore.ConnectionInUse
        );
      })
  );

  it.effect("binds a PostHog connection's events revision and refuses it once refreshed", () =>
    Effect.gen(function* () {
      const project = {
        region: "us",
        id: 2468,
        key: "phx_publishContractKey",
        events: [{ name: "patch.opened" }]
      } satisfies PostHogDouble.Project;
      const connections = yield* SqlConnectionStore.make.pipe(
        Effect.provide(PostHogDouble.make(PostHogDouble.project(project)).layer)
      );
      const connection = yield* connections.connect({
        integration: "posthog",
        companyId: admin.company.id,
        userId: admin.user.id,
        handle: "publish-analytics",
        description: "Publish contract analytics",
        credentials: PostHogDouble.credentials(project)
      });
      const declaration = {
        kind: "posthog" as const,
        handle: connection.handle,
        id: connection.id,
        revision: connection.metadataRevision
      };
      const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const payload = yield* consumingRequest({
        html: html("Analytics report"),
        manifest: {
          ...Fixtures.manifest,
          name: "analytics-report",
          uses: { analytics: declaration }
        }
      });
      const created = yield* api.publish({ payload });
      const patches = yield* Patches.Patches;
      assert.deepStrictEqual(
        Option.getOrThrow(yield* patches.find(created.patchId)).version.manifest.uses.analytics,
        declaration
      );
      yield* connections.refresh({
        companyId: admin.company.id,
        userId: admin.user.id,
        id: connection.id
      });
      const stale = yield* api.publish({
        payload: publishRequest({
          ...payload,
          patchId: created.patchId,
          publishKey: crypto.randomUUID()
        }),
        responseMode: "response-only"
      });
      assert.strictEqual(stale.status, 422);
      assert.include(yield* stale.json, { code: "stale_generated" });
      // A Postgres declaration can't claim the PostHog connection's identity.
      const mismatched = yield* api.publish({
        payload: yield* consumingRequest({
          ...payload,
          patchId: created.patchId,
          publishKey: crypto.randomUUID(),
          manifest: {
            ...payload.manifest,
            uses: { analytics: { ...declaration, kind: "postgres", revision: 2 } }
          }
        }),
        responseMode: "response-only"
      });
      assert.include(yield* mismatched.json, { code: "connection_not_connected" });
    })
  );

  it.effect("binds a Pidgeon connection's snapshot revision and refuses it once refreshed", () =>
    Effect.gen(function* () {
      const connections = yield* SqlConnectionStore.make.pipe(
        Effect.provide(PidgeonTest.canned().layer)
      );
      yield* PidgeonTest.seed({
        id: "conn_publish_support",
        companyId: admin.company.id,
        userId: admin.user.id,
        handle: "publish-support"
      });
      const connection = yield* connections.get(admin.company.id, "conn_publish_support");
      const declaration = {
        kind: "pidgeon" as const,
        handle: connection.handle,
        id: connection.id,
        revision: connection.metadataRevision
      };
      const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const payload = yield* consumingRequest({
        html: html("Support desk"),
        manifest: { ...Fixtures.manifest, name: "support-desk", uses: { mail: declaration } }
      });
      const created = yield* api.publish({ payload });
      const patches = yield* Patches.Patches;
      assert.deepStrictEqual(
        Option.getOrThrow(yield* patches.find(created.patchId)).version.manifest.uses.mail,
        declaration
      );
      // Refresh labels as the store saves one: a second snapshot, and the revision moves to it.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO connection_snapshots
        (company_id, connection_id, integration, revision, snapshot, created_at)
        SELECT company_id, connection_id, integration, 2, snapshot, now() FROM connection_snapshots
        WHERE connection_id = ${connection.id} AND revision = 1`;
      yield* sql`UPDATE connections SET metadata_revision = 2 WHERE id = ${connection.id}`;
      const stale = yield* api.publish({
        payload: publishRequest({
          ...payload,
          patchId: created.patchId,
          publishKey: crypto.randomUUID()
        }),
        responseMode: "response-only"
      });
      assert.strictEqual(stale.status, 422);
      assert.include(yield* stale.json, { code: "stale_generated" });
      // A stored version declares it now, so it can't be deleted.
      assert.instanceOf(
        yield* connections
          .delete({ companyId: admin.company.id, userId: admin.user.id, id: connection.id })
          .pipe(Effect.flip),
        ConnectionStore.ConnectionInUse
      );
    })
  );

  it.effect("serializes deletion against the transaction recording a declaring version", () =>
    Effect.gen(function* () {
      const { connections, identity, declaration } = yield* sourceConnection("locked-warehouse");
      const sql = yield* SqlClient.SqlClient;
      const content = yield* Content.Content;
      const locked = yield* Deferred.make<number>();
      const waiting = yield* Deferred.make<number>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* connections.resolve(identity.companyId, declaration);
            const [row] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
            yield* Deferred.succeed(locked, row!.pid);
            yield* Deferred.await(release);
            return yield* content.publish(
              Fixtures.publishInput(admin, {
                html: html("Locked connection"),
                title: "Locked connection",
                manifest: {
                  ...Fixtures.manifest,
                  name: "locked-connection",
                  uses: { sales: declaration }
                }
              })
            );
          })
        )
        .pipe(Effect.forkScoped);
      const holderPid = yield* Deferred.await(locked);
      const deletion = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [row] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
            yield* Deferred.succeed(waiting, row!.pid);
            return yield* connections.delete(identity);
          })
        )
        .pipe(Effect.result, Effect.forkScoped);
      yield* Effect.gen(function* () {
        const deletionPid = yield* Deferred.await(waiting);
        assert.notStrictEqual(deletionPid, holderPid);
        yield* sql<{ waiting: boolean }>`
          SELECT ${holderPid} = ANY(pg_blocking_pids(${deletionPid})) AS waiting
        `.pipe(Effect.repeat({ until: (rows) => rows[0]!.waiting }));
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      const created = yield* Fiber.join(holder);
      const refused = yield* Fiber.join(deletion);
      assert.isTrue(Result.isFailure(refused));
      if (Result.isFailure(refused))
        assert.instanceOf(refused.failure, ConnectionStore.ConnectionInUse);
      assert.deepStrictEqual(
        Option.getOrThrow(yield* (yield* Patches.Patches).find(created.patchId)).version.manifest
          .uses.sales,
        declaration
      );
    }).pipe(Effect.scoped)
  );
});

const tier2Handlers = {
  "demo.write": { kind: "mutation" as const, args: {}, result: { kind: "text" as const } },
  "demo.read": { kind: "query" as const, args: {}, result: { kind: "text" as const } }
};
/** Built once: every tier 2 publish in this file sends the same server artifact. */
let tier2Text: Promise<string> | undefined;
const tier2Bundle = Effect.promise(() => (tier2Text ??= buildTier2Bundle()));
async function buildTier2Bundle() {
  const built = await build({
    stdin: {
      contents: `import { createGuest, query, mutation, t } from "patchy/server";
        export default createGuest({ demo: {
          write: mutation({ args: {}, result: t.text(), handler: async () => "saved" }),
          read: query({ args: {}, result: t.text(), handler: async () => "loaded" })
        } });`,
      resolveDir: new URL("../../patchy", import.meta.url).pathname,
      sourcefile: "publish-acceptance.ts"
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    conditions: ["development"]
  });
  return built.outputFiles[0]!.text;
}

/** A tier 2 bundle whose agent area is the given createGuest source, marked as a build of agent/ does. */
const agentBundle = (tools: string) =>
  Effect.promise(async () => {
    const built = await build({
      stdin: {
        contents: `import { createGuest, query, mutation, t } from "patchy/server";
          const marked = (tools) => Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, { ...tool, descriptor: { ...tool.descriptor, agentTool: true } }]));
          export default createGuest({ agent: marked(${tools}) });`,
        resolveDir: new URL("../../patchy", import.meta.url).pathname,
        sourcefile: "agent-area-check.ts"
      },
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      target: "es2022",
      conditions: ["development"]
    });
    return built.outputFiles[0]!.text;
  });

/** Publishing with the host's Models switch on, over the same store, keys and database. */
const modelsLayer = Layer.mergeAll(PatchesApi.layer, HttpServer.layerServices).pipe(
  Layer.provideMerge(Fixtures.authorization),
  Layer.provideMerge(feedbackSwitchOn),
  Layer.provideMerge(Layer.mergeAll(Content.layer, Limits.layer)),
  Layer.provideMerge(
    Layer.mergeAll(GuestGrants.layer.pipe(Layer.provideMerge(Patches.layer)), looks, memoryStore)
  ),
  Layer.provideMerge(recordingAnalytics),
  Layer.provideMerge(
    Layer.mergeAll(InvocationLog.layer, Layer.merge(Users.layer, Teams.layer), Companies.layer)
  ),
  Layer.provideMerge(Fixtures.database),
  Layer.provide(publishConfig(CURRENT_RELEASE, 100, 100, 100, { PATCHY_MODELS: "true" }))
);

/**
 * A stored version's role, exactly as every release that reads one reads it: the release before
 * this one read this shape strictly, so a version published here is one it can serve.
 */
const storedRole = (id: string) => ({ kind: "models" as const, handle: "triage", id, revision: 1 });

/** The admin's OpenAI key and a decision role on it, and every change they report. */
const modelRole = Effect.fn("test.modelRole")(function* (handle: string) {
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: admin.company.id, userId: admin.user.id };
  const reports: Array<ConnectionStore.ModelsChanged> = [];
  const report: ConnectionStore.ModelsReport = (changed) =>
    Effect.sync(() => void reports.push(changed));
  const provider = yield* store.connectProvider(
    {
      ...who,
      provider: "openai",
      handle: `${handle}-key`,
      credentials: Redacted.make("sk-publish-test")
    },
    report
  );
  const role = yield* store.createRole(
    {
      ...who,
      handle,
      kind: "decision",
      description: "Sorts requests",
      providerId: provider.id,
      model: "gpt-6-luna"
    },
    report
  );
  return {
    store,
    who,
    reports,
    report,
    provider,
    role,
    declaration: {
      kind: "models" as const,
      handle,
      id: role.id,
      revision: role.metadataRevision
    }
  };
});

it.layer(Layer.fresh(modelsLayer))("model role declaration publishing", (it) => {
  it.effect("publishes a usable role, stored in the shape the release before reads", () =>
    Effect.gen(function* () {
      const { declaration, role } = yield* modelRole("triage");
      const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const created = yield* api.publish({
        payload: yield* consumingRequest({
          html: html("Sorts requests"),
          manifest: { ...Fixtures.manifest, name: "role-sorter", uses: { triage: declaration } }
        })
      });
      const sql = yield* SqlClient.SqlClient;
      const [stored] = yield* sql<{ readonly manifest: { readonly uses: unknown } }>`SELECT manifest
        FROM patch_versions WHERE id = ${created.versionId}`;
      assert.deepStrictEqual(stored?.manifest.uses, { triage: storedRole(role.id) });
      assert.deepStrictEqual(
        Schema.decodeUnknownSync(Manifest, { onExcessProperty: "error" })(stored?.manifest).uses,
        { triage: storedRole(role.id) }
      );
    })
  );

  it.effect(
    "refuses to share a patch whose role blocks guests, as words alone to a CLI from before Models",
    () =>
      Effect.gen(function* () {
        const { store, who, role, declaration } = yield* modelRole("guest-blocked");
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const created = yield* api.publish({
          payload: yield* consumingRequest({
            html: html("Guest sorter"),
            manifest: { ...Fixtures.manifest, name: "guest-sorter", uses: { triage: declaration } }
          })
        });
        yield* store.blockGuests({ ...who, id: role.id, block: true });
        const guest = yield* (yield* Companies.Companies).create({
          handle: "guest-blocked-role",
          name: "Guest Blocked Role",
          clerkUserId: "user_guest_blocked_role",
          email: "gil@guest-blocked-role.example",
          userName: "Gil"
        });
        const share = (decodes?: string) =>
          api.addGuest({
            params: { patchId: created.patchId },
            query: decodes === undefined ? {} : { integrations: decodes },
            payload: new GuestRequest({ email: guest.user.email }),
            responseMode: "response-only"
          });
        const words =
          "Guests can't open this patch. It uses models/guest-blocked, which blocks guests.";

        // A CLI that decodes roles gets the reason, as for any connection.
        const named = yield* share(integrations.join(","));
        assert.strictEqual(named.status, 422);
        const reasoned = yield* named.json;
        expect(reasoned).toMatchObject({
          ok: false,
          code: "guests_unavailable",
          reason: { code: "connection_blocked", integration: "models", handle: "guest-blocked" }
        });
        // Which release 45's CLI can't read, so it never gets that: it names nothing, and a newer
        // CLI that leaves out models is the same. Each reads the words as any 400.
        assert.isTrue(
          Exit.isFailure(Schema.decodeUnknownExit(Release45.GuestsUnavailable)(reasoned))
        );
        for (const decodes of [undefined, Release45.integrations.join(",")]) {
          const older = yield* share(decodes);
          assert.strictEqual(older.status, 400, String(decodes));
          const body = Schema.decodeUnknownSync(BadRequest)(yield* older.json);
          assert.include(body.error, words);
        }
        // A value that isn't one valid list names nothing, so it reads as an older CLI's request,
        // and a patch with no connection is shared whatever the value.
        const plain = yield* api.publish({
          payload: yield* consumingRequest({
            html: html("Plain sorter"),
            manifest: { ...Fixtures.manifest, name: "plain-sorter" }
          })
        });
        for (const values of IntegrationsQuery.malformed) {
          const raw = yield* rawClient(uploader, values);
          const blocked = yield* raw.addGuest({
            params: { patchId: created.patchId },
            query: {},
            payload: new GuestRequest({ email: guest.user.email }),
            responseMode: "response-only"
          });
          assert.strictEqual(blocked.status, 400, values.join("&"));
          assert.include(Schema.decodeUnknownSync(BadRequest)(yield* blocked.json).error, words);
          const shared = yield* raw.addGuest({
            params: { patchId: plain.patchId },
            query: {},
            payload: new GuestRequest({ email: guest.user.email }),
            responseMode: "response-only"
          });
          assert.strictEqual(shared.status, 200, values.join("&"));
        }
        assert.deepStrictEqual(
          (yield* api.listGuests({ params: { patchId: created.patchId } })).guests,
          []
        );

        // An owner the role's audience no longer admits is still refused, and told no role's
        // name, even naming models.
        const unnamed = `Guests can't open this patch. ${GuestGrants.unnamedBlock}`;
        const team = yield* (yield* Teams.Teams).create({
          companyId: admin.company.id,
          actorId: admin.user.id,
          name: "Blocked role builders"
        });
        yield* store.setAudience({
          ...who,
          id: role.id,
          audience: { kind: "teams", teamIds: [team.id] },
          acknowledged: true
        });
        for (const decodes of [integrations.join(","), undefined]) {
          const outside = yield* share(decodes);
          assert.strictEqual(outside.status, 400, String(decodes));
          const said = yield* outside.json;
          assert.deepStrictEqual(Schema.decodeUnknownSync(BadRequest)(said), {
            ok: false,
            error: unnamed
          });
          assert.notInclude(JSON.stringify(said), "guest-blocked");
          assert.notInclude(JSON.stringify(said), "models");
        }
        // With Models off the role still blocks guests, and nobody, an admin included, is told
        // its name.
        const off = yield* SqlConnectionStore.make.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
        );
        const grants = yield* GuestGrants.make.pipe(
          Effect.provideService(ConnectionStore.ConnectionStore, off)
        );
        for (const actor of [
          { userId: uploader.user.id, admin: false },
          { userId: admin.user.id, admin: true }
        ]) {
          const refused = yield* Effect.flip(
            grants.share({ patchId: created.patchId, actor, email: guest.user.email })
          );
          assert.strictEqual(refused._tag, "GuestsUnavailable");
          assert.strictEqual(refused.message, unnamed);
        }
        assert.deepStrictEqual(
          (yield* api.listGuests({ params: { patchId: created.patchId } })).guests,
          []
        );
      })
  );

  it.effect("refuses a role that is paused, on a paused provider, stale or not the owner's", () =>
    Effect.gen(function* () {
      const { store, who, provider, role, declaration } = yield* modelRole("refusals");
      const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const publish = (uses: Record<string, typeof declaration>) =>
        Effect.flatMap(
          consumingRequest({
            html: html("Refused role"),
            manifest: { ...Fixtures.manifest, name: "refused-role", uses }
          }),
          (payload) => api.publish({ payload, responseMode: "response-only" })
        );
      const refused = Effect.fnUntraced(function* (
        uses: Record<string, typeof declaration>,
        code: string,
        error?: string
      ) {
        const response = yield* publish(uses);
        assert.strictEqual(response.status, code === "connection_access_denied" ? 400 : 422);
        assert.include(yield* response.json, { code, ...(error === undefined ? {} : { error }) });
      });
      // Each says which it is, as discovery does, never naming the provider.
      yield* store.changeModels({ ...who, id: role.id, change: { kind: "pause" } });
      yield* refused(
        { triage: declaration },
        "connection_not_connected",
        "A model role it declares is paused. Ask a company administrator to resume it at /settings/integrations/models."
      );
      yield* store.changeModels({ ...who, id: role.id, change: { kind: "resume" } });
      const resumed = {
        ...declaration,
        revision: (yield* store.get(who.companyId, role.id)).metadataRevision
      };
      // A role whose own state is fine says its provider is paused, and where it's resumed.
      yield* store.changeModels({ ...who, id: provider.id, change: { kind: "pause" } });
      yield* refused(
        { triage: resumed },
        "connection_not_connected",
        "A model role it declares is on a paused model provider. Ask a company administrator to resume the provider at /settings/integrations/models."
      );
      // A paused provider resumes only on a passing check of its key, as the Models page asks one.
      const key = yield* store.providerKey(who.companyId, provider.id);
      yield* store.changeModels({
        ...who,
        id: provider.id,
        change: {
          kind: "resume",
          checked: { revision: key.credentialRevision, startedAt: key.startedAt }
        }
      });
      // A release that doesn't know the provider's integration can't reach it.
      const earlier = yield* SqlConnectionStore.knowing([
        "postgres",
        "posthog",
        "pidgeon",
        "attio",
        "imap",
        "github",
        "models"
      ]);
      const unknown = yield* Effect.flip(earlier.resolveProviders(who.companyId, [role.id]));
      assert.strictEqual(
        unknown.message,
        "A model role it declares has a model provider that isn't available on this server."
      );
      yield* refused({ triage: { ...resumed, revision: resumed.revision + 1 } }, "stale_generated");
      const team = yield* (yield* Teams.Teams).create({
        companyId: admin.company.id,
        actorId: admin.user.id,
        name: "Role builders"
      });
      yield* store.setAudience({
        ...who,
        id: role.id,
        audience: { kind: "teams", teamIds: [team.id] }
      });
      yield* refused({ triage: resumed }, "connection_access_denied");

      // To an owner outside its audience a paused role reads exactly as a missing one, in the
      // words every paused or missing connection gets.
      const answered = Effect.fnUntraced(function* (uses: Record<string, typeof declaration>) {
        const response = yield* publish(uses);
        return { status: response.status, body: yield* response.json };
      });
      yield* store.changeModels({ ...who, id: role.id, change: { kind: "pause" } });
      const pausedOutside = yield* answered({ triage: resumed });
      assert.deepStrictEqual(
        pausedOutside,
        yield* answered({ triage: { ...resumed, id: "conn_gone" } })
      );
      assert.strictEqual(pausedOutside.status, 422);
      assert.include(pausedOutside.body, {
        code: "connection_not_connected",
        error: "This connection is paused. Ask a company administrator to resume it."
      });
      // An owner its audience admits is told the role is paused.
      yield* (yield* Teams.Teams).setMemberships({
        companyId: admin.company.id,
        actorId: admin.user.id,
        teamId: team.id,
        add: [uploader.user.id]
      });
      yield* refused(
        { triage: resumed },
        "connection_not_connected",
        "A model role it declares is paused. Ask a company administrator to resume it at /settings/integrations/models."
      );
    })
  );

  it.effect("a role's delete waiting on a publish that declares it is refused once it lands", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { store, who, role, declaration } = yield* modelRole("delete-race");
      const input = Fixtures.recordInput(uploader, {
        manifest: { ...Fixtures.manifest, tier: 2, uses: { triage: declaration } }
      });
      const ran = yield* Deferred.make<number>();
      const commit = yield* Deferred.make<void>();
      const publishing = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Fixtures.record(input);
            const [session] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`;
            if (session !== undefined) yield* Deferred.succeed(ran, session.pid);
            yield* Deferred.await(commit);
          })
        )
        .pipe(Effect.forkScoped);
      const holder = yield* Deferred.await(ran);
      const deleting = yield* store
        .changeModels({ ...who, id: role.id, change: { kind: "delete" } })
        .pipe(Effect.result, Effect.forkScoped);
      yield* sql`SELECT pid FROM pg_stat_activity WHERE ${holder} = ANY(pg_blocking_pids(pid))`.pipe(
        Effect.repeat({ until: (rows) => rows.length > 0 })
      );
      yield* Deferred.succeed(commit, undefined);
      yield* Fiber.join(publishing);
      const deleted = yield* Fiber.join(deleting);
      assert.strictEqual(
        Result.isFailure(deleted) ? deleted.failure._tag : "deleted",
        "ConnectionInUse"
      );
    }).pipe(Effect.scoped)
  );

  it.effect("a provider's pause waiting on a publish names the patch that publish makes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { store, who, provider, report, declaration } = yield* modelRole("pause-race");
      const input = Fixtures.recordInput(uploader, {
        manifest: {
          ...Fixtures.manifest,
          tier: 2,
          name: "paused-sorter",
          uses: { triage: declaration }
        }
      });
      const ran = yield* Deferred.make<number>();
      const commit = yield* Deferred.make<void>();
      const publishing = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Fixtures.record(input);
            const [session] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`;
            if (session !== undefined) yield* Deferred.succeed(ran, session.pid);
            yield* Deferred.await(commit);
          })
        )
        .pipe(Effect.forkScoped);
      const holder = yield* Deferred.await(ran);
      const pausing = yield* store
        .changeModels({ ...who, id: provider.id, change: { kind: "pause" } }, report)
        .pipe(Effect.forkScoped);
      yield* sql`SELECT pid FROM pg_stat_activity WHERE ${holder} = ANY(pg_blocking_pids(pid))`.pipe(
        Effect.repeat({ until: (rows) => rows.length > 0 })
      );
      yield* Deferred.succeed(commit, undefined);
      yield* Fiber.join(publishing);
      assert.deepStrictEqual((yield* Fiber.join(pausing)).affected, ["paused-sorter"]);
    }).pipe(Effect.scoped)
  );
});

it.layer(Layer.fresh(publishLayer))("tier 2 publishing", (it) => {
  it.effect(
    "retains both artifacts and prevents public sharing, publishing and rollback",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const server = yield* tier2Bundle;
        const page = html("Two artifacts 東京");
        const manifest = {
          ...Fixtures.manifest,
          tier: 2 as const,
          handlers: tier2Handlers,
          // The manifest is client supplied; analytics reports only listed SDK entry points,
          // not every path shaped like one.
          sdkImports: [
            "patchy/customer-jane-doe/private-project",
            "patchy/server",
            "patchy/hotkeys",
            "Jane <jane@example.com>"
          ]
        };
        const payload = publishRequest({ html: page, server, manifest });
        const created = yield* api.publish({ payload });
        const params = { patchId: created.patchId };
        assert.deepStrictEqual(created.artifacts, {
          html: { sha256: sha256(page), bytes: Buffer.byteLength(page) },
          server: { sha256: sha256(server), bytes: Buffer.byteLength(server) }
        });
        assert.deepStrictEqual(created.handlers, [
          { name: "demo.read", kind: "query" },
          { name: "demo.write", kind: "mutation" }
        ]);
        const patches = yield* Patches.Patches;
        const stored = Option.getOrThrow(yield* patches.find(created.patchId));
        assert.strictEqual(stored.patchTier, 2);
        assert.strictEqual(stored.version.wireVersion, WIRE_VERSION);
        assert.strictEqual(stored.version.server?.sha256, created.artifacts.server!.sha256);
        assert.deepStrictEqual(stored.version.manifest.sdkImports, manifest.sdkImports);
        assert.strictEqual(
          yield* (yield* ContentStore.ContentStore).get(stored.version.server!.objectKey),
          server
        );
        assert.deepStrictEqual({ ...(yield* api.publish({ payload })) }, { ...created });
        const shared = yield* api.share({
          params,
          payload: new ShareRequest({ scope: "public" }),
          responseMode: "response-only"
        });
        assert.strictEqual(shared.status, 422);
        assert.include(yield* shared.json, { code: "tier2_not_public" });
        assert.strictEqual(
          Option.getOrThrow(yield* patches.find(created.patchId)).patch.audience.kind,
          "company"
        );
        const lower = yield* api.publish({
          payload: publishRequest({
            patchId: created.patchId,
            html: html("Tier one"),
            manifest: { ...Fixtures.manifest, tier: 1 }
          })
        });
        yield* api.share({ params, payload: new ShareRequest({ scope: "public" }) });
        const rolledBack = yield* api.rollback({
          params,
          payload: new RollbackRequest({ versionNumber: 1 }),
          responseMode: "response-only"
        });
        assert.strictEqual(rolledBack.status, 422);
        assert.include(yield* rolledBack.json, { code: "tier2_not_public" });
        const publicPublish = yield* api.publish({
          payload: publishRequest({
            ...payload,
            scope: "public",
            patchId: created.patchId,
            publishKey: crypto.randomUUID()
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(publicPublish.status, 422);
        assert.include(yield* publicPublish.json, { code: "tier2_not_public" });
        assert.strictEqual(
          Option.getOrThrow(yield* patches.find(created.patchId)).version.id,
          lower.versionId
        );
        const privateVersion = yield* api.publish({
          payload: publishRequest({
            ...payload,
            patchId: created.patchId,
            scope: "company",
            publishKey: crypto.randomUUID()
          })
        });
        assert.strictEqual(privateVersion.scope, "company");
        const old = Option.getOrThrow(
          yield* patches.find(created.patchId, undefined, lower.versionId)
        );
        assert.strictEqual(old.version.tier, 1);
        assert.strictEqual(old.patchTier, 2);
        yield* api.rollback({
          params,
          payload: new RollbackRequest({ versionNumber: lower.versionNumber })
        });
        assert.strictEqual(
          Option.getOrThrow(yield* patches.find(created.patchId, undefined, lower.versionId))
            .patchTier,
          1
        );
        const event = events.find(
          (event) => event.name === "patch.created" && event.properties.patchId === created.patchId
        );
        assert.deepInclude(event?.properties, {
          tier: 2,
          sdkImports: ["patchy/server", "patchy/hotkeys"],
          tables: [],
          stores: [],
          integrations: [],
          queryHandlers: 1,
          mutationHandlers: 1,
          actionHandlers: 0,
          htmlBytes: Buffer.byteLength(page),
          serverBytes: Buffer.byteLength(server)
        });
      }),
    30_000
  );

  it.effect(
    "publishes descriptions, a read-only action and an agent tool, and keeps the bundle's word for them",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const handlers = {
          "demo.peek": {
            kind: "action" as const,
            description: "Reads without changing anything.",
            readOnly: true as const,
            args: { since: { kind: "timestamp" as const, description: "Oldest to include." } },
            result: { kind: "text" as const, description: "What it read." }
          },
          "agent.lookup": {
            kind: "query" as const,
            description: "Looks something up for an agent.",
            agentTool: true as const,
            args: {},
            result: { kind: "text" as const }
          }
        };
        // The SDK writes descriptions and the read-only flag; the agent tool mark comes only from
        // a build of agent/, so that descriptor is marked by hand.
        const built = yield* Effect.promise(() =>
          build({
            stdin: {
              contents: `import { createGuest, query, action, t } from "patchy/server";
                const lookup = query({ description: "Looks something up for an agent.", args: {}, result: t.text(), handler: async () => "found" });
                export default createGuest({
                  demo: { peek: action({ readOnly: true, description: "Reads without changing anything.", args: { since: t.timestamp().describe("Oldest to include.") }, result: t.text().describe("What it read."), handler: async () => "read" }) },
                  agent: { lookup: { ...lookup, descriptor: { ...lookup.descriptor, agentTool: true } } }
                });`,
              resolveDir: new URL("../../patchy", import.meta.url).pathname,
              sourcefile: "agent-area-publish.ts"
            },
            bundle: true,
            write: false,
            platform: "browser",
            format: "esm",
            target: "es2022",
            conditions: ["development"]
          })
        );
        const server = built.outputFiles[0]!.text;
        const manifest = { ...Fixtures.manifest, tier: 2 as const, handlers };
        const created = yield* api.publish({
          payload: publishRequest({ html: html("Agent area"), server, manifest })
        });
        assert.deepStrictEqual(created.handlers, [
          { name: "agent.lookup", kind: "query" },
          { name: "demo.peek", kind: "action" }
        ]);
        const patches = yield* Patches.Patches;
        assert.deepStrictEqual(
          Option.getOrThrow(yield* patches.find(created.patchId)).version.manifest.handlers,
          handlers
        );
        // A manifest that drops a mark or a description the bundle declares is refused.
        const { "demo.peek": peek, "agent.lookup": lookup } = handlers;
        for (const changed of [
          {
            ...handlers,
            "demo.peek": {
              kind: peek.kind,
              description: peek.description,
              args: peek.args,
              result: peek.result
            }
          },
          {
            ...handlers,
            "agent.lookup": {
              kind: lookup.kind,
              agentTool: lookup.agentTool,
              args: lookup.args,
              result: lookup.result
            }
          }
        ]) {
          const refused = yield* api.publish({
            payload: publishRequest({
              patchId: created.patchId,
              html: html("Agent area"),
              server,
              manifest: { ...manifest, handlers: changed }
            }),
            responseMode: "response-only"
          });
          assert.strictEqual(refused.status, 422);
          assert.include(yield* refused.json, { code: "invalid_manifest" });
        }
      }),
    30_000
  );

  it.effect(
    "refuses a blank or over-long description in the bundle, naming the handler and fix",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        // A builder can't type a blank literal, and the CLI checks before sending; a hand-rolled
        // publish skips both.
        for (const [description, message] of [
          [
            " ",
            "demo.find's description of args.name is blank. Say what it holds, or remove its .describe()."
          ],
          [
            "x".repeat(2_001),
            "demo.find's description of args.name is 2,001 characters; descriptions are at most 2,000. Shorten it."
          ]
        ] as const) {
          const built = yield* Effect.promise(() =>
            build({
              stdin: {
                contents: `import { createGuest, query, t } from "patchy/server";
                export default createGuest({
                  demo: { find: query({ args: { name: t.text().describe(${JSON.stringify(description)}) }, result: t.text(), handler: async () => "found" }) }
                });`,
                resolveDir: new URL("../../patchy", import.meta.url).pathname,
                sourcefile: "described-publish.ts"
              },
              bundle: true,
              write: false,
              platform: "browser",
              format: "esm",
              target: "es2022",
              conditions: ["development"]
            })
          );
          const handlers = {
            "demo.find": {
              kind: "query" as const,
              args: { name: { kind: "text" as const, description } },
              result: { kind: "text" as const }
            }
          };
          const refused = yield* api.publish({
            payload: publishRequest({
              html: html("Described"),
              server: built.outputFiles[0]!.text,
              manifest: { ...Fixtures.manifest, tier: 2 as const, handlers }
            }),
            responseMode: "response-only"
          });
          assert.strictEqual(refused.status, 422);
          assert.deepInclude(yield* refused.json, { code: "invalid_manifest", error: message });
        }
      }),
    30_000
  );

  it.effect(
    "refuses an agent area that fails the shared check, naming the tool and the fix",
    () =>
      Effect.gen(function* () {
        // The CLI runs the same check before sending; a hand-rolled publish skips it.
        const long = "d".repeat(2_000);
        for (const [tools, handlers, message] of [
          [
            `{ lookup: query({ args: {}, result: t.text(), handler: async () => "found" }) }`,
            {
              "agent.lookup": {
                kind: "query" as const,
                agentTool: true as const,
                args: {},
                result: { kind: "text" as const }
              }
            },
            "lookup needs a description: it is all an agent knows about the tool. Say what it does, what it changes and when it refuses."
          ],
          [
            `{ lookup: query({ description: "Finds a file.", args: {}, result: t.fileHandle(), handler: async () => "x" }) }`,
            {
              "agent.lookup": {
                kind: "query" as const,
                description: "Finds a file.",
                agentTool: true as const,
                args: {},
                result: { kind: "fileHandle" as const }
              }
            },
            "lookup uses t.fileHandle() in result. Agent tools exchange JSON only; files stay on the page."
          ],
          [
            // A page query can't take an upload at all; the descriptor check leaves agent tools to
            // this one. The SDK's builders and types refuse this position, so only a hand-written descriptor has it.
            `{ lookup: { ...query({ description: "Finds a file.", args: {}, result: t.text(), handler: async () => "x" }), descriptor: { kind: "query", description: "Finds a file.", args: { file: { kind: "upload" } }, result: { kind: "text" } } } }`,
            {
              "agent.lookup": {
                kind: "query" as const,
                description: "Finds a file.",
                agentTool: true as const,
                args: { file: { kind: "upload" as const } },
                result: { kind: "text" as const }
              }
            },
            "lookup uses t.upload() in args.file. Agent tools exchange JSON only; files stay on the page."
          ],
          [
            `{ lookup: query({ description: "Finds a deal.", args: {}, result: t.row("deals"), handler: async () => null }) }`,
            {
              "agent.lookup": {
                kind: "query" as const,
                description: "Finds a deal.",
                agentTool: true as const,
                args: {},
                result: { kind: "row" as const, table: "deals" }
              }
            },
            'lookup\'s result is t.row("deals"), but this patch defines no table deals. Define the table in patchy.config.ts, or name one it defines.'
          ],
          [
            `Object.fromEntries(Array.from({ length: 40 }, (_, index) => ["tool" + index, query({ description: ${JSON.stringify(long)}, args: {}, result: t.text(), handler: async () => "x" })]))`,
            Object.fromEntries(
              Array.from({ length: 40 }, (_, index) => [
                `agent.tool${index}`,
                {
                  kind: "query" as const,
                  description: long,
                  agentTool: true as const,
                  args: {},
                  result: { kind: "text" as const }
                }
              ])
            ),
            "An agent reads all of this patch's tools in one answer of at most 64 KiB, and the tools get 60 KiB of it; yours come to 85 KiB. Shorten descriptions or drop tools."
          ]
        ] as const) {
          // The typed request refuses an unknown row table itself, so the body is sent as is.
          const payload = publishRequest({
            html: html("Agent area"),
            server: yield* agentBundle(tools),
            manifest: { ...Fixtures.manifest, tier: 2 as const }
          });
          const raw = yield* client.pipe(
            Effect.provide(
              HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
                next(
                  request.pipe(
                    HttpClientRequest.bearerToken(uploader.machine.id),
                    HttpClientRequest.bodyJsonUnsafe({
                      ...payload,
                      manifest: { ...payload.manifest, handlers }
                    })
                  )
                )
              )
            )
          );
          const refused = yield* raw.publish({ payload, responseMode: "response-only" });
          assert.strictEqual(refused.status, 422);
          assert.deepInclude(yield* refused.json, { code: "invalid_manifest", error: message });
        }
      }),
    30_000
  );

  it.effect(
    "refuses an unmarked agent.* handler, as server/agent.ts builds, naming it and the fix",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        // The CLI refuses server/agent.ts before building; a hand-rolled publish skips that.
        const built = yield* Effect.promise(() =>
          build({
            stdin: {
              contents: `import { createGuest, query, t } from "patchy/server";
                export default createGuest({
                  agent: { listDeals: query({ description: "Lists deals.", args: {}, result: t.text(), handler: async () => "deals" }) }
                });`,
              resolveDir: new URL("../../patchy", import.meta.url).pathname,
              sourcefile: "server-agent-module.ts"
            },
            bundle: true,
            write: false,
            platform: "browser",
            format: "esm",
            target: "es2022",
            conditions: ["development"]
          })
        );
        const refused = yield* api.publish({
          payload: publishRequest({
            html: html("Server agent module"),
            server: built.outputFiles[0]!.text,
            manifest: {
              ...Fixtures.manifest,
              tier: 2 as const,
              handlers: {
                "agent.listDeals": {
                  kind: "query" as const,
                  description: "Lists deals.",
                  args: {},
                  result: { kind: "text" as const }
                }
              }
            }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(refused.status, 422);
        assert.deepInclude(yield* refused.json, {
          code: "invalid_manifest",
          error:
            "agent.listDeals comes from server/agent.ts. Agent tools live in agent/; move these exports there."
        });
      }),
    30_000
  );

  it.effect(
    "warns about undescribed arguments, and that no agent can use the tools while access is off",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const companies = yield* Companies.Companies;
        const server = yield* agentBundle(
          `{ addLead: mutation({ description: "Adds a lead.", args: { email: t.text() }, result: t.text(), handler: async () => "added" }) }`
        );
        const manifest = {
          ...Fixtures.manifest,
          tier: 2 as const,
          handlers: {
            "agent.addLead": {
              kind: "mutation" as const,
              description: "Adds a lead.",
              agentTool: true as const,
              args: { email: { kind: "text" as const } },
              result: { kind: "text" as const }
            }
          }
        };
        const undescribed =
          "addLead's argument email has no description, so an agent knows only the name and type. Add .describe() where the name doesn't say enough.";
        const created = yield* api.publish({
          payload: publishRequest({ html: html("Agent tools"), server, manifest })
        });
        assert.deepStrictEqual(created.warnings, [
          `Agent access is off at ${uploader.company.name}, so no agent can use these agent tools yet. An admin turns it on at https://patchy.example/settings/agent-access.`,
          undescribed
        ]);
        yield* companies.setAgentAccess({
          companyId: uploader.company.id,
          on: true,
          by: admin.user.id
        });
        const updated = yield* api
          .publish({
            payload: publishRequest({
              patchId: created.patchId,
              html: html("Agent tools"),
              server,
              manifest
            })
          })
          .pipe(
            Effect.ensuring(
              companies
                .setAgentAccess({ companyId: uploader.company.id, on: false, by: admin.user.id })
                .pipe(Effect.orDie)
            )
          );
        assert.deepStrictEqual(updated.warnings, [undescribed]);
      }),
    30_000
  );

  it.effect(
    "rejects mismatched handlers and throwing initialization and reclaims both failed artifacts",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const server = yield* tier2Bundle;
        const manifest = { ...Fixtures.manifest, tier: 2 as const, handlers: tier2Handlers };
        const created = yield* api.publish({
          payload: publishRequest({ html: html("Retained"), server, manifest })
        });
        const patches = yield* Patches.Patches;
        const objects = yield* ContentStore.ContentStore;
        const original = Option.getOrThrow(yield* patches.find(created.patchId)).version;
        // Inspection's own suite owns the load failures: timeouts, hangs and imports.
        for (const invalid of [
          {
            server,
            manifest: {
              ...manifest,
              handlers: {
                ...tier2Handlers,
                "demo.read": { ...tier2Handlers["demo.read"], kind: "mutation" as const }
              }
            }
          },
          { server: `throw new Error("load failed");\n${server}`, manifest }
        ]) {
          const refused = yield* api.publish({
            payload: publishRequest({
              patchId: created.patchId,
              html: html("Invalid"),
              ...invalid
            }),
            responseMode: "response-only"
          });
          assert.strictEqual(refused.status, 422);
          assert.include(yield* refused.json, { code: "invalid_manifest" });
          assert.strictEqual(
            Option.getOrThrow(yield* patches.find(created.patchId)).version.id,
            original.id
          );
        }
        yield* TestClock.adjust("6 minutes");
        const sweep = yield* DeletionSweep.make;
        yield* sweep.sweep;
        assert.deepStrictEqual(
          (yield* Stream.runCollect(objects.list(`patches/${created.patchId}/`)))
            .map((item) => item.key)
            .sort(),
          [original.objectKey, original.server!.objectKey].sort()
        );
        yield* patches.delete(created.patchId, { userId: uploader.user.id, admin: false });
        yield* TestClock.adjust("30 days");
        yield* sweep.sweep;
        assert.deepStrictEqual(
          yield* Stream.runCollect(objects.list(`patches/${created.patchId}/`)),
          []
        );
      }),
    30_000
  );

  it.effect(
    "inspects stored bytes rather than the upload and warns on zero handlers",
    () =>
      Effect.gen(function* () {
        const api = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const server = yield* tier2Bundle;
        const objects = yield* ContentStore.ContentStore;
        const corruptingStore = Layer.succeed(ContentStore.ContentStore, {
          ...objects,
          put: (key: string, bytes: string) =>
            objects.put(
              key,
              key.endsWith(".server.js")
                ? `throw new Error("storage corruption");\n${bytes}`
                : bytes
            )
        });
        const corruptedApi = yield* client.pipe(
          Effect.provide(Fixtures.as(uploader)),
          Effect.provide(
            Layer.fresh(
              PatchesApi.layer.pipe(
                Layer.provide(Content.layer.pipe(Layer.provide(corruptingStore))),
                Layer.provide(publishConfig())
              )
            )
          )
        );
        const corrupted = yield* corruptedApi.publish({
          payload: publishRequest({
            html: html("Corrupt"),
            server,
            manifest: { ...Fixtures.manifest, tier: 2, handlers: tier2Handlers }
          }),
          responseMode: "response-only"
        });
        assert.strictEqual(corrupted.status, 422);
        assert.include(yield* corrupted.json, { code: "invalid_manifest" });
        const built = yield* Effect.promise(() =>
          build({
            stdin: {
              contents:
                'import { createGuest } from "patchy/server"; export default createGuest({});',
              resolveDir: new URL("../../patchy", import.meta.url).pathname,
              sourcefile: "empty-publish.ts"
            },
            bundle: true,
            write: false,
            platform: "browser",
            format: "esm",
            target: "es2022",
            conditions: ["development"]
          })
        );
        const empty = yield* api.publish({
          payload: publishRequest({
            html: html("No handlers"),
            server: built.outputFiles[0]!.text,
            manifest: { ...Fixtures.manifest, tier: 2, handlers: {} }
          })
        });
        assert.deepStrictEqual(empty.handlers, []);
        assert.include(empty.warnings, "Tier 2 has no handlers.");
        assert.isDefined(empty.artifacts.server);
      }),
    30_000
  );
});

const repoFile = (path: string, text: string) => ({
  path,
  contents: Buffer.from(text).toString("base64")
});

it.layer(Layer.fresh(publishLayer))("repo snapshots over machine tokens", (it) => {
  it.effect("keeps each version's repo for any colleague to pull, the served one by default", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const colleague = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const manifest = { ...Fixtures.manifest, name: "repo-kept", description: "Keeps its repo." };
      const first = yield* owner.publish({
        payload: publishRequest({
          html: html("Repo first"),
          manifest,
          repo: [
            repoFile("src/main.ts", "first"),
            repoFile("café.md", "notes"),
            { ...repoFile("scripts/check.sh", "#!/bin/sh"), executable: true }
          ]
        })
      });
      assert.deepStrictEqual(first.artifacts.repo, {
        files: 3,
        bytes:
          Buffer.byteLength("first") + Buffer.byteLength("notes") + Buffer.byteLength("#!/bin/sh")
      });
      const stored = yield* (yield* ContentStore.ContentStore).get(
        Content.repoObjectKey(first.patchId, first.versionId)
      );
      // Stored sorted by path, so the same repo always stores the same bytes.
      assert.deepStrictEqual(
        (JSON.parse(stored) as Array<{ path: string }>).map((file) => file.path),
        ["café.md", "scripts/check.sh", "src/main.ts"]
      );
      yield* owner.publish({
        payload: publishRequest({
          html: html("Repo second"),
          patchId: first.patchId,
          manifest,
          repo: [repoFile("src/main.ts", "second")]
        })
      });

      const [latest, response] = yield* colleague.pull({
        params: { patchRef: "repo-kept" },
        query: {},
        responseMode: "decoded-and-response"
      });
      assert.strictEqual(response.headers["cache-control"], "private, no-store");
      expect({ ...latest }).toMatchObject({
        patchId: first.patchId,
        name: "repo-kept",
        state: "live",
        versionNumber: 2,
        tier: 1,
        owner: { id: uploader.user.id, name: uploader.user.name },
        description: "Keeps its repo.",
        kind: "repo",
        files: [repoFile("src/main.ts", "second")]
      });
      const older = yield* colleague.pull({
        params: { patchRef: first.patchId },
        query: { version: 1 }
      });
      assert.deepStrictEqual(older.files, [
        repoFile("café.md", "notes"),
        { ...repoFile("scripts/check.sh", "#!/bin/sh"), executable: true },
        repoFile("src/main.ts", "first")
      ]);

      yield* owner.rollback({
        params: { patchId: first.patchId },
        payload: new RollbackRequest({ versionNumber: 1 })
      });
      assert.strictEqual(
        (yield* colleague.pull({ params: { patchRef: "repo-kept" }, query: {} })).versionNumber,
        1
      );
      const detail = yield* colleague.detail({ params: { patchRef: "repo-kept" }, query: {} });
      assert.deepStrictEqual(detail.repo, {
        versionNumber: 1,
        kind: "repo",
        files: 3,
        bytes: first.artifacts.repo!.bytes
      });

      const missing = yield* colleague.pull({
        params: { patchRef: "repo-kept" },
        query: { version: 9 },
        responseMode: "response-only"
      });
      assert.strictEqual(missing.status, 404);
      assert.deepStrictEqual(yield* missing.json, {
        ok: false,
        error: "repo-kept has no version 9."
      });

      // A retired patch is pulled the way detail reads it: by asking for its state.
      yield* owner.retire({ params: { patchId: first.patchId }, payload: new ForceRequest({}) });
      const live = yield* colleague.pull({
        params: { patchRef: "repo-kept" },
        query: {},
        responseMode: "response-only"
      });
      assert.strictEqual(live.status, 409);
      expect(yield* live.json).toMatchObject({ code: "wrong_state", state: "retired" });
      const retired = yield* colleague.pull({
        params: { patchRef: "repo-kept" },
        query: { state: "retired" }
      });
      assert.strictEqual(retired.state, "retired");
    })
  );

  it.effect("pulls a file-born page as one safely named file, and nothing from anything else", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const colleague = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const page = html("From one file");
      const file = yield* owner.publish({
        payload: publishRequest({ html: page, metadata: { filename: "../../.Launch Plan.HTM" } })
      });
      const pulled = yield* colleague.pull({ params: { patchRef: file.patchId }, query: {} });
      assert.strictEqual(pulled.kind, "file");
      assert.deepStrictEqual(pulled.files, [repoFile("Launch Plan.html", page)]);
      assert.deepStrictEqual(
        (yield* colleague.detail({ params: { patchRef: file.patchId }, query: {} })).repo,
        { versionNumber: 1, kind: "file", files: 1, bytes: Buffer.byteLength(page) }
      );

      const bare = yield* owner.publish({
        payload: publishRequest({
          html: html("No repo"),
          manifest: { ...Fixtures.manifest, name: "repo-none" }
        })
      });
      assert.isUndefined(bare.artifacts.repo);
      assert.isNull(
        (yield* colleague.detail({ params: { patchRef: bare.patchId }, query: {} })).repo
      );
      const none = yield* colleague.pull({
        params: { patchRef: bare.patchId },
        query: {},
        responseMode: "response-only"
      });
      assert.strictEqual(none.status, 404);
      expect(yield* none.json).toEqual({
        ok: false,
        code: "no_repo",
        error: expect.stringContaining("Its owner, Uploader, keeps one"),
        versionNumber: 1,
        owner: { id: uploader.user.id, name: uploader.user.name }
      });

      // A filename on a scripted publish doesn't make its HTML the patch: pulling that alone would
      // lose the server code.
      const scripted = yield* owner.publish({
        payload: yield* consumingRequest({
          html: html("Scripted"),
          manifest: { ...Fixtures.manifest, name: "repo-scripted" },
          metadata: { filename: "tool.html" }
        })
      });
      assert.isNull(
        (yield* colleague.detail({ params: { patchRef: scripted.patchId }, query: {} })).repo
      );
      const scriptedPull = yield* colleague.pull({
        params: { patchRef: scripted.patchId },
        query: {},
        responseMode: "response-only"
      });
      assert.strictEqual(scriptedPull.status, 404);
      expect(yield* scriptedPull.json).toMatchObject({ code: "no_repo" });

      // Another company's patch is the same 404 as one that doesn't exist.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO companies (id, handle, name)
        VALUES ('cmp_repo_foreign', 'repo-foreign', 'Foreign')`;
      yield* sql`UPDATE patches SET company_id = 'cmp_repo_foreign' WHERE id = ${file.patchId}`;
      for (const patchRef of [file.patchId, "abcdefghijkl"]) {
        const hidden = yield* colleague.pull({
          params: { patchRef },
          query: {},
          responseMode: "response-only"
        });
        assert.strictEqual(hidden.status, 404);
        assert.deepStrictEqual(yield* hidden.json, { ok: false, error: "Patch not found." });
      }
    })
  );

  it.effect("hides a snapshot from everyone detail would refuse", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const colleague = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const anonymous = yield* client.pipe(
        Effect.provide(
          HttpApiMiddleware.layerClient(Authorization, ({ next, request }) => next(request))
        )
      );
      const unopenable = yield* client.pipe(
        Effect.provide(Fixtures.as(reader)),
        Effect.provide(
          Layer.fresh(
            PatchesApi.layer.pipe(
              Layer.provide(Limits.layer),
              Layer.provide(publishConfig()),
              Layer.provide(Layer.succeed(Patches.Openability, () => false))
            )
          )
        )
      );
      const published = yield* owner.publish({
        payload: publishRequest({
          html: html("Hidden repo"),
          manifest: { ...Fixtures.manifest, name: "repo-hidden" },
          repo: [repoFile("src/main.ts", "secret sauce")]
        })
      });
      const pull = (api: typeof owner, patchRef: string, state?: "all") =>
        api.pull({
          params: { patchRef },
          query: state === undefined ? {} : { state },
          responseMode: "response-only"
        });
      assert.strictEqual((yield* pull(anonymous, published.patchId)).status, 401);
      assert.strictEqual((yield* pull(unopenable, published.patchId)).status, 404);

      yield* owner.delete({ params: { patchId: published.patchId }, query: {} });
      // A deleted patch resolves only by id, as detail does.
      assert.strictEqual((yield* pull(colleague, "repo-hidden", "all")).status, 404);
      assert.strictEqual((yield* pull(colleague, published.patchId, "all")).status, 200);

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE patches SET disabled_at = now() WHERE id = ${published.patchId}`;
      assert.strictEqual((yield* pull(colleague, published.patchId, "all")).status, 404);
    })
  );

  it.effect(
    "replays an identical publish with its repo, and refuses the same key for another repo",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const payload = publishRequest({
          html: html("Replayed repo"),
          manifest: { ...Fixtures.manifest, name: "repo-replayed" },
          repo: [repoFile("src/main.ts", "first")]
        });
        const first = yield* owner.publish({ payload });
        const again = yield* owner.publish({ payload });
        assert.strictEqual(again.versionId, first.versionId);
        const other = yield* owner.publish({
          payload: publishRequest({ ...payload, repo: [repoFile("src/main.ts", "second")] }),
          responseMode: "response-only"
        });
        assert.strictEqual(other.status, 409);
        expect(yield* other.json).toMatchObject({ code: "publish_key_conflict" });

        // A version keeps all of a snapshot's record or none of it.
        const sql = yield* SqlClient.SqlClient;
        for (const column of ["repo_file_bytes", "repo_file_count", "repo_content_hash"] as const) {
          const partial = yield* sql`UPDATE patch_versions SET ${sql(column)} = NULL
          WHERE id = ${first.versionId}`.pipe(Effect.flip);
          assert.strictEqual(partial._tag, "SqlError");
        }
      })
  );

  it.effect(
    "refuses a copy behind the newest version, naming who published it, until left out",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const newOwner = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
        const manifest = { ...Fixtures.manifest, name: "repo-behind" };
        const first = yield* owner.publish({
          payload: publishRequest({ html: html("v1"), manifest })
        });
        const update = (api: typeof owner, baseVersion?: number, force?: boolean) =>
          api.publish({
            payload: publishRequest({
              html: html("Update"),
              manifest,
              patchId: first.patchId,
              ...(baseVersion === undefined ? {} : { baseVersion }),
              ...(force === undefined ? {} : { force })
            }),
            responseMode: "response-only"
          });
        assert.strictEqual((yield* update(owner, 1)).status, 200);
        const stored = Effect.flatMap(ContentStore.ContentStore, (store) =>
          Stream.runCollect(store.list(`patches/${first.patchId}/`)).pipe(
            Effect.map((objects) => objects.length)
          )
        );
        const before = yield* stored;
        for (const force of [undefined, true]) {
          const behind = yield* update(owner, 1, force);
          assert.strictEqual(behind.status, 409);
          expect(yield* behind.json).toEqual({
            ok: false,
            code: "behind",
            error: expect.stringMatching(
              /^This copy is from v1, but Uploader published v2 since, at \d{4}-\d\d-\d\dT[\d:.]+Z\. Pull it into a new folder with patchy pull and make the change there, or publish again with --allow-behind to replace it\.$/
            ),
            baseVersion: 1,
            latestVersion: 2,
            publishedBy: { id: uploader.user.id, name: uploader.user.name },
            publishedAt: expect.any(String)
          });
        }
        // Refused before upload: a stale attempt stores nothing for the sweep to reclaim.
        assert.strictEqual(yield* stored, before);
        // Left out, it publishes over v2; a copy at the newest version publishes as usual.
        assert.strictEqual((yield* update(owner)).status, 200);
        assert.strictEqual((yield* update(owner, 3)).status, 200);

        // After reassignment it names who published the newer version, not who owns the patch now.
        yield* (yield* Patches.Patches).reassign(
          first.patchId,
          { userId: admin.user.id, admin: true },
          reader.user.id
        );
        const stale = yield* update(newOwner, 3);
        assert.strictEqual(stale.status, 409);
        expect(yield* stale.json).toMatchObject({
          latestVersion: 4,
          publishedBy: { id: uploader.user.id, name: uploader.user.name }
        });
      })
  );

  it.effect("refuses a repo that can't be written into one folder, or over its limits", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const sql = yield* SqlClient.SqlClient;
      const count = sql`SELECT count(*)::int AS count FROM patches`;
      const before = yield* count;
      const attempt = (repo: ReadonlyArray<{ path: string; contents: string }>) =>
        owner.publish({
          payload: publishRequest({
            html: html("Refused repo"),
            manifest: { ...Fixtures.manifest, name: "repo-refused" },
            repo
          }),
          responseMode: "response-only"
        });
      for (const [repo, error] of [
        [
          [repoFile("App.tsx", ""), repoFile("app.tsx", "")],
          "Invalid repo snapshot: App.tsx and app.tsx differ only by case or Unicode form."
        ],
        [
          [repoFile("café.md", ""), repoFile("café.md", "")],
          "Invalid repo snapshot: café.md and café.md differ only by case or Unicode form."
        ],
        [
          [repoFile("src", ""), repoFile("src/main.ts", "")],
          "Invalid repo snapshot: src is a file, but src/main.ts needs it to be a folder."
        ]
      ] as const) {
        const response = yield* attempt(repo);
        assert.strictEqual(response.status, 400);
        assert.deepStrictEqual(yield* response.json, { ok: false, error });
      }
      for (const repo of [
        [repoFile("../escape.ts", "")],
        [repoFile("/etc/passwd", "")],
        [repoFile("src\\main.ts", "")],
        [{ path: "src/main.ts", contents: "not base64" }]
      ]) {
        // The client refuses to encode these, so the body goes as written.
        const raw = HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
          next(
            request.pipe(
              HttpClientRequest.bearerToken(uploader.machine.id),
              HttpClientRequest.bodyJsonUnsafe({
                ...publishRequest({ html: html("Refused repo") }),
                repo
              })
            )
          )
        );
        const api = yield* client.pipe(Effect.provide(raw));
        const response = yield* api.publish({
          payload: publishRequest({ html: html("Refused repo") }),
          responseMode: "response-only"
        });
        assert.strictEqual(response.status, 400);
        expect(yield* response.json).toMatchObject({
          error: expect.stringMatching(/^Invalid repo snapshot: /)
        });
      }
      const many = yield* attempt(
        Array.from({ length: 2_001 }, (_, index) => repoFile(`f/${index}`, ""))
      );
      assert.strictEqual(many.status, 413);
      assert.deepStrictEqual(yield* many.json, {
        ok: false,
        error: "Repo snapshot has 2001 files; publish.repo.files is 2000."
      });
      const large = yield* attempt([
        { path: "big.bin", contents: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64") }
      ]);
      assert.strictEqual(large.status, 413);
      assert.deepStrictEqual(yield* large.json, {
        ok: false,
        error: "Repo snapshot holds 10485761 bytes; publish.repo.bytes is 10485760."
      });
      assert.deepStrictEqual(yield* count, before);
    })
  );
});

it.layer(Layer.fresh(publishLayer))("publish look check", (it) => {
  const company = uploader.company;
  const behind = (has: string, now: string) =>
    `This repo has ${has}, but ${now} This version keeps the repo's look; run patchy refresh to bring it up to date.`;
  const rev = (revision: number) => `${company.name}'s look rev ${revision}`;
  const stamp = (revision: Looks.Revision) => ({
    revision: revision.revision,
    createdAt: revision.createdAt.toISOString()
  });
  const publishLook = Effect.fn("publishLook")(function* (note: string) {
    const looks = yield* Looks.Looks;
    const { current } = yield* looks.publish({
      companyId: company.id,
      authorId: uploader.user.id,
      note,
      files: readLookFixture("linear")
    });
    return current;
  });
  const restoreLook = Effect.fn("restoreLook")(function* (revision: number | null) {
    const looks = yield* Looks.Looks;
    yield* looks.restore({
      companyId: company.id,
      revision,
      restoredBy: uploader.user.id,
      note: null
    });
  });

  it.effect("warns a repo whose look isn't the company's current one, and only then", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const { patchId } = yield* owner.publish({ payload: publishRequest({ html: html("Look") }) });
      const warnings = (look?: PublishRequest["metadata"]["look"]) =>
        owner
          .publish({
            payload: publishRequest({
              html: html("Look"),
              patchId,
              metadata: look === undefined ? {} : { look }
            })
          })
          .pipe(Effect.map((published) => published.warnings));

      // The Patchy look on both sides is current.
      assert.deepStrictEqual(yield* warnings(null), []);
      const first = yield* publishLook("first green");
      assert.deepStrictEqual(yield* warnings(null), [
        behind("the Patchy look", "the current look is rev 1 by Uploader: first green.")
      ]);
      assert.deepStrictEqual(yield* warnings(stamp(first)), []);
      // Revision numbers restart in every company, so the same number from another time differs.
      assert.deepStrictEqual(
        yield* warnings({ revision: first.revision, createdAt: "2020-01-01T00:00:00.000Z" }),
        [behind(rev(1), "the current look is rev 1 by Uploader: first green.")]
      );
      const second = yield* publishLook("darker green.");
      assert.deepStrictEqual(yield* warnings(stamp(first)), [
        behind(rev(1), "the current look is rev 2 by Uploader: darker green.")
      ]);
      // No stamp, as from a page without the look or an attempt saved by an older CLI, checks nothing.
      assert.deepStrictEqual(yield* warnings(), []);
      yield* restoreLook(first.revision);
      assert.deepStrictEqual(yield* warnings(stamp(second)), [
        behind(rev(2), "the current look is rev 1 by Uploader: first green.")
      ]);
      yield* restoreLook(null);
      assert.deepStrictEqual(yield* warnings(stamp(second)), [
        behind(rev(2), `${company.name} has no look now.`)
      ]);
      assert.deepStrictEqual(yield* warnings(null), []);
    })
  );

  it.effect(
    "replays the warning a publish was given after the look changes, and refuses a changed stamp under its key",
    () =>
      Effect.gen(function* () {
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const older = yield* publishLook("older");
        const newer = yield* publishLook("newer");
        const payload = publishRequest({
          html: html("Retried look"),
          metadata: { look: stamp(older) }
        });
        const [published, response] = yield* owner.publish({
          payload,
          responseMode: "decoded-and-response"
        });
        assert.deepStrictEqual(published.warnings, [
          behind(
            rev(older.revision),
            `the current look is rev ${newer.revision} by Uploader: newer.`
          )
        ]);
        // The repo's look is current again, but a retry gets the answer its publish was given.
        yield* restoreLook(older.revision);
        const replayed = yield* owner.publish({ payload, responseMode: "response-only" });
        assert.strictEqual(yield* replayed.text, yield* response.text);
        const changed = yield* owner.publish({
          payload: new PublishRequest({ ...payload, metadata: { look: stamp(newer) } }),
          responseMode: "response-only"
        });
        assert.strictEqual(changed.status, 409);
        assert.include(yield* changed.json, { code: "publish_key_conflict" });
      })
  );

  it.effect("publishes with a warning when the company's look can't be read", () =>
    Effect.gen(function* () {
      const looks = yield* Looks.Looks;
      const offline = new SqlError({
        reason: new ConnectionError({ cause: new Error("database offline") })
      });
      const owner = yield* client.pipe(
        Effect.provide(Fixtures.as(uploader)),
        Effect.provide(
          Layer.fresh(
            PatchesApi.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  Looks.Looks,
                  Looks.Looks.of({ ...looks, current: () => Effect.fail(offline) })
                )
              ),
              Layer.provide(publishConfig())
            )
          )
        )
      );
      const published = yield* owner.publish({
        payload: publishRequest({ html: html("Unchecked look"), metadata: { look: null } })
      });
      assert.deepStrictEqual(published.warnings, [
        "Could not check whether this repo's look is current: The look could not be read."
      ]);
      assert.strictEqual(published.versionNumber, 1);
    })
  );
});

it.layer(Layer.fresh(publishLayer))("patch log over machine tokens", (it) => {
  it.effect("lets the owner and admins read a patch's log and names the owner to anyone else", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const published = yield* owner.publish({ payload: publishRequest({ html: html("Logged") }) });
      const at = Date.parse("2026-10-19T10:00:00Z");
      const succeeded = yield* logCall(published, { at, outcome: "success" });
      const thrown = {
        message: "Cannot read properties of undefined (reading 'email')",
        details: { stack: "TypeError: Cannot read properties of undefined\n    at server.js:1:20" }
      };
      // The reader's agent made the failing call.
      const failed = yield* logCall(published, {
        at: at + 1_000,
        outcome: "failure",
        code: "handler_failed",
        logLines: [thrown],
        agent: { name: "Codex" }
      });
      // The write that landed before the throw is part of the story.
      const runtimeLog = yield* RuntimeLog.RuntimeLog;
      yield* runtimeLog.begin({
        companyId: uploader.company.id,
        userId: reader.user.id,
        effectivePrincipal: "patch",
        invocationId: failed,
        op: "tables.insert",
        resource: "leads",
        connectionId: null,
        correlationId: `cor_${failed}_insert`,
        credentialKind: "agent",
        agent: { name: "Codex" },
        patchId: published.patchId,
        versionId: published.versionId
      });
      yield* runtimeLog.finish({
        correlationId: `cor_${failed}_insert`,
        outcome: "success",
        durationMs: 2,
        rowCount: 1
      });

      const log = yield* owner.log({ params: { patchId: published.patchId }, query: {} });
      expect(log).toMatchObject({ ok: true, patchId: published.patchId, next: null });
      assert.deepStrictEqual(
        log.entries.map((entry) => [
          entry.id,
          entry.version,
          entry.viewer,
          entry.agent,
          entry.outcome
        ]),
        [
          [failed, 1, { id: reader.user.id, name: reader.user.name }, { name: "Codex" }, "failure"],
          [succeeded, 1, { id: reader.user.id, name: reader.user.name }, null, "success"]
        ]
      );
      expect(log.entries[0]).toMatchObject({
        correlationId: `cor_${failed}`,
        handler: "leads.import",
        kind: "action",
        code: "handler_failed",
        logLines: [thrown],
        stepsTruncated: false
      });
      assert.deepStrictEqual(
        log.entries[0]!.steps.map((step) => [
          step.name,
          step.resource,
          step.outcome,
          step.rowCount
        ]),
        [["tables.insert", "leads", "success", 1]]
      );

      const asAdmin = yield* client.pipe(Effect.provide(Fixtures.as(admin)));
      assert.deepStrictEqual(
        (yield* asAdmin.log({ params: { patchId: published.patchId }, query: {} })).entries.map(
          (entry) => entry.id
        ),
        [failed, succeeded]
      );
      const asReader = yield* client.pipe(Effect.provide(Fixtures.as(reader)));
      const refused = yield* asReader.log({
        params: { patchId: published.patchId },
        query: {},
        responseMode: "response-only"
      });
      assert.strictEqual(refused.status, 403);
      assert.deepStrictEqual(yield* refused.json, {
        ok: false,
        code: "not_owner",
        error: "Only Uploader or an admin can read this patch's log.",
        owner: { id: uploader.user.id, name: uploader.user.name }
      });
      const missing = yield* owner.log({
        params: { patchId: "pat_missing" },
        query: {},
        responseMode: "response-only"
      });
      assert.strictEqual(missing.status, 404);
    })
  );

  it.effect(
    "answers an admin outside its audience, and an owner who lost access, as unopenable",
    () =>
      Effect.gen(function* () {
        const teams = yield* Teams.Teams;
        const actor = { companyId: admin.company.id, actorId: admin.user.id };
        const team = yield* teams.create({ ...actor, name: "Log readers" });
        const members = (userIds: readonly string[], added: boolean) =>
          teams.setMemberships({
            ...actor,
            teamId: team.id,
            ...(added ? { add: userIds } : { remove: userIds })
          });
        yield* members([uploader.user.id], true);
        const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
        const published = yield* owner.publish({
          payload: publishRequest({
            html: html("Team log"),
            audience: { kind: "teams", teamIds: [team.id] }
          })
        });
        yield* logCall(published, { at: Date.parse("2026-10-19T13:00:00Z"), outcome: "success" });
        const statusAs = (identity: Identity) =>
          Effect.flatMap(client.pipe(Effect.provide(Fixtures.as(identity))), (api) =>
            api.log({
              params: { patchId: published.patchId },
              query: {},
              responseMode: "response-only"
            })
          ).pipe(Effect.map((response) => response.status));

        assert.strictEqual(yield* statusAs(admin), 404);
        // Joining one of its teams is how an admin reads it.
        yield* members([admin.user.id], true);
        assert.strictEqual(yield* statusAs(admin), 200);
        yield* members([uploader.user.id], false);
        assert.strictEqual(yield* statusAs(uploader), 404);
      })
  );

  it.effect("names a guest from another company who called the patch", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const published = yield* owner.publish({ payload: publishRequest({ html: html("Shared") }) });
      const { user: guest } = yield* (yield* Companies.Companies).create({
        handle: "log-guests",
        name: "Log Guests",
        clerkUserId: "user_log_guest",
        email: "gina@log-guests.example",
        userName: "Gina"
      });
      yield* logCall(published, {
        at: Date.parse("2026-10-19T12:00:00Z"),
        outcome: "success",
        viewerId: guest.id
      });
      const log = yield* owner.log({ params: { patchId: published.patchId }, query: {} });
      assert.deepStrictEqual(
        log.entries.map((entry) => entry.viewer),
        [{ id: guest.id, name: "Gina" }]
      );
    })
  );

  it.effect("pages a patch's log by cursor and keeps only failures when asked", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const published = yield* owner.publish({ payload: publishRequest({ html: html("Paged") }) });
      const at = Date.parse("2026-10-19T11:00:00Z");
      const oldest = yield* logCall(published, { at, outcome: "handler_timeout" });
      const middle = yield* logCall(published, { at: at + 1_000, outcome: "success" });
      const newest = yield* logCall(published, { at: at + 2_000, outcome: "handler_error" });
      const params = { patchId: published.patchId };

      const first = yield* owner.log({ params, query: { limit: 2 } });
      assert.deepStrictEqual(
        first.entries.map((entry) => entry.id),
        [newest, middle]
      );
      assert.strictEqual(first.next, middle);
      const second = yield* owner.log({ params, query: { limit: 2, before: first.next! } });
      assert.deepStrictEqual(
        second.entries.map((entry) => entry.id),
        [oldest]
      );
      assert.strictEqual(second.next, null);

      const failures = yield* owner.log({ params, query: { failed: true } });
      assert.deepStrictEqual(
        failures.entries.map((entry) => [entry.id, entry.outcome]),
        [
          [newest, "handler_error"],
          [oldest, "handler_timeout"]
        ]
      );
    })
  );

  it.effect("ends a log page before 2 MiB and carries on from its last entry", () =>
    Effect.gen(function* () {
      const owner = yield* client.pipe(Effect.provide(Fixtures.as(uploader)));
      const published = yield* owner.publish({ payload: publishRequest({ html: html("Noisy") }) });
      const at = Date.parse("2026-10-19T12:00:00Z");
      // Each entry stands in for one with a deep tree of nested handlers that each logged their fill.
      const noise = [{ message: "x".repeat(800 * 1024) }];
      const ids: string[] = [];
      for (const offset of [0, 1_000, 2_000])
        ids.unshift(
          yield* logCall(published, { at: at + offset, outcome: "success", logLines: noise })
        );
      const params = { patchId: published.patchId };

      const first = yield* owner.log({ params, query: {} });
      assert.deepStrictEqual(
        first.entries.map((entry) => entry.id),
        ids.slice(0, 2)
      );
      assert.strictEqual(first.next, ids[1]);
      const rest = yield* owner.log({ params, query: { before: first.next! } });
      assert.deepStrictEqual(
        rest.entries.map((entry) => entry.id),
        ids.slice(2)
      );
      assert.strictEqual(rest.next, null);
    })
  );
});
