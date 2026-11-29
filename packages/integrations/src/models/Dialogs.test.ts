import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Models from "./Models.js";

/**
 * What the Models page's dialogs say, and where: each refusal under the field it is about, or
 * above the actions in focus; what Pause will stop; and the words a kind of role is shown.
 */

const models = "/settings/integrations/models";
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;

type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;

const setup = Effect.fn(function* (handle: string) {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const openai = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make("sk-dialogs")
  });
  const anthropic = yield* store.connectProvider({
    ...who,
    provider: "anthropic",
    credentials: Redacted.make("sk-ant-dialogs")
  });
  const azure = yield* store.connectProvider({
    ...who,
    provider: "azure-openai",
    credentials: Models.azureCredentials({ resource: "juniper-ai", key: "azure-dialogs" })
  });
  const role = (handle: string, kind: "decision" | "text", providerId: string, model: string) =>
    store.createRole({ ...who, handle, kind, description: "", providerId, model });
  return { owner, store, who, openai, anthropic, azure, role };
});

/** Live patches of the owner's, `count` of them, each declaring `role`. */
const declare = Effect.fn(function* (
  owner: Owner,
  prefix: string,
  count: number,
  role: { readonly id: string; readonly handle: string }
) {
  const sql = yield* SqlClient.SqlClient;
  for (let index = 1; index <= count; index++) {
    const name = `${prefix}-${String(index).padStart(2, "0")}`;
    const patchId = `${owner.company.handle}-${name}`;
    const versionId = `${patchId}-v1`;
    const manifest = JSON.stringify({
      uses: { assist: { kind: "models", handle: role.handle, id: role.id, revision: 1 } }
    });
    yield* sql`INSERT INTO patches (id, company_id, owner_user_id, title, name)
      VALUES (${patchId}, ${owner.company.id}, ${owner.user.id}, ${name}, ${name})`;
    yield* sql`INSERT INTO patch_versions (id, patch_id, version_number, object_key,
      content_hash, file_size, created_by_machine_token_id, owner_user_id, tier, release,
      manifest_version, wire_version, schema_revision, manifest, publish_key, payload_digest,
      publish_response, publish_status)
      VALUES (${versionId}, ${patchId}, 1, ${`models/${versionId}.html`}, 'test', 1,
        ${DEV_SEED.tokenId}, ${owner.user.id}, 2, 'test', 1, 1, 0, ${manifest}::jsonb,
        ${versionId}, 'test', '{}'::jsonb, 201)`;
    yield* sql`UPDATE patches SET current_version_id = ${versionId} WHERE id = ${patchId}`;
  }
});

/** A posted form's answer: its status and page. */
const submit = Effect.fn(function* (path: string, owner: Owner, fields: Record<string, string>) {
  const response = yield* Pages.send(path, Pages.post(owner.user, fields));
  return { status: response.status, html: yield* Effect.promise(() => response.text()) };
});
/** The dialog over a page, without the page behind it. */
const dialogOf = (html: string) =>
  html.slice(
    html.indexOf('<section class="dialog'),
    html.indexOf("</section>", html.indexOf('<section class="dialog'))
  );
/** The error a field shows, by its id, or undefined when it shows none. */
const errorAt = (html: string, id: string) =>
  html.match(new RegExp(`<p class="field-error" id="${id}-error">([^<]*)</p>`))?.[1];

it.layer(Pages.services(PidgeonSource.layer))("the Models page's dialogs", (it) => {
  it.effect(
    "Replace key puts its refusal under the value at fault, and keeps a resource its own",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, azure } = yield* setup("dialogs-keys");
        const spaced = yield* submit(record(openai.id, "rotate"), owner, { key: "sk two" });
        assert.strictEqual(spaced.status, 400);
        assert.include(errorAt(spaced.html, "connection-key") ?? "", "no spaces");
        const badName = yield* submit(record(azure.id, "rotate"), owner, {
          resource: "juniper-ai.openai.azure.com",
          key: "azure-next"
        });
        assert.include(errorAt(badName.html, "connection-resource") ?? "", "never a host");
        assert.isUndefined(errorAt(badName.html, "connection-key"));
        const badKey = yield* submit(record(azure.id, "rotate"), owner, {
          resource: "juniper-ai",
          key: "azure next"
        });
        assert.isDefined(errorAt(badKey.html, "connection-key"));
        assert.isUndefined(errorAt(badKey.html, "connection-resource"));
        // On Connect too, a missing key reads under the key, never under a name that was fine.
        const keyless = yield* submit("/settings/integrations/connect/azure-openai", owner, {
          resource: "juniper-other",
          key: "",
          handle: "other"
        });
        assert.isDefined(errorAt(keyless.html, "connection-key"));
        assert.isUndefined(errorAt(keyless.html, "connection-resource"));
        // Another resource is another provider: its roles would send their input elsewhere.
        const moved = yield* submit(record(azure.id, "rotate"), owner, {
          resource: "juniper-elsewhere",
          key: "azure-next"
        });
        assert.strictEqual(moved.status, 409);
        assert.include(
          errorAt(moved.html, "connection-resource") ?? "",
          "connect it as a new provider"
        );
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map(
            (item) => `${item.integration} ${item.credentialRevision}`
          ),
          [
            `anthropic 1`,
            `azure-openai ${azure.credentialRevision}`,
            `openai ${openai.credentialRevision}`
          ]
        );
        // The same resource with a new key is kept.
        const kept = yield* Pages.send(
          record(azure.id, "rotate"),
          Pages.post(owner.user, { resource: "juniper-ai", key: "azure-next" })
        );
        assert.strictEqual(kept.status, 303);
      })
  );

  it.effect("Edit reads a provider that can't serve its kind under Provider, with its words", () =>
    Effect.gen(function* () {
      const { owner, openai, anthropic, role } = yield* setup("dialogs-provider");
      const decision = yield* role("sorter", "decision", openai.id, "gpt-6-luna");
      const drawn = yield* Pages.read(record(decision.id, "edit"), owner.user);
      const refused = yield* submit(record(decision.id, "edit"), owner, {
        ...Pages.hidden(drawn.html),
        providerId: anthropic.id,
        model: "claude-haiku-5-5",
        description: "",
        audience: "company"
      });
      assert.strictEqual(refused.status, 400);
      assert.include(errorAt(refused.html, "role-provider") ?? "", "no decision models");
      // Its refused group takes the focus, so the reason is read first.
      assert.match(
        refused.html,
        /<div tabindex="-1" autofocus><div class="fieldset">[^]*?id="role-provider"/
      );
    })
  );

  it.effect("a NUL in a description is refused at the description, not a storage failure", () =>
    Effect.gen(function* () {
      const { owner, openai } = yield* setup("dialogs-nul");
      const refused = yield* submit(record(openai.id, "add-role"), owner, {
        handle: "nul-notes",
        kind: "text",
        description: "Notes\u0000here",
        model: "gpt-5-mini",
        audience: "company"
      });
      assert.strictEqual(refused.status, 400);
      assert.isDefined(errorAt(refused.html, "role-description"));
    })
  );

  it.effect(
    "Pause names whom it stops by its event's rule, at most ten with a count, and nothing for one paused already",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, role } = yield* setup("dialogs-pause");
        const busy = yield* role("busy", "text", openai.id, "gpt-5-mini");
        const resting = yield* role("resting", "text", openai.id, "gpt-5-mini");
        yield* declare(owner, "desk", 12, busy);
        yield* declare(owner, "quiet", 1, resting);
        // A role paused itself stops nothing more when its provider pauses.
        yield* store.changeModels({ ...who, id: resting.id, change: { kind: "pause" } });
        const asked = dialogOf(
          (yield* Pages.read(record(openai.id, "disconnect"), owner.user)).html
        );
        assert.include(asked, "These 12 live patches use it");
        assert.include(asked, "desk-10");
        assert.notInclude(asked, "desk-11");
        assert.include(asked, "And 2 more.");
        assert.notInclude(asked, "quiet-01");
        // Its event names the same patches.
        yield* Pages.send(record(openai.id, "disconnect"), Pages.post(owner.user));
        const paused = Pages.events.findLast(
          (event) => event.name === "models.changed" && event.companyId === who.companyId
        );
        assert.strictEqual(
          paused?.name === "models.changed" ? paused.properties.affected.length : 0,
          12
        );
        // Asked again, it says it's paused already.
        const again = dialogOf(
          (yield* Pages.read(record(openai.id, "disconnect"), owner.user)).html
        );
        assert.include(again, "paused already");
        assert.notInclude(again, "live patches use it");
      })
  );

  it.effect(
    "a role's model field shows the decision words only where the role is, or may be, a decision role",
    () =>
      Effect.gen(function* () {
        const { owner, openai, azure, role } = yield* setup("dialogs-hints");
        const adding = yield* Pages.read(record(azure.id, "add-role"), owner.user);
        assert.include(adding.html, "The deployment's name in Azure.");
        assert.include(adding.html, "which East US 2 isn");
        const text = yield* role("notes", "text", openai.id, "gpt-5-mini");
        const editingText = yield* Pages.read(record(text.id, "edit"), owner.user);
        assert.notInclude(editingText.html, "A decision role takes");
        const decision = yield* role("sorter", "decision", openai.id, "gpt-6-luna");
        const editingDecision = yield* Pages.read(record(decision.id, "edit"), owner.user);
        assert.include(editingDecision.html, "A decision role takes gpt-6-luna.");
      })
  );

  it.effect(
    "Add role types its name exactly, says once what can't change, and an incomplete form mentions no credentials",
    () =>
      Effect.gen(function* () {
        const { owner, openai } = yield* setup("dialogs-add");
        const adding = yield* Pages.read(record(openai.id, "add-role"), owner.user);
        assert.match(adding.html, /name="handle"[^>]*autocapitalize="none"/);
        assert.lengthOf(adding.html.match(/can.t change later/g) ?? [], 1);
        assert.include(adding.html, 'data-pending="Adding…"');
        const incomplete = yield* submit(record(openai.id, "add-role"), owner, { kind: "text" });
        assert.strictEqual(incomplete.status, 422);
        assert.include(incomplete.html, "Complete the form and submit it again.");
        assert.notInclude(incomplete.html, "Credentials");
        // A general refusal sits in core's refusal wrapper, in focus.
        assert.include(incomplete.html, '<div class="refusal" tabindex="-1" autofocus>');
      })
  );
});
