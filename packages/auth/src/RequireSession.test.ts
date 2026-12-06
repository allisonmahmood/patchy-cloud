import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { Companies, Users } from "@patchy/companies";
import * as Testing from "@patchy/sql/testing";
import * as RequireSession from "./RequireSession.js";
import * as Session from "./Session.js";
import { constants } from "@clerk/backend/internal";
import {
  clerkEnv,
  PUBLIC_BASE_URL,
  signedInCookies,
  signHandshake,
  signSession
} from "./testing.js";
import { Deployment, NodeCryptography, WhatsNew } from "@patchy/core";

// Resolves `claims` as their viewer, and answers the statements the resolve sent.
const resolve = Effect.fn("RequireSessionTest.resolve")(function* (claims: {
  readonly sub: string;
  readonly email: string;
  readonly name: string;
}) {
  const statements: Array<string> = [];
  const viewer = yield* RequireSession.resolveViewer.pipe(
    Effect.provideService(RequireSession.SignedIn, { ...claims, sid: "sess_resolve" }),
    Effect.provideService(Statement.CurrentTransformer, (statement) =>
      Effect.sync(() => {
        statements.push(statement.compile()[0]);
        return statement;
      })
    )
  );
  return { viewer, statements };
});

const createCompany = Effect.fn("RequireSessionTest.createCompany")(function* (handle: string) {
  const companies = yield* Companies.Companies;
  return yield* companies.create({
    handle,
    name: `${handle} Inc`,
    clerkUserId: `user_${handle}`,
    email: `${handle}@example.com`,
    userName: "Ada"
  });
});

const layer = Layer.mergeAll(
  Session.layer,
  Companies.layer.pipe(Layer.provide(Deployment.layerDevelopment)),
  Users.layer
).pipe(
  Layer.provideMerge(Testing.layer()),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(clerkEnv()))),
  Layer.provideMerge(NodeCryptography.layer)
);

it.layer(layer)("resolveViewer", (it) => {
  it.effect("resolves a viewer in one statement, and refreshes changed claims in three", () =>
    Effect.gen(function* () {
      const users = yield* Users.Users;
      const created = yield* createCompany("resolve-one");
      const viewer = (email: string, name: string) =>
        RequireSession.Viewer.of({
          user: { id: created.user.id, email, name },
          company: {
            id: created.company.id,
            handle: created.company.handle,
            name: created.company.name
          },
          role: "admin",
          whatsNewSeen: created.user.whatsNewSeen,
          singleKeyShortcuts: true,
          tellPatchy: true,
          whatsNew: WhatsNew.everything
        });
      const sub = created.user.clerkUserId;
      const unchanged = yield* resolve({ sub, email: "Resolve-One@Example.com", name: "Ada" });
      assert.deepStrictEqual(unchanged.viewer, viewer("resolve-one@example.com", "Ada"));
      assert.lengthOf(unchanged.statements, 1);
      const changed = yield* resolve({ sub, email: "moved@example.com", name: "Grace" });
      assert.deepStrictEqual(changed.viewer, viewer("moved@example.com", "Grace"));
      // Changed claims add the write and a read of the company after it.
      assert.lengthOf(changed.statements, 3);
      assert.deepInclude(yield* users.findByClerkId(sub), {
        email: "moved@example.com",
        name: "Grace"
      });
      const absent = yield* resolve({ sub: "user_absent", email: "absent@example.com", name: "" });
      assert.isNull(absent.viewer);
      assert.lengthOf(absent.statements, 1);
    })
  );

  it.effect("refuses a deactivated user with the sign-out page", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { user } = yield* createCompany("resolve-deactivated");
      yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${user.id}`;
      const { viewer, statements } = yield* resolve({
        sub: user.clerkUserId,
        email: user.email,
        name: user.name
      });
      if (!HttpServerResponse.isHttpServerResponse(viewer))
        return assert.fail("expected the deactivated page");
      const page = HttpServerResponse.toWeb(viewer);
      assert.strictEqual(page.status, 403);
      assert.include(
        yield* Effect.promise(() => page.text()),
        "Your account at resolve-deactivated Inc is deactivated"
      );
      assert.lengthOf(statements, 1);
    })
  );

  it.effect("treats a user whose company row is missing as a defect", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { user } = yield* createCompany("resolve-orphan");
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Replica mode skips the foreign key and the directory trigger, so the row can
            // point nowhere; the rollback puts it back.
            yield* sql`SET LOCAL session_replication_role = replica`;
            yield* sql`UPDATE users SET company_id = 'cmp_missing' WHERE id = ${user.id}`;
            const exit = yield* Effect.exit(
              resolve({ sub: user.clerkUserId, email: user.email, name: user.name })
            );
            assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause));
            const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
            assert.strictEqual(
              defect instanceof Error ? defect.message : defect,
              "User company is missing"
            );
            return yield* Effect.fail("rollback");
          })
        )
        .pipe(Effect.flip);
    })
  );
});

it.layer(layer)("withViewerOr", (it) => {
  it.effect(
    "lets in only whom it admits, follows only a held session's renewal, and answers anyone else alike",
    () =>
      Effect.gen(function* () {
        const companies = yield* Companies.Companies;
        const { user: admin, company } = yield* createCompany("gate");
        const invite = yield* companies.createInvite({
          companyId: company.id,
          invitedBy: admin.id,
          email: "member@gate.example",
          role: "member"
        });
        yield* companies.consumeInvite({
          inviteId: invite.id,
          clerkUserId: "user_gate_member",
          email: "member@gate.example",
          name: "Member"
        });
        const otherwise = HttpServerResponse.text("not here", { status: 404 });
        const app = Effect.gen(function* () {
          const viewer = yield* RequireSession.Viewer;
          return HttpServerResponse.text(`for ${viewer.user.email}`);
        });
        const ask = (cookie: string | undefined, navigation: boolean, request?: Request) => {
          const headers = new Headers(
            navigation ? { accept: "text/html", "sec-fetch-dest": "document" } : {}
          );
          if (cookie !== undefined) headers.set("cookie", cookie);
          return RequireSession.withViewerOr(
            app,
            (viewer) => viewer.role === "admin",
            otherwise
          ).pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                request ?? new Request(`${PUBLIC_BASE_URL}/gated`, { headers })
              )
            )
          );
        };
        const now = Math.floor(Date.now() / 1_000);
        const as = (sub: string, email: string, lapsed = false) =>
          signedInCookies(
            signSession({
              sub,
              email,
              name: "Someone",
              ...(lapsed ? { iat: now - 120, nbf: now - 120, exp: now - 60 } : {})
            })
          );
        // Everyone it doesn't admit gets `otherwise` itself, with no cookie: signed out, a browser
        // Clerk would set up, a member, and someone with no user here.
        for (const [label, cookie, navigation] of [
          ["signed out", undefined, false],
          ["a browser Clerk sets up", undefined, true],
          ["a member", as("user_gate_member", "member@gate.example"), false],
          ["no user here", as("user_gate_nobody", "nobody@gate.example"), false]
        ] as const)
          assert.strictEqual(yield* ask(cookie, navigation), otherwise, label);
        // An admin's lapsed session is renewed first, as any page renews it.
        const renewing = HttpServerResponse.toWeb(
          yield* ask(as(admin.clerkUserId, admin.email, true), true)
        );
        assert.strictEqual(renewing.status, 307);
        assert.match(renewing.headers.get("location") ?? "", /^https:\/\/clerk\./);
        const admitted = HttpServerResponse.toWeb(
          yield* ask(as(admin.clerkUserId, admin.email), false)
        );
        assert.strictEqual(admitted.status, 200);
        assert.strictEqual(yield* Effect.promise(() => admitted.text()), `for ${admin.email}`);
        // A verified return from Clerk, posted, is followed only for someone it admits: a
        // member's gets `otherwise`, with none of the cookies it would set.
        const returning = (sub: string, email: string) => {
          const url = new URL(`${PUBLIC_BASE_URL}/gated`);
          url.searchParams.set(
            constants.QueryParameters.Handshake,
            signHandshake([
              `__session=${signSession({ sub, email, name: "Someone" })}; Path=/; SameSite=Lax`,
              `__client_uat=${now}; Path=/; SameSite=Lax`,
              "__clerk_db_jwt=offline-browser; Path=/; SameSite=Lax"
            ])
          );
          return new Request(url, {
            method: "POST",
            headers: { accept: "text/html", origin: PUBLIC_BASE_URL }
          });
        };
        assert.strictEqual(
          yield* ask(undefined, false, returning("user_gate_member", "member@gate.example")),
          otherwise,
          "a member's verified return"
        );
        const returned = HttpServerResponse.toWeb(
          yield* ask(undefined, false, returning(admin.clerkUserId, admin.email))
        );
        assert.strictEqual(returned.status, 307);
        assert.include(returned.headers.getSetCookie().join("; "), "__session=");
      })
  );
});
