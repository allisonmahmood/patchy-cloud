/**
 * A self-hosted instance's reset page, `/reset`, where someone an admin made a reset link for
 * (`ResetLinks`) sets a new password. Only the self-hosted entrypoint loads it, beside the invite
 * page, first-run setup and the sign-in whose pages it adds to (`InvitePage.ts`), and with it the
 * reset links People makes.
 *
 * - The link carries its token in the query. Opening it exchanges the token at once for a ticket
 *   cookie, sent only to `/reset`, for 15 minutes, and answers 303 to `/reset` with no query: the
 *   page, its assets and the form's POST never carry the token in a URL, a `Referer` or the
 *   address bar. Every other answer to a token is a 303 too, to `/reset?refused`, to
 *   `/reset?limited`, or, when the database fails, to `/reset?unavailable`, each ending any ticket
 *   the browser held, so no page is shown at an address holding a token and a refused link never
 *   lands on an earlier link's form. The ticket is the time it ends, the person, and a
 *   MAC over both and the token's hash under the session secret, so it dies with the link (used,
 *   revoked, replaced or expired), and the hash the database keeps makes no ticket without that
 *   secret. A ticket that ended, or whose cookie is gone, says to open the link again: only a ticket
 *   for a link that stopped working gets the dead link's page.
 * - The ticket is one cookie for the browser, so opening a second reset link replaces the first's,
 *   even one for the same person. Each form carries the SHA-256 of the ticket it was shown with,
 *   which resets nothing without the ticket itself, and a form that doesn't name the browser's
 *   ticket is refused before anything is written, saying another link was opened; one that names
 *   no ticket just says to open the link again.
 * - Nothing writes the token or the password: the link keeps only the token's hash, request events
 *   name routes, the server runs Effect's logger off (`disableLogger`), and Effect's errors name
 *   only a request's path, never its query. A tracer, should an entrypoint ever install one that
 *   exports, would record a request's URL with `token` and `code` redacted: `layer` adds them to
 *   the names Effect redacts (`UrlParams.CurrentRedactedNames`).
 * - A token that opens no reset link counts against its address as a wrong invite token does, on
 *   sign-in's per-address limit and window. One that opens one always passes and spends nothing. A
 *   used, expired, revoked or replaced link and a token that never was one get one page: from a
 *   hash, the server can't tell them apart.
 * - Opening the page reads the link without a lock. Setting the password is one transaction: the
 *   person and their link locked, the ticket checked under those locks against the link's hash and
 *   its own end, then the password set and every session the person has ended
 *   (`PasswordSignIn.setPassword`), computers and agents disconnected, and the link deleted. Then they are sent to sign in with it;
 *   nothing signs them in.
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
import {
  doorResponse,
  MachineTokens,
  RequireSession,
  Session,
  unavailableDoor
} from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { Companies, InviteLinks, ResetLinks } from "@patchy/companies";
import {
  button,
  Cryptography,
  escapeAttribute,
  escapeHtml,
  facts,
  field,
  linkButton,
  refusalNotice,
  secretInput
} from "@patchy/core";
import { DeploymentConfig, Limits } from "@patchy/limits";
import * as FirstRun from "./FirstRun.js";
import * as InvitePage from "./InvitePage.js";

/** The cookie a link's token is exchanged for, and how long it lasts: time to type one password. */
const TICKET_COOKIE = "patchy_reset";
const TICKET_SECONDS = 15 * 60;
/** When it ends, in seconds, the person's user id, and the MAC. */
const TICKET_SHAPE = /^(\d{1,12})\.(usr_[a-z0-9]{24})\.([A-Za-z0-9_-]{43})$/;

/**
 * The reset pages give anything they load or lead to at most the origin, as the invite pages do;
 * not `no-referrer`, with which a browser sends `Origin: null` on the form's POST.
 */
const REFERRER_POLICY = "strict-origin";

/** One password field and the person. */
const MAX_FORM_BYTES = 8_192;

/** How every answer to a token leaves its address: a 303 nothing caches, to a page without it. */
const away = (to: string) =>
  HttpServerResponse.redirect(to, { status: 303, headers: { "cache-control": "no-store" } });

/** The wait the page at `/reset?limited` names: the limit's whole window, the longest it can be. */
const FAILURE_WINDOW_SECONDS = Duration.toSeconds(PasswordSignIn.failureWindow);

/** A ticket as its cookie carries it. */
interface Ticket {
  readonly endsAt: number;
  readonly userId: string;
  readonly value: string;
}

/** The page for a link that doesn't work, whatever stopped it, with why it was refused. */
const dead = (company: string, status: number, refused?: string) =>
  doorResponse({
    title: "This reset link doesn’t work",
    body: `<p>It was used, replaced, revoked or has expired. Ask an admin of ${escapeHtml(company)} for a new one.</p>${refused === undefined ? "" : refusalNotice(refused)}`,
    actions: linkButton("Sign in", "/sign-in", { block: true }),
    status
  });

/** The page sending someone back to their link, which may still work, with why when it's known. */
const reopen = (why?: string) =>
  doorResponse({
    title: "Open your reset link again",
    body: why === undefined ? "" : `<p>${why}</p>`,
    status: 403
  });
const OPEN_TOO_LONG = "This page was open too long.";
const OTHER_LINK = "Another reset link was opened in this browser.";

/** The ticket ended while its form waited for the person's lock. */
class ResetTicketEnded extends Schema.TaggedError<ResetTicketEnded>()("ResetTicketEnded", {}) {
  override get message() {
    return "The reset page's ticket ended.";
  }
}

/**
 * The form, which the ticket lets post: the person's email and one new password, carrying `shown`,
 * the digest of the ticket it was shown with. A refusal is the password field's.
 */
const form = (opened: ResetLinks.Opened, shown: string, refused?: { readonly message: string }) =>
  doorResponse({
    title: "Set a new password",
    status: refused === undefined ? 200 : 422,
    body: `${facts([["Email", escapeHtml(opened.email)]])}<form id="reset" method="post" action="${ResetLinks.path}"><input type="hidden" name="ticket" value="${escapeAttribute(shown)}"><div class="fields">${field(
      {
        id: "password",
        label: "New password",
        hint: "This signs you out everywhere. Reconnect your computers and agents after signing in.",
        ...(refused === undefined ? {} : { error: refused.message }),
        control: (aria) =>
          secretInput(aria, {
            name: "password",
            required: true,
            autocomplete: "new-password",
            autofocus: true
          })
      }
    )}</div></form>`,
    actions: button("Set password", {
      kind: "primary",
      block: true,
      form: "reset",
      pendingLabel: "Setting…"
    })
  });

export const make = Effect.gen(function* () {
  const session = yield* Session.Session;
  const passwords = yield* PasswordSignIn.PasswordSignIn;
  const earlierPages = yield* Session.Pages;
  const invites = yield* InviteLinks.InviteLinks;
  const resets = yield* ResetLinks.ResetLinks;
  const machines = yield* MachineTokens.MachineTokens;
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
  const ticketFor = Effect.fnUntraced(function* (opened: ResetLinks.Opened, endsAt: number) {
    const mac = yield* cryptography.hmacSha256(
      Redacted.value(secret),
      `reset-link:${opened.userId}:${opened.linkHash}:${endsAt}`
    );
    return `${endsAt}.${opened.userId}.${Buffer.from(mac).toString("base64url")}`;
  });

  /** What a form shown with `ticket` carries to name it: its SHA-256, resetting nothing alone. */
  const digestOf = (ticket: Ticket) => cryptography.sha256(ticket.value);

  /** The request's ticket, when its cookie has a ticket's shape, whether or not it holds. */
  const ticketOf = (request: HttpServerRequest.HttpServerRequest): Ticket | undefined => {
    const value = request.cookies[TICKET_COOKIE] ?? "";
    const [, endsAt, userId] = TICKET_SHAPE.exec(value) ?? [];
    return endsAt === undefined || userId === undefined
      ? undefined
      : { endsAt: Number(endsAt), userId, value };
  };

  /**
   * Whether `ticket` lets its holder use `opened` now: `dead` unless it was made for that link as
   * it is now, `ended` once it ran out, else `live`.
   */
  const judge = Effect.fnUntraced(function* (ticket: Ticket, opened: ResetLinks.Opened) {
    if (!(yield* same(ticket.value, yield* ticketFor(opened, ticket.endsAt))))
      return "dead" as const;
    return ticket.endsAt * 1_000 <= (yield* Clock.currentTimeMillis)
      ? ("ended" as const)
      : ("live" as const);
  });

  /** What `ticket` opens, read without a lock: the link while it lets its holder use it. */
  const opens = Effect.fnUntraced(function* (ticket: Ticket) {
    const opened = yield* resets
      .pending(ticket.userId)
      .pipe(Effect.catchTags({ ResetLinkUnavailable: () => Effect.succeed(undefined) }));
    if (opened === undefined) return "dead" as const;
    const verdict = yield* judge(ticket, opened);
    return verdict === "live" ? opened : verdict;
  });

  const addressOf = (request: HttpServerRequest.HttpServerRequest) =>
    Option.getOrElse(request.remoteAddress, () => "");

  /** `Lax`, as the invite ticket is: a link opened from another site still reaches the form. */
  const cookieOptions = {
    httpOnly: true,
    sameSite: "lax",
    path: ResetLinks.path,
    secure: new URL(session.publicBaseUrl).protocol === "https:"
  } as const;

  /** A response that also ends the ticket: once the link is used, and when a token is refused. */
  const spent = HttpServerResponse.expireCookieUnsafe(TICKET_COOKIE, cookieOptions);

  /**
   * The link opened: its token exchanged at once for a ticket on the way to `/reset` with no
   * query, or sent to the dead link's page. A token that opens nothing counts against the address,
   * past whose limit it is sent to the page saying to try again later; one that opens a link
   * spends nothing. A token that opens nothing also ends any ticket the browser holds, so an
   * earlier link's form is never what a refused link lands on.
   */
  const exchange = Effect.fnUntraced(function* (token: string, address: string) {
    const opened = yield* resets.open(token);
    const now = yield* Clock.currentTimeMillis;
    if (Option.isSome(opened)) {
      const endsAt = Math.floor(now / 1_000) + TICKET_SECONDS;
      return away(ResetLinks.path).pipe(
        HttpServerResponse.setCookieUnsafe(TICKET_COOKIE, yield* ticketFor(opened.value, endsAt), {
          ...cookieOptions,
          maxAge: Duration.seconds(TICKET_SECONDS)
        })
      );
    }
    const taken = yield* limits.consume({
      key: `reset-failures-address:${address}`,
      limit: deployment.get("auth.signIn.failures.perAddress"),
      window: PasswordSignIn.failureWindow
    });
    if (taken.allowed)
      return yield* Effect.as(
        WideEvents.enrich({ code: "reset_link_refused" }),
        away(`${ResetLinks.path}?refused`).pipe(spent)
      );
    yield* WideEvents.enrich({ code: "rate_limited", limitId: "auth.signIn.failures.perAddress" });
    return away(`${ResetLinks.path}?limited`).pipe(spent);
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
   * `GET /reset`: with a token, the link opened, which always answers 303; when the database fails,
   * to the page saying Patchy is unavailable, with any ticket the browser held ended. Without one,
   * where a refused token was sent says why, whatever ticket there is; otherwise a live ticket
   * opens the form, one that ran out, or none, says to open the link again, and one whose link
   * stopped working gets the dead link's page.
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
              away(`${ResetLinks.path}?unavailable`).pipe(spent)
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
    return opened === "dead" ? dead(yield* company, 404) : form(opened, yield* digestOf(ticket));
  });

  /**
   * `POST /reset`, with the live ticket the form was shown with: the password set, every session
   * the person has ended and the link deleted, in one transaction with the ticket checked again
   * under the person's lock, then sign-in.
   */
  const submit = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const sent = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
    const value = (name: string) => Option.getOrElse(UrlParams.getFirst(sent, name), () => "");
    const ticket = ticketOf(request);
    if (ticket === undefined) return reopen();
    // A form that names no ticket can't be matched to this one; one that names another was shown
    // before another reset link opened in this browser replaced its ticket, for the same person
    // or someone else.
    const shown = value("ticket");
    if (shown === "") return reopen();
    if (!(yield* same(shown, yield* digestOf(ticket)))) return reopen(OTHER_LINK);
    const opened = yield* opens(ticket);
    if (opened === "ended") return reopen(OPEN_TOO_LONG);
    if (opened === "dead") return dead(yield* company, 404);
    const password = Redacted.make(value("password"));
    const set = sql.withTransaction(
      Effect.gen(function* () {
        // Locked, so a new link, a revoke, a deactivation or another use waits, and checked
        // again: the link may have stopped working, or the ticket ended, while this waited.
        const held = yield* resets.lockPending(ticket.userId);
        const verdict = yield* judge(ticket, held);
        if (verdict === "dead") return yield* new ResetLinks.ResetLinkUnavailable();
        if (verdict === "ended") return yield* new ResetTicketEnded();
        yield* passwords.setPassword({ accountId: held.accountId, password });
        yield* machines.revokeAll(held.userId);
        yield* resets.consume(held.userId);
      })
    );
    return yield* set.pipe(
      Effect.flatMap(() =>
        Effect.as(
          WideEvents.enrich({ viewerId: opened.userId }),
          spent(HttpServerResponse.redirect("/sign-in", { status: 303 }))
        )
      ),
      Effect.catchTags({
        InvalidPasswordLength: (refused) =>
          Effect.succeed(form(opened, shown, { message: refused.message })),
        // The link stopped working since the ticket was read: used, revoked, replaced or expired.
        ResetLinkUnavailable: () => Effect.map(company, (named) => dead(named, 404)),
        ResetTicketEnded: () => Effect.succeed(reopen(OPEN_TOO_LONG))
      })
    );
  });

  /**
   * `/reset`, beside the earlier pages, each answer under the reset pages' referrer policy; its
   * form answers only from this origin.
   */
  const pages = (router: HttpRouter.HttpRouter) =>
    Effect.gen(function* () {
      yield* earlierPages(router);
      const unavailable = { SqlError: () => Effect.succeed(unavailableDoor("patchy")) };
      const referrer = HttpServerResponse.setHeader("referrer-policy", REFERRER_POLICY);
      yield* router.add(
        "GET",
        ResetLinks.path,
        view.pipe(Effect.catchTags(unavailable), Effect.map(referrer))
      );
      yield* router.add(
        "POST",
        ResetLinks.path,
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
    Context.add(InviteLinks.InviteLinks, invites),
    Context.add(ResetLinks.ResetLinks, resets),
    Context.add(Session.Pages, pages)
  );
});

/**
 * The query names that carry a self-hosted instance's secrets, an invite or reset link's `token`
 * and first-run setup's `code`, beside the names Effect redacts by default from the URLs it
 * records, such as a request span's `url.full`.
 */
const redactedUrlNames = Layer.succeed(UrlParams.CurrentRedactedNames, [
  ...UrlParams.CurrentRedactedNames.defaultValue(),
  "token",
  "code"
]);

/**
 * The self-hosted sign-in, first-run setup and invite links (`InvitePage.layer`), with reset links,
 * which People makes, and the page that uses them, on a limiter of its own for wrong tokens; and
 * the names of those links' secrets redacted from the URLs Effect records.
 */
export const layer = Layer.effectContext(make).pipe(
  Layer.provide([InvitePage.layer, ResetLinks.layer, MachineTokens.layer, Limits.layer]),
  Layer.merge(redactedUrlNames)
);
