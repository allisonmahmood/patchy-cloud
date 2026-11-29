import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AttioSource from "../attio/Source.js";
import * as GithubTest from "../test/github.js";
import * as ImapTest from "../test/imap.js";
import * as NotionDouble from "../test/notion.js";
import * as PidgeonTest from "../test/pidgeon.js";
import { createCompany, post, send, services } from "../test/pages.js";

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
  it.effect("reviews a token that reaches less in its own words", () =>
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
        "<title>Replace token",
        "The new token would reach less",
        "Current token",
        "New token",
        "Access the new token would lose",
        "Projects",
        "Replace anyway"
      ])
        assert.include(html, part);
      assert.notInclude(html, NotionDouble.limitedToken);
    })
  );
});
