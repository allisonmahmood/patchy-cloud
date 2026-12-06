/**
 * A self-hosted instance's invite page, `/invite`, where someone an admin invited by link
 * (`InviteLinks`) makes their account and joins the company with the role they were invited as.
 * Only the self-hosted entrypoint loads it, beside first-run setup and the sign-in whose pages it
 * adds to (`SetupPage.ts`), and with it the invite links People makes.
 *
 * - The link carries its token in the query. Opening it exchanges the token at once for a ticket
 *   cookie, sent only to `/invite`, for half an hour, and answers 303 to `/invite` with no query:
 *   the page, its assets and the form's POST never carry the token in a URL, a `Referer` or the
 *   address bar. Every other answer to a token is a 303 too, to `/invite?refused`, to
 *   `/invite?limited=` the second its limit ends, or, when the database fails, to `/invite`, so no
 *   page is shown at an address holding a token. The ticket is the time it ends, the invite, and a MAC over both and the token's
 *   hash under the session secret, so it dies with the link (used, revoked, replaced or expired),
 *   and the hash the database keeps makes no ticket without that secret. A ticket that ended, or
 *   whose cookie is gone, as a browser drops it when it ends, says to open the link again: only a
 *   ticket for a link that stopped working gets the dead link's page.
 * - The ticket is one cookie for the browser, so opening a second invite replaces the first's.
 *   Each form carries the invite it shows, which accepts nothing alone, and a form whose invite
 *   isn't the ticket's is refused before anything is written, saying to open the link again.
 * - Nothing writes the token: the invite keeps only its hash, request events name routes, the
 *   server runs Effect's logger off (`disableLogger`), and Effect's errors name only a request's
 *   path, never its query.
 * - A token that opens no pending invite counts against its address as a wrong setup code does,
 *   on sign-in's per-address limit and window. One that opens one always passes and spends
 *   nothing. A used, expired, revoked or replaced link and a token that never was one get one
 *   page: from a hash, the server can't tell them apart.
 * - Opening the page reads the invite without a lock. Accepting is one transaction: the invite
 *   locked, the ticket checked under that lock against its hash and its own end, with the
 *   invite's expiry and revocation, then the account (`PasswordSignIn.createAccount`) and the
 *   person with the invited role (`Companies.consumeInvite`). Then they are signed in and land on
 *   Home. The email is the invite's and can't be changed; the name follows setup's rule and the
 *   password sign-in's, shown as the form's refusals. Nobody is recorded as accepting Patchy
 *   Cloud's terms (`Companies.termsApply`).
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as SqlClient from "effect/sql/SqlClient";
import { capBody } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { doorResponse, RequireSession, Session, unavailableDoor, withCookies } from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { Companies, InviteLinks } from "@patchy/companies";
import {
  button,
  Cryptography,
  escapeAttribute,
  escapeHtml,
  facts,
  field,
  input,
  linkButton,
  refusalNotice,
  secretInput
} from "@patchy/core";
import { DeploymentConfig, Limits } from "@patchy/limits";
import * as FirstRun from "./FirstRun.js";
import * as SetupPage from "./SetupPage.js";

/** The cookie a link's token is exchanged for, and how long it lasts: time to fill in the form. */
const TICKET_COOKIE = "patchy_invite";
const TICKET_SECONDS = 30 * 60;
/** When it ends, in seconds, the invite's id, and the MAC. */
const TICKET_SHAPE = /^(\d{1,12})\.(inv_[a-z0-9]{24})\.([A-Za-z0-9_-]{43})$/;

/**
 * The invite pages give anything they load or lead to at most the origin, as setup's do; not
 * `no-referrer`, with which a browser sends `Origin: null` on the form's POST.
 */
const REFERRER_POLICY = "strict-origin";

/** Two short fields and the invite. */
const MAX_FORM_BYTES = 8_192;
const MAX_NAME_LENGTH = 200;

/** How every answer to a token leaves its address: a 303 nothing caches, to a page without it. */
const away = (to: string) =>
  HttpServerResponse.redirect(to, { status: 303, headers: { "cache-control": "no-store" } });

/** The longest wait a page at `/invite?limited=` names, whatever its address says. */
const FAILURE_WINDOW_SECONDS = Duration.toSeconds(PasswordSignIn.failureWindow);

/** A ticket as its cookie carries it. */
interface Ticket {
  readonly endsAt: number;
  readonly inviteId: string;
  readonly value: string;
}

/** A refusal under the field it names, or above the button when it names none. */
interface Refused {
  readonly field?: "name" | "password";
  readonly message: string;
  readonly status: number;
}

/** The page for a link that doesn't work, whatever stopped it, with why it was refused. */
const dead = (company: string, status: number, refused?: string) =>
  doorResponse({
    title: "This invite link doesn’t work",
    body: `<p>It was used, replaced, revoked or has expired. Ask an admin of ${escapeHtml(company)} for a new one.</p>${refused === undefined ? "" : refusalNotice(refused)}`,
    actions: linkButton("Sign in", "/sign-in", { block: true }),
    status
  });

/** The page sending someone back to their link, which may still work, with why when it's known. */
const reopen = (why?: string) =>
  doorResponse({
    title: "Open your invite link again",
    body: why === undefined ? "" : `<p>${why}</p>`,
    status: 403
  });
const OPEN_TOO_LONG = "This page was open too long.";
const OTHER_INVITE = "Another invite link was opened in this browser.";

/** The ticket ended while its form waited for the invite's lock. */
class InviteTicketEnded extends Schema.TaggedError<InviteTicketEnded>()("InviteTicketEnded", {}) {
  override get message() {
    return "The invite page's ticket ended.";
  }
}

/**
 * The form, which the ticket lets post, carrying the invite it shows; after a refusal it keeps the
 * name.
 */
const form = (opened: InviteLinks.Opened, name: string, refused?: Refused) => {
  const opening = `<form id="join" method="post" action="${InviteLinks.path}"><input type="hidden" name="invite" value="${escapeAttribute(opened.invite.id)}">`;
  return doorResponse({
    ...(opened.inviter === null ? {} : { kicker: `${opened.inviter} invited you` }),
    title: `Join ${opened.company}`,
    status: refused?.status ?? 200,
    body: `${facts([
      ["Email", escapeHtml(opened.invite.email)],
      ["Role", opened.invite.role === "admin" ? "Admin" : "Member"]
    ])}${opening}<div class="fields">${field({
      id: "name",
      label: "Your name",
      ...(refused?.field === "name" ? { error: refused.message } : {}),
      control: (aria) =>
        input(aria, {
          name: "name",
          value: name,
          required: true,
          maxlength: MAX_NAME_LENGTH,
          autocomplete: "name",
          autofocus: refused === undefined || refused.field === "name"
        })
    })}${field({
      id: "password",
      label: "Password",
      ...(refused?.field === "password" ? { error: refused.message } : {}),
      control: (aria) =>
        secretInput(aria, {
          name: "password",
          required: true,
          autocomplete: "new-password",
          autofocus: refused?.field === "password"
        })
    })}</div></form>${refused !== undefined && refused.field === undefined ? refusalNotice(refused.message) : ""}`,
    actions: button(`Join ${opened.company}`, {
      kind: "primary",
      block: true,
      form: "join",
      pendingLabel: "Joining…"
    })
  });
};

export const make = Effect.gen(function* () {
  const session = yield* Session.Session;
  const passwords = yield* PasswordSignIn.PasswordSignIn;
  const earlierPages = yield* Session.Pages;
  const links = yield* InviteLinks.InviteLinks;
  const cryptography = yield* Cryptography.Cryptography;
  const limits = yield* Limits.Limits;
  const deployment = yield* DeploymentConfig.load;
  const companies = yield* Companies.make;
  const secret = yield* PasswordSignIn.settings;
  const sql = yield* SqlClient.SqlClient;
  const encoder = new TextEncoder();

  /** The instance's one company, as a dead link's page names it. */
  const company = Effect.map(companies.first, (found) => found?.name ?? "this Patchy");

  /** Whether `a` and `b` are the same text, in time that depends on neither. */
  const same = Effect.fnUntraced(function* (a: string, b: string) {
    const digest = (text: string) => cryptography.digest("SHA-256", encoder.encode(text));
    return yield* cryptography.equal(yield* digest(a), yield* digest(b));
  });

  /** The ticket for `opened` that ends at `endsAt`, in seconds. */
  const ticketFor = Effect.fnUntraced(function* (opened: InviteLinks.Opened, endsAt: number) {
    const mac = yield* cryptography.hmacSha256(
      Redacted.value(secret),
      `invite-link:${opened.invite.id}:${opened.linkHash}:${endsAt}`
    );
    return `${endsAt}.${opened.invite.id}.${Buffer.from(mac).toString("base64url")}`;
  });

  /** The request's ticket, when its cookie has a ticket's shape, whether or not it holds. */
  const ticketOf = (request: HttpServerRequest.HttpServerRequest): Ticket | undefined => {
    const value = request.cookies[TICKET_COOKIE] ?? "";
    const [, endsAt, inviteId] = TICKET_SHAPE.exec(value) ?? [];
    return endsAt === undefined || inviteId === undefined
      ? undefined
      : { endsAt: Number(endsAt), inviteId, value };
  };

  /**
   * Whether `ticket` lets its holder accept `opened` now: `dead` unless it was made for that link
   * as it is now, `ended` once it ran out, else `live`.
   */
  const judge = Effect.fnUntraced(function* (ticket: Ticket, opened: InviteLinks.Opened) {
    if (!(yield* same(ticket.value, yield* ticketFor(opened, ticket.endsAt))))
      return "dead" as const;
    return ticket.endsAt * 1_000 <= (yield* Clock.currentTimeMillis)
      ? ("ended" as const)
      : ("live" as const);
  });

  /** What `ticket` opens, read without a lock: the invite while it lets its holder accept it. */
  const opens = Effect.fnUntraced(function* (ticket: Ticket) {
    const opened = yield* links
      .pending(ticket.inviteId)
      .pipe(Effect.catchTags({ InviteLinkUnavailable: () => Effect.succeed(undefined) }));
    if (opened === undefined) return "dead" as const;
    const verdict = yield* judge(ticket, opened);
    return verdict === "live" ? opened : verdict;
  });

  const addressOf = (request: HttpServerRequest.HttpServerRequest) =>
    Option.getOrElse(request.remoteAddress, () => "");

  /** `Lax`, as setup's ticket is: a link opened from another site still reaches the form. */
  const cookieOptions = {
    httpOnly: true,
    sameSite: "lax",
    path: InviteLinks.path,
    secure: new URL(session.publicBaseUrl).protocol === "https:"
  } as const;

  /** A response that also ends the ticket, once the link is used. */
  const spent = HttpServerResponse.expireCookieUnsafe(TICKET_COOKIE, cookieOptions);

  /**
   * The link opened: its token exchanged at once for a ticket on the way to `/invite` with no
   * query, or sent to the dead link's page. A token that opens nothing counts against the
   * address, past whose limit it is sent to the page saying to try again later; one that opens an
   * invite spends nothing. A token that opens nothing also ends any ticket the browser holds, so
   * an earlier invite's form is never what a refused link lands on.
   */
  const exchange = Effect.fnUntraced(function* (token: string, address: string) {
    const opened = yield* links.open(token);
    const now = yield* Clock.currentTimeMillis;
    if (Option.isSome(opened)) {
      const endsAt = Math.floor(now / 1_000) + TICKET_SECONDS;
      return away(InviteLinks.path).pipe(
        HttpServerResponse.setCookieUnsafe(TICKET_COOKIE, yield* ticketFor(opened.value, endsAt), {
          ...cookieOptions,
          maxAge: Duration.seconds(TICKET_SECONDS)
        })
      );
    }
    const taken = yield* limits.consume({
      key: `invite-failures-address:${address}`,
      limit: deployment.get("auth.signIn.failures.perAddress"),
      window: PasswordSignIn.failureWindow
    });
    if (taken.allowed)
      return yield* Effect.as(
        WideEvents.enrich({ code: "invite_link_refused" }),
        away(`${InviteLinks.path}?refused`).pipe(spent)
      );
    yield* WideEvents.enrich({ code: "rate_limited", limitId: "auth.signIn.failures.perAddress" });
    return away(`${InviteLinks.path}?limited`).pipe(spent);
  });

  /**
   * The page a token past the limit is sent to. Its address says nothing the server didn't
   * decide, so the wait it names is the limit's whole window, the longest it can be.
   */
  const limitedPage = Effect.gen(function* () {
    const limited = new PasswordSignIn.SignInLimited({
      limitId: "auth.signIn.failures.perAddress",
      retryAfterSeconds: FAILURE_WINDOW_SECONDS
    });
    return dead(yield* company, 429, limited.message).pipe(
      HttpServerResponse.setHeader("retry-after", String(limited.retryAfterSeconds))
    );
  });

  /**
   * `GET /invite`: with a token, the link opened, which always answers 303; when the database
   * fails, to the page saying Patchy is unavailable, with any ticket the browser held ended.
   * Without one, where a refused token was sent says why, whatever ticket there is; otherwise a live ticket opens the form, one that ran
   * out, or none, says to open the link again, and one whose link stopped working gets the dead
   * link's page.
   */
  const view = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = FirstRun.queryOf(request.url);
    const token = params.get("token");
    if (token !== null)
      return yield* exchange(token, addressOf(request)).pipe(
        Effect.catchTags({
          SqlError: () =>
            Effect.as(
              WideEvents.enrich({ outcome: "failure", code: "database_unavailable" }),
              away(`${InviteLinks.path}?unavailable`).pipe(spent)
            )
        })
      );
    if (params.has("refused")) return dead(yield* company, 404);
    if (params.has("limited")) return yield* limitedPage;
    if (params.has("unavailable")) return unavailableDoor("patchy");
    const ticket = ticketOf(request);
    if (ticket === undefined) return reopen();
    const opened = yield* opens(ticket);
    if (opened === "ended") return reopen(OPEN_TOO_LONG);
    return opened === "dead" ? dead(yield* company, 404) : form(opened, "");
  });

  /**
   * `POST /invite`, with a live ticket for the invite the form showed: the account and the person
   * in one transaction, the ticket checked again under the invite's lock, then the person signed
   * in on their way to Home.
   */
  const submit = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const sent = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
    const value = (name: string) => Option.getOrElse(UrlParams.getFirst(sent, name), () => "");
    const ticket = ticketOf(request);
    if (ticket === undefined) return reopen();
    // A form that names no invite can't be matched to the ticket; one that names another was
    // shown before a second invite opened in this browser replaced its ticket.
    const shown = value("invite");
    if (shown === "") return reopen();
    if (shown !== ticket.inviteId) return reopen(OTHER_INVITE);
    const opened = yield* opens(ticket);
    if (opened === "ended") return reopen(OPEN_TOO_LONG);
    if (opened === "dead") return dead(yield* company, 404);
    const name = value("name").trim();
    if (name === "")
      return form(opened, name, { field: "name", message: "Enter your name.", status: 422 });
    if (name.length > MAX_NAME_LENGTH)
      return form(opened, name, {
        field: "name",
        message: `Use at most ${MAX_NAME_LENGTH} characters.`,
        status: 422
      });
    const password = Redacted.make(value("password"));
    const accepted = sql.withTransaction(
      Effect.gen(function* () {
        // Locked, so a New link, a revoke or another acceptance waits, and checked again: the
        // link may have stopped working, or the ticket ended, while this waited for the lock.
        const held = yield* links.lockPending(ticket.inviteId);
        const verdict = yield* judge(ticket, held);
        if (verdict === "dead") return yield* new InviteLinks.InviteLinkUnavailable();
        if (verdict === "ended") return yield* new InviteTicketEnded();
        const { userId } = yield* passwords.createAccount({
          email: held.invite.email,
          name,
          password
        });
        return yield* companies.consumeInvite({
          clerkUserId: userId,
          email: held.invite.email,
          name,
          inviteId: held.invite.id
        });
      })
    );
    const alreadyHasAccount = () =>
      Effect.succeed(
        form(opened, name, {
          message: `${opened.invite.email} already has an account.`,
          status: 409
        })
      );
    return yield* accepted.pipe(
      Effect.flatMap((user) =>
        Effect.gen(function* () {
          yield* WideEvents.enrich({ viewerId: user.id, companyId: user.companyId });
          return yield* passwords
            .signIn({ email: opened.invite.email, password, address: addressOf(request) })
            .pipe(
              Effect.map((cookies) =>
                withCookies(
                  spent(
                    HttpServerResponse.redirect("/", {
                      status: 303,
                      headers: { "cache-control": "private, no-store" }
                    })
                  ),
                  cookies
                )
              ),
              // The account and the person are made: whatever stopped this sign-in, the page does.
              Effect.catch(() =>
                Effect.succeed(spent(HttpServerResponse.redirect("/sign-in", { status: 303 })))
              )
            );
        })
      ),
      Effect.catchTags({
        InvalidPasswordLength: (refused) =>
          Effect.succeed(
            form(opened, name, { field: "password", message: refused.message, status: 422 })
          ),
        // A link is made only for an address an account can be made for; the rule moved since.
        InvalidEmail: (refused) =>
          Effect.succeed(form(opened, name, { message: refused.message, status: 422 })),
        AccountExists: alreadyHasAccount,
        AlreadyInCompany: alreadyHasAccount,
        // The link stopped working since the ticket was read: used, revoked, replaced or expired.
        InviteLinkUnavailable: () => Effect.map(company, (named) => dead(named, 404)),
        InviteUnavailable: () => Effect.map(company, (named) => dead(named, 404)),
        InviteTicketEnded: () => Effect.succeed(reopen(OPEN_TOO_LONG))
      })
    );
  });

  /**
   * `/invite`, beside the earlier pages, each answer under the invite pages' referrer policy; its
   * form answers only from this origin.
   */
  const pages = (router: HttpRouter.HttpRouter) =>
    Effect.gen(function* () {
      yield* earlierPages(router);
      const unavailable = { SqlError: () => Effect.succeed(unavailableDoor("patchy")) };
      const referrer = HttpServerResponse.setHeader("referrer-policy", REFERRER_POLICY);
      yield* router.add(
        "GET",
        InviteLinks.path,
        view.pipe(Effect.catchTags(unavailable), Effect.map(referrer))
      );
      yield* router.add(
        "POST",
        InviteLinks.path,
        RequireSession.sameOrigin(submit).pipe(
          Effect.catchTags({
            ...unavailable,
            HttpServerError: () =>
              Effect.succeed(
                doorResponse({
                  title: "Invalid form",
                  body: "<p>Go back and submit the form again.</p>",
                  status: 400
                })
              )
          }),
          Effect.map(referrer)
        )
      );
    });

  return Context.make(Session.Session, session).pipe(
    Context.add(PasswordSignIn.PasswordSignIn, passwords),
    Context.add(InviteLinks.InviteLinks, links),
    Context.add(Session.Pages, pages)
  );
});

/**
 * The self-hosted sign-in and first-run setup (`SetupPage.layer`), with invite links, which People
 * makes, and the page that accepts them, on a limiter of its own for wrong tokens.
 */
export const layer = Layer.effectContext(make).pipe(
  Layer.provide([
    SetupPage.layer,
    InviteLinks.layer.pipe(Layer.provide(Companies.layer)),
    Limits.layer
  ])
);
