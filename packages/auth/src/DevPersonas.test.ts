import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Analytics } from "@patchy/analytics";
import { Companies, InviteMail, Teams, Users } from "@patchy/companies";
import { Limits } from "@patchy/limits";
import * as Testing from "@patchy/sql/testing";
import * as AgentConnections from "./AgentConnections.js";
import * as AuthPages from "./AuthPages.js";
import * as DeviceLogins from "./DeviceLogins.js";
import * as DevPersonas from "./DevPersonas.js";
import * as MachineTokens from "./MachineTokens.js";
import * as RequireSession from "./RequireSession.js";
import { DEV_SEED } from "./seed.js";
import * as Session from "./Session.js";
import { Deployment, NodeCryptography } from "@patchy/core";

const base = "http://brightline.localhost:20480";
const env = {
  PATCHY_PUBLIC_BASE_URL: base,
  PATCHY_DEV_PERSONAS_SECRET: "test-secret"
};
const probe = HttpRouter.use((router) =>
  router.add(
    "GET",
    "/private",
    RequireSession.withViewer(
      Effect.map(RequireSession.Viewer, (viewer) => HttpServerResponse.jsonUnsafe(viewer))
    )
  )
);
const routes = Layer.mergeAll(AuthPages.layer, DevPersonas.routes, probe);
const settings = ConfigProvider.layer(ConfigProvider.fromUnknown(env));
const keyed = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ ...env, PATCHY_DEV_PERSONAS_KEY: "door-key" })
);
/** Sends a request through the routes, under `config`'s settings. */
const sendUnder = (config: typeof settings) =>
  Effect.fn(function* (
    path: string,
    cookie?: string,
    headers: Readonly<Record<string, string>> = {}
  ) {
    const app = yield* HttpRouter.toHttpEffect(routes).pipe(
      Effect.provide([config, NodeCryptography.layer, Deployment.layerDevelopment])
    );
    const response = yield* app.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(new URL(path, base), {
            headers: { ...headers, ...(cookie === undefined ? {} : { cookie }) }
          })
        )
      )
    );
    return HttpServerResponse.toWeb(response);
  });
const send = sendUnder(settings);
const sendKeyed = sendUnder(keyed);
/** The persona cookie a sign-in sets, as a request `cookie` header. */
const signIn = Effect.fn(function* (email: string, target = "/private") {
  const response = yield* send(
    `/dev/sign-in?as=${encodeURIComponent(email)}&return=${encodeURIComponent(target)}`
  );
  assert.strictEqual(response.status, 303);
  assert.strictEqual(response.headers.get("location"), target);
  const set = response.headers.getSetCookie().find((c) => c.startsWith(`${DevPersonas.COOKIE}=`));
  assert.isDefined(set);
  assert.include(set!, "HttpOnly");
  return set!.split(";")[0]!;
});

const services = Layer.mergeAll(
  DevPersonas.layer,
  Companies.layer,
  Users.layer,
  Teams.layer,
  InviteMail.layerRecording
).pipe(
  Layer.provideMerge(DeviceLogins.layer),
  Layer.provideMerge(MachineTokens.layer),
  Layer.provideMerge(AgentConnections.layer),
  Layer.provideMerge(Analytics.layerNoop),
  Layer.provide(Limits.layer),
  Layer.provideMerge(Testing.layer()),
  Layer.provide([settings, Deployment.layerDevelopment]),
  Layer.provideMerge(NodeCryptography.layer)
);

it.layer(services)("dev personas", (it) => {
  it.effect("signs a seeded person in and back to a local path", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn(DEV_SEED.email);
      const page = yield* send("/private", cookie);
      assert.strictEqual(page.status, 200);
      const viewer = (yield* Effect.promise(() => page.json())) as {
        user: { email: string };
        company: { handle: string };
      };
      assert.strictEqual(viewer.user.email, DEV_SEED.email);
      assert.strictEqual(viewer.company.handle, DEV_SEED.companyHandle);
    })
  );

  it.effect("refuses a forged cookie and sends the door to the persona picker", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn(DEV_SEED.email);
      const [name, value] = cookie.split("=");
      const [payload] = value!.split(".");
      const door = yield* send("/private", `${name}=${payload}.${"A".repeat(43)}`);
      assert.strictEqual(door.status, 401);
      assert.strictEqual(
        door.headers.get("x-patchy-sign-in-url"),
        `${base}/dev/sign-in?return=${encodeURIComponent("/private")}`
      );
      const body = yield* Effect.promise(() => door.text());
      assert.notInclude(body, "clerk");
      assert.notInclude(body, "waitlist", "personas have no sign-up to wait for");
    })
  );

  it.effect("lets an email with no user enrol, so invitations can be accepted", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn("someone.new@brightline.example", "/join");
      const join = yield* send("/join", cookie);
      assert.strictEqual(join.status, 200);
      assert.include(yield* Effect.promise(() => join.text()), "someone.new@brightline.example");
    })
  );

  it.effect("never switches who you are when another site sends you to switch", () =>
    Effect.gen(function* () {
      const path = `/dev/sign-in?as=${encodeURIComponent(DEV_SEED.email)}&return=%2Foauth%2Fauthorize`;
      for (const site of ["cross-site", "same-site"]) {
        const refused = yield* send(path, undefined, { "sec-fetch-site": site });
        assert.strictEqual(refused.status, 403, site);
        assert.deepStrictEqual(refused.headers.getSetCookie(), []);
        assert.include(
          yield* Effect.promise(() => refused.text()),
          'href="/dev/sign-in?return=%2Foauth%2Fauthorize"'
        );
      }
      // The dev tools open the URL directly, so their browsers say none or nothing at all.
      const direct: ReadonlyArray<Record<string, string>> = [
        { "sec-fetch-site": "none" },
        { "sec-fetch-site": "same-origin" },
        {}
      ];
      for (const headers of direct)
        assert.strictEqual((yield* send(path, undefined, headers)).status, 303);
    })
  );

  it.effect("behind a door key, refuses without it and names no one", () =>
    Effect.gen(function* () {
      for (const path of [
        "/dev/sign-in",
        `/dev/sign-in?as=${encodeURIComponent(DEV_SEED.email)}`,
        `/dev/sign-in?as=${encodeURIComponent(DEV_SEED.email)}&key=wrong`
      ]) {
        const door = yield* sendKeyed(path);
        assert.strictEqual(door.status, 403);
        assert.isEmpty(door.headers.getSetCookie());
        const body = yield* Effect.promise(() => door.text());
        assert.notInclude(body, DEV_SEED.email);
      }
    })
  );

  it.effect("behind a door key, signs in with it and carries it through the picker", () =>
    Effect.gen(function* () {
      const picker = yield* sendKeyed("/dev/sign-in?key=door-key");
      assert.strictEqual(picker.status, 200);
      assert.include(
        yield* Effect.promise(() => picker.text()),
        `as=${encodeURIComponent(DEV_SEED.email)}&amp;return=%2F&amp;key=door-key"`
      );
      const signedIn = yield* sendKeyed(
        `/dev/sign-in?as=${encodeURIComponent(DEV_SEED.email)}&return=%2Fprivate&key=door-key`
      );
      assert.strictEqual(signedIn.status, 303);
      const cookie = signedIn.headers.getSetCookie()[0]!.split(";")[0]!;
      assert.strictEqual((yield* send("/private", cookie)).status, 200);
    })
  );

  it.effect("keeps a refused email under its field, with the return and the door key", () =>
    Effect.gen(function* () {
      const refused = yield* sendKeyed(
        "/dev/sign-in?as=not-an-email&return=%2Fprivate&key=door-key"
      );
      assert.strictEqual(refused.status, 400);
      assert.isEmpty(refused.headers.getSetCookie());
      const body = yield* Effect.promise(() => refused.text());
      assert.include(
        body,
        '<p class="field-error" id="as-error">not-an-email is not an email address.</p>'
      );
      assert.match(
        body,
        /id="as" aria-describedby="as-error" aria-invalid="true" name="as" value="not-an-email"[^>]*autofocus/
      );
      assert.include(body, '<input type="hidden" name="return" value="/private">');
      assert.include(body, '<input type="hidden" name="key" value="door-key">');
    })
  );

  it.effect("lists active people and keeps the return local", () =>
    Effect.gen(function* () {
      const picker = yield* send("/dev/sign-in?return=https%3A%2F%2Fforeign.invalid%2F");
      assert.strictEqual(picker.status, 200);
      const body = yield* Effect.promise(() => picker.text());
      assert.include(body, DEV_SEED.companyName);
      assert.include(body, `as=${encodeURIComponent(DEV_SEED.email)}&amp;return=%2F"`);
    })
  );

  it.effect("a browser sign-in signs its person in once, within its minute, landing Home", () =>
    Effect.gen(function* () {
      const { browserSignIn } = yield* Session.Session;
      assert.isDefined(browserSignIn);
      const app = yield* HttpRouter.toHttpEffect(routes).pipe(
        Effect.provide([settings, NodeCryptography.layer, Deployment.layerDevelopment])
      );
      const open = (address: string, cookie?: string) =>
        app.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(address, cookie === undefined ? {} : { headers: { cookie } })
            )
          ),
          Effect.map(HttpServerResponse.toWeb)
        );
      const address = yield* browserSignIn!(DEV_SEED.clerkUserId);
      assert.isTrue(address.startsWith(`${base}/dev/browser-sign-in?ticket=`));
      const landed = yield* open(address);
      assert.strictEqual(landed.status, 303);
      assert.strictEqual(landed.headers.get("location"), "/");
      assert.strictEqual(landed.headers.get("referrer-policy"), "no-referrer");
      const cookie = landed.headers
        .getSetCookie()
        .find((set) => set.startsWith(`${DevPersonas.COOKIE}=`))!
        .split(";")[0]!;
      const page = yield* open(`${base}/private`, cookie);
      const viewer = (yield* Effect.promise(() => page.json())) as { user: { email: string } };
      assert.strictEqual(viewer.user.email, DEV_SEED.email);

      // Used (within its minute), run out, made for nobody here, or a cookie passed off as one:
      // nobody signs in. A case is named by its label, never by its address, which is a credential.
      const late = yield* browserSignIn!(DEV_SEED.clerkUserId);
      assert.strictEqual((yield* open(address)).status, 410, "used");
      yield* TestClock.adjust("61 seconds");
      for (const [label, refused] of [
        ["used, after its minute", address],
        ["run out", late],
        ["for nobody here", yield* browserSignIn!("user_nobody")],
        [
          "a cookie",
          `${base}/dev/browser-sign-in?ticket=${encodeURIComponent(cookie.split("=")[1]!)}`
        ]
      ] as const) {
        const page = yield* open(refused);
        assert.strictEqual(page.status, 410, label);
        assert.deepStrictEqual(page.headers.getSetCookie(), []);
      }
    })
  );
});

it.effect("refuses on Patchy Cloud and on a public origin", () =>
  Effect.gen(function* () {
    for (const [deployment, settings, tag] of [
      [Deployment.layerPatchyCloud, env, "DevPersonasOutsideDevelopment"],
      [
        Deployment.layerDevelopment,
        { ...env, PATCHY_PUBLIC_BASE_URL: "https://patchy.example/" },
        "DevPersonasOnPublicOrigin"
      ]
    ] as const) {
      const error = yield* DevPersonas.make.pipe(
        Effect.flip,
        Effect.provide([
          ConfigProvider.layer(ConfigProvider.fromUnknown(settings)),
          NodeCryptography.layer,
          deployment
        ])
      );
      assert.strictEqual(error._tag, tag);
    }
  })
);
