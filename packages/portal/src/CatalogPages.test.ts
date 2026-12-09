import { assert, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { Patches } from "@patchy/patches";
import { TestClock } from "effect/testing";
import { NodeCryptography } from "@patchy/core";
import * as PinPages from "./PinPages.js";
import * as WorkspaceDesigns from "./WorkspaceDesigns.js";
import * as WorkspacePages from "./WorkspacePages.js";
import * as WorkspacePresentation from "./WorkspacePresentation.js";
import {
  company,
  publish,
  request,
  services,
  routes,
  text,
  links,
  listed,
  post,
  actor as patchActor
} from "./test/fixtures.js";

const socket = HttpRouter.serve(Layer.mergeAll(routes, WorkspacePages.layer), {
  disableLogger: true,
  disableListenLog: true
}).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(PinPages.navigation),
  Layer.provide(WorkspacePresentation.layer),
  Layer.provideMerge(WorkspaceDesigns.layer),
  Layer.provideMerge(services),
  Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" })),
  Layer.provideMerge(NodeCryptography.layer)
);

it.layer(socket)("personal catalog", (it) => {
  it.effect(
    "previews a real grid with the same patch actions and keeps the saved shell unchanged",
    () =>
      Effect.gen(function* () {
        const people = yield* company();
        const first = yield* publish(people.owner, "alpha");
        const last = yield* publish(people.owner, "zulu");
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const actor = { companyId: people.owner.companyId, userId: people.owner.id };
        const design = {
          version: 1,
          navigation: "right",
          search: "main",
          settings: "header",
          navigationOrder: ["patches"],
          catalog: {
            presentation: "grid",
            priority: [last.patchId],
            sort: "patch",
            direction: "ascending"
          }
        };
        const proposed = yield* store.propose(actor, {
          requestId: "catalog-grid-1",
          baseRevision: 0,
          design
        });
        const html = yield* (yield* request(
          `/patches?workspace-preview=${proposed.id}`,
          people.owner
        )).text;
        assert.include(html, 'class="catalog catalog-grid"');
        assert.isBelow(html.indexOf(`/${last.name}?`), html.indexOf(`/${first.name}?`));
        assert.include(text(html), "Opened");
        assert.include(text(html), "Visits");
        assert.include(text(html), "Access");
        assert.include(html, "Share…");
        assert.include(html, "Pin patch");
        assert.include(html, "Retire…");
        assert.include(html, 'data-navigation="right"');
        assert.deepStrictEqual((yield* store.context(actor)).saved, { revision: 0, design: null });
        yield* store.apply(actor, proposed.id);
        const saved = yield* (yield* request("/patches", people.owner)).text;
        assert.include(saved, 'class="catalog catalog-grid"');
        assert.deepStrictEqual((yield* store.context(actor)).saved.design, design);
        const pin = yield* post(`/patches/${first.patchId}/pin`, people.owner, {
          user: people.owner.id,
          return: "/patches"
        });
        assert.strictEqual(pin.status, 303);
        const pinned = yield* (yield* request("/patches", people.owner)).text;
        assert.include(pinned, `action="/patches/${first.patchId}/unpin"`);
        const unpin = yield* post(`/patches/${first.patchId}/unpin`, people.owner, {
          user: people.owner.id,
          return: "/patches"
        });
        assert.strictEqual(unpin.status, 303);
        const colleague = yield* (yield* request("/patches", people.member)).text;
        assert.notInclude(colleague, 'class="catalog catalog-grid"');
      })
  );
  it.effect(
    "orders the full result set before paging and preserves interactive query and Share returns",
    () =>
      Effect.gen(function* () {
        const people = yield* company();
        const published = [];
        for (let i = 0; i < 53; i++)
          published.push(yield* publish(people.owner, `board-${String(i).padStart(2, "0")}`));
        const priority = published[52]!;
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const actor = { companyId: people.owner.companyId, userId: people.owner.id };
        const shell = {
          version: 1,
          navigation: "top",
          search: "navigation",
          settings: "header",
          navigationOrder: ["patches", "home"]
        };
        const proposed = yield* store.propose(actor, {
          requestId: "catalog-paged-1",
          baseRevision: 0,
          design: {
            ...shell,
            catalog: {
              presentation: "grid",
              priority: ["missingpatch", priority.patchId],
              sort: "patch",
              direction: "ascending"
            }
          }
        });
        yield* store.apply(actor, proposed.id);
        const page = (path: string) => Effect.flatMap(request(path, people.owner), (r) => r.text);
        // A priority on the old second page moves into the first page, ahead of every other item.
        const initial = yield* page("/patches");
        const names = [...initial.matchAll(/class="row-link" href="([^"]+)"/g)].map((m) => m[1]);
        assert.lengthOf(names, 50);
        assert.isTrue(names[0]!.endsWith("/board-52"));
        assert.isFalse(names.some((href) => href!.endsWith("/board-49")));
        const second = yield* page("/patches?page=2");
        assert.include(second, "/board-49");
        assert.include(second, "/board-51");
        // Explicit title sort overrides priority; filtering, paging and Share carry that choice.
        const sorted = yield* page("/patches?sort=patch&page=2");
        assert.isTrue(
          links(sorted).some(
            (link) => link.href === "/patches?sort=patch" && link.text === "Previous"
          )
        );
        const share = yield* page("/patches?sort=patch&page=2&share=board-52");
        assert.include(share, 'name="back" value="/patches?sort=patch&amp;page=2"');
        const newSearch = yield* page("/patches?q=board-5");
        const found = [...newSearch.matchAll(/class="row-link" href="([^"]+)"/g)].map((m) => m[1]);
        assert.isTrue(found[0]!.endsWith("/board-50"));
        const myOrder = yield* page("/patches?q=board-5&sort=personal");
        assert.isTrue(
          [...myOrder.matchAll(/class="row-link" href="([^"]+)"/g)][0]![1]!.endsWith("/board-52")
        );
        assert.include(text(yield* page("/patches?q=missing")), "No patches match");
        const added = yield* publish(people.owner, "board-new");
        assert.include(yield* page("/patches?page=2"), `/` + added.name);
        const other = yield* company();
        const hidden = yield* publish(other.owner, "hidden-priority");
        const next = yield* store.propose(actor, {
          requestId: "catalog-foreign-1",
          baseRevision: 1,
          design: {
            ...shell,
            catalog: {
              presentation: "compact",
              priority: [hidden.patchId],
              sort: "visits",
              direction: "descending"
            }
          }
        });
        const preview = yield* page(`/patches?workspace-preview=${next.id}`);
        assert.notInclude(preview, "hidden-priority");
        assert.include(preview, 'class="catalog catalog-compact"');
        assert.deepStrictEqual((yield* store.context(actor)).saved.design, proposed.design);
      })
  );

  it.effect(
    "keeps off-patch recovery and personal opened ordering working in every presentation",
    () =>
      Effect.gen(function* () {
        const people = yield* company();
        const patches = yield* Patches.Patches;
        const a = yield* publish(people.owner, "alpha");
        const b = yield* publish(people.owner, "bravo");
        const c = yield* publish(people.owner, "charlie");
        yield* patches.recordOpen(people.owner.id, b.patchId, b.versionId);
        yield* TestClock.adjust(1000);
        yield* patches.recordOpen(people.owner.id, a.patchId, a.versionId);
        const retired = yield* publish(people.owner, "retired");
        yield* patches.retire(retired.patchId, patchActor(people.owner));
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const actor = { companyId: people.owner.companyId, userId: people.owner.id };
        let revision = 0;
        for (const presentation of ["rows", "grid", "compact"] as const) {
          for (const direction of ["ascending", "descending"] as const) {
            const design = {
              version: 1,
              navigation: "left",
              search: "main",
              settings: "navigation",
              navigationOrder: [],
              catalog: { presentation, priority: [], sort: "opened", direction }
            };
            const p = yield* store.propose(actor, {
              requestId: `opened-${presentation}-${direction}`,
              baseRevision: revision,
              design
            });
            const html = yield* (yield* request(`/patches?workspace-preview=${p.id}`, people.owner))
              .text;
            const order = [...html.matchAll(/class="row-link" href="([^"]+)"/g)].map((m) =>
              m[1]!.split("?")[0]!.split("/").at(-1)
            );
            assert.deepStrictEqual(
              order,
              direction === "ascending" ? [b.name, a.name, c.name] : [a.name, b.name, c.name]
            );
            const off = yield* (yield* request(
              `/patches?show=off&workspace-preview=${p.id}`,
              people.owner
            )).text;
            assert.include(text(off), "Retired");
            assert.include(text(off), "Restore");
            assert.include(off, `/patches/${retired.name}/restore`);
            yield* store.apply(actor, p.id);
            revision++;
          }
        }
        yield* store.restore(actor, revision);
        const standard = yield* (yield* request("/patches", people.owner)).text;
        assert.notInclude(standard, 'class="catalog catalog-');
        assert.deepStrictEqual(listed(standard), [a.name, b.name, c.name]);
      })
  );
});
