import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { Analytics } from "@patchy/analytics";
import { Integration, capBody, integrations } from "@patchy/api";
import { type RequireSession, Session } from "@patchy/auth";
import { Teams, Users } from "@patchy/companies";
import { ContractLimits } from "@patchy/limits";
import { RuntimeLog } from "@patchy/runtime";
import * as ConnectFrame from "./ConnectFrame.js";
import * as ConnectionStore from "./ConnectionStore.js";
import * as View from "./ConnectionsView.js";
import * as PatchVisibility from "./PatchVisibility.js";
import * as PostgresPage from "./postgres/Page.js";
import * as PostHogPage from "./posthog/Page.js";
import * as PidgeonPage from "./pidgeon/Page.js";
import * as AttioPage from "./attio/Page.js";
import * as ImapPage from "./imap/Page.js";
import * as GithubFlows from "./github/Flows.js";
import * as GithubPage from "./github/Page.js";
import * as GithubSource from "./github/Source.js";
import * as NotionPage from "./notion/Page.js";
import * as ProviderPage from "./models/ProviderPage.js";

/** A page to read. */
export type Target =
  | { readonly kind: "index" }
  | { readonly kind: "catalogue" }
  | { readonly kind: "connect"; readonly integration: string }
  | { readonly kind: "view"; readonly id: string; readonly tab: View.Tab }
  | { readonly kind: "confirm"; readonly id: string; readonly action: View.Confirmation };

/** A change an admin submits. */
export type Change =
  | { readonly kind: "connect"; readonly integration: string }
  | {
      readonly kind:
        "test" | "refresh" | "reconnect" | "block-guests" | "allow-guests" | View.Confirmation;
      readonly id: string;
    };

export interface Page {
  readonly title: string;
  readonly body: string;
  /** A dialog over the page, such as Replace key over a connection's Settings. */
  readonly overlay?: string;
  readonly status?: number;
  readonly redirect?: string;
  /** Other sites a form on the page may land on after a redirect, such as GitHub's sign-in. */
  readonly formActions?: ReadonlyArray<string>;
}

type Submitted = Readonly<Record<string, string | undefined>>;

/** An integration's page for new credentials, a new destination or new access. */
interface CredentialsPage {
  readonly title: (name: string) => string;
  /** What submitting does, in words that may name where the connection reads. */
  readonly consequence: string | ((connection: ConnectionStore.Connection) => string);
  /** The submit button's label, where testing first isn't what it does. */
  readonly submit?: string;
  /** The fields; a refused submit keeps what the integration echoes, never secrets. */
  readonly fields: (submitted: Submitted, refusal?: View.Notice) => string;
  /** The fields it shows, where a refusal can sit; one about any other reads above its actions. */
  readonly shows: ReadonlyArray<View.Field>;
  /** What the form starts with, such as a Change access dialog's current access. */
  readonly initial?: (connection: ConnectionStore.Connection) => Submitted;
  /** Forms of their own after the dialog's, which its buttons may join, as GitHub's sign-in does. */
  readonly outside?: string;
}

/** What the pages say about one integration; the layout around it is the same for every one. */
interface IntegrationPage {
  readonly integration: View.Integration;
  readonly offer: View.Offer;
  readonly actions: View.Actions;
  /** What its connect page asks for; the shared frame draws it. */
  readonly connect: ConnectFrame.ConnectSpec;
  /** Absent where new credentials aren't a form, as GitHub's Reconnect, which signs in first. */
  readonly rotate?: CredentialsPage;
  /** Absent where a connection can't move to another target. */
  readonly retarget?: CredentialsPage;
  /** Present where what the credentials may do is a choice. */
  readonly access?: CredentialsPage;
  readonly consequences?: Partial<Record<"delete" | "disconnect", string>>;
  /** Where to remove what Disconnect leaves in the other system. */
  readonly removal?: (
    connection: ConnectionStore.Connection
  ) => { readonly href: string; readonly label: string } | undefined;
  /**
   * What an admin pastes to replace the credentials, as Replace anyway names it: "key", "token".
   * Given where the definition declares `reaches`.
   */
  readonly credentialNoun?: string;
  /** Refusal codes new credentials fix, by the label of the next step that replaces them. */
  readonly credentialNextSteps?: ReadonlyMap<string, string>;
  /** Refusal codes about the credentials, by the field they are shown under. */
  readonly credentialRefusals: ReadonlyMap<string, View.Field>;
  /** A refusal's bold first line, by its code, where the integration gives one. */
  readonly refusalTitles?: ReadonlyMap<string, string>;
  /** The submitted credentials as one secret, or the refusal at the field that stops them. */
  readonly credentials: (
    form: Submitted,
    current?: ConnectionStore.Connection
  ) => Redacted.Redacted<string> | View.Notice;
  /** What recent calls keep of its calls, and what they never keep, in its own words. */
  readonly logged: string;
  /** The integration's own words for a completed action, where they differ. */
  readonly results?: Partial<
    Record<Result, string | ((connection: ConnectionStore.Connection) => string)>
  >;
}
/** The integrations these pages connect and show. A model role isn't shown here, nor its provider. */
type PageIntegration = Exclude<Integration, "models">;
export type PageConnection = Exclude<
  ConnectionStore.Connection,
  { readonly integration: "models" }
>;
const pages: { readonly [K in PageIntegration]: IntegrationPage } = {
  postgres: PostgresPage,
  posthog: PostHogPage,
  pidgeon: PidgeonPage,
  attio: AttioPage,
  imap: ImapPage,
  github: GithubPage,
  notion: NotionPage
};
/**
 * The integrations this instance offers, in order: GitHub only while its App is configured, so
 * with its settings empty nothing about it shows.
 */
const offered = Effect.gen(function* () {
  const github = Option.isSome((yield* GithubSource.Source).app);
  return integrations.filter(
    (integration): integration is PageIntegration =>
      integration !== "models" && (integration !== "github" || github)
  );
});
/**
 * A connection's integration as the pages name and mark it: wearing the logo of the provider the
 * connection reaches where Patchy knows it, such as Gmail's for a mailbox on Gmail's server.
 */
export const integrationOf = (connection: PageConnection): View.Integration =>
  connection.integration === "imap"
    ? { ...ImapPage.integration, mark: ImapPage.mark(connection) }
    : pages[connection.integration].integration;
const isIntegration = Schema.is(Integration);
const isPageIntegration = (value: string): value is PageIntegration =>
  isIntegration(value) && value !== "models";
const isPageConnection = (connection: ConnectionStore.Connection): connection is PageConnection =>
  connection.integration !== "models";
/** A connection these pages show, by id; a role isn't found here. */
const pageConnection = Effect.fn("ConnectionPage.pageConnection")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string
) {
  const connection = yield* (yield* ConnectionStore.ConnectionStore).get(viewer.company.id, id);
  if (!isPageConnection(connection))
    return yield* new ConnectionStore.ConnectionNotFound({
      companyId: viewer.company.id,
      lookup: { id }
    });
  return connection;
});

/** What a connection's page and row say about it, in its integration's words. */
interface About {
  readonly source: string;
  readonly facts: ReadonlyArray<readonly [string, string]>;
  readonly credential: View.Connection["credential"];
  readonly target?: View.Connection["target"];
  readonly access?: string;
  readonly attention?: View.Attention | undefined;
  readonly tag?: string | undefined;
}

/**
 * Where a connection reads, its facts and credentials, why it needs an admin and the word beside
 * its name, in its integration's words. An Attio key a check found writable and an IMAP login a
 * server refused name whose check or login it was, from `people`.
 */
const about = (
  connection: PageConnection,
  people: ReadonlyMap<string, string>,
  now: number
): About => {
  switch (connection.integration) {
    case "postgres":
      return {
        source: PostgresPage.source(connection),
        facts: PostgresPage.facts(connection),
        credential: PostgresPage.credential(connection),
        target: PostgresPage.target(connection)
      };
    case "posthog":
      return {
        source: PostHogPage.source(connection),
        facts: PostHogPage.facts(connection),
        credential: PostHogPage.credential(connection),
        target: PostHogPage.target(connection)
      };
    case "attio":
      return {
        source: AttioPage.source(connection),
        facts: AttioPage.facts(connection),
        credential: AttioPage.credential(connection),
        attention: AttioPage.attention(connection, people, now)
      };
    case "imap":
      return {
        source: ImapPage.source(connection),
        facts: ImapPage.facts(connection),
        credential: ImapPage.credential(connection),
        attention: ImapPage.attention(connection, people, now)
      };
    case "pidgeon":
      return {
        source: PidgeonPage.source(connection),
        facts: PidgeonPage.facts(connection),
        credential: PidgeonPage.credential(connection),
        access: PidgeonPage.allowed(connection),
        attention: PidgeonPage.attention(connection),
        tag: PidgeonPage.tag(connection)
      };
    case "github":
      return {
        source: GithubPage.source(connection),
        facts: GithubPage.facts(connection),
        credential: GithubPage.credential(connection),
        access: GithubPage.allowed(connection),
        attention: GithubPage.attention(connection, people, now)
      };
    case "notion":
      return {
        source: NotionPage.source(connection),
        facts: NotionPage.facts(connection),
        credential: NotionPage.credential(connection),
        access: NotionPage.allowed(connection)
      };
  }
};
/** What a snapshot lets patches read, in its integration's words. */
const readsOf = (
  metadata: Exclude<ConnectionStore.Metadata, { readonly integration: "models" }>
) =>
  metadata.integration === "postgres"
    ? PostgresPage.reads(metadata.snapshot)
    : metadata.integration === "posthog"
      ? PostHogPage.reads(metadata.snapshot)
      : metadata.integration === "attio"
        ? AttioPage.reads(metadata.snapshot)
        : metadata.integration === "imap"
          ? ImapPage.reads(metadata.snapshot)
          : metadata.integration === "github"
            ? GithubPage.reads(metadata.snapshot)
            : metadata.integration === "notion"
              ? NotionPage.reads(metadata.snapshot)
              : PidgeonPage.reads(metadata.snapshot);

/** The field each refusal is about, when it is about one. */
const refusedField = (page: IntegrationPage, code: string | undefined): View.Field | undefined =>
  code === "invalid_connection_handle" || code === "connection_handle_taken"
    ? "handle"
    : code === "invalid_connection_description"
      ? "description"
      : code === undefined
        ? undefined
        : page.credentialRefusals.get(code);
/** A refusal placed at its field when the re-rendered form has that field, else atop the page. */
const atField = (
  page: IntegrationPage,
  notice: View.Notice,
  fields: ReadonlyArray<View.Field>
): View.Notice => {
  const titled =
    notice.title === undefined && notice.code !== undefined && page.refusalTitles?.has(notice.code)
      ? { ...notice, title: page.refusalTitles.get(notice.code) }
      : notice;
  // A refusal with somewhere else to go stays above the form, where its way out is a button.
  if (titled.next !== undefined) return { ...titled, field: undefined };
  if (titled.field !== undefined)
    return fields.includes(titled.field) ? titled : { ...titled, field: undefined };
  const field = refusedField(page, titled.code);
  return field !== undefined && fields.includes(field) ? { ...titled, field } : titled;
};

const results = {
  connect: "Database connected and schema discovered.",
  test: "Connection tested successfully.",
  rotate: "Credentials replaced. The connection keeps its identity and what patches can read.",
  "rotate-confirmed": "Credentials replaced.",
  retarget:
    "Pointed elsewhere and its schema discovered. Existing patches keep the schema they were published with.",
  access: "Access changed. Existing patches keep what they were published with until refreshed.",
  refresh:
    "Schema refreshed. Existing patches keep their pinned schema; regenerate before publishing against the new schema.",
  disconnect: "Paused. Patches can't read it until an admin resumes it.",
  reconnect: "Tested and resumed. Its revision is unchanged.",
  description: "Description updated.",
  audience: "Audience changed.",
  "block-guests": "Guests blocked. Patches that use this connection turn their guests away.",
  "allow-guests": "Guests allowed. Patches that use this connection admit their guests again.",
  delete: "Disconnected. Its credentials are gone and its name is free; its snapshots are kept."
} as const;
const isResult = Schema.is(Schema.Literals(Object.keys(results) as Array<keyof typeof results>));
type Result = keyof typeof results;
/** A completed action's notice, in its integration's words about this connection where it has them. */
const result = (
  page: IntegrationPage | undefined,
  key: Result,
  connection?: ConnectionStore.Connection
): View.Notice => {
  const own = page?.results?.[key];
  return {
    message:
      typeof own === "string"
        ? own
        : own !== undefined && connection !== undefined
          ? own(connection)
          : results[key]
  };
};

const forbidden: View.Notice = {
  message: "Only an admin can manage company connections.",
  code: "access_denied",
  status: 403
};

/** The index's filters from its query string. */
const filters = (query: URLSearchParams): View.Filters => {
  const view = query.get("view");
  return {
    q: (query.get("q") ?? "").trim().toLowerCase().slice(0, 100),
    source: query.get("source") || undefined,
    view: view === "attention" || view === "paused" || view === "unused" ? view : "all"
  };
};

const row = (
  connection: PageConnection,
  usage: ReadonlyMap<string, ConnectionStore.Usage>,
  people: ReadonlyMap<string, string>,
  now: number
): View.Row => {
  const known = about(connection, people, now);
  return {
    id: connection.id,
    integration: integrationOf(connection),
    handle: connection.handle,
    description: connection.description,
    source: known.source,
    status: connection.status,
    ...(known.tag === undefined ? {} : { tag: known.tag }),
    ...(known.attention === undefined ? {} : { attention: known.attention }),
    ...(usage.get(connection.id) ?? ConnectionStore.unused)
  };
};

/**
 * A model role as the index lists it to the people its audience admits: its handle, description
 * and kind, Paused while it or its provider is, and never its provider or model. It has no page
 * here: an admin's row links to its row on the Models page, anyone else's to nothing.
 */
const roleRow = (
  role: ConnectionStore.ModelsConnection,
  usage: ReadonlyMap<string, ConnectionStore.Usage>,
  admin: boolean
): View.Row => {
  const kind = `${ProviderPage.kindLabel(role.role.kind)} role`;
  return {
    id: role.id,
    integration: ProviderPage.offer.integration,
    handle: role.handle,
    description: role.description,
    source: kind,
    status: ConnectionStore.serving(role) ? "connected" : "disconnected",
    ...(role.description === "" ? {} : { tag: kind }),
    elsewhere: admin ? View.modelsRolePath(role.id) : null,
    ...(usage.get(role.id) ?? ConnectionStore.unused)
  };
};
/** Each connection's row, a role's included, as `viewer` may see it. */
const rowsOf = (
  connections: ReadonlyArray<ConnectionStore.Connection>,
  usage: ReadonlyMap<string, ConnectionStore.Usage>,
  people: ReadonlyMap<string, string>,
  now: number,
  admin: boolean
) =>
  connections.map((connection) =>
    connection.integration === "models"
      ? roleRow(connection, usage, admin)
      : row(connection, usage, people, now)
  );

/** The word for replacing an integration's credentials, by its key: "Replace key". */
const rotateLabel = (integration: string) =>
  isPageIntegration(integration) ? pages[integration].actions.rotate : "Replace key";
const offersOf = (shown: ReadonlyArray<PageIntegration>) =>
  shown.map((integration) => pages[integration].offer);
/**
 * The catalogue's offers: Models last, only while the store reads Models, opening its own page,
 * where admins connect providers; members read it, as every offer, without Connect.
 */
const catalogueOffers = Effect.gen(function* () {
  const shown = offersOf(yield* offered);
  const models = (yield* ConnectionStore.ConnectionStore).integrations.includes("models");
  return models ? [...shown, ProviderPage.offer] : shown;
});

/**
 * A connection's latest calls with the names they show, for an admin: its Calls tab, and a model
 * role's calls on the Models page. A patch's calls are its content, shown only to an admin who
 * can open it now; calls from no patch, such as the admins' own and `patchy dev`'s, stay. A log
 * or its names that cannot be read leave the page working, saying so in the calls' place.
 */
export const recentCalls = Effect.fn("ConnectionPage.recentCalls")(function* (
  viewer: RequireSession.Viewer["Service"],
  connectionId: string,
  people: ReadonlyMap<string, string>,
  logged: string
) {
  return yield* Effect.gen(function* () {
    const store = yield* ConnectionStore.ConnectionStore;
    const list = yield* (yield* RuntimeLog.RuntimeLog).recent({
      companyId: viewer.company.id,
      connectionId,
      limit: View.RECENT_CALLS,
      patchIds: yield* (yield* PatchVisibility.PatchVisibility).openableIds(
        viewer.company.id,
        viewer.user.id
      )
    });
    const versions = yield* store.versions(
      viewer.company.id,
      list.flatMap((call) => (call.versionId === null ? [] : [call.versionId]))
    );
    // A patch's guests call as themselves, from outside the company's directory.
    const guests = yield* (yield* Users.Users).names(
      list.flatMap((call) =>
        call.effectivePrincipal === "patch" || people.has(call.effectivePrincipal)
          ? []
          : [call.effectivePrincipal]
      )
    );
    return {
      list,
      names: { people: new Map([...people, ...guests]), versions },
      logged
    };
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        list: "unavailable" as const,
        names: { people, versions: new Map() },
        logged
      })
    )
  );
});

/**
 * The company's people by id, and its active admins' names for the line that tells members whom
 * to ask. A directory that can't be read leaves the pages and their actions working, without names.
 */
export const directory = Effect.fn("ConnectionPage.directory")(function* (
  viewer: RequireSession.Viewer["Service"]
) {
  return yield* (yield* Users.Users).list(viewer.company.id).pipe(
    Effect.map((users) => ({
      people: new Map(users.map((user) => [user.id, user.name])) as ReadonlyMap<string, string>,
      admins: users
        .filter((user) => user.role === "admin" && user.deactivatedAt === null)
        .map((user) => user.name)
        .sort((a, b) => a.localeCompare(b)) as ReadonlyArray<string>
    })),
    Effect.catchTags({ SqlError: () => Effect.succeed(null) })
  );
});

const index = Effect.fn("ConnectionPage.index")(function* (
  viewer: RequireSession.Viewer["Service"],
  query: URLSearchParams,
  notice?: View.Notice
) {
  const store = yield* ConnectionStore.ConnectionStore;
  const admin = viewer.role === "admin";
  // Admins see every connection and every patch using it; members, what they can build with and
  // the patches they can open. A model role is one of them; its provider never is.
  const reader = admin ? undefined : viewer.user.id;
  const connections = yield* store.list(viewer.company.id, reader);
  const usage = yield* store.usage(viewer.company.id, reader);
  const now = yield* Clock.currentTimeMillis;
  // Members can see connection status, but must never read the call log. An admin's last call is
  // the newest the Calls tab would show them.
  const lastCalls: View.LastCalls | undefined = admin
    ? yield* Effect.gen(function* () {
        const latest = yield* (yield* RuntimeLog.RuntimeLog).latest({
          companyId: viewer.company.id,
          connectionIds: connections.map((connection) => connection.id),
          patchIds: yield* (yield* PatchVisibility.PatchVisibility).openableIds(
            viewer.company.id,
            viewer.user.id
          )
        });
        return new Map([...latest].map(([id, at]) => [id, at.toISOString()] as const));
      }).pipe(Effect.catchTags({ SqlError: () => Effect.succeed("unavailable" as const) }))
    : undefined;
  const known = yield* directory(viewer);
  const people = known?.people ?? new Map<string, string>();
  return {
    title: "Integrations",
    ...View.renderIndex({
      admin,
      admins: known?.admins ?? [],
      rows: rowsOf(connections, usage, people, now, admin),
      lastCalls,
      offers: yield* catalogueOffers,
      rotate: rotateLabel,
      filters: filters(query),
      now,
      notice
    }),
    status: notice?.status
  } satisfies Page;
});

const catalogue = Effect.fn("ConnectionPage.catalogue")(function* (
  viewer: RequireSession.Viewer["Service"]
) {
  // Members count only the connections they can build with, as on Integrations itself.
  const admin = viewer.role === "admin";
  const connections = yield* (yield* ConnectionStore.ConnectionStore).list(
    viewer.company.id,
    admin ? undefined : viewer.user.id
  );
  const now = yield* Clock.currentTimeMillis;
  const admins = admin ? [] : ((yield* directory(viewer))?.admins ?? []);
  return {
    title: "Connect an integration",
    ...View.renderCatalogue({
      admin,
      admins,
      // Its counts say connected, so a role stopped by its own pause or its provider's isn't one.
      rows: rowsOf(connections, new Map(), new Map(), now, admin).filter(
        (row) => row.integration.key !== "models" || row.status === "connected"
      ),
      offers: yield* catalogueOffers
    })
  } satisfies Page;
});

/**
 * An integration's connect form. Cancel returns to where it was chosen: Integrations itself while
 * the company has no connections, since that empty page lists the integrations; else the catalogue.
 */
/**
 * What the admin's sign-in to GitHub shows them, for `purpose` and the connection it's for: who
 * they are and what they administer where the App is installed, or that they haven't signed in.
 * A listing GitHub refuses leaves them signed in, with its refusal for the page to say.
 */
const githubSignIn = Effect.fn("ConnectionPage.githubSignIn")(function* (
  viewer: RequireSession.Viewer["Service"],
  purpose: GithubFlows.Purpose,
  connectionId: string | null
): Effect.fn.Return<
  { readonly signIn: GithubPage.SignIn; readonly problem?: View.Notice },
  GithubSource.NotOffered,
  GithubFlows.Flows | GithubSource.Source
> {
  const flows = yield* GithubFlows.Flows;
  const flow = yield* flows
    .current({ companyId: viewer.company.id, userId: viewer.user.id })
    .pipe(Effect.orElseSucceed(() => Option.none<GithubFlows.Flow>()));
  if (
    Option.isNone(flow) ||
    Option.isNone(flow.value.signedIn) ||
    flow.value.purpose !== purpose ||
    flow.value.connectionId !== connectionId
  )
    return { signIn: { kind: "signed-out" } satisfies GithubPage.SignIn as GithubPage.SignIn };
  const who = flow.value.signedIn.value;
  const installUrl = yield* (yield* GithubSource.Source).installUrl;
  return yield* flows.listing(who.token).pipe(
    Effect.map((listed) => ({
      signIn: {
        kind: "signed-in",
        login: who.login,
        listed,
        installUrl
      } satisfies GithubPage.SignIn as GithubPage.SignIn
    })),
    Effect.catch((error) =>
      Effect.succeed({
        signIn: {
          kind: "signed-in",
          login: who.login,
          listed: null,
          installUrl
        } satisfies GithubPage.SignIn as GithubPage.SignIn,
        problem: refusal(error)
      })
    )
  );
});

const connectForm = Effect.fn("ConnectionPage.connectForm")(function* (
  viewer: RequireSession.Viewer["Service"],
  integration: PageIntegration,
  given: Submitted = {},
  notice?: View.Notice,
  /** The boxes GitHub's form had ticked, which a refusal or a filter keeps. */
  chosen: ReadonlyArray<string> = []
) {
  const page = pages[integration];
  if (!(yield* offered).includes(integration))
    return yield* new ConnectionStore.ConnectionNotFound({
      companyId: viewer.company.id,
      lookup: { integration, handle: "" }
    });
  const submitted = given;
  // A role is a row on the index too, so with one the index isn't the empty catalogue.
  const connections = yield* (yield* ConnectionStore.ConnectionStore).list(viewer.company.id);
  const github =
    integration === "github" ? yield* githubSignIn(viewer, "connect", null) : undefined;
  const shown = notice ?? github?.problem;
  return {
    title: `Connect ${page.integration.label}`,
    ...ConnectFrame.render({
      integration: page.integration,
      spec:
        github === undefined
          ? page.connect
          : GithubPage.connectSpec({
              signIn: github.signIn,
              query: submitted.q ?? "",
              chosen
            }),
      submitted,
      ...(shown === undefined ? {} : { notice: shown }),
      back:
        connections.length === 0
          ? { label: "Integrations", href: View.indexPath }
          : { label: "Connect an integration", href: View.cataloguePath }
    }),
    status: shown?.status,
    ...(integration === "github" ? { formActions: [GithubSource.WEB_URL] } : {})
  } satisfies Page;
});

/**
 * One connection in the pages' words: its integration's facts, credentials and usage, who added
 * it, why it needs an admin, and the company's admins for the line that tells members whom to ask.
 */
const connectionView = Effect.fn("ConnectionPage.connectionView")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string
) {
  const store = yield* ConnectionStore.ConnectionStore;
  const connection = yield* pageConnection(viewer, id);
  // A member reads only the connections they can build with, and the patches they can open.
  const reader = viewer.role === "admin" ? undefined : viewer.user.id;
  if (reader !== undefined && !(yield* store.canUse(viewer.company.id, id, reader)))
    return yield* new ConnectionStore.ConnectionNotFound({
      companyId: viewer.company.id,
      lookup: { id }
    });
  const page = pages[connection.integration];
  const usage = (yield* store.usage(viewer.company.id, reader)).get(id) ?? ConnectionStore.unused;
  const audience = yield* store.audience(viewer.company.id, id);
  const teamNames = new Map((yield* teamsOf(viewer)).map((team) => [team.id, team.name]));
  const builders =
    audience.kind === "company"
      ? `People at ${viewer.company.name}`
      : audience.teamIds.flatMap((teamId) => teamNames.get(teamId) ?? []).join(", ");
  // Deactivated people keep their names: they still added connections and made calls. A
  // directory that cannot be read leaves the page and its actions working, without names.
  const known = yield* directory(viewer);
  const people = known?.people ?? new Map<string, string>();
  const now = yield* Clock.currentTimeMillis;
  const told = about(connection, people, now);
  // A Pidgeon connection's sends today, against its budget; a count that can't be read says so.
  const sends =
    connection.integration === "pidgeon"
      ? PidgeonPage.sendsToday(
          connection,
          yield* store
            .sends(viewer.company.id, id, DateTime.formatIsoDateUtc(DateTime.makeUnsafe(now)))
            .pipe(Effect.orElseSucceed(() => undefined)),
          yield* ContractLimits.get("pidgeon.sends.daily")
        )
      : [];
  return {
    connection,
    page,
    people,
    admins: known?.admins ?? [],
    view: {
      id: connection.id,
      integration: integrationOf(connection),
      handle: connection.handle,
      description: connection.description,
      status: connection.status,
      blockGuests: connection.blockGuests,
      builders,
      testedAt: connection.lastTestedAt,
      addedBy:
        known === null
          ? "Unknown"
          : (people.get(connection.createdBy) ?? "Someone no longer in the company"),
      facts: [...told.facts, ...sends],
      credential: told.credential,
      ...(told.target === undefined ? {} : { target: told.target }),
      ...(told.access === undefined ? {} : { access: told.access }),
      ...(told.attention === undefined ? {} : { attention: told.attention }),
      ...(told.tag === undefined ? {} : { tag: told.tag }),
      ...usage
    } satisfies View.Connection
  };
});
type Loaded = Effect.Success<ReturnType<typeof connectionView>>;

/** What a connection's page carries besides its tab and notice. */
interface Extra {
  /** A description a refused save typed, kept in Settings' field. */
  readonly description?: string | undefined;
  /** Settings opens with the description in focus, as its old Edit description address asks. */
  readonly focusDescription?: boolean;
  /** A dialog over Settings, and the status its refusal answers with. */
  readonly overlay?: string;
  readonly status?: number | undefined;
  /** The connection as `connectionView` already read it, so a dialog's page reads it once. */
  readonly loaded?: Loaded;
}

/**
 * A connection's page on `tab`, with a completed action's receipt or a refusal. Overview reads
 * what patches can read; Calls, for admins, reads the call log and its names.
 */
const connectionPage = Effect.fn("ConnectionPage.connectionPage")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string,
  tab: View.Tab,
  given?: View.Notice | Result,
  extra: Extra = {}
) {
  const store = yield* ConnectionStore.ConnectionStore;
  const admin = viewer.role === "admin";
  const { connection, page, people, admins, view } =
    extra.loaded ?? (yield* connectionView(viewer, id));
  const notice =
    typeof given === "string"
      ? result(page, given, connection)
      : given === undefined
        ? undefined
        : atField(page, given, tab === "settings" ? ["description"] : []);
  const reads =
    tab === "overview"
      ? yield* store.snapshot(viewer.company.id, id, connection.metadataRevision).pipe(
          // These pages show no role, so no snapshot here is a role's.
          Effect.map((metadata) =>
            metadata.integration === "models"
              ? null
              : {
                  ...readsOf(metadata),
                  revision: connection.metadataRevision,
                  foundAt: connection.lastDiscoveredAt
                }
          ),
          Effect.catchTags({ ConnectionNotFound: () => Effect.succeed(null) })
        )
      : null;
  // Members can see safe connection metadata, but must never read the call log.
  const calls =
    admin && tab === "calls" ? yield* recentCalls(viewer, id, people, page.logged) : undefined;
  return {
    title: `${connection.integration}/${connection.handle}`,
    ...View.renderConnection({
      connection: view,
      tab,
      reads,
      actions: page.actions,
      calls,
      admin,
      admins,
      now: yield* Clock.currentTimeMillis,
      notice,
      ...(extra.description === undefined ? {} : { description: extra.description }),
      ...(extra.focusDescription === undefined ? {} : { focusDescription: extra.focusDescription })
    }),
    ...(extra.overlay === undefined ? {} : { overlay: extra.overlay }),
    status: extra.status ?? notice?.status
  } satisfies Page;
});

/** An action the connection's integration doesn't offer, such as moving a Pidgeon address. */
const notOffered: View.Notice = {
  message: "This connection doesn't offer that.",
  code: "not_found",
  status: 404
};

/** Why a connection that something declares isn't disconnected: which patches, and what to do. */
const inUse = (usage: ConnectionStore.Usage): View.Notice => ({
  message: View.declaredBy(usage),
  code: "connection_in_use",
  status: 409
});

/**
 * A change that needs its own form or a second look, as a dialog over the connection's Settings:
 * Replace key, Change project or Point elsewhere, Change access, Who can build with it, Pause and
 * Disconnect. Edit description's old address opens Settings with its field in focus.
 */
/**
 * What pausing or disconnecting does, in the integration's words. Disconnecting a Pidgeon
 * connection also says when emails it sent may still leave without Patchy, as a member approves
 * them; a count that can't be read leaves that out.
 */
const consequencesOf = Effect.fn("ConnectionPage.consequencesOf")(function* (
  consequences: NonNullable<IntegrationPage["consequences"]>,
  connection: ConnectionStore.Connection,
  action: View.Confirmation
) {
  if (
    action !== "delete" ||
    connection.integration !== "pidgeon" ||
    consequences.delete === undefined
  )
    return consequences;
  const count = yield* (yield* ConnectionStore.ConnectionStore)
    .unsettledSends(connection.companyId, connection.id)
    .pipe(Effect.orElseSucceed(() => 0));
  const more = PidgeonPage.unsettled(count);
  return more === undefined
    ? consequences
    : { ...consequences, delete: `${consequences.delete} ${more}` };
});

const confirmationPage = Effect.fn("ConnectionPage.confirmationPage")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string,
  action: View.Confirmation,
  form: {
    readonly description?: string | undefined;
    readonly submitted?: Submitted;
    readonly notice?: View.Notice;
    /** The audience a refused or warned save asked for, drawn again as it was. */
    readonly audience?: AudienceChoice;
    /** The live patches that save would cut off, to submit again past. */
    readonly cutOff?: ReadonlyArray<string>;
    /** A replacement that would lose access, drawn as Replace anyway to submit again past. */
    readonly loss?: ConnectionStore.ConnectionLosesReach;
  } = {}
) {
  if (action === "description")
    return yield* connectionPage(viewer, id, "settings", form.notice, {
      description: form.description,
      focusDescription: true
    });
  const loaded = yield* connectionView(viewer, id);
  const { connection, page, view } = loaded;
  // Disconnect is offered only while nothing declares the connection; a stale link says why.
  if (action === "delete" && view.declared)
    return yield* connectionPage(viewer, id, "settings", inUse(view), { loaded });
  if (action === "audience") {
    const teams = yield* teamsOf(viewer);
    const chosen =
      form.audience ??
      (yield* (yield* ConnectionStore.ConnectionStore)
        .audience(viewer.company.id, id)
        .pipe(
          Effect.map((current): AudienceChoice =>
            current.kind === "company"
              ? { kind: "company", teamIds: [] }
              : { kind: "teams", teamIds: current.teamIds }
          )
        ));
    const error = form.notice?.code === "invalid_connection_audience" ? form.notice : undefined;
    const overlay = View.renderDialog({
      connection: view,
      action,
      actions: page.actions,
      form: {
        title: "Who can build with it",
        fields: `${View.audienceFields({
          company: viewer.company.name,
          teams,
          chosen,
          hideLegend: true,
          ...(error === undefined ? {} : { error: error.message })
        })}${form.cutOff === undefined ? "" : '<input type="hidden" name="acknowledged" value="1">'}`,
        submit: form.cutOff === undefined ? "Save" : "Save anyway",
        ...(form.cutOff === undefined ? {} : { warning: View.cutOffWarning(form.cutOff) })
      },
      ...(form.notice === undefined || error !== undefined ? {} : { notice: form.notice })
    });
    return yield* connectionPage(viewer, id, "settings", undefined, {
      overlay,
      loaded,
      status: form.notice?.status
    });
  }
  const credentials: CredentialsPage | undefined =
    connection.integration === "github" && (action === "rotate" || action === "access")
      ? (action === "rotate" ? GithubPage.reconnectDialog : GithubPage.repositoriesDialog)(
          connection,
          (yield* githubSignIn(viewer, action === "rotate" ? "reconnect" : "add", connection.id))
            .signIn
        )
      : action === "rotate" || action === "retarget" || action === "access"
        ? page[action]
        : undefined;
  if (
    (action === "rotate" || action === "retarget" || action === "access") &&
    credentials === undefined
  )
    return yield* connectionPage(viewer, id, "settings", notOffered, { loaded });
  const name = `${view.integration.key}/${view.handle}`;
  const notice =
    form.notice === undefined ? undefined : atField(page, form.notice, credentials?.shows ?? []);
  const overlay = View.renderDialog({
    connection: view,
    action,
    actions: page.actions,
    ...(form.loss !== undefined
      ? { loss: { refused: form.loss, credential: page.credentialNoun ?? "credentials" } }
      : credentials === undefined
        ? {}
        : {
            form: {
              title: credentials.title(name),
              consequence:
                typeof credentials.consequence === "string"
                  ? credentials.consequence
                  : credentials.consequence(connection),
              fields: credentials.fields(
                form.submitted ?? credentials.initial?.(connection) ?? {},
                notice
              ),
              ...(credentials.submit === undefined ? {} : { submit: credentials.submit }),
              ...(credentials.outside === undefined ? {} : { outside: credentials.outside })
            }
          }),
    ...(page.consequences === undefined
      ? {}
      : { consequences: yield* consequencesOf(page.consequences, connection, action) }),
    ...(() => {
      const removal = page.removal?.(connection);
      return removal === undefined ? {} : { removal };
    })(),
    ...(notice === undefined ? {} : { notice })
  });
  const page_ = yield* connectionPage(viewer, id, "settings", undefined, {
    overlay,
    status: notice?.status ?? form.loss?.status,
    loaded
  });
  // GitHub's Reconnect and Change repositories sign in there first.
  return connection.integration === "github"
    ? ({ ...page_, formActions: [GithubSource.WEB_URL] } satisfies Page)
    : page_;
});

/** Renders a page; Auth supplies a live viewer, and no query parameter selects authority. */
export const read = Effect.fn("ConnectionPage.read")(function* (
  viewer: RequireSession.Viewer["Service"],
  target: Target,
  query: URLSearchParams
) {
  const key = query.get("result");
  const done = key && isResult(key) ? key : undefined;
  const admin = viewer.role === "admin";
  switch (target.kind) {
    case "index": {
      // A disconnected connection's integration may have its own words for what that did.
      const named = query.get("integration");
      const page = named !== null && isPageIntegration(named) ? pages[named] : undefined;
      return yield* index(viewer, query, done && result(page, done));
    }
    case "catalogue":
      return yield* catalogue(viewer);
    case "connect":
      if (!isPageIntegration(target.integration))
        return yield* new ConnectionStore.ConnectionNotFound({
          companyId: viewer.company.id,
          lookup: { integration: target.integration, handle: "" }
        });
      if (!admin) return yield* index(viewer, new URLSearchParams(), forbidden);
      // GitHub's filter is a GET of the form: its text and the boxes it had ticked come back.
      return yield* connectForm(
        viewer,
        target.integration,
        {
          handle: query.get("handle") ?? "",
          description: query.get("description") ?? "",
          q: query.get("q") ?? ""
        },
        undefined,
        query.getAll("repository")
      );
    case "view":
      // Members read Overview; Calls and Settings refuse them on it.
      if (!admin && target.tab !== "overview")
        return yield* connectionPage(viewer, target.id, "overview", forbidden);
      return yield* connectionPage(viewer, target.id, target.tab, done);
    case "confirm":
      if (!admin) return yield* connectionPage(viewer, target.id, "overview", forbidden);
      // GitHub's Change repositories filter is a GET of its dialog: its text and ticks come back.
      return yield* confirmationPage(
        viewer,
        target.id,
        target.action,
        target.action === "access" && query.has("q")
          ? {
              submitted: {
                q: query.get("q") ?? "",
                keep: query.getAll("keep").join(","),
                repository: query.getAll("repository").join(",")
              }
            }
          : {}
      );
  }
});

const decodeConnect = Schema.decodeUnknownEffect(
  Schema.Struct({ handle: Schema.String, description: Schema.String })
);
const decodeDescription = Schema.decodeUnknownEffect(Schema.Struct({ description: Schema.String }));
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
/** The form's text fields; a page echoes only the ones that are not secret. */
export const submittedOf = (form: Readonly<Record<string, unknown>> | null): Submitted =>
  Object.fromEntries(
    Object.entries(form ?? {}).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : []
    )
  );

export const unreadable: View.Notice = {
  message: "The form could not be read. Submit it again.",
  code: "invalid_request",
  status: 400
};
export const incomplete: View.Notice = {
  message: "Complete the form and submit it again. Credentials are never redisplayed.",
  code: "invalid_request",
  status: 422
};
/** A store refusal as the page shows it. */
export const refusal = (error: ConnectionStore.ConnectionError): View.Notice => ({
  message: error.message,
  code: error.code,
  status: error.status
});

/**
 * Every form here. The longest is Postgres's: a connection string of up to 16,384 characters, up
 * to 9 bytes each once percent-encoded (147,456 bytes), beside a handle and a description.
 */
const MAX_FORM_BYTES = 262_144;

/**
 * The submitted form, a repeated field as its values in order, or null when it cannot be read or
 * is larger than `MAX_FORM_BYTES`.
 */
export const formBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.urlParamsBody.pipe(
    capBody(MAX_FORM_BYTES),
    Effect.map((params): Readonly<Record<string, string | ReadonlyArray<string>>> => {
      const fields = new Map<string, string | ReadonlyArray<string>>();
      for (const [key, value] of params) {
        if (typeof value !== "string") continue;
        const had = fields.get(key);
        fields.set(
          key,
          had === undefined ? value : [...(typeof had === "string" ? [had] : had), value]
        );
      }
      return Object.fromEntries(fields);
    }),
    Effect.catchTags({ HttpServerError: () => Effect.succeed(null) })
  );
});

/** What an audience form asked for, kept as it was so a refusal or warning can draw it again. */
export interface AudienceChoice {
  readonly kind: string | undefined;
  readonly teamIds: ReadonlyArray<string>;
}
export const audienceChoice = (
  form: Readonly<Record<string, string | ReadonlyArray<string>>> | null
): AudienceChoice => {
  const teamIds = form?.teamIds ?? [];
  return {
    kind: typeof form?.audience === "string" ? form.audience : undefined,
    teamIds: typeof teamIds === "string" ? [teamIds] : teamIds
  };
};

/** The company's teams, for the audience form and the page's words; none to someone gone. */
const teamsOf = Effect.fn("ConnectionPage.teamsOf")(function* (
  viewer: RequireSession.Viewer["Service"]
) {
  return yield* (yield* Teams.Teams)
    .list({ companyId: viewer.company.id, actorId: viewer.user.id })
    .pipe(Effect.catchTags({ RoleForbidden: () => Effect.succeed([]) }));
});

/** The store reports each change with its commit; a refusal or rollback reports nothing. */
const reporter = Effect.fn("ConnectionPage.reporter")(function* (
  viewer: RequireSession.Viewer["Service"],
  name: "connection.connected" | "connection.deleted"
) {
  const analytics = yield* Analytics.Analytics;
  return (connection: ConnectionStore.Connection) =>
    analytics.track({
      name,
      principalId: viewer.user.id,
      companyId: viewer.company.id,
      properties: { connectionId: connection.id, integration: connection.integration }
    });
});

/** A field's values, however many times the form sent it. */
export const valuesOf = (
  value: string | ReadonlyArray<string> | undefined
): ReadonlyArray<string> =>
  value === undefined ? [] : typeof value === "string" ? [value] : value;
/** The form as an integration reads it: GitHub's ticked boxes joined, since they repeat. */
const withTicks = (
  submitted: Submitted,
  form: Readonly<Record<string, string | ReadonlyArray<string>>> | null
): Submitted => ({
  ...submitted,
  keep: valuesOf(form?.keep).join(","),
  repository: valuesOf(form?.repository).join(",")
});

const connect = Effect.fn("ConnectionPage.connect")(function* (
  viewer: RequireSession.Viewer["Service"],
  integration: PageIntegration
) {
  const page = pages[integration];
  const form = yield* formBody;
  const submitted = submittedOf(form);
  const chosen = integration === "github" ? valuesOf(form?.repository) : [];
  // A refused connect keeps what was typed, except the credentials, and what GitHub's had ticked.
  const refused = (notice: View.Notice) =>
    connectForm(
      viewer,
      integration,
      submitted,
      atField(page, notice, ConnectFrame.shows(page.connect)),
      chosen
    );
  if (form === null) return yield* refused(unreadable);
  return yield* Effect.gen(function* () {
    const fields = yield* decodeConnect(form);
    const credentials = page.credentials(
      integration === "github" ? withTicks(submitted, form) : submitted
    );
    if (!Redacted.isRedacted(credentials)) return yield* refused(credentials);
    const connection = yield* (yield* ConnectionStore.ConnectionStore).connect(
      {
        integration,
        companyId: viewer.company.id,
        userId: viewer.user.id,
        handle: fields.handle,
        description: fields.description,
        credentials
      },
      yield* reporter(viewer, "connection.connected")
    );
    return {
      title: "Integrations",
      body: "",
      redirect: `${View.connectionPath(connection.id)}?result=connect`
    } satisfies Page;
  }).pipe(
    Effect.catch((error) => refused(error._tag === "SchemaError" ? incomplete : refusal(error)))
  );
});

const act = Effect.fn("ConnectionPage.act")(function* (
  viewer: RequireSession.Viewer["Service"],
  id: string,
  kind: Exclude<Change["kind"], "connect">
) {
  const form = yield* formBody;
  const submitted = submittedOf(form);
  const chosen = audienceChoice(form);
  /** The page the change came from, with its refusal and a typed description kept. */
  const refused = (notice: View.Notice) =>
    Effect.gen(function* () {
      switch (kind) {
        case "rotate":
        case "retarget":
        case "access":
          // GitHub's ticked boxes repeat, so they're kept joined, as its dialog reads them.
          return yield* confirmationPage(viewer, id, kind, {
            submitted: form === null ? submitted : withTicks(submitted, form),
            notice
          });
        case "audience":
          return yield* confirmationPage(viewer, id, kind, { audience: chosen, notice });
        case "description":
          return yield* connectionPage(viewer, id, "settings", notice, {
            description: text(form?.description)
          });
        // A failed Pause or Disconnect draws its dialog again, to try again from; one something
        // declares can't be disconnected at all, so Settings says which.
        case "delete": {
          if (notice.code !== "connection_in_use")
            return yield* confirmationPage(viewer, id, kind, { notice });
          const loaded = yield* connectionView(viewer, id);
          return yield* connectionPage(viewer, id, "settings", inUse(loaded.view), { loaded });
        }
        case "disconnect":
          return yield* confirmationPage(viewer, id, kind, { notice });
        case "block-guests":
        case "allow-guests":
          return yield* connectionPage(viewer, id, "settings", notice);
        default: {
          // A refusal that new credentials fix offers the integration's way to replace them.
          const loaded = yield* connectionView(viewer, id);
          const label =
            notice.code === undefined
              ? undefined
              : loaded.page.credentialNextSteps?.get(notice.code);
          const next =
            label === undefined
              ? {}
              : {
                  next: { href: View.connectionPath(id, "rotate"), label }
                };
          return yield* connectionPage(viewer, id, "overview", { ...notice, ...next }, { loaded });
        }
      }
    });
  if (form === null) return yield* refused(unreadable);
  return yield* Effect.gen(function* () {
    const store = yield* ConnectionStore.ConnectionStore;
    const input = { companyId: viewer.company.id, userId: viewer.user.id, id };
    let integration: Integration | undefined;
    // The store's lifecycle verbs find no role, but it would change a role's settings. With Models
    // on, these pages refuse a role first, since they show none; off, the store finds no role, so
    // nothing more is read.
    if (
      (kind === "audience" ||
        kind === "description" ||
        kind === "block-guests" ||
        kind === "allow-guests") &&
      store.integrations.includes("models")
    )
      yield* pageConnection(viewer, id);
    if (kind === "rotate" || kind === "retarget" || kind === "access") {
      const current = yield* pageConnection(viewer, id);
      if (kind === "rotate" && form.confirmation !== undefined) {
        if (typeof form.confirmation !== "string")
          return yield* new ConnectionStore.InvalidReplacementConfirmation({});
        yield* store.rotate({ ...input, confirmation: form.confirmation });
        return {
          title: "Integrations",
          body: "",
          redirect: `${View.connectionPath(id)}?result=rotate-confirmed`
        } satisfies Page;
      }
      // Replacing credentials keeps where they point; pointing elsewhere names it anew.
      const credentials = pages[current.integration].credentials(
        current.integration === "github" ? withTicks(submitted, form) : submitted,
        kind === "retarget" ? undefined : current
      );
      if (!Redacted.isRedacted(credentials)) return yield* refused(credentials);
      if (kind === "retarget") yield* store.retarget({ ...input, credentials });
      else yield* store.rotate({ ...input, credentials });
    } else if (kind === "audience") {
      const audience: ConnectionStore.Audience | undefined =
        chosen.kind === "company"
          ? { kind: "company" }
          : chosen.kind === "teams" && chosen.teamIds.length > 0
            ? { kind: "teams", teamIds: chosen.teamIds }
            : undefined;
      if (audience === undefined) return yield* new ConnectionStore.InvalidConnectionAudience({});
      // Narrowing that cuts off live patches says which, as Pause does, and saves once asked again.
      const cutOff = yield* store
        .setAudience({ ...input, audience, acknowledged: form.acknowledged === "1" })
        .pipe(
          Effect.as(undefined),
          Effect.catchTags({ ConnectionCutsOff: (refused) => Effect.succeed(refused.patches) })
        );
      if (cutOff !== undefined)
        return yield* confirmationPage(viewer, id, kind, { audience: chosen, cutOff });
    } else if (kind === "description") {
      const fields = yield* decodeDescription(form);
      yield* store.describe({ ...input, description: fields.description });
    } else if (kind === "block-guests" || kind === "allow-guests") {
      yield* store.blockGuests({ ...input, block: kind === "block-guests" });
    } else if (kind === "delete") {
      const deleted = yield* store.delete(input, yield* reporter(viewer, "connection.deleted"));
      integration = deleted.connection.integration;
    } else {
      yield* store[kind](input);
    }
    const done = `?result=${kind}${kind === "delete" && integration !== undefined ? `&integration=${integration}` : ""}`;
    // A change made in Settings lands back on Settings; Test, Refresh and Resume on Overview.
    const settled =
      kind === "delete"
        ? View.indexPath
        : kind === "test" || kind === "refresh" || kind === "reconnect"
          ? View.connectionPath(id)
          : View.connectionPath(id, "settings");
    return { title: "Integrations", body: "", redirect: `${settled}${done}` } satisfies Page;
  }).pipe(
    Effect.catch((error) =>
      error._tag === "ConnectionLosesReach"
        ? confirmationPage(viewer, id, "rotate", { loss: error })
        : refused(
            error._tag === "SchemaError"
              ? incomplete
              : error._tag === "ConnectionRetargetRequired"
                ? // Credentials for another target belong to pointing elsewhere; say so where refused.
                  {
                    ...refusal(error),
                    next: {
                      href: View.connectionPath(id, "retarget"),
                      label: "Point it elsewhere instead"
                    }
                  }
                : error._tag === "SqlError"
                  ? {
                      message: "Company service unavailable.",
                      code: "source_unavailable",
                      status: 503
                    }
                  : refusal(error)
          )
    )
  );
});

/** Runs an admin's change; a refusal re-renders the page it came from. */
export const submit = Effect.fn("ConnectionPage.submit")(function* (
  viewer: RequireSession.Viewer["Service"],
  change: Change
) {
  // Refused before the body is read: a member's form never reaches the store.
  if (change.kind === "connect") {
    // An integration these pages don't connect isn't found, for anyone, as reading it answers.
    if (!isPageIntegration(change.integration))
      return yield* new ConnectionStore.ConnectionNotFound({
        companyId: viewer.company.id,
        lookup: { integration: change.integration, handle: "" }
      });
    if (viewer.role !== "admin") return yield* index(viewer, new URLSearchParams(), forbidden);
    return yield* connect(viewer, change.integration);
  }
  if (viewer.role !== "admin")
    return yield* connectionPage(viewer, change.id, "overview", forbidden);
  return yield* act(viewer, change.id, change.kind);
});

// ---------- GitHub's sign-in ----------

const githubPurposes: ReadonlyArray<GithubFlows.Purpose> = ["connect", "add", "reconnect"];
const isPurpose = (value: string | null): value is GithubFlows.Purpose =>
  githubPurposes.some((purpose) => purpose === value);
/** Where GitHub sends the browser back: this instance's own callback. */
const callbackUrl = Effect.map(Session.Session, (session) =>
  new URL(GithubPage.callbackPath, session.publicBaseUrl).toString()
);
/** Where a GitHub sign-in that came back lands: the page it was for. */
const githubReturn = (purpose: GithubFlows.Purpose, connectionId: string | null) =>
  purpose === "connect" || connectionId === null
    ? GithubPage.connectPath
    : View.connectionPath(connectionId, purpose === "add" ? "access" : "rotate");

/**
 * Continue with GitHub, from the connect page or a connection's Change repositories or Reconnect:
 * the admin's new flow record, then GitHub's authorization page. An Add or Reconnect names a
 * GitHub connection of the admin's company.
 */
export const githubStart = Effect.fn("ConnectionPage.githubStart")(function* (
  viewer: RequireSession.Viewer["Service"],
  query: URLSearchParams
) {
  if (viewer.role !== "admin") return yield* index(viewer, new URLSearchParams(), forbidden);
  const purpose = query.get("purpose");
  if (!isPurpose(purpose))
    return yield* new ConnectionStore.ConnectionNotFound({
      companyId: viewer.company.id,
      lookup: { integration: "github", handle: "" }
    });
  const connectionId = purpose === "connect" ? null : (query.get("connection") ?? "");
  if (connectionId !== null) {
    const connection = yield* (yield* ConnectionStore.ConnectionStore).get(
      viewer.company.id,
      connectionId
    );
    if (connection.integration !== "github")
      return yield* new ConnectionStore.ConnectionNotFound({
        companyId: viewer.company.id,
        lookup: { id: connectionId }
      });
  }
  return yield* (yield* GithubFlows.Flows)
    .start({
      companyId: viewer.company.id,
      userId: viewer.user.id,
      purpose,
      connectionId,
      redirectUri: yield* callbackUrl,
      selectAccount: query.get("account") === "choose"
    })
    .pipe(
      Effect.map((url): Page => ({ title: "GitHub", body: "", redirect: url })),
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (connectionId === null)
            return yield* connectForm(viewer, "github", {}, refusal(error));
          return yield* connectionPage(viewer, connectionId, "settings", refusal(error));
        })
      )
    );
});

/**
 * GitHub's return from signing in: the flow's nonce consumed, only for the admin and company
 * that started it, the code exchanged and who they are read; then the page it was for. A refusal
 * shows on the connect page, which offers Continue with GitHub again.
 */
export const githubCallback = Effect.fn("ConnectionPage.githubCallback")(function* (
  viewer: RequireSession.Viewer["Service"],
  query: URLSearchParams
) {
  if (viewer.role !== "admin") return yield* index(viewer, new URLSearchParams(), forbidden);
  // Someone who declined on GitHub comes back with an error and no code.
  if (query.get("error") !== null)
    return yield* connectForm(viewer, "github", {}, refusal(new GithubSource.SignInFailed({})));
  return yield* (yield* GithubFlows.Flows)
    .callback({
      companyId: viewer.company.id,
      userId: viewer.user.id,
      code: query.get("code") ?? "",
      state: query.get("state") ?? "",
      redirectUri: yield* callbackUrl
    })
    .pipe(
      Effect.map((done): Page => ({
        title: "GitHub",
        body: "",
        redirect: githubReturn(done.purpose, done.connectionId)
      })),
      Effect.catch((error) => connectForm(viewer, "github", {}, refusal(error)))
    );
});

/**
 * The App's setup URL, where GitHub sends someone after installing it or changing its
 * repositories. It proves nothing and may carry no `state` (shown): an admin with a live sign-in
 * goes through GitHub again, which answers at once for someone who already authorized, and then
 * sees what they can tick now. Anyone else lands on Integrations.
 */
export const githubSetup = Effect.fn("ConnectionPage.githubSetup")(function* (
  viewer: RequireSession.Viewer["Service"]
) {
  if (viewer.role !== "admin")
    return { title: "Integrations", body: "", redirect: View.indexPath } satisfies Page;
  const url = yield* (yield* GithubFlows.Flows)
    .restart({
      companyId: viewer.company.id,
      userId: viewer.user.id,
      redirectUri: yield* callbackUrl
    })
    .pipe(Effect.orElseSucceed(() => Option.none<string>()));
  return {
    title: "Integrations",
    body: "",
    redirect: Option.getOrElse(url, () => View.indexPath)
  } satisfies Page;
});
