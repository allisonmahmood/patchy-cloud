import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import { Teams } from "@patchy/companies";
import { idFor } from "@patchy/core";
import { RuntimeLog } from "@patchy/runtime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";

/**
 * The Models page as an admin and a member see it, over the real store with the switch on, as in
 * every test: providers connected through the shared frame, roles added and changed in dialogs,
 * and each refusal read on the page.
 */

const models = "/settings/integrations/models";
const connectPath = (provider: string) => `/settings/integrations/connect/${provider}`;
/** A dialog over the page, and the address it posts to. */
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;

type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const providersOf = (owner: Owner) =>
  Effect.gen(function* () {
    return yield* (yield* ConnectionStore.ConnectionStore).providers(owner.company.id);
  });
const rolesOf = (owner: Owner) =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore.ConnectionStore;
    return (yield* store.list(owner.company.id)).filter(
      (connection): connection is ConnectionStore.ModelsConnection =>
        connection.integration === "models"
    );
  });
/** Each `models.changed` the company reported, as `change integration [affected]`. */
const changes = (owner: Owner) =>
  Pages.events.flatMap((event) =>
    event.name === "models.changed" && event.companyId === owner.company.id
      ? [
          `${event.properties.change} ${event.properties.integration} [${event.properties.affected.join(", ")}]`
        ]
      : []
  );

/** Connects `provider` through its connect page as `owner`, answering where it landed. */
const connect = Effect.fn(function* (
  owner: Owner,
  provider: string,
  fields: Record<string, string>
) {
  const response = yield* Pages.send(connectPath(provider), Pages.post(owner.user, fields));
  assert.strictEqual(response.status, 303);
  const providers = yield* providersOf(owner);
  const connected = providers.find(
    (item) => item.integration === provider && item.handle === (fields.handle ?? "main")
  )!;
  assert.strictEqual(
    response.headers.get("location"),
    `${models}?result=connect#${idFor("provider", connected.id)}`
  );
  return connected;
});

/** A live patch of the owner's whose current version declares `role`. */
const declare = Effect.fn(function* (
  owner: Owner,
  name: string,
  role: ConnectionStore.ModelsConnection
) {
  const sql = yield* SqlClient.SqlClient;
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
      ${DEV_SEED.tokenId}, ${owner.user.id}, 2, 'test', 1, 1, 0, ${manifest}::jsonb, ${versionId},
      'test', '{}'::jsonb, 201)`;
  yield* sql`UPDATE patches SET current_version_id = ${versionId} WHERE id = ${patchId}`;
});

it.layer(Pages.services(PidgeonSource.layer))("the Models page", (it) => {
  it.effect(
    "an admin connects each provider through the shared frame, a second of a type by name, and never sees a key again",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("models-page-connect");
        // With nothing connected, the page lists the providers to connect.
        const empty = yield* Pages.read(models, owner.user);
        assert.strictEqual(empty.status, 200);
        assert.include(empty.html, "Nothing connected yet");
        for (const provider of ["openai", "anthropic", "azure-openai", "bedrock", "openrouter"])
          assert.include(empty.html, `href="${connectPath(provider)}"`);
        assert.include(empty.html, "Decision and text roles");
        assert.include(empty.html, "Text roles");

        // The shared frame with OpenAI's own words, no Name it, and Test and connect: the key is
        // checked, for free, before it is kept.
        const form = yield* Pages.read(connectPath("openai"), owner.user);
        assert.strictEqual(form.status, 200);
        assert.include(form.html, "Connect OpenAI");
        assert.include(form.html, "Calls spend on this key, and Patchy sets no spend ceiling.");
        assert.include(
          form.html,
          "OpenAI keeps text response application state for at least 30 days by default"
        );
        assert.include(form.html, `<a class="ph-parent" href="${models}">`);
        assert.notInclude(form.html, "Name it");
        assert.include(form.html, "Test and connect");
        assert.include(form.html, `action="${connectPath("openai")}"`);

        // A key no header can carry is the store's refusal, under its field, and nothing is kept.
        const spaced = yield* Pages.send(
          connectPath("openai"),
          Pages.post(owner.user, { key: "sk-has a-space" })
        );
        assert.strictEqual(spaced.status, 400);
        const spacedHtml = yield* Effect.promise(() => spaced.text());
        assert.match(spacedHtml, /id="connection-key"[^>]*aria-invalid="true"/);
        assert.include(spacedHtml, "(invalid_credentials)");
        assert.notInclude(spacedHtml, "sk-has a-space");
        assert.lengthOf(yield* providersOf(owner), 0);
        // A key the provider's check refuses reads under the key, in Patchy's words, and nothing
        // is kept.
        const refusedKey = yield* Pages.send(
          connectPath("openai"),
          Pages.post(owner.user, { key: "sk-refused-[fake:key]" })
        );
        assert.strictEqual(refusedKey.status, 400);
        const refusedHtml = yield* Effect.promise(() => refusedKey.text());
        assert.match(refusedHtml, /id="connection-key"[^>]*aria-invalid="true"/);
        assert.include(refusedHtml, "OpenAI doesn't accept this key. (key_check_refused)");
        assert.notInclude(refusedHtml, "sk-refused");
        assert.lengthOf(yield* providersOf(owner), 0);

        const openai = yield* connect(owner, "openai", { key: "sk-models-page-key" });
        const page = yield* Pages.read(`${models}?result=connect`, owner.user);
        assert.include(page.html, '<span class="row-name">OpenAI</span>');
        assert.include(page.html, "Provider connected.");
        assert.include(page.html, `href="${dialog(openai.id, "add-role")}"`);
        assert.notInclude(page.html, "sk-models-page-key");

        yield* connect(owner, "anthropic", { key: "sk-ant-models-page" });
        // Azure takes its resource's name, never a host: the refusal reads under the name and
        // keeps what was typed but the key.
        const host = yield* Pages.send(
          connectPath("azure-openai"),
          Pages.post(owner.user, {
            resource: "juniper.openai.azure.com",
            key: "azure-models-page-key"
          })
        );
        assert.strictEqual(host.status, 400);
        const hostHtml = yield* Effect.promise(() => host.text());
        assert.match(
          hostHtml,
          /id="connection-resource"[^>]*aria-invalid="true"[^>]*value="juniper\.openai\.azure\.com"/
        );
        assert.notInclude(hostHtml, "azure-models-page-key");
        yield* connect(owner, "azure-openai", {
          resource: "juniper-ai",
          key: "azure-models-page-key"
        });

        // A second OpenAI key asks for a name beside its key, and refuses the first one's.
        const second = yield* Pages.read(connectPath("openai"), owner.user);
        assert.include(second.html, 'id="connection-handle"');
        assert.include(second.html, `<a class="ph-parent" href="${models}?connect">`);
        const taken = yield* Pages.send(
          connectPath("openai"),
          Pages.post(owner.user, { key: "sk-second", handle: "main" })
        );
        assert.strictEqual(taken.status, 409);
        assert.match(
          yield* Effect.promise(() => taken.text()),
          /id="connection-handle"[^>]*aria-invalid="true"/
        );
        yield* connect(owner, "openai", { key: "sk-second", handle: "backup" });

        const all = yield* Pages.read(models, owner.user);
        for (const title of ["OpenAI", "OpenAI · backup", "Anthropic", "Azure OpenAI"])
          assert.include(all.html, `<span class="row-name">${title}</span>`);
        assert.include(all.html, "4 providers");
        assert.deepStrictEqual(changes(owner), [
          "connected openai []",
          "connected anthropic []",
          "connected azure-openai []",
          "connected openai []"
        ]);
        // Connect a provider lists them again, with how many of each the company has.
        const providers = yield* Pages.read(`${models}?connect`, owner.user);
        assert.include(providers.html, "Decision and text roles · 2 connected");
      })
  );

  it.effect(
    "connects Amazon Bedrock by region and access key, each refusal under the value at fault",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("models-page-bedrock");
        const form = yield* Pages.read(connectPath("bedrock"), owner.user);
        assert.include(form.html, "Connect Amazon Bedrock");
        assert.include(form.html, "bedrock:InvokeModel");
        assert.include(form.html, "the account's default project");
        assert.include(form.html, "An AWS budget only alerts");
        for (const id of [
          "connection-region",
          "connection-accessKeyId",
          "connection-secretAccessKey"
        ])
          assert.include(form.html, `id="${id}"`);
        const values = {
          region: "eu-west-1",
          accessKeyId: "AKIAIOSFODNN7EXAMPLE",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
        };
        for (const [field, fields] of [
          ["region", { ...values, region: "bedrock-runtime.eu-west-1.amazonaws.com" }],
          ["accessKeyId", { ...values, accessKeyId: "ASIAIOSFODNN7EXAMPLE" }],
          ["accessKeyId", { ...values, accessKeyId: "AKIA" }],
          ["secretAccessKey", { ...values, secretAccessKey: " " }]
        ] as const) {
          const refused = yield* Pages.send(connectPath("bedrock"), Pages.post(owner.user, fields));
          assert.strictEqual(refused.status, 400, field);
          const html = yield* Effect.promise(() => refused.text());
          assert.include(html, `id="connection-${field}-error"`, field);
          assert.notInclude(html, values.secretAccessKey);
        }
        assert.lengthOf(yield* providersOf(owner), 0);
        yield* connect(owner, "bedrock", values);
        const page = yield* Pages.read(models, owner.user);
        assert.include(page.html, '<span class="row-name">Amazon Bedrock</span>');
        assert.notInclude(page.html, values.secretAccessKey);
        // Bedrock serves text roles alone.
        const [bedrock] = yield* providersOf(owner);
        const offered = yield* Pages.read(dialog(bedrock!.id, "add-role"), owner.user);
        assert.include(offered.html, 'value="text"');
        assert.notInclude(offered.html, 'value="decision"');
      })
  );

  it.effect(
    "connects OpenRouter by its key in its own words, and refuses an id it won't map in that reason's words, on Add role and on Edit",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("models-page-openrouter");
        /** The error a field shows, by its id. */
        const errorAt = (html: string, id: string) =>
          html.match(new RegExp(`<p class="field-error" id="${id}-error">([^<]*)</p>`))?.[1];
        const form = yield* Pages.read(connectPath("openrouter"), owner.user);
        assert.include(form.html, "Connect OpenRouter");
        assert.include(
          form.html,
          '<p class="prose">In OpenRouter, make an API key for Patchy. A management key can\'t call models.</p>'
        );
        assert.notInclude(form.html, "privacy settings first");
        assert.include(form.html, "Calls spend on this key, and Patchy sets no spend ceiling.");
        assert.include(
          form.html,
          "The limits are the ones set in OpenRouter on the key and its workspace, and charges on the account's own provider keys count toward them only when that is switched on."
        );
        // What the account's own settings decide, as lines of Once connected after the frame's
        // own, and its one caveat.
        assert.deepStrictEqual(
          [...form.html.matchAll(/<li class="can-(yes|no)">.*?<span>([^<]*)<\/span><\/li>/g)].map(
            ([, can, text]) => `${can} ${text}`
          ),
          [
            "yes Every member reads its models' answers through patches that use it",
            "yes Builders' agents read it while they build, as themselves",
            "yes Guests of those patches too, unless you block guests",
            "yes A call may go to more than one upstream provider",
            "yes Calls may search the web where the workspace turns search on, or the model is built to search",
            "no Nothing sent to a model, or answered, is kept by Patchy",
            "no Patchy sends no data-policy field"
          ]
        );
        assert.include(
          form.html,
          '<p class="meta">Keeping prompts and training on them are separate settings in OpenRouter.</p>'
        );
        assert.notInclude(form.html, "whether those may keep or train on it");
        assert.notInclude(form.html, "Name it");
        assert.include(form.html, 'id="connection-key"');
        // A key no header can carry is refused under it, and nothing is kept.
        const spaced = yield* Pages.send(
          connectPath("openrouter"),
          Pages.post(owner.user, { key: "sk-or-v1 spaced" })
        );
        assert.strictEqual(spaced.status, 400);
        const spacedHtml = yield* Effect.promise(() => spaced.text());
        assert.isDefined(errorAt(spacedHtml, "connection-key"));
        assert.notInclude(spacedHtml, "sk-or-v1 spaced");
        assert.lengthOf(yield* providersOf(owner), 0);
        const router = yield* connect(owner, "openrouter", { key: "sk-or-v1-models-page" });

        // Both kinds, and any id OpenRouter's rule takes: it lists no models of its own. Under
        // Kind, describing each choice, it says its decisions are alpha.
        const offered = yield* Pages.read(dialog(router.id, "add-role"), owner.user);
        assert.include(offered.html, 'value="decision"');
        assert.include(offered.html, 'value="text"');
        const alpha =
          '<legend class="field-label">Kind</legend><p class="field-hint" id="role-kind-hint">OpenRouter marks decisions alpha.</p>';
        assert.include(offered.html, alpha);
        assert.lengthOf(
          offered.html.match(/type="radio" name="kind"[^>]*aria-describedby="role-kind-hint"/g) ??
            [],
          2
        );
        const add = (providerId: string, handle: string, kind: string, model: string) =>
          Effect.gen(function* () {
            const response = yield* Pages.send(
              record(providerId, "add-role"),
              Pages.post(owner.user, { handle, kind, description: "", model, audience: "company" })
            );
            return { status: response.status, html: yield* Effect.promise(() => response.text()) };
          });
        // One id of each reason, refused under Model in its own words.
        const reasons = [
          ["gpt-5-mini", "its author and slug"],
          ["openai/gpt-5-mini:online", ":online"],
          ["openrouter/auto", "OpenRouter's own routers and tools"],
          ["openai/auto", "one model, not a router"]
        ] as const;
        for (const [model, words] of reasons) {
          const refused = yield* add(router.id, "refused", "text", model);
          assert.strictEqual(refused.status, 400, model);
          assert.include(errorAt(refused.html, "role-model") ?? "", words, model);
        }
        // An id no provider names a model by reads as it does everywhere, not as OpenRouter's rule.
        const malformed = "openai/gpt 5";
        const plainWords = "no spaces and at most 200 characters";
        const misformed = yield* add(router.id, "refused", "text", malformed);
        assert.strictEqual(misformed.status, 400);
        assert.include(errorAt(misformed.html, "role-model") ?? "", plainWords);
        assert.lengthOf(yield* rolesOf(owner), 0);
        for (const [handle, kind, model] of [
          ["triage", "decision", "typesafe/jev-1.14"],
          ["writer", "text", "openai/gpt-5-mini"]
        ] as const)
          assert.strictEqual((yield* add(router.id, handle, kind, model)).status, 303, handle);

        /** Edit's answer for `role` moved to `providerId` with `model`, from the form it draws. */
        const edit = (role: ConnectionStore.ModelsConnection, providerId: string, model: string) =>
          Effect.gen(function* () {
            const drawn = yield* Pages.read(dialog(role.id, "edit"), owner.user);
            const response = yield* Pages.send(
              record(role.id, "edit"),
              Pages.post(owner.user, {
                ...Pages.hidden(drawn.html),
                providerId,
                model,
                description: "",
                audience: "company"
              })
            );
            return { status: response.status, html: yield* Effect.promise(() => response.text()) };
          });
        const writer = (yield* rolesOf(owner)).find((item) => item.handle === "writer")!;
        for (const [model, words] of reasons) {
          const refused = yield* edit(writer, router.id, model);
          assert.strictEqual(refused.status, 400, model);
          assert.include(errorAt(refused.html, "role-model") ?? "", words, model);
        }
        const editMisformed = yield* edit(writer, router.id, malformed);
        assert.strictEqual(editMisformed.status, 400);
        assert.strictEqual(
          errorAt(editMisformed.html, "role-model"),
          errorAt(misformed.html, "role-model")
        );
        // Moved onto OpenRouter keeping a name its rule refuses, a role is refused at once, never
        // asked whether that is its name there too.
        const openai = yield* connect(owner, "openai", { key: "sk-models-page-moves" });
        // OpenAI offers decisions too, and says nothing under Kind.
        const openaiOffered = yield* Pages.read(dialog(openai.id, "add-role"), owner.user);
        assert.include(openaiOffered.html, 'value="decision"');
        assert.notInclude(openaiOffered.html, "role-kind-hint");
        assert.notInclude(openaiOffered.html, "marks decisions alpha");
        const anthropic = yield* connect(owner, "anthropic", { key: "sk-ant-models-page-moves" });
        assert.strictEqual((yield* add(openai.id, "noted", "text", "gpt-5-mini")).status, 303);
        // A name Anthropic hasn't, which its save would refuse: made in the store, as a role
        // kept from before.
        yield* (yield* ConnectionStore.ConnectionStore).createRole({
          companyId: owner.company.id,
          userId: owner.user.id,
          handle: "routed",
          kind: "text",
          description: "",
          providerId: anthropic.id,
          model: "openai/auto"
        });
        const byHandle = (handle: string) =>
          Effect.map(rolesOf(owner), (roles) => roles.find((item) => item.handle === handle)!);
        for (const [handle, words] of [
          ["noted", "its author and slug"],
          ["routed", "one model, not a router"]
        ] as const) {
          const role = yield* byHandle(handle);
          const moved = yield* edit(role, router.id, role.role.model);
          assert.strictEqual(moved.status, 400, handle);
          assert.include(errorAt(moved.html, "role-model") ?? "", words, handle);
          assert.notInclude(moved.html, "Save again", handle);
        }
        // By its author and slug, it moves.
        assert.strictEqual(
          (yield* edit(yield* byHandle("noted"), router.id, "openai/gpt-5-mini")).status,
          303
        );
        // On a provider that lists its models, as OpenAI does for decisions, an id that isn't one
        // is refused for that, before any other rule: it says what the role takes.
        assert.strictEqual(
          (yield* add(openai.id, "decider", "decision", "gpt-6-luna")).status,
          303
        );
        const unlisted = yield* edit(yield* byHandle("decider"), openai.id, "gpt 6 luna");
        assert.strictEqual(unlisted.status, 400);
        assert.include(unlisted.html, "(model_not_served)");
        assert.include(errorAt(unlisted.html, "role-model") ?? "", "takes gpt-6-luna");
        assert.deepStrictEqual(
          (yield* rolesOf(owner))
            .map(
              (item) => `${item.handle} ${item.role.providerId === router.id} ${item.role.model}`
            )
            .sort(),
          [
            "decider false gpt-6-luna",
            "noted true openai/gpt-5-mini",
            "routed false openai/auto",
            "triage true typesafe/jev-1.14",
            "writer true openai/gpt-5-mini"
          ]
        );
      })
  );

  it.effect(
    "adds roles of the kinds a provider serves with their audience and guests, and edits one past a warning",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("models-page-roles");
        const team = yield* (yield* Teams.Teams).create({
          companyId: owner.company.id,
          actorId: owner.user.id,
          name: "Support"
        });
        const openai = yield* connect(owner, "openai", { key: "sk-roles" });
        const anthropic = yield* connect(owner, "anthropic", { key: "sk-ant-roles" });

        // Anthropic has no decision models, so its dialog offers text alone, and the store
        // refuses a decision role there under Kind.
        const offered = yield* Pages.read(dialog(anthropic.id, "add-role"), owner.user);
        assert.include(offered.html, 'value="text"');
        assert.notInclude(offered.html, 'value="decision"');
        const both = yield* Pages.read(dialog(openai.id, "add-role"), owner.user);
        assert.include(both.html, 'value="decision"');
        assert.include(both.html, "A decision role takes gpt-6-luna.");
        const refusedKind = yield* Pages.send(
          record(anthropic.id, "add-role"),
          Pages.post(owner.user, {
            handle: "sorter",
            kind: "decision",
            description: "",
            model: "claude-haiku-5-5",
            audience: "company"
          })
        );
        assert.strictEqual(refusedKind.status, 400);
        const refusedHtml = yield* Effect.promise(() => refusedKind.text());
        assert.include(refusedHtml, 'id="role-kind-error"');
        assert.include(refusedHtml, 'value="sorter"');
        // A typo in the model, and a team that isn't the company's, are each refused at their field.
        const badModel = yield* Pages.send(
          record(openai.id, "add-role"),
          Pages.post(owner.user, {
            handle: "triage",
            kind: "decision",
            description: "",
            model: "gpt 6 luna",
            audience: "company"
          })
        );
        assert.strictEqual(badModel.status, 400);
        assert.match(
          yield* Effect.promise(() => badModel.text()),
          /id="role-model"[^>]*aria-invalid="true"/
        );
        const strangers = yield* Pages.send(
          record(openai.id, "add-role"),
          Pages.post(owner.user, {
            handle: "triage",
            kind: "decision",
            description: "",
            model: "gpt-6-luna",
            audience: "teams",
            teamIds: "team_of_nobody"
          })
        );
        assert.strictEqual(strangers.status, 422);
        assert.include(
          yield* Effect.promise(() => strangers.text()),
          'id="connection-audience-error"'
        );
        assert.lengthOf(yield* rolesOf(owner), 0);

        const added = yield* Pages.send(
          record(openai.id, "add-role"),
          Pages.post(owner.user, {
            handle: "triage",
            kind: "decision",
            description: "Sorts requests",
            model: "gpt-6-luna",
            audience: "teams",
            teamIds: team.id,
            blockGuests: "1"
          })
        );
        assert.strictEqual(added.status, 303);
        const [role] = yield* rolesOf(owner);
        assert.strictEqual(
          added.headers.get("location"),
          `${models}?result=add-role#${idFor("role", role!.id)}`
        );
        assert.deepInclude(role, { handle: "triage", blockGuests: true, status: "connected" });
        assert.deepInclude(role!.role, { kind: "decision", model: "gpt-6-luna" });
        const store = yield* ConnectionStore.ConnectionStore;
        assert.deepStrictEqual(yield* store.audience(owner.company.id, role!.id), {
          kind: "teams",
          teamIds: [team.id]
        });
        const listed = yield* Pages.read(models, owner.user);
        assert.include(listed.html, `id="${idFor("role", role!.id)}"`);
        assert.include(listed.html, "models/triage");
        assert.include(listed.html, "<code>gpt-6-luna</code>");

        // Edit shows its name and kind fixed, offers only providers that decide, and names the
        // patches that follow it.
        const backup = yield* connect(owner, "openai", {
          key: "sk-roles-backup",
          handle: "backup"
        });
        yield* store.setAudience({
          companyId: owner.company.id,
          userId: owner.user.id,
          id: role!.id,
          audience: { kind: "company" }
        });
        yield* declare(owner, "request-desk", role!);
        const editing = yield* Pages.read(dialog(role!.id, "edit"), owner.user);
        assert.include(editing.html, "Edit models/triage");
        assert.include(editing.html, `<option value="${backup.id}">OpenAI · backup</option>`);
        assert.notInclude(editing.html, `value="${anthropic.id}"`);
        assert.include(editing.html, "These patches follow the change from their next call:");
        assert.include(editing.html, "request-desk");

        // Narrowing to a team the patch's owner isn't on warns first and changes nothing.
        const edit = {
          providerId: backup.id,
          model: "gpt-6-luna",
          description: "Sorts every request",
          audience: "teams",
          teamIds: team.id
        };
        const warned = yield* Pages.send(
          record(role!.id, "edit"),
          Pages.post(owner.user, { ...Pages.hidden(editing.html), ...edit })
        );
        assert.strictEqual(warned.status, 409);
        const warnedHtml = yield* Effect.promise(() => warned.text());
        assert.include(warnedHtml, "These patches stop reaching it on their next call");
        assert.include(warnedHtml, "Save anyway");
        assert.deepInclude((yield* rolesOf(owner))[0]!.role, { providerId: openai.id });
        assert.strictEqual((yield* rolesOf(owner))[0]!.description, "Sorts requests");

        const saved = yield* Pages.send(
          record(role!.id, "edit"),
          Pages.post(owner.user, { ...Pages.hidden(warnedHtml), ...edit })
        );
        assert.strictEqual(saved.status, 303);
        const [edited] = yield* rolesOf(owner);
        assert.deepInclude(edited!.role, { providerId: backup.id, model: "gpt-6-luna" });
        assert.deepInclude(edited, { description: "Sorts every request", blockGuests: false });
        assert.deepStrictEqual(changes(owner), [
          "connected openai []",
          "connected anthropic []",
          "created models []",
          "connected openai []",
          "remapped models [request-desk]"
        ]);
      })
  );

  it.effect(
    "pauses and resumes, and refuses deleting a provider roles use or a role a patch declares, offering Pause",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("models-page-stops");
        const store = yield* ConnectionStore.ConnectionStore;
        const who = { companyId: owner.company.id, userId: owner.user.id };
        const openai = yield* connect(owner, "openai", { key: "sk-stops" });
        const used = yield* store.createRole({
          ...who,
          handle: "writer",
          kind: "text",
          description: "",
          providerId: openai.id,
          model: "gpt-5-mini"
        });
        const spare = yield* store.createRole({
          ...who,
          handle: "spare",
          kind: "text",
          description: "",
          providerId: openai.id,
          model: "gpt-5-mini"
        });
        yield* declare(owner, "reply-desk", used);

        // Pausing the provider names the patches that get an error, then stops every role on it.
        const asked = yield* Pages.read(dialog(openai.id, "disconnect"), owner.user);
        assert.include(asked.html, "Pause OpenAI?");
        assert.include(asked.html, "This live patch declares it:");
        assert.include(asked.html, "reply-desk");
        assert.strictEqual(
          (yield* Pages.send(record(openai.id, "disconnect"), Pages.post(owner.user))).status,
          303
        );
        const paused = yield* Pages.read(models, owner.user);
        assert.include(paused.html, "Paused, so its roles are stopped");
        assert.include(paused.html, '<span class="badge">Stopped</span>');
        assert.include(paused.html, `action="${record(openai.id, "reconnect")}"`);
        // A paused provider keeps its key and stays paused through Replace key.
        const replaced = yield* Pages.send(
          record(openai.id, "rotate"),
          Pages.post(owner.user, {
            ...Pages.hidden((yield* Pages.read(dialog(openai.id, "rotate"), owner.user)).html),
            key: "sk-stops-replaced"
          })
        );
        assert.strictEqual(replaced.status, 303);
        assert.strictEqual((yield* providersOf(owner))[0]!.status, "disconnected");
        yield* Pages.send(record(openai.id, "reconnect"), Pages.post(owner.user));
        assert.strictEqual((yield* providersOf(owner))[0]!.status, "connected");

        // A provider roles use names them, and Delete is refused with nothing gone.
        const providerInUse = yield* Pages.read(dialog(openai.id, "delete"), owner.user);
        assert.include(providerInUse.html, "OpenAI is in use");
        assert.include(providerInUse.html, "models/spare, models/writer use this provider");
        assert.include(providerInUse.html, `href="${dialog(openai.id, "disconnect")}"`);
        assert.notInclude(providerInUse.html, "Delete OpenAI</button>");
        const refusedProvider = yield* Pages.send(
          record(openai.id, "delete"),
          Pages.post(owner.user)
        );
        assert.strictEqual(refusedProvider.status, 409);
        assert.lengthOf(yield* providersOf(owner), 1);

        // A role a patch declares names it and offers Pause; one nothing declares goes.
        const roleInUse = yield* Pages.read(dialog(used.id, "delete"), owner.user);
        assert.include(roleInUse.html, "models/writer is in use");
        assert.include(roleInUse.html, "Used by reply-desk, so it can't be deleted.");
        assert.include(roleInUse.html, `href="${dialog(used.id, "disconnect")}"`);
        const refusedRole = yield* Pages.send(record(used.id, "delete"), Pages.post(owner.user));
        assert.strictEqual(refusedRole.status, 409);
        assert.lengthOf(yield* rolesOf(owner), 2);

        yield* Pages.send(record(used.id, "disconnect"), Pages.post(owner.user));
        assert.include(
          (yield* Pages.read(models, owner.user)).html,
          '<span class="badge">Paused</span>'
        );
        yield* Pages.send(record(used.id, "reconnect"), Pages.post(owner.user));
        const spareGone = yield* Pages.send(record(spare.id, "delete"), Pages.post(owner.user));
        assert.strictEqual(spareGone.headers.get("location"), `${models}?result=delete`);
        assert.deepStrictEqual(
          (yield* rolesOf(owner)).map((role) => role.handle),
          ["writer"]
        );
        assert.deepStrictEqual(changes(owner), [
          "connected openai []",
          "paused openai [reply-desk]",
          "key_replaced openai [reply-desk]",
          "resumed openai [reply-desk]",
          "paused models [reply-desk]",
          "resumed models [reply-desk]",
          "deleted models []"
        ]);
      })
  );

  it.effect(
    "shows each role's last 7 days in its row and every role's in the header, and opens its calls with their tokens",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("models-page-week");
        const store = yield* ConnectionStore.ConnectionStore;
        const journal = yield* RuntimeLog.RuntimeLog;
        const openai = yield* connect(owner, "openai", { key: "sk-week" });
        const who = { companyId: owner.company.id, userId: owner.user.id };
        const role = (handle: string) =>
          store.createRole({
            ...who,
            handle,
            kind: "text",
            description: "",
            providerId: openai.id,
            model: "gpt-5-mini"
          });
        const writer = yield* role("week-writer");
        const quiet = yield* role("week-quiet");
        const calls = (id: string) => `href="${dialog(id, "calls")}"`;
        // Before any call: none in the header, each row saying so, its patches kept for Edit.
        const before = (yield* Pages.read(models, owner.user)).html;
        assert.include(before, "0 calls in 7 days");
        assert.include(before, "Last 7 days");
        assert.notInclude(before, "Used by");
        assert.include(before, `<a ${calls(writer.id)}>No calls in 7 days</a>`);

        // A dev call answered, and a patch's call its provider refused.
        yield* declare(owner, "week-desk", writer);
        const patchId = `${owner.company.handle}-week-desk`;
        const begun = {
          companyId: owner.company.id,
          userId: owner.user.id,
          op: "models.generate",
          resource: null,
          connectionId: writer.id,
          deadlineMs: 30_000
        };
        yield* journal.begin({
          ...begun,
          credentialKind: "machine",
          machine: { id: "tok_week", name: "Week laptop" },
          patchId: null,
          versionId: null,
          correlationId: "week-dev"
        });
        yield* journal.finish({
          correlationId: "week-dev",
          outcome: "success",
          durationMs: 900,
          rowCount: null,
          model: "gpt-5-mini",
          inputTokens: 1_200,
          outputTokens: 340
        });
        yield* journal.begin({
          ...begun,
          credentialKind: "session",
          patchId,
          versionId: `${patchId}-v1`,
          correlationId: "week-failed"
        });
        yield* journal.finish({
          correlationId: "week-failed",
          outcome: "failure",
          outcomeCode: "source_rate_limited",
          durationMs: 200,
          rowCount: null,
          model: "gpt-5-mini",
          inputTokens: null,
          outputTokens: null
        });
        const count = (failed: boolean, inputTokens: number | null, outputTokens: number | null) =>
          store.countModelCall({
            companyId: owner.company.id,
            roleId: writer.id,
            failed,
            inputTokens,
            outputTokens
          });
        yield* count(false, 1_200, 340);
        yield* count(true, null, null);

        const page = (yield* Pages.read(models, owner.user)).html;
        assert.include(page, "2 calls in 7 days");
        assert.include(page, `<a ${calls(writer.id)}>2 calls · 1 failed</a>`);
        // The one call neither side was reported for, said once.
        assert.include(page, "Tokens 1,200 in · 340 out, each unknown for 1 call");
        // Its menu opens the same calls, wherever its row's count isn't.
        assert.match(
          page,
          new RegExp(`href="${escapeRegExp(dialog(writer.id, "calls"))}"[^>]*>Calls<`)
        );
        assert.include(page, `<a ${calls(quiet.id)}>No calls in 7 days</a>`);
        // The patch using the role stays in its Edit.
        assert.include(
          (yield* Pages.read(dialog(writer.id, "edit"), owner.user)).html,
          "week-desk"
        );

        // Its calls, over the page, as every connection's Calls tab lists them, with tokens.
        const opened = yield* Pages.read(dialog(writer.id, "calls"), owner.user);
        assert.strictEqual(opened.status, 200);
        assert.include(opened.html, "Calls to models/week-writer");
        assert.include(
          opened.html,
          "Last 7 days: 2 calls · 1 failed. Tokens 1,200 in · 340 out, each unknown for 1 call."
        );
        assert.include(opened.html, '<h3 class="section-title">Latest calls</h3>');
        assert.include(opened.html, 'aria-label="Calls"');
        assert.include(opened.html, "patchy dev on Week laptop");
        assert.include(opened.html, ">Dev<");
        assert.include(opened.html, "week-desk");
        assert.include(opened.html, "1,200 in · 340 out");
        assert.include(opened.html, "unknown in · unknown out");
        assert.include(opened.html, "source_rate_limited");
        assert.include(opened.html, "<dt>Model</dt><dd><code>gpt-5-mini</code></dd>");
        assert.include(opened.html, "2 calls in 7 days", "the page under it");
        // A role no call reached says so plainly; an address naming no role is no dialog.
        const none = (yield* Pages.read(dialog(quiet.id, "calls"), owner.user)).html;
        assert.include(none, "No calls in the last 7 days.");
        assert.include(none, "No calls yet");
        assert.include(none, "never what was sent or what came back");
        for (const id of [openai.id, "conn_never_made"]) {
          const missing = yield* Pages.read(dialog(id, "calls"), owner.user);
          assert.strictEqual(missing.status, 404, id);
          assert.include(missing.html, "This connection could not be found.", id);
        }
        // Counts that can't be read say so where they'd be; the calls still list.
        const unread = yield* Pages.read(dialog(writer.id, "calls"), owner.user).pipe(
          Effect.provideService(ConnectionStore.ConnectionStore, {
            ...store,
            modelRoleWeek: () => Effect.fail(new ConnectionStore.ModelsUnavailable({}))
          })
        );
        assert.strictEqual(unread.status, 200);
        assert.include(unread.html, `<a href="${dialog(writer.id, "calls")}">Couldn't be read</a>`);
        assert.include(unread.html, "Its last 7 days couldn't be read.");
        assert.notInclude(unread.html, "calls in 7 days");
        assert.include(unread.html, "patchy dev on Week laptop");
      })
  );

  it.effect("never reads a week's calls as no calls, nor an older call as one of the week's", () =>
    Effect.gen(function* () {
      const owner = yield* Pages.createCompany("models-page-unseen");
      const store = yield* ConnectionStore.ConnectionStore;
      const journal = yield* RuntimeLog.RuntimeLog;
      const sql = yield* SqlClient.SqlClient;
      const openai = yield* connect(owner, "openai", { key: "sk-unseen" });
      const who = { companyId: owner.company.id, userId: owner.user.id };
      const role = (handle: string) =>
        store.createRole({
          ...who,
          handle,
          kind: "text",
          description: "",
          providerId: openai.id,
          model: "gpt-5-mini"
        });
      const unseen = yield* role("unseen");
      const older = yield* role("older");
      const called = (roleId: string, correlationId: string, patchId: string | null) =>
        Effect.andThen(
          journal.begin({
            companyId: owner.company.id,
            userId: owner.user.id,
            op: "models.generate",
            resource: null,
            connectionId: roleId,
            deadlineMs: 30_000,
            credentialKind: "session",
            patchId,
            versionId: patchId === null ? null : `${patchId}-v1`,
            correlationId
          }),
          journal.finish({
            correlationId,
            outcome: "success",
            durationMs: 10,
            rowCount: null,
            model: "gpt-5-mini",
            inputTokens: 1,
            outputTokens: 1
          })
        );
      // Five calls today from a patch its admin can't open: counted, never listed to them.
      for (let call = 0; call < 5; call++) {
        yield* called(unseen.id, `unseen-${call}`, "team-only-desk");
        yield* store.countModelCall({
          companyId: owner.company.id,
          roleId: unseen.id,
          failed: false,
          inputTokens: 1,
          outputTokens: 1
        });
      }
      const hidden = (yield* Pages.read(dialog(unseen.id, "calls"), owner.user)).html;
      assert.include(hidden, "Last 7 days: 5 calls. Tokens 5 in · 5 out.");
      assert.include(hidden, "None of its calls are visible to you");
      assert.notInclude(hidden, "No calls yet");
      // A week that couldn't be read claims no calls either way.
      const unread = (yield* Pages.read(dialog(unseen.id, "calls"), owner.user).pipe(
        Effect.provideService(ConnectionStore.ConnectionStore, {
          ...store,
          modelRoleWeek: () => Effect.fail(new ConnectionStore.ModelsUnavailable({}))
        })
      )).html;
      assert.include(unread, "No calls visible to you");
      assert.notInclude(unread, "None of its calls");
      assert.notInclude(unread, "No calls yet");
      // One call whose provider reported its output alone: the known side shows, the other
      // reads unknown, as the call's own row does.
      const halved = yield* role("halved");
      yield* store.countModelCall({
        companyId: owner.company.id,
        roleId: halved.id,
        failed: false,
        inputTokens: null,
        outputTokens: 3
      });
      assert.include((yield* Pages.read(models, owner.user)).html, "Tokens unknown in · 3 out");
      assert.include(
        (yield* Pages.read(dialog(halved.id, "calls"), owner.user)).html,
        "Last 7 days: 1 call. Tokens unknown in · 3 out."
      );
      // Another with both: a side unknown for some calls, not the other's, says for how many.
      yield* store.countModelCall({
        companyId: owner.company.id,
        roleId: halved.id,
        failed: false,
        inputTokens: 4,
        outputTokens: 2
      });
      assert.include(
        (yield* Pages.read(models, owner.user)).html,
        "Tokens 4 in (unknown for 1 call) · 5 out"
      );
      // One call that reported only its input and another only its output: as many unknown on
      // each side, said once, and never as calls missing both.
      const split = yield* role("split");
      for (const [inputTokens, outputTokens] of [
        [9, null],
        [null, 7]
      ] as const)
        yield* store.countModelCall({
          companyId: owner.company.id,
          roleId: split.id,
          failed: false,
          inputTokens,
          outputTokens
        });
      assert.include(
        (yield* Pages.read(dialog(split.id, "calls"), owner.user)).html,
        "Last 7 days: 2 calls. Tokens 9 in · 7 out, each unknown for 1 call."
      );
      // A call ten days ago and none since: the week says none, and the list says it is the
      // latest calls, whenever they were.
      yield* called(older.id, "older-call", null);
      yield* sql`UPDATE runtime_calls SET at = now() - interval '10 days'
          WHERE correlation_id = 'older-call'`;
      const earlier = (yield* Pages.read(dialog(older.id, "calls"), owner.user)).html;
      assert.include(earlier, "No calls in the last 7 days.");
      assert.include(earlier, '<h3 class="section-title">Latest calls</h3>');
      assert.include(earlier, 'aria-label="Calls"');
    })
  );

  it.effect(
    "is no page for a member, as on a host without Models, and the catalogue offers it to admins alone",
    () =>
      Effect.gen(function* () {
        const owner = yield* Pages.createCompany("models-page-members");
        const member = yield* Pages.addMember(owner);
        const openai = yield* connect(owner, "openai", { key: "sk-members" });
        const role = yield* (yield* ConnectionStore.ConnectionStore).createRole({
          companyId: owner.company.id,
          userId: owner.user.id,
          handle: "member-notes",
          kind: "text",
          description: "",
          providerId: openai.id,
          model: "gpt-5-mini"
        });
        // Every address and method the page adds, for a known and an unknown record: the page, its
        // dialogs and the connect pages as missing ones, the posts under the page as no address.
        const missingConnection = "This connection could not be found.";
        const noAddress = "This page isn't available";
        const rows: Array<readonly ["GET" | "POST", string, string]> = [
          ["GET", models, missingConnection],
          ["GET", `${models}?connect`, missingConnection],
          ...[openai.id, role.id, "conn_never_made"].flatMap((id) => [
            ["GET", dialog(id, "calls"), missingConnection] as const,
            ...(["add-role", "rotate", "disconnect", "delete", "edit"] as const).flatMap(
              (action) => [
                ["GET", dialog(id, action), missingConnection] as const,
                ["POST", record(id, action), noAddress] as const
              ]
            ),
            ["POST", record(id, "reconnect"), noAddress] as const,
            ["POST", record(id, "check"), noAddress] as const
          ]),
          ...["openai", "anthropic", "azure-openai", "bedrock", "openrouter"].flatMap(
            (provider) => [
              ["GET", connectPath(provider), missingConnection] as const,
              ["POST", connectPath(provider), missingConnection] as const
            ]
          )
        ];
        for (const [method, path, words] of rows) {
          const response = yield* Pages.send(
            path,
            method === "GET"
              ? { headers: { cookie: Pages.cookie(member) } }
              : Pages.post(member, {})
          );
          assert.strictEqual(response.status, 404, `${method} ${path}`);
          const html = yield* Effect.promise(() => response.text());
          assert.include(html, words, `${method} ${path}`);
          assert.notInclude(html, "member-notes", `${method} ${path}`);
        }
        assert.deepStrictEqual(
          (yield* providersOf(owner)).map((item) => `${item.integration} ${item.status}`),
          ["openai connected"]
        );
        assert.deepStrictEqual(
          (yield* rolesOf(owner)).map((item) => `${item.handle} ${item.status}`),
          ["member-notes connected"]
        );

        const catalogue = "/settings/integrations/connect";
        assert.notInclude((yield* Pages.read(catalogue, member)).html, `href="${models}"`);
        const offered = (yield* Pages.read(catalogue, owner.user)).html;
        assert.include(offered, `href="${models}"`);
        assert.include(offered, "AI model calls on the company's own keys");
      })
  );
});
