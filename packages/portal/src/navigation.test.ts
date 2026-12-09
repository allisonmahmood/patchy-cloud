import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { NodeCryptography, workspaceUrl } from "@patchy/core";
import * as PinPages from "./PinPages.js";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";
import * as WorkspacePages from "./WorkspacePages.js";
import * as WorkspacePresentation from "./WorkspacePresentation.js";
import {
  company,
  forms,
  links,
  post,
  publish,
  readPatch,
  request,
  routes,
  services
} from "./test/fixtures.js";

const data = WorkspaceDesigns.layer.pipe(Layer.provideMerge(services));
const socket = HttpRouter.serve(Layer.mergeAll(routes, WorkspacePages.layer), {
  disableLogger: true,
  disableListenLog: true
}).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(PinPages.navigation),
  Layer.provide(WorkspacePresentation.layer),
  Layer.provideMerge(data),
  Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" })),
  Layer.provideMerge(NodeCryptography.layer)
);
const design = {
  version: 1 as const,
  navigation: "right" as const,
  search: "main" as const,
  settings: "header" as const,
  navigationOrder: ["patches", "settings"]
};
const decode = (value: string) => value.replaceAll("&amp;", "&").replaceAll("&quot;", '"');
/** Follow the server's native form protocol, with no enhancer or browser script. */
const fieldsOf = (html: string, action: string): Record<string, string> => {
  const form =
    [...html.matchAll(/<form\b[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/g)].find(
      (match) => decode(match[1]!) === action
    )?.[2] ?? "";
  assert.notStrictEqual(form, "", `Expected form ${action}`);
  return Object.fromEntries(
    [...form.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((match) => [
      match[1]!,
      decode(match[2]!)
    ])
  );
};

it.layer(socket)("preview navigation over native links and forms", (it) => {
  it.effect(
    "keeps search and Share confirmation/refusal context, while real actions survive Discard",
    () =>
      Effect.gen(function* () {
        const workspace = yield* company();
        const owner = workspace.owner;
        const actor = { companyId: workspace.id, userId: owner.id };
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const proposal = yield* store.propose(actor, {
          requestId: "navigation-real-actions",
          baseRevision: 0,
          design
        });
        const patch = yield* publish(owner, "preview-navigation");
        const preview = (href: string) => workspaceUrl(href, proposal.id);
        const listing = preview(
          `/patches?show=yours&q=preview&sort=updated&page=2&share=${patch.name}`
        );
        const listed = yield* (yield* request(listing, owner)).text;
        assert.include(listed, 'data-workspace-preview="');
        const scopeAction = preview(`/patches/${patch.name}/scope`);
        assert.include(forms(listed).map(decode), scopeAction);
        const scopeFields = { ...fieldsOf(listed, scopeAction), scope: "public" };
        const confirmed = yield* post(scopeAction, owner, scopeFields);
        const target = new URL(confirmed.headers.location!, "https://patchy.test");
        for (const [key, value] of Object.entries({
          show: "yours",
          q: "preview",
          sort: "updated",
          page: "2",
          "workspace-preview": proposal.id,
          confirm: "public"
        }))
          assert.strictEqual(target.searchParams.get(key), value);
        const confirmation = yield* (yield* request(confirmed.headers.location!, owner)).text;
        assert.include(confirmation, "Make public");
        assert.include(forms(confirmation).map(decode), scopeAction);
        const refused = yield* post(preview(`/patches/${patch.name}/add-guest`), owner, {
          expectedPatchId: patch.patchId,
          back: listing,
          email: "someone-not-on-patchy@example.test"
        });
        assert.strictEqual(refused.status, 422);
        const refusal = yield* refused.text;
        assert.include(forms(refusal).map(decode), preview(`/patches/${patch.name}/add-guest`));
        assert.include(refusal, 'value="someone-not-on-patchy@example.test"');
        const settingsPath = preview(`/patches/${patch.name}/settings`);
        const settings = yield* (yield* request(settingsPath, owner)).text;
        assert.isTrue(
          links(settings).some(
            ({ href }) => decode(href) === preview(`/patches/${patch.name}/versions`)
          )
        );
        assert.isTrue(
          links(settings).some(
            ({ href }) =>
              decode(href).endsWith(`/${patch.name}`) && !href.includes("workspace-preview")
          )
        );
        const descriptionAction = preview(`/patches/${patch.name}/description`);
        const saved = yield* post(descriptionAction, owner, {
          ...fieldsOf(settings, descriptionAction),
          description: "A real edit made during preview"
        });
        assert.strictEqual(saved.headers.location, settingsPath);
        const discarded = yield* post(`/workspace/proposals/${proposal.id}/discard`, owner, {
          user: owner.id,
          company: workspace.id,
          return: settingsPath
        });
        assert.strictEqual(discarded.headers.location, `/patches/${patch.name}/settings`);
        assert.strictEqual(
          (yield* readPatch(owner, patch.patchId)).patch.description,
          "A real edit made during preview"
        );
        assert.strictEqual(
          (yield* store.context(actor, proposal.id)).proposal?.status,
          "discarded"
        );
        const clean = yield* (yield* request(discarded.headers.location!, owner)).text;
        assert.notInclude(clean, 'data-workspace-preview="');
      })
  );

  it.effect("carries guide dialog exits, Later and fragment-rendered form actions", () =>
    Effect.gen(function* () {
      const workspace = yield* company();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE machine_tokens SET revoked_at = now() WHERE user_id = ${workspace.member.id}`;
      const proposal = yield* (yield* WorkspaceDesigns.WorkspaceDesigns).propose(
        { companyId: workspace.id, userId: workspace.member.id },
        { requestId: "navigation-guide", baseRevision: 0, design }
      );
      const preview = (href: string) => workspaceUrl(href, proposal.id);
      const guide = yield* (yield* request(preview("/guide"), workspace.member)).text;
      assert.isTrue(links(guide).some(({ href }) => decode(href) === preview("/")));
      const home = yield* (yield* request(preview("/"), workspace.member)).text;
      const later = preview("/guide/later");
      assert.include(forms(home).map(decode), later);
      const response = yield* post(later, workspace.member, fieldsOf(home, later));
      assert.strictEqual(response.headers.location, preview("/"));
      const fragment = yield* (yield* request(preview("/guide/steps"), workspace.member)).text;
      assert.notInclude(fragment, "<!doctype");
      assert.include(fragment, "data-guide-steps");
    })
  );
});
