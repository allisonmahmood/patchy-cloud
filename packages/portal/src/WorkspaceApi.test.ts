import { midnightStyle } from "../../../test/workspace-styles.js";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as SqlClient from "effect/sql/SqlClient";
import { Authorization as ApiAuthorization, authorizationClient, PatchyApi } from "@patchy/api";
import { Authorization, MachineTokens, Session } from "@patchy/auth";
import { DEV_SEED } from "@patchy/auth/seed";
import { clerkEnv, PUBLIC_BASE_URL } from "@patchy/auth/testing";
import { NodeCryptography } from "@patchy/core";
import * as Testing from "@patchy/sql/testing";
import * as WorkspaceApi from "./WorkspaceApi.js";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";

const design = {
  version: 1 as const,
  navigation: "right" as const,
  search: "main" as const,
  settings: "header" as const,
  navigationOrder: ["settings", "patches"],
  style: midnightStyle,
  catalog: {
    presentation: "grid",
    priority: ["aaaaaaaaaaaa"],
    sort: "updated",
    direction: "ascending"
  }
};
const layer = Layer.mergeAll(WorkspaceApi.layer, HttpServer.layerServices).pipe(
  Layer.provideMerge(Authorization.layer),
  Layer.provideMerge(Layer.mergeAll(WorkspaceDesigns.layer, MachineTokens.layer, Session.layer)),
  Layer.provideMerge(Testing.layer()),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(clerkEnv()))),
  Layer.provide(NodeCryptography.layer)
);
const client = HttpApiTest.groups(PatchyApi, ["workspace"]).pipe(
  Effect.provide(authorizationClient(Redacted.make(DEV_SEED.token)))
);

it.layer(layer)("workspace bearer API", (it) => {
  it.effect(
    "authenticates real machine tokens, returns trusted review URLs and stable coded refusals",
    () =>
      Effect.gen(function* () {
        const api = yield* client;
        const sql = yield* SqlClient.SqlClient;
        const context = yield* api.workspaceContext({ query: {} });
        assert.deepStrictEqual(context.saved, { revision: 0, design: null });
        const invalidStyle = yield* api
          .proposeWorkspace({
            payload: {
              requestId: "bad-style-request",
              baseRevision: 0,
              design: {
                ...design,
                style: {
                  ...midnightStyle,
                  colors: { ...midnightStyle.colors, text: midnightStyle.colors.surface }
                }
              }
            }
          })
          .pipe(Effect.flip);
        assert.deepInclude(invalidStyle, { code: "workspace_invalid_design", ok: false });
        assert.isTrue(
          "issues" in invalidStyle &&
            Array.isArray(invalidStyle.issues) &&
            invalidStyle.issues.some((issue) => issue.path === "style.colors.text")
        );
        assert.deepStrictEqual((yield* api.workspaceContext({ query: {} })).saved, context.saved);
        const input = { requestId: "api-request-1", baseRevision: 0, design };
        const proposed = yield* api.proposeWorkspace({ payload: input });
        assert.strictEqual(
          proposed.reviewUrl,
          `${PUBLIC_BASE_URL}/workspace/proposals/${proposed.proposal.id}`
        );
        assert.deepStrictEqual(
          (yield* api.workspaceContext({ query: { proposal: proposed.proposal.id } })).proposal,
          proposed.proposal
        );
        assert.strictEqual(
          (yield* api.proposeWorkspace({ payload: input })).proposal.id,
          proposed.proposal.id
        );
        const conflict = yield* api
          .proposeWorkspace({ payload: { ...input, design: { ...design, navigation: "top" } } })
          .pipe(Effect.flip);
        assert.deepInclude(conflict, { code: "workspace_request_conflict", ok: false });
        const invalid = yield* api
          .proposeWorkspace({
            payload: {
              ...input,
              requestId: "api-invalid-design",
              design: { ...design, version: 99 }
            }
          })
          .pipe(Effect.flip);
        assert.deepInclude(invalid, { code: "workspace_invalid_design", ok: false });
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        yield* store.restore({ companyId: DEV_SEED.companyId, userId: DEV_SEED.userId }, 0);
        const stale = yield* api
          .proposeWorkspace({ payload: { ...input, requestId: "api-stale-design" } })
          .pipe(Effect.flip);
        assert.deepInclude(stale, {
          code: "workspace_stale_revision",
          expectedRevision: 0,
          actualRevision: 1
        });
        const foreign = yield* api
          .workspaceContext({ query: { proposal: "wsp_other-person" } })
          .pipe(Effect.flip);
        assert.deepInclude(foreign, { ok: false });
        yield* sql`UPDATE users SET deactivated_at = now() WHERE id = ${DEV_SEED.userId}`;
        assert.deepInclude(yield* api.workspaceContext({ query: {} }).pipe(Effect.flip), {
          ok: false,
          error: "Missing or invalid API token."
        });
      })
  );

  it.effect("caps raw submission bodies and refuses extra authority fields", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE users SET deactivated_at = NULL WHERE id = ${DEV_SEED.userId}`;
      const bodyClient = (body: string, length?: string) =>
        HttpApiTest.groups(PatchyApi, ["workspace"]).pipe(
          Effect.provide(
            HttpApiMiddleware.layerClient(ApiAuthorization, ({ next, request }) => {
              const encoded = HttpClientRequest.bodyText(
                HttpClientRequest.bearerToken(request, DEV_SEED.token),
                body,
                "application/json"
              );
              return next(
                length === undefined
                  ? encoded
                  : HttpClientRequest.setHeader(encoded, "content-length", length)
              );
            })
          )
        );
      const input = { requestId: "raw-request-fields", baseRevision: 1, design };
      const oversized = yield* bodyClient("{}", "50000");
      assert.deepInclude(yield* oversized.proposeWorkspace({ payload: input }).pipe(Effect.flip), {
        ok: false,
        error: "Request body is too large."
      });
      const extra = yield* bodyClient(
        '{"requestId":"extra-owner-field","baseRevision":1,"design":null,"userId":"usr_other"}'
      );
      assert.deepInclude(yield* extra.proposeWorkspace({ payload: input }).pipe(Effect.flip), {
        ok: false,
        error: "Provide a bounded requestId, a safe nonnegative baseRevision and a JSON design."
      });
      const malformed = yield* bodyClient("{");
      assert.deepInclude(yield* malformed.proposeWorkspace({ payload: input }).pipe(Effect.flip), {
        ok: false
      });
    })
  );
});
