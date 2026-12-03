import { assert, it } from "@effect/vitest";
import { DEV_SEED } from "@patchy/auth/seed";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Models from "./Models.js";

/**
 * What the Models page's dialogs say, and where: each refusal under the field it is about, or
 * above the actions in focus; what Pause will stop; and the words a kind of role is shown.
 */

const models = "/settings/integrations/models";
/** A dialog over the page, and the address it posts to. */
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;

type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;

/** What Replace key's dialog shows of a provider, as its form sends it back. */
const shownFor = (id: string, owner: Owner) =>
  Effect.map(Pages.read(dialog(id, "rotate"), owner.user), (page) => Pages.hidden(page.html));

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
    "Replace key puts its refusal under the value at fault, and shows and keeps where calls go",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, azure } = yield* setup("dialogs-keys");
        const bedrock = yield* store.connectProvider({
          ...who,
          provider: "bedrock",
          credentials: Models.bedrockCredentials({
            region: "eu-west-1",
            accessKeyId: "AKIAIOSFODNN7EXAMPLE",
            secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
          })
        });
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: Redacted.make("sk-or-v1-dialogs")
        });
        const spaced = yield* submit(record(openai.id, "rotate"), owner, {
          ...(yield* shownFor(openai.id, owner)),
          key: "sk two"
        });
        assert.strictEqual(spaced.status, 400);
        assert.include(errorAt(spaced.html, "connection-key") ?? "", "no spaces");
        // OpenRouter's key alone decides where its calls go: Replace key shows nothing to keep and
        // asks for the key, refused under it as OpenAI's is.
        const routerAsked = dialogOf(
          (yield* Pages.read(dialog(router.id, "rotate"), owner.user)).html
        );
        assert.include(routerAsked, 'name="key"');
        assert.notMatch(routerAsked, /<dt>(Resource name|Region)<\/dt>/);
        const routerSpaced = yield* submit(record(router.id, "rotate"), owner, {
          ...(yield* shownFor(router.id, owner)),
          key: "sk-or-v1 two"
        });
        assert.strictEqual(routerSpaced.status, 400);
        assert.include(errorAt(routerSpaced.html, "connection-key") ?? "", "no spaces");
        // Its notice stays beside an error under the key: only a refusal no field owns takes it.
        assert.include(
          dialogOf(routerSpaced.html),
          '<p class="notice-title">A key from another workspace or account brings its own privacy settings, limits and billing.</p>'
        );
        assert.strictEqual(
          (yield* submit(record(router.id, "rotate"), owner, {
            ...(yield* shownFor(router.id, owner)),
            key: "sk-or-v1-next"
          })).status,
          303
        );
        // Azure's resource and Bedrock's region are shown, not asked for again.
        for (const [provider, label, name, asked] of [
          [azure, "Resource name", "juniper-ai", ["key"]],
          [bedrock, "Region", "eu-west-1", ["accessKeyId", "secretAccessKey"]]
        ] as const) {
          const drawn = dialogOf(
            (yield* Pages.read(dialog(provider.id, "rotate"), owner.user)).html
          );
          assert.include(drawn, `<dt>${label}</dt><dd><code>${name}</code></dd>`);
          assert.notInclude(
            drawn,
            `name="${provider.integration === "bedrock" ? "region" : "resource"}"`
          );
          for (const field of asked) assert.include(drawn, `name="${field}"`);
        }
        const badKey = yield* submit(record(azure.id, "rotate"), owner, {
          ...(yield* shownFor(azure.id, owner)),
          key: "azure next"
        });
        assert.isDefined(errorAt(badKey.html, "connection-key"));
        assert.include(dialogOf(badKey.html), "<code>juniper-ai</code>");
        // On Connect, a name that is a host reads under the name, and a missing key under the key.
        const badName = yield* submit("/settings/integrations/connect/azure-openai", owner, {
          resource: "juniper-ai.openai.azure.com",
          key: "azure-next",
          handle: "other"
        });
        assert.include(errorAt(badName.html, "connection-resource") ?? "", "never a host");
        assert.isUndefined(errorAt(badName.html, "connection-key"));
        const keyless = yield* submit("/settings/integrations/connect/azure-openai", owner, {
          resource: "juniper-other",
          key: "",
          handle: "other"
        });
        assert.isDefined(errorAt(keyless.html, "connection-key"));
        assert.isUndefined(errorAt(keyless.html, "connection-resource"));
        // A new key keeps where calls go, whatever a post says beside it.
        for (const [provider, fields, kept] of [
          [azure, { resource: "juniper-elsewhere", key: "azure-next" }, "juniper-ai"],
          [
            bedrock,
            {
              region: "ap-south-1",
              accessKeyId: "AKIAI44QH8DHBEXAMPLE",
              secretAccessKey: "je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY"
            },
            "eu-west-1"
          ]
        ] as const) {
          const replaced = yield* Pages.send(
            record(provider.id, "rotate"),
            Pages.post(owner.user, { ...(yield* shownFor(provider.id, owner)), ...fields })
          );
          assert.strictEqual(replaced.status, 303, provider.integration);
          assert.deepInclude(
            (yield* store.providerDestination(who.companyId, provider.id)).destination,
            { name: kept }
          );
        }
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId)).map(
            (item) => `${item.integration} ${item.credentialRevision}`
          ),
          [
            "anthropic 1",
            `azure-openai ${azure.credentialRevision + 1}`,
            `bedrock ${bedrock.credentialRevision + 1}`,
            `openai ${openai.credentialRevision}`,
            `openrouter ${router.credentialRevision + 1}`
          ]
        );
      })
  );

  it.effect(
    "OpenRouter's Replace key says what a key from another workspace or account brings, until a refusal is the dialog's notice; no other provider's says it",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai } = yield* setup("dialogs-workspace");
        const router = yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: Redacted.make("sk-or-v1-workspace")
        });
        const brings =
          "A key from another workspace or account brings its own privacy settings, limits and billing.";
        const asked = dialogOf((yield* Pages.read(dialog(router.id, "rotate"), owner.user)).html);
        // Directly under what its roles do with the new key.
        assert.include(
          asked,
          'Its roles call with the new key from their next call.</p><div class="notice notice-info" role="status">'
        );
        assert.include(asked, `<p class="notice-title">${brings}</p>`);
        assert.notInclude(
          dialogOf((yield* Pages.read(dialog(openai.id, "rotate"), owner.user)).html),
          'class="notice'
        );
        // Sent from a drawing its key has since moved past, the refusal is the one notice.
        const shown = yield* shownFor(router.id, owner);
        assert.strictEqual(
          (yield* submit(record(router.id, "rotate"), owner, { ...shown, key: "sk-or-v1-first" }))
            .status,
          303
        );
        const stale = yield* submit(record(router.id, "rotate"), owner, {
          ...shown,
          key: "sk-or-v1-second"
        });
        assert.strictEqual(stale.status, 409);
        const refused = dialogOf(stale.html);
        assert.include(refused, "connection_changed");
        assert.lengthOf(refused.match(/class="notice /g) ?? [], 1);
        assert.notInclude(refused, brings);
      })
  );

  it.effect(
    "Replace key refuses a destination stored in a form today's rules don't take, or can't read",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, azure } = yield* setup("dialogs-older");
        const sql = yield* SqlClient.SqlClient;
        const keys = yield* CredentialKeys.CredentialKeys;
        const key = {
          accessKeyId: "AKIAIOSFODNN7EXAMPLE",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
        };
        const bedrock = (handle?: string) =>
          store.connectProvider({
            ...who,
            provider: "bedrock",
            ...(handle === undefined ? {} : { handle }),
            credentials: Models.bedrockCredentials({ region: "eu-west-1", ...key })
          });
        /** Seals `credentials` as a provider's, as a release before this one may have. */
        const reseal = Effect.fn(function* (
          provider: ConnectionStore.ModelProvider,
          credentials: string
        ) {
          const sealed = yield* keys.encrypt(
            { companyId: who.companyId, id: provider.id, integration: provider.integration },
            Redacted.make(credentials)
          );
          yield* sql`UPDATE connections SET credentials = ${sealed.credentials},
            key_id = ${sealed.keyId} WHERE id = ${provider.id}`;
        });
        const older = yield* bedrock();
        const unread = yield* bedrock("unread");
        yield* reseal(older, JSON.stringify({ region: "cn-north-1", ...key }));
        yield* reseal(unread, JSON.stringify(key));
        yield* reseal(azure, "azure-key-alone");
        // A region today's rules don't take can't seal a new key: Replace key says so, and
        // points to a new provider, as for one it can't read.
        const unsupported = dialogOf(
          (yield* Pages.read(dialog(older.id, "rotate"), owner.user)).html
        );
        assert.include(unsupported, "Patchy doesn't call the region cn-north-1 now");
        assert.include(unsupported, "Connect a new provider and move its roles there.");
        assert.notInclude(unsupported, 'name="secretAccessKey"');
        assert.lengthOf(unsupported.match(/\sautofocus[\s>=]/g) ?? [], 1);
        const refusedOlder = yield* submit(record(older.id, "rotate"), owner, key);
        assert.strictEqual(refusedOlder.status, 409);
        assert.include(refusedOlder.html, "provider_destination_unsupported");
        const moved = yield* Effect.flip(
          store.changeModels({
            ...who,
            id: older.id,
            change: {
              kind: "replaceKey",
              credentials: Models.bedrockCredentials({ region: "eu-west-1", ...key })
            }
          })
        );
        assert.deepInclude(moved, {
          _tag: "ProviderDestinationUnsupported",
          value: "region",
          name: "cn-north-1"
        });
        // Where calls go can't be read: Replace key refuses, and says to connect a new provider.
        for (const [provider, value, fields, credentials] of [
          [unread, "region", key, Models.bedrockCredentials({ region: "eu-west-1", ...key })],
          [
            azure,
            "resource",
            { key: "azure-next" },
            Models.azureCredentials({ resource: "juniper-ai", key: "azure-next" })
          ]
        ] as const) {
          const asked = dialogOf(
            (yield* Pages.read(dialog(provider.id, "rotate"), owner.user)).html
          );
          assert.include(asked, `can't read which ${value} this provider calls`);
          assert.include(asked, "Connect it as a new provider and move its roles there.");
          // Its refusal takes the focus, and nothing else does.
          assert.lengthOf(asked.match(/\sautofocus[\s>=]/g) ?? [], 1);
          assert.notInclude(asked, 'name="key"');
          assert.notInclude(asked, 'name="secretAccessKey"');
          const posted = yield* submit(record(provider.id, "rotate"), owner, fields);
          assert.strictEqual(posted.status, 409, provider.integration);
          assert.include(posted.html, "provider_destination_unreadable");
          const refused = yield* Effect.flip(
            store.changeModels({
              ...who,
              id: provider.id,
              change: { kind: "replaceKey", credentials }
            })
          );
          assert.deepInclude(refused, { _tag: "ProviderDestinationUnreadable", value });
        }
        assert.deepStrictEqual(
          (yield* store.providers(who.companyId))
            .filter((item) => [older.id, unread.id, azure.id].includes(item.id))
            .map((item) => item.credentialRevision),
          [azure.credentialRevision, older.credentialRevision, unread.credentialRevision]
        );
      })
  );

  it.effect("Edit reads a provider that can't serve its kind under Provider, with its words", () =>
    Effect.gen(function* () {
      const { owner, openai, anthropic, role } = yield* setup("dialogs-provider");
      const decision = yield* role("sorter", "decision", openai.id, "gpt-6-luna");
      const drawn = yield* Pages.read(dialog(decision.id, "edit"), owner.user);
      const refused = yield* submit(record(decision.id, "edit"), owner, {
        ...Pages.hidden(drawn.html),
        providerId: anthropic.id,
        model: "claude-haiku-5-5",
        description: "",
        audience: "company"
      });
      assert.strictEqual(refused.status, 400);
      assert.include(errorAt(refused.html, "role-provider") ?? "", "no decision models");
      // The select the refusal is about takes the focus itself, first in the dialog, so the
      // reason is read first.
      const first = dialogOf(refused.html).match(/<[^<>]*\sautofocus[\s>=][^<>]*>?/)?.[0] ?? "";
      assert.match(first, /^<select[^>]*id="role-provider"[^>]*aria-invalid="true"/);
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
        // On a running provider, a role's Pause says nothing of its provider being paused.
        const running = dialogOf(
          (yield* Pages.read(dialog(busy.id, "disconnect"), owner.user)).html
        );
        assert.include(running, "These 12 live patches declare it:");
        assert.notInclude(running, "paused already");
        // A role paused itself stops nothing more when its provider pauses.
        yield* store.changeModels({ ...who, id: resting.id, change: { kind: "pause" } });
        const asked = dialogOf(
          (yield* Pages.read(dialog(openai.id, "disconnect"), owner.user)).html
        );
        const desks = Array.from(
          { length: 12 },
          (_, index) => `desk-${String(index + 1).padStart(2, "0")}`
        );
        // A call already under way finishes: the next one is refused.
        assert.include(asked, "Its roles stop from their next call.");
        assert.include(asked, "These 12 live patches declare it:");
        assert.deepStrictEqual(
          [
            ...asked.matchAll(
              /<span class="row-name"><a class="row-link" href="\/patches\/([^"]+)">/g
            )
          ].map((match) => match[1]),
          desks.slice(0, 10)
        );
        assert.include(asked, "And 2 more.");
        assert.notInclude(asked, "quiet-01");
        // Its event names the same patches, all of them.
        yield* Pages.send(record(openai.id, "disconnect"), Pages.post(owner.user));
        const paused = Pages.events.findLast(
          (event) => event.name === "models.changed" && event.companyId === who.companyId
        );
        assert.deepStrictEqual(
          paused?.name === "models.changed" ? paused.properties.affected : [],
          desks
        );
        // A role on the paused provider stops nothing more by its own pause, and says so.
        const asking = dialogOf(
          (yield* Pages.read(dialog(busy.id, "disconnect"), owner.user)).html
        );
        assert.include(asking, "Its provider is paused already, so pausing it stops nothing now.");
        assert.notInclude(asking, "No live patch declares it");
        // Asked again, it says it's paused already.
        const again = dialogOf(
          (yield* Pages.read(dialog(openai.id, "disconnect"), owner.user)).html
        );
        assert.include(again, "paused already");
        assert.notInclude(again, "live patches declare it");
      })
  );

  it.effect(
    "a role's model field shows the decision words only where the role is, or may be, a decision role",
    () =>
      Effect.gen(function* () {
        const { owner, openai, azure, role } = yield* setup("dialogs-hints");
        const adding = yield* Pages.read(dialog(azure.id, "add-role"), owner.user);
        assert.include(adding.html, "The deployment's name in Azure.");
        assert.include(adding.html, "which East US 2 isn");
        const text = yield* role("notes", "text", openai.id, "gpt-5-mini");
        const editingText = yield* Pages.read(dialog(text.id, "edit"), owner.user);
        assert.notInclude(editingText.html, "A decision role takes");
        const decision = yield* role("sorter", "decision", openai.id, "gpt-6-luna");
        const editingDecision = yield* Pages.read(dialog(decision.id, "edit"), owner.user);
        assert.include(editingDecision.html, "A decision role takes gpt-6-luna.");
      })
  );

  it.effect(
    "a decision role's Provider says OpenRouter marks decisions alpha only while OpenRouter is among its choices; a text role's never does",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, role } = yield* setup("dialogs-alpha");
        const alpha = "OpenRouter marks decisions alpha.";
        const decision = yield* role("sorter", "decision", openai.id, "gpt-6-luna");
        const text = yield* role("notes", "text", openai.id, "gpt-5-mini");
        // OpenAI and Azure serve decisions, and their pages say nothing of them.
        const without = dialogOf((yield* Pages.read(dialog(decision.id, "edit"), owner.user)).html);
        assert.notInclude(without, "role-provider-hint");
        assert.notInclude(without, alpha);
        yield* store.connectProvider({
          ...who,
          provider: "openrouter",
          credentials: Redacted.make("sk-or-v1-dialogs-alpha")
        });
        // Under Provider, describing the choice, while the role is still on OpenAI.
        assert.match(
          dialogOf((yield* Pages.read(dialog(decision.id, "edit"), owner.user)).html),
          new RegExp(
            `<label class="field-label" for="role-provider">Provider</label><p class="field-hint" id="role-provider-hint">${alpha}</p><select[^>]*aria-describedby="role-provider-hint"`
          )
        );
        // OpenRouter serves text roles too, and a text role's Provider says nothing of decisions.
        const textual = dialogOf((yield* Pages.read(dialog(text.id, "edit"), owner.user)).html);
        assert.include(textual, ">OpenRouter</option>");
        assert.notInclude(textual, "role-provider-hint");
        assert.notInclude(textual, alpha);
      })
  );

  it.effect(
    "Add role types its name exactly, says once what can't change, and an incomplete form mentions no credentials",
    () =>
      Effect.gen(function* () {
        const { owner, openai } = yield* setup("dialogs-add");
        const adding = yield* Pages.read(dialog(openai.id, "add-role"), owner.user);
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
  it.effect(
    "a role left on a provider this server doesn't know is listed apart, and Edit asks for a provider and model",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai } = yield* setup("dialogs-unknown");
        // As a rollback leaves one: a provider of an integration this release doesn't ship.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
            status, display, credentials, key_id, credential_revision, metadata_revision,
            created_by)
          VALUES ('conn_dialogs_future', ${who.companyId}, 'future-provider', 'main', '', 'company',
            'connected', '{}', '', '', 1, 1, ${who.userId})`;
        yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
            status, display, credentials, key_id, credential_revision, metadata_revision,
            created_by)
          VALUES ('conn_dialogs_stranded', ${who.companyId}, 'models', 'stranded', '', 'company',
            'connected', '{}', '', '', 1, 1, ${who.userId})`;
        yield* sql`INSERT INTO model_roles (connection_id, company_id, kind, provider_id, model)
          VALUES ('conn_dialogs_stranded', ${who.companyId}, 'text', 'conn_dialogs_future',
            'future/some-model')`;
        const page = yield* Pages.read(models, owner.user);
        const apart = page.html.slice(page.html.indexOf("On a provider this server doesn"));
        assert.include(apart, "models/stranded");
        const drawn = yield* Pages.read(dialog("conn_dialogs_stranded", "edit"), owner.user);
        assert.match(drawn.html, /<option value="" selected>Choose a provider<\/option>/);
        assert.match(drawn.html, /id="role-model"[^>]*value=""/);
        const refused = yield* submit(record("conn_dialogs_stranded", "edit"), owner, {
          ...Pages.hidden(drawn.html),
          providerId: "",
          model: "gpt-5-mini",
          description: "",
          audience: "company"
        });
        assert.strictEqual(refused.status, 422);
        assert.include(errorAt(refused.html, "role-provider") ?? "", "Choose the provider");
        // Its Pause names its state as it is, not as a paused provider.
        const pausing = dialogOf(
          (yield* Pages.read(dialog("conn_dialogs_stranded", "disconnect"), owner.user)).html
        );
        assert.include(pausing, "This server doesn't know its provider, so it calls nothing now.");
        assert.notInclude(pausing, "paused already");
        // Chosen, a provider and model save it there, asked nothing more.
        const recovered = yield* submit(record("conn_dialogs_stranded", "edit"), owner, {
          ...Pages.hidden(refused.html),
          providerId: openai.id,
          model: "gpt-5-mini",
          description: "",
          audience: "company"
        });
        assert.strictEqual(recovered.status, 303);
        const now = yield* store.get(who.companyId, "conn_dialogs_stranded");
        assert.deepInclude(now.integration === "models" ? now.role : {}, {
          providerId: openai.id,
          model: "gpt-5-mini"
        });
        const after = yield* Pages.read(models, owner.user);
        assert.notInclude(after.html, "On a provider this server doesn");
      })
  );

  it.effect("each Pause and Resume says what it changes, and a stopped role says why", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, role } = yield* setup("dialogs-resume");
      const notes = yield* role("notes", "text", openai.id, "gpt-5-mini");
      const resting = yield* role("resting", "text", openai.id, "gpt-5-mini");
      const running = yield* role("running", "text", openai.id, "gpt-5-mini");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
          status, display, credentials, key_id, credential_revision, metadata_revision,
          created_by)
        VALUES ('conn_resume_future', ${who.companyId}, 'future-provider', 'main', '', 'company',
          'connected', '{}', '', '', 1, 1, ${who.userId})`;
      yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
          status, display, credentials, key_id, credential_revision, metadata_revision,
          created_by)
        VALUES ('conn_resume_stranded', ${who.companyId}, 'models', 'stranded', '', 'company',
          'disconnected', '{}', '', '', 1, 1, ${who.userId})`;
      yield* sql`INSERT INTO model_roles (connection_id, company_id, kind, provider_id, model)
        VALUES ('conn_resume_stranded', ${who.companyId}, 'text', 'conn_resume_future',
          'future/some-model')`;
      /** The receipt the page shows after `id`'s Resume. */
      const resume = Effect.fn(function* (id: string) {
        const response = yield* Pages.send(record(id, "reconnect"), Pages.post(owner.user));
        assert.strictEqual(response.status, 303, id);
        const landed = yield* Pages.read(response.headers.get("location") ?? "", owner.user);
        return landed.html;
      });
      // A provider's Resume starts again only its roles not paused on their own.
      const asked = dialogOf((yield* Pages.read(dialog(openai.id, "disconnect"), owner.user)).html);
      assert.include(asked, "Resume starts again those of its roles not paused on their own.");
      yield* store.changeModels({ ...who, id: resting.id, change: { kind: "pause" } });
      yield* store.changeModels({ ...who, id: notes.id, change: { kind: "pause" } });
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
      // A role resumed while its provider is paused stays stopped, and says so.
      const pausing = dialogOf(
        (yield* Pages.read(dialog(running.id, "disconnect"), owner.user)).html
      );
      assert.include(pausing, "Resumed, it stays stopped until its provider resumes.");
      assert.include(
        yield* resume(notes.id),
        "Resumed. It stays stopped until its provider resumes."
      );
      assert.include(
        yield* resume(openai.id),
        "Resumed. Its roles paused on their own stay paused."
      );
      // With none paused on its own, a provider's Resume says nothing more.
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
      yield* store.changeModels({ ...who, id: resting.id, change: { kind: "resume" } });
      const plain = yield* resume(openai.id);
      assert.include(plain, "Resumed.");
      assert.notInclude(plain, "stay paused");
      assert.include(
        yield* resume("conn_resume_stranded"),
        "Resumed. It stays stopped until Edit moves it to a provider this server knows."
      );
    })
  );
});
