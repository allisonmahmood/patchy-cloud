import { assert, it } from "@effect/vitest";
import { ContractLimits, Limits } from "@patchy/limits";
import { LoadedVersions, Runtime, RuntimeLog } from "@patchy/runtime";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as ConnectionStore from "../ConnectionStore.js";
import * as PidgeonSource from "../pidgeon/Source.js";
import * as Pages from "../test/pages.js";
import * as Admission from "./Admission.js";
import * as ModelsCounts from "./Counts.js";
import * as Fake from "./Fake.js";

/**
 * A role's test call on the Models page: what its dialog says it sends and confirms, a receipt
 * drawn from the call's own row that shows the model, time and tokens and nothing of the answer,
 * refusals in the test call's own words with their way out, a role that can't run told why
 * without spending, the company's minute, a draining host, each settled attempt offered to the
 * count lane once, and the admin and the target read again in the final check while the call
 * waits in the host's one admission queue, against the dev runner's fake provider.
 */

/** A call entering the queue, past its first check and the company's minute, resolves it. */
const hook: { entered?: Deferred.Deferred<void> } = {};
// One provider request at a time, so a test can hold the provider's place while a call waits.
const admission = Layer.effect(
  Admission.Admission,
  Effect.map(Admission.make, (queue) =>
    Admission.Admission.of({
      acquire: (provider, until) =>
        Effect.andThen(
          Effect.suspend(() =>
            hook.entered === undefined ? Effect.void : Deferred.succeed(hook.entered, undefined)
          ),
          queue.acquire(provider, until)
        )
    })
  )
).pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        PATCHY_LIMITS_JSON: JSON.stringify({
          "models.outbound.provider": 1,
          "models.queue.waiting": 1
        })
      })
    )
  )
);
/** Whether the host is draining; `asked`, when set, settles the next time a door asks. */
const drain: { on: boolean; asked?: Deferred.Deferred<void> } = { on: false };
const runtime = Layer.effect(
  Runtime.Runtime,
  Effect.map(
    Runtime.make(
      {},
      {
        origin: "https://patchy.example",
        identity: () => Effect.fail(new Runtime.AccessDenied({}))
      }
    ),
    (real) =>
      Runtime.Runtime.of({
        ...real,
        draining: Effect.suspend(() => {
          const { on, asked } = drain;
          drain.asked = undefined;
          return asked === undefined
            ? Effect.succeed(on)
            : Effect.as(Deferred.succeed(asked, undefined), on);
        })
      })
  )
).pipe(
  Layer.provide(
    Layer.succeed(LoadedVersions.LoadedVersions, {
      findForViewer(this: LoadedVersions.LoadedVersions["Service"], patchId) {
        return this.find(patchId);
      },
      find: () => Effect.succeed(Option.none())
    })
  )
);

/** The counts the test door offered the host's lane, oldest first. */
const counted: Array<ModelsCounts.Count> = [];
// Each written at once, so the page's week reads what was offered.
const counts = Layer.effect(
  ModelsCounts.Counts,
  Effect.gen(function* () {
    const store = yield* ConnectionStore.ConnectionStore;
    return ModelsCounts.Counts.of({
      count: (count) =>
        Effect.andThen(
          Effect.sync(() => void counted.push(count)),
          Effect.ignore(store.countModelCall(count))
        )
    });
  })
);
/** The counts offered for a role. */
const countsOf = (roleId: string) => counted.filter((count) => count.roleId === roleId);

const models = "/settings/integrations/models";
const dialog = (id: string, action: string) => `${models}?${action}=${encodeURIComponent(id)}`;
const record = (id: string, action: string) => `${models}/${encodeURIComponent(id)}/${action}`;
type Owner = Effect.Success<ReturnType<typeof Pages.createCompany>>;

/** A posted form's answer: its status, where it went and the page it drew. */
const post = Effect.fn(function* (path: string, owner: Owner, fields: Record<string, string> = {}) {
  const response = yield* Pages.send(path, Pages.post(owner.user, fields));
  return {
    status: response.status,
    location: response.headers.get("location"),
    html: yield* Effect.promise(() => response.text())
  };
});

/** A company with OpenAI on `key`, a text role and a decision role on it. */
const setup = Effect.fn(function* (handle: string, key = "sk-test-call") {
  const owner = yield* Pages.createCompany(handle);
  const store = yield* ConnectionStore.ConnectionStore;
  const who = { companyId: owner.company.id, userId: owner.user.id };
  const openai = yield* store.connectProvider({
    ...who,
    provider: "openai",
    credentials: Redacted.make(key),
    checked: true
  });
  const role = (name: string, kind: "text" | "decision", model: string) =>
    store.createRole({ ...who, handle: name, kind, description: "", providerId: openai.id, model });
  const notes = yield* role("notes", "text", "gpt-5-mini");
  const triage = yield* role("triage", "decision", "gpt-6-luna");
  /** What a role's dialog confirms, as its form sends it back. */
  const shown = (id: string) =>
    Effect.map(Pages.read(dialog(id, "test"), owner.user), (drawn) => Pages.hidden(drawn.html));
  /** A test call as the dialog makes it: what it showed, sent back. */
  const run = (id: string) =>
    Effect.flatMap(shown(id), (fields) => post(record(id, "test"), owner, fields));
  return { owner, store, who, openai, notes, triage, shown, run, fake: yield* Fake.Instance };
});

/** The test-door attempts recorded for a role. */
const attempts = (roleId: string) =>
  Pages.wideEvents.filter((event) => event.type === "model" && event.roleId === roleId);

/** A role's rows in recent calls. */
const rows = (roleId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{
      readonly credentialKind: string;
      readonly op: string;
      readonly outcome: string;
      readonly patchId: string | null;
      readonly model: string | null;
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
    }>`SELECT credential_kind AS "credentialKind", op, outcome, patch_id AS "patchId", model,
      input_tokens AS "inputTokens", output_tokens AS "outputTokens"
      FROM runtime_calls WHERE connection_id = ${roleId} ORDER BY at`
  );

/** The page a test call landed on, by the redirect it answered. */
const landing = (owner: Owner, location: string | null) =>
  Pages.read(location ?? models, owner.user);

/**
 * A test call on `id` whose provider request the fake holds until `meanwhile` has landed, then
 * answers as `mode` says, or as usual.
 */
const whileRunning = Effect.fn(function* <E, R>(
  setup: { readonly owner: Owner; readonly fake: Fake.Fake },
  shown: Effect.Effect<Record<string, string>, E, R>,
  id: string,
  meanwhile: Effect.Effect<unknown, unknown>,
  mode?: string
) {
  const fields = yield* shown;
  const hold = setup.fake.hold("POST");
  const posting = yield* Effect.forkChild(post(record(id, "test"), setup.owner, fields));
  yield* Effect.promise(() => hold.arrived);
  yield* meanwhile;
  hold.release(mode);
  return yield* Fiber.join(posting);
});

it.layer(
  Layer.mergeAll(admission, runtime, counts).pipe(
    Layer.provideMerge(Pages.services(PidgeonSource.layer))
  )
)("a role's test call", (it) => {
  it.effect("says exactly what it sends and carries it, to which model on which provider", () =>
    Effect.gen(function* () {
      const { owner, openai, notes, triage } = yield* setup("test-dialog");
      const page = yield* Pages.read(models, owner.user);
      assert.include(page.html, `href="${dialog(notes.id, "test")}"`);
      const text = (yield* Pages.read(dialog(notes.id, "test"), owner.user)).html;
      assert.include(text, "Test call on models/notes");
      assert.include(
        text,
        "A real call to its model, which spends a little on the company's OpenAI key. Check key is the free one."
      );
      for (const fact of [
        "<dt>Model</dt><dd><code>gpt-5-mini</code></dd>",
        "<dt>Provider</dt><dd>OpenAI</dd>",
        "<dt>Instructions</dt><dd>Reply with the single word: ready.</dd>",
        // A string input, as the wire sends it.
        "<dt>Input</dt><dd>This is a test message from Patchy.</dd>",
        "<dt>Answer</dt><dd>At most 256 tokens</dd>"
      ])
        assert.include(text, fact);
      assert.match(text, /data-pending="Calling…"[^>]*><span>Run test call<\/span>/);
      // It confirms what it showed.
      assert.deepInclude(Pages.hidden(text), {
        providerId: openai.id,
        model: "gpt-5-mini",
        credentialRevision: String(openai.credentialRevision)
      });
      const decision = (yield* Pages.read(dialog(triage.id, "test"), owner.user)).html;
      assert.include(decision, "<dt>Model</dt><dd><code>gpt-6-luna</code></dd>");
      assert.include(decision, "<dt>Question</dt><dd>Is this a test message? (yes or no)</dd>");
    })
  );

  it.effect("lands on a receipt drawn from its own row: the model, the time and the tokens", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, notes, triage, run, fake } = yield* setup("test-receipt");
      for (const [role, path] of [
        [notes, "/v1/responses"],
        [triage, "/v1/decisions"]
      ] as const) {
        const before = fake.entries.length;
        const offered = countsOf(role.id).length;
        const ran = yield* run(role.id);
        assert.strictEqual(ran.status, 303, role.handle);
        // One request, to the role's model at its path; the address names only the call.
        assert.deepStrictEqual(
          fake.entries.slice(before).map((entry) => `${entry.path} ${entry.model}`),
          [`${path} ${role.role.model}`]
        );
        const location = new URL(ran.location!, "https://patchy.example");
        assert.deepStrictEqual([...location.searchParams.keys()], ["result", "call"]);
        const landed = yield* landing(owner, ran.location);
        assert.match(
          landed.html,
          new RegExp(
            `Test call answered: models/${role.handle} on ${role.role.model} in 0 ms, tokens \\d+ in · \\d+ out\\.`
          )
        );
        assert.notInclude(landed.html, "Read 7 words");
        assert.deepInclude(attempts(role.id).at(-1), {
          door: "test",
          outcome: "success",
          viewerId: owner.user.id,
          provider: "openai",
          model: role.role.model,
          modelKind: role.role.kind,
          sent: true
        });
        const [row] = yield* rows(role.id);
        assert.deepInclude(row, {
          credentialKind: "admin",
          op: role.role.kind === "text" ? "models.generate" : "models.decide",
          outcome: "success",
          patchId: null,
          model: role.role.model
        });
        assert.isNumber(row?.inputTokens);
        // Offered to the count lane once, as its row has it.
        assert.deepStrictEqual(countsOf(role.id).slice(offered), [
          {
            companyId: who.companyId,
            roleId: role.id,
            failed: false,
            inputTokens: row?.inputTokens ?? null,
            outputTokens: row?.outputTokens ?? null
          }
        ]);
      }
      const receipt = (owner: Owner, call: string) =>
        Effect.map(
          Pages.read(`${models}?result=test&call=${encodeURIComponent(call)}`, owner.user),
          (drawn) => drawn.html.includes("Test call answered")
        );
      const log = yield* RuntimeLog.RuntimeLog;
      // A made-up row draws none.
      assert.isFalse(yield* receipt(owner, "call_made_up"));
      // Nor another company's test call.
      const other = yield* setup("test-receipt-other");
      const theirs = new URL(
        (yield* other.run(other.notes.id)).location!,
        "https://patchy.example"
      ).searchParams.get("call")!;
      assert.isTrue(yield* receipt(other.owner, theirs));
      assert.isFalse(yield* receipt(owner, theirs));
      // Nor a row that isn't a test call: the same role's, from a machine.
      yield* log.begin({
        companyId: who.companyId,
        userId: who.userId,
        credentialKind: "machine",
        machine: { id: "mt_receipt", name: "Studio" },
        patchId: null,
        versionId: null,
        op: "models.generate",
        resource: null,
        connectionId: notes.id,
        correlationId: "call_from_machine"
      });
      yield* log.finish({
        correlationId: "call_from_machine",
        outcome: "success",
        durationMs: 5,
        rowCount: null,
        model: "gpt-5-mini",
        inputTokens: 1,
        outputTokens: 1
      });
      assert.isFalse(yield* receipt(owner, "call_from_machine"));
      // Nor a test call of a role that is no longer one of the company's.
      const gone = yield* store.createRole({
        ...who,
        handle: "gone",
        kind: "text",
        description: "",
        providerId: openai.id,
        model: "gpt-5-mini"
      });
      const ran = new URL(
        (yield* run(gone.id)).location!,
        "https://patchy.example"
      ).searchParams.get("call")!;
      assert.isTrue(yield* receipt(owner, ran));
      yield* store.changeModels({ ...who, id: gone.id, change: { kind: "delete" } });
      assert.isFalse(yield* receipt(owner, ran));
      // Tokens a provider reported for one side only read the same on the receipt, on the role's
      // week and on its row in the calls dialog: the other side unknown.
      for (const [handle, inputTokens, outputTokens, words] of [
        ["out-only", null, 7, "unknown in · 7 out"],
        ["in-only", 9, null, "9 in · unknown out"]
      ] as const) {
        const side = yield* store.createRole({
          ...who,
          handle,
          kind: "text",
          description: "",
          providerId: openai.id,
          model: "gpt-5-mini"
        });
        const correlationId = `call_${handle}`;
        yield* log.begin({
          companyId: who.companyId,
          userId: who.userId,
          credentialKind: "admin",
          patchId: null,
          versionId: null,
          op: "models.generate",
          resource: null,
          connectionId: side.id,
          correlationId
        });
        yield* log.finish({
          correlationId,
          outcome: "success",
          durationMs: 12,
          rowCount: null,
          model: "gpt-5-mini",
          inputTokens,
          outputTokens
        });
        yield* store.countModelCall({
          companyId: who.companyId,
          roleId: side.id,
          failed: false,
          inputTokens,
          outputTokens
        });
        const page = (yield* Pages.read(`${models}?result=test&call=${correlationId}`, owner.user))
          .html;
        assert.include(page, `models/${handle} on gpt-5-mini in 12 ms, tokens ${words}.`);
        assert.include(page, `Tokens ${words}`);
        assert.include((yield* Pages.read(dialog(side.id, "calls"), owner.user)).html, words);
      }
    })
  );

  it.effect(
    "a refusal reads in the test call's words, with Edit, saying it may have been charged",
    () =>
      Effect.gen(function* () {
        const made = yield* setup("test-refused", "sk-[fake:refuse]");
        const { store, who, notes, triage, shown, run } = made;
        for (const role of [notes, triage]) {
          const offered = countsOf(role.id).length;
          const refused = yield* run(role.id);
          assert.strictEqual(refused.status, 422, role.handle);
          assert.include(refused.html, "The test call failed");
          assert.include(
            refused.html,
            "The model declined to answer the test call. It may have been charged. Edit the role to use another model."
          );
          assert.include(refused.html, "<code>model_refused</code>");
          assert.include(refused.html, `href="${dialog(role.id, "edit")}"`);
          // A decision whose one question was refused is a refusal too, its usage kept.
          assert.deepInclude(attempts(role.id).at(-1), {
            door: "test",
            outcome: "failure",
            sent: true,
            code: "model_refused"
          });
          const last = attempts(role.id).at(-1);
          assert.isTrue(
            last !== undefined && "inputTokens" in last && typeof last.inputTokens === "number"
          );
          assert.deepInclude((yield* rows(role.id)).at(-1), { outcome: "failure" });
          assert.deepStrictEqual(
            countsOf(role.id)
              .slice(offered)
              .map((count) => count.failed),
            [true]
          );
        }
        // One whose role was deleted while it ran is offered nothing for the role.
        const gone = yield* whileRunning(
          made,
          shown(triage.id),
          triage.id,
          store.changeModels({ ...who, id: triage.id, change: { kind: "delete" } })
        );
        assert.include(
          gone.html,
          "The model declined to answer the test call. It may have been charged. The role was deleted while the call ran, so there is nothing more to test."
        );
        assert.notInclude(gone.html, ">Edit role</a>");
      })
  );

  it.effect(
    "a refusal a new key won't fix sends the admin to the provider, never Replace key",
    () =>
      Effect.gen(function* () {
        // OpenAI's 403 for a country it doesn't serve, which its key check reads as access too.
        const { openai, notes, run } = yield* setup("test-access", "sk-[fake:forbidden]");
        const refused = yield* run(notes.id);
        assert.include(
          refused.html,
          "OpenAI refused access, which a new key won't change. It may have been charged. Check the provider's network rules and that its account is active."
        );
        assert.include(refused.html, "<code>source_unavailable</code>");
        assert.notInclude(refused.html, `href="${dialog(openai.id, "rotate")}">Replace key</a>`);
        assert.notInclude(refused.html, "Replace key fixes it");
      })
  );

  it.effect("a key that may list models but not call them says so, Replace key one way out", () =>
    Effect.gen(function* () {
      // OpenAI's refusal for a key without a scope, with its code and with none.
      for (const [handle, key] of [
        ["test-scoped", "sk-[fake:scope]"],
        ["test-unscoped", "sk-[fake:unscoped]"]
      ] as const) {
        const { openai, notes, run } = yield* setup(handle, key);
        const refused = yield* run(notes.id);
        assert.include(
          refused.html,
          "OpenAI accepted the key, but it isn't allowed to call this model. It may have been charged. Give the key, or its owner's role in the project, permission to call models, or use a key that has it.",
          key
        );
        assert.include(refused.html, `href="${dialog(openai.id, "rotate")}">Replace key</a>`, key);
        assert.notInclude(refused.html, "Replace key fixes it", key);
        assert.notInclude(refused.html, "network rules", key);
      }
    })
  );

  it.effect(
    "a connection dropped after sending says it may have been charged, and to run it again",
    () =>
      Effect.gen(function* () {
        const { notes, run } = yield* setup("test-dropped", "sk-[fake:drop]");
        const dropped = yield* run(notes.id);
        assert.include(
          dropped.html,
          "The connection to OpenAI dropped after the request was sent, so whether it answered is unknown. It may have been charged. Run it again."
        );
        assert.include(dropped.html, `href="${dialog(notes.id, "test")}">Test call again</a>`);
      })
  );

  it.effect(
    "a refused key names the key the call was sent with, and offers Replace key only for it",
    () =>
      Effect.gen(function* () {
        const made = yield* setup("test-key");
        const { store, who, openai, notes, shown } = made;
        const sql = yield* SqlClient.SqlClient;
        const anthropic = yield* store.connectProvider({
          ...who,
          provider: "anthropic",
          credentials: Redacted.make("sk-ant-other"),
          checked: true
        });
        const refused = (meanwhile: Effect.Effect<unknown, unknown>) =>
          whileRunning(made, shown(notes.id), notes.id, meanwhile, "key");
        // Still its provider's key, and still its role's provider: Replace key fixes it.
        const kept = yield* refused(Effect.void);
        assert.include(
          kept.html,
          "OpenAI doesn't accept the company's key. It may have been charged. Replace key fixes it."
        );
        assert.include(kept.html, "<code>source_unavailable</code>");
        assert.include(kept.html, `href="${dialog(openai.id, "rotate")}">Replace key</a>`);
        // The key replaced while it ran: the refusal is of a key that's gone.
        const replaced = yield* refused(
          store.changeModels({
            ...who,
            id: openai.id,
            change: { kind: "replaceKey", credentials: Redacted.make("sk-newer"), checked: true }
          })
        );
        assert.include(
          replaced.html,
          "OpenAI didn't accept the key the call was sent with, and the role, its provider or its key changed while the call ran. It may have been charged. Run it again to test them as they are now."
        );
        assert.notInclude(replaced.html, ">Replace key</a>");
        assert.include(replaced.html, `href="${dialog(notes.id, "test")}">Test call again</a>`);
        // The role moved to another provider while it ran: named by the one it was sent to.
        const moved = yield* refused(
          sql`UPDATE model_roles SET provider_id = ${anthropic.id}, model = 'claude-haiku-5-5'
            WHERE connection_id = ${notes.id}`
        );
        assert.include(moved.html, "OpenAI didn't accept the key the call was sent with");
        assert.notInclude(moved.html, ">Replace key</a>");
        // Whatever a provider is named, a request that may have gone says it may have been charged.
        const recharge = yield* store.connectProvider({
          ...who,
          provider: "openai",
          handle: "recharge",
          credentials: Redacted.make("sk-[fake:rate]"),
          checked: true
        });
        const limited = yield* store.createRole({
          ...who,
          handle: "limited",
          kind: "text",
          description: "",
          providerId: recharge.id,
          model: "gpt-5-mini"
        });
        assert.include(
          (yield* made.run(limited.id)).html,
          "OpenAI · recharge is limiting this key's requests for now. It may have been charged. Try again shortly."
        );
        // Its provider deleted while it ran, the role moved off it first: named as the call read
        // it, not as a provider the page no longer has.
        const brief = yield* store.connectProvider({
          ...who,
          provider: "openai",
          handle: "brief",
          credentials: Redacted.make("sk-brief"),
          checked: true
        });
        const short = yield* store.createRole({
          ...who,
          handle: "short",
          kind: "text",
          description: "",
          providerId: brief.id,
          model: "gpt-5-mini"
        });
        const deleted = yield* whileRunning(
          made,
          shown(short.id),
          short.id,
          Effect.andThen(
            sql`UPDATE model_roles SET provider_id = ${anthropic.id}, model = 'claude-haiku-5-5'
              WHERE connection_id = ${short.id}`,
            store.changeModels({ ...who, id: brief.id, change: { kind: "delete" } })
          ),
          "key"
        );
        assert.include(
          deleted.html,
          "OpenAI · brief didn't accept the key the call was sent with, and the role, its provider or its key changed while the call ran."
        );
        assert.lengthOf(
          (yield* store.providers(who.companyId)).filter((item) => item.id === brief.id),
          0
        );
        // The role itself deleted while it ran: it says so, and offers nothing.
        const gone = yield* whileRunning(
          made,
          shown(limited.id),
          limited.id,
          store.changeModels({ ...who, id: limited.id, change: { kind: "delete" } }),
          "key"
        );
        assert.include(
          gone.html,
          "OpenAI · recharge didn't accept the key the call was sent with. It may have been charged. The role was deleted while the call ran, so there is nothing more to test."
        );
        assert.notInclude(gone.html, ">Test call again</a>");
        assert.notInclude(gone.html, ">Replace key</a>");
      }).pipe(
        // Several test calls in the company's minute.
        Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 20 })
      )
  );

  it.effect(
    "the host's own key limit refuses a test call, sending nothing and writing no row",
    () =>
      Effect.gen(function* () {
        const { notes, run, fake } = yield* setup("test-tracked");
        const limits = yield* Limits.Limits;
        const read = fake.entries.length;
        // The host can track no more keys, for the test call's bucket alone.
        const full = yield* run(notes.id).pipe(
          Effect.provideService(
            Limits.Limits,
            Limits.Limits.of({
              consume: (options) =>
                options.key.startsWith("models.test.calls:")
                  ? Effect.succeed<Limits.ConsumeResult>({
                      allowed: false,
                      reason: "capacity",
                      remaining: 0,
                      retryAfterSeconds: 3
                    })
                  : limits.consume(options),
              admits: limits.admits
            })
          )
        );
        assert.strictEqual(full.status, 429);
        assert.include(
          full.html,
          "This server is handling too many requests to count this one, so nothing was sent. Try again shortly."
        );
        assert.include(full.html, "<code>rate_limited</code>");
        assert.notInclude(full.html, "may have been charged");
        assert.lengthOf(fake.entries, read);
        // No row, so no count.
        assert.lengthOf(yield* rows(notes.id), 0);
        assert.lengthOf(countsOf(notes.id), 0);
      })
  );

  it.effect("a model its provider can't take for the role's kind says so, with Edit", () =>
    Effect.gen(function* () {
      const { triage, run, fake } = yield* setup("test-unfit");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE model_roles SET model = 'gpt-5-mini' WHERE connection_id = ${triage.id}`;
      const read = fake.entries.length;
      const unfit = yield* run(triage.id);
      assert.include(
        unfit.html,
        "gpt-5-mini can't take a decision call on OpenAI, so nothing was sent. Edit the role to map it to a model that can."
      );
      assert.include(unfit.html, `href="${dialog(triage.id, "edit")}">Edit role</a>`);
      assert.notInclude(unfit.html, "may have been charged");
      assert.lengthOf(fake.entries, read);
    })
  );

  it.effect("an answer whose record can't be saved says what is known, with no receipt", () =>
    Effect.gen(function* () {
      const made = yield* setup("test-unsaved");
      const sql = yield* SqlClient.SqlClient;
      const answered = yield* whileRunning(
        made,
        made.shown(made.notes.id),
        made.notes.id,
        sql`ALTER TABLE runtime_calls RENAME TO runtime_calls_away`
      ).pipe(
        Effect.ensuring(Effect.orDie(sql`ALTER TABLE runtime_calls_away RENAME TO runtime_calls`))
      );
      assert.strictEqual(answered.status, 500);
      assert.isNull(answered.location);
      assert.include(
        answered.html,
        "The model answered, so the role works, and the call may have been charged. Patchy couldn't save its record, so there is no receipt to show."
      );
      assert.notInclude(answered.html, "Test call answered:");
    })
  );

  it.effect("a cut-off says where the model stopped, as its provider told it", () =>
    Effect.gen(function* () {
      const { store, who, notes, run } = yield* setup("test-truncated", "sk-[fake:truncate]");
      // OpenAI's `max_output_tokens`, which a context window can end too.
      const truncated = yield* run(notes.id);
      assert.include(
        truncated.html,
        "The model stopped at the test call's 256-token cap, or its context window, before it finished answering. It may have been charged. Run it again. A model that keeps stopping here is spending the test's small allowance thinking, which doesn't mean a patch's calls with a larger cap will fail. Edit the role to try another model."
      );
      assert.include(truncated.html, `href="${dialog(notes.id, "edit")}">Edit role</a>`);
      assert.include(truncated.html, "<code>output_truncated</code>");
      assert.notInclude(truncated.html, "Raise it");
      // Anthropic's own word for its context window.
      const anthropic = yield* store.connectProvider({
        ...who,
        provider: "anthropic",
        credentials: Redacted.make("sk-ant-[fake:window]"),
        checked: true
      });
      const long = yield* store.createRole({
        ...who,
        handle: "long",
        kind: "text",
        description: "",
        providerId: anthropic.id,
        model: "claude-haiku-5-5"
      });
      const windowed = yield* run(long.id);
      assert.include(
        windowed.html,
        "The model filled its context window before it finished answering. It may have been charged. Run it again, or Edit the role to try another model."
      );
      assert.notInclude(windowed.html, "256 tokens,");
    })
  );

  it.effect("a role that can't run says why, with its way out, sending and spending nothing", () =>
    Effect.gen(function* () {
      const { owner, store, who, openai, notes, triage, run, fake } = yield* setup("test-blocked");
      const sql = yield* SqlClient.SqlClient;
      const anthropic = yield* store.connectProvider({
        ...who,
        provider: "anthropic",
        credentials: Redacted.make("sk-ant-blocked"),
        checked: true
      });
      const limited = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 1 })
        );
      const blocked = (id: string, words: string, code: string, way: string) =>
        Effect.gen(function* () {
          const drawn = (yield* Pages.read(dialog(id, "test"), owner.user)).html;
          assert.include(drawn, words);
          assert.notInclude(drawn, "Run test call");
          assert.include(drawn, way);
          const posted = yield* limited(post(record(id, "test"), owner));
          assert.strictEqual(posted.status, 409);
          assert.include(posted.html, words);
          assert.include(posted.html, `<code>${code}</code>`);
        });
      const read = fake.entries.length;
      yield* store.changeModels({ ...who, id: notes.id, change: { kind: "pause" } });
      yield* blocked(
        notes.id,
        "It's paused. Resume it to test it.",
        "access_denied",
        `action="${record(notes.id, "reconnect")}"`
      );
      yield* store.changeModels({ ...who, id: notes.id, change: { kind: "resume" } });
      // On Anthropic, which serves no decision role.
      yield* sql`UPDATE model_roles SET provider_id = ${anthropic.id}, model = 'claude-haiku-5-5'
        WHERE connection_id = ${triage.id}`;
      yield* blocked(
        triage.id,
        "Anthropic doesn't serve decision roles. Edit moves it to a provider that does.",
        "invalid_request",
        `href="${dialog(triage.id, "edit")}"`
      );
      // On a provider this release doesn't know.
      yield* sql`INSERT INTO connections (id, company_id, integration, handle, description, mode,
          status, display, credentials, key_id, credential_revision, metadata_revision, created_by)
        VALUES ('conn_test_future', ${who.companyId}, 'future-provider', 'main', '', 'company',
          'connected', '{}', '', '', 1, 1, ${who.userId})`;
      yield* sql`UPDATE model_roles SET provider_id = 'conn_test_future'
        WHERE connection_id = ${triage.id}`;
      yield* blocked(
        triage.id,
        "Its provider isn't one this server knows. Edit moves it to one that is.",
        "source_unavailable",
        `href="${dialog(triage.id, "edit")}"`
      );
      yield* store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } });
      yield* blocked(
        notes.id,
        "Its provider, OpenAI, is paused. Resume the provider to test it.",
        "access_denied",
        `action="${record(openai.id, "reconnect")}"`
      );
      assert.lengthOf(fake.entries, read);
      // None of them spent the minute's one test call, or wrote a row.
      assert.lengthOf(yield* rows(notes.id), 0);
      const key = yield* store.providerKey(who.companyId, openai.id);
      yield* store.changeModels({
        ...who,
        id: openai.id,
        change: {
          kind: "resume",
          checked: { revision: key.credentialRevision, startedAt: key.startedAt }
        }
      });
      assert.strictEqual((yield* limited(run(notes.id))).status, 303);
    })
  );

  it.effect(
    "the company's minute refuses a test call past it, sending nothing, writing no row and counting nothing",
    () =>
      Effect.gen(function* () {
        const { owner, notes, triage, run, fake } = yield* setup("test-minute");
        for (let call = 0; call < 5; call++) assert.strictEqual((yield* run(notes.id)).status, 303);
        const read = fake.entries.length;
        const sixth = yield* run(notes.id);
        assert.strictEqual(sixth.status, 429);
        assert.include(
          sixth.html,
          "This company made the 5 test calls it may in a minute, so nothing was sent."
        );
        assert.include(sixth.html, "<code>rate_limited</code>");
        assert.notInclude(sixth.html, "may have been charged");
        assert.lengthOf(fake.entries, read);
        // Five rows, five counts, each with both its tokens: the sixth was never a call.
        assert.lengthOf(yield* rows(notes.id), 5);
        assert.deepStrictEqual(
          countsOf(notes.id).map((count) => count.failed),
          [false, false, false, false, false]
        );
        const page = (yield* Pages.read(models, owner.user)).html;
        assert.include(page, `<a href="${dialog(notes.id, "calls")}">5 calls</a>`);
        assert.notInclude(page, "unknown");
        // A minute of one says so.
        const one = yield* run(triage.id).pipe(
          Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 1 })
        );
        assert.include(
          one.html,
          "This company made the one test call it may in a minute, so nothing was sent."
        );
      })
  );

  it.effect(
    "a confirmation of what changed since sends nothing and redraws the dialog as it is",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, notes, shown, run, fake } = yield* setup("test-stale");
        const sql = yield* SqlClient.SqlClient;
        const limited = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 1 })
          );
        const read = fake.entries.length;
        for (const change of [
          // Its model remapped.
          sql`UPDATE model_roles SET model = 'gpt-5' WHERE connection_id = ${notes.id}`,
          // Its provider's key replaced.
          store.changeModels({
            ...who,
            id: openai.id,
            change: { kind: "replaceKey", credentials: Redacted.make("sk-replaced"), checked: true }
          })
        ]) {
          const fields = yield* shown(notes.id);
          yield* change;
          const stale = yield* limited(post(record(notes.id, "test"), owner, fields));
          assert.strictEqual(stale.status, 409);
          assert.include(stale.html, "It changed since it was shown");
          assert.include(stale.html, "<code>connection_changed</code>");
          assert.include(stale.html, "<dt>Model</dt><dd><code>gpt-5</code></dd>");
          assert.notDeepEqual(Pages.hidden(stale.html), fields);
          // The refusal alone takes the focus, so Enter can't send what changed unread.
          assert.lengthOf(stale.html.match(/\bautofocus\b/g) ?? [], 1);
          assert.match(stale.html, /class="refusal" tabindex="-1" autofocus>/);
        }
        // A form without a confirmation confirms nothing.
        assert.include((yield* post(record(notes.id, "test"), owner)).html, "connection_changed");
        assert.lengthOf(fake.entries, read);
        // None of it wrote a row, so none of it counted.
        assert.lengthOf(countsOf(notes.id), 0);
        // None of it spent the minute's one test call.
        assert.strictEqual((yield* limited(run(notes.id))).status, 303);
      })
  );

  it.effect(
    "a change while it waits in the queue ends it in the final check, sending nothing",
    () =>
      Effect.gen(function* () {
        const { owner, store, who, openai, notes, triage, shown, fake } = yield* setup("test-race");
        const sql = yield* SqlClient.SqlClient;
        const queue = yield* Admission.Admission;
        /**
         * A test call on `id` waiting in the queue behind the provider's one place, which this
         * holds; once the call has entered the queue, `change` lands, then the place is let go.
         */
        const race = (id: string, change: Effect.Effect<unknown, unknown>) =>
          Effect.gen(function* () {
            const fields = yield* shown(id);
            const held = yield* Scope.make();
            yield* queue
              .acquire(openai.id, (yield* Clock.currentTimeMillis) + 60_000)
              .pipe(Effect.provideService(Scope.Scope, held));
            const entered = yield* Deferred.make<void>();
            hook.entered = entered;
            const sent = fake.entries.length;
            const posting = yield* Effect.forkChild(post(record(id, "test"), owner, fields));
            yield* Deferred.await(entered);
            hook.entered = undefined;
            yield* change;
            yield* Scope.close(held, Exit.void);
            const answered = yield* Fiber.join(posting);
            assert.lengthOf(fake.entries, sent);
            return answered;
          });
        // Its provider's key replaced: the dialog again, as it now is.
        const replaced = yield* race(
          notes.id,
          store.changeModels({
            ...who,
            id: openai.id,
            change: { kind: "replaceKey", credentials: Redacted.make("sk-newer"), checked: true }
          })
        );
        assert.strictEqual(replaced.status, 409);
        assert.include(replaced.html, "It changed since it was shown");
        // The role paused.
        const paused = yield* race(
          notes.id,
          store.changeModels({ ...who, id: notes.id, change: { kind: "pause" } })
        );
        assert.include(
          paused.html,
          "The role was paused while the call waited, so nothing was sent. Resume it to test it."
        );
        assert.include(paused.html, "<code>access_denied</code>");
        assert.notInclude(paused.html, "may have been charged");
        yield* store.changeModels({ ...who, id: notes.id, change: { kind: "resume" } });
        // Its provider paused.
        const stopped = yield* race(
          notes.id,
          store.changeModels({ ...who, id: openai.id, change: { kind: "pause" } })
        );
        assert.include(
          stopped.html,
          "Its provider, OpenAI, was paused while the call waited, so nothing was sent. Resume the provider to test it."
        );
        const key = yield* store.providerKey(who.companyId, openai.id);
        yield* store.changeModels({
          ...who,
          id: openai.id,
          change: {
            kind: "resume",
            checked: { revision: key.credentialRevision, startedAt: key.startedAt }
          }
        });
        // The role deleted: it says so, and offers nothing for a role that's gone.
        const deleted = yield* race(
          triage.id,
          store.changeModels({ ...who, id: triage.id, change: { kind: "delete" } })
        );
        assert.include(
          deleted.html,
          "The role was deleted while the call waited, so nothing was sent and there is nothing to test."
        );
        assert.notInclude(deleted.html, "Edit role");
        // Its admin demoted: the call sends nothing and the page draws nothing.
        const demoted = yield* race(
          notes.id,
          sql`UPDATE users SET role = 'member' WHERE id = ${who.userId}`
        );
        assert.strictEqual(demoted.status, 404);
        assert.strictEqual(demoted.html, "This page isn't available");
        assert.deepInclude(attempts(notes.id).at(-1), {
          door: "test",
          sent: false,
          code: "access_denied"
        });
        yield* sql`UPDATE users SET role = 'admin' WHERE id = ${who.userId}`;
        // Its admin's authority unreadable once it answers: a plain error, nothing of the company.
        const unread = yield* race(notes.id, sql`ALTER TABLE users RENAME TO users_away`).pipe(
          Effect.ensuring(Effect.orDie(sql`ALTER TABLE users_away RENAME TO users`))
        );
        assert.strictEqual(unread.status, 503);
        assert.include(unread.html, "Company service unavailable");
        assert.notInclude(unread.html, owner.company.name);
      }).pipe(
        // Several test calls in the company's minute.
        Effect.provideService(ContractLimits.overrides, { "models.test.calls.perMinute": 20 })
      )
  );

  it.effect(
    "a draining host takes no test call, before its form or anything of the company's is read",
    () =>
      Effect.gen(function* () {
        const { owner, notes, fake } = yield* setup("test-drain");
        const sql = yield* SqlClient.SqlClient;
        const read = fake.entries.length;
        drain.on = true;
        // A form that never finishes arriving, and the company's connections unreadable: it
        // answers without waiting on the one or reading the other.
        yield* sql`ALTER TABLE connections RENAME TO connections_away`;
        const drained = yield* Effect.gen(function* () {
          // Node's fetch takes a streamed body only half duplex, which `RequestInit` doesn't name.
          const never: RequestInit & { readonly duplex: "half" } = {
            ...Pages.post(owner.user),
            body: new ReadableStream<Uint8Array>(),
            duplex: "half"
          };
          const response = yield* Pages.send(record(notes.id, "test"), never);
          return { status: response.status, html: yield* Effect.promise(() => response.text()) };
        }).pipe(
          Effect.ensuring(
            Effect.andThen(
              Effect.sync(() => void (drain.on = false)),
              Effect.orDie(sql`ALTER TABLE connections_away RENAME TO connections`)
            )
          )
        );
        assert.strictEqual(drained.status, 503);
        assert.include(drained.html, "This server is shutting down, so nothing was sent.");
        assert.include(drained.html, "<code>busy</code>");
        // In the page template the route's other answers use, its refusal taking the focus.
        assert.match(drained.html, /<h1[^>]*>Models<\/h1>/);
        assert.match(
          drained.html,
          /class="refusal" tabindex="-1" autofocus>[^]*The test call failed/
        );
        assert.include(drained.html, `href="${models}">Back to Models</a>`);
        assert.lengthOf(fake.entries, read);
        assert.lengthOf(yield* rows(notes.id), 0);
        assert.lengthOf(countsOf(notes.id), 0);
      })
  );
  it.effect(
    "a host that begins draining while its form arrives refuses it at admission, as it does a patch's call",
    () =>
      Effect.gen(function* () {
        const { owner, notes, shown, fake } = yield* setup("test-drain-late");
        const fields = yield* shown(notes.id);
        const read = fake.entries.length;
        const asked = yield* Deferred.make<void>();
        drain.asked = asked;
        // A form that arrives when the test sends it.
        let send: (text: string) => void = () => {};
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => {
            send = (text) => {
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            };
          }
        });
        const base = Pages.post(owner.user);
        const headers = new Headers(base.headers);
        headers.set("content-type", "application/x-www-form-urlencoded");
        // Node's fetch takes a streamed body only half duplex, which `RequestInit` doesn't name.
        const init: RequestInit & { readonly duplex: "half" } = {
          ...base,
          headers,
          body,
          duplex: "half"
        };
        const posting = yield* Effect.forkChild(
          Effect.gen(function* () {
            const response = yield* Pages.send(record(notes.id, "test"), init);
            return { status: response.status, html: yield* Effect.promise(() => response.text()) };
          })
        );
        // The page has looked and found the host taking calls; then it begins draining, and
        // then the form arrives.
        yield* Deferred.await(asked);
        drain.on = true;
        send(new URLSearchParams(fields).toString());
        const late = yield* Fiber.join(posting).pipe(
          Effect.ensuring(Effect.sync(() => void (drain.on = false)))
        );
        assert.strictEqual(late.status, 503);
        assert.include(
          late.html,
          "This server is shutting down, so nothing was sent. Try again in a moment."
        );
        assert.include(late.html, "<code>busy</code>");
        assert.notInclude(late.html, "Too many model calls");
        assert.lengthOf(fake.entries, read);
        assert.lengthOf(yield* rows(notes.id), 0);
        assert.lengthOf(countsOf(notes.id), 0);
      })
  );
});
