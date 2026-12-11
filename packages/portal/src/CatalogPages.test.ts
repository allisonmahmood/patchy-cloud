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
  it.effect("keeps Pin return forms usable at the maximum supported section composition", () =>
    Effect.gen(function* () {
      const people = yield* company();
      const patch = yield* publish(people.owner, "many-sections");
      const view = { presentation: "compact", priority: [], sort: "patch", direction: "ascending" };
      const sections = Array.from({ length: 24 }, (_, i) => ({
        id: "s" + String(i).padStart(63, "0"),
        title: "Section " + i,
        membership: { patchIds: [], rules: [{ kind: "all" }] },
        view
      }));
      const layout = Array.from({ length: 12 }, (_, i) => ({
        sections: sections.slice(i * 2, i * 2 + 2),
        widths: "equal"
      }));
      const store = yield* WorkspaceDesigns.WorkspaceDesigns;
      const actor = { companyId: people.owner.companyId, userId: people.owner.id };
      const proposed = yield* store.propose(actor, {
        requestId: "maximum-sections-1",
        baseRevision: 0,
        design: {
          version: 1,
          navigation: "left",
          search: "main",
          settings: "header",
          navigationOrder: [],
          catalog: { ...view, layout }
        }
      });
      const params = new URLSearchParams({ "workspace-preview": proposed.id });
      for (const section of sections) {
        params.set("section." + section.id + ".page", "2");
        params.set("section." + section.id + ".sort", "updated");
        params.set("section." + section.id + ".direction", "descending");
      }
      const html = yield* (yield* request("/patches?" + params, people.owner)).text;
      const back = html.match(/name="return" value="([^"]+)"/)![1]!.replaceAll("&amp;", "&");
      const form = { user: people.owner.id, return: back };
      assert.isAbove(new URLSearchParams(form).toString().length, 4096);
      const pinned = yield* post("/patches/" + patch.patchId + "/pin", people.owner, form);
      assert.strictEqual(pinned.status, 303);
      assert.strictEqual(pinned.headers.location, back);
      const unpinned = yield* post("/patches/" + patch.patchId + "/unpin", people.owner, form);
      assert.strictEqual(unpinned.status, 303);
      assert.strictEqual(unpinned.headers.location, back);
    })
  );

  it.effect(
    "pages complete group matches independently and preserves section state through Share",
    () =>
      Effect.gen(function* () {
        const people = yield* company();
        const patches = yield* Patches.Patches;
        const created = [];
        for (let i = 0; i < 53; i++)
          created.push(yield* publish(people.owner, "group-" + String(i).padStart(2, "0")));
        const unavailable = yield* publish(people.owner, "off-group");
        yield* patches.retire(unavailable.patchId, patchActor(people.owner));
        const foreign = yield* company();
        const hidden = yield* publish(foreign.owner, "foreign-section");
        const view = {
          presentation: "rows",
          priority: [created[52]!.patchId],
          sort: "patch",
          direction: "ascending"
        };
        const section = {
          id: "first",
          title: "First group",
          membership: {
            patchIds: [unavailable.patchId, hidden.patchId],
            rules: [{ kind: "pages", owner: "viewer" }]
          },
          view
        };
        const design = {
          version: 1,
          navigation: "top",
          search: "main",
          settings: "header",
          navigationOrder: ["patches"],
          catalog: {
            ...view,
            layout: [
              {
                sections: [
                  section,
                  {
                    ...section,
                    id: "second",
                    title: "Second group",
                    view: {
                      ...view,
                      presentation: "compact",
                      priority: [],
                      direction: "descending"
                    }
                  }
                ],
                widths: "equal"
              }
            ]
          }
        };
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const actor = { companyId: people.owner.companyId, userId: people.owner.id };
        const proposed = yield* store.propose(actor, {
          requestId: "group-paging-1",
          baseRevision: 0,
          design
        });
        const base = "/patches?workspace-preview=" + proposed.id;
        const slice = (html: string, id: string) =>
          html.split('id="catalog-section-' + id + '--region"')[1]!.split("</section>")[0]!;
        const names = (html: string) =>
          [...html.matchAll(/class="row-link" href="([^"]+)"/g)].map((m) =>
            m[1]!.split("?")[0]!.split("/").at(-1)
          );
        const first = yield* (yield* request(base, people.owner)).text;
        assert.strictEqual(names(slice(first, "first"))[0], created[52]!.name);
        assert.strictEqual(names(slice(first, "first")).length, 50);
        assert.notInclude(first, "foreign-section");
        assert.notInclude(first, 'href="/' + people.handle + "/off-group");
        const path = base + "&section.first.page=2&section.second.sort=updated";
        const paged = yield* (yield* request(path, people.owner)).text;
        assert.deepStrictEqual(
          names(slice(paged, "first")),
          created.slice(49, 52).map((patch) => patch.name)
        );
        assert.strictEqual(names(slice(paged, "second")).length, 50);
        const share = yield* (yield* request(path + "&share=" + created[49]!.name, people.owner))
          .text;
        assert.include(share, "section.first.page=2");
        assert.include(share, "section.second.sort=updated");
        assert.include(share, 'name="back" value="/patches?');
        const all = yield* (yield* request(base + "&catalog=all", people.owner)).text;
        assert.include(text(all), "Retired and deleted");
        const off = yield* (yield* request(base + "&show=off", people.owner)).text;
        assert.include(off, "/patches/" + unavailable.name + "/restore");
        const ownerContext = yield* store.context(actor);
        assert.deepStrictEqual(ownerContext.saved, { revision: 0, design: null });
        // The same viewer-relative rule follows the current person, across their separate previews.
        const memberPatch = yield* publish(people.member, "member-group");
        const memberActor = { companyId: people.member.companyId, userId: people.member.id };
        const memberProposal = yield* store.propose(memberActor, {
          requestId: "member-group-1",
          baseRevision: 0,
          design
        });
        const memberHtml = yield* (yield* request(
          "/patches?workspace-preview=" + memberProposal.id,
          people.member
        )).text;
        assert.deepStrictEqual(names(slice(memberHtml, "first")), [memberPatch.name]);
        const added = yield* publish(people.owner, "group-new");
        const latest = yield* (yield* request(base + "&q=group-new", people.owner)).text;
        assert.deepStrictEqual(names(slice(latest, "first")), [added.name]);
      })
  );

  it.effect(
    "composes mixed personal sections over shared actions and keeps the complete catalog reachable",
    () =>
      Effect.gen(function* () {
        const people = yield* company();
        const a = yield* publish(people.owner, "section-alpha");
        const b = yield* publish(people.member, "section-bravo");
        const view = { presentation: "grid", priority: [], sort: "patch", direction: "ascending" };
        const store = yield* WorkspaceDesigns.WorkspaceDesigns;
        const actor = { companyId: people.owner.companyId, userId: people.owner.id };
        const proposal = yield* store.propose(actor, {
          requestId: "mixed-sections-1",
          baseRevision: 0,
          design: {
            version: 1,
            navigation: "right",
            search: "main",
            settings: "header",
            navigationOrder: [],
            catalog: {
              ...view,
              layout: [
                {
                  sections: [
                    {
                      id: "daily",
                      title: "Daily work",
                      membership: {
                        patchIds: [b.patchId],
                        rules: [{ kind: "all", owner: "viewer" }]
                      },
                      view
                    },
                    {
                      id: "mine",
                      title: "My patches",
                      membership: { patchIds: [], rules: [{ kind: "all", owner: "viewer" }] },
                      view: { ...view, presentation: "compact" }
                    }
                  ],
                  widths: "wide-left"
                }
              ]
            }
          }
        });
        const url = "/patches?workspace-preview=" + proposal.id;
        const html = yield* (yield* request(url, people.owner)).text;
        assert.include(text(html), "Daily work");
        assert.include(text(html), "My patches");
        assert.include(html, 'class="catalog catalog-grid"');
        assert.include(html, 'class="catalog catalog-compact"');
        const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
        assert.strictEqual(new Set(ids).size, ids.length);
        assert.strictEqual(
          [...html.matchAll(/class="row-link" href="([^"]+)"/g)].filter((m) =>
            m[1]!.split("?")[0]!.endsWith("/" + a.name)
          ).length,
          2
        );
        assert.strictEqual(
          [...html.matchAll(/class="row-link" href="([^"]+)"/g)].filter((m) =>
            m[1]!.split("?")[0]!.endsWith("/" + b.name)
          ).length,
          1
        );
        assert.include(html, "catalog=all");
        const full = yield* (yield* request(url + "&catalog=all", people.owner)).text;
        assert.deepStrictEqual(
          [...full.matchAll(/class="row-link" href="([^"]+)"/g)].map((m) =>
            m[1]!.split("?")[0]!.split("/").at(-1)
          ),
          [a.name, b.name]
        );
        const missing = yield* (yield* request(url + "&q=section-bravo", people.owner)).text;
        assert.include(text(missing), "No matching patches in this section");
        assert.include(missing, b.name);
        yield* store.apply(actor, proposal.id);
        assert.include(yield* (yield* request("/patches", people.owner)).text, "Daily work");
        assert.notInclude(yield* (yield* request("/patches", people.member)).text, "Daily work");
      })
  );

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
