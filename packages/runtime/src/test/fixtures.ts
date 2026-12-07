import { Teams } from "@patchy/companies";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import { CURRENT_RELEASE, RuntimeGroup, WIRE_VERSION, type RuntimeFileParams } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { PageRequests, Session } from "@patchy/auth";
import { clerkEnv, PUBLIC_BASE_URL } from "@patchy/auth/testing";
import { DEV_SEED } from "@patchy/auth/seed";
import { Companies, Users } from "@patchy/companies";
import { ContractLimits, Limits, OperatingLimits } from "@patchy/limits";
import type { ContractLimitId } from "@patchy/limits/registry";
import * as Testing from "@patchy/sql/testing";
import * as GrantedGuests from "../GrantedGuests.js";
import * as LoadedVersions from "../LoadedVersions.js";
import * as Runtime from "../Runtime.js";
import * as RuntimeProduction from "../RuntimeProduction.js";
import * as RuntimeApi from "../RuntimeApi.js";
import * as RuntimeLog from "../RuntimeLog.js";
import * as StreamAdmission from "../StreamAdmission.js";
import { me } from "../me.js";
import * as SubscriptionReads from "../SubscriptionReads.js";
import * as Wakes from "../Wakes.js";
import { Deployment, NodeCryptography } from "@patchy/core";

export const patchId = "runtimepatch";
export const versionId = "ver_aaaaaaaaaaaaaaaaaaaaaaaa";
export const publicVersionId = "ver_bbbbbbbbbbbbbbbbbbbbbbbb";
export const tier1VersionId = "ver_dddddddddddddddddddddddd";
export const tier2VersionId = "ver_eeeeeeeeeeeeeeeeeeeeeeee";
export const staleTier1VersionId = "ver_ffffffffffffffffffffffff";
const manifest = {
  manifestVersion: 1,
  release: CURRENT_RELEASE,
  tier: 1 as const,
  tables: {},
  files: {},
  uses: {
    sales: {
      kind: "postgres" as const,
      handle: "warehouse",
      id: "connection-runtime",
      revision: 1
    }
  }
};
const versions = Layer.succeed(LoadedVersions.LoadedVersions, {
  findForViewer(this: LoadedVersions.LoadedVersions["Service"], patchId) {
    return this.find(patchId);
  },
  find: (patch, version = versionId) =>
    Effect.succeed(
      ![patchId, "secondpatch1", "otherpatch11"].includes(patch) ||
        ![versionId, publicVersionId, tier1VersionId, tier2VersionId, staleTier1VersionId].includes(
          version
        )
        ? Option.none()
        : Option.some({
            patchId: patch,
            versionId: version,
            patchTier:
              version === tier2VersionId || version === staleTier1VersionId
                ? 2
                : version === tier1VersionId
                  ? 1
                  : 0,
            companyId: patch === "otherpatch11" ? "cmp_other" : DEV_SEED.companyId,
            manifest:
              version === tier2VersionId
                ? { ...manifest, tier: 2 as const, handlers: {} }
                : version === tier1VersionId || version === staleTier1VersionId
                  ? { ...manifest, tier: 1 as const }
                  : manifest,
            wireVersion: WIRE_VERSION,
            scope: version === publicVersionId ? ("public" as const) : ("company" as const)
          })
    )
});
const seed = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO companies (id, handle, name) VALUES ('cmp_other', 'runtime-other', 'Other')`;
    yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role, deactivated_at) VALUES
    ('usr_member', 'user_member', ${DEV_SEED.companyId}, 'member@patchy.local', 'Member', 'member', NULL),
    ('usr_other', 'user_other', 'cmp_other', 'other@patchy.local', 'Other', 'member', NULL),
    ('usr_inactive', 'user_inactive', ${DEV_SEED.companyId}, 'inactive@patchy.local', 'Inactive', 'member', now())`;
  })
);

/** Suites without Patches hold no grants: nobody from another company is its guest. */
export const noGuests = Layer.succeed(GrantedGuests.GrantedGuests, {
  member: () => Effect.succeed(true),
  host: () => Effect.succeed(Option.none())
});

/** Lifecycle-only suites explicitly refuse data reads; subscription suites supply storage. */
export const streamPorts = Layer.mergeAll(
  Wakes.layer,
  Layer.succeed(SubscriptionReads.SubscriptionReads, {
    admit: () => Effect.fail(new Runtime.InvalidRequest({})),
    read: () => Effect.fail(new Runtime.InvalidRequest({})),
    revisions: () => Effect.fail(new Runtime.InvalidRequest({}))
  })
);

/** Contract bounds are injected explicitly, independently of deployment configuration. */
export const layer = (
  handlers: Readonly<Record<string, Runtime.Handler>> = { me },
  limits: Readonly<Partial<Record<ContractLimitId, number>>> = {},
  events: Layer.Layer<WideEvents.WideEvents> = WideEvents.layerNoop
) =>
  Layer.mergeAll(RuntimeApi.layer, HttpServer.layerServices).pipe(
    Layer.provide(events),
    Layer.provideMerge(RuntimeProduction.layer(handlers)),
    Layer.provideMerge(StreamAdmission.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        versions,
        noGuests,
        Limits.layer,
        OperatingLimits.layer,
        RuntimeLog.layer,
        Session.layer,
        Layer.merge(Users.layer, Teams.layer),
        Companies.layer.pipe(Layer.provide(Deployment.layerDevelopment))
      )
    ),
    Layer.provideMerge(seed.pipe(Layer.provideMerge(Testing.layer()))),
    Layer.provide(
      Layer.succeed(ContractLimits.overrides, { "runtime.calls.perMinute": 3, ...limits })
    ),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(clerkEnv()))),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeCryptography.layer))
  );

// Only the outgoing encoder is permissive, so tests can send hostile bodies.
// HttpApiTest uses the real RuntimeApi group's handler routes and admission.
const TestApi = HttpApi.make("patchy").add(
  RuntimeGroup.add(
    HttpApiEndpoint.post("call", "/api/runtime/call", {
      headers: Schema.Record(Schema.String, Schema.String),
      payload: Schema.Unknown,
      success: Schema.Unknown
    })
  )
);
export const client = HttpApiTest.groups(TestApi, ["runtime"], { baseUrl: PUBLIC_BASE_URL });
/**
 * The same routes on a real socket, whose `HttpClient` sends raw requests. `client` sends a
 * wildcard segment as a literal `*`, so file routes go through here with `fileUrl`.
 */
export const socket = HttpRouter.serve(HttpApiBuilder.layer(TestApi), {
  disableLogger: true,
  disableListenLog: true
}).pipe(Layer.provideMerge(NodeHttpServer.layerTest));
/** A file route's URL as the shell broker builds it: each segment encoded, the name per `/` part. */
export const fileUrl = ({ patchId, versionId, store, name }: RuntimeFileParams) =>
  RuntimeGroup.endpoints.getFile.path
    .replace(":patchId", encodeURIComponent(patchId))
    .replace(":versionId", encodeURIComponent(versionId))
    .replace(":store", encodeURIComponent(store))
    .replace("*", name.split("/").map(encodeURIComponent).join("/"));
export const headers = (principal: { userId: string } | null = null) => ({
  "x-patchy-wire": String(WIRE_VERSION),
  "x-patchy-principal": JSON.stringify(principal)
});

/**
 * How a self-hosted instance at a plain-HTTP address away from loopback tells its own pages'
 * requests (`PageRequests`), decided as the server decides it, for a suite that checks a route
 * under that rule as well as the default.
 */
export const plainHttpPageRequests = PageRequests.layer.pipe(
  Layer.provide([
    Deployment.layerSelfHosted({ reachesPatchysTeam: false }),
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ PATCHY_PUBLIC_BASE_URL: "http://patchy.home.arpa:8080" })
    )
  ])
);
