import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { installCommand } from "@patchy/api";
import { Deployment } from "@patchy/core";
import * as FrontDoor from "./FrontDoor.js";

const frontDoor = (deployment: Layer.Layer<Deployment.Deployment>) =>
  HttpRouter.serve(FrontDoor.layer, {
    disableLogger: true,
    disableListenLog: true
  }).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide([NodeServices.layer, deployment]),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ PATCHY_PUBLIC_BASE_URL: "https://patchy.example/" })
      )
    )
  );

const waitlist = "an approved spot on the waitlist";

it.layer(frontDoor(Deployment.layerPatchyCloud))("the front door", (it) => {
  it.effect("introduces Patchy to an agent without a session, with this instance's commands", () =>
    Effect.gen(function* () {
      const response = yield* (yield* HttpClient.HttpClient).get("/llms.txt");
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers["content-type"], "text/plain; charset=utf-8");
      assert.strictEqual(response.headers["cache-control"], "no-store");
      const text = yield* response.text;
      assert.include(
        text,
        `${installCommand("https://patchy.example", "posix")} && patchy login --api-url 'https://patchy.example' --json`
      );
      assert.include(text, "patchy.cmd login --api-url 'https://patchy.example' --json");
      assert.include(text, "Node.js 22.22.0");
      assert.include(text, "~/.agents/skills/patchy/SKILL.md");
      assert.include(text, waitlist);
      // Patchy updates Patchy Cloud.
      assert.notInclude(text, "## Updating");
      assert.notInclude(text, "update.sh");
    })
  );

  it.effect("serves the installer with the instance's base URL in place of its placeholder", () =>
    Effect.gen(function* () {
      const response = yield* (yield* HttpClient.HttpClient).get("/install.mjs");
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers["content-type"], "text/javascript; charset=utf-8");
      assert.strictEqual(response.headers["cache-control"], "no-store");
      const script = yield* response.text;
      assert.include(script, 'const base = "https://patchy.example";');
      assert.notInclude(script, "__PATCHY_PUBLIC_BASE_URL__");
    })
  );
});

it.layer(frontDoor(Deployment.layerSelfHosted({ reachesPatchysTeam: false })))(
  "a self-hosted instance's front door",
  (it) => {
    it.effect("names no waitlist, only the instance's own address", () =>
      Effect.gen(function* () {
        const text = yield* (yield* HttpClient.HttpClient)
          .get("/llms.txt")
          .pipe(Effect.flatMap((response) => response.text));
        assert.include(
          text,
          `${installCommand("https://patchy.example", "posix")} && patchy login --api-url 'https://patchy.example' --json`
        );
        assert.notInclude(text, "waitlist");
        // Each address, without the full stop of a sentence it ends.
        const named = (text.match(/https?:\/\/[^\s'/]+/g) ?? []).map((url) =>
          url.replace(/\.$/, "")
        );
        assert.deepStrictEqual([...new Set(named)], ["https://patchy.example"]);
      })
    );

    it.effect("says how to update the instance, the global CLI and a patch repo", () =>
      Effect.gen(function* () {
        const text = yield* (yield* HttpClient.HttpClient)
          .get("/llms.txt")
          .pipe(Effect.flatMap((response) => response.text));
        const updating = text.slice(text.indexOf("\n## Updating\n"));
        assert.isAbove(text.indexOf("\n## Updating\n"), text.indexOf("## Finish setup"));
        assert.include(
          updating,
          "in the folder with its `compose.yaml`:\n\n```sh\nsh update.sh\n```"
        );
        assert.include(updating, "`sh update.sh --restore backups/<folder>`");
        assert.include(updating, "a new Compose project with fresh volumes");
        // Any other install than compose.yaml's is updated by hand.
        assert.include(updating, "under Updating by hand");
        assert.notInclude(updating, "--yes");
        assert.include(updating, "people's password hashes among them");
        // The installer alone: no login, and no setup value a live line would carry.
        assert.include(
          updating,
          `macOS and Linux:\n\n\`\`\`sh\n${installCommand("https://patchy.example", "posix")}\n\`\`\``
        );
        assert.include(
          updating,
          `Windows PowerShell:\n\n\`\`\`powershell\n${installCommand("https://patchy.example", "powershell")}\n\`\`\``
        );
        assert.notInclude(updating, "patchy login");
        assert.notInclude(updating, "--setup");
        assert.isTrue(text.endsWith("Then run `pnpm patchy refresh` in each patch repo.\n"));
      })
    );
  }
);

const live = "abcdefghijklmnopqrstuvwxyz";
const picked: string[] = [];
const withPickup = HttpRouter.serve(
  FrontDoor.layer.pipe(
    Layer.provide(
      Layer.succeed(FrontDoor.SetupPickup)(
        FrontDoor.SetupPickup.of({
          pickUp: (value) =>
            value === "boom"
              ? Effect.die(new Error("down"))
              : Effect.sync(() => {
                  picked.push(value);
                  return value === live;
                })
        })
      )
    )
  ),
  { disableLogger: true, disableListenLog: true }
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide([NodeServices.layer, Deployment.layerPatchyCloud]),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ PATCHY_PUBLIC_BASE_URL: "https://patchy.example/" })
    )
  )
);

it.layer(withPickup)("the front door with a setup line", (it) => {
  it.effect("puts a live line's value in its login commands and keeps every other page plain", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const page = (query: string) =>
        client.get(`/llms.txt${query}`).pipe(Effect.flatMap((r) => r.text));
      const linked = yield* page(`?s=${live}`);
      assert.include(
        linked,
        `patchy login --api-url 'https://patchy.example' --setup '${live}' --json`
      );
      assert.include(
        linked,
        `patchy.cmd login --api-url 'https://patchy.example' --setup '${live}' --json`
      );
      assert.deepStrictEqual(picked, [live]);
      // Unknown, expired or failing lines get the plain page, so setup never breaks.
      for (const query of ["?s=unknown", "?s=boom", ""]) {
        const plain = yield* page(query);
        assert.include(plain, "patchy login --api-url 'https://patchy.example' --json");
        assert.notInclude(plain, "--setup");
      }
    })
  );
});
