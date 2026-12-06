/**
 * First-run setup on a self-hosted instance: the `/setup` page, which makes the instance's one
 * company, its first admin and their account in one transaction and signs them in, and the
 * start-up line that prints its link. Only the self-hosted entrypoint loads it, beside the
 * sign-in whose pages it adds to (`@patchy/auth/password-sign-in`); `FirstRun.ts` is the gate
 * every deployment builds, which sends pages here until the company exists.
 *
 * - The link carries the first-run code, made once and kept in the data directory
 *   (`SelfHosted.kept.firstRunCode`) until setup is done, so a link copied before a restart still
 *   works. The start-up line is the only place it is written: request events name routes, never
 *   URLs, and nothing here logs it. It is compared in constant time and deleted once setup
 *   commits; a start that finds the company deletes one a crash left behind.
 * - A wrong code counts against its address as a wrong password does, on sign-in's per-address
 *   limit and window. The code is compared first: a right one always passes and spends nothing.
 * - Without the code, or with a wrong one, the page makes nothing and says where the link is.
 *   Once the company exists it says so and offers sign-in, and nothing makes another:
 *   `Companies.create` refuses under its lock, so two setups at once can't both make one.
 * - The email and password follow sign-in's rules (`PasswordSignIn.createAccount`), shown as the
 *   form's refusals. Nobody is recorded as accepting Patchy Cloud's terms (`Terms.Applies`).
 */
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as SqlClient from "effect/sql/SqlClient";
import { capBody } from "@patchy/api";
import * as WideEvents from "@patchy/analytics/wide-events";
import { doorResponse, RequireSession, Session, unavailableDoor, withCookies } from "@patchy/auth";
import * as PasswordSignIn from "@patchy/auth/password-sign-in";
import { Companies, Join } from "@patchy/companies";
import {
  button,
  copyLine,
  copyScriptPath,
  Cryptography,
  escapeAttribute,
  field,
  input,
  linkButton,
  refusalNotice,
  secretInput
} from "@patchy/core";
import { DeploymentConfig, Limits } from "@patchy/limits";
import * as FirstRun from "./FirstRun.js";
import * as SelfHosted from "./SelfHosted.js";

/** Where the first-run code is kept, under the data directory. */
const codeFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join(yield* SelfHosted.dataDir, "secrets", SelfHosted.kept.firstRunCode.file);
});

/**
 * The start-up line, once the server is built on its migrated database. Until the company exists
 * it prints the link with the first-run code, made the first time and kept until setup is done;
 * once it exists it prints nothing, and deletes a code a crash left behind.
 */
export const link = Layer.effectDiscard(
  Effect.gen(function* () {
    const companies = yield* Companies.make;
    if ((yield* companies.first) !== null) {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.remove(yield* codeFile, { force: true });
    }
    const code = yield* SelfHosted.keep(yield* SelfHosted.dataDir, SelfHosted.kept.firstRunCode);
    const base = yield* Config.String("PATCHY_PUBLIC_BASE_URL");
    yield* Console.log(`Set up Patchy at ${new URL(`${FirstRun.path}?code=${code}`, base).href}`);
  })
);

/** Four short fields and the code. */
const MAX_FORM_BYTES = 8_192;
const MAX_NAME_LENGTH = 200;

/** What the form keeps after a refusal; never the password. */
interface Entered {
  readonly company: string;
  readonly name: string;
  readonly email: string;
}
const blank: Entered = { company: "", name: "", email: "" };

/** A refusal under the field it names, or above the button when it names none. */
interface Refused {
  readonly field?: "company" | "name" | "email" | "password";
  readonly message: string;
  readonly status: number;
}

/** A name's refusal: `empty`, or over its length. */
const nameRefusal = (value: string, empty: string) =>
  value === ""
    ? empty
    : value.length > MAX_NAME_LENGTH
      ? `Use at most ${MAX_NAME_LENGTH} characters.`
      : undefined;

/**
 * The company's handle, which its patches' addresses start with: the one create-or-join would
 * suggest for its name, or `tools` when the name gives none a company can have.
 */
const handleFor = (name: string) => {
  const suggested = Join.suggestedHandle(name);
  return Companies.isHandle(suggested) && !Companies.RESERVED_HANDLES.includes(suggested)
    ? suggested
    : "tools";
};

/** The page opened without the code, or with a wrong one: where the link is. */
const noCode = (status: number, refused?: string) =>
  doorResponse({
    title: "Setup needs its link",
    body: `<p>Find it in the server’s logs:</p>${copyLine("docker compose logs patchy", "Command", "the command")}${refused === undefined ? "" : refusalNotice(refused)}<script defer src="${copyScriptPath}"></script>`,
    status
  });

/** The page once the company exists. */
const done = (company: string, status: number) =>
  doorResponse({
    title: `${company} is set up`,
    body: "",
    actions: linkButton("Sign in", "/sign-in", { kind: "primary", block: true }),
    status
  });

/** The form, carrying the code it was opened with; after a refusal it keeps what was typed. */
const form = (code: string, entered: Entered, refused?: Refused) => {
  const error = (name: NonNullable<Refused["field"]>) =>
    refused?.field === name ? { error: refused.message } : {};
  const focus = (name: NonNullable<Refused["field"]>) =>
    refused === undefined ? name === "company" : refused.field === name;
  return doorResponse({
    title: "Set up Patchy",
    status: refused?.status ?? 200,
    body: `<form id="setup" method="post" action="${FirstRun.path}"><input type="hidden" name="code" value="${escapeAttribute(code)}"><div class="fields">${field(
      {
        id: "company",
        label: "Company name",
        ...error("company"),
        control: (aria) =>
          input(aria, {
            name: "company",
            value: entered.company,
            required: true,
            maxlength: MAX_NAME_LENGTH,
            autocomplete: "organization",
            autofocus: focus("company")
          })
      }
    )}${field({
      id: "name",
      label: "Your name",
      ...error("name"),
      control: (aria) =>
        input(aria, {
          name: "name",
          value: entered.name,
          required: true,
          maxlength: MAX_NAME_LENGTH,
          autocomplete: "name",
          autofocus: focus("name")
        })
    })}${field({
      id: "email",
      label: "Email",
      ...error("email"),
      control: (aria) =>
        input(aria, {
          name: "email",
          type: "email",
          value: entered.email,
          required: true,
          autocomplete: "username",
          exact: true,
          autofocus: focus("email")
        })
    })}${field({
      id: "password",
      label: "Password",
      ...error("password"),
      control: (aria) =>
        secretInput(aria, {
          name: "password",
          required: true,
          autocomplete: "new-password",
          autofocus: focus("password")
        })
    })}</div></form>${refused !== undefined && refused.field === undefined ? refusalNotice(refused.message) : ""}`,
    actions: button("Set up", {
      kind: "primary",
      block: true,
      form: "setup",
      pendingLabel: "Setting up…"
    })
  });
};

export const make = Effect.gen(function* () {
  const session = yield* Session.Session;
  const passwords = yield* PasswordSignIn.PasswordSignIn;
  const signInPages = yield* Session.Pages;
  const sql = yield* SqlClient.SqlClient;
  const cryptography = yield* Cryptography.Cryptography;
  const limits = yield* Limits.Limits;
  const deployment = yield* DeploymentConfig.load;
  const companies = yield* Companies.make;
  const fs = yield* FileSystem.FileSystem;
  const file = yield* codeFile;
  const encoder = new TextEncoder();

  /** The kept code, when there is one of its shape; missing or unreadable, none matches. */
  const kept = fs.readFileString(file).pipe(
    Effect.map((text) => text.trim()),
    Effect.map((text) =>
      SelfHosted.kept.firstRunCode.shape.test(text) ? Option.some(text) : Option.none()
    ),
    Effect.catch(() => Effect.succeed(Option.none<string>()))
  );

  /** Whether `a` and `b` are the same text, in time that depends on neither. */
  const same = Effect.fnUntraced(function* (a: string, b: string) {
    const digest = (text: string) => cryptography.digest("SHA-256", encoder.encode(text));
    return yield* cryptography.equal(yield* digest(a), yield* digest(b));
  });

  /**
   * Whether `given` is the kept code, compared before anything is counted: a right code always
   * passes and spends nothing, and only a wrong one counts against its address, past whose limit
   * it is refused. So wrong guesses from an address that others share, behind a proxy, never
   * stop the right link.
   */
  const check = Effect.fnUntraced(function* (given: string, address: string) {
    const code = yield* kept;
    if (Option.isSome(code) && (yield* same(given, code.value))) return true;
    const taken = yield* limits.consume({
      key: `setup-failures-address:${address}`,
      limit: deployment.get("auth.signIn.failures.perAddress"),
      window: PasswordSignIn.failureWindow
    });
    if (!taken.allowed)
      return yield* new PasswordSignIn.SignInLimited({
        limitId: "auth.signIn.failures.perAddress",
        retryAfterSeconds: taken.retryAfterSeconds
      });
    return false;
  });

  /** The no-code page for a code `check` refused, or for one it found wrong. */
  const refusedCode = (limited?: PasswordSignIn.SignInLimited) =>
    limited === undefined
      ? Effect.as(WideEvents.enrich({ code: "setup_code_refused" }), noCode(403))
      : Effect.as(
          WideEvents.enrich({ code: "rate_limited", limitId: limited.limitId }),
          noCode(429, limited.message).pipe(
            HttpServerResponse.setHeader("retry-after", String(limited.retryAfterSeconds))
          )
        );

  const addressOf = (request: HttpServerRequest.HttpServerRequest) =>
    Option.getOrElse(request.remoteAddress, () => "");

  /** `GET /setup`: the form for the right code, the no-code page for any other, or done. */
  const view = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const existing = yield* companies.first;
    if (existing !== null) return done(existing.name, 200);
    const code = new URL(request.url, "http://setup.invalid").searchParams.get("code") ?? "";
    if (code === "") return noCode(200);
    return yield* check(code, addressOf(request)).pipe(
      Effect.flatMap((right) => (right ? Effect.succeed(form(code, blank)) : refusedCode())),
      Effect.catchTags({ SignInLimited: refusedCode })
    );
  });

  /**
   * `POST /setup`: the company, its first admin and their account in one transaction, then the
   * code deleted and the admin signed in on their way to Home.
   */
  const submit = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const sent = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
    const value = (name: string) => Option.getOrElse(UrlParams.getFirst(sent, name), () => "");
    const existing = yield* companies.first;
    if (existing !== null) return done(existing.name, 409);
    const address = addressOf(request);
    const code = value("code");
    const right = yield* check(code, address).pipe(
      Effect.catchTags({ SignInLimited: (limited) => Effect.succeed(limited) })
    );
    if (right !== true) return yield* refusedCode(right === false ? undefined : right);
    const entered: Entered = {
      company: value("company").trim(),
      name: value("name").trim(),
      email: value("email").trim()
    };
    const companyRefused = nameRefusal(entered.company, "Enter a company name.");
    if (companyRefused !== undefined)
      return form(code, entered, { field: "company", message: companyRefused, status: 422 });
    const nameRefused = nameRefusal(entered.name, "Enter your name.");
    if (nameRefused !== undefined)
      return form(code, entered, { field: "name", message: nameRefused, status: 422 });
    const password = Redacted.make(value("password"));
    const made = sql.withTransaction(
      Effect.gen(function* () {
        const { userId } = yield* passwords.createAccount({
          email: entered.email,
          name: entered.name,
          password
        });
        return yield* companies.create({
          clerkUserId: userId,
          email: entered.email,
          userName: entered.name,
          name: entered.company,
          handle: handleFor(entered.company)
        });
      })
    );
    return yield* made.pipe(
      Effect.flatMap(({ company, user }) =>
        Effect.gen(function* () {
          yield* WideEvents.enrich({ viewerId: user.id, companyId: company.id });
          // Setup is done whatever happens to the file; a start that finds it deletes it.
          yield* fs
            .remove(file, { force: true })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("The first-run code was not deleted; the next start deletes it.")
              )
            );
          return yield* passwords.signIn({ email: entered.email, password, address }).pipe(
            Effect.map((cookies) =>
              withCookies(
                HttpServerResponse.redirect("/", {
                  status: 303,
                  headers: { "cache-control": "private, no-store" }
                }),
                cookies
              )
            ),
            // The company and its admin are made: whatever stopped this sign-in, the page does.
            Effect.catch(() =>
              Effect.succeed(HttpServerResponse.redirect("/sign-in", { status: 303 }))
            )
          );
        })
      ),
      Effect.catchTags({
        InvalidEmail: (refused) =>
          Effect.succeed(
            form(code, entered, { field: "email", message: refused.message, status: 422 })
          ),
        AccountExists: (refused) =>
          Effect.succeed(
            form(code, entered, { field: "email", message: refused.message, status: 409 })
          ),
        InvalidPasswordLength: (refused) =>
          Effect.succeed(
            form(code, entered, { field: "password", message: refused.message, status: 422 })
          ),
        // Another setup made the company first.
        OneCompanyOnly: () =>
          Effect.map(companies.first, (company) => done(company?.name ?? entered.company, 409)),
        // The handle is one a company may have, and no company or person exists yet.
        InvalidHandle: Effect.die,
        ReservedHandle: Effect.die,
        HandleTaken: Effect.die,
        AlreadyInCompany: Effect.die
      })
    );
  });

  /** `/setup`, beside the sign-in's own pages; its form answers only from this origin. */
  const pages = (router: HttpRouter.HttpRouter) =>
    Effect.gen(function* () {
      yield* signInPages(router);
      const unavailable = { SqlError: () => Effect.succeed(unavailableDoor("patchy")) };
      yield* router.add("GET", FirstRun.path, view.pipe(Effect.catchTags(unavailable)));
      yield* router.add(
        "POST",
        FirstRun.path,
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
          })
        )
      );
    });

  return Context.make(Session.Session, session).pipe(
    Context.add(PasswordSignIn.PasswordSignIn, passwords),
    Context.add(Session.Pages, pages)
  );
});

/**
 * The self-hosted sign-in (`PasswordSignIn.layer`) with first-run setup's page beside its own, on a
 * limiter of its own for wrong codes.
 */
export const layer = Layer.effectContext(make).pipe(
  Layer.provide([PasswordSignIn.layer, Limits.layer])
);
