import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Cookies from "effect/http/Cookies";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { Users } from "@patchy/companies";
import {
  button,
  Cryptography,
  escapeAttribute,
  field,
  input,
  row,
  rows,
  section
} from "@patchy/core";
import * as Session from "./Session.js";
import { doorResponse, returnPath, withCookies } from "./page.js";

/**
 * Dev personas: anyone signs in as any email, no Clerk. The dev runner's
 * environments (`pnpm dev up`) turn this on by setting
 * `PATCHY_DEV_PERSONAS_SECRET`. It refuses to start unless `NODE_ENV` is
 * development or test and the public origin is loopback, and the server then
 * listens on loopback only, so neither a stray secret nor a LAN neighbour can
 * sign in. `/dev/sign-in?as=<email>&return=<path>` signs in, unless the
 * browser says another site sent it there; `/dev/sign-in` lists the active
 * people to pick from. With `PATCHY_DEV_PERSONAS_KEY` set, as on an instance
 * `pnpm dev eval` grades, the door opens only with `key=<it>`: the builders
 * under test meet a closed door, as a headless browser meets Clerk in
 * production, and never see the instance's other people.
 *
 * A browser sign-in is `/dev/browser-sign-in?ticket=<ticket>`, a sealed ticket naming one
 * person that works once for `Session.BROWSER_SIGN_IN_SECONDS`, needs no door
 * key, as Clerk's sign-in token needs none, and lands on Home.
 */

export class DevPersonasOutsideDevelopment extends Schema.TaggedError<DevPersonasOutsideDevelopment>()(
  "DevPersonasOutsideDevelopment",
  { environment: Schema.String }
) {
  override get message() {
    return `Dev personas run only with NODE_ENV=development or test, not ${this.environment}.`;
  }
}

export class DevPersonasOnPublicOrigin extends Schema.TaggedError<DevPersonasOnPublicOrigin>()(
  "DevPersonasOnPublicOrigin",
  { origin: Schema.String }
) {
  override get message() {
    return `Dev personas run only on a loopback origin, not ${this.origin}.`;
  }
}

/** The runner sets the secret; its presence alone selects personas over Clerk. */
export const enabled = Config.option(Config.Redacted("PATCHY_DEV_PERSONAS_SECRET")).pipe(
  Config.map(Option.isSome)
);

/** No default for NODE_ENV: personas need an explicit development or test process. */
export const config = Config.all({
  secret: Config.Redacted("PATCHY_DEV_PERSONAS_SECRET"),
  /** When set, `/dev/sign-in` answers only requests carrying it as `key`. */
  key: Config.option(Config.Redacted("PATCHY_DEV_PERSONAS_KEY")),
  publicUrl: Session.publicUrlConfig,
  environment: Config.String("NODE_ENV")
});

export const COOKIE = "patchy_dev_person";
const LIFETIME_SECONDS = 30 * 24 * 60 * 60;

const Claims = Schema.fromJsonString(Session.SessionClaims);
const decodeClaims = Schema.decodeUnknownOption(Claims);
const encodeClaims = Schema.encodeSync(Claims);
/** A browser sign-in's ticket: whom it signs in, until when in epoch seconds, and its once. */
const Ticket = Schema.fromJsonString(
  Schema.Struct({ sub: Schema.NonEmptyString, exp: Schema.Int, once: Schema.NonEmptyString })
);
const decodeTicket = Schema.decodeUnknownOption(Ticket);
const encodeTicket = Schema.encodeSync(Ticket);

/** Settings checked once, plus the cookie codec both the Session and the route use. */
const persona = Effect.gen(function* () {
  const { secret, key, publicUrl, environment } = yield* config;
  if (environment !== "development" && environment !== "test")
    return yield* new DevPersonasOutsideDevelopment({ environment });
  if (!Session.isLoopback(publicUrl))
    return yield* new DevPersonasOnPublicOrigin({ origin: publicUrl.origin });
  const cryptography = yield* Cryptography.Cryptography;
  const mac = (payload: string) => cryptography.hmacSha256(Redacted.value(secret), payload);
  const attributes = `Path=/; HttpOnly; SameSite=Lax${publicUrl.protocol === "https:" ? "; Secure" : ""}`;
  // A ticket's MAC covers `ticket.<payload>`, which no cookie's payload can be: base64url has no dot.
  const ticketMac = (payload: string) => mac(`ticket.${payload}`);
  return {
    publicUrl,
    key,
    seal: Effect.fnUntraced(function* (claims: typeof Session.SessionClaims.Type) {
      const payload = Buffer.from(encodeClaims(claims)).toString("base64url");
      const signature = Buffer.from(yield* mac(payload)).toString("base64url");
      return `${COOKIE}=${payload}.${signature}; ${attributes}; Max-Age=${LIFETIME_SECONDS}`;
    }),
    open: Effect.fnUntraced(function* (value: string) {
      const [payload = "", signature = ""] = value.split(".");
      if (!(yield* cryptography.equal(Buffer.from(signature, "base64url"), yield* mac(payload))))
        return Option.none();
      return decodeClaims(Buffer.from(payload, "base64url").toString());
    }),
    /** A ticket that signs `sub` in, good for `Session.BROWSER_SIGN_IN_SECONDS`. */
    sealTicket: Effect.fnUntraced(function* (sub: string) {
      const exp =
        Math.floor((yield* Clock.currentTimeMillis) / 1_000) + Session.BROWSER_SIGN_IN_SECONDS;
      const payload = Buffer.from(
        encodeTicket({ sub, exp, once: yield* cryptography.token(12) })
      ).toString("base64url");
      return `${payload}.${Buffer.from(yield* ticketMac(payload)).toString("base64url")}`;
    }),
    /** The ticket's contents, when this instance sealed it; its expiry is the caller's to check. */
    openTicket: Effect.fnUntraced(function* (value: string) {
      const [payload = "", signature = ""] = value.split(".");
      if (
        !(yield* cryptography.equal(Buffer.from(signature, "base64url"), yield* ticketMac(payload)))
      )
        return Option.none();
      return decodeTicket(Buffer.from(payload, "base64url").toString());
    }),
    cleared: `${COOKIE}=; ${attributes}; Max-Age=0`
  };
});

export const make = Effect.gen(function* () {
  const { publicUrl, open, cleared, sealTicket } = yield* persona;
  const signedOut = (reason: string, cookies: ReadonlyArray<string> = []) =>
    ({ status: "signed-out", reason, handshakeFailed: false, cookies }) as const;
  const authenticate = Effect.fn("DevPersonas.authenticate")(function* (request: Request) {
    const value = Cookies.parseHeader(request.headers.get("cookie") ?? "")[COOKIE];
    if (value === undefined) return signedOut("dev-persona-missing");
    const claims = yield* open(value);
    if (Option.isNone(claims)) return signedOut("dev-persona-invalid", [cleared]);
    if (claims.value.exp * 1_000 <= (yield* Clock.currentTimeMillis))
      return signedOut("dev-persona-expired", [cleared]);
    return { status: "signed-in", claims: claims.value, cookies: [] } as const;
  });
  return Session.Session.of({
    publicBaseUrl: publicUrl.origin,
    clerk: undefined,
    signInUrl: (path) => new URL(`/dev/sign-in?return=${encodeURIComponent(path)}`, publicUrl).href,
    waitlistUrl: undefined,
    authenticate,
    // Deactivation is enforced through the users table, as it is for Clerk sessions.
    isActive: () => Effect.succeed(true),
    revoke: () => Effect.void,
    signOutCookies: () => [cleared],
    browserSignIn: (sub) =>
      Effect.map(
        sealTicket(sub),
        (ticket) =>
          new URL(`/dev/browser-sign-in?ticket=${encodeURIComponent(ticket)}`, publicUrl).href
      )
  });
});

export const layer = Layer.effect(Session.Session, make);

const Person = Schema.Struct({
  email: Schema.String,
  name: Schema.String,
  role: Schema.String,
  company: Schema.String
});

/**
 * The people to pick from, by company, then any email, which accepts an invitation. `key` is the
 * door's, when it has one: every link and the form carry it on. `refusal` is why the email was
 * refused, under its field, which keeps what was typed.
 */
const picker = (
  people: ReadonlyArray<typeof Person.Type>,
  target: string,
  key: string | undefined,
  refusal?: { readonly message: string; readonly email: string }
) => {
  const keyed = key === undefined ? "" : `&key=${encodeURIComponent(key)}`;
  const link = (email: string) =>
    `/dev/sign-in?as=${encodeURIComponent(email)}&return=${encodeURIComponent(target)}${keyed}`;
  const groups = new Map<string, Array<typeof Person.Type>>();
  for (const person of people)
    groups.set(person.company, [...(groups.get(person.company) ?? []), person]);
  const lists = [...groups]
    .map(([company, members]) =>
      section({
        title: company,
        body: rows(
          members.map((person) =>
            row({
              name: person.name || person.email,
              href: link(person.email),
              description: `${person.email} · ${person.role}`
            })
          ),
          true
        )
      })
    )
    .join("");
  return doorResponse({
    title: "Sign in as someone",
    status: refusal === undefined ? 200 : 400,
    body: `<p>This is a local environment. Pick a person, or sign in as any email to accept an invitation.</p>${lists}<form id="persona" method="get" action="/dev/sign-in"><input type="hidden" name="return" value="${escapeAttribute(target)}">${key === undefined ? "" : `<input type="hidden" name="key" value="${escapeAttribute(key)}">`}${field(
      {
        id: "as",
        label: "Email",
        ...(refusal === undefined ? {} : { error: refusal.message }),
        control: (aria) =>
          input(aria, {
            name: "as",
            type: "email",
            value: refusal?.email,
            required: true,
            autocomplete: "off",
            autofocus: refusal !== undefined
          })
      }
    )}</form>`,
    actions: button("Sign in", { kind: "primary", block: true, form: "persona" })
  });
};

/** The answer to a request without the door's key: nothing about who is on the instance. */
const closed = () =>
  doorResponse({
    title: "Sign-in is closed",
    status: 403,
    body: "<p>This instance signs people in only for the tools that set it up.</p>"
  });

/**
 * `GET /dev/sign-in`: the picker, or with `as`, a cookie for that email and a redirect back.
 * With a door key configured, either answers only a request that carries it.
 */
const signIn = Effect.fn("DevPersonas.signIn")(function* (
  publicUrl: URL,
  seal: (claims: typeof Session.SessionClaims.Type) => Effect.Effect<string>,
  key: Option.Option<Redacted.Redacted>
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const cryptography = yield* Cryptography.Cryptography;
  const url = new URL(request.url, publicUrl);
  const doorKey = Option.map(key, Redacted.value);
  if (Option.isSome(doorKey)) {
    const given = new TextEncoder().encode(url.searchParams.get("key") ?? "");
    if (!(yield* cryptography.equal(given, new TextEncoder().encode(doorKey.value))))
      return closed();
  }
  const keyed = Option.getOrUndefined(doorKey);
  const target = returnPath(url.searchParams.get("return"), publicUrl.origin) ?? "/";
  const as = url.searchParams.get("as")?.trim().toLowerCase();
  const sql = yield* SqlClient.SqlClient;
  const people = Effect.flatMap(
    sql`SELECT u.email, u.name, u.role, c.name AS company FROM users u
      JOIN companies c ON c.id = u.company_id
      WHERE u.deactivated_at IS NULL ORDER BY c.name, u.role, u.name`,
    Schema.decodeUnknownEffect(Schema.Array(Person))
  );
  if (as === undefined || as === "") return picker(yield* people, target, keyed);
  // Another site may not change who you are, mid-consent included. The dev tools that switch
  // persona open this URL directly, so their browsers send `none` or no header at all.
  const from = request.headers["sec-fetch-site"];
  if (from === "cross-site" || from === "same-site")
    return doorResponse({
      title: "Sign in from this instance",
      status: 403,
      body: `<p>Another site asked to sign you in as someone else, so nothing changed. To switch, open <a href="${escapeAttribute(`/dev/sign-in?return=${encodeURIComponent(target)}${keyed === undefined ? "" : `&key=${encodeURIComponent(keyed)}`}`)}">the people on this instance</a> and pick one.</p>`
    });
  if (!/^[^@\s]+@[^@\s]+$/.test(as))
    return picker(yield* people, target, keyed, {
      message: `${as} is not an email address.`,
      email: as
    });
  const user = yield* (yield* Users.Users).findByEmail(as);
  if (user?.deactivatedAt)
    return picker(yield* people, target, keyed, {
      message: `${as} is deactivated; reactivate them from /settings/people.`,
      email: as
    });
  const now = yield* Clock.currentTimeMillis;
  // A new email gets a stable stand-in Clerk id, so accepting an invitation creates its user.
  const claims = {
    sub: user?.clerkUserId ?? `dev_${(yield* cryptography.sha256(as)).slice(0, 24)}`,
    email: user?.email ?? as,
    name: user?.name ?? "",
    sid: `dev_${yield* cryptography.token(12)}`,
    exp: Math.floor(now / 1_000) + LIFETIME_SECONDS
  };
  return withCookies(
    HttpServerResponse.redirect(target, {
      status: 303,
      headers: { "cache-control": "private, no-store" }
    }),
    [yield* seal(claims)]
  );
});

/** A browser sign-in that can't sign anyone in: unknown, used, run out, or its person gone. */
const ticketRefused = () =>
  doorResponse({
    title: "This sign-in link doesn’t work",
    status: 410,
    body: "<p>It was used already or ran out. Sign in again from where you started.</p>"
  }).pipe(HttpServerResponse.setHeader("referrer-policy", "no-referrer"));

/**
 * `GET /dev/browser-sign-in?ticket=<ticket>`: the browser sign-in. A ticket this instance sealed, in time and
 * not yet used, for an active person, signs them in and lands on Home. `spent` holds each used
 * ticket's once until it would have run out anyway.
 */
const redeem = Effect.fn("DevPersonas.redeem")(function* (
  publicUrl: URL,
  seal: (claims: typeof Session.SessionClaims.Type) => Effect.Effect<string>,
  openTicket: (
    value: string
  ) => Effect.Effect<
    Option.Option<{ readonly sub: string; readonly exp: number; readonly once: string }>
  >,
  spent: Map<string, number>
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const ticket = new URL(request.url, publicUrl).searchParams.get("ticket") ?? "";
  const now = yield* Clock.currentTimeMillis;
  for (const [once, exp] of spent) if (exp * 1_000 <= now) spent.delete(once);
  const opened = yield* openTicket(ticket);
  if (Option.isNone(opened) || opened.value.exp * 1_000 <= now || spent.has(opened.value.once))
    return ticketRefused();
  spent.set(opened.value.once, opened.value.exp);
  const user = yield* (yield* Users.Users).findByClerkId(opened.value.sub);
  if (user === null || user.deactivatedAt !== null) return ticketRefused();
  const claims = {
    sub: user.clerkUserId,
    email: user.email,
    name: user.name,
    sid: `dev_${yield* (yield* Cryptography.Cryptography).token(12)}`,
    exp: Math.floor(now / 1_000) + LIFETIME_SECONDS
  };
  return withCookies(
    HttpServerResponse.redirect("/", {
      status: 303,
      headers: { "cache-control": "private, no-store", "referrer-policy": "no-referrer" }
    }),
    [yield* seal(claims)]
  );
});

/** The sign-in page; registered only alongside `layer`. Settings are checked once, on the way up. */
export const routes = Layer.unwrap(
  Effect.map(persona, ({ publicUrl, seal, key, openTicket }) => {
    const spent = new Map<string, number>();
    return HttpRouter.use((router) =>
      Effect.gen(function* () {
        yield* router.add("GET", "/dev/sign-in", signIn(publicUrl, seal, key));
        yield* router.add(
          "GET",
          "/dev/browser-sign-in",
          redeem(publicUrl, seal, openTicket, spent)
        );
      })
    );
  })
);
