import { Teams } from "@patchy/companies";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";
import type { Analytics } from "@patchy/analytics";
import { type Companies, type Users } from "@patchy/companies";
import type * as ConnectionStore from "./ConnectionStore.js";
import type * as PatchVisibility from "./PatchVisibility.js";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { pageResponse, RequireSession, Session, signOutForm } from "@patchy/auth";
import { Cryptography, escapeHtml, indexPage, linkButton, notice } from "@patchy/core";
import type { RuntimeLog } from "@patchy/runtime";
import type { SqlError } from "effect/sql/SqlError";
import * as ConnectionPage from "./ConnectionPage.js";
import * as ConnectionsView from "./ConnectionsView.js";
import type * as GithubFlows from "./github/Flows.js";
import * as GithubPage from "./github/Page.js";
import type * as GithubSource from "./github/Source.js";
import * as Models from "./models/Models.js";
import * as ModelsPage from "./models/Page.js";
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
          action: linkButton("All integrations", ConnectionsView.indexPath, { size: "sm" })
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
 * app too.
 */
const serve = <R>(
  page: (
    viewer: RequireSession.Viewer["Service"],
    params: Params,
    query: URLSearchParams
  ) => Effect.Effect<ConnectionPage.Page, ConnectionStore.ConnectionError | SqlError, R>
) =>
  Effect.gen(function* () {
    const viewer = yield* RequireSession.Viewer;
    const session = yield* Session.Session;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, session.publicBaseUrl).searchParams;
    return yield* page(viewer, yield* HttpRouter.params, query).pipe(
      Effect.map((content) =>
        content.redirect
          ? HttpServerResponse.redirect(content.redirect, {
              status: 303,
              headers: { "cache-control": "private, no-store" }
            })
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
          error._tag === "SqlError"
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
          serve((viewer, _, query) => ConnectionPage.githubCallback(viewer, query))
        )
      )
    );
    yield* router.add(
      "GET",
      GithubPage.setupPath,
      errors(RequireSession.withViewer(serve((viewer) => ConnectionPage.githubSetup(viewer))))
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
 * the `:id` and `:integration` routes above. The page and the connect pages answer anyone who
 * can't use them as those routes would. The addresses under the page, which nothing answers on
 * a host without Models, answer anyone but an active admin of the company, and any post from
 * elsewhere, with `notFound`, the server's own answer for an address that doesn't exist. The
 * launch checks the switch's value first.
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
      | Analytics.Analytics
      | GithubSource.Source
      | GithubFlows.Flows
      | Cryptography.Cryptography
    >
> =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      if (!(yield* Models.enabled.pipe(Effect.orDie))) return;
      const page = (target: (params: Params) => ModelsPage.Target) =>
        serve((viewer, params, query) => ModelsPage.read(viewer, target(params), query));
      const change = (submitted: (params: Params) => ModelsPage.Change) =>
        serve((viewer, params) => ModelsPage.submit(viewer, submitted(params)));
      /**
       * An address under the page: an active admin of the company gets it; anyone else, as on a
       * host without Models, `notFound`, before a sign-in could start for a post from elsewhere.
       * A session that must refresh first does, then asks again.
       */
      const forAdmins = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.method === "POST" && !(yield* fromThisSite)) return notFound;
          const { result, handshake } = yield* RequireSession.admission;
          if (HttpServerResponse.isHttpServerResponse(result))
            return handshake === undefined ? notFound : yield* RequireSession.withViewer(app);
          const viewer = yield* RequireSession.resolveViewer.pipe(
            Effect.provideService(RequireSession.SignedIn, result)
          );
          if (
            viewer === null ||
            HttpServerResponse.isHttpServerResponse(viewer) ||
            viewer.role !== "admin"
          )
            return notFound;
          return yield* RequireSession.withViewer(app);
        });
      yield* router.add(
        "GET",
        ModelsView.path,
        errors(RequireSession.withViewer(page(() => ({ kind: "index" }))))
      );
      yield* router.add(
        "GET",
        ModelsView.providersPath,
        errors(forAdmins(page(() => ({ kind: "providers" }))))
      );
      for (const provider of Models.providers) {
        yield* router.add(
          "GET",
          `${ConnectionsView.cataloguePath}/${provider}`,
          errors(RequireSession.withViewer(page(() => ({ kind: "connect", provider }))))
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
      for (const action of ["add-role", "rotate", "disconnect", "delete", "edit"] as const) {
        yield* router.add(
          "GET",
          `${ModelsView.path}/:id/${action}`,
          errors(forAdmins(page((params) => ({ kind: "dialog", id: params.id ?? "", action }))))
        );
        yield* router.add(
          "POST",
          `${ModelsView.path}/:id/${action}`,
          errors(forAdmins(change((params) => ({ kind: action, id: params.id ?? "" }))))
        );
      }
      yield* router.add(
        "POST",
        `${ModelsView.path}/:id/reconnect`,
        errors(forAdmins(change((params) => ({ kind: "reconnect", id: params.id ?? "" }))))
      );
    })
  );
