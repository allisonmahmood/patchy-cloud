import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AttioSource from "../attio/Source.js";
import * as ConnectionStore from "../ConnectionStore.js";
import * as GithubTest from "../test/github.js";
import * as ImapTest from "../test/imap.js";
import * as NotionDouble from "../test/notion.js";
import * as PidgeonTest from "../test/pidgeon.js";
import { createCompany, follow, post, send, services } from "../test/pages.js";

const connectPath = "/settings/integrations/connect/notion";

it.layer(
  services(
    PidgeonTest.canned().layer,
    AttioSource.layer,
    ImapTest.offline,
    GithubTest.unconfigured,
    NotionDouble.layer
  )
)("Notion connection pages", (it) => {
  it.effect("asks to replace a token that reaches less anyway, in its own words", () =>
    Effect.gen(function* () {
      const owner = yield* createCompany("notion-loss");
      const connected = yield* send(
        connectPath,
        post(owner.user, {
          handle: "tasks",
          description: "Tasks and projects",
          key: NotionDouble.internalToken,
          access: "read"
        })
      );
      const path = connected.headers.get("location")!.split("?")[0]!;
      const review = yield* send(
        `${path}/rotate`,
        post(owner.user, { key: NotionDouble.limitedToken })
      );
      assert.strictEqual(review.status, 409);
      const html = yield* Effect.promise(() => review.text());
      for (const part of [
        'id="connection-dialog"',
        ">Replace token anyway?</h2>",
        "The new token can't read these",
        "Projects",
        "Cancel keeps the current token.",
        `href="${path}/settings" autofocus>Cancel</a>`
      ])
        assert.include(html, part);
      assert.match(html, /class="btn btn-danger"[^>]*><span>Replace anyway<\/span>/);
      assert.notInclude(html, NotionDouble.limitedToken);
    })
  );
  it.effect("after Replace anyway on a paused connection, says to resume before Refresh", () =>
    Effect.gen(function* () {
      const owner = yield* createCompany("notion-paused");
      const connected = yield* send(
        connectPath,
        post(owner.user, {
          handle: "tasks",
          description: "Tasks and projects",
          key: NotionDouble.internalToken,
          access: "read"
        })
      );
      const path = connected.headers.get("location")!.split("?")[0]!;
      const id = path.split("/").at(-1)!;
      const store = yield* ConnectionStore.ConnectionStore;
      yield* store.disconnect({ companyId: owner.company.id, userId: owner.user.id, id });
      const review = yield* send(
        `${path}/rotate`,
        post(owner.user, { key: NotionDouble.limitedToken })
      );
      const confirmation = (yield* Effect.promise(() => review.text())).match(
        /name="confirmation" value="([^"]+)"/
      )?.[1];
      assert.isString(confirmation);
      const replaced = yield* send(
        `${path}/rotate`,
        post(owner.user, { confirmation: confirmation! })
      );
      assert.strictEqual(replaced.headers.get("location"), `${path}?result=rotate-confirmed`);
      const overview = yield* follow(replaced, owner.user);
      assert.include(overview.html, "then resume the connection and choose Refresh");
      assert.strictEqual((yield* store.get(owner.company.id, id)).status, "disconnected");
    })
  );
});
