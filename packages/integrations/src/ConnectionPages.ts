import { ArrivedAt } from "@patchy/api";
import { Teams } from "@patchy/companies";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";
import type { Analytics } from "@patchy/analytics";
import type * as WideEvents from "@patchy/analytics/wide-events";
import { type Companies, type Users } from "@patchy/companies";
import type * as ConnectionStore from "./ConnectionStore.js";
import type * as PatchVisibility from "./PatchVisibility.js";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { pageResponse, RequireSession, Session, signOutForm } from "@patchy/auth";
import {
  workspaceUrl,
  Cryptography,
  escapeHtml,
  indexPage,
  linkButton,
  notice
} from "@patchy/core";
import type { RuntimeLog } from "@patchy/runtime";
import type { SqlError } from "effect/sql/SqlError";
import * as ConnectionPage from "./ConnectionPage.js";
import * as ConnectionsView from "./ConnectionsView.js";
import * as GithubFlows from "./github/Flows.js";
import * as GithubPage from "./github/Page.js";
import type * as GithubSource from "./github/Source.js";
import type * as ModelsAdmission from "./models/Admission.js";
import type * as ModelsCounts from "./models/Counts.js";
import * as Models from "./models/Models.js";
import type { Limits } from "@patchy/limits";
import * as ModelsPage from "./models/Page.js";
import type * as ModelsSource from "./models/Source.js";
import * as ModelsView from "./models/View.js";

type Params = Readonly<Record<string, string | undefined>>;

/**
 * A connection or service that can't be shown, inside the app: a missing connection, another
 * company's (which answers the same, never saying it exists), or a store that couldn't answer.
 */
const unavailable = (
  viewer: RequireSession.Viewer["Service"],
  session: Session.Session["Service"],
  failure: { readonly title: string; readonly code: string; readonly status: number }
) =>
  pageResponse(
    {
      title: "Integrations",
      ...indexPage({
        title: "Integrations",
        content: notice({
          tone: "danger",
          title: failure.title,
          body: `<p><code>${escapeHtml(failure.code)}</code></p>`,
          action: linkButton(
            "All integrations",
            workspaceUrl(ConnectionsView.indexPath, viewer.workspace?.proposal?.id),
            { size: "sm" }
          )
        })
      }),
      status: failure.status,
      app: { viewer, section: "integrations" }
    },
    session
  );

/**
 * Renders a page in the app shell, with a dialog over it when it has one, or follows a change's
 * redirect. A connection that cannot be shown, and a store that cannot answer, say so inside the
 * app too. With `denied`, a change refused because its admin stopped being one is answered with
 * it instead, as the route answers anyone not an admin.
 */
const serve = <R>(
  page: (
    viewer: RequireSession.Viewer["Service"],
    params: Params,
    query: URLSearchParams
  ) => Effect.Effect<ConnectionPage.Page, ConnectionStore.ConnectionError | SqlError, R>,
  denied?: HttpServerResponse.HttpServerResponse
) =>
  Effect.gen(function* () {
    const viewer = yield* RequireSession.Viewer;
    const session = yield* Session.Session;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, session.publicBaseUrl).searchParams;
    return yield* page(viewer, yield* HttpRouter.params, query).pipe(
      Effect.map((content) =>
        content.redirect
          ? HttpServerResponse.redirect(
              workspaceUrl(content.redirect, viewer.workspace?.proposal?.id),
              {
                status: 303,
                headers: { "cache-control": "private, no-store" }
              }
            )
          : pageResponse(
              {
                title: content.title,
                body: content.body,
                heading: "",
                ...(content.status === undefined ? {} : { status: content.status }),
                ...(content.formActions === undefined ? {} : { formActions: content.formActions }),
                app: {
                  viewer,
                  section: "integrations",
                  ...(content.overlay === undefined ? {} : { overlay: content.overlay })
                }
              },
              session
            )
      ),
      Effect.catch((error) =>
        Effect.succeed(
          denied !== undefined && error._tag === "ConnectionAdministrationDenied"
            ? denied
            : // Authority unread after a wait: nothing of the company's, as a service that's down.
              error._tag === "ConnectionAdministrationUnreadable"
              ? pageResponse(
                  {
                    title: "Company service unavailable",
                    body: `<p>Please try again.</p>${signOutForm()}`,
                    status: 503
                  },
                  session
                )
              : error._tag === "SqlError"
                ? unavailable(viewer, session, {
                    title: "The company service is unavailable. Try again.",
                    code: "service_unavailable",
                    status: 503
                  })
                : unavailable(viewer, session, {
                    title: error.message,
                    code: error.code,
                    status: error.status
                  })
        )
      )
    );
  });

const errors = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  Effect.gen(function* () {
    const session = yield* Session.Session;
    return yield* app.pipe(
      Effect.catchTags({
        SessionError: () =>
          Effect.succeed(
            pageResponse(
              {
                title: "Sign-in service unavailable",
                body: `<p>Please try again.</p>${signOutForm()}`,
                status: 502
              },
              session
            )
          ),
        SqlError: () =>
          Effect.succeed(
            pageResponse(
              {
                title: "Company service unavailable",
                body: `<p>Please try again.</p>${signOutForm()}`,
                status: 503
              },
              session
            )
          )
      })
    );
  });

/** Resume only the preview recorded by this viewer's live GitHub flow, reauthorizing it through Auth. */
const githubReturn = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  Effect.gen(function* () {
    const viewer = yield* RequireSession.Viewer;
    const session = yield* Session.Session;
    const flow = yield* (yield* GithubFlows.Flows)
      .current({
        companyId: viewer.company.id,
        userId: viewer.user.id
      })
      .pipe(
        Effect.catchTags({
          GithubStorageFailed: () =>
            Effect.succeed(
              unavailable(viewer, session, {
                title: "The GitHub sign-in is unavailable. Try again.",
                code: "github_flow_unavailable",
                status: 503
              })
            )
        })
      );
    if (HttpServerResponse.isHttpServerResponse(flow)) return flow;
    const proposalId = flow._tag === "Some" ? flow.value.workspacePreviewId : undefined;
    if (proposalId === undefined) return yield* app;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const presentation = yield* (yield* RequireSession.Workspace)(
      viewer,
      workspaceUrl(request.url, proposalId)
    );
    if (presentation === undefined) return yield* app;
    if (HttpServerResponse.isHttpServerResponse(presentation)) return presentation;
    return yield* app.pipe(
      Effect.provideService(RequireSession.Viewer, { ...viewer, workspace: presentation })
    );
  });

const confirmations = [
  "audience",
  "rotate",
  "retarget",
  "access",
  "description",
  "disconnect",
  "delete"
] as const;

/** Integrations mounts its own pages; Auth remains independent of integrations. */
export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request.From<
      "Requires",
      | Session.Session
      | Companies.Companies
      | Users.Users
      | Teams.Teams
      | SqlClient.SqlClient
      | ConnectionStore.ConnectionStore
      | PatchVisibility.PatchVisibility
      | RuntimeLog.RuntimeLog
      | Analytics.Analytics
      | GithubSource.Source
      | GithubFlows.Flows
      | Cryptography.Cryptography
    >
> = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const { indexPath, cataloguePath } = ConnectionsView;
    const get = (path: HttpRouter.PathInput, target: (params: Params) => ConnectionPage.Target) =>
      router.add(
        "GET",
        path,
        errors(
          RequireSession.withViewer(
            serve((viewer, params, query) => ConnectionPage.read(viewer, target(params), query))
          )
        )
      );
    const post = (path: HttpRouter.PathInput, change: (params: Params) => ConnectionPage.Change) =>
      router.add(
        "POST",
        path,
        errors(
          RequireSession.sameOrigin(
            RequireSession.withViewer(
              serve((viewer, params) => ConnectionPage.submit(viewer, change(params)))
            )
          )
        )
      );
    const integration = (params: Params) => ({
      kind: "connect" as const,
      integration: params.integration ?? ""
    });
    // GitHub's sign-in: Continue with GitHub posts here, and GitHub sends the browser back to the
    // callback, or after installing the App or changing its repositories, to the setup URL.
    yield* router.add(
      "POST",
      GithubPage.startPath,
      errors(
        RequireSession.sameOrigin(
          RequireSession.withViewer(
            serve((viewer, _, query) => ConnectionPage.githubStart(viewer, query))
          )
        )
      )
    );
    yield* router.add(
      "GET",
      GithubPage.callbackPath,
      errors(
        RequireSession.withViewer(
          githubReturn(serve((viewer, _, query) => ConnectionPage.githubCallback(viewer, query)))
        )
      )
    );
    yield* router.add(
      "GET",
      GithubPage.setupPath,
      errors(
        RequireSession.withViewer(
          githubReturn(serve((viewer) => ConnectionPage.githubSetup(viewer)))
        )
      )
    );
    yield* get(indexPath, () => ({ kind: "index" }));
    yield* get(cataloguePath, () => ({ kind: "catalogue" }));
    yield* get(`${cataloguePath}/:integration`, integration);
    yield* post(`${cataloguePath}/:integration`, integration);
    yield* get(`${indexPath}/:id`, (params) => ({
      kind: "view",
      id: params.id ?? "",
      tab: "overview"
    }));
    for (const tab of ["calls", "settings"] as const)
      yield* get(`${indexPath}/:id/${tab}`, (params) => ({
        kind: "view",
        id: params.id ?? "",
        tab
      }));
    for (const kind of ["test", "refresh", "reconnect", "block-guests", "allow-guests"] as const)
      yield* post(`${indexPath}/:id/${kind}`, (params) => ({ kind, id: params.id ?? "" }));
    for (const action of confirmations) {
      yield* get(`${indexPath}/:id/${action}`, (params) => ({
        kind: "confirm",
        id: params.id ?? "",
        action
      }));
      yield* post(`${indexPath}/:id/${action}`, (params) => ({
        kind: action,
        id: params.id ?? ""
      }));
    }
  })
);

/**
 * Whether a post comes from this site, as `RequireSession.sameOrigin` asks it, for an address
 * that answers anyone else as a missing one.
 */
const fromThisSite = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const session = yield* Session.Session;
  return request.headers.origin === undefined
    ? request.headers["sec-fetch-site"] === "same-origin"
    : request.headers.origin === new URL(session.publicBaseUrl).origin;
});

/**
 * The Models page and its providers' connect pages, which exist only while the switch is on, so
 * a host with it off has no route a host without Models lacks; their static paths come before
 * the `:id` and `:integration` routes above. The page, its dialogs and the connect pages answer
 * anyone who can't use them as those routes would. The posts under the page, which nothing
 * answers on a host without Models, answer anyone but an active admin of the company, and any
 * post from elsewhere, with `notFound`, the server's own answer for an address that doesn't
 * exist. The launch checks the switch's value first.
 */
export const modelsRoutes = (
  notFound: HttpServerResponse.HttpServerResponse
): Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request.From<
      "Requires",
      | Session.Session
      | Companies.Companies
      | Users.Users
      | Teams.Teams
      | SqlClient.SqlClient
      | ConnectionStore.ConnectionStore
      | PatchVisibility.PatchVisibility
      | RuntimeLog.RuntimeLog
      | ModelsSource.Source
      | ModelsAdmission.Admission
      | ModelsCounts.Counts
      | WideEvents.WideEvents
      | Limits.Limits
      | Analytics.Analytics
      | GithubSource.Source
      | GithubFlows.Flows
      | Cryptography.Cryptography
    >
> =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      if (!(yield* Models.enabled.pipe(Effect.orDie))) return;
      const page = (target: ModelsPage.Target) =>
        serve((viewer, _params, query) => ModelsPage.read(viewer, target, query));
      const change = (
        submitted: (params: Params) => ModelsPage.Change,
        denied?: HttpServerResponse.HttpServerResponse
      ) => serve((viewer, params) => ModelsPage.submit(viewer, submitted(params)), denied);
      /**
       * A post under the page: an active admin of the company's, from this site, is the change;
       * any other is `notFound`, as on a host without Models, before a sign-in could start. When
       * it arrived is noted first, as `ArrivedAt`, which a test call's time runs from.
       */
      const forAdmins = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
        Effect.gen(function* () {
          const arrived = yield* Clock.currentTimeMillis;
          if (!(yield* fromThisSite)) return notFound;
          return yield* RequireSession.withViewerOr(
            app,
            (viewer) => viewer.role === "admin",
            notFound
          ).pipe(Effect.provideService(ArrivedAt, arrived));
        });
      // Its dialogs are queries on the page itself, so they answer anyone else as the page does.
      yield* router.add(
        "GET",
        ModelsView.path,
        errors(RequireSession.withViewer(page({ kind: "index" })))
      );
      for (const provider of Models.providers) {
        yield* router.add(
          "GET",
          `${ConnectionsView.cataloguePath}/${provider}`,
          errors(RequireSession.withViewer(page({ kind: "connect", provider })))
        );
        yield* router.add(
          "POST",
          `${ConnectionsView.cataloguePath}/${provider}`,
          errors(
            RequireSession.sameOrigin(
              RequireSession.withViewer(change(() => ({ kind: "connect", provider })))
            )
          )
        );
      }
      for (const action of [
        "add-role",
        "rotate",
        "readdress",
        "disconnect",
        "reconnect",
        "delete",
        "edit",
        "check",
        "test"
      ] as const)
        yield* router.add(
          "POST",
          `${ModelsView.path}/:id/${action}`,
          errors(forAdmins(change((params) => ({ kind: action, id: params.id ?? "" }), notFound)))
        );
    })
  );
