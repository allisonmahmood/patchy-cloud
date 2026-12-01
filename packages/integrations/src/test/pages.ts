import { assert } from "@effect/vitest";
import { Analytics } from "@patchy/analytics";
import { Session } from "@patchy/auth";
import { clerkEnv, signedInCookies, signSession } from "@patchy/auth/testing";
import { Companies, Teams, Users } from "@patchy/companies";
import { RuntimeLog } from "@patchy/runtime";
import * as Testing from "@patchy/sql/testing";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ConnectionPages from "../ConnectionPages.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";
import type * as PidgeonSource from "../pidgeon/Source.js";
import * as PostgresSource from "../postgres/Source.js";
import * as PostHogSource from "../posthog/Source.js";
import * as AttioSource from "../attio/Source.js";
import * as NotionSource from "../notion/Source.js";
import type * as ImapSource from "../imap/Source.js";
import * as ImapTest from "./imap.js";
import * as GithubTest from "./github.js";
import type * as GithubAccess from "../github/Access.js";
import type * as GithubFlows from "../github/Flows.js";
import type * as GithubSource from "../github/Source.js";
import type * as SqlClient from "effect/sql/SqlClient";
import type { Cryptography } from "@patchy/core";
import * as SqlConnectionStore from "../SqlConnectionStore.js";
import { NodeCryptography } from "@patchy/core";
import * as PatchVisibilityTest from "./patchVisibility.js";
import { Limits } from "@patchy/limits";
import * as WideEvents from "@patchy/analytics/wide-events";
import * as ModelsAdmission from "../models/Admission.js";
import * as ModelsCounts from "../models/Counts.js";
import * as FakeModels from "../models/Fake.js";
import * as ModelsSource from "../models/Source.js";

/**
 * The connections pages as a signed-in person sees them, over a migrated database and `pidgeon`:
 * the canned transport offline, or Pidgeon's test mode in the live tier.
 */

const env = clerkEnv();
const base = env.PATCHY_PUBLIC_BASE_URL!;
const origin = new URL(base).origin;
/** What the server answers for an address that doesn't exist, as its fallback route does. */
export const missing = HttpServerResponse.text("This page isn't available", { status: 404 });
/** Models are on in tests, as in the dev runner: for the store, and for the routes the pages add. */
const config = ConfigProvider.fromUnknown({ ...env, PATCHY_MODELS: "true" });

/** Every business event the pages report, newest last. */
export const events: Analytics.AnalyticsEvent[] = [];
/** Every wide event the pages' calls recorded, such as a test call's `model` attempt. */
export const wideEvents: WideEvents.WideEvent[] = [];

export const services = (
  pidgeon: Layer.Layer<PidgeonSource.Source>,
  attio: Layer.Layer<AttioSource.Source> = AttioSource.layer,
  imap: Layer.Layer<ImapSource.Source> = ImapTest.offline,
  github: Layer.Layer<
    GithubAccess.Access | GithubFlows.Flows | GithubSource.Source,
    CredentialKeys.InvalidCredentialKeys,
    SqlClient.SqlClient | CredentialKeys.CredentialKeys | Cryptography.Cryptography
  > = GithubTest.unconfigured,
  notion: Layer.Layer<NotionSource.Source> = NotionSource.layer
) =>
  Layer.mergeAll(
    Session.layer,
    Companies.layer,
    Users.layer,
    HttpServer.layerServices,
    SqlConnectionStore.layer,
    Layer.succeed(
      Analytics.Analytics,
      Analytics.Analytics.of({ track: (event) => Effect.sync(() => void events.push(event)) })
    )
  ).pipe(
    Layer.provideMerge(RuntimeLog.layer),
    Layer.provideMerge(
      Layer.succeed(
        PostgresSource.Source,
        PostgresSource.Source.of({
          test: () => Effect.die("no Postgres here"),
          inspect: () => Effect.die("no Postgres here")
        })
      )
    ),
    Layer.provideMerge(PostHogSource.layer),
    Layer.provideMerge(attio),
    Layer.provideMerge(notion),
    Layer.provideMerge(imap),
    Layer.provideMerge(pidgeon),
    Layer.provideMerge(github),
    Layer.provideMerge(
      CredentialKeys.layerFromKeys(
        Redacted.make("test:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=")
      )
    ),
    Layer.provideMerge(PatchVisibilityTest.layer),
    // The model providers, a fake on loopback for the block with its OpenAI-compatible gateway,
    // and the host's rate limits: what a key's check and a provider's list of models go through.
    Layer.provideMerge(
      Layer.unwrap(
        Effect.gen(function* () {
          const fake = yield* FakeModels.Instance;
          return ModelsSource.layerAt(fake.url, () =>
            fake.gateway === undefined ? [] : [fake.gateway]
          );
        })
      ).pipe(Layer.provideMerge(FakeModels.layer))
    ),
    Layer.provideMerge(Limits.layer),
    Layer.provideMerge(Teams.layer),
    Layer.provideMerge(Testing.layer()),
    Layer.provide(ConfigProvider.layer(config)),
    Layer.provideMerge(NodeCryptography.layer)
  );

export const cookie = (user: Users.User) =>
  signedInCookies(signSession({ sub: user.clerkUserId, email: user.email, name: user.name }));
export const post = (user: Users.User, fields: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { cookie: cookie(user), origin },
  body: new URLSearchParams(fields)
});
/**
 * What a test call waits in, records to and counts with: the suite's own admission queue, wide
 * events and count lane where it gives them, such as a queue a test holds; else, for this
 * request, a queue of the host's size, events kept in `wideEvents` and a lane over the store.
 */
const callServices = Effect.gen(function* () {
  const admission = yield* Effect.serviceOption(ModelsAdmission.Admission);
  const wide = yield* Effect.serviceOption(WideEvents.WideEvents);
  const counts = yield* Effect.serviceOption(ModelsCounts.Counts);
  const events = Option.isSome(wide)
    ? Layer.succeed(WideEvents.WideEvents, wide.value)
    : WideEvents.layerWithSink.pipe(
        Layer.provide(
          Layer.succeed(WideEvents.Sink, {
            write: (event) => Effect.sync(() => void wideEvents.push(event))
          })
        )
      );
  return Layer.mergeAll(
    Option.isSome(admission)
      ? Layer.succeed(ModelsAdmission.Admission, admission.value)
      : ModelsAdmission.layer,
    events,
    Option.isSome(counts)
      ? Layer.succeed(ModelsCounts.Counts, counts.value)
      : ModelsCounts.layer.pipe(Layer.provide(events))
  );
});

export const send = Effect.fn(function* (path: string, options: RequestInit = {}) {
  const app = yield* HttpRouter.toHttpEffect(
    Layer.mergeAll(ConnectionPages.layer, ConnectionPages.modelsRoutes(missing))
  ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config));
  return HttpServerResponse.toWeb(
    yield* app.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(new URL(path, base), options))
      ),
      Effect.provide(yield* callServices)
    )
  );
});
export const read = Effect.fn(function* (path: string, user: Users.User) {
  const response = yield* send(path, { headers: { cookie: cookie(user) } });
  return { status: response.status, html: yield* Effect.promise(() => response.text()), response };
});
/** The hidden fields a drawn form carries, as a browser sends them back with it. */
export const hidden = (html: string): Record<string, string> =>
  Object.fromEntries(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [
      match[1]!,
      match[2]!
        .replaceAll("&quot;", '"')
        .replaceAll("&#39;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&")
    ])
  );
export const follow = Effect.fn(function* (response: Response, user: Users.User) {
  assert.strictEqual(response.status, 303);
  return yield* read(response.headers.get("location")!, user);
});
export const createCompany = Effect.fn(function* (handle: string) {
  return yield* (yield* Companies.Companies).create({
    handle,
    name: handle,
    clerkUserId: `user_${handle}_admin`,
    email: `${handle}-admin@example.com`,
    userName: `${handle} Admin`
  });
});
export const addMember = Effect.fn(function* (owner: {
  readonly company: Companies.Company;
  readonly user: Users.User;
}) {
  const companies = yield* Companies.Companies;
  const email = `${owner.company.handle}-member@example.com`;
  const invite = yield* companies.createInvite({
    companyId: owner.company.id,
    invitedBy: owner.user.id,
    email,
    role: "member"
  });
  return yield* companies.consumeInvite({
    inviteId: invite.id,
    clerkUserId: `user_${owner.company.handle}_member`,
    email,
    name: "Member"
  });
});
export const connectPath = "/settings/integrations/connect/pidgeon";
/** The company's Pidgeon connection by its handle. */
export const connectedId = Effect.fn(function* (companyId: string, handle: string) {
  const connections = yield* (yield* ConnectionStore.ConnectionStore).list(companyId);
  return connections.find((item) => item.integration === "pidgeon" && item.handle === handle)!;
});
