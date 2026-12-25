/**
 * Server-side business moments. Serving a page is not a business analytics event;
 * visits remain database counts. The one exception is `patch.first_opened`, a
 * colleague's first open of someone's patch, because activation is counted in it.
 * Wide events report runtime work, including viewer ids and handler names, through
 * the same PostHog client.
 * Neither event family carries page content, filenames, source addresses or URLs.
 * A reporting failure never fails the caller's request.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PostHogClient from "./PostHogClient.js";

/** What an event property may hold. Ids, sizes, counts, and states — nothing else. */
export type AnalyticsPropertyValue = string | number | boolean | null | ReadonlyArray<string>;

/**
 * Holds every catalogue entry to property values an event may carry. Entries are
 * type aliases, not interfaces: an interface has no index signature to check.
 */
type Catalogue<T extends { readonly [Name in keyof T]: Record<string, AnalyticsPropertyValue> }> =
  T;

/** The patch an event is about and who owned it at that moment. */
type PatchSubject = {
  readonly patchId: string;
  readonly ownerUserId: string;
};

/** A lifecycle change someone made to a patch. */
type PatchChange = PatchSubject & {
  /** The actor used a company admin's rights, which the portal grants admins and the CLI never does. */
  readonly byAdmin: boolean;
};

/**
 * The release and coding agent of the `patchy` CLI behind the current request,
 * each only once its `Patchy-Cli` header parsed. Empty for a browser, an older
 * CLI or a header that did not parse.
 */
export type Cli = {
  readonly cliVersion?: string;
  readonly agent?: string;
};

/** Provided by the request event, which parses the header; emitters spread it into properties. */
export const CurrentCli = Context.Reference<Cli>("@patchy/analytics/Analytics/CurrentCli", {
  defaultValue: () => ({})
});

/** What a publish reports about the version it recorded. */
type Publication = PatchSubject & {
  readonly machineTokenId: string;
  readonly versionNumber: number;
  readonly scope: string;
  readonly tier: number;
  readonly htmlBytes: number;
  readonly serverBytes: number;
  /** The repo snapshot kept with the version, both 0 when it has none. */
  readonly repoFiles: number;
  readonly repoBytes: number;
  /** The SDK entry points the patch imports, only those in `@patchy/api`'s `SDK_ENTRY_POINTS`. */
  readonly sdkImports: ReadonlyArray<string>;
  readonly tables: ReadonlyArray<string>;
  readonly stores: ReadonlyArray<string>;
  /** `kind:alias`, one per declared integration. */
  readonly integrations: ReadonlyArray<string>;
  readonly queryHandlers: number;
  readonly mutationHandlers: number;
  readonly actionHandlers: number;
};

/** A user's role in their company, as Companies defines it. */
type Role = "admin" | "member";

/** An invitation's email delivery. */
type Delivery = {
  readonly inviteId: string;
  /** False when the email did not go out; the invitation stays pending either way. */
  readonly emailed: boolean;
};

/** The connection an event is about and what it connects to, such as `postgres`. */
type ConnectionSubject = {
  readonly connectionId: string;
  readonly integration: string;
};

/**
 * A request or feedback, and the surface and agent that sent it or linked it: the dashboard
 * names no agent. Never its text, its reason or a link's reason.
 */
type Submission = {
  readonly submissionId: string;
  readonly surface: "cli" | "mcp" | "dashboard";
  readonly agent: string | null;
};

/**
 * Every business event, named for what happened, with the properties it carries
 * beyond `companyId`. Each entry says when it fires and who its principal is.
 * Runtime work is reported separately by WideEvents.
 */
export type AnalyticsCatalogue = Catalogue<{
  /** A device login's poll minted a machine token. Principal: the user who signed in. */
  readonly "token.minted": Cli & {
    readonly tokenId: string;
    /** The login replaced one of the user's earlier machine tokens. */
    readonly replaced: boolean;
    /** The setup the login was started from, when its line carried one. */
    readonly setupId?: string;
  };

  /**
   * The Final step panel made a person a setup line. `setupId` ties the setup's events
   * together; it is not the line's value. Principal: the person.
   */
  readonly "setup.line_shown": { readonly setupId: string };

  /** An agent first fetched a setup line's llms.txt. Principal: the line's person. */
  readonly "setup.picked_up": { readonly setupId: string };

  /** A publish created a patch and its first version. Principal: the publisher. */
  readonly "patch.created": Publication & Cli;

  /** A publish added a version to an existing patch. Principal: the publisher. */
  readonly "patch.updated": Publication & Cli;

  /** A patch entered its recovery window. Principal: the user who deleted it. */
  readonly "patch.deleted": PatchChange;

  /** The deletion sweep removed a patch whose recovery window ended. Principal: the instance. */
  readonly "patch.purged": PatchSubject & {
    readonly versionsRemoved: number;
  };

  /** A live patch's audience changed. Principal: the user who shared it. */
  readonly "patch.shared": PatchChange & {
    readonly scope: string;
    readonly previousScope: string;
  };

  /** A live patch was taken out of service. Principal: the user who retired it. */
  readonly "patch.retired": PatchChange;

  /** A retired or deleted patch went back into service. Principal: the user who restored it. */
  readonly "patch.restored": PatchChange & {
    /** The state the restore brought it back from; a retired patch later deleted is `deleted`. */
    readonly from: "retired" | "deleted";
  };

  /** A live patch now serves an earlier version. Principal: the user who rolled it back. */
  readonly "patch.rolled_back": PatchChange & {
    /** The version now current. */
    readonly versionNumber: number;
    /** The version current before, absent only for a patch that never had one. */
    readonly fromVersionNumber: number | null;
  };

  /**
   * A member opened a colleague's patch at its address for the first time, once that open
   * was recorded for their own Home. Principal: the member who opened it. The owner's own
   * opens report nothing, and neither do public patches, which record no member's opens.
   * It is the only business event serving reports: activation counts a person's patches,
   * welcome page aside, that someone else first opened within 7 days of `user.joined`.
   */
  readonly "patch.first_opened": PatchSubject & {
    /** The current version's tier, which the open was recorded against. */
    readonly tier: number;
    /** It is the owner's welcome page, by `@patchy/core`'s `isWelcomePage`. */
    readonly welcomePage: boolean;
  };

  /**
   * An admin gave a patch a new owner, who is `ownerUserId`. Principal: the admin.
   * Only admins reassign, so it carries no `byAdmin`.
   */
  readonly "patch.reassigned": PatchSubject & {
    readonly fromUserId: string;
  };

  /** A person created a company as its first admin. Principal: that new user. */
  readonly "company.created": Record<string, never>;

  /**
   * A person became a user, by creating a company or accepting an invitation.
   * Principal: that new user.
   */
  readonly "user.joined":
    | { readonly via: "create"; readonly role: Role }
    | { readonly via: "invite"; readonly role: Role; readonly inviteId: string };

  /**
   * Someone opened the demo link and was sent to Clerk to sign in as its account. Principal: that
   * account, reported only once it has a company.
   */
  readonly "demo_link.opened": Record<string, never>;

  /** An admin invited an email address. Principal: that admin. */
  readonly "invite.sent": Delivery & { readonly role: Role };

  /** An admin resent a pending invitation. Principal: that admin. */
  readonly "invite.resent": Delivery;

  /** An admin revoked a pending invitation. Principal: that admin. */
  readonly "invite.revoked": { readonly inviteId: string };

  /** An admin changed a user's role. Principal: that admin. */
  readonly "user.role_changed": { readonly userId: string; readonly role: Role };

  /** An admin deactivated a user. Principal: that admin. */
  readonly "user.deactivated": { readonly userId: string };

  /** An admin reactivated a user. Principal: that admin. */
  readonly "user.reactivated": { readonly userId: string };

  /** An admin published the company's next look revision and made it current. Principal: that admin. */
  readonly "look.published": Cli & {
    readonly revision: number;
    /** The revision current before, or null when the company had no look. */
    readonly fromRevision: number | null;
    /** The revision's files together, embedded fonts included. */
    readonly bytes: number;
    readonly logo: boolean;
  };

  /**
   * An admin made an earlier look revision current, or left the company with no look (null).
   * Principal: that admin.
   */
  readonly "look.restored": Cli & {
    readonly revision: number | null;
    readonly fromRevision: number | null;
  };

  /** An admin turned the company's agent access on or off. Principal: that admin. */
  readonly "agent_access.changed": { readonly on: boolean };

  /** An admin turned the Company Brain on or off. Principal: that admin. */
  readonly "brain.changed": { readonly on: boolean };

  /** An admin connected an integration to the company. Principal: that admin. */
  readonly "connection.connected": ConnectionSubject;

  /** An admin deleted a connection. Principal: that admin. */
  readonly "connection.deleted": ConnectionSubject;

  /**
   * An admin changed a Models record, a model provider or a role, on the Models page, reported
   * with its commit. Principal: that admin.
   */
  readonly "models.changed": {
    readonly recordId: string;
    /** The provider's integration, such as `openai`, or `models` for a role. */
    readonly integration: string;
    /**
     * `edited` is a role's Edit that kept its mapping: its description, audience or guests.
     * `readdressed` is an OpenAI-compatible provider moved to another address, with a key for it.
     */
    readonly change:
      | "connected"
      | "created"
      | "paused"
      | "resumed"
      | "deleted"
      | "key_replaced"
      | "readdressed"
      | "remapped"
      | "edited";
    /** The live patches whose next call the change reaches, by name. */
    readonly affected: ReadonlyArray<string>;
  };

  /** A person, or their agent, filed a request. Principal: that person. */
  readonly "request.sent": Submission & {
    /** The similar requests filing it returned, at most 3. */
    readonly matches: number;
  };

  /**
   * A person, or their agent, linked their request to the same need: a request of their
   * company's or a general request. Principal: that person.
   */
  readonly "request.linked": Submission & {
    readonly targetId: string;
    readonly target: "request" | "general";
  };

  /** A person, or their agent, sent feedback. Principal: that person. */
  readonly "feedback.sent": Submission;
}>;

export type AnalyticsEventName = keyof AnalyticsCatalogue;

/** One business event; its `name` decides the properties it carries. */
export type AnalyticsEvent = {
  readonly [Name in AnalyticsEventName]: {
    readonly name: Name;
    /**
     * The principal the event belongs to, or `null` for the events no principal
     * performed. A deletion sweep acts for the instance, not for anyone.
     */
    readonly principalId: string | null;
    /** The company the moment happened in. Every business moment has one. */
    readonly companyId: string;
    readonly properties: AnalyticsCatalogue[Name];
  };
}[AnalyticsEventName];

/** The principal used for business events no user performed, such as a sweep. */
export const INSTANCE_DISTINCT_ID = "patchy-instance";

export class Analytics extends Context.Service<
  Analytics,
  {
    /** Reports one event. Never fails: a backend failure is logged and dropped. */
    readonly track: (event: AnalyticsEvent) => Effect.Effect<void>;
  }
>()("@patchy/analytics/Analytics") {}

/** The shared PostHog client owns its one bounded shutdown flush. */
export const make = Effect.gen(function* () {
  const client = yield* PostHogClient.PostHogClient;

  const track = Effect.fn("Analytics.track")((event: AnalyticsEvent) =>
    client
      .capture({
        distinctId: event.principalId ?? INSTANCE_DISTINCT_ID,
        event: event.name,
        properties: { ...event.properties, companyId: event.companyId }
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Analytics capture failed.", cause).pipe(
            Effect.annotateLogs({ event: event.name })
          )
        )
      )
  );

  return Analytics.of({ track });
});

/** Reports through PostHog; needs a `PostHogClient`. */
export const layerPostHog = Layer.effect(Analytics, make);

/** Accepts every event and reports none. */
export const layerNoop = Layer.succeed(Analytics, Analytics.of({ track: () => Effect.void }));

/** PostHog reporting is optional; the shared client owns that configuration. */
export const layer = layerPostHog.pipe(Layer.provide(PostHogClient.layer));
